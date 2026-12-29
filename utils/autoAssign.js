// Giving each patient who needs a person to one agent, automatically
// (Settings → Assigning chats, on by default).
//
// Only agents who are ONLINE get chats — not on a break, never supervisors or
// admins, who give chats out by hand from Supervision. The next chat goes to
// the agent with the fewest patients waiting on them right now, taking turns on
// a tie. (Not "fewest open chats": an agent who answers everyone but doesn't
// resolve would never get another.)
//
// When it happens:
//   - a patient writes in a chat nobody owns, or a flow, the AI or a reschedule
//     request hands them to the team;
//   - an agent comes online, finishes with the last patient waiting on them, or
//     a minute passes: whoever is still in Waiting is shared out, longest wait
//     first, one per online agent each time — so the first person in the morning
//     doesn't get the whole night;
//   - a chat it gave isn't answered in time (replyWithinMinutes): it moves to
//     another agent who is online;
//   - the owner has gone offline and their patient writes: it moves too, unless
//     a supervisor gave it to them on purpose while they were away.
//
// Nobody online → the patient stays in Waiting, which agents can see but not
// open (utils/chatPlaces.js). Anyone past WhatsApp's 24-hour window can only be
// sent a template: they are in After 24h, for a supervisor to assign or resolve.
//
// Picks run one at a time (a single backend instance, like the rest of the
// app's in-memory state), so two chats arriving together don't both go to the
// same agent. The assignment itself is atomic — only if the owner is still the
// one just read — so it never overwrites a person's choice or a reply being sent.

const prisma = require("../config/prisma");
const logAudit = require("./audit");
const { getSetting } = require("./appSettings");
const { emitToNumber, emitToUser } = require("./socket");
const numbers = require("./whatsappNumbers");
const places = require("./chatPlaces");
const { typedRecently } = require("./chatPresence");
const { reportError } = require("./errorLog");

const AUTO_ROLES = ["AGENT"];
// Someone whose chat was moved or given back doesn't get it straight back.
const RELEASE_MEMORY_MS = 30 * 60 * 1000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const ROUND_MS = 60 * 1000;
// Offline this long before their patients move: a lost connection or a restart
// of the server isn't leaving.
const AWAY_MS = 5 * 60 * 1000;
// A message just in may still be answered by its flow: the rounds leave it alone.
const SETTLE_MS = 20 * 1000;
// lastActiveAt is only this fresh (middleware/auth.js writes it every 2 minutes).
const ACTIVE_SLACK_MS = 3 * 60 * 1000;

const lastGiven = new Map(); // userId → when they were last given a chat
const released = new Map(); // conversationId → { userId, until }
const offlineSince = new Map(); // userId → when a round first saw them offline

// The checks run against a database with other people in it: only this line's
// chats and these agents. They don't wait for the clock either.
let only = null; // { numberId, userIds, awayMs, settleMs }
const limitForTest = (limits) => { only = limits; };
const onlyChats = () => (only ? { whatsappNumberId: only.numberId } : {});
const onlyAgents = () => (only ? { id: { in: only.userIds } } : {});

let chain = Promise.resolve();
const oneAtATime = (fn) => {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
};

const rules = () => getSetting("chatAssigning");
const enabled = () => rules().enabled !== false;

// Never allowed to break message intake or a flow: a chat that couldn't be
// given just stays in Waiting.
const failed = (what, err, conversationId) => reportError("job", `[Assigning] couldn't ${what}`, err, { conversationId });

function rememberReleased(conversationIds, userId) {
  if (!userId) return;
  const until = Date.now() + RELEASE_MEMORY_MS;
  for (const id of conversationIds) released.set(id, { userId, until });
}

function releasedBy(conversationId) {
  const r = released.get(conversationId);
  if (!r) return null;
  if (r.until < Date.now()) {
    released.delete(conversationId);
    return null;
  }
  return r.userId;
}

// Online agents who may answer on this line, the freest first.
async function rankAgents(numberId, excludeIds = []) {
  const number = await numbers.getById(numberId).catch(() => null);
  const people = await prisma.user.findMany({
    where: { AND: [{ isActive: true, role: { in: AUTO_ROLES }, status: "ONLINE", id: { notIn: excludeIds } }, onlyAgents()] },
    select: { id: true, name: true, username: true },
  });
  // The docs demo line is for demo accounts only, and they are for nothing else.
  const allowed = people.filter((u) => !number || numbers.isDemoNumber(number) === numbers.isDemoUser(u));
  if (!allowed.length) return [];
  const waiting = await prisma.conversation.groupBy({
    by: ["assignedAgentId"],
    where: { assignedAgentId: { in: allowed.map((u) => u.id) }, awaitingReplySince: { not: null }, ...places.NOT_RESOLVED },
    _count: { _all: true },
  });
  const load = new Map(waiting.map((g) => [g.assignedAgentId, g._count._all]));
  return allowed
    .map((u) => ({ ...u, waitingOnThem: load.get(u.id) || 0 }))
    .sort((a, b) => a.waitingOnThem - b.waitingOnThem || (lastGiven.get(a.id) || 0) - (lastGiven.get(b.id) || 0) || a.id - b.id);
}

/**
 * Tell an agent a chat is theirs now ("New chat for you"), whatever line they are on.
 * @param about.by     who gave it to them, when a person did
 * @param about.count  how many they were given together; `chat` is the first
 */
function tellAgent(agentId, chat, { reason, note = null, by = null, count = 1 }) {
  emitToUser(agentId, "chat.assigned_to_you", {
    conversationId: chat.id,
    whatsappNumberId: chat.whatsappNumberId,
    customerName: chat.customer?.name || null,
    customerPhone: chat.customer?.phone || "",
    reason,
    note,
    by,
    count,
    at: new Date().toISOString(),
  });
}

const CHAT = {
  id: true, whatsappNumberId: true, assignedAgentId: true, status: true, aiActiveAt: true, awaitingReplySince: true,
  assignedAgent: { select: { username: true } },
  customer: { select: { name: true, phone: true } },
};

// Give `chat` to the freest online agent, if it still belongs to whoever it did
// when it was read. Call inside oneAtATime.
async function give(chat, { reason, notify, note = null }) {
  const from = chat.assignedAgentId;
  const [agent] = await rankAgents(chat.whatsappNumberId, [from, releasedBy(chat.id)].filter(Boolean));
  if (!agent) return null;

  const { count } = await prisma.conversation.updateMany({
    // awaitingReplySince: someone may have answered since it was read.
    where: { id: chat.id, assignedAgentId: from, awaitingReplySince: { not: null }, ...places.NOT_RESOLVED },
    // Theirs for good once they answer (utils/sendGate.js); until then it may move on.
    data: { assignedAgentId: agent.id, assignedAt: new Date(), assignedAuto: true },
  });
  if (!count) return null;
  lastGiven.set(agent.id, Date.now());
  if (from) rememberReleased([chat.id], from);

  emitToNumber(chat.whatsappNumberId, "conversation.assigned", { conversationId: chat.id, agentId: agent.id, agentUsername: agent.username });
  emitToNumber(chat.whatsappNumberId, "conversation.updated", { conversationId: chat.id });
  if (notify) tellAgent(agent.id, chat, { reason, note });
  logAudit({
    action: "conversation.auto_assigned",
    actor: null,
    targetType: "conversation",
    targetId: chat.id,
    details: {
      agentId: agent.id, agentUsername: agent.username, waitingOnThem: agent.waitingOnThem, reason,
      ...(from ? { previousAgentId: from, previousAgentUsername: chat.assignedAgent?.username || null } : {}),
    },
  });
  return agent;
}

/**
 * Give a waiting patient's chat, if nobody owns it, to the next agent. Returns
 * the agent, or null when nothing changes (turned off, already owned, the flow
 * or the AI answered them, nobody online).
 * @param opts.reason  why, for the agent's alert and the history
 * @param opts.note    what the patient needs, when it is known
 * @param opts.notify  false when the caller alerts the agent itself
 */
function autoAssign(conversationId, { reason = "new message", notify = true, note = null } = {}) {
  return oneAtATime(async () => {
    if (!enabled()) return null;
    const chat = await prisma.conversation.findUnique({ where: { id: conversationId }, select: CHAT });
    if (!chat || chat.assignedAgentId || !chat.awaitingReplySince || chat.status === "RESOLVED") return null;
    // The store's AI is answering it: it hands over when a person is needed.
    if (chat.aiActiveAt) return null;
    return give(chat, { reason, notify, note });
  }).catch((err) => {
    failed("give a chat to an agent", err, conversationId);
    return null;
  });
}

// Someone needs a person, and a person can still write to them freely.
const needsAnAgent = () => ({
  ...onlyChats(),
  ...places.NOT_RESOLVED,
  awaitingReplySince: { lte: new Date(Date.now() - (only?.settleMs ?? SETTLE_MS)) },
  lastCustomerMessageAt: { gte: new Date(Date.now() - WINDOW_MS) },
  aiActiveAt: null,
});

// Share out Waiting, longest wait first, until `most` have been given. A chat
// that can't be given now (its only agent just gave it back) doesn't hold up
// the ones behind it.
async function shareOut(most) {
  const waiting = await prisma.conversation.findMany({
    where: { AND: [needsAnAgent(), { assignedAgentId: null }] },
    orderBy: { awaitingReplySince: "asc" },
    take: most + 25,
    select: { id: true },
  });
  let given = 0;
  for (const c of waiting) {
    if (given >= most) break;
    if (await autoAssign(c.id, { reason: "waiting" })) given++;
  }
  return given;
}

/** One round: a waiting patient for each agent online. */
let sharing = false;
async function shareWaiting() {
  if (sharing || !enabled()) return 0;
  sharing = true;
  try {
    const online = await prisma.user.count({ where: { AND: [{ isActive: true, role: { in: AUTO_ROLES }, status: "ONLINE" }, onlyAgents()] } });
    return online ? await shareOut(online) : 0;
  } catch (err) {
    failed("share out the patients in Waiting", err);
    return 0;
  } finally {
    sharing = false;
  }
}

/** This agent answered or closed a chat: with nobody waiting on them, they get the next patient now. */
async function nextFor(user) {
  try {
    if (!enabled() || !AUTO_ROLES.includes(user?.role)) return 0;
    const left = await prisma.conversation.count({ where: { assignedAgentId: Number(user.id), awaitingReplySince: { not: null }, ...places.NOT_RESOLVED } });
    return left ? 0 : await shareOut(1);
  } catch (err) {
    failed("give an agent the next patient", err);
    return 0;
  }
}

// Given automatically and still not answered replyWithinMinutes later.
async function unanswered() {
  const minutes = Number(rules().replyWithinMinutes);
  if (!(minutes > 0)) return [];
  const cutoff = new Date(Date.now() - minutes * 60 * 1000);
  return prisma.conversation.findMany({
    where: { AND: [needsAnAgent(), { assignedAuto: true, assignedAgentId: { not: null }, assignedAt: { lte: cutoff } }, { awaitingReplySince: { lte: cutoff } }] },
    select: CHAT,
    take: 50,
  });
}

// Who has been offline long enough to count as gone, kept from one round to the next.
async function whoLeft() {
  const offline = await prisma.user.findMany({ where: { AND: [{ status: "OFFLINE" }, onlyAgents()] }, select: { id: true } });
  const now = Date.now();
  const ids = new Set(offline.map((u) => u.id));
  for (const id of offlineSince.keys()) if (!ids.has(id)) offlineSince.delete(id);
  for (const id of ids) if (!offlineSince.has(id)) offlineSince.set(id, now);
  return [...ids].filter((id) => now - offlineSince.get(id) >= (only?.awayMs ?? AWAY_MS));
}

// Waiting on an agent who has left. A chat a supervisor gave to someone who was
// already away is left for them.
async function ownerLeft() {
  const chats = await prisma.conversation.findMany({
    where: { AND: [needsAnAgent(), { OR: [{ assignedAgentId: { in: await whoLeft() } }, { assignedAgent: { is: { isActive: false } } }] }] },
    select: { ...CHAT, assignedAuto: true, assignedAt: true, assignedAgent: { select: { username: true, isActive: true, lastActiveAt: true } } },
    orderBy: { awaitingReplySince: "asc" },
    take: 50,
  });
  return chats.filter(({ assignedAuto, assignedAt, assignedAgent: { isActive, lastActiveAt } }) => {
    const wasHere = assignedAt && lastActiveAt && lastActiveAt.getTime() > assignedAt.getTime() - ACTIVE_SLACK_MS;
    return !isActive || assignedAuto || !assignedAt || wasHere;
  });
}

/** Chats whose agent isn't answering go to one who is online. They stay put when there is no one else. */
async function moveUnanswered() {
  if (!enabled()) return 0;
  let moved = 0;
  const move = async (chats, reason) => {
    for (const chat of chats) {
      // They are writing the answer now.
      if (typedRecently(chat.id)) continue;
      if (await oneAtATime(() => give(chat, { reason, notify: true }))) moved++;
    }
  };
  try {
    await move(await ownerLeft(), "their agent is offline");
    await move(await unanswered(), "the first agent didn't answer");
  } catch (err) {
    failed("move the chats nobody is answering", err);
  }
  return moved;
}

async function round() {
  await moveUnanswered();
  await shareWaiting();
}

function startAssigning() {
  // Open browsers reconnect within seconds of a restart.
  setTimeout(round, 30 * 1000).unref?.();
  setInterval(round, ROUND_MS).unref?.();
}

module.exports = { autoAssign, shareWaiting, moveUnanswered, nextFor, rememberReleased, tellAgent, startAssigning, limitForTest };

// Supervisor role + Supervision page check.
//
// "Who is waiting" bookkeeping (patient writes → waiting; agent replies →
// not), the Supervision overview / chat lists / timeline, chat outcomes, chat
// notes, and what the SUPERVISOR role may and may not do.
//
// Drives the REAL webhook, the REAL send-message endpoint (Meta faked), and
// the REAL outcome / notes / supervision handlers. Creates only its own
// tagged rows (a throwaway number, phones starting TAG, users named sv_*) and
// deletes exactly those in a finally block.
//
//   npm run check:supervision

process.env.QUIET_HOURS_FORCE_ENV = "1";
process.env.QUIET_HOURS_START = "00:00"; // quiet hours off: every minute is working time
process.env.QUIET_HOURS_END = "00:00";
process.env.APP_SETTINGS_IGNORE_SAVED = "1";
process.env.WHATSAPP_TOKEN_SUPERVISIONCHECK = "fake-token";

const fakeMeta = require("./support/fakeMeta");
fakeMeta.install();
require("dotenv").config({ path: __dirname + "/../config.env", quiet: true });

const prisma = require("../config/prisma");
require("../utils/appSettings").overrideSettingForTest("chatAssigning", { enabled: false }); // the team in this database gets none of these chats
const numbers = require("../utils/whatsappNumbers");
const { roleHasPermission } = require("../config/permissions");
const { receiveWhatsAppMessage } = require("../modules/webhooks/webhook.controller");
const { sendMessage } = require("../modules/messages/message.controller");
const outcomeCtl = require("../modules/conversations/outcome.controller");
const sup = require("../modules/supervision/supervision.controller");

const RESET = "\x1b[0m", G = "\x1b[32m", R = "\x1b[31m", D = "\x1b[90m", B = "\x1b[1m";
const TAG = "999559";
const PNID = "__supervision_check_pnid__";
const MIN = 60 * 1000;

let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`${G}PASS${RESET} ${name}  ${D}${detail}${RESET}`); }
  else { fail++; console.log(`${R}FAIL${RESET} ${name}  ${D}${detail}${RESET}`); }
}
const made = { numbers: [], users: [], templates: [], campaigns: [], flows: [] };
let ctx;
let seq = 0;
const phone = () => `${TAG}${String(++seq).padStart(5, "0")}`;

function call(handler, req) {
  return new Promise((resolve) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(body) { resolve({ code: this.code, body }); } };
    Promise.resolve(handler(req, res, (err) => resolve({ error: err }))).catch((err) => resolve({ error: err }));
  });
}
const req = (user, extra = {}) => ({ params: {}, query: {}, body: {}, user, numberId: ctx.number.id, number: ctx.number, ...extra });

async function patientWrites(from, text) {
  const body = { entry: [{ id: "waba_sv", changes: [{ field: "messages", value: {
    metadata: { phone_number_id: PNID },
    contacts: [{ wa_id: from, profile: { name: `SV ${from.slice(-3)}` } }],
    messages: [{ from, id: `wamid.sv.${Date.now()}.${++seq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
  } }] }] };
  await receiveWhatsAppMessage({ body }, { sendStatus: () => {} });
  const customer = await prisma.customer.findUnique({ where: { phone: from } });
  return prisma.conversation.findFirst({ where: { customerId: customer.id, whatsappNumberId: ctx.number.id } });
}
const conv = (id) => prisma.conversation.findUnique({ where: { id } });

// ── sections ────────────────────────────────────────────────────────────────

async function roles() {
  console.log(`\n${B}the SUPERVISOR role${RESET}`);
  const can = (p) => roleHasPermission("SUPERVISOR", p);
  check("works as an agent: reads, replies, assigns chats", ["conversation:read", "conversation:write", "conversation:assign", "message:send"].every(can));
  check("has the Supervision page", can("team:supervise"));
  check("no campaigns, flows or number health: those are marketing's", !can("campaign:read") && !can("flow:results") && !can("number:health"));
  check("can't create, send or control campaigns", !can("campaign:write") && !can("campaign:send") && !can("campaign:control"));
  check("can't open Settings or manage users", !can("settings:write") && !can("user:write") && !can("number:write"));
  check("agents don't get the Supervision page", !roleHasPermission("AGENT", "team:supervise"));
}

async function waitingBookkeeping() {
  console.log(`\n${B}who is waiting for a reply${RESET}`);
  const from = phone();
  const c1 = await patientWrites(from, "Hi, do you have slots tomorrow?");
  check("a patient's message starts the waiting clock", Boolean(c1.awaitingReplySince));
  const started = c1.awaitingReplySince.getTime();
  const c2 = await patientWrites(from, "anyone?");
  check("a second message doesn't restart it (waiting since the first)", c2.awaitingReplySince.getTime() === started);

  fakeMeta.reset();
  await prisma.conversation.update({ where: { id: c1.id }, data: { assignedAgentId: ctx.agent.id } }); // given to them: agents can't answer from Waiting
  const sent = await call(sendMessage, req(ctx.agent, { body: { conversationId: c1.id, content: "Yes! 4pm works?" } }));
  const c3 = await conv(c1.id);
  check("an agent's reply stops it and records the reply time", !sent.error && c3.awaitingReplySince === null && Boolean(c3.lastAgentReplyAt),
    sent.error?.message || `waiting ${c3.awaitingReplySince}`);

  await patientWrites(from, "great");
  check("the patient writing again starts a new wait", Boolean((await conv(c1.id)).awaitingReplySince));
  return c1.id;
}

async function outcomes(conversationId) {
  console.log(`\n${B}chat outcomes${RESET}`);
  const { agent } = ctx;
  const p = { params: { id: String(conversationId) } };
  const bogus = await call(outcomeCtl.setOutcome, req(agent, { ...p, body: { outcome: "MAYBE" } }));
  check("an unknown outcome is refused", bogus.error?.statusCode === 400);
  // Booking moved to a later phase: Booked can't be chosen any more.
  const booked = await call(outcomeCtl.setOutcome, req(agent, { ...p, body: { outcome: "BOOKED", booking: { appointmentAt: new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString() } } }));
  check("Booked is no longer an outcome", booked.error?.statusCode === 400 && (await conv(conversationId)).outcome === null, booked.error?.message || "");

  // Not interested / No answer were dropped too: Follow up is the only one.
  for (const [retired, label] of [["NOT_INTERESTED", "Not interested"], ["NO_ANSWER", "No answer"]]) {
    const r = await call(outcomeCtl.setOutcome, req(agent, { ...p, body: { outcome: retired } }));
    check(`${label} is no longer an outcome`, r.error?.statusCode === 400 && (await conv(conversationId)).outcome === null, r.error?.message || "");
  }

  // A chat still carrying a retired outcome from before (the enum values stay
  // in the database) can be set to Follow up, or cleared.
  await prisma.conversation.update({ where: { id: conversationId }, data: { outcome: "BOOKED" } });
  const fromLegacy = await call(outcomeCtl.setOutcome, req(agent, { ...p, body: { outcome: "FOLLOW_UP", followUpAt: new Date(Date.now() + 60 * MIN).toISOString() } }));
  const fl = await conv(conversationId);
  check("an older Booked chat can be set to Follow up, by whom and when", fromLegacy.code === 200 && fl.outcome === "FOLLOW_UP" && fl.outcomeById === agent.id && Boolean(fl.outcomeAt) && Boolean(fl.followUpAt), fromLegacy.error?.message || "");
  await prisma.conversation.update({ where: { id: conversationId }, data: { outcome: "NO_ANSWER", followUpAt: null } });
  const cleared = await call(outcomeCtl.setOutcome, req(agent, { ...p, body: { outcome: null } }));
  const cl = await conv(conversationId);
  check("…and an older No answer chat can be cleared", cleared.code === 200 && cl.outcome === null && cl.outcomeAt === null && cl.followUpAt === null, cleared.error?.message || "");

  const noWhen = await call(outcomeCtl.setOutcome, req(agent, { ...p, body: { outcome: "FOLLOW_UP" } }));
  check("Follow up needs a date", noWhen.error?.statusCode === 400);
  const due = new Date(Date.now() - 5 * MIN); // already due
  await call(outcomeCtl.setOutcome, req(agent, { ...p, body: { outcome: "FOLLOW_UP", followUpAt: due.toISOString() } }));
  check("Follow up is saved with its date", (await conv(conversationId)).followUpAt?.getTime() === due.getTime());

  const hist = await prisma.auditLog.findMany({ where: { targetType: "conversation", targetId: conversationId, action: { startsWith: "conversation.outcome" } } });
  check("every outcome change is in the chat's history", hist.length >= 2, `${hist.length} entries`);
}

async function notes(conversationId) {
  console.log(`\n${B}chat notes${RESET}`);
  const { agent, agent2, supervisor } = ctx;
  const p = { params: { id: String(conversationId) } };
  const empty = await call(outcomeCtl.addNote, req(agent, { ...p, body: { body: "   " } }));
  check("an empty note is refused", empty.error?.statusCode === 400);
  const n1 = await call(outcomeCtl.addNote, req(agent, { ...p, body: { body: "Call her back at 5" } }));
  check("an agent adds a note", n1.code === 201 && n1.body.data.author.id === agent.id);
  const other = await call(outcomeCtl.deleteNote, req(agent2, { params: { id: String(conversationId), noteId: String(n1.body.data.id) } }));
  check("another agent can't delete it", other.error?.statusCode === 403);
  const bySup = await call(outcomeCtl.deleteNote, req(supervisor, { params: { id: String(conversationId), noteId: String(n1.body.data.id) } }));
  check("a supervisor can", bySup.code === 200);
  const n2 = await call(outcomeCtl.addNote, req(agent, { ...p, body: { body: "Interested in whitening too" } }));
  const own = await call(outcomeCtl.deleteNote, req(agent, { params: { id: String(conversationId), noteId: String(n2.body.data.id) } }));
  check("the author can delete their own", own.code === 200);
  await call(outcomeCtl.addNote, req(supervisor, { ...p, body: { body: "Priority patient" } }));
}

async function supervisionViews(convId) {
  console.log(`\n${B}the Supervision page${RESET}`);
  const { supervisor, agent } = ctx;
  const q = (query) => req(supervisor, { query: { numberId: String(ctx.number.id), ...query } });

  // A patient waiting 45 minutes, assigned to the agent; one waiting 5 minutes, unassigned.
  const long = await patientWrites(phone(), "Hello??");
  await prisma.conversation.update({ where: { id: long.id }, data: { awaitingReplySince: new Date(Date.now() - 45 * MIN), lastCustomerMessageAt: new Date(Date.now() - 45 * MIN), assignedAgentId: agent.id } });
  const short = await patientWrites(phone(), "hi");
  await prisma.conversation.update({ where: { id: short.id }, data: { awaitingReplySince: new Date(Date.now() - 5 * MIN), lastCustomerMessageAt: new Date(Date.now() - 5 * MIN) } });

  // A flow run that finished; one that stopped halfway.
  const flow = await prisma.flow.create({ data: { name: "SV flow", graph: { nodes: [], edges: [] }, createdById: supervisor.id } });
  made.flows.push(flow.id);
  const doneConv = await patientWrites(phone(), "Tell me more");
  const dropConv = await patientWrites(phone(), "offers?");
  await prisma.flowRun.create({ data: { flowId: flow.id, conversationId: doneConv.id, customerId: doneConv.customerId, status: "COMPLETED", data: { answers: { preferred_date: "2026-10-20" } } } });
  await prisma.flowRun.create({ data: { flowId: flow.id, conversationId: dropConv.id, customerId: dropConv.customerId, status: "EXPIRED", data: { answers: {} } } });

  const ov = await call(sup.getOverview, q({}));
  const k = ov.body?.data?.kpis || {};
  check("overview counts who is waiting and who is over 30 min", k.waiting >= 2 && k.waitingOverSla >= 1 && k.longestWaitMinutes >= 45, JSON.stringify(k));
  check("…unassigned waiting is counted", k.unassignedWaiting >= 1);
  const boardIds = ov.body.data.agents.map((a) => a.id);
  check("the board shows the supervisor looking at it", boardIds.includes(supervisor.id));
  check("…and leaves out admins", ov.body.data.agents.every((a) => a.role !== "ADMIN"));
  const asAdmin = await call(sup.getOverview, req(ctx.admin, { query: { numberId: String(ctx.number.id) } }));
  check("an admin's board shows the supervisor and the admin", asAdmin.body.data.agents.some((a) => a.id === supervisor.id) && asAdmin.body.data.agents.some((a) => a.id === ctx.admin.id && a.isAdmin));
  const me = ov.body.data.agents.find((a) => a.id === agent.id);
  check("agent board: their last reply time", me && Boolean(me.lastReplyAt));

  const feed = await call(sup.getActivity, q({ limit: "50" }));
  const reply = feed.body?.data?.find((i) => i.type === "agent_message" && i.actor?.id === agent.id);
  check("live feed: an agent's reply, with what they said", reply && /4pm/.test(reply.text || ""), reply ? reply.text : JSON.stringify(feed.body?.data?.slice(0, 2)));
  check("live feed: patients writing in", feed.body.data.some((i) => i.type === "patient_message"));
  check("live feed: outcome changes", feed.body.data.some((i) => i.type === "conversation.outcome_set"));
  const newest = feed.body.data[0].at;
  const none = await call(sup.getActivity, q({ after: new Date(newest).toISOString() }));
  check("polling with 'after' returns only what's new", none.body.data.length === 0, `${none.body.data.length} items`);
  await patientWrites(phone(), "just now");
  const fresh = await call(sup.getActivity, q({ after: new Date(newest).toISOString() }));
  check("…and picks up a message that just arrived", fresh.body.data.some((i) => i.type === "patient_message" && i.text === "just now"));
  check("agent board: open chats, waiting over 30 min, replies today", me && me.openChats >= 1 && me.waitingOverSla >= 1 && me.repliesToday >= 1, JSON.stringify(me));
  check("agent board: average response time measured", me && me.avgResponseMinutes !== null, `avg ${me && me.avgResponseMinutes}m`);
  check("overview counts halfway drop-offs", k.droppedHalfwayToday >= 1, `dropped ${k.droppedHalfwayToday}`);
  check("overview has no booking figures any more", !Object.keys(k).some((key) => /book/i.test(key)) && ov.body.data.agents.every((a) => !("bookedToday" in a)), Object.keys(k).join(", "));

  const waiting = await call(sup.getConversations, q({ filter: "waiting" }));
  const rows = waiting.body?.data || [];
  const iLong = rows.findIndex((r) => r.id === long.id);
  const iShort = rows.findIndex((r) => r.id === short.id);
  check("'waiting' lists the newest first", iLong !== -1 && iShort !== -1 && iShort < iLong, `positions ${iShort}, ${iLong}`);
  const wall = (await call(sup.getConversations, q({ filter: "waiting", sort: "longest" }))).body.data.map((r) => r.id);
  check("…and the wall screen the longest wait first", wall.includes(long.id) && wall.indexOf(long.id) < wall.indexOf(short.id), wall.join());
  check("…flags the one over 30 minutes", rows[iLong]?.overSla === true && rows[iShort]?.overSla === false, `${rows[iLong]?.waitingMinutes}m / ${rows[iShort]?.waitingMinutes}m`);
  const mine = await call(sup.getConversations, q({ filter: "waiting", agentId: String(agent.id) }));
  check("filter by agent", mine.body.data.every((r) => r.assignedAgent?.id === agent.id) && mine.body.data.some((r) => r.id === long.id));
  const unassigned = await call(sup.getConversations, q({ filter: "waiting", agentId: "unassigned" }));
  check("filter unassigned", unassigned.body.data.every((r) => !r.assignedAgent) && unassigned.body.data.some((r) => r.id === short.id));

  // Both are browsing (the flow answered them); one left before the end.
  await prisma.conversation.updateMany({ where: { id: { in: [doneConv.id, dropConv.id] } }, data: { awaitingReplySince: null, browsingAt: new Date() } });
  const halfway = await call(sup.getConversations, q({ filter: "browsing", halfway: "1" }));
  check("'dropped halfway' shows the expired flow", halfway.body.data.some((r) => r.id === dropConv.id && r.flow?.droppedHalfway));
  check("…but not the one that finished", !halfway.body.data.some((r) => r.id === doneConv.id));
  // A patient who wrote two days ago and was never answered is in After 24h.
  const cold = await patientWrites(phone(), "hello? (2 days ago)");
  await prisma.conversation.update({ where: { id: cold.id }, data: { awaitingReplySince: new Date(Date.now() - 48 * 60 * MIN), lastMessageAt: new Date(Date.now() - 48 * 60 * MIN), lastCustomerMessageAt: new Date(Date.now() - 48 * 60 * MIN) } });
  const w2 = await call(sup.getConversations, q({ filter: "waiting" }));
  const c2 = await call(sup.getConversations, q({ filter: "after_24h" }));
  const w3 = await call(sup.getConversations, q({ filter: "waiting", sort: "longest", late: "0" }));
  const place = (r, c) => r.body.data.findIndex((x) => x.id === c.id);
  check("a patient past the 24 hours is in 'waiting' too, under the newer ones", place(w2, short) !== -1 && place(w2, short) < place(w2, cold));
  check("…but not on the wall screen", place(w3, cold) === -1 && place(w3, short) !== -1);
  check("…and in 'after_24h', without those who can still be answered", c2.body.data.some((r) => r.id === cold.id) && !c2.body.data.some((r) => r.id === short.id));
  const ov2 = await call(sup.getOverview, q({}));
  // Each count is exactly its tab (patients).
  check("…and each tab has its own number", ov2.body.data.kpis.after24h >= 1 && ov2.body.data.kpis.after24h === c2.body.pagination.total && ov2.body.data.kpis.waiting === w2.body.pagination.total && ov2.body.data.kpis.waitingInTime === w3.body.pagination.total && ov2.body.data.kpis.longestWaitMinutes >= ov2.body.data.kpis.longestInTimeMinutes, JSON.stringify(ov2.body.data.kpis) + ` / tabs ${w2.body.pagination.total} ${c2.body.pagination.total}`);

  // The same patient on a second line: one row, the other chat attached.
  const second = await prisma.whatsAppNumber.create({ data: { label: "Supervision check B", phoneNumberId: PNID + "_b", wabaId: "waba_sv", tokenEnvKey: "WHATSAPP_TOKEN_SUPERVISIONCHECK" } });
  made.numbers.push(second.id);
  const twin = await prisma.conversation.create({ data: { customerId: long.customerId, whatsappNumberId: second.id, lastMessage: "also here", lastMessageAt: new Date(Date.now() - 60 * MIN), lastSenderType: "CUSTOMER", lastCustomerMessageAt: new Date(Date.now() - 60 * MIN), awaitingReplySince: new Date(Date.now() - 60 * MIN) } });
  const all = await call(sup.getConversations, req(supervisor, { query: { filter: "waiting" } }));
  const rowsFor = all.body.data.filter((r) => r.customer.id === long.customerId);
  check("a patient on two lines is ONE row", rowsFor.length === 1, `${rowsFor.length} rows`);
  // The line they wrote on last is the row.
  check("…with the other line's chat attached", rowsFor[0]?.id === long.id && rowsFor[0]?.otherChats?.some((o) => o.id === twin.id && o.whatsappNumber.id === second.id));
  const tl2 = await call(sup.getConversationTimeline, req(supervisor, { params: { id: String(long.id) } }));
  check("…and the detail pane lists their chat on the other line", tl2.body.data.otherChats.some((o) => o.id === twin.id));

  const fu = await call(sup.getConversations, q({ filter: "follow_up" }));
  const fuRow = fu.body.data.find((r) => r.id === convId);
  check("'follow-ups' shows the chat, flagged overdue", fuRow && fuRow.followUpOverdue === true);

  const tl = await call(sup.getConversationTimeline, req(supervisor, { params: { id: String(convId) } }));
  const t = tl.body?.data;
  check("timeline: latest messages with who sent them", t && t.messages.length >= 4 && t.messages.some((m) => m.senderType === "AGENT" && m.sender?.id === agent.id));
  const wrote = await prisma.message.count({ where: { conversationId: convId, senderType: "AGENT", senderId: agent.id } });
  check("timeline: every agent who wrote, with how many messages", t && t.agents.length >= 1 && t.agents.find((a) => a.user.id === agent.id)?.messages === wrote && !("passwordHash" in t.agents[0].user), JSON.stringify(t?.agents));
  check("timeline: nobody listed when no agent wrote", (await call(sup.getConversationTimeline, req(supervisor, { params: { id: String(short.id) } }))).body.data.agents.length === 0);
  check("timeline: each wait and how long the reply took", t && t.waits.some((w) => w.repliedBy && w.minutes >= 0) && t.waits.some((w) => w.stillWaiting === false));
  check("timeline: notes and history", t && t.notes.length >= 1 && t.history.some((h) => h.action === "conversation.outcome_set"));
}

// ── run ─────────────────────────────────────────────────────────────────────

async function main() {
  try {
    const mk = async (username, role) => {
      const u = await prisma.user.create({ data: { username, name: username, passwordHash: "x", role } });
      made.users.push(u.id);
      return u;
    };
    const agent = await mk("sv_agent", "AGENT");
    const agent2 = await mk("sv_agent2", "AGENT");
    const supervisor = await mk("sv_super", "SUPERVISOR");
    const admin = await mk("sv_admin", "ADMIN");
    const number = await prisma.whatsAppNumber.create({ data: { label: "Supervision check", phoneNumberId: PNID, wabaId: "waba_sv", tokenEnvKey: "WHATSAPP_TOKEN_SUPERVISIONCHECK" } });
    made.numbers.push(number.id);
    numbers.invalidate();
    ctx = { agent, agent2, supervisor, admin, number };

    await roles();
    const convId = await waitingBookkeeping();
    await outcomes(convId);
    await notes(convId);
    await supervisionViews(convId);
  } catch (err) {
    check("check ran without crashing", false, err.stack || err.message);
  } finally {
    const custs = await prisma.customer.findMany({ where: { phone: { startsWith: TAG } }, select: { id: true } });
    const customerIds = custs.map((c) => c.id);
    const convs = await prisma.conversation.findMany({ where: { OR: [{ customerId: { in: customerIds } }, { whatsappNumberId: { in: made.numbers } }] }, select: { id: true } });
    const convIds = convs.map((c) => c.id);
    await prisma.flowRun.deleteMany({ where: { conversationId: { in: convIds } } });
    await prisma.flow.deleteMany({ where: { id: { in: made.flows } } });
    await prisma.conversationNote.deleteMany({ where: { conversationId: { in: convIds } } });
    await prisma.message.deleteMany({ where: { conversationId: { in: convIds } } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ targetType: "conversation", targetId: { in: convIds } }, { actorId: { in: made.users } }] } });
    await prisma.conversation.deleteMany({ where: { id: { in: convIds } } });
    await prisma.customerOptOut.deleteMany({ where: { customerId: { in: customerIds } } });
    await prisma.customer.deleteMany({ where: { id: { in: customerIds } } });
    await prisma.webhookEvent.deleteMany({ where: { payload: { path: ["entry", "0", "id"], equals: "waba_sv" } } });
    await prisma.whatsAppNumber.deleteMany({ where: { id: { in: made.numbers } } });
    await prisma.user.deleteMany({ where: { id: { in: made.users } } });
    numbers.invalidate();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  await prisma.$disconnect();
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error(`${R}Check crashed:${RESET}`, err);
  await prisma.$disconnect();
  process.exit(1);
});

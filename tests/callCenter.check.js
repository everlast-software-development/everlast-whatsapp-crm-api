// Call center check: where a chat goes (Waiting, My chats, Browsing), who may
// write in it, and what the team sees — driving the REAL webhook, flow engine,
// send, resolve, inbox and supervision handlers with Meta faked.
//
// Creates only its own tagged rows (a throwaway number, phones starting TAG,
// users named cc_*) and deletes exactly those in a finally block.
//
//   npm run check:call-center

process.env.QUIET_HOURS_FORCE_ENV = "1";
process.env.QUIET_HOURS_START = "00:00"; // every minute is working time
process.env.QUIET_HOURS_END = "00:00";
process.env.APP_SETTINGS_IGNORE_SAVED = "1";
process.env.FLOW_TYPING_PAUSE_MS = "0";
process.env.WHATSAPP_TOKEN_CALLCENTERCHECK = "fake-token";

const fakeMeta = require("./support/fakeMeta");
fakeMeta.install();
require("dotenv").config({ path: __dirname + "/../config.env", quiet: true });

const prisma = require("../config/prisma");
const numbers = require("../utils/whatsappNumbers");
const { roleHasPermission } = require("../config/permissions");
const { receiveWhatsAppMessage } = require("../modules/webhooks/webhook.controller");
const { sendMessage } = require("../modules/messages/message.controller");
const conv = require("../modules/conversations/conversation.controller");
const sup = require("../modules/supervision/supervision.controller");

const RESET = "\x1b[0m", G = "\x1b[32m", R = "\x1b[31m", D = "\x1b[90m", B = "\x1b[1m";
const TAG = "999571";
const PNID = "__call_center_check_pnid__";
const WABA = "waba_call_center_check";
let pass = 0, fail = 0, seq = 0;
function check(name, ok, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? `${G}PASS` : `${R}FAIL`}${RESET} ${name}  ${D}${ok ? "" : detail}${RESET}`);
}
const section = (t) => console.log(`\n${B}${t}${RESET}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const phone = () => `${TAG}${String(++seq).padStart(5, "0")}`;
const made = { users: [] };
let number, flow, campaign, template;

function call(handler, req) {
  return new Promise((resolve) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(body) { resolve({ code: this.code, data: body.data, body }); } };
    Promise.resolve(handler(req, res, (err) => resolve({ error: err, code: err.errorCode || err.statusCode }))).catch((err) => resolve({ error: err }));
  });
}
const req = (user, extra = {}) => ({ params: {}, query: {}, body: {}, user, numberId: number.id, number, ...extra });

async function inbound(from, message) {
  const body = { entry: [{ id: WABA, changes: [{ field: "messages", value: {
    metadata: { phone_number_id: PNID },
    contacts: [{ wa_id: from, profile: { name: `CC ${from.slice(-3)}` } }],
    messages: [{ from, id: `wamid.cc.${Date.now()}.${++seq}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
  } }] }] };
  await receiveWhatsAppMessage({ body }, { sendStatus: () => {} });
  await wait(250); // the flow answers after Meta's 200
  const customer = await prisma.customer.findUnique({ where: { phone: from } });
  return prisma.conversation.findFirst({ where: { customerId: customer.id, whatsappNumberId: number.id } });
}
const writes = (from, text) => inbound(from, { type: "text", text: { body: text } });
// The campaign's own button, and a button of a message the flow sent.
const tapsCampaign = (from, wamid, title) => inbound(from, { type: "button", button: { text: title, payload: title }, context: { id: wamid } });
const tapsFlow = async (chat, node, option, title) => {
  const run = await prisma.flowRun.findFirst({ where: { conversationId: chat.id }, orderBy: { startedAt: "desc" } });
  const { phone: from } = await prisma.customer.findUnique({ where: { id: chat.customerId } });
  return inbound(from, { type: "interactive", interactive: { type: "button_reply", button_reply: { id: `f:${run.id}:${node}:${option}`, title } } });
};

const read = (id) => prisma.conversation.findUnique({ where: { id } });
const send = async (user, chat, content, extra = {}) => call(sendMessage, req(user, { body: { conversationId: chat.id, content, ...extra } }));
const lastMessageId = async (chat) => (await prisma.message.findFirst({ where: { conversationId: chat.id }, orderBy: { id: "desc" } })).id;
const inView = async (user, view, chat, query = {}) => {
  const r = await call(conv.getAllConversations, req(user, { query: { view, limit: "100", ...query } }));
  if (r.error) throw r.error;
  return r.data.some((c) => c.id === chat.id);
};
const inPlace = async (user, filter, chat, query = {}) => {
  const r = await call(sup.getConversations, { ...req(user), query: { filter, numberId: String(number.id), ...query } });
  if (r.error) throw r.error;
  return r.data.some((c) => c.id === chat.id);
};
const status = (user, value) => prisma.user.update({ where: { id: user.id }, data: { status: value } });
const resolve = (user, chat) => call(conv.changeConversationStatus, req(user, { params: { id: String(chat.id) }, body: { status: "RESOLVED" } }));

// A patient the campaign reached.
async function reached() {
  const p = phone();
  const customer = await prisma.customer.create({ data: { phone: p, name: `CC ${p.slice(-3)}` } });
  const chat = await prisma.conversation.create({ data: { customerId: customer.id, whatsappNumberId: number.id, status: "RESOLVED", hiddenUntilReply: true } });
  const wamid = `wamid.cc.campaign.${++seq}`;
  const message = await prisma.message.create({ data: { conversationId: chat.id, senderType: "AGENT", content: "offer", status: "SENT", whatsappMessageId: wamid } });
  await prisma.campaignRecipient.create({ data: { campaignId: campaign.id, customerId: customer.id, status: "SENT", sentAt: new Date(Date.now() - 1000), messageId: message.id } });
  return { phone: p, wamid, chat };
}

async function setup() {
  const mk = async (username, role, st = "ONLINE") => {
    const u = await prisma.user.create({ data: { username, name: username, passwordHash: "x", role, status: st } });
    made.users.push(u.id);
    return u;
  };
  const people = {
    aya: await mk("cc_aya", "AGENT"), omar: await mk("cc_omar", "AGENT"),
    lead: await mk("cc_lead", "SUPERVISOR"), admin: await mk("cc_admin", "ADMIN"),
  };
  number = await prisma.whatsAppNumber.create({ data: { label: "call center check", phoneNumberId: PNID, wabaId: WABA, displayPhoneNumber: "+999571000000", tokenEnvKey: "WHATSAPP_TOKEN_CALLCENTERCHECK" } });
  numbers.invalidate();
  const at = { x: 0, y: 0 };
  flow = await prisma.flow.create({ data: { name: "CC flow", createdById: people.admin.id, forgiving: true, graph: {
    nodes: [
      { id: "t", type: "trigger", position: at, data: { buttons: [{ id: "b1", title: "See offers" }, { id: "b2", title: "Contact us" }] } },
      { id: "m", type: "message", position: at, data: { text: "Our offers", variable: "offer", buttons: [{ id: "laser", title: "Laser offer" }, { id: "agent", title: "Talk to us" }] } },
      { id: "p", type: "message", position: at, data: { text: "Laser is 500", buttons: [{ id: "back", title: "Back" }] } },
      { id: "a", type: "assign", position: at, data: { text: "An agent will answer", agentId: people.omar.id } },
    ],
    edges: [
      { id: "1", source: "t", sourceHandle: "btn:b1", target: "m" }, { id: "2", source: "t", sourceHandle: "btn:b2", target: "a" },
      { id: "3", source: "m", sourceHandle: "btn:laser", target: "p" }, { id: "4", source: "m", sourceHandle: "btn:agent", target: "a" },
      { id: "5", source: "p", sourceHandle: "btn:back", target: "m" },
    ],
  } } });
  template = await prisma.template.create({ data: { name: "cc_check_offer", body: "offer", wabaId: WABA } });
  campaign = await prisma.campaign.create({ data: { name: "CC New Year", templateId: template.id, whatsappNumberId: number.id, createdById: people.admin.id, flowId: flow.id, status: "COMPLETED" } });
  return people;
}

async function browsing({ aya, omar, lead, admin }) {
  section("Browsing, and asking for an agent");
  const a = await reached();
  let chat = await tapsCampaign(a.phone, a.wamid, "See offers");
  check("tapping the campaign's button goes to Browsing", (await inView(aya, "browsing", chat)) && !(await inView(aya, "waiting", chat)), JSON.stringify(chat));
  check("a first answer to a campaign isn't 'came back'", chat.reopenedAt === null && chat.lastCampaignId === campaign.id && chat.assignedAgentId === null);
  chat = await tapsFlow(chat, "m", "laser", "Laser offer");
  check("the last tap and interest are kept", chat.lastTap === "Laser offer" && chat.interest === "Laser offer", `${chat.lastTap} / ${chat.interest}`);
  check("Browsing filters: campaign, interest, active, can still write", await inView(aya, "browsing", chat, { campaignId: String(campaign.id), interest: "Laser offer", active: "1", canWrite: "1" }));
  check("another interest hides it", !(await inView(aya, "browsing", chat, { interest: "Botox" })));
  check("same place in Supervision", await inPlace(lead, "browsing", chat));
  const lines = await call(conv.getLineCounts, req(aya));
  check("browsing isn't unread work", chat.unreadCount > 0 && lines.data.find((l) => l.id === number.id).unreadChats === 0, JSON.stringify(lines.data));

  chat = await tapsFlow(chat, "m", "agent", "Talk to us");
  const askedAt = chat.awaitingReplySince;
  check("asking for an agent goes to Waiting", (await inView(aya, "waiting", chat, { reason: "asked" })) && !(await inView(aya, "browsing", chat)));
  check("nobody is given the chat, even when the step names a person", chat.assignedAgentId === null && chat.handedOffAt !== null);
  chat = await tapsFlow(chat, "p", "back", "Back");
  check("tapping again keeps them in Waiting with the same waiting time", (await inView(aya, "waiting", chat)) && chat.awaitingReplySince.getTime() === askedAt.getTime());
  check("the bot did answer that tap", chat.lastTap === "Back" && chat.lastSenderType === "BOT", `${chat.lastTap} ${chat.lastSenderType}`);

  const j = (await call(conv.getJourney, req(aya, { params: { id: String(chat.id) } }))).data;
  check("the journey: campaign, taps, asked for an agent",
    j.steps.map((s) => s.kind).join() === "campaign,tap,tap,tap,asked,tap" && j.steps[0].text === "CC New Year" && j.steps[2].text === "Laser offer" && j.stillWaiting,
    JSON.stringify(j));

  section("After an agent answers");
  await send(aya, chat, "Hello, how can I help?");
  chat = await read(chat.id);
  check("the first message makes the chat hers", chat.assignedAgentId === aya.id && (await inView(aya, "mine", chat)) && !(await inView(aya, "waiting", chat)));
  const j2 = (await call(conv.getJourney, req(aya, { params: { id: String(chat.id) } }))).data;
  check("the journey says who answered", j2.answered?.by.id === aya.id && !j2.stillWaiting);
  chat = await tapsFlow(chat, "m", "laser", "Laser offer");
  check("tapping now stays in My chats, quiet, never Browsing",
    chat.assignedAgentId === aya.id && chat.awaitingReplySince === null && !(await inView(omar, "browsing", chat)) && (await inView(aya, "mine", chat)));
  chat = await tapsFlow(chat, "m", "agent", "Talk to us");
  check("asking for an agent again: her chat needs a reply", chat.assignedAgentId === aya.id && chat.awaitingReplySince !== null && !(await inView(omar, "waiting", chat)));
  await send(aya, chat, "Sure");

  await resolve(aya, chat);
  chat = await read(chat.id);
  check("resolving: no agent, not waiting, not browsing", chat.assignedAgentId === null && chat.awaitingReplySince === null && chat.browsingAt === null);
  chat = await tapsFlow(chat, "m", "laser", "Laser offer");
  check("a tap after that starts fresh in Browsing", chat.status === "OPEN" && (await inView(aya, "browsing", chat)));
  await prisma.conversation.update({ where: { id: chat.id }, data: { status: "RESOLVED", awaitingReplySince: null, browsingAt: null } });
  await prisma.flowRun.updateMany({ where: { conversationId: chat.id, status: "ACTIVE" }, data: { status: "COMPLETED", currentNodeId: null } });
  chat = await writes(a.phone, "I have a question");
  check("writing after that goes to Waiting, as 'came back'", chat.status === "OPEN" && (await inView(omar, "waiting", chat, { reason: "back" })));
  await send(admin, chat, "Hi from the admin", { lastSeenMessageId: await lastMessageId(chat) });
  chat = await read(chat.id);
  check("an admin answers without owning the chat", chat.assignedAgentId === null && chat.awaitingReplySince === null);

  const s = await reached();
  const stopped = await writes(s.phone, "STOP");
  check("STOP makes nobody wait and reopens nothing", stopped.awaitingReplySince === null && stopped.status === "RESOLVED" && !(await inView(aya, "waiting", stopped)), stopped.status);
  const o = await reached();
  const out = await tapsCampaign(o.phone, o.wamid, "See offers");
  await prisma.customerOptOut.create({ data: { customerId: out.customerId, whatsappNumberId: number.id, source: "MANUAL" } });
  check("an opted-out patient isn't in Browsing (inbox and Supervision)", !(await inView(aya, "browsing", out)) && !(await inPlace(lead, "browsing", out)));
}

async function sending({ aya, omar, lead, admin }) {
  section("Two people, one patient");
  let chat = await writes(phone(), "hello");
  let seen = await lastMessageId(chat);
  const both = await Promise.all([send(aya, chat, "from aya", { lastSeenMessageId: seen }), send(omar, chat, "from omar", { lastSeenMessageId: seen })]);
  const sent = both.filter((r) => r.code === 201);
  check("both press Send together: one message goes out", sent.length === 1 && both.some((r) => r.code === "COLLEAGUE_REPLIED"), both.map((r) => r.code).join());
  chat = await read(chat.id);
  const winner = sent[0].data.senderId === aya.id ? aya : omar;
  const other = winner === aya ? omar : aya;
  check("the one who got through has the chat", chat.assignedAgentId === winner.id);
  const again = await send(winner, chat, "one more thing", { lastSeenMessageId: seen });
  check("your own second message is never stopped", again.code === 201, String(again.code));
  check("a colleague can't write in it while the owner is online, confirmed or not",
    (await send(other, chat, "x", { lastSeenMessageId: await lastMessageId(chat), confirmOtherOwner: true })).code === "OWNER_ONLINE");

  seen = await lastMessageId(chat);
  const ask = await send(lead, chat, "supervisor", { lastSeenMessageId: seen });
  check("a supervisor is asked first", ask.code === "ASSIGNED_TO_OTHER", String(ask.code));
  const sup1 = await send(lead, chat, "supervisor", { lastSeenMessageId: seen, confirmOtherOwner: true });
  chat = await read(chat.id);
  check("and may reply anyway without taking it", sup1.code === 201 && chat.assignedAgentId === winner.id);
  check("the owner, writing meanwhile, sees it first", (await send(winner, chat, "me too", { lastSeenMessageId: seen })).code === "COLLEAGUE_REPLIED");
  check("the admin too", (await send(admin, chat, "admin", { lastSeenMessageId: seen, confirmOtherOwner: true })).code === "COLLEAGUE_REPLIED");
  check("and an old browser tab that says nothing", (await send(winner, chat, "me too")).code === "COLLEAGUE_REPLIED");
  check("after reading it, the message goes", (await send(winner, chat, "me too", { lastSeenMessageId: await lastMessageId(chat) })).code === 201);

  const fresh = await writes(phone(), "hi");
  seen = await lastMessageId(fresh);
  const adminAndAgent = await Promise.all([send(admin, fresh, "admin", { lastSeenMessageId: seen }), send(aya, fresh, "agent", { lastSeenMessageId: seen })]);
  check("an admin and an agent together: one message goes out", adminAndAgent.filter((r) => r.code === 201).length === 1, adminAndAgent.map((r) => r.code).join());

  section("The owner is offline");
  const p = phone();
  let away = await writes(p, "hello");
  await send(omar, away, "Hi, Omar here");
  await status(omar, "OFFLINE");
  away = await read(away.id);
  check("quiet: stays his, not in Waiting", !(await inView(aya, "waiting", away)));
  check("quiet: a colleague is asked first", (await send(aya, away, "x", { lastSeenMessageId: await lastMessageId(away) })).code === "ASSIGNED_TO_OTHER");
  away = await writes(p, "are you there?");
  check("the patient writes: in Waiting for everyone, marked with him", (await inView(aya, "waiting", away, { reason: "away" })) && away.assignedAgentId === omar.id && (await inPlace(lead, "waiting", away)));
  await send(aya, away, "Hi, this is Aya", { lastSeenMessageId: await lastMessageId(away) });
  away = await read(away.id);
  check("the first to answer takes it over", away.assignedAgentId === aya.id && !(await inView(omar, "waiting", away)));
  await status(omar, "ONLINE");

  section("Failed sends and resolved chats");
  const fp = phone();
  let failed = await writes(fp, "hello");
  fakeMeta.setScript({ [fp]: [{ code: 131026 }, "ok"] });
  const f = await send(aya, failed, "hello");
  failed = await read(failed.id);
  check("WhatsApp refuses it: the chat isn't hers and still waits", f.data.status === "FAILED" && failed.assignedAgentId === null && failed.awaitingReplySince !== null);
  await send(aya, failed, "hello again");
  await resolve(aya, failed);
  await send(aya, failed, "one more thing");
  failed = await read(failed.id);
  check("writing in a resolved chat reopens it in My chats", failed.status === "OPEN" && failed.assignedAgentId === aya.id && (await inView(aya, "mine", failed)));
  await resolve(aya, failed);
  await send(admin, failed, "from the admin", { lastSeenMessageId: await lastMessageId(failed) });
  failed = await read(failed.id);
  check("an admin writing in one leaves it resolved", failed.status === "RESOLVED" && failed.assignedAgentId === null);

  section("Resolving many");
  const [p1, p2, p3] = [phone(), phone(), phone()];
  const list = [];
  for (const x of [p1, p2, p3]) {
    const c = await writes(x, "hello");
    await send(x === p3 ? omar : aya, c, "hi");
    list.push(await read(c.id));
  }
  await writes(p2, "wait, another question");
  const many = (await call(conv.resolveMany, req(aya, { body: { chats: list.map((c) => ({ id: c.id, lastCustomerMessageAt: c.lastCustomerMessageAt })) } }))).data;
  check("hers are resolved, one the patient wrote in again isn't, nor a colleague's",
    many.resolved.join() === String(list[0].id) && many.wroteAgain.join() === String(list[1].id) && many.notYours.join() === String(list[2].id), JSON.stringify(many));
}

async function supervision({ aya, omar, lead, admin }) {
  section("Counts and the team");
  const q = { query: { numberId: String(number.id) } };
  const over = (await call(sup.getOverview, { ...req(lead), ...q })).data;
  const counts = (await call(conv.getConversationCounts, req(aya))).data;
  const total = async (filter) => (await call(sup.getConversations, { ...req(lead), query: { ...q.query, filter } })).body.pagination.total;
  check("Waiting is the same number everywhere", over.kpis.waiting === counts.waiting && (await total("waiting")) === counts.waiting, `${over.kpis.waiting} ${counts.waiting}`);
  check("so is Browsing", over.kpis.browsing === counts.browsing && (await total("browsing")) === counts.browsing, `${over.kpis.browsing} ${counts.browsing}`);
  const card = over.agents.find((a) => a.id === aya.id);
  const quiet = await prisma.conversation.count({ where: { whatsappNumberId: number.id, assignedAgentId: aya.id, status: { not: "RESOLVED" }, awaitingReplySince: null } });
  check("an agent's card counts answered but not resolved", quiet > 0 && card.answeredNotResolved === quiet, `${card.answeredNotResolved} ${quiet}`);
  check("a supervisor doesn't see admins, and sees themselves", !over.agents.some((a) => a.id === admin.id) && over.agents.some((a) => a.id === lead.id));
  const asAdmin = (await call(sup.getOverview, { ...req(admin), ...q })).data;
  check("the admin sees their own card, online", asAdmin.agents.find((a) => a.id === admin.id)?.status === "ONLINE");
  const options = (await call(conv.getFilterOptions, req(aya, { query: { view: "browsing" } }))).data;
  const supOptions = (await call(sup.getFilterOptions, { ...req(lead), query: { ...q.query, filter: "waiting" } })).data;
  check("filters offer campaign names to the call center", Array.isArray(options.campaigns) && Array.isArray(supOptions.campaigns));
  check("a wrong filter value is refused", (await call(conv.getAllConversations, req(aya, { query: { view: "waiting", wait: "nope" } }))).code === 400);
  for (const [query, view] of [[{ wait: "lt15" }, "waiting"], [{ wait: "gt1d" }, "waiting"], [{ closing: "1" }, "waiting"], [{ halfway: "1" }, "browsing"]]) {
    const r = await call(sup.getConversations, { ...req(lead), query: { ...q.query, filter: view, ...query } });
    check(`filter ${JSON.stringify(query)} works`, !r.error, r.error?.message);
  }
  const owned = await prisma.conversation.findFirst({ where: { whatsappNumberId: number.id, assignedAgentId: aya.id, status: { not: "RESOLVED" } } });
  await prisma.conversation.update({ where: { id: owned.id }, data: { awaitingReplySince: new Date() } });
  const kpis = async () => (await call(sup.getOverview, { ...req(lead), ...q })).data.kpis;
  const here = await kpis();
  await status(aya, "OFFLINE");
  const away = await kpis();
  await status(aya, "ONLINE");
  check("a patient is counted once: with their agent, or in Waiting while the agent is offline",
    here.waitingWithAgents > away.waitingWithAgents && here.waiting + here.waitingWithAgents === away.waiting + away.waitingWithAgents,
    JSON.stringify([here.waiting, here.waitingWithAgents, away.waiting, away.waitingWithAgents]));

  const one = await call(conv.getConversation, req(aya, { params: { id: String(owned.id) } }));
  check("a chat can be opened from a link, with its patient and agent", one.data?.id === owned.id && one.data.customer?.phone && one.data.assignedAgent?.id === aya.id, one.error?.message);
  const elsewhere = await call(conv.getConversation, req(aya, { params: { id: String(owned.id) }, numberId: number.id + 1 }));
  check("not from another line", elsewhere.error?.statusCode === 404, String(elsewhere.code));
  const chat = (await call(sup.getConversations, { ...req(lead), query: { ...q.query, filter: "all" } })).data[0];
  check("a chat opens in Supervision", Boolean((await call(sup.getConversationTimeline, { ...req(lead), params: { id: String(chat.id) } })).data?.id));

  // Every tab shows its number before it is opened, and it is the number of
  // rows the tab then lists.
  const TABS = ["waiting", "with_agents", "browsing", "follow_up", "resolved", "all"];
  const phone = chat.customer.phone;
  for (const [name, extra] of [["everyone", {}], ["one agent", { agentId: String(aya.id) }], ["no agent", { agentId: "unassigned" }], ["a period", { days: "1" }], ["a search", { search: phone }]]) {
    const query = { ...q.query, ...extra };
    const counts = (await call(sup.getCounts, { ...req(lead), query })).data;
    const listed = {};
    for (const filter of TABS) {
      let total;
      const out = { status() { return out; }, json(b) { total = b.pagination.total; return out; } };
      await sup.getConversations({ ...req(lead), query: { ...query, filter } }, out, (err) => { throw err; });
      listed[filter] = total;
    }
    check(`tab numbers match their lists (${name})`, listed.all > 0 && TABS.every((t) => counts?.[t] === listed[t]), JSON.stringify([counts, listed]));
  }

  const can = (role, p) => roleHasPermission(role, p);
  check("supervisors: no campaigns, flows or number health", !["campaign:read", "flow:results", "number:health"].some((p) => can("SUPERVISOR", p)));
  check("marketing and directors keep number health", can("MARKETING", "number:health") && can("DIRECTOR", "number:health"));
}

async function cleanUp() {
  if (number) {
    const chats = await prisma.conversation.findMany({ where: { whatsappNumberId: number.id }, select: { id: true } });
    const ids = chats.map((c) => c.id);
    await wait(300); // audit rows are written without waiting
    await prisma.auditLog.deleteMany({ where: { targetType: "conversation", targetId: { in: ids } } });
    await prisma.errorLog.deleteMany({ where: { conversationId: { in: ids } } }).catch(() => {});
    await prisma.flowRun.deleteMany({ where: { conversationId: { in: ids } } });
    if (campaign) await prisma.campaignRecipient.deleteMany({ where: { campaignId: campaign.id } });
    await prisma.message.deleteMany({ where: { conversationId: { in: ids } } });
    await prisma.conversation.deleteMany({ where: { id: { in: ids } } });
    await prisma.webhookEvent.deleteMany({ where: { payload: { path: ["entry", "0", "id"], equals: WABA } } });
  }
  if (campaign) await prisma.campaign.delete({ where: { id: campaign.id } });
  if (flow) await prisma.flow.delete({ where: { id: flow.id } });
  if (template) await prisma.template.delete({ where: { id: template.id } });
  await prisma.customerOptOut.deleteMany({ where: { customer: { phone: { startsWith: TAG } } } });
  await prisma.customer.deleteMany({ where: { phone: { startsWith: TAG } } });
  if (number) await prisma.whatsAppNumber.delete({ where: { id: number.id } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  numbers.invalidate();
}

(async () => {
  const log = console.log;
  console.log = (...a) => { if (!/^(Webhook|\[)/.test(String(a[0]))) log(...a); };
  try {
    const people = await setup();
    await browsing(people);
    await sending(people);
    await supervision(people);
  } catch (err) {
    check("check ran without crashing", false, err.stack || err.message);
  } finally {
    await cleanUp().catch((err) => console.error("clean-up failed:", err.message));
  }
  log(`\n${pass} passed, ${fail} failed`);
  await prisma.$disconnect();
  process.exit(fail > 0 ? 1 : 0);
})();

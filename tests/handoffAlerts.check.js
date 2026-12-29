// Alerts for patients who asked for a person: saved when a flow hands the chat
// over, listed for anyone who logs in later, gone once someone answers.
//
// Drives the REAL webhook handler with a Meta-shaped payload. Creates only its
// own tagged rows and deletes exactly those in a finally block.
//
//   npm run check:handoff-alerts

require("dotenv").config({ path: __dirname + "/../config.env", quiet: true });
const prisma = require("../config/prisma");
require("../utils/appSettings").overrideSettingForTest("chatAssigning", { enabled: false }); // the team in this database gets none of these chats
const numbers = require("../utils/whatsappNumbers");
const { receiveWhatsAppMessage } = require("../modules/webhooks/webhook.controller");
const conv = require("../modules/conversations/conversation.controller");
const { staffReplied, patientWroteData } = require("../utils/followUp");

const RESET = "\x1b[0m", G = "\x1b[32m", R = "\x1b[31m", D = "\x1b[90m";
const PNID = "__handoff_alerts_check__";
const PHONE = "999777000001";

let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? `${G}PASS` : `${R}FAIL`}${RESET} ${name}  ${D}${detail}${RESET}`);
}

let seq = 0;
async function patientWrites(text) {
  const body = { entry: [{ id: "waba_handoff_check", changes: [{ field: "messages", value: {
    metadata: { phone_number_id: PNID },
    contacts: [{ wa_id: PHONE, profile: { name: "Handoff Check" } }],
    messages: [{ id: `wamid.handoff_check_${Date.now()}_${++seq}`, from: PHONE, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
  } }] }] };
  const res = { sendStatus() { return this; }, status() { return this; }, json() { return this; }, send() { return this; }, end() { return this; } };
  await receiveWhatsAppMessage({ body, headers: {} }, res, (err) => { if (err) throw err; });
  await new Promise((r) => setTimeout(r, 1500)); // the flow runs after Meta's 200
}

const listAs = (user) => new Promise((resolve, reject) => {
  const res = { status() { return this; }, json(b) { resolve(b.data); } };
  conv.getHandoffAlerts({ user }, res, reject);
});

async function main() {
  const made = { users: [], number: null, flow: null };
  try {
    const user = async (username, role) => {
      const u = await prisma.user.create({ data: { username, name: username, role, passwordHash: "x", status: "OFFLINE" } });
      made.users.push(u.id);
      return u;
    };
    const agent = await user("ha_agent", "AGENT");
    const lead = await user("ha_lead", "SUPERVISOR");
    const number = await prisma.whatsAppNumber.create({ data: { label: "handoff check", phoneNumberId: PNID, wabaId: "waba_handoff_check", displayPhoneNumber: "+999777000000", tokenEnvKey: "WHATSAPP_TOKEN_HANDOFF_CHECK" } });
    made.number = number.id;
    numbers.invalidate();
    const seenBy = async (u) => (await listAs(u)).filter((a) => a.whatsappNumberId === number.id);
    // Nobody has the chat yet: the supervisor is who can do something about it.
    const mine = () => seenBy(lead);

    // A chat whose flow is waiting for an answer, with "hand to the team" next.
    await patientWrites("hello");
    const c = await prisma.conversation.findFirst({ where: { whatsappNumberId: number.id } });
    check("an ordinary message raises no alert", (await mine()).length === 0);
    const flow = await prisma.flow.create({ data: { name: "Handoff check flow", createdById: agent.id, graph: {
      nodes: [
        { id: "q", type: "question", position: { x: 0, y: 0 }, data: { text: "Your name?", inputType: "text", saveAs: "name" } },
        { id: "a", type: "assign", position: { x: 0, y: 0 }, data: {} },
      ],
      edges: [{ id: "e", source: "q", sourceHandle: "next", target: "a" }],
    } } });
    made.flow = flow.id;
    const askForPerson = async () => {
      await prisma.flowRun.create({ data: { flowId: flow.id, conversationId: c.id, customerId: c.customerId, currentNodeId: "q", data: { answers: { offer: "Laser" }, path: [], steps: 0 } } });
      await patientWrites("Mona");
    };
    await askForPerson();

    let list = await mine();
    const first = list[0];
    check("with nobody online, the request is there for someone who logs in later",
      list.length === 1 && first.conversationId === c.id && first.agentId === null, JSON.stringify(first));
    check("not for an agent, who can't open a chat in Waiting", (await seenBy(agent)).length === 0);
    check("it says which flow and what about", first?.flowName === flow.name && first?.interest === "Laser");

    await patientWrites("anyone there?");
    list = await mine();
    check("the patient writing again keeps the same alert", list.length === 1 && list[0].at === first?.at);

    await prisma.conversation.update({ where: { id: c.id }, data: { assignedAgentId: agent.id } });
    check("given to an agent: it is on their list", (await seenBy(agent))[0]?.agentUsername === "ha_agent");
    check("and on the supervisor's while that agent is offline", (await mine())[0]?.agentUsername === "ha_agent");
    await prisma.user.update({ where: { id: agent.id }, data: { status: "ONLINE" } });
    check("not once they are here", (await mine()).length === 0);
    await prisma.conversation.update({ where: { id: c.id }, data: { assignedAgentId: null } });

    await staffReplied(c.id);
    check("a reply ends it", (await mine()).length === 0);
    const after = await prisma.conversation.findUnique({ where: { id: c.id } });
    await new Promise((r) => setTimeout(r, 20));
    await prisma.conversation.update({ where: { id: c.id }, data: patientWroteData(after) });
    check("a later message doesn't bring the old alert back", (await mine()).length === 0);

    await staffReplied(c.id);
    await askForPerson();
    list = await mine();
    check("asking for a person again is a new alert", list.length === 1 && list[0].at !== first?.at);

    await prisma.conversation.update({ where: { id: c.id }, data: { status: "RESOLVED" } });
    check("resolving the chat ends it", (await mine()).length === 0);

    await prisma.conversation.update({ where: { id: c.id }, data: { status: "OPEN", awaitingReplySince: new Date(Date.now() - 9 * 864e5), handoffAlertAt: new Date(Date.now() - 8 * 864e5) } });
    check("it stops after a week", (await mine()).length === 0);
  } catch (err) {
    check("check ran without crashing", false, err.stack || err.message);
  } finally {
    if (made.number) {
      const convs = await prisma.conversation.findMany({ where: { whatsappNumberId: made.number }, select: { id: true, customerId: true } });
      const ids = convs.map((x) => x.id);
      await prisma.auditLog.deleteMany({ where: { targetType: "conversation", targetId: { in: ids } } });
      await prisma.flowRun.deleteMany({ where: { conversationId: { in: ids } } });
      await prisma.message.deleteMany({ where: { conversationId: { in: ids } } });
      await prisma.conversation.deleteMany({ where: { id: { in: ids } } });
      await prisma.customer.deleteMany({ where: { id: { in: convs.map((x) => x.customerId) }, phone: { contains: PHONE } } });
      await prisma.webhookEvent.deleteMany({ where: { payload: { path: ["entry", "0", "id"], equals: "waba_handoff_check" } } });
    }
    if (made.flow) await prisma.flow.deleteMany({ where: { id: made.flow } });
    if (made.number) await prisma.whatsAppNumber.deleteMany({ where: { id: made.number } });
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

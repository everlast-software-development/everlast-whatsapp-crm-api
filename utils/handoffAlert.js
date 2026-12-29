// "<Name> wants to talk to an agent", kept until someone answers.
//
// Told to the agent whose chat it is. With nobody there to answer — no agent
// online, or theirs is offline — it goes to the supervisors and admins instead,
// who can assign it: agents can't open a chat in Waiting.
//
// The live alert ("flow.handoff") only reaches people who are online at that
// moment. It is saved on the chat too, so whoever logs in later still gets it
// (GET /api/conversations/handoff-alerts, read by the frontend's
// HandoffNotifier). Nothing has to clear it: an alert counts only while the
// patient has been waiting since before it was raised, so a reply or resolving
// the chat ends it, and a later message from the patient doesn't bring it back.

const prisma = require("../config/prisma");
const { logError } = require("./errorLog");
const { emitToUser, emitToNumberStaff } = require("./socket");
const { NOBODY_THERE } = require("./chatPlaces");
const { leadsTeam } = require("./conversationAssignment");

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ALERTS = 100;

// Call after followUp.handedToTeam, so the wait starts before the alert.
// Returns when it was raised: the live event must carry the same `at`, which is
// how the browser knows both are the same alert.
async function saveHandoffAlert(conversationId, { flowName = null, interest = null } = {}) {
  const at = new Date();
  try {
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { handoffAlertAt: at, handoffAlert: { flowName, interest } },
      select: { id: true },
    });
  } catch (err) {
    // The live alert must still go out.
    logError({ source: "flow", message: "Couldn't save the alert for a patient asking for a person", error: err, conversationId });
  }
  return at.toISOString();
}

// The live alert. `alert`: { conversationId, customerName, customerPhone,
// flowName, interest, at }; `agent`: who has the chat, if anyone.
async function announceHandoff(numberId, alert, agent = null) {
  const payload = { ...alert, agentId: agent?.id ?? null, agentUsername: agent?.username ?? null };
  if (agent) emitToUser(agent.id, "flow.handoff", { ...payload, whatsappNumberId: numberId });
  if (!agent || agent.status === "OFFLINE") await emitToNumberStaff(numberId, "flow.handoff", payload, { leadsOnly: true });
}

// Patients on these lines who asked for a person and are still waiting for
// `user` to do something about it, newest first. Same shape as "flow.handoff".
async function openHandoffAlerts(numberIds, user) {
  const rows = await prisma.conversation.findMany({
    where: {
      whatsappNumberId: { in: numberIds },
      status: { not: "RESOLVED" },
      awaitingReplySince: { not: null },
      AND: [
        leadsTeam(user) ? { OR: [{ assignedAgentId: Number(user.id) }, NOBODY_THERE] } : { assignedAgentId: Number(user.id) },
        { handoffAlertAt: { gte: new Date(Date.now() - KEEP_MS) } },
        { handoffAlertAt: { gte: prisma.conversation.fields.awaitingReplySince } },
      ],
    },
    orderBy: { handoffAlertAt: "desc" },
    take: MAX_ALERTS,
    select: {
      id: true, whatsappNumberId: true, handoffAlertAt: true, handoffAlert: true,
      customer: { select: { name: true, phone: true } },
      assignedAgent: { select: { id: true, username: true } },
    },
  });
  return rows.map((c) => ({
    conversationId: c.id,
    whatsappNumberId: c.whatsappNumberId,
    customerName: c.customer.name || null,
    customerPhone: c.customer.phone,
    agentId: c.assignedAgent?.id ?? null,
    agentUsername: c.assignedAgent?.username ?? null,
    flowName: c.handoffAlert?.flowName ?? "",
    interest: c.handoffAlert?.interest ?? null,
    at: c.handoffAlertAt.toISOString(),
  }));
}

module.exports = { saveHandoffAlert, announceHandoff, openHandoffAlerts };

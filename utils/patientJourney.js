// What a patient did before they needed a person: the campaign that reached
// them, every button they tapped, what they answered, and when they asked for an
// agent — so whoever picks up the chat knows what they want without scrolling.
//
// Shown at the top of a chat (GET /api/conversations/:id/journey) and in the
// Supervision page's chat view.

const prisma = require("../config/prisma");

const MAX_RUNS = 10;
const MAX_CAMPAIGNS = 10;
// Two records of the same moment (a tap and its message, a hand-over and its alert).
const SAME_MOMENT_MS = 60 * 1000;

const pathOf = (data) => (data && Array.isArray(data.path) ? data.path : []);
const time = (step) => new Date(step.at).getTime();
const near = (a, b) => Math.abs(time(a) - time(b)) <= SAME_MOMENT_MS;

/**
 * @param c needs id, customerId, whatsappNumberId, awaitingReplySince,
 *          handedOffAt, handoffAlertAt, handoffAlert, interest
 * @returns null when they never tapped, answered or asked; else
 *   { interest, askedAt, stillWaiting, answered: { at, by } | null,
 *     steps, earlier }   steps: their latest visit, oldest first;
 *   a step is { kind: campaign | tap | answer | reply | asked, text, at }
 */
async function patientJourney(c) {
  const [runs, sends] = await Promise.all([
    prisma.flowRun.findMany({
      where: { conversationId: c.id },
      orderBy: { startedAt: "desc" },
      take: MAX_RUNS,
      select: { startedAt: true, data: true, flow: { select: { name: true } } },
    }),
    prisma.campaignRecipient.findMany({
      where: { customerId: c.customerId, sentAt: { not: null }, status: "SENT", campaign: { whatsappNumberId: c.whatsappNumberId } },
      orderBy: { sentAt: "desc" },
      take: MAX_CAMPAIGNS,
      select: {
        sentAt: true,
        campaign: { select: { name: true } },
        replies: { where: { conversationId: c.id }, orderBy: { createdAt: "asc" }, take: 1, select: { content: true, messageType: true, createdAt: true } },
      },
    }),
  ]);

  const did = [];
  for (const run of runs) {
    for (const step of pathOf(run.data)) {
      if (!step.at) continue;
      if (step.choice) did.push({ kind: "tap", text: step.choice, at: step.at });
      else if (step.answer) did.push({ kind: "answer", text: String(step.answer), at: step.at });
      else if (step.handedOffTo) did.push({ kind: "asked", text: run.flow?.name || null, at: step.at });
    }
  }
  // Asked in another way: the AI's hand-over, a reschedule request.
  if (c.handoffAlertAt) {
    const alert = { kind: "asked", text: c.handoffAlert?.interest || c.handoffAlert?.flowName || null, at: c.handoffAlertAt.toISOString() };
    if (!did.some((s) => s.kind === "asked" && near(s, alert))) did.push(alert);
  }
  // Answered a campaign that has no flow: their first words, or the button.
  for (const { replies } of sends) {
    const [first] = replies;
    if (!first) continue;
    const reply = { kind: "reply", text: first.messageType === "TEXT" ? first.content.slice(0, 200) : "Sent a file", at: first.createdAt.toISOString() };
    if (!did.some((s) => near(s, reply))) did.push(reply);
  }
  if (did.length === 0) return null;

  const oldestFirst = (a, b) => time(a) - time(b);
  const campaigns = sends.map((s) => ({ kind: "campaign", text: s.campaign.name, at: s.sentAt.toISOString() }));
  did.sort(oldestFirst);
  const last = did[did.length - 1];

  // Their latest visit starts at the campaign that brought them; without one,
  // at the start of the flow they were in.
  const broughtBy = campaigns.find((s) => time(s) <= time(last));
  const lastRun = runs.find((r) => r.startedAt.getTime() <= time(last));
  const since = broughtBy ? time(broughtBy) : lastRun ? lastRun.startedAt.getTime() : time(last);
  const all = [...campaigns, ...did].sort(oldestFirst);
  const steps = all.filter((s) => time(s) >= since && time(s) <= time(last));
  const earlier = all.filter((s) => time(s) < since);

  const asked = steps.filter((s) => s.kind === "asked").pop() || null;
  const answer = asked
    ? await prisma.message.findFirst({
        where: { conversationId: c.id, senderType: "AGENT", senderId: { not: null }, status: { not: "FAILED" }, createdAt: { gte: new Date(asked.at) } },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true, sender: { select: { id: true, name: true, username: true } } },
      })
    : null;

  return {
    interest: c.interest || c.handoffAlert?.interest || null,
    askedAt: asked?.at ?? null,
    stillWaiting: Boolean(asked && !answer && c.awaitingReplySince),
    answered: answer ? { at: answer.createdAt, by: answer.sender } : null,
    steps,
    earlier,
  };
}

const JOURNEY_FIELDS = {
  id: true, customerId: true, whatsappNumberId: true, awaitingReplySince: true,
  handedOffAt: true, handoffAlertAt: true, handoffAlert: true, interest: true,
};

module.exports = { patientJourney, JOURNEY_FIELDS };

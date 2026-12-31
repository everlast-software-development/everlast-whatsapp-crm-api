// Where a chat belongs, for the call center: Waiting, After 24h, With agents (My
// chats), Browsing, Follow-ups or Resolved. The inbox, its counts, the sidebar badge
// and the Supervision page all read these, so they always show the same chats
// under the same name.
//
//   waiting      the patient needs a person, and no one is there for them: the
//                chat has no owner, or its owner is offline. Agents see who is
//                there but can't open them (utils/conversationAssignment.js)
//   after_24h    the same, but they last wrote over 24 hours ago: WhatsApp only
//                lets us send a template, so no one is given them automatically.
//                Whoever leads the team deals with these (a template, a phone
//                call, resolve), so THEIR Waiting lists them too: needsAPerson
//   with_agents  an agent owns it (that agent's "My chats")
//   browsing     nobody owns it and nobody is waited for: they only tapped our
//                buttons and the flow answered
//   follow_up    a date was set to get back to them
//   resolved     finished; the patient writing again reopens it
//
// "Waiting" rests on Conversation.awaitingReplySince (utils/followUp.js): the
// flow's answer stops that clock, except for someone who asked for a person
// (handedOffAt), who stays in Waiting however much they tap meanwhile.

const prisma = require("../config/prisma");
const AppError = require("./AppError");
const numbers = require("./whatsappNumbers");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// The 24-hour reply window is "closing soon" in its last hours.
const CLOSING_SOON_MS = 4 * HOUR;

const NOT_RESOLVED = { status: { not: "RESOLVED" } };
const OWNER_AWAY = { assignedAgent: { is: { OR: [{ status: "OFFLINE" }, { isActive: false }] } } };
const NOBODY_THERE = { OR: [{ assignedAgentId: null }, OWNER_AWAY] };

const NEEDS_A_PERSON = [NOT_RESOLVED, { awaitingReplySince: { not: null } }, NOBODY_THERE];
const needsAPerson = () => ({ AND: NEEDS_A_PERSON });
const waiting = () => ({ AND: [...NEEDS_A_PERSON, { lastCustomerMessageAt: { gt: new Date(Date.now() - DAY) } }] });
const after24h = () => ({ AND: [...NEEDS_A_PERSON, { OR: [{ lastCustomerMessageAt: null }, { lastCustomerMessageAt: { lte: new Date(Date.now() - DAY) } }] }] });
const isAfter24h = ({ lastCustomerMessageAt }) => !lastCustomerMessageAt || lastCustomerMessageAt.getTime() <= Date.now() - DAY;
// Either of the two, for one chat already read: agents can't open it. Needs PLACE_FIELDS.
const PLACE_FIELDS = { status: true, awaitingReplySince: true, assignedAgentId: true, assignedAgent: { select: { status: true, isActive: true } } };
const isWaiting = ({ status, awaitingReplySince, assignedAgent }) =>
  status !== "RESOLVED" && Boolean(awaitingReplySince) && (!assignedAgent || !assignedAgent.isActive || assignedAgent.status === "OFFLINE");
// Everything but those two, with this person's own chats: what an agent can open.
const openableBy = (userId) => ({
  OR: [{ status: "RESOLVED" }, { awaitingReplySince: null }, { assignedAgentId: Number(userId) }, { assignedAgent: { is: { isActive: true, status: { not: "OFFLINE" } } } }],
});
const withAgents = () => ({ AND: [NOT_RESOLVED, { assignedAgentId: { not: null } }] });
const resolved = () => ({ status: "RESOLVED" });
const followUps = () => ({ AND: [NOT_RESOLVED, { outcome: "FOLLOW_UP" }] });

// Without the opt-out rule: what "isn't unread work" means for the badges.
const BROWSING = { status: { not: "RESOLVED" }, assignedAgentId: null, awaitingReplySince: null, browsingAt: { not: null } };
const NOT_BROWSING = { NOT: BROWSING };
const UNREAD = { AND: [NOT_RESOLVED, { unreadCount: { gt: 0 } }, NOT_BROWSING] };

// Someone who opted out isn't shown: nobody may offer them anything. An
// opt-out belongs to a line, so each line is checked against its own.
async function browsing(numberId = null) {
  const lineIds = numberId ? [numberId] : (await numbers.getAll({ includeInactive: true })).map((n) => n.id);
  return {
    AND: [
      BROWSING,
      { customer: { optedOut: false } },
      { OR: lineIds.map((id) => ({ whatsappNumberId: id, customer: { optOuts: { none: { whatsappNumberId: id } } } })) },
    ],
  };
}

// ── The filters inside Waiting, After 24h and Browsing ─────────────────────────────────

const REASONS = {
  // Asked for a person: a flow's "Contact us", a reschedule request, the AI.
  asked: { handedOffAt: { not: null } },
  // Wrote to us and no one has ever answered.
  new: { handedOffAt: null, reopenedAt: null, lastAgentReplyAt: null },
  // Wrote again after their chat was resolved.
  back: { handedOffAt: null, reopenedAt: { not: null } },
  // Their agent is offline.
  away: OWNER_AWAY,
};

const pick = (value, allowed, name) => {
  if (value === undefined || value === null || value === "") return null;
  if (!allowed.includes(String(value))) throw new AppError(`${name} must be one of: ${allowed.join(", ")}`, 400);
  return String(value);
};

/** Conditions for ?reason= &wait= &closing= &campaignId= &interest= &active= &canWrite= */
function filterConditions(query, now = Date.now()) {
  const ago = (ms) => new Date(now - ms);
  const and = [];

  const reason = pick(query.reason, Object.keys(REASONS), "reason");
  if (reason) and.push(REASONS[reason]);

  const wait = pick(query.wait, ["lt15", "15to30", "gt30", "gt1d"], "wait");
  if (wait === "lt15") and.push({ awaitingReplySince: { gt: ago(15 * 60 * 1000) } });
  if (wait === "15to30") and.push({ awaitingReplySince: { lte: ago(15 * 60 * 1000), gt: ago(30 * 60 * 1000) } });
  if (wait === "gt30") and.push({ awaitingReplySince: { lte: ago(30 * 60 * 1000) } });
  if (wait === "gt1d") and.push({ awaitingReplySince: { lte: ago(DAY) } });

  if (query.closing === "1") and.push({ lastCustomerMessageAt: { gt: ago(DAY), lte: ago(DAY - CLOSING_SOON_MS) } });
  if (query.canWrite === "1") and.push({ lastCustomerMessageAt: { gt: ago(DAY) } });

  const active = pick(query.active, ["1", "3", "7"], "active");
  if (active) and.push({ browsingAt: { gt: ago(Number(active) * DAY) } });

  if (query.campaignId) {
    const id = Number(query.campaignId);
    if (!Number.isInteger(id)) throw new AppError("campaignId must be a campaign id", 400);
    and.push({ lastCampaignId: id });
  }
  if (query.interest) and.push({ interest: String(query.interest).slice(0, 200) });
  return and;
}

/** What the campaign and interest filters can offer for the chats in `where`, most chats first. */
async function filterOptions(where) {
  const [byCampaign, byInterest] = await Promise.all([
    prisma.conversation.groupBy({ by: ["lastCampaignId"], where: { AND: [where, { lastCampaignId: { not: null } }] }, _count: { _all: true } }),
    prisma.conversation.groupBy({ by: ["interest"], where: { AND: [where, { interest: { not: null } }] }, _count: { _all: true } }),
  ]);
  const names = byCampaign.length
    ? new Map((await prisma.campaign.findMany({ where: { id: { in: byCampaign.map((g) => g.lastCampaignId) } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]))
    : new Map();
  const most = (a, b) => b.count - a.count;
  return {
    campaigns: byCampaign.map((g) => ({ id: g.lastCampaignId, name: names.get(g.lastCampaignId) || "Campaign", count: g._count._all })).sort(most),
    interests: byInterest.map((g) => ({ value: g.interest, count: g._count._all })).sort(most),
  };
}

module.exports = {
  NOT_RESOLVED, NOBODY_THERE, UNREAD,
  needsAPerson, waiting, after24h, isAfter24h, withAgents, browsing, followUps, resolved,
  PLACE_FIELDS, isWaiting, openableBy,
  filterConditions, filterOptions,
};

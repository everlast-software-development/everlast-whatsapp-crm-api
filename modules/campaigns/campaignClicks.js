// Who tapped a campaign's buttons, and which of them went to the call center.
// Used by the Excel export and by "Save clickers" (campaignClickedList.js), so
// both always agree.
//
// Everyone who clicked is one of three (someone who only typed can be the first
// one too, when the flow hands them over):
//   - asked for an agent: tapped a button that leads to the team, or the flow
//     (its "Hand to agent" step, the message limit) or the AI handed them over;
//   - just browsed: never went to the call center (below);
//   - the rest: never asked, but a staff member wrote to them.
//
// "Went to the call center", at any time since the campaign reached them:
//   - tapped a button that leads straight to a "Hand to agent" step; or
//   - their run of the campaign's flow was handed to the team (that step, the
//     message limit, or an agent taking over), or the AI handed them over; or
//   - a staff member wrote to them on this line.

const prisma = require("../../config/prisma");
const { nextNodeId, nodeById } = require("../../utils/flowGraph");
const { campaignReplyMessages } = require("./campaignPeriod");

const norm = (s) => String(s || "").trim().toLowerCase();
const isLink = (b) => String(b.type || "").toUpperCase() === "URL" || Boolean(b.url);

// Every tappable title the patient could have pressed: the template's quick
// replies (and carousel card buttons) plus every button, list row and card
// button in the campaign's flow. Link buttons are left out — WhatsApp doesn't
// tell us when a link is opened. A tap arrives as a message whose text is the
// title, so a reply matching one of these is counted as a click.
function tapTitles(template, flowGraph) {
  const titles = new Set();
  const addButtons = (list) => {
    for (const b of Array.isArray(list) ? list : []) if (b && b.title && !isLink(b)) titles.add(norm(b.title));
  };
  addButtons(template?.buttons);
  for (const c of Array.isArray(template?.cards) ? template.cards : []) addButtons(c?.buttons);
  for (const n of Array.isArray(flowGraph?.nodes) ? flowGraph.nodes : []) {
    const d = n?.data || {};
    addButtons(d.buttons);
    for (const r of Array.isArray(d.rows) ? d.rows : []) if (r?.title) titles.add(norm(r.title));
    for (const c of Array.isArray(d.cards) ? d.cards : []) addButtons(c?.buttons);
  }
  titles.delete("");
  return titles;
}

// A step's tappable options with the output each one leaves by (utils/flowGraph.js).
function optionsOf(node) {
  const d = node?.data || {};
  const buttons = (list, handle) => (Array.isArray(list) ? list : []).filter((b) => b?.title && !isLink(b)).map((b) => ({ title: b.title, handle: handle(b) }));
  if (node?.type === "list") return (Array.isArray(d.rows) ? d.rows : []).filter((r) => r?.title).map((r) => ({ title: r.title, handle: `row:${r.id}` }));
  if (node?.type === "carousel") return (Array.isArray(d.cards) ? d.cards : []).flatMap((c, i) => buttons(c?.buttons, (b) => `card:${i}:${b.id}`));
  if (node?.type === "cards") return (Array.isArray(d.cards) ? d.cards : []).flatMap((c) => buttons(c?.buttons, (b) => `card:${c.id}:${b.id}`));
  return buttons(d.buttons, (b) => `btn:${b.id}`);
}

// Does this step reach a "Hand to agent" step by itself, with nothing for the
// patient to tap or answer on the way?
function reachesTeam(graph, nodeId) {
  const seen = new Set();
  for (let id = nodeId; id && !seen.has(id); id = nextNodeId(graph, id, "next")) {
    seen.add(id);
    const node = nodeById(graph, id);
    if (!node || node.type === "question") return false;
    if (node.type === "assign" || node.type === "slot_picker") return true; // slot_picker: retired, hands over too
  }
  return false;
}

// Titles that always lead to the team ("Contact us"). A title also used for
// something else isn't counted: the flow run's own hand-off tells those apart.
function teamTitles(flowGraph) {
  const graph = { nodes: Array.isArray(flowGraph?.nodes) ? flowGraph.nodes : [], edges: Array.isArray(flowGraph?.edges) ? flowGraph.edges : [] };
  const toTeam = new Set();
  const elsewhere = new Set();
  for (const node of graph.nodes) {
    for (const o of optionsOf(node)) (reachesTeam(graph, nextNodeId(graph, node.id, o.handle)) ? toTeam : elsewhere).add(norm(o.title));
  }
  for (const t of elsewhere) toTeam.delete(t);
  return toTeam;
}

// Did the flow itself hand this run to the team? (An agent replying by hand
// also ends a run as HANDED_OFF, without either of these steps.)
const flowHandedOver = (run) => (Array.isArray(run.data?.path) ? run.data.path : []).some((p) => p?.handedOffTo || p?.limit);

/**
 * @param campaign needs id, template { buttons, cards } and flow { graph } | null
 * @param period   { gte, lt } counts taps and replies only inside it; the
 *                 call-center question is always about the whole time since.
 * @returns {
 *   replies:  Map recipientId → messages they wrote (in the period),
 *   taps:     Map recipientId → { first, list: [titles in order] },
 *   askedForAgent:    ({ recipientId, customerId }) → boolean,
 *   wentToCallCenter: ({ recipientId, customerId }) → boolean,
 * }
 */
async function campaignClicks(campaign, numberId, period = null) {
  const [written, handedOff, answered, handedByAi] = await Promise.all([
    // Everything they wrote back (every tap in the flow too), not just the first reply.
    campaignReplyMessages(campaign.id, numberId, null),
    prisma.flowRun.findMany({ where: { campaignId: campaign.id, status: "HANDED_OFF" }, select: { customerId: true, data: true } }),
    prisma.$queryRaw`
      SELECT DISTINCT r.id AS "recipientId"
      FROM "CampaignRecipient" r
      JOIN "Conversation" c ON c."customerId" = r."customerId" AND c."whatsappNumberId" = ${numberId}
      JOIN "Message" m ON m."conversationId" = c.id
        AND m."senderType" = 'AGENT' AND m."senderId" IS NOT NULL
        AND m.status IS DISTINCT FROM 'FAILED'
        AND m."createdAt" >= r."sentAt"
      WHERE r."campaignId" = ${campaign.id} AND r."sentAt" IS NOT NULL`,
    prisma.$queryRaw`
      SELECT r.id AS "recipientId"
      FROM "CampaignRecipient" r
      JOIN "Conversation" c ON c."customerId" = r."customerId" AND c."whatsappNumberId" = ${numberId}
      WHERE r."campaignId" = ${campaign.id} AND c."aiHandedOffAt" >= r."sentAt"`,
  ]);

  const titles = tapTitles(campaign.template, campaign.flow?.graph);
  const team = teamTitles(campaign.flow?.graph);
  const wantedTeam = new Set(handedByAi.map((r) => r.recipientId));
  const writtenTo = new Set(answered.map((r) => r.recipientId));
  const handedCustomers = new Set(handedOff.map((r) => r.customerId));
  const handedByFlow = new Set(handedOff.filter(flowHandedOver).map((r) => r.customerId));
  const replies = new Map();
  const taps = new Map();
  for (const m of written) {
    const text = String(m.content || "").trim();
    if (team.has(norm(text))) wantedTeam.add(m.recipientId);
    if (period && (m.createdAt < period.gte || m.createdAt >= period.lt)) continue;
    replies.set(m.recipientId, (replies.get(m.recipientId) || 0) + 1);
    if (!titles.has(norm(text))) continue;
    const cur = taps.get(m.recipientId) || { first: m.createdAt, list: [] };
    cur.list.push(text);
    taps.set(m.recipientId, cur);
  }
  return {
    replies,
    taps,
    askedForAgent: ({ recipientId, customerId }) => wantedTeam.has(recipientId) || handedByFlow.has(customerId),
    wentToCallCenter: ({ recipientId, customerId }) => wantedTeam.has(recipientId) || writtenTo.has(recipientId) || handedCustomers.has(customerId),
  };
}

module.exports = { campaignClicks, tapTitles, teamTitles, norm };

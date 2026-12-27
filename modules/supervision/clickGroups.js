// The Supervision tabs "Just browsed" and "Asked for an agent": chats where the
// patient used our buttons or flows, split by whether they wanted a person.
//
// Judged on their latest visit: from the last campaign that reached them before
// their latest tap or hand-over (or the start of that flow), until now. Older
// visits don't count, so someone who asked for an agent in spring and only
// looked around this week is "just browsed".
//
//   asked_agent  tapped a button that leads straight to a "Hand to agent" step,
//                or a flow (that step, the message limit) or the AI handed them
//                over, also when they only typed and tapped nothing
//   browsed      none of that, and no staff member wrote to them either
//
// Someone staff wrote to who never asked is in neither. Same rules as the
// campaign export's "Call center" column (campaigns/campaignClicks.js).

const prisma = require("../../config/prisma");
const { tapTitles, teamTitles } = require("../campaigns/campaignClicks");

const CLICK_FILTERS = ["browsed", "asked_agent"];

// Every button we have ever put in front of a patient, and those that lead to
// the team. A title counts as "to the team" if it does so in any one flow.
async function allTitles() {
  const [flows, templates] = await Promise.all([
    prisma.flow.findMany({ select: { graph: true } }),
    prisma.template.findMany({ select: { buttons: true, cards: true } }),
  ]);
  const titles = new Set();
  const team = new Set();
  for (const f of flows) {
    for (const t of tapTitles(null, f.graph)) titles.add(t);
    for (const t of teamTitles(f.graph)) team.add(t);
  }
  for (const t of templates) for (const title of tapTitles(t, null)) titles.add(title);
  return { titles: [...titles], team: [...team] };
}

/** Ids of the chats in one of the two groups, on every line. */
async function clickGroupIds(group) {
  const { titles, team } = await allTitles();
  if (titles.length === 0) return [];
  const rows = await prisma.$queryRaw`
    WITH sign AS (
      -- Every tap, and every time a flow or the AI handed the patient over.
      SELECT m."conversationId", m."createdAt" AS at, btrim(lower(m.content)) = ANY(${team}::text[]) AS team
      FROM "Message" m
      WHERE m."senderType" = 'CUSTOMER' AND btrim(lower(m.content)) = ANY(${titles}::text[])
      UNION ALL
      SELECT fr."conversationId", (step->>'at')::timestamp, true
      FROM "FlowRun" fr
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(fr.data->'path') = 'array' THEN fr.data->'path' ELSE '[]'::jsonb END) step
      WHERE step->>'handedOffTo' IS NOT NULL OR step->>'limit' = 'true'
      UNION ALL
      SELECT id, "aiHandedOffAt", true FROM "Conversation" WHERE "aiHandedOffAt" IS NOT NULL
    ),
    latest AS (
      SELECT "conversationId", MAX(at) AS at FROM sign GROUP BY "conversationId"
    ),
    visit AS (
      SELECT c.id, COALESCE(
        (SELECT MAX(r."sentAt")
           FROM "CampaignRecipient" r JOIN "Campaign" ca ON ca.id = r."campaignId"
          WHERE r."customerId" = c."customerId" AND ca."whatsappNumberId" = c."whatsappNumberId" AND r."sentAt" <= l.at),
        (SELECT MAX(fr."startedAt") FROM "FlowRun" fr WHERE fr."conversationId" = c.id AND fr."startedAt" <= l.at),
        l.at) AS since
      FROM latest l JOIN "Conversation" c ON c.id = l."conversationId"
    )
    SELECT v.id,
      EXISTS (SELECT 1 FROM sign s WHERE s."conversationId" = v.id AND s.team AND s.at >= v.since) AS asked,
      EXISTS (
        SELECT 1 FROM "Message" m
        WHERE m."conversationId" = v.id AND m."senderType" = 'AGENT' AND m."senderId" IS NOT NULL
          AND m.status IS DISTINCT FROM 'FAILED' AND m."createdAt" >= v.since
      ) AS "staffWrote"
    FROM visit v`;
  return rows.filter((r) => (group === "asked_agent" ? r.asked : !r.asked && !r.staffWrote)).map((r) => r.id);
}

module.exports = { CLICK_FILTERS, clickGroupIds };

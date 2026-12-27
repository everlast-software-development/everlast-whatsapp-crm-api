// The Supervision tabs "Just browsed" and "Asked for an agent": chats where the
// patient tapped our buttons, split by whether they wanted a person.
//
// Judged on their latest visit: from the last campaign that reached them before
// their latest tap (or the start of the flow they tapped in), until now. Older
// visits don't count, so someone who asked for an agent in spring and only
// looked around this week is "just browsed".
//
//   asked_agent  tapped a button that leads straight to a "Hand to agent" step,
//                or a flow (that step, the message limit) or the AI handed them over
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
    WITH tap AS (
      SELECT m."conversationId", m."createdAt", btrim(lower(m.content)) = ANY(${team}::text[]) AS team
      FROM "Message" m
      WHERE m."senderType" = 'CUSTOMER' AND btrim(lower(m.content)) = ANY(${titles}::text[])
    ),
    latest AS (
      SELECT "conversationId", MAX("createdAt") AS at FROM tap GROUP BY "conversationId"
    ),
    visit AS (
      SELECT c.id, c."aiHandedOffAt", COALESCE(
        (SELECT MAX(r."sentAt")
           FROM "CampaignRecipient" r JOIN "Campaign" ca ON ca.id = r."campaignId"
          WHERE r."customerId" = c."customerId" AND ca."whatsappNumberId" = c."whatsappNumberId" AND r."sentAt" <= l.at),
        (SELECT MAX(fr."startedAt") FROM "FlowRun" fr WHERE fr."conversationId" = c.id AND fr."startedAt" <= l.at),
        l.at) AS since
      FROM latest l JOIN "Conversation" c ON c.id = l."conversationId"
    )
    SELECT v.id,
      (
        COALESCE(v."aiHandedOffAt" >= v.since, false)
        OR EXISTS (SELECT 1 FROM tap t WHERE t."conversationId" = v.id AND t.team AND t."createdAt" >= v.since)
        OR EXISTS (
          SELECT 1 FROM "FlowRun" fr
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(fr.data->'path') = 'array' THEN fr.data->'path' ELSE '[]'::jsonb END) step
          WHERE fr."conversationId" = v.id
            AND (step->>'handedOffTo' IS NOT NULL OR step->>'limit' = 'true')
            AND (step->>'at')::timestamp >= v.since)
      ) AS asked,
      EXISTS (
        SELECT 1 FROM "Message" m
        WHERE m."conversationId" = v.id AND m."senderType" = 'AGENT' AND m."senderId" IS NOT NULL
          AND m.status IS DISTINCT FROM 'FAILED' AND m."createdAt" >= v.since
      ) AS "staffWrote"
    FROM visit v`;
  return rows.filter((r) => (group === "asked_agent" ? r.asked : !r.asked && !r.staffWrote)).map((r) => r.id);
}

module.exports = { CLICK_FILTERS, clickGroupIds };

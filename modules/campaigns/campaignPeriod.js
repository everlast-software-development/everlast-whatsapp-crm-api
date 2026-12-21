// A date period on one campaign ("from the start until today", "yesterday",
// …) so marketing can follow it day by day. Days are Dubai days (UTC+4, no
// daylight saving). Used by the activity endpoint, the replies list and the
// Excel export.

const DAY_MS = 24 * 60 * 60 * 1000;
const OFFSET_MS = 4 * 60 * 60 * 1000; // Dubai

const isDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
// 2026-12-21 → the instant that day starts in Dubai.
const dayStart = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - OFFSET_MS);
// An instant → its Dubai day, "2026-12-21".
const dubaiDay = (t) => new Date(new Date(t).getTime() + OFFSET_MS).toISOString().slice(0, 10);

// ?from=&to= (either may be missing) → { from, to, gte, lt } or null when
// neither is given. `to` is inclusive (the whole day).
function periodOf(query) {
  const from = isDay(query.from) ? query.from : null;
  const to = isDay(query.to) ? query.to : null;
  if (!from && !to) return null;
  const gte = from ? dayStart(from) : new Date(0);
  const lt = to ? new Date(dayStart(to).getTime() + DAY_MS) : new Date(Date.now() + DAY_MS);
  if (lt <= gte) return null;
  return { from, to, gte, lt };
}

module.exports = { periodOf, dubaiDay, dayStart, DAY_MS };

// Everything patients wrote back on a campaign — not just the first reply
// (only that one is linked to the campaign; see utils/campaignAttribution.js).
// A patient's messages count for a campaign from when it reached them, on its
// line, for 7 days, until another campaign reaches them on that line.
// Returns [{ recipientId, content, createdAt }], oldest first.
const prisma = require("../../config/prisma");
const WINDOW_DAYS = 7;
async function campaignReplyMessages(campaignId, numberId, period) {
  const gte = period ? period.gte : new Date(0);
  const lt = period ? period.lt : new Date(Date.now() + DAY_MS);
  return prisma.$queryRaw`
    SELECT r.id AS "recipientId", m.content, m."createdAt"
    FROM "CampaignRecipient" r
    JOIN "Conversation" c ON c."customerId" = r."customerId" AND c."whatsappNumberId" = ${numberId}
    JOIN "Message" m ON m."conversationId" = c.id
      AND m."senderType" = 'CUSTOMER' AND m."deletedAt" IS NULL
      AND m."createdAt" >= r."sentAt"
      AND m."createdAt" < r."sentAt" + make_interval(days => ${WINDOW_DAYS}::int)
      AND m."createdAt" >= ${gte} AND m."createdAt" < ${lt}
    WHERE r."campaignId" = ${campaignId} AND r.status = 'SENT' AND r."sentAt" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "CampaignRecipient" r2
        JOIN "Campaign" c2 ON c2.id = r2."campaignId" AND c2."whatsappNumberId" = ${numberId}
        WHERE r2."customerId" = r."customerId" AND r2.status = 'SENT'
          AND r2."sentAt" > r."sentAt" AND r2."sentAt" <= m."createdAt"
      )
    ORDER BY m."createdAt" ASC`;
}

module.exports.campaignReplyMessages = campaignReplyMessages;

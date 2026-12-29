-- Where a chat belongs in the call center's inbox: Waiting, My chats, Browsing
-- or Follow-ups (utils/chatPlaces.js), with what the patient last tapped.
ALTER TABLE "Conversation" ADD COLUMN "browsingAt" TIMESTAMP(3),
ADD COLUMN "interest" TEXT,
ADD COLUMN "lastCampaignId" INTEGER,
ADD COLUMN "lastTap" TEXT,
ADD COLUMN "lastTapAt" TIMESTAMP(3),
ADD COLUMN "reopenedAt" TIMESTAMP(3);

-- The last campaign each patient answered.
UPDATE "Conversation" c SET "lastCampaignId" = x."campaignId"
FROM (
  SELECT DISTINCT ON (m."conversationId") m."conversationId", r."campaignId"
  FROM "Message" m JOIN "CampaignRecipient" r ON r.id = m."campaignRecipientId"
  WHERE m."senderType" = 'CUSTOMER'
  ORDER BY m."conversationId", m."createdAt" DESC
) x
WHERE x."conversationId" = c.id;

-- The last flow button each patient tapped, and what they were looking at.
UPDATE "Conversation" c SET "lastTap" = t.choice, "lastTapAt" = t.at, "interest" = t.interest
FROM (
  SELECT DISTINCT ON (fr."conversationId") fr."conversationId",
    step->>'choice' AS choice,
    (step->>'at')::timestamp AS at,
    COALESCE(NULLIF(fr.data->'answers'->>'offer', ''), NULLIF(fr.data->'answers'->>'category', '')) AS interest
  FROM "FlowRun" fr
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(fr.data->'path') = 'array' THEN fr.data->'path' ELSE '[]'::jsonb END) step
  WHERE step->>'choice' IS NOT NULL AND step->>'at' IS NOT NULL
  ORDER BY fr."conversationId", (step->>'at')::timestamp DESC
) t
WHERE t."conversationId" = c.id;

-- Browsing: the bot answered their last tap, nobody owns the chat, they never
-- asked for a person, and no staff member has written since.
UPDATE "Conversation" c SET "browsingAt" = c."lastTapAt"
WHERE c."status" <> 'RESOLVED'
  AND c."assignedAgentId" IS NULL
  AND c."awaitingReplySince" IS NULL
  AND c."handedOffAt" IS NULL
  AND c."lastTapAt" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "Message" m
    WHERE m."conversationId" = c.id AND m."senderType" = 'AGENT' AND m."senderId" IS NOT NULL
      AND m."status" IS DISTINCT FROM 'FAILED' AND m."createdAt" > c."lastTapAt"
  );

-- Automatic assignment is gone. A chat it gave to someone who never answered
-- goes back to Waiting, where everyone can see it.
UPDATE "Conversation" SET "assignedAgentId" = NULL, "assignedAt" = NULL
WHERE "assignedAuto" AND "status" <> 'RESOLVED' AND "awaitingReplySince" IS NOT NULL
  AND ("lastAgentReplyAt" IS NULL OR "assignedAt" IS NULL OR "lastAgentReplyAt" < "assignedAt");
UPDATE "Conversation" SET "assignedAuto" = false WHERE "assignedAuto";

CREATE INDEX "Conversation_whatsappNumberId_browsingAt_idx" ON "Conversation"("whatsappNumberId", "browsingAt");
CREATE INDEX "Conversation_lastCampaignId_idx" ON "Conversation"("lastCampaignId");
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_lastCampaignId_fkey" FOREIGN KEY ("lastCampaignId") REFERENCES "Campaign"("id") ON DELETE SET NULL ON UPDATE CASCADE;

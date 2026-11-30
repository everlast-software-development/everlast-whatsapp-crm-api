-- When a chat's owner got it, and whether automatic assignment gave it.
ALTER TABLE "Conversation" ADD COLUMN "assignedAt" TIMESTAMP(3);
ALTER TABLE "Conversation" ADD COLUMN "assignedAuto" BOOLEAN NOT NULL DEFAULT false;

-- One-off clean-up (asked for on 2026-11-30): a chat whose owner never typed a
-- message in it — and didn't set its follow-up — goes back to Unassigned.
-- Campaign, flow, AI and website messages don't count as typing (they have no
-- sender, or another sender type). Each chat changed gets an Audit Log entry
-- first, saying whose it was.
CREATE TEMP TABLE "_untouched" AS
SELECT c.id, c."assignedAgentId" AS agent_id, u.username, c.status
FROM "Conversation" c
LEFT JOIN "User" u ON u.id = c."assignedAgentId"
WHERE c."assignedAgentId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "Message" m
    WHERE m."conversationId" = c.id
      AND m."senderType" = 'AGENT'
      AND m."senderId" = c."assignedAgentId"
      AND m."deletedAt" IS NULL
  )
  AND NOT (c."outcome" IS NOT NULL AND c."outcomeById" = c."assignedAgentId");

INSERT INTO "AuditLog" ("action", "actorId", "actorUsername", "targetType", "targetId", "details", "createdAt")
SELECT 'conversation.unassigned', NULL, NULL, 'conversation', t.id,
       jsonb_build_object('previousAgentId', t.agent_id, 'previousAgentUsername', t.username, 'status', t.status,
                          'reason', 'clean-up: the owner never wrote in this chat'),
       CURRENT_TIMESTAMP
FROM "_untouched" t;

UPDATE "Conversation" c SET "assignedAgentId" = NULL
FROM "_untouched" t WHERE c.id = t.id;

DROP TABLE "_untouched";

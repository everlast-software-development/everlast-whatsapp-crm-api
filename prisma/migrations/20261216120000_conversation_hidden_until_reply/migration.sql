-- A chat a campaign made for someone who never wrote stays out of the inbox
-- lists until the patient replies (or an agent writes). Existing chats: visible.
ALTER TABLE "Conversation" ADD COLUMN "hiddenUntilReply" BOOLEAN NOT NULL DEFAULT false;

-- Reminders are no longer saved in the chat: Meta's message id and its delivery
-- state live on the reminder itself.
ALTER TABLE "AppointmentReminder" ADD COLUMN "whatsappMessageId" VARCHAR(120);
ALTER TABLE "AppointmentReminder" ADD COLUMN "deliveryStatus" VARCHAR(20);
CREATE INDEX "AppointmentReminder_whatsappMessageId_idx" ON "AppointmentReminder"("whatsappMessageId");

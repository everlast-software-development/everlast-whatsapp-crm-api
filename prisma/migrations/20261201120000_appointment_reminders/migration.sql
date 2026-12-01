-- Appointment reminders sent from Dok32's appointments (utils/appointmentReminder.js).
CREATE TABLE "AppointmentReminder" (
    "id" SERIAL NOT NULL,
    "appointmentId" VARCHAR(40) NOT NULL,
    "appointmentAt" TIMESTAMP(3) NOT NULL,
    "customerId" INTEGER NOT NULL,
    "conversationId" INTEGER,
    "messageId" INTEGER,
    "whatsappNumberId" INTEGER NOT NULL,
    "phone" VARCHAR(30) NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "error" TEXT,
    "response" VARCHAR(20),
    "respondedAt" TIMESTAMP(3),
    "details" JSONB,
    "test" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AppointmentReminder_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AppointmentReminder_appointmentId_appointmentAt_key" ON "AppointmentReminder"("appointmentId", "appointmentAt");
CREATE INDEX "AppointmentReminder_createdAt_idx" ON "AppointmentReminder"("createdAt");
CREATE INDEX "AppointmentReminder_customerId_idx" ON "AppointmentReminder"("customerId");
CREATE INDEX "AppointmentReminder_conversationId_idx" ON "AppointmentReminder"("conversationId");

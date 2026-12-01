-- Two appointment reminders: 48 hours before (h48) and 24 hours before (h24).
-- One of each per appointment (and time) at most.
ALTER TABLE "AppointmentReminder" ADD COLUMN "kind" VARCHAR(10) NOT NULL DEFAULT 'h24';
DROP INDEX "AppointmentReminder_appointmentId_appointmentAt_key";
CREATE UNIQUE INDEX "AppointmentReminder_appointmentId_appointmentAt_kind_key" ON "AppointmentReminder"("appointmentId", "appointmentAt", "kind");

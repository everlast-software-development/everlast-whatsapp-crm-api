-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN "handoffAlertAt" TIMESTAMP(3),
ADD COLUMN "handoffAlert" JSONB;

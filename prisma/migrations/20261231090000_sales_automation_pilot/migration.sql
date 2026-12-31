-- Additive, default-off. No existing data or subscription state is changed.
ALTER TABLE "Seller" ADD COLUMN "salesAutomationMode" TEXT NOT NULL DEFAULT 'MANUAL',
 ADD COLUMN "salesAutomationDelayMinutes" INTEGER NOT NULL DEFAULT 5,
 ADD COLUMN "salesAutomationEnabledAt" TIMESTAMP(3);
ALTER TABLE "Conversation" ADD COLUMN "salesAutomationOverride" TEXT NOT NULL DEFAULT 'DEFAULT';
ALTER TABLE "Message" ADD COLUMN "salesAutomationAttemptedAt" TIMESTAMP(3);
ALTER TABLE "Seller" ADD CONSTRAINT "Seller_salesAutomationMode_check" CHECK ("salesAutomationMode" IN ('MANUAL','AI','HYBRID'));
ALTER TABLE "Seller" ADD CONSTRAINT "Seller_salesAutomationDelay_check" CHECK ("salesAutomationDelayMinutes" IN (2,5,10));
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_salesAutomationOverride_check" CHECK ("salesAutomationOverride" IN ('DEFAULT','MANUAL','AI'));
CREATE INDEX "Message_salesAutomationAttemptedAt_idx" ON "Message"("salesAutomationAttemptedAt");

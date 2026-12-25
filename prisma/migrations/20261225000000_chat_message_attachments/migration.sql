-- Durable jobs for private inbound chat media.
CREATE TABLE "MessageAttachment" (
    "id" SERIAL NOT NULL,
    "messageId" INTEGER NOT NULL,
    "platform" "Platform" NOT NULL,
    "sourceSellerId" INTEGER NOT NULL,
    "sourceConnectionId" INTEGER NOT NULL,
    "sourceThreadId" TEXT NOT NULL,
    "providerFileId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "declaredSize" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "storageKey" TEXT,
    "mimeType" TEXT,
    "byteSize" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MessageAttachment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MessageAttachment_messageId_key" ON "MessageAttachment"("messageId");
CREATE INDEX "MessageAttachment_status_nextAttemptAt_idx" ON "MessageAttachment"("status", "nextAttemptAt");
CREATE INDEX "MessageAttachment_status_leaseUntil_idx" ON "MessageAttachment"("status", "leaseUntil");
ALTER TABLE "MessageAttachment" ADD CONSTRAINT "MessageAttachment_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;

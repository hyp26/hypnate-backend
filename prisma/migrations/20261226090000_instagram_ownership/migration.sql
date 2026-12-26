CREATE TABLE "InstagramAccountOwnership" (
    "accountId" TEXT NOT NULL,
    "connectionId" INTEGER NOT NULL,
    "username" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "generation" TEXT NOT NULL,
    "webhookState" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InstagramAccountOwnership_pkey" PRIMARY KEY ("accountId")
);

CREATE UNIQUE INDEX "InstagramAccountOwnership_connectionId_key" ON "InstagramAccountOwnership"("connectionId");
ALTER TABLE "InstagramAccountOwnership" ADD CONSTRAINT "InstagramAccountOwnership_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "ChannelConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "InstagramOAuthState" (
    "id" TEXT NOT NULL,
    "sellerId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "returnTo" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InstagramOAuthState_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InstagramOAuthState_sellerId_expiresAt_idx" ON "InstagramOAuthState"("sellerId", "expiresAt");

-- Existing unverified Instagram rows must not appear connected.
UPDATE "ChannelConnection" SET "isActive" = false WHERE "platform" = 'INSTAGRAM';

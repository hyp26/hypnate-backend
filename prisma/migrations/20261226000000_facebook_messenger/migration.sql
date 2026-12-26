CREATE TABLE "FacebookAccountOwnership" (
    "accountId" TEXT NOT NULL,
    "connectionId" INTEGER NOT NULL,
    "pageName" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMP(3),
    "generation" TEXT NOT NULL,
    "webhookState" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FacebookAccountOwnership_pkey" PRIMARY KEY ("accountId")
);
CREATE UNIQUE INDEX "FacebookAccountOwnership_connectionId_key" ON "FacebookAccountOwnership"("connectionId");
ALTER TABLE "FacebookAccountOwnership" ADD CONSTRAINT "FacebookAccountOwnership_connectionId_fkey"
FOREIGN KEY ("connectionId") REFERENCES "ChannelConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TABLE "FacebookOAuthState" (
    "id" TEXT NOT NULL,
    "sellerId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "returnTo" TEXT NOT NULL,
    "pageId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FacebookOAuthState_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FacebookOAuthState_sellerId_expiresAt_idx" ON "FacebookOAuthState"("sellerId", "expiresAt");

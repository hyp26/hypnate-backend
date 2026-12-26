import { Prisma } from "@prisma/client";
import { isSellerBlocked } from "../middleware/authMiddleware";

// Distinct two-key advisory lock namespaces, separate from WhatsApp/Telegram.
// Global order: seller lifecycle lock -> Facebook account -> conversation.
export const facebookId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,29}$/.test(value);

export async function lockFacebookSeller(tx: Prisma.TransactionClient, sellerId: number) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(4810573, ${sellerId}::int)`;
}

export async function lockFacebookAccount(tx: Prisma.TransactionClient, accountId: string) {
  if (!facebookId(accountId)) throw new Error("Invalid Facebook account");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(4810574, hashtext(${accountId}))`;
}

// All callers that use credentials or accept provider events hold the account lock.
export async function resolveFacebookOwner(tx: Prisma.TransactionClient, accountId: string, active = true) {
  if (!facebookId(accountId)) return null;
  const owner = await tx.facebookAccountOwnership.findUnique({
    where: { accountId },
    include: { connection: { include: { seller: { select: { status: true } } } } },
  });
  if (!owner || owner.connection.platform !== "FACEBOOK" ||
      owner.connection.externalAccountId !== accountId ||
      (active && (!owner.connection.isActive || !owner.connection.accessToken || owner.webhookState !== "ACTIVE" ||
        (owner.tokenExpiresAt !== null && owner.tokenExpiresAt.getTime() <= Date.now()) ||
        isSellerBlocked(owner.connection.seller.status)))) return null;
  return owner;
}

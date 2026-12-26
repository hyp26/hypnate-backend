import { Prisma } from "@prisma/client";
import { isSellerBlocked } from "../middleware/authMiddleware";

// Distinct two-key advisory lock namespaces, separate from WhatsApp/Telegram.
// Global order: seller lifecycle lock -> Instagram account -> conversation.
export const instagramId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,29}$/.test(value);

export async function lockInstagramSeller(tx: Prisma.TransactionClient, sellerId: number) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(4810571, ${sellerId}::int)`;
}

export async function lockInstagramAccount(tx: Prisma.TransactionClient, accountId: string) {
  if (!instagramId(accountId)) throw new Error("Invalid Instagram account");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(4810572, hashtext(${accountId}))`;
}

// All callers that use credentials or accept provider events hold the account lock.
export async function resolveInstagramOwner(tx: Prisma.TransactionClient, accountId: string, active = true) {
  if (!instagramId(accountId)) return null;
  const owner = await tx.instagramAccountOwnership.findUnique({
    where: { accountId },
    include: { connection: { include: { seller: { select: { status: true } } } } },
  });
  if (!owner || owner.connection.platform !== "INSTAGRAM" ||
      owner.connection.externalAccountId !== accountId ||
      (active && (!owner.connection.isActive || !owner.connection.accessToken || owner.webhookState !== "ACTIVE" ||
        isSellerBlocked(owner.connection.seller.status)))) return null;
  return owner;
}

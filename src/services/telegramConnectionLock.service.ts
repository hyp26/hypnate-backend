import type { Prisma } from "@prisma/client";

// Must be shared by lifecycle mutations and authenticated webhook claims.
const TELEGRAM_CONNECTION_LOCK_NAMESPACE = 0x54474c;

export async function acquireTelegramSellerLock(
  tx: Prisma.TransactionClient,
  sellerId: number
): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(
      CAST(${TELEGRAM_CONNECTION_LOCK_NAMESPACE} AS INTEGER),
      CAST(${sellerId} AS INTEGER)
    )
  `;
}

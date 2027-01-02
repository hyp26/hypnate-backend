import type { Prisma } from "@prisma/client";
import { isSalesPilot } from "./config";

// Call under the same conversation ownership/row lock used by the worker.
// A human send pauses only that conversation until deliberately resumed.
export async function pauseSalesAutomationForHuman(tx: Prisma.TransactionClient, conversationId: number, ownerSellerId: number) {
  if (!isSalesPilot(ownerSellerId)) return;
  await tx.conversation.updateMany({
    where: { id: conversationId, sellerId: ownerSellerId, seller: { salesAutomationMode: { not: "MANUAL" } } },
    data: { salesAutomationOverride: "MANUAL" },
  });
}

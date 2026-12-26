import prisma from "../prisma/client";
import type { Prisma } from "@prisma/client";
import { decrypt } from "./crypto.service";
import { resolveConversationAccess } from "./conversationAccess.service";
import { instagramId, resolveInstagramOwner } from "./instagramOwnership.service";
import { sendInstagramText } from "./instagramApi.service";
import { getPlanAccess } from "./billing.service";
import { hasPlanChannel } from "../config/planEntitlements";

export class InstagramSendError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export const INSTAGRAM_STANDARD_WINDOW_MS = 24 * 60 * 60 * 1000;

// Shared by text and media; both obey the exact same plan, account and reply-window rules.
export async function authorizeInstagramReply(tx: Prisma.TransactionClient, requesterSellerId: number, conversationId: number) {
  // Acquires account and row locks and reauthorizes any share.
  const access = await resolveConversationAccess(tx, conversationId, requesterSellerId);
  const conversation = access?.conversation;
  if (!access || !conversation || conversation.platform !== "INSTAGRAM" ||
      !instagramId(conversation.externalThreadId) || !instagramId(conversation.externalUserId)) {
    throw new InstagramSendError(404, "Conversation not found");
  }
  const owner = await resolveInstagramOwner(tx, conversation.externalThreadId);
  if (!owner || owner.connection.sellerId !== access.ownerSellerId ||
      owner.tokenExpiresAt.getTime() <= Date.now() || !owner.connection.accessToken) {
    throw new InstagramSendError(409, "Reconnect Instagram before replying");
  }
  const seller = await tx.seller.findUnique({
    where: { id: access.ownerSellerId },
    include: { freeAccessGrants: { where: { revokedAt: null }, orderBy: { createdAt: "desc" }, take: 1 } },
  });
  const plan = getPlanAccess(seller);
  if (!plan.hasAccess || !hasPlanChannel(plan.plan, "instagram")) {
    throw new InstagramSendError(403, "Instagram requires Pro or Business");
  }
  const lastInbound = await tx.message.findFirst({
    where: { conversationId, direction: "INBOUND", sender: "CUSTOMER", isInternal: false, externalMessageId: { not: null } },
    orderBy: { createdAt: "desc" }, select: { createdAt: true },
  });
  const now = Date.now();
  if (!lastInbound || lastInbound.createdAt.getTime() > now ||
      now - lastInbound.createdAt.getTime() >= INSTAGRAM_STANDARD_WINDOW_MS) {
    throw new InstagramSendError(409, "Instagram's 24-hour reply window has closed. Wait for a new customer message.");
  }
  return { conversation, owner, access };
}

export async function sendInstagramConversationText(requesterSellerId: number, conversationId: number, text: string) {
  if (!text.trim() || text.length > 1000) throw new InstagramSendError(400, "Instagram text must contain 1–1000 characters");
  return prisma.$transaction(async tx => {
    const { conversation, owner } = await authorizeInstagramReply(tx, requesterSellerId, conversationId);
    let mid: string;
    try {
      mid = await sendInstagramText(conversation.externalThreadId!, conversation.externalUserId,
        decrypt(owner.connection.accessToken!), text);
    } catch {
      throw new InstagramSendError(502, "Instagram message delivery could not be confirmed");
    }
    const message = await tx.message.create({ data: {
      conversationId, externalMessageId: mid, sender: "SELLER", direction: "OUTBOUND",
      status: "SENT", type: "text", text, isRead: true,
    } });
    await tx.conversation.update({ where: { id: conversationId }, data: { lastMessage: text, lastMessageAt: message.createdAt } });
    return message;
  }, { maxWait: 10000, timeout: 30000 });
}

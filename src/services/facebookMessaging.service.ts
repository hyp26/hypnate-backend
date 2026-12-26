import prisma from "../prisma/client";
import type { Prisma } from "@prisma/client";
import { decrypt } from "./crypto.service";
import { resolveConversationAccess } from "./conversationAccess.service";
import { facebookId, resolveFacebookOwner } from "./facebookOwnership.service";
import { sendFacebookText } from "./facebookApi.service";
import { getPlanAccess } from "./billing.service";
import { hasPlanChannel } from "../config/planEntitlements";

export class FacebookSendError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export const FACEBOOK_STANDARD_WINDOW_MS = 24 * 60 * 60 * 1000;

// Shared by text and media; both obey the exact same plan, account and reply-window rules.
export async function authorizeFacebookReply(tx: Prisma.TransactionClient, requesterSellerId: number, conversationId: number) {
  // Acquires account and row locks and reauthorizes any share.
  const access = await resolveConversationAccess(tx, conversationId, requesterSellerId);
  const conversation = access?.conversation;
  if (!access || !conversation || conversation.platform !== "FACEBOOK" ||
      !facebookId(conversation.externalThreadId) || !facebookId(conversation.externalUserId)) {
    throw new FacebookSendError(404, "Conversation not found");
  }
  const owner = await resolveFacebookOwner(tx, conversation.externalThreadId);
  if (!owner || owner.connection.sellerId !== access.ownerSellerId ||
      (owner.tokenExpiresAt !== null && owner.tokenExpiresAt.getTime() <= Date.now()) || !owner.connection.accessToken) {
    throw new FacebookSendError(409, "Reconnect Facebook before replying");
  }
  const seller = await tx.seller.findUnique({
    where: { id: access.ownerSellerId },
    include: { freeAccessGrants: { where: { revokedAt: null }, orderBy: { createdAt: "desc" }, take: 1 } },
  });
  const plan = getPlanAccess(seller);
  if (!plan.hasAccess || !hasPlanChannel(plan.plan, "facebook")) {
    throw new FacebookSendError(403, "Facebook requires Pro or Business");
  }
  const lastInbound = await tx.message.findFirst({
    where: { conversationId, direction: "INBOUND", sender: "CUSTOMER", isInternal: false, externalMessageId: { not: null } },
    orderBy: { createdAt: "desc" }, select: { createdAt: true },
  });
  const now = Date.now();
  if (!lastInbound || lastInbound.createdAt.getTime() > now ||
      now - lastInbound.createdAt.getTime() >= FACEBOOK_STANDARD_WINDOW_MS) {
    throw new FacebookSendError(409, "Facebook's 24-hour reply window has closed. Wait for a new customer message.");
  }
  return { conversation, owner, access };
}

export async function sendFacebookConversationText(requesterSellerId: number, conversationId: number, text: string) {
  if (!text.trim() || text.length > 1000) throw new FacebookSendError(400, "Facebook text must contain 1–1000 characters");
  return prisma.$transaction(async tx => {
    const { conversation, owner } = await authorizeFacebookReply(tx, requesterSellerId, conversationId);
    let mid: string;
    try {
      mid = await sendFacebookText(conversation.externalThreadId!, conversation.externalUserId,
        decrypt(owner.connection.accessToken!), text);
    } catch {
      throw new FacebookSendError(502, "Facebook message delivery could not be confirmed");
    }
    const message = await tx.message.create({ data: {
      conversationId, externalMessageId: mid, sender: "SELLER", direction: "OUTBOUND",
      status: "SENT", type: "text", text, isRead: true,
    } });
    await tx.conversation.update({ where: { id: conversationId }, data: { lastMessage: text, lastMessageAt: message.createdAt } });
    return message;
  }, { maxWait: 10000, timeout: 30000 });
}

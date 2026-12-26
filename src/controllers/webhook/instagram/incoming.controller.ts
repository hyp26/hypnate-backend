import crypto from "crypto";
import { Request, Response } from "express";
import prisma from "../../../prisma/client";
import { ENV } from "../../../config/env";
import { lockInstagramAccount, instagramId, resolveInstagramOwner } from "../../../services/instagramOwnership.service";
import { acquireConversationRowLock } from "../../../services/conversationLock.service";
import { emitAuthorizedConversationEvents } from "../../../services/conversationRealtime.service";
import { instagramCustomerName } from "../../../services/instagramApi.service";
import { decrypt, encrypt } from "../../../services/crypto.service";
import { instagramAttachment, attachmentDisplay, IncomingAttachment } from "../../../services/chatAttachmentReference.service";

const record = (value: unknown): Record<string, any> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export function verifyInstagramSignature(raw: unknown, signature: unknown, secret: string | undefined): boolean {
  if (!secret || !Buffer.isBuffer(raw) || typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = crypto.createHmac("sha256", secret).update(raw).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

export const verifyInstagramWebhook = (req: Request, res: Response) => {
  const token = ENV.INSTAGRAM_WEBHOOK_VERIFY_TOKEN;
  const supplied = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (!token || typeof supplied !== "string" || typeof challenge !== "string" ||
      challenge.length > 1024 || req.query["hub.mode"] !== "subscribe") return res.sendStatus(403);
  const a = Buffer.from(token), b = Buffer.from(supplied);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(403);
  return res.type("text/plain").send(challenge);
};

export type InstagramEvent = { accountId: string; customerId: string; mid: string; text: string; timestamp: Date; echo: boolean; type: string; attachment?: IncomingAttachment };

export function parseInstagramEvents(body: unknown): InstagramEvent[] {
  const root = record(body);
  if (root.object !== "instagram") return [];
  const events: InstagramEvent[] = [];
  for (const entryValue of array(root.entry)) {
    const entry = record(entryValue);
    if (!instagramId(entry.id)) continue;
    for (const value of array(entry.messaging)) {
      const event = record(value), message = record(event.message);
      const sender = record(event.sender).id, recipient = record(event.recipient).id;
      const echo = message.is_echo === true;
      if (!instagramId(sender) || !instagramId(recipient) || sender === recipient ||
          (echo ? sender !== entry.id : recipient !== entry.id) ||
          typeof message.mid !== "string" || !message.mid || message.mid.length > 512 ||
          message.is_deleted === true || message.is_unsupported === true ||
          !Number.isSafeInteger(event.timestamp) || event.timestamp <= 0 || event.timestamp > Date.now() + 60000) continue;
      const hasAttachment = array(message.attachments).length > 0;
      const attachment = !echo ? instagramAttachment(message) : undefined;
      const type = attachment?.kind ?? "text";
      const text = typeof message.text === "string" && message.text.trim()
        ? message.text.slice(0, 10000) : attachment ? `[Instagram ${attachment.kind} message]` : hasAttachment ? "[Instagram attachment]" : "";
      if (!text) continue;
      events.push({ accountId: entry.id, customerId: echo ? recipient : sender, mid: message.mid,
        text, timestamp: new Date(Math.min(event.timestamp, Date.now())), echo, type, attachment });
    }
  }
  return events;
}

// Serializable by account, with durable message-ID de-duplication. Echoes
// for our own sends arrive after the outbound transaction commits.
export async function persistInstagramEvent(event: InstagramEvent) {
  return prisma.$transaction(async tx => {
    await lockInstagramAccount(tx, event.accountId);
    const owner = await resolveInstagramOwner(tx, event.accountId);
    if (!owner) return null;
    const sellerId = owner.connection.sellerId;
    const key = { sellerId, platform: "INSTAGRAM" as const, externalUserId: event.customerId, externalThreadId: event.accountId };
    let conversation = await tx.conversation.findUnique({
      where: { sellerId_platform_externalUserId_externalThreadId: key },
    });
    if (!conversation) {
      // A native outgoing echo alone does not establish customer consent.
      if (event.echo) return null;
      conversation = await tx.conversation.create({ data: {
        ...key, customerName: "Instagram customer", status: "OPEN", unreadCount: 0,
      } });
    }
    if (!(await acquireConversationRowLock(tx, conversation.id))) return null;
    const duplicate = await tx.message.findUnique({
      where: { conversationId_externalMessageId: { conversationId: conversation.id, externalMessageId: event.mid } },
      select: { id: true },
    });
    if (duplicate) return null;
    // Retry only placeholder names on a new inbound event. The provider may
    // withhold profile information; a profile failure must not lose a message.
    if (!event.echo && conversation.customerName === "Instagram customer" && owner.connection.accessToken && owner.tokenExpiresAt.getTime() > Date.now()) {
      let name: string | null = null;
      try { name = await instagramCustomerName(event.customerId, decrypt(owner.connection.accessToken)); } catch { /* optional profile */ }
      if (name) await tx.conversation.update({ where: { id: conversation.id }, data: { customerName: name } });
    }
    const attachment = event.echo ? undefined : event.attachment;
    const message = await tx.message.create({ data: {
      conversationId: conversation.id, externalMessageId: event.mid,
      sender: event.echo ? "SELLER" : "CUSTOMER", direction: event.echo ? "OUTBOUND" : "INBOUND",
      type: event.type, text: event.text, status: event.echo ? "SENT" : "DELIVERED",
      isRead: event.echo, createdAt: event.timestamp,
      ...(attachment ? {
        metadata: { chatAttachment: attachmentDisplay(attachment) },
        attachment: { create: {
          platform: "INSTAGRAM", sourceSellerId: sellerId, sourceConnectionId: owner.connection.id,
          sourceThreadId: event.accountId, providerFileId: encrypt(attachment.providerFileId),
          kind: attachment.kind, fileName: attachment.fileName, declaredSize: attachment.declaredSize,
        } },
      } : {}),
    } });
    // Delayed webhooks must not rewind the displayed preview.
    if (!event.echo) {
      await tx.conversation.update({ where: { id: conversation.id }, data: { unreadCount: { increment: 1 }, status: "OPEN" } });
    }
    await tx.conversation.updateMany({
      where: { id: conversation.id, OR: [{ lastMessageAt: null }, { lastMessageAt: { lte: event.timestamp } }] },
      data: { lastMessage: event.text, lastMessageAt: event.timestamp },
    });
    return message;
  }, { maxWait: 10000, timeout: 30000 });
}

export const receiveInstagramWebhook = async (req: Request, res: Response) => {
  if (!verifyInstagramSignature((req as Request & { rawBody?: Buffer }).rawBody, req.get("x-hub-signature-256"), ENV.INSTAGRAM_WEBHOOK_APP_SECRET)) {
    return res.sendStatus(403);
  }
  try {
    for (const event of parseInstagramEvents(req.body)) {
      const message = await persistInstagramEvent(event);
      if (message) {
        await emitAuthorizedConversationEvents(req.app.get("io"), message.conversationId, [
          { event: "conversation_updated", payload: { conversationId: message.conversationId, conversation: null }, toSellerRoom: true, refreshConversationInPayload: true },
          { event: "new_message", payload: message },
        ]);
      }
    }
    return res.sendStatus(200);
  } catch {
    // No false acknowledgment on database failures; Meta may retry.
    return res.sendStatus(503);
  }
};

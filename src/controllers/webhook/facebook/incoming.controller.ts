import crypto from "crypto";
import { Request, Response } from "express";
import prisma from "../../../prisma/client";
import { ENV } from "../../../config/env";
import { lockFacebookAccount, facebookId, resolveFacebookOwner } from "../../../services/facebookOwnership.service";
import { acquireConversationRowLock } from "../../../services/conversationLock.service";
import { emitAuthorizedConversationEvents } from "../../../services/conversationRealtime.service";
import { facebookCustomerName } from "../../../services/facebookApi.service";
import { logger } from "../../../utils/logger";
import { decrypt, encrypt } from "../../../services/crypto.service";
import { facebookAttachment, attachmentDisplay, IncomingAttachment } from "../../../services/chatAttachmentReference.service";

const record = (value: unknown): Record<string, any> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export function verifyFacebookSignature(raw: unknown, signature: unknown, secret: string | undefined): boolean {
  if (!secret || !Buffer.isBuffer(raw) || typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = crypto.createHmac("sha256", secret).update(raw).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

export const verifyFacebookWebhook = (req: Request, res: Response) => {
  const token = ENV.FACEBOOK_WEBHOOK_VERIFY_TOKEN;
  const supplied = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (!token || typeof supplied !== "string" || typeof challenge !== "string" ||
      challenge.length > 1024 || req.query["hub.mode"] !== "subscribe") return res.sendStatus(403);
  const a = Buffer.from(token), b = Buffer.from(supplied);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(403);
  return res.type("text/plain").send(challenge);
};

export type FacebookEvent = { accountId: string; customerId: string; mid: string; text: string; timestamp: Date; echo: boolean; type: string; attachment?: IncomingAttachment };

// Only fixed counters are logged; never log webhook payloads or identifiers.
type FacebookParseDiagnostics = {
  nonPage: number; entries: number; invalidEntry: number; events: number;
  invalidIdentity: number; invalidMessage: number; invalidTimestamp: number; emptyContent: number;
};
type FacebookPersistenceDiagnostics = {
  inactiveOrUnknownOwner: number; echoWithoutConversation: number; missingConversationLock: number; duplicate: number;
};
const parseDiagnostics = (): FacebookParseDiagnostics => ({
  nonPage: 0, entries: 0, invalidEntry: 0, events: 0,
  invalidIdentity: 0, invalidMessage: 0, invalidTimestamp: 0, emptyContent: 0,
});
const persistenceDiagnostics = (): FacebookPersistenceDiagnostics => ({
  inactiveOrUnknownOwner: 0, echoWithoutConversation: 0, missingConversationLock: 0, duplicate: 0,
});
export function parseFacebookEvents(body: unknown, diagnostics = parseDiagnostics()): FacebookEvent[] {
  const root = record(body);
  if (root.object !== "page") { diagnostics.nonPage++; return []; }
  const events: FacebookEvent[] = [];
  for (const entryValue of array(root.entry)) {
    diagnostics.entries++;
    const entry = record(entryValue);
    if (!facebookId(entry.id)) { diagnostics.invalidEntry++; continue; }
    for (const value of array(entry.messaging)) {
      diagnostics.events++;
      const event = record(value), message = record(event.message);
      const sender = record(event.sender).id, recipient = record(event.recipient).id;
      const echo = message.is_echo === true;
      if (!facebookId(sender) || !facebookId(recipient) || sender === recipient ||
          (echo ? sender !== entry.id : recipient !== entry.id)) {
        diagnostics.invalidIdentity++; continue;
      }
      if (typeof message.mid !== "string" || !message.mid || message.mid.length > 512 ||
          message.is_deleted === true || message.is_unsupported === true) {
        diagnostics.invalidMessage++; continue;
      }
      if (!Number.isSafeInteger(event.timestamp) || event.timestamp <= 0 || event.timestamp > Date.now() + 60000) {
        diagnostics.invalidTimestamp++; continue;
      }
      const hasAttachment = array(message.attachments).length > 0;
      const attachment = !echo ? facebookAttachment(message) : undefined;
      const type = attachment?.kind ?? "text";
      const text = typeof message.text === "string" && message.text.trim()
        ? message.text.slice(0, 10000) : attachment ? `[Facebook ${attachment.kind} message]` : hasAttachment ? "[Facebook attachment]" : "";
      if (!text) { diagnostics.emptyContent++; continue; }
      events.push({ accountId: entry.id, customerId: echo ? recipient : sender, mid: message.mid,
        text, timestamp: new Date(Math.min(event.timestamp, Date.now())), echo, type, attachment });
    }
  }
  return events;
}

// Serializable by account, with durable message-ID de-duplication. Echoes
// for our own sends arrive after the outbound transaction commits.
export async function persistFacebookEvent(event: FacebookEvent, diagnostics = persistenceDiagnostics()) {
  return prisma.$transaction(async tx => {
    await lockFacebookAccount(tx, event.accountId);
    const owner = await resolveFacebookOwner(tx, event.accountId);
    if (!owner) { diagnostics.inactiveOrUnknownOwner++; return null; }
    const sellerId = owner.connection.sellerId;
    const key = { sellerId, platform: "FACEBOOK" as const, externalUserId: event.customerId, externalThreadId: event.accountId };
    let conversation = await tx.conversation.findUnique({
      where: { sellerId_platform_externalUserId_externalThreadId: key },
    });
    if (!conversation) {
      // A native outgoing echo alone does not establish customer consent.
      if (event.echo) { diagnostics.echoWithoutConversation++; return null; }
      conversation = await tx.conversation.create({ data: {
        ...key, customerName: "Facebook customer", status: "OPEN", unreadCount: 0,
      } });
    }
    if (!(await acquireConversationRowLock(tx, conversation.id))) { diagnostics.missingConversationLock++; return null; }
    const duplicate = await tx.message.findUnique({
      where: { conversationId_externalMessageId: { conversationId: conversation.id, externalMessageId: event.mid } },
      select: { id: true },
    });
    if (duplicate) { diagnostics.duplicate++; return null; }
    // Retry only placeholder names on a new inbound event. The provider may
    // withhold profile information; a profile failure must not lose a message.
    if (!event.echo && conversation.customerName === "Facebook customer" && owner.connection.accessToken && (!owner.tokenExpiresAt || owner.tokenExpiresAt.getTime() > Date.now())) {
      let name: string | null = null;
      try { name = await facebookCustomerName(event.customerId, decrypt(owner.connection.accessToken)); } catch { /* optional profile */ }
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
          platform: "FACEBOOK", sourceSellerId: sellerId, sourceConnectionId: owner.connection.id,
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

export const receiveFacebookWebhook = async (req: Request, res: Response) => {
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  const signature = req.get("x-hub-signature-256");
  if (!verifyFacebookSignature(raw, signature, ENV.FACEBOOK_APP_SECRET)) {
    const reason = !ENV.FACEBOOK_APP_SECRET ? "secret_not_configured" :
      !Buffer.isBuffer(raw) ? "raw_body_missing" :
      typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature) ? "signature_missing_or_malformed" :
      "signature_mismatch";
    logger.warn("Facebook webhook rejected", { reason });
    return res.sendStatus(403);
  }
  const parsing = parseDiagnostics();
  const persistence = persistenceDiagnostics();
  let parsed = 0, saved = 0, realtimeNotConfirmed = 0;
  let stage: "parse" | "persist" | "realtime" = "parse";
  try {
    const events = parseFacebookEvents(req.body, parsing);
    parsed = events.length;
    logger.info("Facebook webhook verified", { parsed, ...parsing });
    for (const event of events) {
      stage = "persist";
      const message = await persistFacebookEvent(event, persistence);
      if (message) {
        saved++;
        stage = "realtime";
        const emitted = await emitAuthorizedConversationEvents(req.app.get("io"), message.conversationId, [
          { event: "conversation_updated", payload: { conversationId: message.conversationId, conversation: null }, toSellerRoom: true, refreshConversationInPayload: true },
          { event: "new_message", payload: message },
        ]);
        if (emitted === null) realtimeNotConfirmed++;
      }
    }
    logger.info("Facebook webhook processed", { parsed, saved, realtimeNotConfirmed, ...persistence });
    return res.sendStatus(200);
  } catch (error) {
    // Never log exception text, which may contain customer content or credentials.
    const candidate = error && typeof error === "object" && "code" in error ? error.code : null;
    const prismaCode = typeof candidate === "string" && /^P[0-9]{4}$/.test(candidate) ? candidate : undefined;
    logger.warn("Facebook webhook processing failed", { stage, parsed, saved, prismaCode });
    // No false acknowledgment on database failures; Meta may retry.
    return res.sendStatus(503);
  }
};

import { authorizeFacebookReply, FacebookSendError } from "../services/facebookMessaging.service";
import { sendFacebookMedia } from "../services/facebookApi.service";
import { Request, Response } from "express";
import crypto from "crypto";
import prisma from "../prisma/client";
import { getSellerId } from "../services/seller.service";
import { resolveConversationAccess } from "../services/conversationAccess.service";
import { pauseSalesAutomationForHuman } from "../services/salesAutomation/handover";
import { acquireTelegramSellerLock } from "../services/telegramConnectionLock.service";
import { resolveActiveOwner } from "../services/whatsappOwnership.service";
import { classifyAttachmentBytes } from "../services/chatAttachment.service";
import { MAX_CHAT_ATTACHMENT_BYTES, safeAttachmentFilename } from "../services/chatAttachmentReference.service";
import { storePrivateChatMedia } from "../services/chatMediaStorage.service";
import { decrypt } from "../services/crypto.service";
import { sendChatMedia } from "../services/messaging/chatMedia.service";
import { authorizeInstagramReply, InstagramSendError } from "../services/instagramMessaging.service";
import { sendInstagramMedia, InstagramMediaApiError } from "../services/instagramApi.service";
import { prepareInstagramMediaDelivery, InstagramMediaPreparationError } from "../services/instagramMediaDelivery.service";
import { emitAuthorizedConversationEvents } from "../services/conversationRealtime.service";
import { logger } from "../utils/logger";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const unavailable = { message: "Conversation or active channel not found" };

export const sendConversationMedia = async (req: Request, res: Response) => {
  let stage = "authorization";
  let mediaChannel = "Instagram";
  try {
    const sellerId = await getSellerId(req);
    if (!sellerId) return res.status(401).json({ message: "Unauthorized" });
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid conversation id" });
    const file = req.file;
    const rawCaption = req.body?.caption ?? "";
    if (typeof rawCaption !== "string" || rawCaption.length > 1024 || !file?.buffer?.length) {
      return res.status(400).json({ message: "Select one photo or MP4 video with an optional caption (max 1024 characters)" });
    }
    const caption = rawCaption.trim();
    const kind = file.mimetype === "video/mp4" ? "video" : "image";
    if (!["image/jpeg", "image/png", "video/mp4"].includes(file.mimetype)) {
      return res.status(415).json({ message: "Only JPEG, PNG and MP4 files are supported" });
    }
    if (file.buffer.length > (kind === "image" ? MAX_IMAGE_BYTES : MAX_CHAT_ATTACHMENT_BYTES)) {
      return res.status(413).json({ message: "Images must be at most 5 MB and MP4 videos at most 10 MB" });
    }
    let verified: ReturnType<typeof classifyAttachmentBytes>;
    try {
      verified = classifyAttachmentBytes(kind, file.originalname, file.buffer);
      if (verified.mimeType !== file.mimetype) throw new Error();
    } catch {
      return res.status(415).json({ message: "File contents do not match a supported image or MP4 video" });
    }
    const name = safeAttachmentFilename(file.originalname, "attachment." + verified.extension);
    const first = await prisma.$transaction(async tx => {
      const result = await resolveConversationAccess(tx, id, sellerId);
      if (result) await pauseSalesAutomationForHuman(tx, id, result.ownerSellerId);
      return result;
    });
    if (!first || !["WHATSAPP", "TELEGRAM", "INSTAGRAM", "FACEBOOK"].includes(first.conversation.platform) || !first.conversation.externalThreadId) {
      return res.status(404).json(unavailable);
    }

    if (first.conversation.platform === "INSTAGRAM") {
      if (caption) return res.status(400).json({ message: "Send Instagram captions as a separate text message" });
      await prisma.$transaction(tx => authorizeInstagramReply(tx, sellerId, id));
    }

    if (first.conversation.platform === "FACEBOOK") {
      mediaChannel = "Facebook";
      if (caption) return res.status(400).json({ message: "Send Facebook captions as a separate text message" });
      await prisma.$transaction(tx => authorizeFacebookReply(tx, sellerId, id));
    }

    // Stage bytes privately before delivery. Only Instagram receives a short-lived
    // server-signed capability, never the underlying Cloudinary URL.
    // A timeout can leave an unreferenced private object; do not delete on uncertain commit.
    const storageKey = "hypnate-private-chat/" + crypto.randomBytes(32).toString("hex") + "." + verified.extension;
    try {
      await storePrivateChatMedia(storageKey, file.buffer);
    } catch {
      return res.status(503).json({ message: "Could not store the attachment; no message was sent" });
    }

    // Verify Meta can fetch the actual staged object from the public API
    // before beginning a non-idempotent delivery. No message is sent on failure.
    stage = "media_preparation";
    const instagramUrl = ["INSTAGRAM", "FACEBOOK"].includes(first.conversation.platform)
      ? await prepareInstagramMediaDelivery(storageKey, file.buffer) : null;

    stage = "delivery_authorization";
    const message = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      // Telegram lifecycle uses the same seller lock. Acquire it BEFORE
      // the conversation row lock to avoid inverting the lifecycle order.
      if (first.conversation.platform === "TELEGRAM") await acquireTelegramSellerLock(tx, first.ownerSellerId);
      const access = await resolveConversationAccess(tx, id, sellerId);
      if (!access || access.ownerSellerId !== first.ownerSellerId ||
          access.conversation.platform !== first.conversation.platform ||
          access.conversation.externalThreadId !== first.conversation.externalThreadId ||
          access.conversation.externalUserId !== first.conversation.externalUserId) return null;
      const conversation = access.conversation;
      const thread = conversation.externalThreadId!;
      let connectionId: number;
      if (conversation.platform === "WHATSAPP") {
        // resolveConversationAccess holds the normalized phone ownership lock.
        const owner = await resolveActiveOwner(tx, thread);
        if (owner.sellerId !== access.ownerSellerId) return null;
        connectionId = owner.connectionId;
      } else if (conversation.platform === "INSTAGRAM") {
        const { owner, access: current } = await authorizeInstagramReply(tx, sellerId, id);
        if (current.ownerSellerId !== access.ownerSellerId) return null;
        connectionId = owner.connection.id;
      } else if (conversation.platform === "FACEBOOK") {
        const { owner, access: current } = await authorizeFacebookReply(tx, sellerId, id);
        if (current.ownerSellerId !== access.ownerSellerId) return null;
        connectionId = owner.connection.id;
      } else {
        connectionId = Number(thread);
        if (!Number.isSafeInteger(connectionId) || connectionId <= 0) return null;
      }
      const connection = await tx.channelConnection.findFirst({
        where: { id: connectionId, sellerId: access.ownerSellerId, platform: conversation.platform, isActive: true },
        select: { accessToken: true },
      });
      if (!connection?.accessToken) return null;

      // The bounded provider operation and durable message write occur
      // under the channel/conversation locks, so revocation or transfer
      // cannot silently rebind media to a different seller/bot.
      const token = decrypt(connection.accessToken);
      stage = "provider_send";
      const externalMessageId = conversation.platform === "INSTAGRAM"
        ? await sendInstagramMedia(thread, conversation.externalUserId, token, kind, instagramUrl!)
        : conversation.platform === "FACEBOOK"
        ? await sendFacebookMedia(thread, conversation.externalUserId, token, kind, instagramUrl!)
        : await sendChatMedia(conversation.platform, token, thread,
          conversation.externalUserId, { kind, mimeType: verified.mimeType, fileName: name, bytes: file.buffer, caption });
      stage = "message_persistence";
      const text = caption || (kind === "image" ? "[Image message]" : "[Video message]");
      const created = await tx.message.create({
        data: {
          conversationId: id, sender: "SELLER", direction: "OUTBOUND", status: "SENT",
          text, type: kind, externalMessageId, isRead: true,
          metadata: { chatAttachment: { kind, fileName: name } },
          attachment: { create: {
            platform: conversation.platform, sourceSellerId: access.ownerSellerId,
            sourceConnectionId: connectionId, sourceThreadId: thread, providerFileId: externalMessageId,
            kind, fileName: name, status: "READY", storageKey, mimeType: verified.mimeType,
            declaredSize: file.buffer.length, byteSize: file.buffer.length,
          } },
        },
      });
      await tx.conversation.update({ where: { id }, data: { lastMessage: text, lastMessageAt: new Date() } });
      return created;
    }, { maxWait: 10000, timeout: 45000 });
    if (!message) return res.status(404).json(unavailable);
    // Do not report a failed send if only realtime notification fails.
    try {
      const io = req.app.get("io");
      if (io) await emitAuthorizedConversationEvents(io, id, [
        { event: "new_message", payload: message },
        { event: "conversation_updated", payload: { conversationId: id, conversation: null }, toSellerRoom: true, refreshConversationInPayload: true },
      ]);
    } catch { logger.warn("Media message realtime notification not confirmed"); }
    return res.json(message);
  } catch (error) {
    if (error instanceof InstagramSendError || error instanceof FacebookSendError) return res.status(error.status).json({ message: error.message });
    if (error instanceof InstagramMediaPreparationError) {
      logger.warn("Instagram media URL preflight failed", { issue: error.issue, httpStatus: error.httpStatus });
      const reason = error.issue === "configuration" ? "HTTPS media URL is not configured" :
        error.issue === "invalid_response" ? "media URL did not return the expected file" :
        "media URL could not be reached" + (error.httpStatus ? " (HTTP " + error.httpStatus + ")" : "");
      return res.status(503).json({ message: mediaChannel + ": " + reason + ". No message was sent." });
    }
    if (error instanceof InstagramMediaApiError) {
      logger.warn("Instagram Send API media request failed", { outcome: error.outcome, httpStatus: error.httpStatus,
        providerCode: error.providerCode, providerSubcode: error.providerSubcode });
      if (error.outcome === "rejected") {
        const detail = error.providerCode === undefined ? "" : " (code " + error.providerCode +
          (error.providerSubcode === undefined ? "" : ", subcode " + error.providerSubcode) + ")";
        return res.status(502).json({ message: "Instagram rejected the attachment" + detail + ". No delivery was confirmed." });
      }
      if (error.outcome === "timeout") return res.status(502).json({ message: "Instagram media request timed out. Check the conversation before retrying." });
    }
    // Provider requests can contain bot tokens, credentials and bytes.
    // A lost response or database commit failure is ambiguous: do not
    // claim no delivery or automatically retry.
    logger.warn("Outbound media delivery not confirmed", { stage });
    return res.status(502).json({ message: "Media delivery could not be confirmed. Check the conversation before retrying." });
  }
};

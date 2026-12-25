import { Request, Response } from "express";
import prisma from "../prisma/client";
import { getSellerId } from "../services/seller.service";
import { resolveConversationAccess } from "../services/conversationAccess.service";
import { safeAttachmentFilename } from "../services/chatAttachmentReference.service";
import { readPrivateChatMedia } from "../services/chatMediaStorage.service";

export async function findAuthorizedAttachment(sellerId: number, conversationId: number, messageId: number) {
  return prisma.$transaction(async tx => {
    if (!(await resolveConversationAccess(tx, conversationId, sellerId))) return null;
    return tx.messageAttachment.findFirst({
      where: { messageId, message: { conversationId, OR: [
        { direction: "INBOUND", sender: "CUSTOMER" },
        { direction: "OUTBOUND", sender: "SELLER" },
      ] } },
    });
  }, { maxWait: 10000, timeout: 30000 });
}

export const getChatAttachment = async (req: Request, res: Response) => {
  try {
    const sellerId = await getSellerId(req);
    if (!sellerId) return res.status(401).json({ message: "Unauthorized" });
    const conversationId = Number(req.params.id), messageId = Number(req.params.messageId);
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0 || !Number.isSafeInteger(messageId) || messageId <= 0) {
      return res.status(400).json({ message: "Invalid attachment address" });
    }
    res.set("Cache-Control", "private, no-store");
    const attachment = await findAuthorizedAttachment(sellerId, conversationId, messageId);
    if (!attachment) return res.status(404).json({ message: "Attachment not found" });
    if (attachment.status === "FAILED") return res.status(410).json({ message: "Attachment could not be archived" });
    if (attachment.status !== "READY" || !attachment.storageKey || !attachment.mimeType) {
      return res.status(202).json({ message: "Attachment is being processed" });
    }
    const bytes = await readPrivateChatMedia(attachment.storageKey);
    // Check again after network I/O so a revoked share or transferred
    // conversation cannot disclose bytes to a previously authorized caller.
    const current = await findAuthorizedAttachment(sellerId, conversationId, messageId);
    if (!current || current.status !== "READY" || current.storageKey !== attachment.storageKey) {
      return res.status(404).json({ message: "Attachment not found" });
    }
    const image = attachment.kind === "image" && ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(attachment.mimeType);
    const video = attachment.kind === "video" && attachment.mimeType === "video/mp4";
    const inline = image || video;
    const name = safeAttachmentFilename(attachment.fileName, "attachment");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Content-Disposition", (inline ? "inline" : "attachment") + '; filename="' + name + '"');
    res.type(inline ? attachment.mimeType : "application/octet-stream");
    return res.send(bytes);
  } catch {
    return res.status(503).json({ message: "Attachment temporarily unavailable" });
  }
};

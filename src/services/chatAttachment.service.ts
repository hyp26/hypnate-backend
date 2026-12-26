import { resolveFacebookOwner } from "./facebookOwnership.service";
import axios from "axios";
import crypto from "crypto";
import type { MessageAttachment } from "@prisma/client";
import prisma from "../prisma/client";
import { ENV } from "../config/env";
import { decrypt } from "./crypto.service";
import { resolveConversationAccess } from "./conversationAccess.service";
import { resolveActiveOwner } from "./whatsappOwnership.service";
import { resolveInstagramOwner } from "./instagramOwnership.service";
import { MAX_CHAT_ATTACHMENT_BYTES, isInstagramMediaUrl } from "./chatAttachmentReference.service";
import { storePrivateChatMedia } from "./chatMediaStorage.service";
import { logger } from "../utils/logger";

const MAX_ATTEMPTS = 6;
const LEASE_MS = 90_000;
const retryDelay = (attempt: number) => Math.min(60 * 60_000, 15_000 * 2 ** Math.max(0, attempt - 1));
class UnsupportedAttachment extends Error {}

// Only verified raster images are rendered inline. All documents are
// downloaded, never embedded as active content.
export function classifyAttachmentBytes(kind: string, fileName: string, bytes: Buffer) {
  if (!bytes.length || bytes.length > MAX_CHAT_ATTACHMENT_BYTES) throw new UnsupportedAttachment();
  if (kind === "image") {
    if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
      return { mimeType: "image/jpeg", extension: "jpg" };
    if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
      return { mimeType: "image/png", extension: "png" };
    if (bytes.length > 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
      return { mimeType: "image/webp", extension: "webp" };
    if (bytes.length > 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6)))
      return { mimeType: "image/gif", extension: "gif" };
    throw new UnsupportedAttachment();
  }
  // V1 accepts ISO BMFF MP4, not arbitrary video/HTML or QuickTime files.
  // Validate the leading ftyp box and allow only recognized MP4 brands.
  if (kind === "video") {
    if (bytes.length < 24 || bytes.toString("ascii", 4, 8) !== "ftyp") throw new UnsupportedAttachment();
    const boxSize = bytes.readUInt32BE(0);
    const brands = ["isom", "iso2", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V "];
    if (boxSize < 16 || boxSize > bytes.length || boxSize > 256 || boxSize % 4 !== 0 ||
        !brands.includes(bytes.toString("ascii", 8, 12))) throw new UnsupportedAttachment();
    return { mimeType: "video/mp4", extension: "mp4" };
  }
  if (kind !== "document") throw new UnsupportedAttachment();
  const extension = fileName.split(".").pop()?.toLowerCase() || "";
  if (bytes.toString("ascii", 0, 5) === "%PDF-") return { mimeType: "application/octet-stream", extension: "pdf" };
  if (["doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv"].includes(extension)) {
    return { mimeType: "application/octet-stream", extension };
  }
  throw new UnsupportedAttachment();
}

export function isWhatsAppMediaUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "lookaside.fbsbx.com" &&
      !url.username && !url.password && !url.port &&
      ["/whatsapp_business/attachments", "/whatsapp_business/attachments/"].includes(url.pathname);
  } catch { return false; }
}

export function isTelegramFilePath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 &&
    /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value) &&
    value.split("/").every(segment => segment !== "." && segment !== "..");
}

// Reauthorize against the original seller, exact connection and thread.
// A WhatsApp transfer or disconnected/replaced bot cannot rebind a queued
// provider reference to a different tenant's credentials.
async function getSourceCredential(job: MessageAttachment): Promise<string | null> {
  return prisma.$transaction(async tx => {
    const row = await tx.message.findUnique({
      where: { id: job.messageId },
      select: { conversationId: true, direction: true, sender: true },
    });
    if (!row || row.direction !== "INBOUND" || row.sender !== "CUSTOMER") return null;
    const access = await resolveConversationAccess(tx, row.conversationId, job.sourceSellerId);
    if (!access || access.accessType !== "OWNER" || access.ownerSellerId !== job.sourceSellerId ||
      access.conversation.platform !== job.platform ||
      access.conversation.externalThreadId !== job.sourceThreadId) return null;
    if (job.platform === "WHATSAPP") {
      const owner = await resolveActiveOwner(tx, job.sourceThreadId);
      if (owner.connectionId !== job.sourceConnectionId || owner.sellerId !== job.sourceSellerId) return null;
    } else if (job.platform === "INSTAGRAM") {
      const owner = await resolveInstagramOwner(tx, job.sourceThreadId);
      if (!owner || owner.connection.id !== job.sourceConnectionId || owner.connection.sellerId !== job.sourceSellerId ||
          owner.tokenExpiresAt.getTime() <= Date.now()) return null;
    } else if (job.platform === "FACEBOOK") {
      const owner = await resolveFacebookOwner(tx, job.sourceThreadId);
      if (!owner || owner.connection.id !== job.sourceConnectionId || owner.connection.sellerId !== job.sourceSellerId ||
          (owner.tokenExpiresAt !== null && owner.tokenExpiresAt.getTime() <= Date.now())) return null;
    } else if (job.platform !== "TELEGRAM" || job.sourceThreadId !== String(job.sourceConnectionId)) {
      return null;
    }
    const connection = await tx.channelConnection.findFirst({
      where: { id: job.sourceConnectionId, sellerId: job.sourceSellerId, platform: job.platform, isActive: true },
      select: { accessToken: true },
    });
    return connection?.accessToken ?? null;
  }, { maxWait: 10000, timeout: 30000 });
}

const jsonConfig = { timeout: 10000, maxRedirects: 0, maxContentLength: 65536 };
const bytesConfig = { timeout: 15000, maxRedirects: 0, maxContentLength: MAX_CHAT_ATTACHMENT_BYTES, responseType: "arraybuffer" as const };
async function downloadProviderAttachment(job: MessageAttachment, token: string) {
  if (job.declaredSize !== null && job.declaredSize > MAX_CHAT_ATTACHMENT_BYTES) throw new UnsupportedAttachment();
  if (job.platform === "INSTAGRAM" || job.platform === "FACEBOOK") {
    if (!job.providerFileId.startsWith("gcm:v1:")) throw new UnsupportedAttachment();
    const url = decrypt(job.providerFileId);
    if (!isInstagramMediaUrl(url)) throw new UnsupportedAttachment();
    // Authenticated webhook URLs are pre-signed. Never forward an account token to a CDN.
    const data = await axios.get(url, bytesConfig);
    return Buffer.from(data.data);
  }
  if (job.platform === "TELEGRAM") {
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token) || !/^[A-Za-z0-9_-]{1,512}$/.test(job.providerFileId)) throw new UnsupportedAttachment();
    const info = await axios.get(
      "https://api.telegram.org/bot" + token + "/getFile",
      { ...jsonConfig, params: { file_id: job.providerFileId } },
    );
    const file = info.data?.result;
    if (info.data?.ok !== true || !isTelegramFilePath(file?.file_path)) throw new Error("Provider file unavailable");
    if (typeof file.file_size === "number" && file.file_size > MAX_CHAT_ATTACHMENT_BYTES) throw new UnsupportedAttachment();
    const data = await axios.get("https://api.telegram.org/file/bot" + token + "/" + file.file_path, bytesConfig);
    return Buffer.from(data.data);
  }
  if (job.platform === "WHATSAPP") {
    if (!/^\d{1,80}$/.test(job.providerFileId) || !/^\d{1,80}$/.test(job.sourceThreadId) ||
        !/^v\d+\.\d+$/.test(ENV.META_GRAPH_VERSION)) throw new UnsupportedAttachment();
    const headers = { Authorization: "Bearer " + token };
    const info = await axios.get("https://graph.facebook.com/" + ENV.META_GRAPH_VERSION + "/" + job.providerFileId, {
      ...jsonConfig, headers, params: { phone_number_id: job.sourceThreadId },
    });
    if (!isWhatsAppMediaUrl(info.data?.url)) throw new Error("Provider file unavailable");
    if (Number(info.data?.file_size) > MAX_CHAT_ATTACHMENT_BYTES) throw new UnsupportedAttachment();
    const data = await axios.get(info.data.url, { ...bytesConfig, headers });
    return Buffer.from(data.data);
  }
  throw new UnsupportedAttachment();
}

export async function archiveChatAttachment(job: MessageAttachment): Promise<{ storageKey: string; mimeType: string; byteSize: number }> {
  const encrypted = await getSourceCredential(job);
  if (!encrypted) throw new Error("Source channel unavailable");
  const bytes = await downloadProviderAttachment(job, decrypt(encrypted));
  const { mimeType, extension } = classifyAttachmentBytes(job.kind, job.fileName, bytes);
  // A stable key makes retries harmless even after an upload response is lost.
  const hash = crypto.createHash("sha256").update([job.id, job.sourceSellerId, job.sourceConnectionId, job.providerFileId].join(":")).digest("hex");
  const storageKey = "hypnate-private-chat/" + hash + "." + extension;
  await storePrivateChatMedia(storageKey, bytes);
  const currentCredential = await getSourceCredential(job);
  if (!currentCredential || currentCredential !== encrypted) throw new Error("Source changed during download");
  return { storageKey, mimeType, byteSize: bytes.length };
}

type Archive = typeof archiveChatAttachment;
export async function processNextChatAttachment(archive: Archive = archiveChatAttachment): Promise<boolean> {
  const now = new Date();
  // Expired final attempts must not remain PROCESSING forever.
  await prisma.messageAttachment.updateMany({
    where: { status: "PROCESSING", leaseUntil: { lt: now }, attempts: { gte: MAX_ATTEMPTS } },
    data: { status: "FAILED", leaseToken: null, leaseUntil: null },
  });
  const eligible = {
    attempts: { lt: MAX_ATTEMPTS },
    OR: [{ status: "PENDING", nextAttemptAt: { lte: now } },
         { status: "PROCESSING", leaseUntil: { lt: now } }],
  };
  const candidate = await prisma.messageAttachment.findFirst({
    where: eligible,
    orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
  });
  if (!candidate) return false;
  const leaseToken = crypto.randomUUID();
  const claimed = await prisma.messageAttachment.updateMany({
    where: { id: candidate.id, ...eligible },
    data: { status: "PROCESSING", attempts: { increment: 1 }, leaseToken, leaseUntil: new Date(now.getTime() + LEASE_MS) },
  });
  if (claimed.count !== 1) return true;
  const job = { ...candidate, attempts: candidate.attempts + 1, leaseToken };
  try {
    const stored = await archive(job);
    await prisma.messageAttachment.updateMany({
      where: { id: job.id, status: "PROCESSING", leaseToken },
      data: { ...stored, status: "READY", leaseToken: null, leaseUntil: null },
    });
  } catch (err) {
    // Never log an Axios or Cloudinary error (may include credentials).
    const failed = err instanceof UnsupportedAttachment || job.attempts >= MAX_ATTEMPTS;
    await prisma.messageAttachment.updateMany({
      where: { id: job.id, status: "PROCESSING", leaseToken },
      data: { status: failed ? "FAILED" : "PENDING", leaseToken: null, leaseUntil: null,
        nextAttemptAt: new Date(Date.now() + retryDelay(job.attempts)) },
    });
    logger.warn("Chat attachment archive not confirmed", { attachmentId: job.id, failed });
  }
  return true;
}

export function startChatAttachmentWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      // Bounded batch and one upload at a time per instance.
      for (let i = 0; i < 5; i++) if (!(await processNextChatAttachment())) break;
    } catch {
      logger.error("Chat attachment worker failed");
    } finally { running = false; }
  };
  const interval = setInterval(() => void tick(), 2000);
  interval.unref();
  void tick();
  return () => clearInterval(interval);
}

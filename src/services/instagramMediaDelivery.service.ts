import crypto from "crypto";
import axios from "axios";
import type { Request, Response } from "express";
import { ENV } from "../config/env";
import { readPrivateChatMedia } from "./chatMediaStorage.service";
import { MAX_CHAT_ATTACHMENT_BYTES } from "./chatAttachmentReference.service";
import { logger } from "../utils/logger";

const TTL_SECONDS = 300;
const MAX_WARM_BYTES = 32 * 1024 * 1024;
const MAX_WARM_OBJECTS = 64;
const filePattern = /^[a-f0-9]{64}\.(jpg|png|mp4)$/;
const mime = (file: string) => file.endsWith(".mp4") ? "video/mp4" : file.endsWith(".png") ? "image/png" : "image/jpeg";
const signature = (file: string, expires: string) => crypto.createHmac("sha256", ENV.ENCRYPTION_KEY)
  .update("hypnate-instagram-media-v1\n" + file + "\n" + expires).digest("hex");

// Small, bounded, expiring warm cache for just-uploaded bytes. It is an
// optimization, not an authorization mechanism or storage dependency: every
// fetch still verifies the capability, and misses use private Cloudinary.
type WarmEntry = { bytes: Buffer; expiresAt: number; timer: ReturnType<typeof setTimeout> };
const warm = new Map<string, WarmEntry>();
let warmBytes = 0;
function forgetWarm(file: string) {
  const entry = warm.get(file);
  if (!entry) return;
  clearTimeout(entry.timer);
  warmBytes -= entry.bytes.length;
  warm.delete(file);
}
function rememberWarm(file: string, bytes: Buffer, expiresAt: number) {
  if (!filePattern.test(file) || !bytes.length || bytes.length > MAX_CHAT_ATTACHMENT_BYTES) throw new Error("Invalid media");
  forgetWarm(file);
  while (warm.size >= MAX_WARM_OBJECTS || warmBytes + bytes.length > MAX_WARM_BYTES) {
    const oldest = warm.keys().next().value;
    if (typeof oldest !== "string") throw new Error("Unable to stage media");
    forgetWarm(oldest);
  }
  const timer = setTimeout(() => forgetWarm(file), Math.max(0, expiresAt - Date.now()));
  timer.unref();
  warm.set(file, { bytes, expiresAt, timer });
  warmBytes += bytes.length;
}
async function deliveryBytes(file: string): Promise<Buffer> {
  const entry = warm.get(file);
  if (entry && entry.expiresAt > Date.now()) return entry.bytes;
  if (entry) forgetWarm(file);
  return readPrivateChatMedia("hypnate-private-chat/" + file);
}

export class InstagramMediaPreparationError extends Error {
  constructor(public issue: "configuration" | "unreachable" | "invalid_response", public httpStatus?: number) {
    super("Instagram media preparation failed");
  }
}

// Meta's Send API needs a fetchable URL. Only Meta receives this short-lived,
// object-specific bearer capability; the underlying Cloudinary asset stays private.
export function instagramMediaDeliveryUrl(storageKey: string, now = Date.now()): string {
  const file = storageKey.slice("hypnate-private-chat/".length);
  if (storageKey !== "hypnate-private-chat/" + file || !filePattern.test(file)) throw new Error("Invalid media key");
  const url = new URL("/api/webhooks/instagram/media/" + file, ENV.WEBHOOK_BASE_URL);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Instagram media delivery requires HTTPS");
  const expires = String(Math.floor(now / 1000) + TTL_SECONDS);
  url.search = new URLSearchParams({ expires, sig: signature(file, expires) }).toString();
  return url.toString();
}

export function verifyInstagramMediaDelivery(file: unknown, expires: unknown, sig: unknown, now = Date.now()): boolean {
  if (typeof file !== "string" || !filePattern.test(file) || typeof expires !== "string" ||
      !/^\d{10}$/.test(expires) || typeof sig !== "string" || !/^[a-f0-9]{64}$/.test(sig)) return false;
  const seconds = Math.floor(now / 1000);
  const exp = Number(expires);
  return exp > seconds && exp <= seconds + TTL_SECONDS &&
    crypto.timingSafeEqual(Buffer.from(signature(file, expires), "hex"), Buffer.from(sig, "hex"));
}

// Preflight the exact public HTTPS route with no login/cookies or redirects.
// Do this before the recipient Send API call and before taking its DB locks.
// Validate actual bytes, not just a 200 (e.g. a proxy challenge can return HTML).
export async function prepareInstagramMediaDelivery(storageKey: string, bytes: Buffer): Promise<string> {
  let url: string;
  try { url = instagramMediaDeliveryUrl(storageKey); }
  catch { throw new InstagramMediaPreparationError("configuration"); }
  const file = storageKey.slice("hypnate-private-chat/".length);
  const expiresAt = Number(new URL(url).searchParams.get("expires")) * 1000;
  rememberWarm(file, bytes, expiresAt);
  try {
    const response = await axios.get<ArrayBuffer>(url, {
      timeout: 12000, maxRedirects: 0, responseType: "arraybuffer",
      maxContentLength: MAX_CHAT_ATTACHMENT_BYTES,
      headers: { Accept: mime(file), "Cache-Control": "no-cache", "X-Hypnate-Media-Preflight": "1" },
    });
    if (response.status !== 200 || String(response.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== mime(file) ||
        !Buffer.from(response.data).equals(bytes)) {
      throw new InstagramMediaPreparationError("invalid_response", response.status);
    }
    return url;
  } catch (error) {
    forgetWarm(file);
    if (error instanceof InstagramMediaPreparationError) throw error;
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    throw new InstagramMediaPreparationError("unreachable", status);
  }
}

export const deliverInstagramMedia = async (req: Request, res: Response) => {
  const file = req.params.file;
  res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer" });
  if (typeof file !== "string" || !verifyInstagramMediaDelivery(file, req.query.expires, req.query.sig)) return res.sendStatus(404);
  try {
    const bytes = await deliveryBytes(file);
    res.set({ "Content-Type": mime(file), "Content-Disposition": "inline", "Accept-Ranges": "bytes" });
    // Do not pass the capability or the private key to the logger.
    logger.info("Instagram media fetch authorized", { method: req.method, byteSize: bytes.length, mimeType: mime(file),
      source: req.get("x-hypnate-media-preflight") === "1" ? "self_check" : "external" });
    // A single byte range supports video fetches without permitting multipart amplification.
    const range = req.get("range");
    if (range) {
      const match = /^bytes=(\d{0,10})-(\d{0,10})$/.exec(range);
      const invalid = () => res.status(416).set("Content-Range", "bytes */" + bytes.length).end();
      if (!match || (!match[1] && !match[2])) return invalid();
      const start = match[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match[2]));
      const end = match[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
      if (start >= bytes.length || end < start) return invalid();
      const slice = bytes.subarray(start, end + 1);
      res.status(206).set({ "Content-Range": `bytes ${start}-${end}/${bytes.length}`, "Content-Length": String(slice.length) });
      return req.method === "HEAD" ? res.end() : res.end(slice);
    }
    res.set("Content-Length", String(bytes.length));
    return req.method === "HEAD" ? res.end() : res.end(bytes);
  } catch {
    logger.warn("Instagram media fetch storage unavailable");
    return res.sendStatus(503);
  }
};

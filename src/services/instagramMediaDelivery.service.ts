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

type DeliveryOriginSource = "override" | "render" | "webhook";
function instagramMediaOrigin(): { origin: string; source: DeliveryOriginSource } {
  // Render injects its public HTTPS service URL at runtime. Prefer that
  // origin for provider downloads to avoid custom-domain proxy challenges.
  // An explicit override supports other hosts and Render services with the
  // default subdomain disabled. Do not alter webhook/OAuth or other channels.
  const configured = ENV.INSTAGRAM_MEDIA_BASE_URL?.trim();
  const render = process.env.RENDER === "true" ? process.env.RENDER_EXTERNAL_URL?.trim() : undefined;
  const source: DeliveryOriginSource = configured ? "override" : render ? "render" : "webhook";
  const url = new URL(configured || render || ENV.WEBHOOK_BASE_URL);
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      url.search || url.hash || (source !== "webhook" && url.pathname !== "/") ||
      (source === "render" && !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.onrender\.com$/.test(url.hostname))) {
    throw new Error("Instagram media delivery requires a valid HTTPS origin");
  }
  return { origin: url.origin, source };
}

// Put the complete signed capability in the path, ending in a real media
// extension. Provider URL normalization must not drop required query keys.
// The original query-string route remains valid for in-flight old links.
function buildInstagramMediaDelivery(storageKey: string, now = Date.now()) {
  const file = storageKey.slice("hypnate-private-chat/".length);
  if (storageKey !== "hypnate-private-chat/" + file || !filePattern.test(file)) throw new Error("Invalid media key");
  const { origin, source } = instagramMediaOrigin();
  const expires = String(Math.floor(now / 1000) + TTL_SECONDS);
  const url = new URL("/api/webhooks/instagram/media/" + expires + "/" + signature(file, expires) + "/" + file, origin);
  return { url: url.toString(), file, expiresAt: Number(expires) * 1000, source };
}
export function instagramMediaDeliveryUrl(storageKey: string, now = Date.now()): string {
  return buildInstagramMediaDelivery(storageKey, now).url;
}
const mediaTrace = (file: string) => crypto.createHash("sha256").update(file).digest("hex").slice(0, 16);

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
  let delivery: ReturnType<typeof buildInstagramMediaDelivery>;
  try { delivery = buildInstagramMediaDelivery(storageKey); }
  catch { throw new InstagramMediaPreparationError("configuration"); }
  const { url, file, expiresAt, source } = delivery;
  rememberWarm(file, bytes, expiresAt);
  logger.info("Instagram media preflight started", { originSource: source, trace: mediaTrace(file) });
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

let lastRejectedFetchLog = 0;
function logRejectedFetch(file: string, source: string, method: string, isPath: boolean) {
  const now = Date.now();
  if (now - lastRejectedFetchLog < 10000) return;
  lastRejectedFetchLog = now;
  logger.warn("Instagram media capability rejected", { source, method, trace: mediaTrace(file),
    capability: isPath ? "path" : "query" });
}

export const deliverInstagramMedia = async (req: Request, res: Response) => {
  const file = req.params.file;
  res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer" });
  const isPath = req.params.expires !== undefined || req.params.sig !== undefined;
  const expires = isPath ? req.params.expires : req.query.expires;
  const sig = isPath ? req.params.sig : req.query.sig;
  const source = req.get("x-hypnate-media-preflight") === "1" ? "self_check" : "external";
  if (typeof file !== "string" || !verifyInstagramMediaDelivery(file, expires, sig)) {
    // A rate-limited diagnostic distinguishes requests that reached Express
    // but failed signature checks. Never log URL, parameters, IP or key.
    if (typeof file === "string" && filePattern.test(file)) logRejectedFetch(file, source, req.method, isPath);
    return res.sendStatus(404);
  }
  try {
    const bytes = await deliveryBytes(file);
    res.set({ "Content-Type": mime(file), "Content-Disposition": "inline", "Accept-Ranges": "bytes",
      // Helmet is same-origin by default; this narrowly scoped, signed media
      // response is explicitly intended for cross-origin provider retrieval.
      "Cross-Origin-Resource-Policy": "cross-origin" });
    // Do not pass the capability or the private key to the logger.
    logger.info("Instagram media fetch authorized", { method: req.method, byteSize: bytes.length, mimeType: mime(file),
      source, trace: mediaTrace(file), capability: isPath ? "path" : "query" });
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
    logger.warn("Instagram media fetch storage unavailable", { source, trace: mediaTrace(file) });
    return res.sendStatus(503);
  }
};

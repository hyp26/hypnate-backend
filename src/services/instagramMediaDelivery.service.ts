import crypto from "crypto";
import type { Request, Response } from "express";
import { ENV } from "../config/env";
import { readPrivateChatMedia } from "./chatMediaStorage.service";

const TTL_SECONDS = 300;
const filePattern = /^[a-f0-9]{64}\.(jpg|png|mp4)$/;
const mime = (file: string) => file.endsWith(".mp4") ? "video/mp4" : file.endsWith(".png") ? "image/png" : "image/jpeg";
const signature = (file: string, expires: string) => crypto.createHmac("sha256", ENV.ENCRYPTION_KEY)
  .update("hypnate-instagram-media-v1\n" + file + "\n" + expires).digest("hex");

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

export const deliverInstagramMedia = async (req: Request, res: Response) => {
  const file = req.params.file;
  res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer" });
  if (typeof file !== "string" || !verifyInstagramMediaDelivery(file, req.query.expires, req.query.sig)) return res.sendStatus(404);
  try {
    const bytes = await readPrivateChatMedia("hypnate-private-chat/" + file);
    res.set({ "Content-Type": mime(file), "Accept-Ranges": "bytes" });
    // A single byte range supports video fetches without permitting multipart amplification.
    const range = req.get("range");
    if (range) {
      const match = /^bytes=(\d{0,10})-(\d{0,10})$/.exec(range);
      const invalid = () => res.status(416).set("Content-Range", "bytes */" + bytes.length).end();
      if (!match || (!match[1] && !match[2])) return invalid();
      const start = match[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match[2]));
      const end = match[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
      if (start >= bytes.length || end < start) return invalid();
      res.status(206).set("Content-Range", `bytes ${start}-${end}/${bytes.length}`);
      return res.send(bytes.subarray(start, end + 1));
    }
    return res.send(bytes);
  } catch { return res.sendStatus(503); }
};

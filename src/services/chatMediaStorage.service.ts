import axios from "axios";
import { v2 as cloudinary } from "cloudinary";
import { ENV } from "../config/env";
import { MAX_CHAT_ATTACHMENT_BYTES } from "./chatAttachmentReference.service";

// Separate from public product-upload helpers. Never expose the signed
// delivery URL to the browser; the conversation endpoint proxies the bytes.
cloudinary.config({
  cloud_name: ENV.CLOUDINARY_CLOUD_NAME,
  api_key: ENV.CLOUDINARY_API_KEY,
  api_secret: ENV.CLOUDINARY_API_SECRET,
  secure: true,
});

const validKey = (key: string) => /^hypnate-private-chat\/[a-f0-9]{64}\.[a-z0-9]{1,8}$/.test(key);
export const storePrivateChatMedia = (key: string, bytes: Buffer): Promise<void> => {
  if (!validKey(key) || !bytes.length || bytes.length > MAX_CHAT_ATTACHMENT_BYTES) {
    return Promise.reject(new Error("Invalid chat attachment"));
  }
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({
      public_id: key,
      resource_type: "raw",
      type: "authenticated",
      overwrite: false,
      timeout: 15000,
    }, (err, result) => {
      // SDK errors can contain sensitive details. Never propagate them.
      if (err || !result || result.public_id !== key ||
          result.resource_type !== "raw" || result.type !== "authenticated") {
        reject(new Error("Private attachment storage failed"));
        return;
      }
      resolve();
    });
    stream.once("error", () => reject(new Error("Private attachment storage failed")));
    stream.end(bytes);
  });
};

export async function readPrivateChatMedia(key: string): Promise<Buffer> {
  if (!validKey(key)) throw new Error("Invalid private attachment key");
  try {
    const url = cloudinary.url(key, {
      resource_type: "raw", type: "authenticated", sign_url: true, secure: true,
    });
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com" ||
        parsed.username || parsed.password || parsed.port) throw new Error("Invalid storage endpoint");
    const response = await axios.get<ArrayBuffer>(url, {
      responseType: "arraybuffer", maxRedirects: 0, timeout: 15000,
      maxContentLength: MAX_CHAT_ATTACHMENT_BYTES,
    });
    const bytes = Buffer.from(response.data);
    if (!bytes.length || bytes.length > MAX_CHAT_ATTACHMENT_BYTES) throw new Error("Invalid private attachment size");
    return bytes;
  } catch {
    throw new Error("Private attachment read failed");
  }
}

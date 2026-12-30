import axios from "axios";
import { v2 as cloudinary } from "cloudinary";
import { ENV } from "../config/env";
import { MAX_CHAT_ATTACHMENT_BYTES } from "./chatAttachmentReference.service";
import { validPrivateMediaKey as validKey, readR2PrivateMedia, writeR2PrivateMedia, isMissingR2Object } from "./r2MediaStorage.service";

// Separate from public product-upload helpers. Never expose the signed
// delivery URL to the browser; the conversation endpoint proxies the bytes.
cloudinary.config({
  cloud_name: ENV.CLOUDINARY_CLOUD_NAME,
  api_key: ENV.CLOUDINARY_API_KEY,
  api_secret: ENV.CLOUDINARY_API_SECRET,
  secure: true,
});

const storeCloudinaryPrivateMedia = (key: string, bytes: Buffer): Promise<void> => {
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

export async function readCloudinaryPrivateMedia(key: string): Promise<Buffer> {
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

export async function storePrivateChatMedia(key: string, bytes: Buffer): Promise<void> {
  if (!validKey(key) || !bytes.length || bytes.length > MAX_CHAT_ATTACHMENT_BYTES)
    throw new Error("Invalid chat attachment");
  if (ENV.MEDIA_STORAGE_MODE === "cloudinary") return storeCloudinaryPrivateMedia(key, bytes);
  try {
    await writeR2PrivateMedia(key, bytes);
    // Preserve compatibility with the already deployed rollback image while
    // evaluating R2. A job is not READY until both providers have the bytes.
    if (ENV.MEDIA_STORAGE_MODE === "r2-mirror") {
      await storeCloudinaryPrivateMedia(key, bytes);
    }
  } catch {
    throw new Error("Private attachment storage failed");
  }
}

export async function readPrivateChatMedia(key: string): Promise<Buffer> {
  if (!validKey(key)) throw new Error("Invalid private attachment key");
  if (ENV.MEDIA_STORAGE_MODE !== "cloudinary") {
    try {
      return await readR2PrivateMedia(key);
    } catch (error) {
      if (ENV.MEDIA_STORAGE_MODE !== "r2-mirror" || !isMissingR2Object(error))
        throw new Error("Private attachment read failed");
    }
  }
  return readCloudinaryPrivateMedia(key);
}

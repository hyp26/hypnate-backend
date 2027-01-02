import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { ENV } from "../config/env";
import { hasValidImageSignature, SupportedImageType } from "../utils/file-signature";
import { MAX_CHAT_ATTACHMENT_BYTES } from "./chatAttachmentReference.service";

export const validPrivateMediaKey = (key: string) =>
  /^hypnate-private-chat\/[a-f0-9]{64}\.[a-z0-9]{1,8}$/.test(key);

let client: S3Client | undefined;
function r2(): S3Client {
  if (ENV.MEDIA_STORAGE_MODE === "cloudinary") throw new Error("R2 disabled");
  if (!client) client = new S3Client({
    region: "auto",
    endpoint: `https://${ENV.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: ENV.R2_ACCESS_KEY_ID!,
      secretAccessKey: ENV.R2_SECRET_ACCESS_KEY!,
    },
    forcePathStyle: true,
    maxAttempts: 2,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return client;
}

function statusOf(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata?.httpStatusCode;
}

export function isMissingR2Object(error: unknown): boolean {
  // Never fall back on permissions, network, or integrity failures.
  const name = (error as { name?: string } | undefined)?.name;
  return statusOf(error) === 404 && (name === "NoSuchKey" || name === "NotFound");
}

async function readBounded(bucket: string, key: string, limit: number): Promise<Buffer> {
  const signal = AbortSignal.timeout(15_000);
  const response = await r2().send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
  const body = response.Body;
  if (!(body instanceof Readable)) throw new Error("Invalid object response");
  const declared = response.ContentLength;
  if (declared === undefined || !Number.isSafeInteger(declared) || declared < 1 || declared > limit) {
    body.destroy();
    throw new Error("Invalid object size");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  // Ensure the timeout covers transport of the response body as well.
  const abort = () => body.destroy(new Error("Object read timed out"));
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    for await (const chunk of body) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > limit || length > declared) throw new Error("Object exceeds limit");
      chunks.push(bytes);
    }
    if (length !== declared) throw new Error("Incomplete object");
    return Buffer.concat(chunks, length);
  } finally {
    signal.removeEventListener("abort", abort);
    body.destroy();
  }
}

export async function readR2PrivateMedia(key: string): Promise<Buffer> {
  if (!validPrivateMediaKey(key)) throw new Error("Invalid private attachment key");
  return readBounded(ENV.R2_PRIVATE_BUCKET!, key, MAX_CHAT_ATTACHMENT_BYTES);
}

export async function writeR2PrivateMedia(key: string, bytes: Buffer): Promise<void> {
  if (!validPrivateMediaKey(key) || !bytes.length || bytes.length > MAX_CHAT_ATTACHMENT_BYTES)
    throw new Error("Invalid private attachment");
  try {
    await r2().send(new PutObjectCommand({
      Bucket: ENV.R2_PRIVATE_BUCKET!, Key: key, Body: bytes,
      ContentLength: bytes.length,
      ContentType: "application/octet-stream",
      CacheControl: "private, no-store",
      IfNoneMatch: "*",
    }), { abortSignal: AbortSignal.timeout(15_000) });
  } catch (error) {
    if (statusOf(error) !== 412) throw error;
    // Repeated attachment jobs may use the same immutable key. Never overwrite.
    const previous = await readR2PrivateMedia(key);
    if (!previous.equals(bytes)) throw new Error("Object content conflict");
  }
}

const extensions: Record<SupportedImageType, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
};
export function makePublicImageKey(bytes: Buffer, mime: string, folder: string): string {
  if (!/^[a-z0-9-]{1,64}$/.test(folder) ||
      !Object.prototype.hasOwnProperty.call(extensions, mime) ||
      !hasValidImageSignature(bytes, mime) || bytes.length > ENV.MAX_FILE_SIZE)
    throw new Error("Invalid public image");
  return `${folder}/${randomUUID()}-${createHash("sha256").update(bytes).digest("hex").slice(0,16)}.${extensions[mime as SupportedImageType]}`;
}

export async function uploadR2PublicImage(bytes: Buffer, mime: string, folder: string) {
  const key = makePublicImageKey(bytes, mime, folder);
  try {
    await r2().send(new PutObjectCommand({
      Bucket: ENV.R2_PUBLIC_BUCKET!, Key: key, Body: bytes, ContentLength: bytes.length,
      ContentType: mime, CacheControl: "public, max-age=31536000, immutable", IfNoneMatch: "*",
    }), { abortSignal: AbortSignal.timeout(15_000) });
  } catch {
    throw new Error("Public image storage failed");
  }
  return { secure_url: new URL(key, ENV.R2_PUBLIC_BASE_URL!).href, public_id: key };
}

/** Only an immutable catalogue image from our configured public R2 bucket. Never fetch seller-supplied arbitrary URLs. */
export async function readR2CataloguePhoto(key: string) {
  if (!/^[a-z0-9-]{1,64}\/[a-f0-9-]{36}-[a-f0-9]{16}\.(jpg|png)$/.test(key)) throw new Error("Invalid catalogue photo key");
  const bytes = await readBounded(ENV.R2_PUBLIC_BUCKET!, key, 5 * 1024 * 1024);
  const mimeType = key.endsWith(".jpg") ? "image/jpeg" : "image/png";
  if (!hasValidImageSignature(bytes,mimeType) || !key.includes("-"+createHash("sha256").update(bytes).digest("hex").slice(0,16)+".")) throw new Error("Invalid catalogue photo");
  return { bytes, mimeType };
}

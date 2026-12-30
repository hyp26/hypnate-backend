import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import axios from "axios";
import { ENV } from "../config/env";
import { makePublicImageKey, validPrivateMediaKey, isMissingR2Object, readR2PrivateMedia, writeR2PrivateMedia, uploadR2PublicImage } from "./r2MediaStorage.service";
import { readPrivateChatMedia, storePrivateChatMedia } from "./chatMediaStorage.service";
import { getLegacyCloudinary } from "../utils/cloudinary";
import { MAX_CHAT_ATTACHMENT_BYTES } from "./chatAttachmentReference.service";

const key = "hypnate-private-chat/" + "a".repeat(64) + ".jpg";
const jpeg = Buffer.from([255, 216, 255, 1]);
const mockError = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

function configure() {
  const previous = { ...ENV };
  Object.assign(ENV, {
    MEDIA_STORAGE_MODE: "r2-mirror",
    R2_ACCOUNT_ID: "a".repeat(32),
    R2_ACCESS_KEY_ID: "fake-access",
    R2_SECRET_ACCESS_KEY: "fake-secret",
    R2_PRIVATE_BUCKET: "test-private",
    R2_PUBLIC_BUCKET: "test-public",
    R2_PUBLIC_BASE_URL: "https://media.example.test",
  });
  return () => Object.assign(ENV, previous);
}

test("only safe immutable keys and raster public images are accepted", () => {
  assert.ok(validPrivateMediaKey(key));
  for (const value of ["../x", "products/file.jpg", key + "/x", "https://example.test/x"]) {
    assert.equal(validPrivateMediaKey(value), false);
  }
  const first = makePublicImageKey(jpeg, "image/jpeg", "products");
  assert.match(first, /^products\/[a-f0-9-]+-[a-f0-9]{16}\.jpg$/);
  assert.notEqual(first, makePublicImageKey(jpeg, "image/jpeg", "products"));
  assert.throws(() => makePublicImageKey(jpeg, "image/svg+xml", "products"));
  assert.throws(() => makePublicImageKey(Buffer.from("not an image"), "image/jpeg", "products"));
  assert.throws(() => makePublicImageKey(jpeg, "image/jpeg", "../private"));
});

test("only explicit object absence qualifies for fallback", () => {
  assert.ok(isMissingR2Object(mockError("NoSuchKey", 404)));
  assert.ok(isMissingR2Object(mockError("NotFound", 404)));
  assert.equal(isMissingR2Object(mockError("NoSuchBucket", 404)), false);
  assert.equal(isMissingR2Object(mockError("AccessDenied", 403)), false);
  assert.equal(isMissingR2Object(new Error("network")), false);
});

test("R2 stores private content separately and public images with their verified MIME", async () => {
  const restore = configure(), original = S3Client.prototype.send;
  const calls: unknown[] = [];
  try {
    S3Client.prototype.send = (async (command: PutObjectCommand) => {
      assert.ok(command instanceof PutObjectCommand);
      calls.push(command.input);
      return {};
    }) as unknown as typeof original;
    await writeR2PrivateMedia(key, jpeg);
    const result = await uploadR2PublicImage(jpeg, "image/jpeg", "products");
    assert.ok(result.secure_url.startsWith("https://media.example.test/products/"));
    const [priv, pub] = calls as PutObjectCommand["input"][];
    assert.equal(priv.Bucket, "test-private");
    assert.equal(priv.Key, key);
    assert.equal(priv.ContentType, "application/octet-stream");
    assert.equal(priv.CacheControl, "private, no-store");
    assert.equal(priv.IfNoneMatch, "*");
    assert.equal(pub.Bucket, "test-public");
    assert.equal(pub.ContentType, "image/jpeg");
    assert.equal(pub.Key, result.public_id);
    await assert.rejects(writeR2PrivateMedia("products/x.jpg", jpeg));
    assert.equal(calls.length, 2);
  } finally { S3Client.prototype.send = original; restore(); }
});

test("private reads validate byte length and reject malformed or oversized data", async () => {
  const restore = configure(), original = S3Client.prototype.send;
  try {
    S3Client.prototype.send = (async (command: GetObjectCommand) => {
      assert.ok(command instanceof GetObjectCommand);
      assert.equal(command.input.Bucket, "test-private");
      return { Body: Readable.from([jpeg]), ContentLength: jpeg.length };
    }) as unknown as typeof original;
    assert.deepEqual(await readR2PrivateMedia(key), jpeg);
    S3Client.prototype.send = (async () => ({ Body: Readable.from([jpeg]), ContentLength: 1 })) as unknown as typeof original;
    await assert.rejects(readR2PrivateMedia(key));
    S3Client.prototype.send = (async () => ({ Body: Readable.from([jpeg]), ContentLength: MAX_CHAT_ATTACHMENT_BYTES + 1 })) as unknown as typeof original;
    await assert.rejects(readR2PrivateMedia(key));
  } finally { S3Client.prototype.send = original; restore(); }
});

test("conditional private writes are idempotent only for identical bytes", async () => {
  const restore = configure(), original = S3Client.prototype.send;
  try {
    S3Client.prototype.send = (async (command: PutObjectCommand | GetObjectCommand) => {
      if (command instanceof PutObjectCommand) throw mockError("PreconditionFailed", 412);
      return { Body: Readable.from([jpeg]), ContentLength: jpeg.length };
    }) as unknown as typeof original;
    await writeR2PrivateMedia(key, jpeg);
    await assert.rejects(writeR2PrivateMedia(key, Buffer.from("different")), /conflict/);
  } finally { S3Client.prototype.send = original; restore(); }
});

test("legacy fallback happens only for missing objects; default mode uses legacy read", async () => {
  const restore = configure(), original = S3Client.prototype.send, originalGet = axios.get;
  let reads = 0;
  try {
    axios.get = (async () => { reads++; return { data: jpeg }; }) as typeof originalGet;
    S3Client.prototype.send = (async () => { throw mockError("NoSuchKey", 404); }) as unknown as typeof original;
    assert.deepEqual(await readPrivateChatMedia(key), jpeg);
    assert.equal(reads, 1);
    S3Client.prototype.send = (async () => { throw mockError("AccessDenied", 403); }) as unknown as typeof original;
    await assert.rejects(readPrivateChatMedia(key));
    assert.equal(reads, 1);
    ENV.MEDIA_STORAGE_MODE = "r2";
    S3Client.prototype.send = (async () => { throw mockError("NoSuchKey", 404); }) as unknown as typeof original;
    await assert.rejects(readPrivateChatMedia(key));
    assert.equal(reads, 1);
    ENV.MEDIA_STORAGE_MODE = "cloudinary";
    assert.deepEqual(await readPrivateChatMedia(key), jpeg);
    assert.equal(reads, 2);
  } finally { S3Client.prototype.send = original; axios.get = originalGet; restore(); }
});

test("R2-only imports and writes without any Cloudinary credentials", async () => {
  const env: NodeJS.ProcessEnv = {
    ...process.env, MEDIA_STORAGE_MODE: "r2", R2_ACCOUNT_ID: "a".repeat(32),
    R2_ACCESS_KEY_ID: "fake-access", R2_SECRET_ACCESS_KEY: "fake-secret",
    R2_PUBLIC_BUCKET: "test-public", R2_PRIVATE_BUCKET: "test-private",
    R2_PUBLIC_BASE_URL: "https://media.example.test",
    CLOUDINARY_CLOUD_NAME: "", CLOUDINARY_API_KEY: "", CLOUDINARY_API_SECRET: "",
  };
  const startup = spawnSync(process.execPath, ["-e",
    "require('./dist/services/chatMediaStorage.service'); require('./dist/services/publicMediaStorage.service');"
  ], { env, encoding: "utf8" });
  assert.equal(startup.status, 0, startup.stderr);
  const mirror = spawnSync(process.execPath, ["-e", "require('./dist/config/env')"], {
    env: { ...env, MEDIA_STORAGE_MODE: "r2-mirror" }, encoding: "utf8",
  });
  assert.notEqual(mirror.status, 0);

  const restore = configure(), original = S3Client.prototype.send;
  try {
    Object.assign(ENV, { MEDIA_STORAGE_MODE: "r2", CLOUDINARY_CLOUD_NAME: undefined,
      CLOUDINARY_API_KEY: undefined, CLOUDINARY_API_SECRET: undefined });
    assert.throws(getLegacyCloudinary, /disabled/);
    let writes = 0;
    S3Client.prototype.send = (async (command: PutObjectCommand) => {
      assert.ok(command instanceof PutObjectCommand);
      assert.equal(command.input.Bucket, "test-private");
      writes++;
      return {};
    }) as unknown as typeof original;
    await storePrivateChatMedia(key, jpeg);
    assert.equal(writes, 1);
  } finally { S3Client.prototype.send = original; restore(); }
});

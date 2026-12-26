import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { telegramAttachment, whatsappAttachment, safeAttachmentFilename, instagramAttachment, isInstagramMediaUrl } from "./chatAttachmentReference.service";
import { classifyAttachmentBytes, isTelegramFilePath, isWhatsAppMediaUrl } from "./chatAttachment.service";

test("only supported provider references are accepted", () => {
  assert.equal(telegramAttachment({ photo: [{ file_id: "small", width: 10, height: 10 }, { file_id: "large", width: 20, height: 20 }] })?.providerFileId, "large");
  assert.equal(telegramAttachment({ photo: [{ file_id: "bad/path" }] }), undefined);
  assert.equal(whatsappAttachment({ type: "image", image: { id: "123456" } })?.kind, "image");
  assert.equal(whatsappAttachment({ type: "document", document: { id: "https://example.com" } }), undefined);
  assert.equal(whatsappAttachment({ type: "video", video: { id: "123" } })?.kind, "video");
  assert.equal(telegramAttachment({ video: { file_id: "valid_video", file_size: 100 } })?.kind, "video");
  assert.equal(telegramAttachment({ video: { file_id: "bad/path" } }), undefined);
  assert.equal(whatsappAttachment({ type: "audio", audio: { id: "123" } }), undefined);
  assert.ok(!safeAttachmentFilename("../test\r\n.pdf", "file").includes("\n"));
});
test("provider paths and hosts fail closed", () => {
  assert.equal(isTelegramFilePath("photos/file_1.jpg"), true);
  for (const path of ["../x", "photos/../x", "//evil.com/file", "photos/%2e%2e/file", "https://example.com"]) assert.equal(isTelegramFilePath(path), false);
  assert.equal(isWhatsAppMediaUrl("https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=123"), true);
  for (const url of ["http://lookaside.fbsbx.com/whatsapp_business/attachments/", "https://lookaside.fbsbx.com.evil.test/whatsapp_business/attachments/", "https://evil.test", "https://lookaside.fbsbx.com/private/"]) assert.equal(isWhatsAppMediaUrl(url), false);
});
test("unsafe inline media is rejected and documents are download-only", () => {
  assert.deepEqual(classifyAttachmentBytes("image", "a.jpg", Buffer.from([255,216,255,1])), { mimeType: "image/jpeg", extension: "jpg" });
  assert.throws(() => classifyAttachmentBytes("image", "x.svg", Buffer.from("<svg></svg>")));
  assert.throws(() => classifyAttachmentBytes("document", "x.html", Buffer.from("<html/>")));
  assert.deepEqual(classifyAttachmentBytes("document", "invoice.pdf", Buffer.from("%PDF-1.4")), { mimeType: "application/octet-stream", extension: "pdf" });
});

test("MP4 attachment classification verifies the container header and refuses arbitrary video bytes", () => {
  const mp4 = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex");
  assert.deepEqual(classifyAttachmentBytes("video", "clip.mp4", mp4), { mimeType: "video/mp4", extension: "mp4" });
  assert.throws(() => classifyAttachmentBytes("video", "clip.mp4", Buffer.from("<html>fake</html>")));
  assert.throws(() => classifyAttachmentBytes("video", "clip.mp4", Buffer.from("000000ff6674797069736f6d0000000069736f6d6d703432", "hex")));
});

test("Instagram attachments accept only single image/video from provider HTTPS CDN hosts", () => {
  const url = "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123";
  assert.equal(instagramAttachment({ attachments: [{ type: "image", payload: { url } }] })?.kind, "image");
  assert.equal(instagramAttachment({ attachments: [{ type: "video", payload: { url } }] })?.kind, "video");
  for (const bad of ["http://lookaside.fbsbx.com/x", "https://lookaside.fbsbx.com.evil.test/x", "https://user:secret@lookaside.fbsbx.com/x", "https://127.0.0.1/x", "https://scontent.cdninstagram.com:444/x"]) {
    assert.equal(isInstagramMediaUrl(bad), false);
  }
  assert.equal(instagramAttachment({ attachments: [{ type: "audio", payload: { url } }] }), undefined);
  assert.equal(instagramAttachment({ attachments: [{ type: "image", payload: { url } }, { type: "image", payload: { url } }] }), undefined);
});

test("Instagram media capabilities expire and reject tampering", () => {
  const config = require("../config/env").ENV;
  const { instagramMediaDeliveryUrl, verifyInstagramMediaDelivery } = require("./instagramMediaDelivery.service");
  const old = config.WEBHOOK_BASE_URL;
  config.WEBHOOK_BASE_URL = "https://api.example.test";
  try {
    const file = "a".repeat(64) + ".mp4";
    const now = Date.now();
    const link = new URL(instagramMediaDeliveryUrl("hypnate-private-chat/" + file, now));
    const [exp, sig, filename] = link.pathname.split("/").slice(-3);
    assert.equal(filename, file);
    assert.equal(link.search, "");
    assert.equal(verifyInstagramMediaDelivery(file, exp, sig, now), true);
    assert.equal(verifyInstagramMediaDelivery(file, exp, sig, now + 300000), false);
    assert.equal(verifyInstagramMediaDelivery("b".repeat(64) + ".mp4", exp, sig, now), false);
    assert.equal(verifyInstagramMediaDelivery(file, exp, "0".repeat(64), now), false);
    assert.equal(verifyInstagramMediaDelivery(file, String(Number(exp) + 1), sig, now), false);
  } finally { config.WEBHOOK_BASE_URL = old; }
});

test("Instagram media origin uses Render service only for media, with explicit override and portable fallback", () => {
  const config = require("../config/env").ENV;
  const { instagramMediaDeliveryUrl } = require("./instagramMediaDelivery.service");
  const before = { base: config.WEBHOOK_BASE_URL, override: config.INSTAGRAM_MEDIA_BASE_URL,
    render: process.env.RENDER, external: process.env.RENDER_EXTERNAL_URL };
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  };
  const key = "hypnate-private-chat/" + "d".repeat(64) + ".png";
  try {
    config.WEBHOOK_BASE_URL = "https://api.example.test";
    config.INSTAGRAM_MEDIA_BASE_URL = undefined;
    delete process.env.RENDER;
    process.env.RENDER_EXTERNAL_URL = "https://backend-test.onrender.com";
    assert.equal(new URL(instagramMediaDeliveryUrl(key)).origin, "https://api.example.test");
    process.env.RENDER = "true";
    assert.equal(new URL(instagramMediaDeliveryUrl(key)).origin, "https://backend-test.onrender.com");
    assert.equal(config.WEBHOOK_BASE_URL, "https://api.example.test");
    config.INSTAGRAM_MEDIA_BASE_URL = "https://media.example.test";
    assert.equal(new URL(instagramMediaDeliveryUrl(key)).origin, "https://media.example.test");
    for (const invalid of ["http://media.example.test", "https://user:pass@media.example.test",
      "https://media.example.test/path", "https://media.example.test/?x=y", "https://media.example.test:444"]) {
      config.INSTAGRAM_MEDIA_BASE_URL = invalid;
      assert.throws(() => instagramMediaDeliveryUrl(key));
    }
    config.INSTAGRAM_MEDIA_BASE_URL = undefined;
    process.env.RENDER_EXTERNAL_URL = "https://backend.onrender.com.evil.test";
    assert.throws(() => instagramMediaDeliveryUrl(key));
    delete process.env.RENDER_EXTERNAL_URL;
    assert.equal(new URL(instagramMediaDeliveryUrl(key)).origin, "https://api.example.test");
  } finally {
    config.WEBHOOK_BASE_URL = before.base;
    config.INSTAGRAM_MEDIA_BASE_URL = before.override;
    restore("RENDER", before.render);
    restore("RENDER_EXTERNAL_URL", before.external);
  }
});

test("Instagram preflight and signed media route return original bytes with correct GET/HEAD/Range semantics", async t => {
  const config = require("../config/env").ENV;
  const delivery = require("./instagramMediaDelivery.service");
  const storage = require("./chatMediaStorage.service");
  const old = config.WEBHOOK_BASE_URL;
  const bytes = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex");
  const key = "hypnate-private-chat/" + "c".repeat(64) + ".mp4";
  config.WEBHOOK_BASE_URL = "https://api.example.test";
  const read = t.mock.method(storage, "readPrivateChatMedia", async () => { throw new Error("warm path should not read Cloudinary"); });
  t.mock.method(axios as any, "get", async (url: string, options: any) => {
    assert.equal(new URL(url).origin, "https://api.example.test");
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.headers.Authorization, undefined);
    return { status: 200, headers: { "content-type": "video/mp4" }, data: bytes };
  });
  try {
    const url = new URL(await delivery.prepareInstagramMediaDelivery(key, bytes));
    // Exercise the mounted Express route over actual HTTP, not just the handler.
    const express = require("express");
    const router = require("../routes/webhook/instagram").default;
    const app = express();
    // Real production middleware order: provider reads must not need a
    // flag database query while a Send API transaction is open.
    const { createMaintenanceMiddleware } = require("../middleware/featureFlag.middleware");
    let flagReads = 0;
    app.use(createMaintenanceMiddleware(async () => {
      flagReads++;
      return { maintenanceMode: true };
    }));
    app.use("/api/webhooks/instagram", router);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    try {
      const local = new URL(url.pathname + url.search, "http://127.0.0.1:" + server.address().port);
      for (const method of ["GET", "HEAD"]) {
        const response = await fetch(local, { method });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "video/mp4");
        assert.equal(response.headers.get("content-length"), String(bytes.length));
        assert.equal(response.headers.get("cross-origin-resource-policy"), "cross-origin");
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), method === "HEAD" ? Buffer.alloc(0) : bytes);
      }
      const partial = await fetch(local, { headers: { Range: "bytes=0-3" } });
      assert.equal(partial.status, 206);
      assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(0, 4));
      assert.equal(partial.headers.get("content-range"), "bytes 0-3/" + bytes.length);
      assert.equal(flagReads, 0);
      const [exp, sig, file] = local.pathname.split("/").slice(-3);
      assert.equal(local.search, "");
      // Legacy in-flight URLs remain valid, but query data cannot override
      // the path signature. Tampered paths and expired links fail closed.
      const legacy = new URL("/api/webhooks/instagram/media/" + file, local.origin);
      legacy.search = new URLSearchParams({ expires: exp, sig }).toString();
      const legacyResponse = await fetch(legacy);
      assert.equal(legacyResponse.status, 200);
      assert.deepEqual(Buffer.from(await legacyResponse.arrayBuffer()), bytes);
      const tampered = new URL(local);
      tampered.pathname = tampered.pathname.replace("/" + sig + "/", "/" + "0".repeat(64) + "/");
      tampered.search = legacy.search;
      for (const bad of [tampered, new URL(local.pathname.replace("/" + exp + "/", "/1000000000/"), local.origin),
        new URL("/api/webhooks/instagram/media/" + file, local.origin)]) {
        const rejected = await fetch(bad);
        assert.equal(rejected.status, 404);
        await rejected.text();
      }
      assert.equal(flagReads, 0);
      const postBlocked = await fetch(local, { method: "POST" });
      assert.equal(postBlocked.status, 503);
      await postBlocked.text();
      const nearMiss = await fetch(new URL("/api/webhooks/instagram/media/admin", local.origin));
      assert.equal(nearMiss.status, 503);
      await nearMiss.text();
      assert.equal(flagReads, 2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error: Error | undefined) => error ? reject(error) : resolve()));
    }
    assert.equal(read.mock.callCount(), 0);
  } finally { config.WEBHOOK_BASE_URL = old; }
});

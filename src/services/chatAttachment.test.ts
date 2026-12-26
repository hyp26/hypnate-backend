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
    const exp = link.searchParams.get("expires"), sig = link.searchParams.get("sig");
    assert.equal(verifyInstagramMediaDelivery(file, exp, sig, now), true);
    assert.equal(verifyInstagramMediaDelivery(file, exp, sig, now + 300000), false);
    assert.equal(verifyInstagramMediaDelivery("b".repeat(64) + ".mp4", exp, sig, now), false);
    assert.equal(verifyInstagramMediaDelivery(file, exp, "0".repeat(64), now), false);
    assert.equal(verifyInstagramMediaDelivery(file, String(Number(exp) + 1), sig, now), false);
  } finally { config.WEBHOOK_BASE_URL = old; }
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
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), method === "HEAD" ? Buffer.alloc(0) : bytes);
      }
      const partial = await fetch(local, { headers: { Range: "bytes=0-3" } });
      assert.equal(partial.status, 206);
      assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(0, 4));
      assert.equal(partial.headers.get("content-range"), "bytes 0-3/" + bytes.length);
      local.searchParams.set("sig", "0".repeat(64));
      const tampered = await fetch(local);
      assert.equal(tampered.status, 404);
      await tampered.text();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error: Error | undefined) => error ? reject(error) : resolve()));
    }
    assert.equal(read.mock.callCount(), 0);
  } finally { config.WEBHOOK_BASE_URL = old; }
});

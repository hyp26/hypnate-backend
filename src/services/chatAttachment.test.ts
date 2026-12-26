import { test } from "node:test";
import assert from "node:assert/strict";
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

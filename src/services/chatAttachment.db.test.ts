import { test } from "node:test";
import assert from "node:assert/strict";

const DB_URL = process.env.TEST_DATABASE_URL;
if (DB_URL) process.env.DATABASE_URL = DB_URL;
const prisma = DB_URL ? require("../prisma/client").default : null;
const telegram = DB_URL ? require("../controllers/webhook/telegram/incoming.controller") : null;
const whatsapp = DB_URL ? require("../controllers/webhook/whatsapp/incoming.controller") : null;
const ownership = DB_URL ? require("./whatsappOwnership.service") : null;
const media = DB_URL ? require("./chatAttachment.service") : null;
const access = DB_URL ? require("../controllers/chatAttachment.controller") : null;
const dbTest = (name: string, fn: () => Promise<void>) => test(name, { skip: DB_URL ? false : "TEST_DATABASE_URL not set — not run" }, fn);
const stamp = String(Date.now());
const response = () => {
  const res: any = { statusCode: 0 };
  res.sendStatus = (code: number) => { res.statusCode = code; return res; };
  return res;
};
const app = { get: () => undefined };

async function clean(sellerId: number) {
  await prisma.telegramWebhookUpdate.deleteMany({ where: { sellerId } });
  await prisma.conversation.deleteMany({ where: { sellerId } });
  await prisma.customer.deleteMany({ where: { sellerId } });
  await prisma.whatsAppPhoneOwnership.deleteMany({ where: { sellerId } });
  await prisma.channelConnection.deleteMany({ where: { sellerId } });
  await prisma.seller.deleteMany({ where: { id: sellerId } });
}

dbTest("Telegram atomically queues an image once, retries archival, and authorizes only its own conversation", async () => {
  const seller = await prisma.seller.create({ data: { businessName: "media-tg-" + stamp } });
  const stranger = await prisma.seller.create({ data: { businessName: "media-stranger-" + stamp } });
  try {
    const conn = await prisma.channelConnection.create({ data: { sellerId: seller.id, platform: "TELEGRAM", isActive: true } });
    const body = { update_id: 1234, message: { message_id: 10, chat: { id: 9876 }, photo: [{ file_id: "valid_photo", width: 300, height: 300 }], caption: "Photo caption" } };
    const req = { params: { sellerId: String(seller.id) }, body, app };
    for (let i = 0; i < 2; i++) {
      const res = response();
      await telegram.processTelegramWebhook(req, res);
      assert.equal(res.statusCode, 200);
    }
    const jobs = await prisma.messageAttachment.findMany({ where: { sourceSellerId: seller.id }, include: { message: true } });
    assert.equal(jobs.length, 1);
    const job = jobs[0];
    assert.equal(job.sourceConnectionId, conn.id);
    assert.equal(job.message.text, "Photo caption");
    assert.deepEqual(job.message.metadata.chatAttachment, { kind: "image", fileName: "telegram-photo.jpg" });
    assert.equal(job.status, "PENDING");
    assert.ok(await access.findAuthorizedAttachment(seller.id, job.message.conversationId, job.messageId));
    assert.equal(await access.findAuthorizedAttachment(stranger.id, job.message.conversationId, job.messageId), null);
    assert.equal(await access.findAuthorizedAttachment(seller.id, job.message.conversationId + 999999, job.messageId), null);
    assert.equal(await media.processNextChatAttachment(async () => { throw new Error("simulated temporary failure"); }), true);
    const failed = await prisma.messageAttachment.findUnique({ where: { id: job.id } });
    assert.equal(failed.status, "PENDING");
    assert.equal(failed.attempts, 1);
    await prisma.messageAttachment.update({ where: { id: job.id }, data: { nextAttemptAt: new Date(0) } });
    let uploads = 0;
    const fakeArchive = async () => { uploads++; await new Promise(r => setTimeout(r, 50)); return { storageKey: "hypnate-private-chat/" + "a".repeat(64) + ".jpg", mimeType: "image/jpeg", byteSize: 10 }; };
    await Promise.all([media.processNextChatAttachment(fakeArchive), media.processNextChatAttachment(fakeArchive)]);
    assert.equal(uploads, 1);
    const ready = await prisma.messageAttachment.findUnique({ where: { id: job.id } });
    assert.equal(ready.status, "READY");
    assert.equal(ready.attempts, 2);
    assert.equal(ready.leaseToken, null);
  } finally {
    await clean(seller.id);
    await clean(stranger.id);
  }
});

dbTest("WhatsApp queues a document atomically under the normalized phone owner and preserves its filename", async () => {
  const seller = await prisma.seller.create({ data: { businessName: "media-wa-" + stamp } });
  const other = await prisma.seller.create({ data: { businessName: "media-wa-other-" + stamp } });
  try {
    const phone = stamp + "123";
    const conn = await prisma.channelConnection.create({ data: {
      sellerId: seller.id, platform: "WHATSAPP", isActive: true, accessToken: "test-token", metadata: { phoneNumberIds: [phone] },
    } });
    await prisma.$transaction(async (tx: any) => ownership.syncConnectionOwnership(tx, {
      id: conn.id, sellerId: seller.id, metadata: { phoneNumberIds: [phone] },
    }, "media-waba"));
    const body = { entry: [{ changes: [{ value: {
      metadata: { phone_number_id: phone }, contacts: [{ wa_id: "919999999999", profile: { name: "Test" } }],
      messages: [{ id: "wamid.media." + stamp, from: "919999999999", type: "document",
        document: { id: "123456789", filename: "invoice.pdf", caption: "Invoice attached" } }],
    } }] }] };
    for (let i = 0; i < 2; i++) {
      const res = response();
      await whatsapp.receiveMessage({ body, app }, res);
      assert.equal(res.statusCode, 200);
    }
    const jobs = await prisma.messageAttachment.findMany({ where: { sourceSellerId: seller.id }, include: { message: true } });
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].sourceConnectionId, conn.id);
    assert.equal(jobs[0].sourceThreadId, phone);
    assert.equal(jobs[0].fileName, "invoice.pdf");
    assert.equal(jobs[0].message.text, "Invoice attached");
    assert.equal(await access.findAuthorizedAttachment(other.id, jobs[0].message.conversationId, jobs[0].messageId), null);
  } finally {
    await clean(seller.id);
    await clean(other.id);
  }
});

dbTest("both channel webhooks queue fresh videos and preserve captions", async () => {
  for (const platform of ["TELEGRAM", "WHATSAPP"]) {
    const seller = await prisma.seller.create({ data: { businessName: "video-" + platform + stamp } });
    try {
      const phone = stamp + "567";
      const conn = await prisma.channelConnection.create({ data: {
        sellerId: seller.id, platform, isActive: true, accessToken: "test-token",
        ...(platform === "WHATSAPP" ? { metadata: { phoneNumberIds: [phone] } } : {}),
      } });
      if (platform === "WHATSAPP") await prisma.$transaction(async (tx: any) => ownership.syncConnectionOwnership(tx, {
        id: conn.id, sellerId: seller.id, metadata: { phoneNumberIds: [phone] },
      }, "media-waba"));
      const res = response();
      if (platform === "TELEGRAM") {
        await telegram.processTelegramWebhook({ params: { sellerId: String(seller.id) }, app, body: {
          update_id: 5555, message: { message_id: 77, chat: { id: 9876 }, video: { file_id: "valid_video", file_size: 128 }, caption: "Video caption" },
        } }, res);
      } else {
        await whatsapp.receiveMessage({ app, body: { entry: [{ changes: [{ value: {
          metadata: { phone_number_id: phone }, contacts: [{ wa_id: "919999999999", profile: { name: "Test" } }],
          messages: [{ id: "wamid.video." + stamp, from: "919999999999", type: "video", video: { id: "12345678", caption: "Video caption" } }],
        } }] }] } }, res);
      }
      assert.equal(res.statusCode, 200);
      const job = await prisma.messageAttachment.findFirst({ where: { sourceSellerId: seller.id }, include: { message: true } });
      assert.ok(job);
      assert.equal(job.kind, "video");
      assert.equal(job.message.text, "Video caption");
      assert.equal(job.status, "PENDING");
    } finally { await clean(seller.id); }
  }
});

dbTest("outbound media uses exact owner channel, persists private READY attachment only after confirmed send", async () => {
  const storage = require("./chatMediaStorage.service");
  const provider = require("./messaging/chatMedia.service");
  const cryptoService = require("./crypto.service");
  const controller = require("../controllers/sendChatMedia.controller");
  const originalStore = storage.storePrivateChatMedia;
  const originalSend = provider.sendChatMedia;
  let stores = 0, sends = 0;
  try {
    storage.storePrivateChatMedia = async () => { stores++; };
    for (const platform of ["TELEGRAM", "WHATSAPP"]) {
      const seller = await prisma.seller.create({ data: { businessName: "outbound-" + platform + stamp } });
      const stranger = await prisma.seller.create({ data: { businessName: "stranger-" + platform + stamp } });
      try {
        const phone = stamp + "789";
        const token = platform === "TELEGRAM" ? "1234:valid-token" : "whatsapp-test-token";
        const conn = await prisma.channelConnection.create({ data: {
          sellerId: seller.id, platform, isActive: true, accessToken: cryptoService.encrypt(token),
          ...(platform === "WHATSAPP" ? { metadata: { phoneNumberIds: [phone] } } : {}),
        } });
        if (platform === "WHATSAPP") await prisma.$transaction(async (tx: any) => ownership.syncConnectionOwnership(tx, {
          id: conn.id, sellerId: seller.id, metadata: { phoneNumberIds: [phone] },
        }, "media-waba"));
        const thread = platform === "TELEGRAM" ? String(conn.id) : phone;
        const conversation = await prisma.conversation.create({ data: {
          sellerId: seller.id, platform, externalThreadId: thread, externalUserId: "9876", customerName: "Test",
        } });
        const file = { mimetype: "image/jpeg", originalname: "photo.jpg", buffer: Buffer.from([255,216,255,1]) };
        const request = (requester: number) => ({ user: { sellerId: requester }, params: { id: String(conversation.id) }, file, body: { caption: "Product photo" }, app });
        const makeRes = () => {
          const result: any = { statusCode: 200 };
          result.status = (code: number) => { result.statusCode = code; return result; };
          result.json = (body: any) => { result.body = body; return result; };
          return result;
        };
        const beforeStores = stores;
        const denied = makeRes();
        await controller.sendConversationMedia(request(stranger.id), denied);
        assert.equal(denied.statusCode, 404);
        assert.equal(stores, beforeStores);
        provider.sendChatMedia = async (p: string, t: string, source: string, target: string, media: any) => {
          sends++;
          assert.equal(p, platform); assert.equal(t, token); assert.equal(source, thread); assert.equal(target, "9876");
          assert.equal(media.caption, "Product photo");
          return platform === "TELEGRAM" ? "88" : "wamid.outbound." + stamp;
        };
        const accepted = makeRes();
        await controller.sendConversationMedia(request(seller.id), accepted);
        assert.equal(accepted.statusCode, 200);
        const saved = await prisma.messageAttachment.findFirst({ where: { sourceSellerId: seller.id }, include: { message: true } });
        assert.ok(saved);
        assert.equal(saved.status, "READY"); assert.equal(saved.message.direction, "OUTBOUND");
        assert.equal(saved.message.sender, "SELLER"); assert.equal(saved.sourceConnectionId, conn.id);
        assert.ok(await access.findAuthorizedAttachment(seller.id, conversation.id, saved.messageId));
        assert.equal(await access.findAuthorizedAttachment(stranger.id, conversation.id, saved.messageId), null);
        provider.sendChatMedia = async () => { throw new Error("simulated timeout"); };
        const failed = makeRes();
        await controller.sendConversationMedia(request(seller.id), failed);
        assert.equal(failed.statusCode, 502);
        assert.equal(await prisma.message.count({ where: { conversationId: conversation.id } }), 1);
      } finally { await clean(seller.id); await clean(stranger.id); }
    }
    assert.equal(sends, 2);
  } finally { storage.storePrivateChatMedia = originalStore; provider.sendChatMedia = originalSend; }
});

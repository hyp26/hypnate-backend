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

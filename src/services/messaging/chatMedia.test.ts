import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { sendChatMedia } from "./chatMedia.service";

test("Telegram posts media bytes to sendVideo and requires a confirmed message ID", async () => {
  const original = axios.post;
  try {
    axios.post = (async (url: string, data: FormData) => {
      assert.ok(url.endsWith("/sendVideo"));
      assert.equal(data.get("chat_id"), "9876");
      assert.equal(data.get("caption"), "clip");
      assert.ok(data.get("video") instanceof Blob);
      return { data: { ok: true, result: { message_id: 55 } } };
    }) as typeof axios.post;
    const media = { kind: "video" as const, mimeType: "video/mp4", fileName: "video.mp4", bytes: Buffer.from("sample"), caption: "clip" };
    assert.equal(await sendChatMedia("TELEGRAM", "1234:token", "1", "9876", media), "55");
    axios.post = (async () => ({ data: { ok: true } })) as typeof axios.post;
    await assert.rejects(sendChatMedia("TELEGRAM", "1234:token", "1", "9876", media), /could not be confirmed/);
  } finally { axios.post = original; }
});

test("WhatsApp uploads bytes to the owning phone then sends the returned media ID", async () => {
  const original = axios.post;
  let calls = 0;
  try {
    axios.post = (async (url: string, data: any) => {
      calls++;
      if (calls === 1) {
        assert.ok(url.endsWith("/123456/media"));
        assert.equal(data.get("messaging_product"), "whatsapp");
        assert.equal(data.get("type"), "image/jpeg");
        assert.ok(data.get("file") instanceof Blob);
        return { data: { id: "987654" } };
      }
      assert.ok(url.endsWith("/123456/messages"));
      assert.equal(data.to, "9876");
      assert.deepEqual(data.image, { id: "987654", caption: "photo" });
      return { data: { messages: [{ id: "wamid.test" }] } };
    }) as typeof axios.post;
    assert.equal(await sendChatMedia("WHATSAPP", "fake", "123456", "9876", { kind: "image", mimeType: "image/jpeg", fileName: "photo.jpg", bytes: Buffer.from("sample"), caption: "photo" }), "wamid.test");
    assert.equal(calls, 2);
  } finally { axios.post = original; }
});

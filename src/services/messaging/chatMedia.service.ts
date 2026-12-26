import axios from "axios";
import { ENV } from "../../config/env";

export type OutboundChatMedia = {
  kind: "image" | "video";
  mimeType: string;
  fileName: string;
  bytes: Buffer;
  caption: string;
};

// Callers must hold the conversation's channel ownership lock and pass
// the credential for that exact active connection. No arbitrary URL or
// client-provided recipient is accepted by the controller.
export async function sendChatMedia(
  platform: string,
  token: string,
  thread: string,
  recipient: string,
  media: OutboundChatMedia,
): Promise<string> {
  const config = { timeout: 10000, maxRedirects: 0, maxContentLength: 65536 };
  const file = new Blob([Uint8Array.from(media.bytes)], { type: media.mimeType });
  try {
    if (platform === "TELEGRAM") {
      if (!/^\d+:[A-Za-z0-9_-]+$/.test(token) || !/^-?\d{1,20}$/.test(recipient)) throw new Error();
      const field = media.kind === "image" ? "photo" : "video";
      const form = new FormData();
      form.append("chat_id", recipient);
      form.append(field, file, media.fileName);
      if (media.caption) form.append("caption", media.caption);
      if (field === "video") form.append("supports_streaming", "true");
      const response = await axios.post(
        "https://api.telegram.org/bot" + token + (field === "photo" ? "/sendPhoto" : "/sendVideo"),
        form, config,
      );
      const id = response.data?.result?.message_id;
      if (response.data?.ok !== true || !Number.isSafeInteger(id) || id <= 0) throw new Error();
      return String(id);
    }
    if (platform === "WHATSAPP") {
      if (!/^\d{1,80}$/.test(thread) || !/^\d{1,30}$/.test(recipient) || !/^v\d+\.\d+$/.test(ENV.META_GRAPH_VERSION)) throw new Error();
      const base = "https://graph.facebook.com/" + ENV.META_GRAPH_VERSION + "/" + thread;
      const headers = { Authorization: "Bearer " + token };
      const form = new FormData();
      form.append("messaging_product", "whatsapp");
      form.append("type", media.mimeType);
      form.append("file", file, media.fileName);
      const upload = await axios.post(base + "/media", form, { ...config, headers });
      const id = upload.data?.id;
      if (typeof id !== "string" || !/^\d{1,80}$/.test(id)) throw new Error();
      const send = await axios.post(base + "/messages", {
        messaging_product: "whatsapp", to: recipient, type: media.kind,
        [media.kind]: { id, ...(media.caption ? { caption: media.caption } : {}) },
      }, { ...config, headers });
      const messageId = send.data?.messages?.[0]?.id;
      if (typeof messageId !== "string" || !messageId.trim() || messageId.length > 512) throw new Error();
      return messageId;
    }
    throw new Error();
  } catch {
    // The Axios request can contain credentials, chat IDs and file bytes.
    throw new Error("Media delivery could not be confirmed");
  }
}

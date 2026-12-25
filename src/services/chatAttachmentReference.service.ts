// Only supported, bounded inbound attachments are queued. No provider URL or
// credential is ever accepted from a browser or persisted in the job.
export type IncomingAttachment = {
  kind: "image" | "video" | "document";
  providerFileId: string;
  fileName: string;
  declaredSize: number | null;
};

export const MAX_CHAT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? value as Record<string, unknown> : {};
const size = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2147483647 ? value : null;
export const safeAttachmentFilename = (value: unknown, fallback: string): string => {
  if (typeof value !== "string") return fallback;
  const name = value.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "").trim().slice(0, 120);
  return name || fallback;
};

export function telegramAttachment(message: Record<string, unknown>): IncomingAttachment | undefined {
  const photo = Array.isArray(message.photo) ? message.photo.map(object).filter(x =>
    typeof x.file_id === "string" && /^[A-Za-z0-9_-]{1,512}$/.test(x.file_id)
  ).sort((a, b) => (Number(b.width) || 0) * (Number(b.height) || 0) - (Number(a.width) || 0) * (Number(a.height) || 0))[0] : undefined;
  if (photo) return { kind: "image", providerFileId: String(photo.file_id), fileName: "telegram-photo.jpg", declaredSize: size(photo.file_size) };
  const video = object(message.video);
  if (typeof video.file_id === "string" && /^[A-Za-z0-9_-]{1,512}$/.test(video.file_id)) {
    return { kind: "video", providerFileId: video.file_id, fileName: safeAttachmentFilename(video.file_name, "telegram-video.mp4"), declaredSize: size(video.file_size) };
  }
  const document = object(message.document);
  if (typeof document.file_id === "string" && /^[A-Za-z0-9_-]{1,512}$/.test(document.file_id)) {
    return { kind: "document", providerFileId: document.file_id, fileName: safeAttachmentFilename(document.file_name, "telegram-document"), declaredSize: size(document.file_size) };
  }
  return undefined;
}

export function whatsappAttachment(message: Record<string, unknown>): IncomingAttachment | undefined {
  if (message.type !== "image" && message.type !== "video" && message.type !== "document") return undefined;
  const media = object(message[message.type]);
  if (typeof media.id !== "string" || !/^\d{1,80}$/.test(media.id)) return undefined;
  return { kind: message.type, providerFileId: media.id, fileName: safeAttachmentFilename(media.filename, message.type === "image" ? "whatsapp-image.jpg" : message.type === "video" ? "whatsapp-video.mp4" : "whatsapp-document"), declaredSize: null };
}

export const attachmentDisplay = (reference: IncomingAttachment) => ({ kind: reference.kind, fileName: reference.fileName });

import { ENV } from "../config/env";
import { uploadBufferToCloudinary } from "../utils/cloudinary";
import { uploadR2PublicImage } from "./r2MediaStorage.service";

// Only already validated public catalog images may use this function.
// Never use it for conversation attachments or arbitrary documents.
export function uploadPublicImage(bytes: Buffer, mime: string, folder: string) {
  return ENV.MEDIA_STORAGE_MODE === "cloudinary"
    ? uploadBufferToCloudinary(bytes, folder)
    : uploadR2PublicImage(bytes, mime, folder);
}

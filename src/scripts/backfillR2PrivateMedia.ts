// Run in the R2-capable candidate image with production read-only DB access.
// No DB records or legacy objects are modified. Default: inventory only.
import prisma from "../prisma/client";
import { ENV } from "../config/env";
import { readCloudinaryPrivateMedia } from "../services/chatMediaStorage.service";
import { readR2PrivateMedia, writeR2PrivateMedia, validPrivateMediaKey } from "../services/r2MediaStorage.service";

async function main() {
  const mode = process.argv[2] ?? "inventory";
  if (!["inventory", "copy", "verify"].includes(mode)) throw new Error("Use inventory, copy or verify");
  if (mode !== "inventory" && ENV.MEDIA_STORAGE_MODE !== "r2-mirror") {
    throw new Error("Run migration in r2-mirror mode");
  }
  let cursor = 0, total = 0, verified = 0, failed = 0;
  while (true) {
    const rows = await prisma.messageAttachment.findMany({
      where: { status: "READY", id: { gt: cursor } },
      orderBy: { id: "asc" }, take: 100,
      select: { id: true, storageKey: true, byteSize: true },
    });
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.id;
      total++;
      try {
        if (!row.storageKey || !validPrivateMediaKey(row.storageKey) || !row.byteSize || row.byteSize < 1)
          throw new Error("Invalid legacy metadata");
        if (mode === "inventory") continue;
        const original = await readCloudinaryPrivateMedia(row.storageKey);
        if (original.length !== row.byteSize) throw new Error("Legacy size differs");
        if (mode === "copy") await writeR2PrivateMedia(row.storageKey, original);
        const copy = await readR2PrivateMedia(row.storageKey);
        if (!copy.equals(original)) throw new Error("Bytes differ");
        verified++;
      } catch {
        failed++;
        // Numeric record ID only: no file name, URL, storage key, or credentials.
        console.error("Private attachment failed verification:", row.id);
      }
    }
  }
  console.log(JSON.stringify({ mode, total, verified, failed }));
  if (failed || (mode !== "inventory" && verified !== total)) process.exitCode = 1;
}
main().catch(() => { console.error("Private migration failed"); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());

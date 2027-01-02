// The selected integration regression gate previously ran in
// telegram-integration.yml. Do not point this suite at production data.
const { existsSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const database = process.env.TEST_DATABASE_URL;
function isDisposableTestDatabase(value) {
  try {
    const url = new URL(value);
    return ["postgresql:", "postgres:"].includes(url.protocol) &&
      ["postgres", "localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      url.pathname === "/hypnate_ci" &&
      url.username === "hypnate_ci" &&
      url.port === "5432" &&
      url.search === "?schema=public" &&
      !url.hash;
  } catch {
    return false;
  }
}

if (process.env.NODE_ENV !== "test" ||
    !database ||
    database !== process.env.DATABASE_URL ||
    !isDisposableTestDatabase(database)) {
  console.error("Refusing integration tests: configure the isolated hypnate_ci database with NODE_ENV=test and identical test/runtime URLs.");
  process.exit(1);
}

const files = [
  "dist/services/salesAutomation/policy.test.js",
  "dist/services/facebookIntegration.db.test.js",
  "dist/services/instagramIntegration.db.test.js",
  "dist/services/conversationAccess.service.db.test.js",
  "dist/services/conversationRealtimeOwnership.db.test.js",
  "dist/controllers/conversation.controller.db.test.js",
  "dist/middleware/authMiddleware.test.js",
  "dist/services/chatAttachment.test.js",
  "dist/services/r2MediaStorage.service.test.js",
  "dist/services/catalog/workspaceCatalog.service.test.js",
  "dist/controllers/workspaceCatalog.controller.db.test.js",
  "dist/controllers/product.controller.db.test.js",
  "dist/services/messaging/chatMedia.test.js",
  "dist/services/chatAttachment.db.test.js",
  "dist/controllers/channel.controller.telegram.db.test.js",
  "dist/controllers/webhook/telegram/incoming.controller.test.js",
  "dist/controllers/webhook/telegram/incoming.controller.db.test.js",
  "dist/services/whatsappOwnership.service.test.js",
  "dist/services/whatsappOwnership.db.test.js",
  "dist/controllers/webhook/whatsapp/statusWebhookOwnership.db.test.js"
];
const root = path.resolve(__dirname, "..");
for (const file of files) {
  if (!existsSync(path.join(root, file))) {
    console.error("Missing compiled regression file: " + file + " (run npm run build)");
    process.exit(1);
  }
}

const result = spawnSync(process.execPath,
  ["--test", "--test-concurrency=1", ...files],
  { cwd: root, stdio: "inherit" });
if (result.error) {
  console.error(result.error);
}
process.exit(result.status ?? 1);

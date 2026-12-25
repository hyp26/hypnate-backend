import { Router } from "express";
import { telegramWebhook } from "../../controllers/webhook/telegram/incoming.controller";
import { verifyTelegramWebhookSecret } from "../../middleware/telegram-webhook.middleware";

const router = Router();

router.post(
  // Mounted at /api/webhooks/telegram in index.ts. Keep the old doubled path
  // as a compatibility alias for bots configured before this correction.
  ["/:sellerId", "/telegram/:sellerId"],
  verifyTelegramWebhookSecret,
  telegramWebhook
);

export default router;

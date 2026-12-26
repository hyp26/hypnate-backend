import { Router } from "express";
import {
  connectTelegram,
  getTelegramStatus,
  validateTelegramConnection,
  disconnectTelegram,
  releaseUnusedTelegramReservation,
  connectWhatsApp,
  whatsappCallback,
  getWhatsAppStatus,
  validateWhatsAppConnection,
  disconnectWhatsApp,
} from "../controllers/channel.controller";
import { verifyToken } from "../middleware/authMiddleware";
import { requirePlanFeature } from "../middleware/plan.middleware";


import { startInstagramOAuth, instagramCallback, getInstagramStatus, validateInstagramConnection, disconnectInstagramConnection } from "../controllers/instagram.controller";

import { startFacebookOAuth, facebookCallback, getFacebookStatus, validateFacebookConnection, disconnectFacebookConnection } from "../controllers/facebook.controller";

const router = Router();

router.post("/facebook/connect", verifyToken, requirePlanFeature("facebookMessaging"), startFacebookOAuth);
router.get("/facebook/callback", verifyToken, requirePlanFeature("facebookMessaging"), facebookCallback);
router.get("/facebook/status", verifyToken, requirePlanFeature("commerceWorkspace"), getFacebookStatus);
router.post("/facebook/validate", verifyToken, requirePlanFeature("facebookMessaging"), validateFacebookConnection);
router.post("/facebook/disconnect", verifyToken, disconnectFacebookConnection);

router.post("/instagram/connect", verifyToken, requirePlanFeature("instagramMessaging"), startInstagramOAuth);
router.get("/instagram/callback", verifyToken, requirePlanFeature("instagramMessaging"), instagramCallback);
router.get("/instagram/status", verifyToken, requirePlanFeature("commerceWorkspace"), getInstagramStatus);
router.post("/instagram/validate", verifyToken, requirePlanFeature("instagramMessaging"), validateInstagramConnection);
router.post("/instagram/disconnect", verifyToken, disconnectInstagramConnection);

router.post(
  "/telegram",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  connectTelegram
);

// Telegram connection lifecycle
router.get(
  "/telegram/status",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  getTelegramStatus
);

router.post(
  "/telegram/validate",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  validateTelegramConnection
);

router.post(
  "/telegram/disconnect",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  disconnectTelegram
);

router.post(
  "/telegram/release-unused",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  releaseUnusedTelegramReservation
);

// WhatsApp OAuth
router.get(
  "/whatsapp/connect",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  connectWhatsApp
);

// WhatsApp connection lifecycle
router.get(
  "/whatsapp/status",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  getWhatsAppStatus
);

router.post(
  "/whatsapp/validate",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  validateWhatsAppConnection
);

router.post(
  "/whatsapp/disconnect",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  disconnectWhatsApp
);

// Meta callback
router.get(
  "/whatsapp/callback",
  whatsappCallback
);

export default router;

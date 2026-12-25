import { Router } from "express";
import multer from "multer";
import { sendConversationMedia } from "../controllers/sendChatMedia.controller";
import { MAX_CHAT_ATTACHMENT_BYTES } from "../services/chatAttachmentReference.service";
import { getChatAttachment } from "../controllers/chatAttachment.controller";

import {
  getConversations,
  getConversationById,
  getConversationStats,
  getMessages,
  sendMessage,
  updateConversationStatus,
} from "../controllers/conversation.controller";

import { verifyToken } from "../middleware/authMiddleware";
import { requirePlanFeature } from "../middleware/plan.middleware";
import { assignConversation } from "../controllers/assign.controller";

const router = Router();

router.use(verifyToken, requirePlanFeature("commerceWorkspace"));

// ─────────────────────────────────────────────
// STATS
// Must be before /:id to avoid parameter collision.
// ─────────────────────────────────────────────
router.get(
  "/stats",
  verifyToken,
  getConversationStats
);

// ─────────────────────────────────────────────
// AUTHENTICATED SELLER ROUTES
// ─────────────────────────────────────────────
router.get(
  "/",
  verifyToken,
  requirePlanFeature("commerceWorkspace"),
  getConversations
);

router.get(
  "/:id",
  verifyToken,
  getConversationById
);

router.get(
  "/:id/messages",
  verifyToken,
  getMessages
);

router.get("/:id/messages/:messageId/attachment", verifyToken, getChatAttachment);

const mediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CHAT_ATTACHMENT_BYTES, files: 1, fields: 1, fieldSize: 4096, parts: 3 },
}).single("file");

router.post("/:id/messages/media", (req, res, next) => {
  mediaUpload(req, res, (err: unknown) => {
    if (err) {
      const tooLarge = err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE";
      return res.status(tooLarge ? 413 : 400).json({ message: tooLarge ? "Attachment exceeds 10 MB" : "Invalid media upload" });
    }
    next();
  });
}, sendConversationMedia);

router.post(
  "/:id/messages",
  verifyToken,
  sendMessage
);

router.patch(
  "/:id/status",
  verifyToken,
  updateConversationStatus
);

// ─────────────────────────────────────────────
// ASSIGN CONVERSATION
// Authentication is REQUIRED.
// Controller additionally verifies seller ownership.
// ─────────────────────────────────────────────
router.patch(
  "/:id/assign",
  verifyToken,
  assignConversation
);

export default router;

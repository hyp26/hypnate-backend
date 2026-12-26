import { Router } from "express";
import { verifyInstagramWebhook, receiveInstagramWebhook } from "../../controllers/webhook/instagram/incoming.controller";

import { deliverInstagramMedia } from "../../services/instagramMediaDelivery.service";

const router = Router();
router.get("/media/:expires/:sig/:file", deliverInstagramMedia);
router.get("/media/:file", deliverInstagramMedia);
router.get("/", verifyInstagramWebhook);
router.post("/", receiveInstagramWebhook);
export default router;

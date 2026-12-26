import { Router } from "express";
import { verifyInstagramWebhook, receiveInstagramWebhook } from "../../controllers/webhook/instagram/incoming.controller";

const router = Router();
router.get("/", verifyInstagramWebhook);
router.post("/", receiveInstagramWebhook);
export default router;

import { Router } from "express";
import { verifyFacebookWebhook, receiveFacebookWebhook } from "../../controllers/webhook/facebook/incoming.controller";
const router = Router();
router.get("/", verifyFacebookWebhook);
router.post("/", receiveFacebookWebhook);
export default router;

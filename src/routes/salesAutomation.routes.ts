import { Router } from "express";
import { z } from "zod";
import prisma from "../prisma/client";
import { verifyToken, AuthRequest } from "../middleware/authMiddleware";
import { requirePlanFeature } from "../middleware/plan.middleware";
import { resolveConversationAccess } from "../services/conversationAccess.service";
import { emitAuthorizedConversationEvents } from "../services/conversationRealtime.service";
import { isSalesPilot } from "../services/salesAutomation/config";
import { DAILY_ATTEMPTS } from "../services/salesAutomation/policy";
const router = Router();
router.use(verifyToken, requirePlanFeature("commerceWorkspace"));
const settingsSchema = z.object({ mode: z.enum(["MANUAL","AI","HYBRID"]), delayMinutes: z.union([z.literal(2),z.literal(5),z.literal(10)]) }).strict();
const overrideSchema = z.object({ override: z.enum(["DEFAULT","MANUAL","AI"]) }).strict();
const sellerFields = { salesAutomationMode: true, salesAutomationDelayMinutes: true, salesAutomationEnabledAt: true } as const;
router.get("/", async (req: AuthRequest, res, next) => {
  try {
    const sellerId = req.user?.sellerId;
    if (!sellerId || req.user?.role !== "SELLER") return res.status(403).json({message:"Seller account required"});
    const seller = await prisma.seller.findUnique({where:{id:sellerId},select:sellerFields});
    if (!seller) return res.status(404).json({message:"Seller not found"});
    return res.json({ available:await isSalesPilot(sellerId), mode:seller.salesAutomationMode, delayMinutes:seller.salesAutomationDelayMinutes, dailyLimit:DAILY_ATTEMPTS });
  } catch (error) { next(error); }
});
router.put("/", async (req: AuthRequest, res, next) => {
  try {
    const sellerId = req.user?.sellerId;
    if (!sellerId || req.user?.role !== "SELLER") return res.status(403).json({message:"Seller account required"});
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({message:"Invalid automation settings"});
    
    const {mode,delayMinutes} = parsed.data;
    const saved = await prisma.$transaction(async tx => {
      // Serialize settings changes with the worker's final authorization.
      await tx.$queryRaw`SELECT "id" FROM "Seller" WHERE "id" = ${sellerId} FOR UPDATE`;
      if (mode !== "MANUAL" && !(await isSalesPilot(sellerId,tx))) return false;
      const existing = await tx.seller.findUnique({where:{id:sellerId},select:sellerFields});
      if (!existing) throw new Error("Seller not found");
      await tx.seller.update({where:{id:sellerId},data:{
        salesAutomationMode:mode,salesAutomationDelayMinutes:delayMinutes,
        salesAutomationEnabledAt:mode === "MANUAL" ? null : existing.salesAutomationMode === mode
          ? existing.salesAutomationEnabledAt ?? new Date() : new Date(),
      }});
      return true;
    });
    if (!saved) return res.status(403).json({message:"Sales automation is not enabled for this account"});
    return res.json({available:await isSalesPilot(sellerId),mode,delayMinutes,dailyLimit:DAILY_ATTEMPTS});
  } catch (error) { next(error); }
});
router.get("/conversations/:id", async (req: AuthRequest,res,next) => {
  try {
    const sellerId=req.user?.sellerId, id=Number(req.params.id);
    if (!sellerId || req.user?.role !== "SELLER") return res.status(403).json({message:"Seller account required"});
    if (!Number.isSafeInteger(id)||id<=0) return res.status(400).json({message:"Invalid conversation"});
    const data=await prisma.$transaction(async tx=>{
      const access=await resolveConversationAccess(tx,id,sellerId);
      if (!access || access.accessType !== "OWNER") return null;
      const seller=await tx.seller.findUnique({where:{id:sellerId},select:sellerFields});
      return seller ? {available:await isSalesPilot(sellerId,tx), mode:seller.salesAutomationMode, override:access.conversation.salesAutomationOverride} : null;
    });
    if (!data) return res.status(404).json({message:"Conversation not found"});
    return res.json(data);
  } catch(error){next(error);}
});
router.patch("/conversations/:id", async (req: AuthRequest,res,next) => {
  try {
    const sellerId=req.user?.sellerId,id=Number(req.params.id),parsed=overrideSchema.safeParse(req.body);
    if (!sellerId || req.user?.role !== "SELLER") return res.status(403).json({message:"Seller account required"});
    if (!Number.isSafeInteger(id)||id<=0||!parsed.success) return res.status(400).json({message:"Invalid conversation or assignment"});
    const result=await prisma.$transaction(async tx=>{
      const access=await resolveConversationAccess(tx,id,sellerId);
      if (!access || access.accessType !== "OWNER") return null;
      await tx.$queryRaw`SELECT "id" FROM "Seller" WHERE "id" = ${sellerId} FOR UPDATE`;
      const seller=await tx.seller.findUnique({where:{id:sellerId},select:sellerFields});
      if (!seller) return null;
      if (parsed.data.override!=="MANUAL" && (!(await isSalesPilot(sellerId,tx))||seller.salesAutomationMode==="MANUAL")) return {blocked:true as const};
      await tx.conversation.update({where:{id},data:{salesAutomationOverride:parsed.data.override}});
      return {blocked:false as const,available:await isSalesPilot(sellerId,tx),mode:seller.salesAutomationMode,override:parsed.data.override};
    });
    if (!result) return res.status(404).json({message:"Conversation not found"});
    if (result.blocked) return res.status(403).json({message:"Enable AI or Hybrid mode in Settings first"});
    try { await emitAuthorizedConversationEvents(req.app.get("io"),id,[{event:"conversation_updated",payload:{conversationId:id,conversation:null},toSellerRoom:true,refreshConversationInPayload:true}]); } catch { /* durable assignment already saved */ }
    return res.json(result);
  } catch(error){next(error);}
});
export default router;

import { Response, NextFunction } from "express";
import { z } from "zod";
import prisma from "../../prisma/client";
import { AdminAuthRequest } from "../../middleware/adminAuth.middleware";
import { recordAudit } from "../../services/adminAudit.service";
import { configuredPilotIds, salesPilotEnabled, SALES_PILOT_KEY } from "../../services/salesAutomation/config";

const schema = z.object({allowed:z.boolean()}).strict();

export async function updateSalesPilot(req:AdminAuthRequest,res:Response,next:NextFunction) {
  try {
    const id=Number(req.params.id), parsed=schema.safeParse(req.body);
    if(!Number.isSafeInteger(id)||id<=0||!parsed.success){res.status(400).json({message:"Invalid seller or AI permission"});return;}
    const allowed=parsed.data.allowed;
    const result=await prisma.$transaction(async tx=>{
      // Lock the seller before checking or mutating access, matching the worker.
      await tx.$queryRaw`SELECT "id" FROM "Seller" WHERE "id" = ${id} FOR UPDATE`;
      const seller=await tx.seller.findUnique({where:{id},select:{status:true,salesAutomationMode:true}});
      if(!seller)return {code:404,message:"Seller not found"};
      if(allowed&&seller.status!=="ACTIVE")return {code:409,message:"Only active sellers can be granted AI access"};
      // Serialize all allowlist edits, including first use (no existing settings row).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(832409013, 1)`;
      const ids=await configuredPilotIds(tx), wasAllowed=ids.includes(id);
      const nextIds=allowed?Array.from(new Set([...ids,id])):ids.filter(x=>x!==id);
      if(nextIds.length>20)return {code:409,message:"Pilot is limited to 20 sellers"};
      await tx.adminSetting.upsert({where:{key:SALES_PILOT_KEY},create:{key:SALES_PILOT_KEY,value:{sellerIds:nextIds}},update:{value:{sellerIds:nextIds}}});
      // Granting permission never opts the merchant in; revoke resets the mode.
      if(!allowed||!wasAllowed)await tx.seller.update({where:{id},data:{salesAutomationMode:"MANUAL",salesAutomationEnabledAt:null}});
      await recordAudit({tx,actorId:req.adminUser!.id,action:"UPDATE",entityType:"Seller",entityId:id,
        oldValue:{salesAutomationAllowed:wasAllowed},newValue:{salesAutomationAllowed:allowed},req});
      return {code:200,allowed,globalEnabled:salesPilotEnabled(),mode:!allowed||!wasAllowed?"MANUAL":seller.salesAutomationMode};
    },{maxWait:5000,timeout:15000});
    res.status(result.code).json(result);
  }catch(error){next(error);}
}

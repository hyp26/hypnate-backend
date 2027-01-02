import type { Prisma } from "@prisma/client";
import prisma from "../../prisma/client";
import { ENV } from "../../config/env";
import { parsePilotIds } from "./policy";

export const SALES_PILOT_KEY = "salesAutomationPilot";
export const salesPilotEnabled = () => process.env.SALES_AI_ENABLED === "true" && Boolean(ENV.GROQ_API_KEY);
export const environmentPilotIds = () => parsePilotIds(process.env.SALES_AI_PILOT_SELLERS);
// Once saved, the durable admin list supersedes the legacy environment list.
// Invalid persisted data fails closed, never falls back to environment grants.
import { decodePilotSetting } from "./pilotSetting";
export async function configuredPilotIds(db: Pick<Prisma.TransactionClient,"adminSetting"> = prisma): Promise<number[]> {
  const row = await db.adminSetting.findUnique({where:{key:SALES_PILOT_KEY},select:{value:true}});
  return row ? decodePilotSetting(row.value) : environmentPilotIds();
}
export async function pilotIds(): Promise<number[]> {
  return salesPilotEnabled() ? configuredPilotIds() : [];
}
export async function isSalesPilot(sellerId: number, db: Pick<Prisma.TransactionClient,"adminSetting"> = prisma): Promise<boolean> {
  return salesPilotEnabled() && (await configuredPilotIds(db)).includes(sellerId);
}

import { ENV } from "../../config/env";
import { parsePilotIds } from "./policy";
export const pilotIds = () => process.env.SALES_AI_ENABLED === "true" && ENV.GROQ_API_KEY
  ? parsePilotIds(process.env.SALES_AI_PILOT_SELLERS) : [];
export const isSalesPilot = (sellerId: number) => pilotIds().includes(sellerId);

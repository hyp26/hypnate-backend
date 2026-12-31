// Pure policy and model-output validation. No credentials or database dependencies.
export type SalesMode = "MANUAL" | "AI" | "HYBRID";
export type SalesOverride = "DEFAULT" | "MANUAL" | "AI";
export type SalesIntent = "PRODUCTS" | "CLARIFY" | "GREETING" | "THANKS" | "HANDOVER";
export type SalesLanguage = "en" | "hi" | "hinglish";
export interface ProductFact {
  id: number; name: string; description: string | null; category: string | null;
  price: number; stock: number; sizes: string[]; imageUrl: string | null;
}
export const MAX_INBOUND_AGE_MS = 20 * 60_000;
export const DAILY_ATTEMPTS = 50;
export function parsePilotIds(input: string | undefined): number[] {
  if (!input || !/^\d+(,\d+)*$/.test(input)) return [];
  const ids = [...new Set(input.split(",").map(Number))];
  return ids.length <= 20 && ids.every(id => Number.isSafeInteger(id) && id > 0) ? ids : [];
}
export function canRespond(input: {
  mode: string; override: string; delayMinutes: number; enabledAt: Date | null;
  inboundAt: Date; now: Date; attempted: boolean; open: boolean;
}) {
  const { mode, override, delayMinutes, enabledAt, inboundAt, now, attempted, open } = input;
  if (!enabledAt || !open || attempted || !["AI", "HYBRID"].includes(mode) ||
      !["DEFAULT", "AI"].includes(override) || ![2, 5, 10].includes(delayMinutes)) return false;
  const age = now.getTime() - inboundAt.getTime();
  return inboundAt >= enabledAt && age >= 0 && age < MAX_INBOUND_AGE_MS &&
    (mode === "AI" || override === "AI" || age >= delayMinutes * 60_000);
}
export function approvedImageUrl(value: string | null, base: string | undefined): string | null {
  if (!value || !base) return null;
  try {
    const url = new URL(value), origin = new URL(base);
    if (origin.protocol !== "https:" || url.origin !== origin.origin || url.username || url.password ||
        url.search || url.hash || !/^\/[a-z0-9-]{1,64}\/[a-f0-9-]{36}-[a-f0-9]{16}\.(jpg|png|gif|webp)$/.test(url.pathname)) return null;
    return url.href;
  } catch { return null; }
}
export type SalesDecision = { intent: SalesIntent; language: SalesLanguage; productIds: number[] };
const handover: SalesDecision = { intent: "HANDOVER", language: "en", productIds: [] };
export function normalizeDecision(raw: unknown, allowed: readonly number[]): SalesDecision {
  if (!raw || typeof raw !== "object") return handover;
  const r = raw as Record<string, unknown>;
  const language = (["en","hi","hinglish"] as const).find(x => x === r.language) ?? "en";
  const intent = (["PRODUCTS","CLARIFY","GREETING","THANKS","HANDOVER"] as const).find(x => x === r.intent) ?? "HANDOVER";
  if (!Array.isArray(r.productIds) || r.productIds.some(id => !Number.isSafeInteger(id) || !allowed.includes(id))) {
    return { intent: "HANDOVER", language, productIds: [] };
  }
  const productIds = intent === "PRODUCTS" ? [...new Set(r.productIds as number[])].slice(0, 2) : [];
  return { intent: intent === "PRODUCTS" && !productIds.length ? "CLARIFY" : intent, language, productIds };
}
// Only a finite action and product IDs come from the model. All customer-visible
// price, stock, size, photo and description facts are rendered server-side.
const wording = {
 en: { intro: "I'm the store's AI sales assistant.", products: "Here are relevant catalogue items:", clarify: "What type of product, size or budget are you looking for?", greeting: "How can I help you find a product today?", thanks: "You're welcome!", handover: "I'll hand this conversation to the store team for assistance.", size: "Sizes", stock: "In stock", ask: "Which item interests you?", photo:"Photo" },
 hi: { intro: "मैं इस स्टोर का AI बिक्री सहायक हूँ।", products: "कैटलॉग में ये उत्पाद उपलब्ध हैं:", clarify: "आपको किस तरह का उत्पाद, साइज़ या बजट चाहिए?", greeting: "आज मैं कौन सा उत्पाद ढूँढने में आपकी मदद करूँ?", thanks: "धन्यवाद!", handover: "मैं आपकी बातचीत स्टोर की टीम को सौंप रहा हूँ।", size: "साइज़", stock: "स्टॉक", ask: "आपको कौन सा उत्पाद पसंद है?", photo:"फ़ोटो" },
 hinglish: { intro: "Main store ka AI sales assistant hoon.", products: "Catalogue mein ye options hain:", clarify: "Aapko kis type ka product, size ya budget chahiye?", greeting: "Aaj main aapko kaunsa product dhoondhne mein help karun?", thanks: "Thank you!", handover: "Main aapki chat store team ko forward kar raha hoon.", size: "Sizes", stock: "Stock", ask: "Kaunsa item pasand hai?", photo:"Photo" }
};
const safeText = (v: string, limit: number) => v.replace(/[\u0000-\u001f\u007f]/g," ").replace(/https?:\/\/\S+/gi,"").trim().slice(0,limit);
export function renderReply(decision: SalesDecision, products: ProductFact[], base: string | undefined) {
  const w = wording[decision.language];
  if (decision.intent !== "PRODUCTS") {
    return w.intro + " " + (decision.intent === "HANDOVER" ? w.handover : decision.intent === "GREETING" ? w.greeting : decision.intent === "THANKS" ? w.thanks : w.clarify);
  }
  const rows = decision.productIds.flatMap(id => {
    const p = products.find(p => p.id === id);
    if (!p || p.stock <= 0 || !Number.isFinite(p.price) || p.price < 0) return [];
    const photo = approvedImageUrl(p.imageUrl,base);
    return [safeText(p.name,80) + " — ₹" + p.price.toFixed(2) + "\n" + w.stock + ": " + p.stock +
      (p.sizes.length ? " | " + w.size + ": " + safeText(p.sizes.join(", "),65) : "") +
      (p.description ? "\n" + safeText(p.description,90) : "") +
      (photo ? "\n" + w.photo + ": " + photo : "")];
  });
  return rows.length ? w.intro + "\n" + w.products + "\n" + rows.join("\n\n") + "\n" + w.ask : w.intro + " " + w.clarify;
}

/** Explicit requests for a human or unsupported transactions do not depend on model classification. */
export function requiresHuman(text: string) {
  return /\b(human|real person|talk to (?:a |the )?(?:person|owner|manager)|speak to|refund|cancel (?:my |the )?order|payment|pay now|discount|negotiate|place (?:an |my )?order|buy now|checkout|tracking|delivery charge)\b/i.test(text) ||
    /इंसान|मानव|रिफंड|भुगतान|ऑर्डर करें|छूट/.test(text);
}

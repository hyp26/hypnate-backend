import crypto from "crypto";
import { Request, Response } from "express";
import { ENV } from "../config/env";
import { AuthRequest } from "../middleware/authMiddleware";
import { facebookId } from "../services/facebookOwnership.service";
import prisma from "../prisma/client";
import { exchangeFacebookCode, facebookAuthorizeUrl, facebookConfigured, FacebookPageSelectionError } from "../services/facebookApi.service";
import { connectFacebookAccount, disconnectFacebook, FacebookConflict, facebookStatus, validateFacebook } from "../services/facebookLifecycle.service";

const COOKIE = "facebook_oauth_state";
const COOKIE_OPTIONS = { httpOnly: true, secure: ENV.NODE_ENV === "production", sameSite: "lax" as const, path: "/api/channels/facebook/callback" };
const MAX_AGE = 10 * 60 * 1000;
const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const stateValid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const safeEqual = (a: string, b: string) => crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
const seller = (req: Request) => (req as AuthRequest).user?.sellerId;
const destination = (returnTo: string) => returnTo === "onboarding" ? "/onboarding" : "/settings";
const redirect = (res: Response, returnTo: string, result: string, reason?: string) => {
  const url = new URL(destination(returnTo), ENV.FRONTEND_URL);
  url.searchParams.set("fb", result);
  if (reason) url.searchParams.set("reason", reason);
  return res.redirect(url.toString());
};

export const startFacebookOAuth = async (req: Request, res: Response) => {
  const user = (req as AuthRequest).user;
  if (!user?.sellerId) return res.status(401).json({ message: "Unauthorized" });
  if (!facebookConfigured()) return res.status(503).json({ message: "Facebook integration is not configured" });
  const pageId = req.body?.pageId ?? null;
  if (pageId !== null && !facebookId(pageId)) return res.status(400).json({ message: "Invalid Facebook Page ID" });
  try {
    const state = crypto.randomBytes(32).toString("hex");
    const url = facebookAuthorizeUrl(state);
    await prisma.$transaction(async tx => {
      await tx.facebookOAuthState.deleteMany({ where: { sellerId: user.sellerId!, expiresAt: { lte: new Date() } } });
      await tx.facebookOAuthState.create({ data: {
        id: digest(state), sellerId: user.sellerId!, userId: user.id, pageId,
        returnTo: req.body?.returnTo === "onboarding" ? "onboarding" : "settings",
        expiresAt: new Date(Date.now() + MAX_AGE),
      } });
    });
    res.cookie(COOKIE, state, { ...COOKIE_OPTIONS, maxAge: MAX_AGE });
    res.set("Cache-Control", "no-store");
    return res.json({ authorizationUrl: url });
  } catch { return res.status(503).json({ message: "Could not start Facebook connection" }); }
};

export const facebookCallback = async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  const user = (req as AuthRequest).user;
  const state = req.query.state, cookie = req.cookies?.[COOKIE];
  res.clearCookie(COOKIE, COOKIE_OPTIONS);
  let returnTo = "settings";
  try {
    if (!facebookConfigured() || !user?.sellerId || !stateValid(state) || !stateValid(cookie) || !safeEqual(state, cookie)) {
      return redirect(res, returnTo, "error", "invalid_state");
    }
    const row = await prisma.$transaction(async tx => {
      const where = { id: digest(state), sellerId: user.sellerId!, userId: user.id, pageId, expiresAt: { gt: new Date() } };
      const found = await tx.facebookOAuthState.findFirst({ where });
      if (!found) return null;
      // Atomic single-use consumption, including concurrent callback replay.
      return (await tx.facebookOAuthState.deleteMany({ where })).count === 1 ? found : null;
    });
    if (!row) return redirect(res, returnTo, "error", "invalid_state");
    returnTo = row.returnTo;
    if (req.query.error || typeof req.query.code !== "string" || !req.query.code || req.query.code.length > 8192) {
      return redirect(res, returnTo, "error", "authorization_denied");
    }
    await connectFacebookAccount(user.sellerId, await exchangeFacebookCode(req.query.code, row.pageId));
    return redirect(res, returnTo, "connected");
  } catch (error) {
    return redirect(res, returnTo, "error", error instanceof FacebookConflict ? "account_conflict" : error instanceof FacebookPageSelectionError ? "select_one_page" : "connection_failed");
  }
};

export const getFacebookStatus = async (req: Request, res: Response) => {
  const id = seller(req);
  if (!id) return res.status(401).json({ message: "Unauthorized" });
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ ...(await facebookStatus(id)), configured: facebookConfigured() });
  } catch { return res.status(503).json({ message: "Facebook status unavailable" }); }
};

export const validateFacebookConnection = async (req: Request, res: Response) => {
  const id = seller(req);
  if (!id) return res.status(401).json({ message: "Unauthorized" });
  if (!facebookConfigured()) return res.status(503).json({ message: "Facebook integration is not configured" });
  try {
    await validateFacebook(id);
    return res.json(await facebookStatus(id));
  } catch (error) {
    return res.status(error instanceof FacebookConflict ? 409 : 502).json({ message: "Could not validate Facebook. Reconnect the same account." });
  }
};

export const disconnectFacebookConnection = async (req: Request, res: Response) => {
  const id = seller(req);
  if (!id) return res.status(401).json({ message: "Unauthorized" });
  try {
    if (!(await disconnectFacebook(id))) {
      return res.status(502).json({ message: "Facebook disabled locally; webhook removal could not be confirmed." });
    }
    return res.json(await facebookStatus(id));
  } catch { return res.status(503).json({ message: "Facebook disconnect could not be confirmed" }); }
};

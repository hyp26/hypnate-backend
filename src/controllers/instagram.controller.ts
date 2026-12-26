import crypto from "crypto";
import { Request, Response } from "express";
import { ENV } from "../config/env";
import { AuthRequest } from "../middleware/authMiddleware";
import prisma from "../prisma/client";
import { exchangeInstagramCode, instagramAuthorizeUrl, instagramConfigured } from "../services/instagramApi.service";
import { connectInstagramAccount, disconnectInstagram, InstagramConflict, instagramStatus, validateInstagram } from "../services/instagramLifecycle.service";

const COOKIE = "instagram_oauth_state";
const COOKIE_OPTIONS = { httpOnly: true, secure: ENV.NODE_ENV === "production", sameSite: "lax" as const, path: "/api/channels/instagram/callback" };
const MAX_AGE = 10 * 60 * 1000;
const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const stateValid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const safeEqual = (a: string, b: string) => crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
const seller = (req: Request) => (req as AuthRequest).user?.sellerId;
const destination = (returnTo: string) => returnTo === "onboarding" ? "/onboarding" : "/settings";
const redirect = (res: Response, returnTo: string, result: string, reason?: string) => {
  const url = new URL(destination(returnTo), ENV.FRONTEND_URL);
  url.searchParams.set("ig", result);
  if (reason) url.searchParams.set("reason", reason);
  return res.redirect(url.toString());
};

export const startInstagramOAuth = async (req: Request, res: Response) => {
  const user = (req as AuthRequest).user;
  if (!user?.sellerId) return res.status(401).json({ message: "Unauthorized" });
  if (!instagramConfigured()) return res.status(503).json({ message: "Instagram integration is not configured" });
  try {
    const state = crypto.randomBytes(32).toString("hex");
    const url = instagramAuthorizeUrl(state);
    await prisma.$transaction(async tx => {
      await tx.instagramOAuthState.deleteMany({ where: { sellerId: user.sellerId!, expiresAt: { lte: new Date() } } });
      await tx.instagramOAuthState.create({ data: {
        id: digest(state), sellerId: user.sellerId!, userId: user.id,
        returnTo: req.body?.returnTo === "onboarding" ? "onboarding" : "settings",
        expiresAt: new Date(Date.now() + MAX_AGE),
      } });
    });
    res.cookie(COOKIE, state, { ...COOKIE_OPTIONS, maxAge: MAX_AGE });
    res.set("Cache-Control", "no-store");
    return res.json({ authorizationUrl: url });
  } catch { return res.status(503).json({ message: "Could not start Instagram connection" }); }
};

export const instagramCallback = async (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  const user = (req as AuthRequest).user;
  const state = req.query.state, cookie = req.cookies?.[COOKIE];
  res.clearCookie(COOKIE, COOKIE_OPTIONS);
  let returnTo = "settings";
  try {
    if (!instagramConfigured() || !user?.sellerId || !stateValid(state) || !stateValid(cookie) || !safeEqual(state, cookie)) {
      return redirect(res, returnTo, "error", "invalid_state");
    }
    const row = await prisma.$transaction(async tx => {
      const where = { id: digest(state), sellerId: user.sellerId!, userId: user.id, expiresAt: { gt: new Date() } };
      const found = await tx.instagramOAuthState.findFirst({ where });
      if (!found) return null;
      // Atomic single-use consumption, including concurrent callback replay.
      return (await tx.instagramOAuthState.deleteMany({ where })).count === 1 ? found : null;
    });
    if (!row) return redirect(res, returnTo, "error", "invalid_state");
    returnTo = row.returnTo;
    if (req.query.error || typeof req.query.code !== "string" || !req.query.code || req.query.code.length > 8192) {
      return redirect(res, returnTo, "error", "authorization_denied");
    }
    await connectInstagramAccount(user.sellerId, await exchangeInstagramCode(req.query.code));
    return redirect(res, returnTo, "connected");
  } catch (error) {
    return redirect(res, returnTo, "error", error instanceof InstagramConflict ? "account_conflict" : "connection_failed");
  }
};

export const getInstagramStatus = async (req: Request, res: Response) => {
  const id = seller(req);
  if (!id) return res.status(401).json({ message: "Unauthorized" });
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ ...(await instagramStatus(id)), configured: instagramConfigured() });
  } catch { return res.status(503).json({ message: "Instagram status unavailable" }); }
};

export const validateInstagramConnection = async (req: Request, res: Response) => {
  const id = seller(req);
  if (!id) return res.status(401).json({ message: "Unauthorized" });
  if (!instagramConfigured()) return res.status(503).json({ message: "Instagram integration is not configured" });
  try {
    await validateInstagram(id);
    return res.json(await instagramStatus(id));
  } catch (error) {
    return res.status(error instanceof InstagramConflict ? 409 : 502).json({ message: "Could not validate Instagram. Reconnect the same account." });
  }
};

export const disconnectInstagramConnection = async (req: Request, res: Response) => {
  const id = seller(req);
  if (!id) return res.status(401).json({ message: "Unauthorized" });
  try {
    if (!(await disconnectInstagram(id))) {
      return res.status(502).json({ message: "Instagram disabled locally; webhook removal could not be confirmed." });
    }
    return res.json(await instagramStatus(id));
  } catch { return res.status(503).json({ message: "Instagram disconnect could not be confirmed" }); }
};

import axios from "axios";
import { ENV } from "../config/env";
import { facebookId } from "./facebookOwnership.service";

const graph = () => "https://graph.facebook.com/" + ENV.FACEBOOK_GRAPH_VERSION;
const limits = { timeout: 10000, maxRedirects: 0, maxContentLength: 1024 * 1024 };
const options = (token: string) => ({ ...limits, headers: { Authorization: "Bearer " + token } });
const scopes = "pages_show_list,pages_manage_metadata,pages_messaging,pages_read_engagement";

export const facebookConfigured = () => Boolean(
  ENV.FACEBOOK_APP_ID && facebookId(ENV.FACEBOOK_APP_ID) && ENV.FACEBOOK_APP_SECRET &&
  ENV.FACEBOOK_REDIRECT_URI && ENV.FACEBOOK_WEBHOOK_VERIFY_TOKEN &&
  /^v\d{1,2}\.\d+$/.test(ENV.FACEBOOK_GRAPH_VERSION) &&
  (ENV.NODE_ENV !== "production" || ENV.FACEBOOK_REDIRECT_URI.startsWith("https://"))
);

export class FacebookProviderError extends Error {
  constructor() { super("Facebook API request could not be confirmed"); }
}
export class FacebookPageSelectionError extends Error {
  constructor() { super("Authorize exactly one Facebook Page or specify its Page ID"); }
}
async function safe<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (error) {
    if (error instanceof FacebookPageSelectionError) throw error;
    throw new FacebookProviderError();
  }
}

export function facebookAuthorizeUrl(state: string) {
  if (!facebookConfigured()) throw new FacebookProviderError();
  const url = new URL("https://www.facebook.com/" + ENV.FACEBOOK_GRAPH_VERSION + "/dialog/oauth");
  url.search = new URLSearchParams({
    client_id: ENV.FACEBOOK_APP_ID!, redirect_uri: ENV.FACEBOOK_REDIRECT_URI!,
    response_type: "code", state,
    ...(ENV.FACEBOOK_LOGIN_CONFIG_ID
      ? { config_id: ENV.FACEBOOK_LOGIN_CONFIG_ID, override_default_response_type: "true" }
      : { scope: scopes }),
  }).toString();
  return url.toString();
}
const cleanName = (value: unknown): string =>
  typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120) : "";

export async function facebookProfile(token: string) {
  return safe(async () => {
    const { data } = await axios.get(graph() + "/me", { ...options(token), params: { fields: "id,name" } });
    const pageName = cleanName(data?.name);
    if (!facebookId(data?.id) || !pageName) throw new FacebookProviderError();
    return { accountId: data.id as string, pageName };
  });
}

// Confirm the token belongs to this app, is a Page credential, and has
// messaging/management scopes. Zero expiry denotes no scheduled expiry,
// not immunity from revocation. Revalidate before reconnecting.
export async function verifyFacebookPageToken(token: string, pageId: string): Promise<Date | null> {
  return safe(async () => {
    if (!facebookId(pageId)) throw new FacebookProviderError();
    const { data } = await axios.get(graph() + "/debug_token", {
      ...options(ENV.FACEBOOK_APP_ID + "|" + ENV.FACEBOOK_APP_SECRET),
      params: { input_token: token },
    });
    const info = data?.data;
    if (info?.is_valid !== true || info.app_id !== ENV.FACEBOOK_APP_ID || info.type !== "PAGE" ||
        (info.profile_id != null && info.profile_id !== pageId) ||
        !Array.isArray(info.scopes) || !scopes.split(",").every(scope => info.scopes.includes(scope))) {
      throw new FacebookProviderError();
    }
    if (!Number.isSafeInteger(info.expires_at) || info.expires_at < 0) throw new FacebookProviderError();
    const dataExpiry = info.data_access_expires_at;
    if (dataExpiry != null && (!Number.isSafeInteger(dataExpiry) || dataExpiry < 0)) throw new FacebookProviderError();
    const expirations = [info.expires_at, dataExpiry].filter((value: unknown): value is number =>
      typeof value === "number" && value > 0);
    const expiry = expirations.length ? new Date(Math.min(...expirations) * 1000) : null;
    if (expiry && (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now())) throw new FacebookProviderError();
    return expiry;
  });
}

export async function exchangeFacebookCode(code: string, requestedPageId?: string | null) {
  return safe(async () => {
    if (!facebookConfigured() || (requestedPageId != null && !facebookId(requestedPageId))) throw new FacebookProviderError();
    const { data: short } = await axios.get(graph() + "/oauth/access_token", {
      ...limits, params: { client_id: ENV.FACEBOOK_APP_ID, client_secret: ENV.FACEBOOK_APP_SECRET,
        redirect_uri: ENV.FACEBOOK_REDIRECT_URI, code },
    });
    if (typeof short?.access_token !== "string" || !short.access_token) throw new FacebookProviderError();
    const { data: long } = await axios.get(graph() + "/oauth/access_token", {
      ...limits, params: { grant_type: "fb_exchange_token", client_id: ENV.FACEBOOK_APP_ID,
        client_secret: ENV.FACEBOOK_APP_SECRET, fb_exchange_token: short.access_token },
    });
    if (typeof long?.access_token !== "string" || !long.access_token) throw new FacebookProviderError();

    // Never follow provider-supplied URLs. Use a bounded, fixed-host
    // listing, with explicit selection if more than one Page is authorized.
    let after: string | undefined;
    let selection: { id: string; access_token: string } | undefined;
    for (let i = 0; i < 5; i++) {
      const { data } = await axios.get(graph() + "/me/accounts", {
        ...options(long.access_token), params: { fields: "id,access_token", limit: 100, ...(after ? { after } : {}) },
      });
      if (!Array.isArray(data?.data)) throw new FacebookProviderError();
      for (const page of data.data) {
        if (!facebookId(page?.id) || typeof page.access_token !== "string" || !page.access_token) continue;
        if (requestedPageId && page.id !== requestedPageId) continue;
        if (selection && selection.id !== page.id) throw new FacebookPageSelectionError();
        selection = page;
      }
      if (selection && requestedPageId) break;
      if (!data?.paging?.next) break;
      if (i === 4 || typeof data.paging.cursors?.after !== "string" ||
          data.paging.cursors.after.length > 4096 || after === data.paging.cursors.after) throw new FacebookPageSelectionError();
      after = data.paging.cursors.after;
    }
    if (!selection) throw new FacebookPageSelectionError();
    const token = selection.access_token;
    const profile = await facebookProfile(token);
    if (profile.accountId !== selection.id) throw new FacebookProviderError();
    const expiresAt = await verifyFacebookPageToken(token, selection.id);
    return { ...profile, token, expiresAt };
  });
}

export async function subscribeFacebook(accountId: string, token: string) {
  return safe(async () => {
    if (!facebookId(accountId)) throw new FacebookProviderError();
    const { data } = await axios.post(graph() + "/" + accountId + "/subscribed_apps", null, {
      ...options(token), params: { subscribed_fields: "messages,message_echoes" },
    });
    if (data?.success !== true) throw new FacebookProviderError();
  });
}
export async function unsubscribeFacebook(accountId: string, token: string) {
  return safe(async () => {
    if (!facebookId(accountId)) throw new FacebookProviderError();
    const { data } = await axios.delete(graph() + "/" + accountId + "/subscribed_apps", options(token));
    if (data?.success !== true) throw new FacebookProviderError();
  });
}

async function send(accountId: string, recipient: string, token: string, message: object, timeout: number) {
  return safe(async () => {
    if (!facebookId(accountId) || !facebookId(recipient)) throw new FacebookProviderError();
    const { data } = await axios.post(graph() + "/" + accountId + "/messages", {
      recipient: { id: recipient }, messaging_type: "RESPONSE", message,
    }, { ...options(token), timeout });
    if (typeof data?.message_id !== "string" || !data.message_id || data.message_id.length > 512 ||
        data.recipient_id !== recipient) throw new FacebookProviderError();
    return data.message_id as string;
  });
}
export function sendFacebookText(accountId: string, recipient: string, token: string, text: string) {
  return send(accountId, recipient, token, { text }, 10000);
}
export function sendFacebookMedia(accountId: string, recipient: string, token: string, kind: "image" | "video", url: string) {
  return send(accountId, recipient, token, { attachment: { type: kind, payload: { url } } }, 30000);
}
export async function facebookCustomerName(customerId: string, token: string): Promise<string | null> {
  return safe(async () => {
    if (!facebookId(customerId)) throw new FacebookProviderError();
    const { data } = await axios.get(graph() + "/" + customerId, {
      ...options(token), timeout: 4000, params: { fields: "first_name,last_name" },
    });
    return cleanName([cleanName(data?.first_name), cleanName(data?.last_name)].filter(Boolean).join(" ")) || null;
  });
}

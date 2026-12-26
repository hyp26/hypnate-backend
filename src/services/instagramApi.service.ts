import axios from "axios";
import { ENV } from "../config/env";
import { instagramId } from "./instagramOwnership.service";

export const instagramConfigured = () =>
  Boolean(ENV.INSTAGRAM_APP_ID && ENV.INSTAGRAM_APP_SECRET && ENV.INSTAGRAM_REDIRECT_URI &&
    ENV.INSTAGRAM_WEBHOOK_VERIFY_TOKEN && ENV.INSTAGRAM_WEBHOOK_APP_SECRET &&
    /^v\d{1,2}\.\d+$/.test(ENV.INSTAGRAM_GRAPH_VERSION) &&
    (ENV.NODE_ENV !== "production" || ENV.INSTAGRAM_REDIRECT_URI.startsWith("https://")));

const graph = () => `https://graph.instagram.com/${ENV.INSTAGRAM_GRAPH_VERSION}`;
const limits = { timeout: 10000, maxRedirects: 0, maxContentLength: 1024 * 1024 };
const options = (token: string) => ({ ...limits, headers: { Authorization: `Bearer ${token}` } });

export class InstagramProviderError extends Error {
  constructor() { super("Instagram API request could not be confirmed"); }
}

// Provider responses and Axios errors may contain access tokens. Never propagate them.
async function safe<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch { throw new InstagramProviderError(); }
}

export function instagramAuthorizeUrl(state: string) {
  if (!instagramConfigured()) throw new InstagramProviderError();
  const url = new URL("https://www.instagram.com/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: ENV.INSTAGRAM_APP_ID!, redirect_uri: ENV.INSTAGRAM_REDIRECT_URI!,
    response_type: "code", scope: "instagram_business_basic,instagram_business_manage_messages",
    state, enable_fb_login: "0", force_authentication: "1",
  }).toString();
  return url.toString();
}

function parseLongToken(data: any) {
  if (typeof data?.access_token !== "string" || !data.access_token ||
      !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 || data.expires_in > 90 * 86400) {
    throw new InstagramProviderError();
  }
  return { token: data.access_token as string, expiresAt: new Date(Date.now() + data.expires_in * 1000) };
}

export async function instagramProfile(token: string) {
  return safe(async () => {
    const { data } = await axios.get(`${graph()}/me`, {
      ...options(token), params: { fields: "user_id,username" },
    });
    // user_id is the professional account ID in entry.id. Do not use
    // the app-scoped 'id', or coerce an unsafe JSON number.
    const accountId = typeof data?.user_id === "number" && Number.isSafeInteger(data.user_id)
      ? String(data.user_id) : data?.user_id;
    if (!instagramId(accountId) || typeof data.username !== "string" ||
        !/^[A-Za-z0-9._]{1,30}$/.test(data.username)) throw new InstagramProviderError();
    return { accountId, username: data.username as string };
  });
}

export async function exchangeInstagramCode(code: string) {
  return safe(async () => {
    if (!instagramConfigured()) throw new InstagramProviderError();
    const { data: short } = await axios.post("https://api.instagram.com/oauth/access_token",
      new URLSearchParams({
        client_id: ENV.INSTAGRAM_APP_ID!, client_secret: ENV.INSTAGRAM_APP_SECRET!,
        grant_type: "authorization_code", redirect_uri: ENV.INSTAGRAM_REDIRECT_URI!, code,
      }).toString(), { ...limits, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    if (typeof short?.access_token !== "string" || !short.access_token) throw new InstagramProviderError();
    const { data } = await axios.get("https://graph.instagram.com/access_token", {
      ...limits, params: { grant_type: "ig_exchange_token", client_secret: ENV.INSTAGRAM_APP_SECRET, access_token: short.access_token },
    });
    const credential = parseLongToken(data);
    return { ...credential, ...(await instagramProfile(credential.token)) };
  });
}

export async function refreshInstagramToken(token: string) {
  return safe(async () => {
    const { data } = await axios.get("https://graph.instagram.com/refresh_access_token", {
      ...limits, params: { grant_type: "ig_refresh_token", access_token: token },
    });
    return parseLongToken(data);
  });
}

export async function subscribeInstagram(accountId: string, token: string) {
  return safe(async () => {
    if (!instagramId(accountId)) throw new InstagramProviderError();
    const { data } = await axios.post(`${graph()}/${accountId}/subscribed_apps`, null, {
      ...options(token), params: { subscribed_fields: "messages" },
    });
    if (data?.success !== true) throw new InstagramProviderError();
  });
}

export async function unsubscribeInstagram(accountId: string, token: string) {
  return safe(async () => {
    if (!instagramId(accountId)) throw new InstagramProviderError();
    const { data } = await axios.delete(`${graph()}/${accountId}/subscribed_apps`, options(token));
    if (data?.success !== true) throw new InstagramProviderError();
  });
}

export async function sendInstagramText(accountId: string, recipient: string, token: string, text: string) {
  return safe(async () => {
    if (!instagramId(accountId) || !instagramId(recipient)) throw new InstagramProviderError();
    const { data } = await axios.post(`${graph()}/${accountId}/messages`, {
      recipient: { id: recipient }, message: { text },
    }, options(token));
    if (typeof data?.message_id !== "string" || !data.message_id || data.message_id.length > 512 ||
        data.recipient_id !== recipient) throw new InstagramProviderError();
    return data.message_id as string;
  });
}

/** The scoped sender ID comes only from a verified inbound event for this account. */
export async function instagramCustomerName(customerId: string, token: string): Promise<string | null> {
  return safe(async () => {
    if (!instagramId(customerId)) throw new InstagramProviderError();
    const { data } = await axios.get(`${graph()}/${customerId}`, {
      ...options(token), timeout: 4000, params: { fields: "name,username" },
    });
    const name = typeof data?.name === "string" ? data.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120) : "";
    if (name && name !== "Instagram customer") return name;
    return typeof data?.username === "string" && /^[A-Za-z0-9._]{1,30}$/.test(data.username)
      ? "@" + data.username : null;
  });
}

// Rich attachments can take longer than text: Meta must fetch and inspect
// the media URL before it confirms the DM. Never retry an ambiguous Send call.
export const INSTAGRAM_MEDIA_SEND_TIMEOUT_MS = 30000;
export class InstagramMediaApiError extends Error {
  constructor(
    public outcome: "rejected" | "timeout" | "unconfirmed",
    public httpStatus?: number,
    public providerCode?: number,
    public providerSubcode?: number,
  ) { super("Instagram media delivery could not be confirmed"); }
}
const boundedNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2147483647 ? value : undefined;

export async function sendInstagramMedia(accountId: string, recipient: string, token: string,
  kind: "image" | "video", url: string) {
  if (!instagramId(accountId) || !instagramId(recipient)) throw new InstagramMediaApiError("unconfirmed");
  let data: any;
  try {
    const attachment = { type: kind, payload: { url } };
    // The current Instagram Login Send API accepts image collections of
    // 1–10 entries under message.attachments. Use a one-item collection
    // even for a single image. Video uses the separate singular shape.
    // Do not send both shapes or retry with another shape after an error.
    const message = kind === "image" ? { attachments: [attachment] } : { attachment };
    const response = await axios.post(`${graph()}/${accountId}/messages`, {
      recipient: { id: recipient }, message,
    }, { ...options(token), timeout: INSTAGRAM_MEDIA_SEND_TIMEOUT_MS });
    data = response.data;
  } catch (error) {
    // Only allowlisted numeric metadata crosses this boundary. Never pass
    // Axios' config, body, error.message, tokens, URLs or provider text onward.
    if (axios.isAxiosError(error)) {
      const status = boundedNumber(error.response?.status);
      const responseData = error.response?.data as { error?: { code?: unknown; error_subcode?: unknown } } | undefined;
      const code = boundedNumber(responseData?.error?.code);
      const subcode = boundedNumber(responseData?.error?.error_subcode);
      const rejected = status !== undefined && status >= 400 && status < 500 && code !== undefined;
      const timeout = error.code === "ECONNABORTED" || error.code === "ETIMEDOUT";
      throw new InstagramMediaApiError(rejected ? "rejected" : timeout ? "timeout" : "unconfirmed", status, code, subcode);
    }
    throw new InstagramMediaApiError("unconfirmed");
  }
  if (typeof data?.message_id !== "string" || !data.message_id || data.message_id.length > 512 ||
      data.recipient_id !== recipient) throw new InstagramMediaApiError("unconfirmed");
  return data.message_id as string;
}

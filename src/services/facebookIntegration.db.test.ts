import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import axios from "axios";

const database = process.env.TEST_DATABASE_URL;
if (database) process.env.DATABASE_URL = database;
const prisma = database ? require("../prisma/client").default : null;
const lifecycle = database ? require("./facebookLifecycle.service") : null;
const webhook = database ? require("../controllers/webhook/facebook/incoming.controller") : null;
const oauth = database ? require("../controllers/facebook.controller") : null;
const api = database ? require("./facebookApi.service") : null;
const messaging = database ? require("./facebookMessaging.service") : null;
const access = database ? require("./conversationAccess.service") : null;
const cryptoService = database ? require("./crypto.service") : null;

const dbTest = (name: string, fn: (t: import("node:test").TestContext) => Promise<void>) =>
  test(name, { skip: !database ? "TEST_DATABASE_URL not set" : false }, fn);
let sequence = 0;
const uniqueId = () => String(Date.now()) + String(++sequence).padStart(4, "0");
const credential = (accountId = uniqueId(), token = "example-token") =>
  ({ accountId, pageName: "fb_test", token, expiresAt: new Date(Date.now() + 60 * 86400000) });

async function seller() {
  return prisma.seller.create({ data: {
    businessName: "fb-test-" + uniqueId(), trialPlan: "pro", trialEndsAt: new Date(Date.now() + 86400000),
  } });
}
async function cleanup(...sellers: any[]) {
  for (const s of sellers) {
    await prisma.facebookOAuthState.deleteMany({ where: { sellerId: s.id } });
    await prisma.conversation.deleteMany({ where: { sellerId: s.id } });
    await prisma.facebookAccountOwnership.deleteMany({ where: { connection: { sellerId: s.id } } });
    await prisma.channelConnection.deleteMany({ where: { sellerId: s.id } });
    await prisma.seller.deleteMany({ where: { id: s.id } });
  }
}
const messageEvent = (accountId: string, customerId = "12345678901234567890", mid = "mid-" + uniqueId(), timestamp = Date.now(), text = "Hello") =>
  ({ object: "page", entry: [{ id: accountId, messaging: [{
    sender: { id: customerId }, recipient: { id: accountId }, timestamp, message: { mid, text },
  }] }] });
const response = () => {
  const res: any = { statusCode: 200, cookies: {}, body: null };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.sendStatus = (code: number) => res.status(code);
  res.json = (body: any) => { res.body = body; return res; };
  res.cookie = (key: string, value: string) => { res.cookies[key] = value; return res; };
  res.clearCookie = () => res;
  res.set = () => res;
  res.redirect = (url: string) => { res.location = url; return res; };
  return res;
};
const accepted = async () => ({ data: { success: true } });

dbTest("Facebook webhook HMAC verifies exact raw bytes and rejects missing or malformed signatures", async () => {
  const raw = Buffer.from('{"object":"page"}');
  const signature = "sha256=" + crypto.createHmac("sha256", "test-secret").update(raw).digest("hex");
  assert.equal(webhook.verifyFacebookSignature(raw, signature, "test-secret"), true);
  assert.equal(webhook.verifyFacebookSignature(Buffer.from(raw.toString() + " "), signature, "test-secret"), false);
  assert.equal(webhook.verifyFacebookSignature(raw, signature, undefined), false);
  assert.equal(webhook.verifyFacebookSignature(raw, "sha256=xx", "test-secret"), false);
  const res = response();
  await webhook.receiveFacebookWebhook({ body: messageEvent(uniqueId()), get: () => signature }, res);
  assert.equal(res.statusCode, 403);
});

dbTest("Facebook parsing uses exact account/recipient IDs and preserves large string IDs", async () => {
  const accountId = uniqueId(), event = messageEvent(accountId);
  const parsed = webhook.parseFacebookEvents(event);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].customerId, "12345678901234567890");
  event.entry[0].messaging[0].recipient.id = uniqueId();
  assert.equal(webhook.parseFacebookEvents(event).length, 0);
  assert.equal(webhook.parseFacebookEvents({ ...event, object: "instagram" }).length, 0);
  assert.equal(webhook.parseFacebookEvents(messageEvent(accountId, "12345", "old", Date.now() + 120000)).length, 0);
});

dbTest("Signed Messenger delivery reports safe aggregate diagnostics for accepted, duplicate and unowned messages", async t => {
  const sellerRow = await seller(), c = credential();
  const { logger } = require("../utils/logger");
  const { ENV } = require("../config/env");
  const logs: { message: string; meta: any }[] = [];
  t.mock.method(logger, "info", (message: string, meta: any) => { logs.push({ message, meta }); });
  t.mock.method(logger, "warn", (message: string, meta: any) => { logs.push({ message, meta }); });
  t.mock.method(axios as any, "post", accepted);
  t.mock.method(axios as any, "get", async () => ({ data: { first_name: "Test", last_name: "Customer" } }));
  const privateText = "private-content-never-log";
  const body = messageEvent(c.accountId, undefined, undefined, Date.now(), privateText);
  const send = async (payload: any, valid = true) => {
    const rawBody = Buffer.from(JSON.stringify(payload));
    const signature = "sha256=" + crypto.createHmac("sha256", valid ? ENV.FACEBOOK_APP_SECRET : "wrong-secret").update(rawBody).digest("hex");
    const res = response();
    await webhook.receiveFacebookWebhook({ body: payload, rawBody, get: () => signature, app: { get: () => null } }, res);
    return res.statusCode;
  };
  const lastProcessed = () => logs.filter(x => x.message === "Facebook webhook processed").slice(-1)[0]?.meta;
  try {
    await lifecycle.connectFacebookAccount(sellerRow.id, c);
    assert.equal(await send(body, false), 403);
    assert.equal(logs.slice(-1)[0]?.meta.reason, "signature_mismatch");
    assert.equal(await send(body), 200);
    assert.equal(lastProcessed().parsed, 1);
    assert.equal(lastProcessed().saved, 1);
    assert.equal(await send(body), 200);
    assert.equal(lastProcessed().duplicate, 1);
    assert.equal(lastProcessed().saved, 0);
    assert.equal(await send(messageEvent(uniqueId())), 200);
    assert.equal(lastProcessed().inactiveOrUnknownOwner, 1);
    const unsupported = messageEvent(c.accountId);
    unsupported.entry[0].messaging[0].recipient.id = uniqueId();
    assert.equal(await send(unsupported), 200);
    assert.equal(logs.filter(x => x.message === "Facebook webhook verified").slice(-1)[0]?.meta.invalidIdentity, 1);
    const logged = JSON.stringify(logs);
    assert.ok(!logged.includes(privateText));
    assert.ok(!logged.includes(c.accountId));
    assert.ok(!logged.includes(c.token));
    assert.ok(!logged.includes(body.entry[0].messaging[0].sender.id));
  } finally { await cleanup(sellerRow); }
});

dbTest("OAuth state is session-bound, single-use and never stores the raw state", async t => {
  const s = await seller();
  try {
    const req = { user: { id: 451, sellerId: s.id }, body: { returnTo: "https://evil.test" } };
    const start = response();
    await oauth.startFacebookOAuth(req, start);
    assert.equal(start.statusCode, 200);
    const state = start.cookies.facebook_oauth_state;
    const authorization = new URL(start.body.authorizationUrl);
    assert.equal(authorization.hostname, "www.facebook.com");
    assert.equal(authorization.searchParams.get("state"), state);
    const rows = await prisma.facebookOAuthState.findMany({ where: { sellerId: s.id } });
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].id, state);
    assert.equal(rows[0].returnTo, "settings");
    const bad = response();
    await oauth.facebookCallback({ user: { ...req.user, id: 452 }, query: { state, error: "denied" }, cookies: { facebook_oauth_state: state } }, bad);
    assert.match(bad.location, /invalid_state/);
    assert.equal(await prisma.facebookOAuthState.count({ where: { sellerId: s.id } }), 1);
    const callback = { user: req.user, query: { state, error: "denied" }, cookies: { facebook_oauth_state: state } };
    const first = response(), second = response();
    await Promise.all([oauth.facebookCallback(callback, first), oauth.facebookCallback(callback, second)]);
    assert.equal([first.location, second.location].filter(x => x.includes("authorization_denied")).length, 1);
    assert.equal([first.location, second.location].filter(x => x.includes("invalid_state")).length, 1);
  } finally { await cleanup(s); }
});

dbTest("OAuth exchanges Page credentials, rejects ambiguous selection and validates the Page token", async t => {
  const accountId = "17841400000000000";
  const otherId = "17841400000000001";
  let multiple = false;
  const get = t.mock.method(axios as any, "get", async (url: string, options: any) => {
    if (url.endsWith("/oauth/access_token")) {
      return { data: { access_token: options.params.grant_type ? "long-token" : "short-token" } };
    }
    if (url.endsWith("/me/accounts")) return { data: { data: [
      { id: accountId, access_token: "page-token" },
      ...(multiple ? [{ id: otherId, access_token: "other-token" }] : [])
    ] } };
    if (url.endsWith("/debug_token")) return { data: { data: {
      is_valid: true, app_id: process.env.FACEBOOK_APP_ID, type: "PAGE", profile_id: accountId, expires_at: 0,
      scopes: ["pages_show_list", "pages_manage_metadata", "pages_messaging", "pages_read_engagement"]
    } } };
    assert.equal(options.headers.Authorization, "Bearer page-token");
    return { data: { id: accountId, name: "Hypnate Page" } };
  });
  const result = await api.exchangeFacebookCode("test-code");
  assert.equal(result.accountId, accountId);
  assert.equal(result.token, "page-token");
  assert.equal(result.expiresAt, null);
  assert.equal(get.mock.callCount(), 5);
  multiple = true;
  await assert.rejects(api.exchangeFacebookCode("test-code"), api.FacebookPageSelectionError);
  assert.equal((await api.exchangeFacebookCode("test-code", accountId)).accountId, accountId);
  await assert.rejects(api.exchangeFacebookCode("test-code", "123"), api.FacebookPageSelectionError);
});

dbTest("Facebook first connection reserves one account and encrypts credentials without touching WhatsApp", async t => {
  const s = await seller();
  const c = credential();
  t.mock.method(axios as any, "post", accepted);
  try {
    const wa = await prisma.channelConnection.create({ data: { sellerId: s.id, platform: "WHATSAPP", isActive: true } });
    await lifecycle.connectFacebookAccount(s.id, c);
    const status = await lifecycle.facebookStatus(s.id);
    assert.equal(status.connected, true);
    assert.equal(status.pageName, "fb_test");
    assert.equal(Object.prototype.hasOwnProperty.call(status, "accessToken"), false);
    const row = await prisma.channelConnection.findUnique({ where: { sellerId_platform: { sellerId: s.id, platform: "FACEBOOK" } } });
    assert.notEqual(row.accessToken, c.token);
    assert.equal(cryptoService.decrypt(row.accessToken), c.token);
    assert.deepEqual(await prisma.channelConnection.findUnique({ where: { id: wa.id } }), wa);
  } finally { await cleanup(s); }
});

dbTest("Facebook simultaneous claims allow only one seller and reject replacement by another account", async t => {
  const a = await seller(), b = await seller();
  const c = credential();
  const post = t.mock.method(axios as any, "post", accepted);
  try {
    const results = await Promise.allSettled([lifecycle.connectFacebookAccount(a.id, c), lifecycle.connectFacebookAccount(b.id, c)]);
    assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
    assert.equal(post.mock.callCount(), 1);
    const owner = await prisma.facebookAccountOwnership.findUnique({ where: { accountId: c.accountId }, include: { connection: true } });
    assert.ok(owner);
    await assert.rejects(lifecycle.connectFacebookAccount(owner.connection.sellerId, credential()), lifecycle.FacebookConflict);
    assert.equal(post.mock.callCount(), 1);
  } finally { await cleanup(a, b); }
});

dbTest("Subscription failure leaves a durable inactive reservation; reconnect uses the same connection", async t => {
  const s = await seller(), c = credential();
  let succeed = false;
  t.mock.method(axios as any, "post", async () => { if (!succeed) throw new Error("simulated failure"); return accepted(); });
  try {
    await assert.rejects(lifecycle.connectFacebookAccount(s.id, c));
    const row = await prisma.facebookAccountOwnership.findUnique({ where: { accountId: c.accountId }, include: { connection: true } });
    assert.equal(row.connection.isActive, false);
    assert.equal(row.webhookState, "PENDING");
    succeed = true;
    await lifecycle.connectFacebookAccount(s.id, { ...c, token: "new-token" });
    const updated = await prisma.facebookAccountOwnership.findUnique({ where: { accountId: c.accountId }, include: { connection: true } });
    assert.equal(updated.connectionId, row.connectionId);
    assert.equal(updated.connection.isActive, true);
    assert.equal(cryptoService.decrypt(updated.connection.accessToken), "new-token");
  } finally { await cleanup(s); }
});

dbTest("Disconnect failure durably disables inbound processing; confirmed retry retains reservation", async t => {
  const s = await seller(), c = credential();
  let succeed = false;
  t.mock.method(axios as any, "post", accepted);
  t.mock.method(axios as any, "delete", async () => { if (!succeed) throw new Error("network timeout"); return accepted(); });
  try {
    await lifecycle.connectFacebookAccount(s.id, c);
    assert.equal(await lifecycle.disconnectFacebook(s.id), false);
    assert.equal((await lifecycle.facebookStatus(s.id)).connected, false);
    assert.equal(await webhook.persistFacebookEvent(webhook.parseFacebookEvents(messageEvent(c.accountId))[0]), null);
    succeed = true;
    assert.equal(await lifecycle.disconnectFacebook(s.id), true);
    const status = await lifecycle.facebookStatus(s.id);
    assert.equal(status.reserved, true);
    assert.equal(status.needsAttention, false);
    assert.equal(status.webhookState, "DISCONNECTED");
  } finally { await cleanup(s); }
});

dbTest("Inbound Facebook messages deduplicate concurrently and are isolated to the verified owner", async t => {
  const s = await seller(), stranger = await seller(), c = credential();
  t.mock.method(axios as any, "post", accepted);
  t.mock.method(axios as any, "get", async () => ({ data: { first_name: "Test", last_name: "customer" } }));
  try {
    await lifecycle.connectFacebookAccount(s.id, c);
    const event = webhook.parseFacebookEvents(messageEvent(c.accountId))[0];
    const results = await Promise.all([webhook.persistFacebookEvent(event), webhook.persistFacebookEvent(event)]);
    assert.equal(results.filter(Boolean).length, 1);
    const row = await prisma.conversation.findFirst({ where: { sellerId: s.id, platform: "FACEBOOK" } });
    assert.equal(row.externalThreadId, c.accountId);
    assert.equal(row.unreadCount, 1);
    assert.equal(await prisma.message.count({ where: { conversationId: row.id } }), 1);
    assert.equal(await prisma.$transaction((tx: any) => access.resolveConversationAccess(tx, row.id, stranger.id)), null);
    assert.ok(await prisma.$transaction((tx: any) => access.resolveConversationAccess(tx, row.id, s.id)));
    assert.equal(await webhook.persistFacebookEvent({ ...event, accountId: uniqueId() }), null);
  } finally { await cleanup(s, stranger); }
});

dbTest("Text sends persist confirmed provider IDs, deduplicate echoes, and reject expired reply windows", async t => {
  const s = await seller(), c = credential();
  const customer = "12345678901234567890";
  const outboundMid = "sent-id-" + uniqueId();
  const post = t.mock.method(axios as any, "post", async (url: string, body: any) => {
    if (url.endsWith("/subscribed_apps")) return accepted();
    assert.equal(url.endsWith("/" + c.accountId + "/messages"), true);
    assert.deepEqual(body, { recipient: { id: customer }, messaging_type: "RESPONSE", message: { text: "Reply" } });
    return { data: { message_id: outboundMid, recipient_id: customer } };
  });
  t.mock.method(axios as any, "get", async () => ({ data: { first_name: "Test", last_name: "customer" } }));
  try {
    await lifecycle.connectFacebookAccount(s.id, c);
    const incoming = await webhook.persistFacebookEvent(webhook.parseFacebookEvents(messageEvent(c.accountId, customer))[0]);
    const sent = await messaging.sendFacebookConversationText(s.id, incoming.conversationId, "Reply");
    assert.equal(sent.externalMessageId, outboundMid);
    assert.equal(sent.status, "SENT");
    assert.equal(await webhook.persistFacebookEvent({ accountId: c.accountId, customerId: customer, mid: outboundMid, text: "Reply", timestamp: new Date(), type: "text", echo: true }), null);
    await prisma.message.update({ where: { id: incoming.id }, data: { createdAt: new Date(Date.now() - 25 * 3600000) } });
    await assert.rejects(messaging.sendFacebookConversationText(s.id, incoming.conversationId, "Reply"), (e: any) => e.status === 409);
    assert.equal(post.mock.callCount(), 2);
  } finally { await cleanup(s); }
});

dbTest("Provider failures never record successful outbound messages, and downgraded sellers cannot send", async t => {
  const s = await seller(), c = credential();
  const post = t.mock.method(axios as any, "post", async (url: string) => {
    if (url.endsWith("/subscribed_apps")) return accepted();
    throw new Error("simulated token-sensitive Axios failure");
  });
  t.mock.method(axios as any, "get", async () => ({ data: { first_name: "Test", last_name: "customer" } }));
  try {
    await lifecycle.connectFacebookAccount(s.id, c);
    const incoming = await webhook.persistFacebookEvent(webhook.parseFacebookEvents(messageEvent(c.accountId))[0]);
    await assert.rejects(messaging.sendFacebookConversationText(s.id, incoming.conversationId, "Reply"), (e: any) => e.status === 502);
    assert.equal(await prisma.message.count({ where: { conversationId: incoming.conversationId, direction: "OUTBOUND" } }), 0);
    await prisma.seller.update({ where: { id: s.id }, data: { trialPlan: "starter" } });
    await assert.rejects(messaging.sendFacebookConversationText(s.id, incoming.conversationId, "Reply"), (e: any) => e.status === 403);
    assert.equal(post.mock.callCount(), 2);
  } finally { await cleanup(s); }
});

dbTest("Facebook authorization fails closed for legacy rows and revoked shares; realtime is tenant-scoped", async t => {
  const s = await seller(), recipient = await seller(), stranger = await seller(), c = credential();
  t.mock.method(axios as any, "post", accepted);
  t.mock.method(axios as any, "get", async () => ({ data: { first_name: "Test", last_name: "customer" } }));
  try {
    const legacy = await prisma.conversation.create({ data: { sellerId: stranger.id, platform: "FACEBOOK",
      customerName: "Unverified", externalUserId: "111", externalThreadId: c.accountId } });
    assert.equal(await prisma.$transaction((tx: any) => access.resolveConversationAccess(tx, legacy.id, stranger.id)), null);
    await lifecycle.connectFacebookAccount(s.id, c);
    const incoming = await webhook.persistFacebookEvent(webhook.parseFacebookEvents(messageEvent(c.accountId))[0]);
    const share = await prisma.conversationShare.create({ data: { conversationId: incoming.conversationId, ownerSellerId: s.id, sharedWithSellerId: recipient.id, isActive: true } });
    assert.equal((await prisma.$transaction((tx: any) => access.resolveConversationAccess(tx, incoming.conversationId, recipient.id))).accessType, "SHARED");
    const events: number[] = [];
    const sockets = [s, recipient, stranger].map(x => ({ data: { sellerId: x.id }, emit: () => events.push(x.id) }));
    const io = { in: () => ({ fetchSockets: async () => sockets, emit: () => {} }) };
    const realtime = require("./conversationRealtime.service");
    assert.equal(await realtime.emitAuthorizedConversationEvents(io, incoming.conversationId, [{ event: "new_message", payload: incoming }]), s.id);
    assert.deepEqual(events, [s.id, recipient.id]);
    await prisma.conversationShare.update({ where: { id: share.id }, data: { isActive: false } });
    assert.equal(await prisma.$transaction((tx: any) => access.resolveConversationAccess(tx, incoming.conversationId, recipient.id)), null);
    events.length = 0;
    await realtime.emitAuthorizedConversationEvents(io, incoming.conversationId, [{ event: "new_message", payload: incoming }]);
    assert.deepEqual(events, [s.id]);
    await prisma.conversationShare.delete({ where: { id: share.id } });
  } finally {
    await prisma.conversationShare.deleteMany({ where: { ownerSellerId: s.id } });
    await cleanup(s, recipient, stranger);
  }
});

dbTest("Facebook disconnect waits for in-flight registration and finishes disabled", async t => {
  const s = await seller(), c = credential();
  let entered!: () => void, release!: () => void;
  const subscribing = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(axios as any, "post", async () => { entered(); await gate; return accepted(); });
  t.mock.method(axios as any, "delete", accepted);
  try {
    const connect = lifecycle.connectFacebookAccount(s.id, c);
    await Promise.race([subscribing, connect.then(() => { throw new Error("registration did not wait"); })]);
    const disconnect = lifecycle.disconnectFacebook(s.id);
    await new Promise(resolve => setTimeout(resolve, 50));
    release();
    await connect;
    assert.equal(await disconnect, true);
    assert.equal((await lifecycle.facebookStatus(s.id)).webhookState, "DISCONNECTED");
  } finally { release(); await cleanup(s); }
});

dbTest("Facebook revalidation checks Page identity and verifies credentials", async t => {
  const s = await seller(), c = credential();
  t.mock.method(axios as any, "post", accepted);
  t.mock.method(axios as any, "get", async (url: string) => url.endsWith("/debug_token")
    ? { data: { data: { is_valid: true, app_id: process.env.FACEBOOK_APP_ID, type: "PAGE", profile_id: c.accountId, expires_at: 0,
        scopes: ["pages_show_list", "pages_manage_metadata", "pages_messaging", "pages_read_engagement"] } } }
    : { data: { id: c.accountId, name: "Renamed Page" } });
  try {
    await lifecycle.connectFacebookAccount(s.id, c);
    await lifecycle.validateFacebook(s.id);
    const owner = await prisma.facebookAccountOwnership.findUnique({ where: { accountId: c.accountId }, include: { connection: true } });
    assert.equal(cryptoService.decrypt(owner.connection.accessToken), c.token);
    assert.equal(owner.tokenExpiresAt, null);
    assert.equal(owner.pageName, "Renamed Page");
  } finally { await cleanup(s); }
});

dbTest("Facebook sender identity is scoped to the inbound sender; placeholder is repaired after a temporary profile failure", async t => {
  const s = await seller(), c = credential(), customer = "12345678901234567890";
  t.mock.method(axios as any, "post", accepted);
  let fail = true;
  const get = t.mock.method(axios as any, "get", async (url: string, options: any) => {
    assert.ok(url.endsWith("/" + customer));
    assert.equal(options.headers.Authorization, "Bearer " + c.token);
    assert.deepEqual(options.params, { fields: "first_name,last_name" });
    if (fail) throw new Error("profile temporarily unavailable");
    return { data: { first_name: "Actual", last_name: "Customer" } };
  });
  try {
    await lifecycle.connectFacebookAccount(s.id, c);
    const first = await webhook.persistFacebookEvent(webhook.parseFacebookEvents(messageEvent(c.accountId, customer))[0]);
    assert.equal((await prisma.conversation.findUnique({ where: { id: first.conversationId } })).customerName, "Facebook customer");
    fail = false;
    const event = webhook.parseFacebookEvents(messageEvent(c.accountId, customer))[0];
    await webhook.persistFacebookEvent(event);
    assert.equal((await prisma.conversation.findUnique({ where: { id: first.conversationId } })).customerName, "Actual Customer");
    assert.equal(await webhook.persistFacebookEvent(event), null);
    await webhook.persistFacebookEvent(webhook.parseFacebookEvents(messageEvent(c.accountId, customer))[0]);
    assert.equal(get.mock.callCount(), 2);
  } finally { await cleanup(s); }
});

dbTest("Facebook inbound image/video references are encrypted and scoped to the original account", async t => {
  const s = await seller(), c = credential();
  t.mock.method(axios as any, "post", accepted);
  const storage = require("./chatMediaStorage.service");
  const archive = require("./chatAttachment.service");
  const savedBytes = t.mock.method(storage, "storePrivateChatMedia", async () => {});
  let downloadKind = "image";
  const get = t.mock.method(axios as any, "get", async (url: string, options: any) => {
    if (!url.startsWith("https://lookaside.fbsbx.com/")) return { data: { first_name: "Customer", last_name: "Name" } };
    assert.equal(options.headers, undefined);
    assert.equal(options.maxRedirects, 0);
    return { data: downloadKind === "video" ? Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex") : Buffer.from([255,216,255,1]) };
  });
  try {
    await lifecycle.connectFacebookAccount(s.id, c);
    for (const kind of ["image", "video"]) {
      const body = messageEvent(c.accountId);
      const url = "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123";
      const raw: any = body.entry[0].messaging[0].message;
      delete raw.text;
      raw.attachments = [{ type: kind, payload: { url } }];
      const event = webhook.parseFacebookEvents(body)[0];
      const saved = await webhook.persistFacebookEvent(event);
      const job = await prisma.messageAttachment.findUnique({ where: { messageId: saved.id } });
      assert.equal(saved.type, kind);
      assert.equal(saved.metadata.chatAttachment.kind, kind);
      assert.ok(!JSON.stringify(saved).includes(url));
      assert.equal(job.platform, "FACEBOOK");
      assert.equal(job.sourceSellerId, s.id);
      assert.equal(job.sourceThreadId, c.accountId);
      assert.equal(job.status, "PENDING");
      assert.notEqual(job.providerFileId, url);
      assert.equal(cryptoService.decrypt(job.providerFileId), url);
      downloadKind = kind;
      const archived = await archive.archiveChatAttachment(job);
      assert.equal(archived.mimeType, kind === "video" ? "video/mp4" : "image/jpeg");
      assert.ok(archived.storageKey.startsWith("hypnate-private-chat/"));
      await assert.rejects(archive.archiveChatAttachment({ ...job, sourceSellerId: -1 }));
      assert.equal((await prisma.conversation.findUnique({ where: { id: saved.conversationId } })).customerName, "Customer Name");
    }
    assert.equal(savedBytes.mock.callCount(), 2);
    assert.equal(get.mock.callCount(), 3);
  } finally { await cleanup(s); }
});

dbTest("Facebook media API uses a single attachment and RESPONSE, and never retries", async t => {
  const accountId = uniqueId(), customer = "12345678901234567890";
  const post = t.mock.method(axios as any, "post", async (url: string, body: any, options: any) => {
    assert.equal(url.endsWith("/" + accountId + "/messages"), true);
    assert.equal(body.messaging_type, "RESPONSE");
    assert.equal(body.recipient.id, customer);
    assert.ok(["image", "video"].includes(body.message.attachment.type));
    assert.equal(body.message.attachment.payload.url, "https://media.example.test/signed");
    assert.equal(options.headers.Authorization, "Bearer page-token");
    return { data: { recipient_id: customer, message_id: "confirmed" } };
  });
  for (const kind of ["image", "video"]) {
    assert.equal(await api.sendFacebookMedia(accountId, customer, "page-token", kind, "https://media.example.test/signed"), "confirmed");
  }
  assert.equal(post.mock.callCount(), 2);
});

dbTest("Facebook media controller sends private image/video capabilities and rejects captions, unauthorized sellers and expired windows", async t => {
  const s = await seller(), stranger = await seller(), c = credential();
  const customer = "12345678901234567890";
  const storage = require("./chatMediaStorage.service");
  const delivery = require("./instagramMediaDelivery.service");
  const config = require("../config/env").ENV;
  const originalBase = config.WEBHOOK_BASE_URL;
  const originalMediaBase = config.INSTAGRAM_MEDIA_BASE_URL;
  config.WEBHOOK_BASE_URL = "https://api.example.test";
  // Force the dedicated media origin, even when tests run off Render.
  config.INSTAGRAM_MEDIA_BASE_URL = "https://media.example.test";
  const controller = require("../controllers/sendChatMedia.controller");
  const uploaded = t.mock.method(storage, "storePrivateChatMedia", async () => {});
  let preflightFails = false;
  let preflightCount = 0;
  t.mock.method(axios as any, "get", async (url: string, options: any) => {
    if (!url.startsWith("https://media.example.test/")) return { data: { name: "Customer" } };
    preflightCount++;
    assert.equal(options.maxRedirects, 0);
    const link = new URL(url);
    const [expiry, signature, file] = link.pathname.split("/").slice(-3);
    assert.equal(link.search, "");
    assert.equal(delivery.verifyInstagramMediaDelivery(file, expiry, signature), true);
    if (preflightFails) return { status: 200, headers: { "content-type": "text/html" }, data: Buffer.from("proxy challenge") };
    const video = link.pathname.endsWith(".mp4");
    const png = link.pathname.endsWith(".png");
    return { status: 200, headers: { "content-type": video ? "video/mp4" : png ? "image/png" : "image/jpeg" }, data: video ? Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex") : png ? Buffer.from("89504e470d0a1a0a00000000", "hex") : Buffer.from([255,216,255,1]) };
  });
  let providerRejects = false;
  let deliveryCalls = 0;
  const post = t.mock.method(axios as any, "post", async (url: string, body: any, options: any) => {
    if (url.endsWith("/subscribed_apps")) return accepted();
    assert.ok(url.endsWith("/" + c.accountId + "/messages"));
    assert.equal(body.recipient.id, customer);
    assert.equal(body.messaging_type, "RESPONSE");
    assert.equal(body.message.attachments, undefined);
    const media = body.message.attachment;
    assert.ok(["image", "video"].includes(media.type));
    const link = new URL(media.payload.url);
    assert.equal(link.origin, "https://media.example.test");
    assert.equal(media.type, link.pathname.endsWith(".mp4") ? "video" : "image");
    const [expiry, signature, file] = link.pathname.split("/").slice(-3);
    assert.equal(link.search, "");
    assert.equal(delivery.verifyInstagramMediaDelivery(file, expiry, signature), true);
    assert.equal(options.timeout, 30000);
    deliveryCalls++;
    if (providerRejects) throw { isAxiosError: true, response: { status: 400, data: { error: { code: 100, error_subcode: 2018007, message: "private-provider-url-and-token" } } } };
    return { data: { recipient_id: customer, message_id: "media-" + deliveryCalls } };
  });
  try {
    await lifecycle.connectFacebookAccount(s.id, c);
    const incoming = await webhook.persistFacebookEvent(webhook.parseFacebookEvents(messageEvent(c.accountId, customer))[0]);
    const send = async (sellerId: number, mimeType = "image/jpeg", caption = "") => {
      const bytes = mimeType === "video/mp4" ? Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex") : mimeType === "image/png" ? Buffer.from("89504e470d0a1a0a00000000", "hex") : Buffer.from([255,216,255,1]);
      const res = response();
      await controller.sendConversationMedia({
        user: { sellerId }, params: { id: String(incoming.conversationId) }, body: { caption },
        file: { buffer: bytes, originalname: mimeType === "video/mp4" ? "video.mp4" : mimeType === "image/png" ? "image.png" : "image.jpg", mimetype: mimeType },
        app: { get: () => null },
      }, res);
      return res;
    };
    assert.equal((await send(stranger.id)).statusCode, 404);
    assert.equal((await send(s.id, "image/jpeg", "caption")).statusCode, 400);
    preflightFails = true;
    const blocked = await send(s.id);
    assert.equal(blocked.statusCode, 503);
    assert.match(blocked.body.message, /No message was sent/);
    assert.equal(deliveryCalls, 0);
    preflightFails = false;
    providerRejects = true;
    const rejected = await send(s.id, "image/png");
    assert.equal(rejected.statusCode, 502);
    assert.match(rejected.body.message, /Media delivery could not be confirmed/);
    assert.ok(!rejected.body.message.includes("private-provider-url-and-token"));
    assert.equal(await prisma.message.count({ where: { conversationId: incoming.conversationId, direction: "OUTBOUND" } }), 0);
    providerRejects = false;
    for (const mimeType of ["image/jpeg", "image/png", "video/mp4"]) {
      const res = await send(s.id, mimeType);
      assert.equal(res.statusCode, 200);
      const job = await prisma.messageAttachment.findUnique({ where: { messageId: res.body.id } });
      assert.equal(job.status, "READY");
      assert.equal(job.mimeType, mimeType);
      assert.equal(job.sourceSellerId, s.id);
      assert.ok(job.storageKey.startsWith("hypnate-private-chat/"));
      assert.ok(!JSON.stringify(res.body).includes("media.example.test"));
    }
    await prisma.message.update({ where: { id: incoming.id }, data: { createdAt: new Date(Date.now() - 25 * 3600000) } });
    assert.equal((await send(s.id)).statusCode, 409);
    assert.equal(uploaded.mock.callCount(), 5);
    assert.equal(preflightCount, 5);
    assert.equal(post.mock.callCount(), 5);
  } finally {
    config.WEBHOOK_BASE_URL = originalBase;
    config.INSTAGRAM_MEDIA_BASE_URL = originalMediaBase;
    await cleanup(s, stranger);
  }
});

after(async () => { if (prisma) await prisma.$disconnect(); });

import crypto from "crypto";
import prisma from "../prisma/client";
import { encrypt, decrypt } from "./crypto.service";
import { lockInstagramAccount, lockInstagramSeller, resolveInstagramOwner } from "./instagramOwnership.service";
import { exchangeInstagramCode, instagramProfile, refreshInstagramToken, subscribeInstagram, unsubscribeInstagram } from "./instagramApi.service";

export const INSTAGRAM_TX = { maxWait: 10000, timeout: 45000 };
export class InstagramConflict extends Error {
  constructor() { super("Instagram account already reserved or existing identity cannot be verified"); }
}

type Credential = Awaited<ReturnType<typeof exchangeInstagramCode>>;

// Reserve before creating the external side effect. If registration fails or
// times out, the same verified account remains reserved and retryable.
export async function connectInstagramAccount(sellerId: number, credential: Credential) {
  const { accountId, username, token, expiresAt } = credential;
  const encrypted = encrypt(token);
  const generation = crypto.randomUUID();
  const connectionId = await prisma.$transaction(async tx => {
    await lockInstagramSeller(tx, sellerId);
    await lockInstagramAccount(tx, accountId);
    const claimed = await tx.instagramAccountOwnership.findUnique({
      where: { accountId }, include: { connection: true },
    });
    if (claimed && (claimed.connection.sellerId !== sellerId || claimed.connection.platform !== "INSTAGRAM" ||
        claimed.connection.externalAccountId !== accountId)) throw new InstagramConflict();
    const existing = await tx.channelConnection.findUnique({
      where: { sellerId_platform: { sellerId, platform: "INSTAGRAM" } },
      include: { instagramOwnership: true },
    });
    if (existing?.instagramOwnership && existing.instagramOwnership.accountId !== accountId) throw new InstagramConflict();
    if (!existing?.instagramOwnership) {
      // Legacy/unverified rows are not evidence of ownership. Never overwrite
      // populated credentials or bind an account to ambiguous chat history.
      if (existing?.accessToken || existing?.externalAccountId ||
          await tx.conversation.count({ where: { sellerId, platform: "INSTAGRAM" } })) {
        throw new InstagramConflict();
      }
    }
    const data = { accessToken: encrypted, externalAccountId: accountId, name: username, isActive: false };
    const connection = existing
      ? await tx.channelConnection.update({ where: { id: existing.id }, data })
      : await tx.channelConnection.create({ data: { ...data, sellerId, platform: "INSTAGRAM" } });
    await tx.instagramAccountOwnership.upsert({
      where: { accountId },
      create: { accountId, connectionId: connection.id, username, tokenExpiresAt: expiresAt, generation, webhookState: "PENDING" },
      update: { username, tokenExpiresAt: expiresAt, generation, webhookState: "PENDING" },
    });
    return connection.id;
  }, INSTAGRAM_TX);

  await prisma.$transaction(async tx => {
    await lockInstagramSeller(tx, sellerId);
    await lockInstagramAccount(tx, accountId);
    const current = await resolveInstagramOwner(tx, accountId, false);
    if (!current || current.connection.id !== connectionId || current.connection.sellerId !== sellerId ||
        current.generation !== generation || current.connection.accessToken !== encrypted) throw new InstagramConflict();
    await subscribeInstagram(accountId, token);
    await tx.instagramAccountOwnership.update({ where: { accountId }, data: { webhookState: "ACTIVE" } });
    await tx.channelConnection.update({ where: { id: connectionId }, data: { isActive: true } });
  }, INSTAGRAM_TX);
}

// Never return encrypted credentials or raw provider data.
export async function instagramStatus(sellerId: number) {
  const connection = await prisma.channelConnection.findUnique({
    where: { sellerId_platform: { sellerId, platform: "INSTAGRAM" } },
    include: { instagramOwnership: true },
  });
  const owner = connection?.instagramOwnership;
  const verified = !!owner && owner.accountId === connection?.externalAccountId;
  const connected = verified && !!connection?.isActive && !!connection?.accessToken &&
    owner!.tokenExpiresAt.getTime() > Date.now() && owner!.webhookState === "ACTIVE";
  return {
    connected, reserved: !!connection, accountId: verified ? owner!.accountId : null,
    username: verified ? owner!.username : null,
    tokenExpiresAt: verified ? owner!.tokenExpiresAt : null,
    needsAttention: !!connection && !connected && owner?.webhookState !== "DISCONNECTED",
    webhookState: owner?.webhookState ?? null,
  };
}

export async function validateInstagram(sellerId: number) {
  return prisma.$transaction(async tx => {
    await lockInstagramSeller(tx, sellerId);
    const connection = await tx.channelConnection.findUnique({
      where: { sellerId_platform: { sellerId, platform: "INSTAGRAM" } },
      include: { instagramOwnership: true },
    });
    if (!connection?.instagramOwnership || !connection.isActive || !connection.accessToken) throw new InstagramConflict();
    const accountId = connection.instagramOwnership.accountId;
    await lockInstagramAccount(tx, accountId);
    const owner = await resolveInstagramOwner(tx, accountId);
    if (!owner || owner.connection.sellerId !== sellerId ||
        owner.tokenExpiresAt.getTime() <= Date.now()) throw new InstagramConflict();
    let token = decrypt(owner.connection.accessToken!);
    let expiresAt = owner.tokenExpiresAt;
    const profile = await instagramProfile(token);
    if (profile.accountId !== accountId) throw new InstagramConflict();
    // Long-lived tokens can be refreshed after at least 24 hours. Refresh
    // only within the final 7 days, never attempt to refresh an expired token.
    if (expiresAt.getTime() - Date.now() < 7 * 86400000) {
      const refreshed = await refreshInstagramToken(token);
      const verified = await instagramProfile(refreshed.token);
      if (verified.accountId !== accountId) throw new InstagramConflict();
      token = refreshed.token;
      expiresAt = refreshed.expiresAt;
    }
    await subscribeInstagram(accountId, token);
    await tx.instagramAccountOwnership.update({ where: { accountId }, data: { username: profile.username, tokenExpiresAt: expiresAt } });
    await tx.channelConnection.update({ where: { id: connection.id }, data: { name: profile.username, accessToken: encrypt(token) } });
  }, { maxWait: 10000, timeout: 60000 });
}

export async function disconnectInstagram(sellerId: number) {
  const disabled = await prisma.$transaction(async tx => {
    await lockInstagramSeller(tx, sellerId);
    const connection = await tx.channelConnection.findUnique({
      where: { sellerId_platform: { sellerId, platform: "INSTAGRAM" } },
      include: { instagramOwnership: true },
    });
    if (!connection) return null;
    if (connection.instagramOwnership?.webhookState === "DISCONNECTED" && !connection.isActive) return null;
    if (!connection.instagramOwnership) {
      await tx.channelConnection.update({ where: { id: connection.id }, data: { isActive: false } });
      return { id: connection.id, accountId: null, generation: null };
    }
    const accountId = connection.instagramOwnership.accountId;
    await lockInstagramAccount(tx, accountId);
    // First disable durably. A later timeout must not leave it active.
    await tx.channelConnection.update({ where: { id: connection.id }, data: { isActive: false } });
    const generation = crypto.randomUUID();
    await tx.instagramAccountOwnership.update({ where: { accountId }, data: { generation, webhookState: "DISCONNECT_PENDING" } });
    return { id: connection.id, accountId, generation };
  }, INSTAGRAM_TX);
  if (!disabled) return true;
  if (!disabled.accountId) return false;
  const accountId = disabled.accountId;
  return prisma.$transaction(async tx => {
    await lockInstagramSeller(tx, sellerId);
    await lockInstagramAccount(tx, accountId);
    const owner = await resolveInstagramOwner(tx, accountId, false);
    // A reconnect may have happened between the two transactions. Do not
    // unsubscribe a newly active account.
    if (!owner || owner.connection.id !== disabled.id || owner.connection.sellerId !== sellerId ||
        owner.generation !== disabled.generation || owner.connection.isActive || !owner.connection.accessToken) return false;
    try {
      await unsubscribeInstagram(accountId, decrypt(owner.connection.accessToken));
      await tx.instagramAccountOwnership.update({ where: { accountId }, data: { webhookState: "DISCONNECTED" } });
      return true;
    } catch { return false; }
  }, INSTAGRAM_TX);
}

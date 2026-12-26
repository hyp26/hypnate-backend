import crypto from "crypto";
import prisma from "../prisma/client";
import { encrypt, decrypt } from "./crypto.service";
import { lockFacebookAccount, lockFacebookSeller, resolveFacebookOwner } from "./facebookOwnership.service";
import { exchangeFacebookCode, facebookProfile, verifyFacebookPageToken, subscribeFacebook, unsubscribeFacebook } from "./facebookApi.service";

export const FACEBOOK_TX = { maxWait: 10000, timeout: 45000 };
export class FacebookConflict extends Error {
  constructor() { super("Facebook account already reserved or existing identity cannot be verified"); }
}

type Credential = Awaited<ReturnType<typeof exchangeFacebookCode>>;

// Reserve before creating the external side effect. If registration fails or
// times out, the same verified account remains reserved and retryable.
export async function connectFacebookAccount(sellerId: number, credential: Credential) {
  const { accountId, pageName, token, expiresAt } = credential;
  const encrypted = encrypt(token);
  const generation = crypto.randomUUID();
  const connectionId = await prisma.$transaction(async tx => {
    await lockFacebookSeller(tx, sellerId);
    await lockFacebookAccount(tx, accountId);
    const claimed = await tx.facebookAccountOwnership.findUnique({
      where: { accountId }, include: { connection: true },
    });
    if (claimed && (claimed.connection.sellerId !== sellerId || claimed.connection.platform !== "FACEBOOK" ||
        claimed.connection.externalAccountId !== accountId)) throw new FacebookConflict();
    const existing = await tx.channelConnection.findUnique({
      where: { sellerId_platform: { sellerId, platform: "FACEBOOK" } },
      include: { facebookOwnership: true },
    });
    if (existing?.facebookOwnership && existing.facebookOwnership.accountId !== accountId) throw new FacebookConflict();
    if (!existing?.facebookOwnership) {
      // Legacy/unverified rows are not evidence of ownership. Never overwrite
      // populated credentials or bind an account to ambiguous chat history.
      if (existing?.accessToken || existing?.externalAccountId ||
          await tx.conversation.count({ where: { sellerId, platform: "FACEBOOK" } })) {
        throw new FacebookConflict();
      }
    }
    const data = { accessToken: encrypted, externalAccountId: accountId, name: pageName, isActive: false };
    const connection = existing
      ? await tx.channelConnection.update({ where: { id: existing.id }, data })
      : await tx.channelConnection.create({ data: { ...data, sellerId, platform: "FACEBOOK" } });
    await tx.facebookAccountOwnership.upsert({
      where: { accountId },
      create: { accountId, connectionId: connection.id, pageName, tokenExpiresAt: expiresAt, generation, webhookState: "PENDING" },
      update: { pageName, tokenExpiresAt: expiresAt, generation, webhookState: "PENDING" },
    });
    return connection.id;
  }, FACEBOOK_TX);

  await prisma.$transaction(async tx => {
    await lockFacebookSeller(tx, sellerId);
    await lockFacebookAccount(tx, accountId);
    const current = await resolveFacebookOwner(tx, accountId, false);
    if (!current || current.connection.id !== connectionId || current.connection.sellerId !== sellerId ||
        current.generation !== generation || current.connection.accessToken !== encrypted) throw new FacebookConflict();
    await subscribeFacebook(accountId, token);
    await tx.facebookAccountOwnership.update({ where: { accountId }, data: { webhookState: "ACTIVE" } });
    await tx.channelConnection.update({ where: { id: connectionId }, data: { isActive: true } });
  }, FACEBOOK_TX);
}

// Never return encrypted credentials or raw provider data.
export async function facebookStatus(sellerId: number) {
  const connection = await prisma.channelConnection.findUnique({
    where: { sellerId_platform: { sellerId, platform: "FACEBOOK" } },
    include: { facebookOwnership: true },
  });
  const owner = connection?.facebookOwnership;
  const verified = !!owner && owner.accountId === connection?.externalAccountId;
  const connected = verified && !!connection?.isActive && !!connection?.accessToken &&
    (!owner!.tokenExpiresAt || owner!.tokenExpiresAt.getTime() > Date.now()) && owner!.webhookState === "ACTIVE";
  return {
    connected, reserved: !!connection, accountId: verified ? owner!.accountId : null,
    pageName: verified ? owner!.pageName : null,
    tokenExpiresAt: verified ? owner!.tokenExpiresAt : null,
    needsAttention: !!connection && !connected && owner?.webhookState !== "DISCONNECTED",
    webhookState: owner?.webhookState ?? null,
  };
}

export async function validateFacebook(sellerId: number) {
  return prisma.$transaction(async tx => {
    await lockFacebookSeller(tx, sellerId);
    const connection = await tx.channelConnection.findUnique({
      where: { sellerId_platform: { sellerId, platform: "FACEBOOK" } },
      include: { facebookOwnership: true },
    });
    if (!connection?.facebookOwnership || !connection.isActive || !connection.accessToken) throw new FacebookConflict();
    const accountId = connection.facebookOwnership.accountId;
    await lockFacebookAccount(tx, accountId);
    const owner = await resolveFacebookOwner(tx, accountId);
    if (!owner || owner.connection.sellerId !== sellerId ||
        (owner.tokenExpiresAt !== null && owner.tokenExpiresAt.getTime() <= Date.now())) throw new FacebookConflict();
    const token = decrypt(owner.connection.accessToken!);
    const profile = await facebookProfile(token);
    if (profile.accountId !== accountId) throw new FacebookConflict();
    const expiresAt = await verifyFacebookPageToken(token, accountId);
    await subscribeFacebook(accountId, token);
    await tx.facebookAccountOwnership.update({ where: { accountId }, data: { pageName: profile.pageName, tokenExpiresAt: expiresAt } });
    await tx.channelConnection.update({ where: { id: connection.id }, data: { name: profile.pageName, accessToken: encrypt(token) } });
  }, { maxWait: 10000, timeout: 60000 });
}

export async function disconnectFacebook(sellerId: number) {
  const disabled = await prisma.$transaction(async tx => {
    await lockFacebookSeller(tx, sellerId);
    const connection = await tx.channelConnection.findUnique({
      where: { sellerId_platform: { sellerId, platform: "FACEBOOK" } },
      include: { facebookOwnership: true },
    });
    if (!connection) return null;
    if (connection.facebookOwnership?.webhookState === "DISCONNECTED" && !connection.isActive) return null;
    if (!connection.facebookOwnership) {
      await tx.channelConnection.update({ where: { id: connection.id }, data: { isActive: false } });
      return { id: connection.id, accountId: null, generation: null };
    }
    const accountId = connection.facebookOwnership.accountId;
    await lockFacebookAccount(tx, accountId);
    // First disable durably. A later timeout must not leave it active.
    await tx.channelConnection.update({ where: { id: connection.id }, data: { isActive: false } });
    const generation = crypto.randomUUID();
    await tx.facebookAccountOwnership.update({ where: { accountId }, data: { generation, webhookState: "DISCONNECT_PENDING" } });
    return { id: connection.id, accountId, generation };
  }, FACEBOOK_TX);
  if (!disabled) return true;
  if (!disabled.accountId) return false;
  const accountId = disabled.accountId;
  return prisma.$transaction(async tx => {
    await lockFacebookSeller(tx, sellerId);
    await lockFacebookAccount(tx, accountId);
    const owner = await resolveFacebookOwner(tx, accountId, false);
    // A reconnect may have happened between the two transactions. Do not
    // unsubscribe a newly active account.
    if (!owner || owner.connection.id !== disabled.id || owner.connection.sellerId !== sellerId ||
        owner.generation !== disabled.generation || owner.connection.isActive || !owner.connection.accessToken) return false;
    try {
      await unsubscribeFacebook(accountId, decrypt(owner.connection.accessToken));
      await tx.facebookAccountOwnership.update({ where: { accountId }, data: { webhookState: "DISCONNECTED" } });
      return true;
    } catch { return false; }
  }, FACEBOOK_TX);
}

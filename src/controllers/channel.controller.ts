import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import crypto from "crypto";
import axios from "axios";
import prisma from "../prisma/client";
import { AuthRequest } from "../middleware/authMiddleware";
import { encrypt, decrypt } from "../services/crypto.service";
import { logger } from "../utils/logger";
import { acquireTelegramSellerLock } from "../services/telegramConnectionLock.service";
import { AppError } from "../utils/AppError";
import { ENV } from "../config/env";
import {
  buildWhatsAppResultRedirectUrl,
  createOAuthState,
  DEFAULT_OAUTH_RETURN_TO,
  normalizeReturnTo,
  OAUTH_STATE_MAX_AGE,
  verifyOAuthState,
} from "../utils/whatsapp-oauth-state";
import type { WhatsAppOAuthReturnTo } from "../utils/whatsapp-oauth-state";
import {
  exchangeCodeForAccessToken,
  getBusinesses,
  getGrantedWabaIdsFromToken,
  getPhoneNumbers,
  getWhatsAppBusinessAccount,
  subscribeWabaWebhooks,
  unsubscribeWabaWebhooks,
  diagnoseKnownWabaAccess,
  diagnoseOAuthTokenIdentity,
  diagnoseOAuthTokenScopes,
} from "../services/messaging/whatsapp.service";
import {
  deactivateOwnershipForConnection,
  hasOtherActiveWabaConnection,
  PhoneOwnershipError,
  syncConnectionOwnership,
} from "../services/whatsappOwnership.service";

/* ----------------------------------------------------
   CONSTANTS
---------------------------------------------------- */

const IS_PROD = ENV.NODE_ENV === "production";

const META_APP_SECRET = ENV.META_APP_SECRET;

if (!META_APP_SECRET) {
  throw new Error("META_APP_SECRET environment variable is missing");
}

/* ----------------------------------------------------
   WHATSAPP CONNECTION METADATA HELPERS
---------------------------------------------------- */

/*
 * Lifecycle state is persisted inside the existing
 * ChannelConnection.metadata JSON column together with the
 * connection assets (business, WABA, phone numbers) that the
 * OAuth callback already stores there.
 */

type WhatsAppConnectionMetadata = {
  businessId?: string | null;
  businessName?: string | null;
  whatsappBusinessId?: string | null;
  phoneNumbers?: Prisma.JsonArray | null;
  connectionStatus?: string | null;
  lastValidatedAt?: string | null;
  tokenExpiresAt?: string | null;
  lastError?: string | null;
};

const readWhatsAppMetadata = (
  metadata: unknown
): WhatsAppConnectionMetadata =>
  (metadata ?? {}) as WhatsAppConnectionMetadata;

/*
 * Only well-known, non-sensitive phone number fields are
 * returned to the browser. No tokens ever leave the server.
 */
const sanitizePhoneNumbers = (phoneNumbers: unknown) =>
  Array.isArray(phoneNumbers)
    ? phoneNumbers
        .filter(
          (phone): phone is Record<string, unknown> =>
            !!phone && typeof phone === "object"
        )
        .map((phone) => ({
          id:
            typeof phone.id === "string"
              ? phone.id
              : String(phone.id ?? ""),
          displayPhoneNumber:
            typeof phone.display_phone_number === "string"
              ? phone.display_phone_number
              : null,
          verifiedName:
            typeof phone.verified_name === "string"
              ? phone.verified_name
              : null,
        }))
    : [];

const redirectWithWhatsAppResult = (
  res: Response,
  outcome: string,
  reason?: string,
  returnTo: WhatsAppOAuthReturnTo = DEFAULT_OAUTH_RETURN_TO
): void => {
  /*
   * The destination is a fixed enum resolved from the signed OAuth
   * state. It can never be an arbitrary or attacker-controlled URL.
   */
  res.redirect(
    buildWhatsAppResultRedirectUrl(
      ENV.FRONTEND_URL,
      outcome,
      reason,
      returnTo
    )
  );
};

/* ----------------------------------------------------
   TELEGRAM CONNECTION
---------------------------------------------------- */

// Separate namespace for the bot identity (a bot has only one webhook).
const TELEGRAM_BOT_LOCK_NAMESPACE = 0x54474d;

let telegramConnectionQueue: Promise<void> = Promise.resolve();

/**
 * Serialize Telegram connection work within this Node.js process before
 * acquiring a database connection. This deliberately allows only one active
 * Telegram connection lifecycle per process, preventing concurrent lock
 * holders for different sellers from exhausting the Prisma pool while each
 * lifecycle uses the main Prisma client for durable writes.
 */
const withLocalTelegramConnectionQueue = async <T>(
  operation: () => Promise<T>
): Promise<T> => {
  const previous = telegramConnectionQueue;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);

  telegramConnectionQueue = queued;
  await previous;

  try {
    return await operation();
  } finally {
    release();
    if (telegramConnectionQueue === queued) {
      telegramConnectionQueue = Promise.resolve();
    }
  }
};

/**
 * Serialize a seller's Telegram lifecycle across backend instances.
 * Lifecycle writes involving Telegram HTTP intentionally use the main Prisma
 * client so credentials commit before external requests. Local-only release
 * instead uses the lock transaction for its checks and removal.
 */
const withTelegramConnectionLock = async <T>(
  sellerId: number,
  operation: (lockTx: Prisma.TransactionClient) => Promise<T>,
  botId?: string
): Promise<T> =>
  withLocalTelegramConnectionQueue(() =>
    prisma.$transaction(
      async (lockTx) => {
        // PostgreSQL's two-int advisory-lock keyspace is separate from the
        // one-bigint keyspace used by existing WhatsApp phone-number locks.
        // $executeRaw is intentional: pg_advisory_xact_lock returns void.
        await acquireTelegramSellerLock(lockTx, sellerId);
        if (botId) {
          await lockTx.$executeRaw`
            SELECT pg_advisory_xact_lock(
              CAST(${TELEGRAM_BOT_LOCK_NAMESPACE} AS INTEGER),
              hashtext(${botId})
            )
          `;
        }
        return operation(lockTx);
      },
      { maxWait: 10_000, timeout: 30_000 }
    )
  );

const getTelegramBotIdFromToken = (botToken: string): string | null => {
  const match = /^(\d+):/.exec(botToken);
  return match?.[1] ?? null;
};

// Include inactive reservations: a failed setWebhook may have succeeded
// remotely, and existing conversations must never be silently re-bound.
const telegramBotClaimedElsewhere = async (
  sellerId: number,
  botId: string
): Promise<boolean> => {
  const candidates = await prisma.channelConnection.findMany({
    where: {
      sellerId: { not: sellerId },
      platform: "TELEGRAM",
      OR: [{ externalAccountId: botId }, { externalAccountId: null }],
    },
    select: { externalAccountId: true, accessToken: true },
  });
  for (const candidate of candidates) {
    if (candidate.externalAccountId === botId) return true;
    if (!candidate.accessToken) continue;
    try {
      const legacyId = getTelegramBotIdFromToken(decrypt(candidate.accessToken));
      // Fail closed for an unreadable legacy credential.
      if (!legacyId || legacyId === botId) return true;
    } catch {
      return true;
    }
  }
  return false;
};

const isPrismaUniqueConstraintError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: string }).code === "P2002";

type TelegramConnectResult = {
  status: number;
  body: Record<string, unknown>;
};

/**
 * Telegram API failures, including timeouts, are treated as unsuccessful.
 * The caller retains the inactive reservation so the same bot can retry
 * using the same persisted webhook secret.
 */
const registerTelegramWebhook = async (
  botToken: string,
  webhookUrl: string,
  webhookSecret: string
): Promise<boolean> => {
  try {
    const response = await axios.post(
      `https://api.telegram.org/bot${botToken}/setWebhook`,
      {
        url: webhookUrl,
        secret_token: webhookSecret,
        // Explicitly replace any previous subscription filter.
        allowed_updates: ["message", "edited_message"],
      },
      { timeout: 10_000 }
    );
    return response.data?.ok === true;
  } catch {
    // Never log the Axios error: its request URL contains the bot token.
    return false;
  }
};

export const connectTelegram = async (
  req: Request,
  res: Response
) => {
  try {
    const authReq = req as AuthRequest;
    const sellerId = authReq.user?.sellerId;

    if (!sellerId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const botToken = req.body?.botToken;
    if (typeof botToken !== "string" || botToken.trim().length === 0) {
      return res.status(400).json({ message: "Bot token required" });
    }

    const normalizedBotToken = botToken.trim();
    // Never interpolate an unrestricted string into a credential-bearing URL.
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(normalizedBotToken)) {
      return res.status(400).json({ message: "Invalid Telegram bot token" });
    }
    const configuredWebhookBaseUrl = ENV.WEBHOOK_BASE_URL;

    if (!configuredWebhookBaseUrl) {
      return res.status(500).json({
        message: "WEBHOOK_BASE_URL not configured",
      });
    }

    const webhookBaseUrl = configuredWebhookBaseUrl.replace(/\/+$/, "");
    const webhookUrl =
      `${webhookBaseUrl}/api/webhooks/telegram/${sellerId}`;

    let botInfo: {
      ok?: boolean;
      result?: {
        id?: number;
        first_name?: string;
        username?: string;
      };
    } | null = null;

    try {
      const response = await axios.get(
        `https://api.telegram.org/bot${normalizedBotToken}/getMe`,
        { timeout: 10_000 }
      );
      botInfo = response.data;
    } catch (error) {
      const status = (error as { response?: { status?: number } })
        ?.response?.status;

      if (status === 401 || status === 404) {
        return res.status(400).json({
          message: "Invalid Telegram bot token",
        });
      }

      logger.error("Telegram bot-token verification request failed");
      return res.status(502).json({
        message: "Could not verify the Telegram bot token",
      });
    }

    const rawBotId = botInfo?.result?.id;
    if (
      !botInfo?.ok ||
      typeof rawBotId !== "number" ||
      !Number.isSafeInteger(rawBotId) ||
      rawBotId <= 0 ||
      getTelegramBotIdFromToken(normalizedBotToken) !== String(rawBotId)
    ) {
      return res.status(400).json({
        message: "Invalid Telegram bot token",
      });
    }

    const botId = String(rawBotId);

    const result = await withTelegramConnectionLock(
      sellerId,
      async (): Promise<TelegramConnectResult> => {
        if (await telegramBotClaimedElsewhere(sellerId, botId)) {
          return {
            status: 409,
            body: { message: "This Telegram bot is already reserved by another seller or its ownership could not be verified." },
          };
        }
        // Re-read only after acquiring the lock. A request that waited for a
        // previous connection attempt must make its decision from fresh state.
        let existing = await prisma.channelConnection.findFirst({
          where: { sellerId, platform: "TELEGRAM" },
        });

        /**
         * Update an existing identity in place. Credentials are persisted
         * before setWebhook. If Telegram accepts the request but the response
         * is lost, retrying uses the same stored secret and can register it
         * again.
         */
        const reconnectExisting = async (
          connection: NonNullable<typeof existing>
        ): Promise<TelegramConnectResult> => {
          let existingBotId = connection.externalAccountId;

          // Legacy rows may not have externalAccountId. Recover it from the
          // numeric bot-ID prefix in the encrypted BotFather token.
          if (!existingBotId && connection.accessToken) {
            try {
              existingBotId = getTelegramBotIdFromToken(
                decrypt(connection.accessToken)
              );
            } catch {
              existingBotId = null;
            }
          }

          if (!existingBotId) {
            return {
              status: 409,
              body: {
                message:
                  "The existing Telegram bot identity cannot be verified safely. Contact support before reconnecting.",
              },
            };
          }

          if (existingBotId !== botId) {
            return {
              status: 409,
              body: {
                message:
                  "A different Telegram bot is already connected to this seller. Contact support to change the connected bot.",
              },
            };
          }

          const isMissingWebhookSecret = !connection.webhookSecret;
          let webhookSecret: string;

          if (connection.webhookSecret) {
            try {
              webhookSecret = decrypt(connection.webhookSecret);
            } catch {
              return {
                status: 409,
                body: {
                  message:
                    "The existing Telegram webhook secret could not be verified. Contact support before reconnecting.",
                },
              };
            }
          } else {
            webhookSecret = crypto.randomBytes(32).toString("base64url");
          }

          // Preserve an already-active connection when its secret is valid.
          // A legacy row without a secret stays inactive until Telegram
          // confirms the new secret, because inbound auth cannot validate it.
          await prisma.channelConnection.update({
            where: { id: connection.id },
            data: {
              accessToken: encrypt(normalizedBotToken),
              externalAccountId: botId,
              name: botInfo?.result?.first_name ?? "Telegram Bot",
              metadata: { botUsername: botInfo?.result?.username ?? null },
              webhookSecret:
                connection.webhookSecret ?? encrypt(webhookSecret),
              webhookUrl,
              isActive: isMissingWebhookSecret ? false : connection.isActive,
            },
          });

          const registered = await registerTelegramWebhook(
            normalizedBotToken,
            webhookUrl,
            webhookSecret
          );

          if (!registered) {
            return {
              status: 502,
              body: {
                message:
                  "Telegram webhook registration could not be confirmed. The connection has been retained for a safe retry.",
              },
            };
          }

          // If activation fails after Telegram accepts setWebhook, the row
          // stays retryable with a durable secret.
          await prisma.channelConnection.update({
            where: { id: connection.id },
            data: { isActive: true },
          });

          return {
            status: 200,
            body: {
              success: true,
              message: "Telegram connected successfully",
              botName: botInfo?.result?.first_name,
              botUsername: botInfo?.result?.username,
              webhookUrl,
            },
          };
        };

        if (existing) {
          return reconnectExisting(existing);
        }

        // First connection: reserve the unique seller/platform slot before
        // the external request. The row stays inactive until Telegram confirms.
        const webhookSecret = crypto.randomBytes(32).toString("base64url");
        let created: Awaited<
          ReturnType<typeof prisma.channelConnection.create>
        >;

        try {
          created = await prisma.channelConnection.create({
            data: {
              sellerId,
              platform: "TELEGRAM",
              accessToken: encrypt(normalizedBotToken),
              externalAccountId: botId,
              name: botInfo?.result?.first_name ?? "Telegram Bot",
              metadata: { botUsername: botInfo?.result?.username ?? null },
              webhookSecret: encrypt(webhookSecret),
              webhookUrl,
              isActive: false,
            },
          });
        } catch (error) {
          if (!isPrismaUniqueConstraintError(error)) {
            throw error;
          }

          // Defensive fallback for writers that do not participate in this
          // lock protocol: re-read and apply the same identity checks.
          existing = await prisma.channelConnection.findFirst({
            where: { sellerId, platform: "TELEGRAM" },
          });

          if (!existing) {
            return {
              status: 409,
              body: {
                message:
                  "The Telegram connection changed during setup. Please retry.",
              },
            };
          }

          return reconnectExisting(existing);
        }

        const registered = await registerTelegramWebhook(
          normalizedBotToken,
          webhookUrl,
          webhookSecret
        );

        if (!registered) {
          // Retain the inactive row. Telegram may have accepted the webhook
          // before a timeout; retrying with this same secret is safe.
          return {
            status: 502,
            body: {
              message:
                "Telegram webhook registration could not be confirmed. The connection has been retained for a safe retry.",
            },
          };
        }

        await prisma.channelConnection.update({
          where: { id: created.id },
          data: { isActive: true },
        });

        return {
          status: 200,
          body: {
            success: true,
            message: "Telegram connected successfully",
            botName: botInfo.result?.first_name,
            botUsername: botInfo.result?.username,
            webhookUrl,
          },
        };
      },
      botId
    );

    // Send the HTTP response only after the advisory-lock transaction commits.
    return res.status(result.status).json(result.body);
  } catch {
    // Never log the raw Axios error: its request URL can contain the token.
    logger.error("Failed to connect Telegram");
    return res.status(500).json({
      message: "Failed to connect Telegram",
    });
  }
};

/* Read only public lifecycle fields; never return encrypted credentials,
 * webhook secrets, provider payloads or token-bearing URLs. */
const readTelegramConnection = (sellerId: number) =>
  prisma.channelConnection.findUnique({
    where: { sellerId_platform: { sellerId, platform: "TELEGRAM" } },
  });

type TelegramConnectionRow = Awaited<ReturnType<typeof readTelegramConnection>>;

const telegramStatus = (connection: TelegramConnectionRow) => {
  const connected = Boolean(
    connection?.isActive && connection.accessToken && connection.webhookSecret
  );
  const metadata = connection?.metadata as { botUsername?: unknown } | null | undefined;
  return {
    connected,
    connectionStatus: connected ? "ACTIVE"
      : connection?.accessToken ? "RECONNECT_REQUIRED"
      : connection ? "DISCONNECTED" : "NOT_CONNECTED",
    botName: connection?.name ?? null,
    botUsername: typeof metadata?.botUsername === "string" ? metadata.botUsername : null,
    updatedAt: connection?.updatedAt ?? null,
    hasReservation: Boolean(connection),
    reservationId: connection?.id ?? null,
  };
};

const telegramWebhookUrlForSeller = (sellerId: number) =>
  `${ENV.WEBHOOK_BASE_URL.replace(/\/+$/, "")}/api/webhooks/telegram/${sellerId}`;

const readTelegramWebhookUrl = async (botToken: string): Promise<string> => {
  const response = await axios.get(
    `https://api.telegram.org/bot${botToken}/getWebhookInfo`,
    { timeout: 10_000 }
  );
  if (response.data?.ok !== true || typeof response.data?.result?.url !== "string") {
    throw new Error("Telegram webhook status unavailable");
  }
  return response.data.result.url;
};

export const getTelegramStatus = async (req: Request, res: Response) => {
  const sellerId = (req as AuthRequest).user?.sellerId;
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" });
  try {
    return res.json(telegramStatus(await readTelegramConnection(sellerId)));
  } catch {
    logger.error("Failed to read Telegram status");
    return res.status(500).json({ message: "Could not read Telegram connection status" });
  }
};

export const validateTelegramConnection = async (req: Request, res: Response) => {
  const sellerId = (req as AuthRequest).user?.sellerId;
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" });
  try {
    const result = await withTelegramConnectionLock(sellerId, async (): Promise<TelegramConnectResult> => {
      const connection = await readTelegramConnection(sellerId);
      if (!connection?.accessToken || !connection.webhookSecret || !connection.isActive) {
        return { status: 409, body: { message: "Connect Telegram before validating it." } };
      }
      let botToken: string;
      try {
        botToken = decrypt(connection.accessToken);
        if (!decrypt(connection.webhookSecret)) throw new Error("Missing secret");
      } catch {
        await prisma.channelConnection.update({
          where: { id: connection.id }, data: { isActive: false },
        });
        return { status: 409, body: { message: "Telegram credentials could not be verified. Contact support." } };
      }
      const botId = getTelegramBotIdFromToken(botToken);
      if (!botId || !/^\d+:[A-Za-z0-9_-]+$/.test(botToken) ||
          (connection.externalAccountId && connection.externalAccountId !== botId) ||
          await telegramBotClaimedElsewhere(sellerId, botId)) {
        await prisma.channelConnection.update({
          where: { id: connection.id }, data: { isActive: false },
        });
        return { status: 409, body: { message: "Telegram bot ownership could not be verified. Contact support." } };
      }
      // Check both the credential and actual remote webhook destination.
      // getWebhookInfo does not reveal the registered secret; only a real
      // incoming update can demonstrate that the secret matches.
      try {
        const me = await axios.get(
          `https://api.telegram.org/bot${botToken}/getMe`,
          { timeout: 10_000 }
        );
        const remoteUrl = await readTelegramWebhookUrl(botToken);
        if (me.data?.ok !== true || String(me.data?.result?.id) !== botId ||
            remoteUrl !== telegramWebhookUrlForSeller(sellerId)) {
          await prisma.channelConnection.update({
            where: { id: connection.id }, data: { isActive: false },
          });
          return { status: 409, body: { message: "Telegram connection needs to be reconnected." } };
        }
        const updated = await prisma.channelConnection.update({
          where: { id: connection.id },
          data: {
            externalAccountId: botId,
            name: typeof me.data.result.first_name === "string" ? me.data.result.first_name : "Telegram Bot",
            metadata: { botUsername: typeof me.data.result.username === "string" ? me.data.result.username : null },
          },
        });
        return { status: 200, body: { ...telegramStatus(updated), valid: true } };
      } catch (error) {
        const status = (error as { response?: { status?: number } })?.response?.status;
        if (status === 401 || status === 404) {
          await prisma.channelConnection.update({
            where: { id: connection.id }, data: { isActive: false },
          });
          return { status: 409, body: { message: "Telegram bot token is no longer valid. Reconnect with a valid token." } };
        }
        // A temporary provider failure is not evidence of disconnection.
        return { status: 502, body: { message: "Could not verify Telegram right now. Please try again." } };
      }
    });
    return res.status(result.status).json(result.body);
  } catch {
    logger.error("Failed to validate Telegram");
    return res.status(500).json({ message: "Could not validate Telegram" });
  }
};

export const disconnectTelegram = async (req: Request, res: Response) => {
  const sellerId = (req as AuthRequest).user?.sellerId;
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" });
  try {
    const result = await withTelegramConnectionLock(sellerId, async (): Promise<TelegramConnectResult> => {
      const connection = await readTelegramConnection(sellerId);
      if (!connection) return { status: 200, body: telegramStatus(null) };
      if (!connection.accessToken && !connection.isActive) {
        return { status: 200, body: telegramStatus(connection) };
      }

      // Disable inbound/outbound processing durably before touching Telegram.
      // Retain the row and identity so existing conversations keep their IDs.
      await prisma.channelConnection.update({
        where: { id: connection.id }, data: { isActive: false },
      });
      let botId = connection.externalAccountId;
      if (connection.accessToken) {
        try {
          const botToken = decrypt(connection.accessToken);
          const tokenId = getTelegramBotIdFromToken(botToken);
          if (!tokenId || !/^\d+:[A-Za-z0-9_-]+$/.test(botToken) ||
              (botId && botId !== tokenId) ||
              await telegramBotClaimedElsewhere(sellerId, tokenId)) {
            return { status: 409, body: { message: "Telegram is disabled locally, but ownership could not be verified. Contact support to finish disconnecting." } };
          }
          botId = tokenId;
          const remoteUrl = await readTelegramWebhookUrl(botToken);
          // Never remove a webhook belonging to another service or seller.
          const ownUrl = telegramWebhookUrlForSeller(sellerId);
          if (remoteUrl && (remoteUrl === ownUrl || remoteUrl === connection.webhookUrl ||
              remoteUrl === ownUrl.replace("/telegram/", "/telegram/telegram/"))) {
            const response = await axios.post(
              `https://api.telegram.org/bot${botToken}/deleteWebhook`,
              { drop_pending_updates: false },
              { timeout: 10_000 }
            );
            if (response.data?.ok !== true) throw new Error("Webhook deletion not confirmed");
          }
        } catch {
          // Retryable; the bot is disabled locally and the encrypted
          // credentials remain available to retry cleanup or reconnect.
          return { status: 502, body: { message: "Telegram is disabled locally, but webhook removal could not be confirmed. Retry disconnect or reconnect." } };
        }
      }
      const updated = await prisma.channelConnection.update({
        where: { id: connection.id },
        data: {
          isActive: false,
          externalAccountId: botId,
          accessToken: null,
          webhookSecret: null,
          webhookUrl: null,
        },
      });
      return { status: 200, body: telegramStatus(updated) };
    });
    return res.status(result.status).json(result.body);
  } catch {
    logger.error("Failed to disconnect Telegram");
    return res.status(500).json({ message: "Could not disconnect Telegram" });
  }
};

/**
 * Explicit local recovery for an unused, disabled bot. This is not a remote
 * webhook deletion: an unavailable old token may make that impossible.
 * Never release a reservation with any conversation or webhook history,
 * even if all messages were deleted or an update failed.
 */
export const releaseUnusedTelegramReservation = async (req: Request, res: Response) => {
  const sellerId = (req as AuthRequest).user?.sellerId;
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" });
  const reservationId = req.body?.reservationId;
  if (req.body?.confirm !== true || !Number.isSafeInteger(reservationId) || reservationId <= 0) {
    return res.status(400).json({ message: "Confirm release of the specific unused Telegram reservation." });
  }
  try {
    const result = await withTelegramConnectionLock(sellerId, async (tx): Promise<TelegramConnectResult> => {
      const connection = await tx.channelConnection.findUnique({
        where: { sellerId_platform: { sellerId, platform: "TELEGRAM" } },
      });
      if (!connection || connection.id !== reservationId || connection.isActive) {
        return { status: 409, body: {
          code: "TELEGRAM_RESERVATION_CHANGED",
          message: "Telegram must be disabled and the reservation must still match. Refresh status first.",
        } };
      }
      // The same per-seller lock fences authenticated incoming claims.
      // If an older delivery already claimed an update, this check blocks
      // release. If it has not, the old authenticated row will no longer
      // exist when that delivery acquires the lock.
      const [conversations, updates] = await Promise.all([
        tx.conversation.count({ where: { sellerId, platform: "TELEGRAM" } }),
        tx.telegramWebhookUpdate.count({ where: { sellerId } }),
      ]);
      if (conversations !== 0 || updates !== 0) {
        return { status: 409, body: {
          code: "TELEGRAM_HISTORY_EXISTS",
          message: "This bot has Telegram history. Contact support for a history-preserving replacement.",
        } };
      }
      const removed = await tx.channelConnection.deleteMany({
        where: { id: reservationId, sellerId, platform: "TELEGRAM", isActive: false },
      });
      if (removed.count !== 1) {
        return { status: 409, body: { code: "TELEGRAM_RESERVATION_CHANGED", message: "Telegram reservation changed. Refresh status first." } };
      }
      return { status: 200, body: {
        ...telegramStatus(null),
        released: true,
        remoteCleanupConfirmed: false,
      } };
    });
    if (result.status === 200) logger.info("Unused Telegram reservation released locally", { sellerId, reservationId });
    return res.status(result.status).json(result.body);
  } catch {
    logger.error("Failed to release unused Telegram reservation");
    return res.status(500).json({ message: "Could not release the unused Telegram reservation." });
  }
};

/* ----------------------------------------------------
   CONNECT WHATSAPP
---------------------------------------------------- */

export const connectWhatsApp = async (
  req: Request,
  res: Response
) => {
  try {
    const authReq = req as AuthRequest;

    const sellerId = authReq.user?.sellerId;

    if (!sellerId) {
      return res.status(401).json({
        message: "Unauthorized",
      });
    }

    if (!ENV.META_APP_ID) {
      return res.status(500).json({
        message: "WhatsApp integration is not configured",
      });
    }

    if (!ENV.META_REDIRECT_URI) {
      return res.status(500).json({
        message: "WhatsApp callback is not configured",
      });
    }

    /*
     * The return destination is a fixed internal enum
     * ("onboarding" | "settings") - never an arbitrary URL. Unknown
     * values fall back to "settings", which preserves the pre-existing
     * Settings behaviour.
     */
    const returnTo = normalizeReturnTo(req.query.returnTo);

    /*
     * Generate an unpredictable, signed OAuth state.
     *
     * The seller ID and the return context are inside the signed
     * state instead of being directly exposed as `state=123`.
     */
    const state = createOAuthState(sellerId, returnTo, META_APP_SECRET);

    /*
     * Store the exact OAuth state in an HttpOnly cookie.
     *
     * SameSite=Lax allows the OAuth provider's top-level redirect
     * back to our callback while preventing ordinary cross-site
     * requests from sending the cookie.
     */
    res.cookie("whatsapp_oauth_state", state, {
      httpOnly: true,
      secure: IS_PROD,
      sameSite: "lax",
      maxAge: OAUTH_STATE_MAX_AGE,
      path: "/api/channels/whatsapp/callback",
    });

    const params = new URLSearchParams({
      client_id: ENV.META_APP_ID,
      redirect_uri: ENV.META_REDIRECT_URI,
      state,
      scope: [
        "business_management",
        "whatsapp_business_management",
        "whatsapp_business_messaging",
      ].join(","),
    });

    const url =
      `https://www.facebook.com/v23.0/dialog/oauth?${params.toString()}`;

    return res.redirect(url);
  } catch (err) {
    logger.error("Failed to connect WhatsApp", err);

    return res.status(500).json({
      message: "Failed to start WhatsApp connection",
    });
  }
};

/* ----------------------------------------------------
   WHATSAPP CALLBACK
---------------------------------------------------- */

export const whatsappCallback = async (
  req: Request,
  res: Response
) => {
  /*
   * Keep the return destination outside the try block so it is
   * available to the catch block as well.
   *
   * This is only a best-effort value for early failure paths.
   * The final successful OAuth flow always uses verifiedReturnTo
   * from the cryptographically verified state.
   */
  let earlyReturnTo: WhatsAppOAuthReturnTo =
    DEFAULT_OAUTH_RETURN_TO;

  try {
    const code =
      typeof req.query.code === "string"
        ? req.query.code
        : undefined;

    const returnedState =
      typeof req.query.state === "string"
        ? req.query.state
        : undefined;

    /*
     * Best-effort return context for failure paths that run
     * before the state can be fully verified.
     *
     * If the state is missing, malformed, expired, or has an
     * invalid signature, safely fall back to "settings".
     */
    earlyReturnTo = returnedState
      ? verifyOAuthState(
          returnedState,
          META_APP_SECRET
        )?.returnTo ?? DEFAULT_OAUTH_RETURN_TO
      : DEFAULT_OAUTH_RETURN_TO;

    /*
     * Meta may return an OAuth error when the user cancels
     * or denies authorization.
     */
    if (req.query.error) {
      res.clearCookie("whatsapp_oauth_state", {
        path: "/api/channels/whatsapp/callback",
      });

      return redirectWithWhatsAppResult(
        res,
        "error",
        "authorization_denied",
        earlyReturnTo
      );
    }

    if (!code || !returnedState) {
      return redirectWithWhatsAppResult(
        res,
        "error",
        "invalid_response",
        earlyReturnTo
      );
    }

    /*
     * CSRF PROTECTION:
     *
     * The state returned by Meta must exactly match the state
     * stored in the user's HttpOnly cookie.
     */
    const storedState = req.cookies?.whatsapp_oauth_state;

    if (
      !storedState ||
      typeof storedState !== "string"
    ) {
      return redirectWithWhatsAppResult(
        res,
        "error",
        "session_expired",
        earlyReturnTo
      );
    }

    if (storedState !== returnedState) {
      res.clearCookie("whatsapp_oauth_state", {
        path: "/api/channels/whatsapp/callback",
      });

      return redirectWithWhatsAppResult(
        res,
        "error",
        "state_mismatch",
        earlyReturnTo
      );
    }

    /*
     * Verify the cryptographic signature and expiration.
     */
    const verifiedState =
      verifyOAuthState(
        returnedState,
        META_APP_SECRET
      );

    if (!verifiedState) {
      res.clearCookie("whatsapp_oauth_state", {
        path: "/api/channels/whatsapp/callback",
      });

      return redirectWithWhatsAppResult(
        res,
        "error",
        "state_invalid",
        earlyReturnTo
      );
    }

    /*
     * From this point onward, only use the return destination
     * from the cryptographically verified state.
     */
    const {
      sellerId,
      returnTo: verifiedReturnTo,
    } = verifiedState;

    /*
     * The state cookie is single-use from our application's
     * perspective. Clear it before doing the external API work.
     */
    res.clearCookie("whatsapp_oauth_state", {
      path: "/api/channels/whatsapp/callback",
    });

    /*
     * 1. Exchange authorization code for Meta access token.
     *
     * The token remains server-side.
     */
    const token =
      await exchangeCodeForAccessToken(code);

    if (
      !token ||
      typeof token.access_token !== "string" ||
      !token.access_token
    ) {
      return redirectWithWhatsAppResult(
        res,
        "error",
        "authorization_failed",
        verifiedReturnTo
      );
    }

    const accessToken = token.access_token;
    try {
      await diagnoseKnownWabaAccess(accessToken);
    } catch {
      // Diagnostic must never affect the OAuth flow.
    }

    try {
      await diagnoseOAuthTokenIdentity(accessToken);
    } catch {
      // Diagnostic must never affect the OAuth flow.
    }

    try {
      await diagnoseOAuthTokenScopes(accessToken);
    } catch {
      // Diagnostic must never affect the OAuth flow.
    }

    /*
    * 2. Fetch Business Managers.
    */
    const businesses =
      await getBusinesses(accessToken);

    if (
      !Array.isArray(businesses) ||
      !businesses.length
    ) {
      return redirectWithWhatsAppResult(
        res,
        "error",
        "no_business",
        verifiedReturnTo
      );
    }

    const business = businesses[0];

    /*
     * 3. Discover the WhatsApp Business Accounts granted
     *    to this OAuth token.
     *
     * The login dialog issues an asset-scoped token, so the
     * granted WABA is read from the token's granular scopes
     * via /debug_token instead of a business management
     * endpoint (those require a system user token).
     */
    let grantedWabaIds: string[];

    try {
      grantedWabaIds =
        await getGrantedWabaIdsFromToken(
          accessToken
        );
    } catch (err) {
      if (err instanceof AppError) {
        return redirectWithWhatsAppResult(
          res,
          "error",
          "no_whatsapp_account",
          verifiedReturnTo
        );
      }

      throw err;
    }

    /*
     * The product currently supports a single WhatsApp
     * connection per seller, so the first granted WABA is
     * used. All granted IDs are kept for future
     * multi-WABA support.
     */
    const wabaId = grantedWabaIds[0];

    /*
     * Fetch the selected WABA so the connection keeps its
     * name.
     */
    const whatsappBusiness =
      await getWhatsAppBusinessAccount(
        accessToken,
        wabaId
      );

    /*
     * 4. Fetch phone numbers.
     */
    const phoneNumbers =
      await getPhoneNumbers(
        wabaId,
        accessToken
      );

    /*
     * 5. Subscribe this app to the seller's WABA so messages
     *    and status events start flowing to the Hypnate
     *    webhook immediately.
     */
    let subscriptionOk = false;

    try {
      subscriptionOk =
        await subscribeWabaWebhooks(
          accessToken,
          wabaId
        );
    } catch (err) {
      logger.error(
        "WhatsApp webhook subscription failed",
        err
      );

      subscriptionOk = false;
    }

    /*
     * The plaintext access token NEVER goes into the response
     * and is stored encrypted only.
     */
    const tokenExpiresInSeconds =
      Number(token.expires_in);

    const tokenExpiresAt =
      Number.isFinite(tokenExpiresInSeconds) &&
      tokenExpiresInSeconds > 0
        ? new Date(
            Date.now() +
              tokenExpiresInSeconds * 1000
          ).toISOString()
        : null;

    const connectionMetadata: Prisma.InputJsonObject = {
      businessId: String(business.id),
      businessName:
        typeof business.name === "string"
          ? business.name
          : null,
      whatsappBusinessId: wabaId,
      phoneNumbers: Array.isArray(phoneNumbers)
        ? phoneNumbers
        : [],
      connectionStatus: subscriptionOk
        ? "ACTIVE"
        : "ERROR",
      lastValidatedAt: subscriptionOk
        ? new Date().toISOString()
        : null,
      tokenExpiresAt,
      lastError: subscriptionOk
        ? null
        : "webhook_subscription_failed",
    };

    /*
     * 6. Persist the connection AND synchronize the normalized
     *    phone-number ownership mapping in ONE atomic database
     *    transaction.
     *
     *    SECURITY (audit finding H-3): the ownership mapping is
     *    authoritative and can only change hands via the
     *    administrative transfer workflow. syncConnectionOwnership
     *    acquires the per-phone advisory locks, re-validates
     *    current ownership AFTER locking, and throws
     *    PhoneOwnershipError("PHONE_OWNERSHIP_CONFLICT") when any
     *    claimed phone number is actively owned by ANOTHER
     *    connection (another seller OR another connection of the
     *    same seller). Because the connection upsert runs in the
     *    SAME transaction, the conflict rolls the upsert back
     *    too: no partially persisted connection is left behind,
     *    the existing owner's mapping is untouched, and the
     *    seller is NOT redirected as connected.
     *
     *    NOTE ON EXTERNAL SIDE EFFECTS: the WABA webhook
     *    subscription requested in step 5 is a Meta-side
     *    operation that this database transaction CANNOT roll
     *    back. That is safe and intentional: the subscription is
     *    app-level and additive for a WABA that the existing
     *    owner still uses, so on a conflict it is left in place
     *    (another valid connection may depend on it). This code
     *    never unsubscribes on the failure path.
     */
    try {
      await prisma.$transaction(async (tx) => {
        const connection = await tx.channelConnection.upsert({
          where: {
            sellerId_platform: {
              sellerId,
              platform: "WHATSAPP",
            },
          },
          create: {
            sellerId,
            platform: "WHATSAPP",
            name:
              typeof whatsappBusiness.name === "string"
                ? whatsappBusiness.name
                : "WhatsApp Business",
            accessToken: encrypt(accessToken),
            externalAccountId: wabaId,
            metadata: connectionMetadata,
            isActive: true,
          },
          update: {
            name:
              typeof whatsappBusiness.name === "string"
                ? whatsappBusiness.name
                : "WhatsApp Business",
            accessToken: encrypt(accessToken),
            externalAccountId: wabaId,
            metadata: connectionMetadata,
            isActive: true,
          },
        });

        await syncConnectionOwnership(
          tx,
          {
            id: connection.id,
            sellerId,
            metadata: connectionMetadata,
          },
          wabaId
        );
      });
    } catch (err) {
      if (err instanceof PhoneOwnershipError) {
        /*
         * Ownership conflict: fail closed. Log only the failure
         * category and non-sensitive identifiers — never tokens,
         * Meta response bodies, or raw exception payloads.
         */
        logger.error(
          "WhatsApp OAuth rejected: phone-number ownership conflict",
          {
            code: err.code,
            sellerId,
          }
        );

        return redirectWithWhatsAppResult(
          res,
          "error",
          "phone_ownership_conflict",
          verifiedReturnTo
        );
      }

      /*
       * Any other persistence failure also rolls the whole
       * transaction back and must NOT report a successful
       * connect. Log the failure category and a safe message
       * only.
       */
      logger.error(
        "WhatsApp OAuth persistence failed",
        {
          sellerId,
          message:
            err instanceof Error
              ? err.message
              : "unknown error",
        }
      );

      return redirectWithWhatsAppResult(
        res,
        "error",
        "connection_failed",
        verifiedReturnTo
      );
    }

    /*
     * 7. Send the browser back to the Hypnate frontend with a
     *    safe, fixed outcome parameter. No Meta payloads, tokens
     *    or internal errors are exposed.
     */
    if (subscriptionOk) {
      return redirectWithWhatsAppResult(
        res,
        "connected",
        undefined,
        verifiedReturnTo
      );
    }

    return redirectWithWhatsAppResult(
      res,
      "error",
      "webhook_subscription_failed",
      verifiedReturnTo
    );
  } catch (err) {
    /*
     * SECURITY:
     *
     * Do NOT log err.response.data because Meta API errors
     * may contain sensitive information.
     *
     * Do NOT return the underlying error to the browser.
     */
    logger.error(
      "Failed to connect WhatsApp",
      err
    );

    return redirectWithWhatsAppResult(
      res,
      "error",
      "connection_failed",
      earlyReturnTo
    );
  }
};

/* ----------------------------------------------------
   WHATSAPP CONNECTION STATUS
---------------------------------------------------- */

export const getWhatsAppStatus = async (
  req: Request,
  res: Response
) => {
  try {
    const authReq = req as AuthRequest;

    const sellerId = authReq.user?.sellerId;

    if (!sellerId) {
      return res.status(401).json({
        message: "Unauthorized",
      });
    }

    const connection =
      await prisma.channelConnection.findFirst({
        where: {
          sellerId,
          platform: "WHATSAPP",
        },
        select: {
          name: true,
          externalAccountId: true,
          isActive: true,
          metadata: true,
          createdAt: true,
          updatedAt: true,
        },
      });

    if (!connection) {
      return res.json({
        connected: false,
        connectionStatus: "NOT_CONNECTED",
      });
    }

    const metadata = readWhatsAppMetadata(
      connection.metadata
    );

    const connectionStatus = !connection.isActive
      ? "DISCONNECTED"
      : metadata.connectionStatus ?? "ACTIVE";

    return res.json({
      connected: connection.isActive,
      connectionStatus,
      businessName: metadata.businessName ?? null,
      whatsappBusinessName:
        typeof connection.name === "string"
          ? connection.name
          : null,
      wabaId: metadata.whatsappBusinessId ?? null,
      phoneNumbers: sanitizePhoneNumbers(
        metadata.phoneNumbers
      ),
      lastValidatedAt: metadata.lastValidatedAt ?? null,
      tokenExpiresAt: metadata.tokenExpiresAt ?? null,
      lastError: metadata.lastError ?? null,
      connectedAt: connection.createdAt,
      updatedAt: connection.updatedAt,
    });
  } catch (err) {
    logger.error("Failed to read WhatsApp status", err);

    return res.status(500).json({
      message: "Could not read WhatsApp connection status",
    });
  }
};

/* ----------------------------------------------------
   VALIDATE WHATSAPP CONNECTION
---------------------------------------------------- */

export const validateWhatsAppConnection = async (
  req: Request,
  res: Response
) => {
  try {
    const authReq = req as AuthRequest;

    const sellerId = authReq.user?.sellerId;

    if (!sellerId) {
      return res.status(401).json({
        message: "Unauthorized",
      });
    }

    const connection =
      await prisma.channelConnection.findFirst({
        where: {
          sellerId,
          platform: "WHATSAPP",
        },
        select: {
          id: true,
          accessToken: true,
          metadata: true,
        },
      });

    if (!connection || !connection.accessToken) {
      return res.status(400).json({
        message: "WhatsApp is not connected",
      });
    }

    const metadata = readWhatsAppMetadata(
      connection.metadata
    );

    const wabaId = metadata.whatsappBusinessId;

    if (!wabaId) {
      return res.status(400).json({
        message:
          "WhatsApp business account is not configured. Please reconnect WhatsApp.",
      });
    }

    let accessToken: string;

    try {
      accessToken = decrypt(connection.accessToken);
    } catch {
      await prisma.channelConnection.updateMany({
        where: {
          sellerId,
          platform: "WHATSAPP",
        },
        data: {
          metadata: {
            ...metadata,
            connectionStatus: "ERROR",
            lastError: "credential_unreadable",
          },
        },
      });

      return res.status(500).json({
        message:
          "Stored WhatsApp credential could not be read. Please reconnect WhatsApp.",
      });
    }

    /*
     * Validate by fetching the WABA with the stored token.
     * A successful response proves the token is still valid
     * and the account is reachable.
     */
    try {
      const waba = await getWhatsAppBusinessAccount(
        accessToken,
        wabaId
      );

      const validatedAt = new Date().toISOString();

      await prisma.channelConnection.updateMany({
        where: {
          sellerId,
          platform: "WHATSAPP",
        },
        data: {
          isActive: true,
          metadata: {
            ...metadata,
            connectionStatus: "ACTIVE",
            lastValidatedAt: validatedAt,
            lastError: null,
          },
        },
      });

      return res.json({
        valid: true,
        validatedAt,
        whatsappBusinessName:
          waba &&
          typeof waba.name === "string" &&
          waba.name
            ? waba.name
            : null,
      });
    } catch (err) {
      logger.error(
        "WhatsApp connection validation failed",
        err
      );

      await prisma.channelConnection.updateMany({
        where: {
          sellerId,
          platform: "WHATSAPP",
        },
        data: {
          metadata: {
            ...metadata,
            connectionStatus: "ERROR",
            lastError: "validation_failed",
          },
        },
      });

      return res.status(502).json({
        valid: false,
        message:
          "WhatsApp connection could not be validated. Please reconnect WhatsApp.",
      });
    }
  } catch (err) {
    logger.error(
      "Failed to validate WhatsApp connection",
      err
    );

    return res.status(500).json({
      message: "Could not validate WhatsApp connection",
    });
  }
};

/* ----------------------------------------------------
   DISCONNECT WHATSAPP
---------------------------------------------------- */

export const disconnectWhatsApp = async (
  req: Request,
  res: Response
) => {
  try {
    const authReq = req as AuthRequest;

    const sellerId = authReq.user?.sellerId;

    if (!sellerId) {
      return res.status(401).json({
        message: "Unauthorized",
      });
    }

    const connection =
      await prisma.channelConnection.findFirst({
        where: {
          sellerId,
          platform: "WHATSAPP",
        },
        select: {
          id: true,
          accessToken: true,
          metadata: true,
        },
      });

    if (!connection) {
      return res.json({
        success: true,
        message: "WhatsApp is not connected",
      });
    }

    const metadata = readWhatsAppMetadata(
      connection.metadata
    );

    /*
     * Best effort: unsubscribe the app from the seller's WABA
     * so no further webhook events are delivered. Even if this
     * fails (for example an expired token), the local connection
     * is still disabled below.
     */
    if (
      connection.accessToken &&
      metadata.whatsappBusinessId
    ) {
      /*
       * Shared-WABA guard: the WABA webhook subscription is
       * app-level in Meta's API. If another ACTIVE connection
       * (for example another seller's, or the destination of a
       * pending ownership transfer) still depends on this WABA,
       * do NOT unsubscribe — that would break inbound delivery
       * for a connection that is not being disconnected.
       */
      const wabaStillNeeded = await hasOtherActiveWabaConnection(
        prisma,
        metadata.whatsappBusinessId,
        connection.id
      );

      if (wabaStillNeeded) {
        logger.info(
          "Skipping WhatsApp WABA unsubscribe: another active connection still depends on this WABA",
          { wabaId: metadata.whatsappBusinessId }
        );
      } else {
        try {
          const accessToken = decrypt(
            connection.accessToken
          );

          await unsubscribeWabaWebhooks(
            accessToken,
            metadata.whatsappBusinessId
          );
        } catch (err) {
          logger.error(
            "WhatsApp webhook unsubscription failed",
            err
          );
        }
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.channelConnection.updateMany({
        where: {
          sellerId,
          platform: "WHATSAPP",
        },
        data: {
          isActive: false,
          metadata: {
            ...metadata,
            connectionStatus: "DISCONNECTED",
            lastError: null,
          },
        },
      });

      /*
       * Deactivate this seller's phone-number ownership rows so
       * inbound routing stops resolving to the disconnected
       * connection. Rows are kept (never deleted) for audit.
       */
      await deactivateOwnershipForConnection(
        tx,
        connection.id
      );
    });

    return res.json({
      success: true,
      message: "WhatsApp disconnected",
    });
  } catch (err) {
    logger.error("Failed to disconnect WhatsApp", err);

    return res.status(500).json({
      message: "Could not disconnect WhatsApp",
    });
  }
};

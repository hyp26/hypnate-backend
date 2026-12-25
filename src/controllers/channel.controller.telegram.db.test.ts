import { test } from "node:test";
import assert from "node:assert/strict";

/*
 * Database-backed tests for Telegram connection lifecycle.
 * TEST_DATABASE_URL must point only to the disposable local PostgreSQL DB.
 * Telegram HTTP calls are stubbed; no real bot token or Telegram API request
 * is used.
 */
const DB_URL = process.env.TEST_DATABASE_URL;

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
}

/* eslint-disable @typescript-eslint/no-var-requires */
const controller = DB_URL ? require("./channel.controller") : null;
const prisma = DB_URL ? require("../prisma/client").default : null;
const axiosModule = DB_URL ? require("axios") : null;
const axios = axiosModule?.default ?? axiosModule;
const cryptoService = DB_URL
  ? require("../services/crypto.service")
  : null;
/* eslint-enable @typescript-eslint/no-var-requires */

const RUN = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
let sellerSequence = 0;

async function createSeller() {
  sellerSequence += 1;
  return prisma.seller.create({
    data: {
      businessName: `telegram-connect-test-${RUN}-${sellerSequence}`,
    },
  });
}

async function cleanupSeller(sellerId: number) {
  await prisma.channelConnection.deleteMany({ where: { sellerId } });
  await prisma.seller.deleteMany({ where: { id: sellerId } });
}

function makeRequest(sellerId: number, botToken: string) {
  return {
    user: { sellerId },
    body: { botToken },
  } as any;
}

function makeResponse() {
  const response: any = { statusCode: 200, body: null };
  response.status = (code: number) => {
    response.statusCode = code;
    return response;
  };
  response.json = (body: unknown) => {
    response.body = body;
    return response;
  };
  return response;
}

type TelegramMockOptions = {
  webhookOk?: boolean;
  getMeOk?: boolean;
  webhookUrl?: string;
  postError?: Error;
  beforeGet?: () => void;
  beforePost?: (url: string, body: any) => Promise<void>;
};

function mockTelegramApi(
  defaultBotId: number,
  options: TelegramMockOptions = {}
) {
  const originalGet = axios.get;
  const originalPost = axios.post;
  const webhookCalls: Array<{ url: string; body: any }> = [];

  axios.get = async (url: string) => {
    options.beforeGet?.();
    if (url.endsWith("/getWebhookInfo")) {
      return { data: { ok: true, result: { url: options.webhookUrl ?? "" } } };
    }
    const tokenBotId = Number(/\/bot(\d+):/.exec(url)?.[1]);
    const botId =
      Number.isSafeInteger(tokenBotId) && tokenBotId > 0
        ? tokenBotId
        : defaultBotId;

    return {
      data: options.getMeOk === false
        ? { ok: false }
        : {
            ok: true,
            result: {
              id: botId,
              first_name: "Test Bot",
              username: "hypnate_test_bot",
            },
          },
    };
  };

  axios.post = async (url: string, body: any) => {
    webhookCalls.push({ url, body });

    if (options.beforePost) {
      await options.beforePost(url, body);
    }

    if (options.postError) {
      throw options.postError;
    }

    return {
      data: { ok: options.webhookOk !== false },
    };
  };

  return {
    webhookCalls,
    options,
    restore() {
      axios.get = originalGet;
      axios.post = originalPost;
    },
  };
}

const dbTest = (name: string, fn: () => Promise<void>) =>
  test(
    name,
    {
      skip: DB_URL
        ? false
        : "TEST_DATABASE_URL not set — database test skipped (not run, not passed)",
    },
    fn
  );

dbTest(
  "first Telegram connection activates one identity and leaves WhatsApp untouched",
  async () => {
    const seller = await createSeller();
    const whatsapp = await prisma.channelConnection.create({
      data: {
        sellerId: seller.id,
        platform: "WHATSAPP",
        accessToken: "whatsapp-token-sentinel",
        isActive: true,
      },
    });
    const api = mockTelegramApi(123456);

    try {
      const response = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:test-token"),
        response
      );

      assert.equal(response.statusCode, 200);

      const telegramRows = await prisma.channelConnection.findMany({
        where: { sellerId: seller.id, platform: "TELEGRAM" },
      });

      assert.equal(telegramRows.length, 1);
      assert.equal(telegramRows[0].isActive, true);
      assert.equal(telegramRows[0].externalAccountId, "123456");
      assert.equal(
        cryptoService.decrypt(telegramRows[0].accessToken ?? ""),
        "123456:test-token"
      );
      assert.equal(api.webhookCalls.length, 1);
      assert.equal(
        api.webhookCalls[0].body.secret_token,
        cryptoService.decrypt(telegramRows[0].webhookSecret)
      );

      const unchangedWhatsApp =
        await prisma.channelConnection.findUnique({
          where: { id: whatsapp.id },
        });

      assert.equal(unchangedWhatsApp?.id, whatsapp.id);
      assert.equal(
        unchangedWhatsApp?.accessToken,
        "whatsapp-token-sentinel"
      );
      assert.equal(unchangedWhatsApp?.isActive, true);
    } finally {
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "same-bot token rotation preserves connection ID and webhook secret",
  async () => {
    const seller = await createSeller();
    const originalSecret = "existing-telegram-webhook-secret";
    const existing = await prisma.channelConnection.create({
      data: {
        sellerId: seller.id,
        platform: "TELEGRAM",
        accessToken: cryptoService.encrypt("123456:old-token"),
        webhookSecret: cryptoService.encrypt(originalSecret),
        webhookUrl: "https://example.test/api/webhooks/telegram/old",
        isActive: true,
        externalAccountId: null,
      },
    });
    const api = mockTelegramApi(123456);

    try {
      const response = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:rotated-token"),
        response
      );

      assert.equal(response.statusCode, 200);

      const updated = await prisma.channelConnection.findUnique({
        where: { id: existing.id },
      });

      assert.equal(updated?.id, existing.id);
      assert.equal(updated?.externalAccountId, "123456");
      assert.equal(
        cryptoService.decrypt(updated?.accessToken ?? ""),
        "123456:rotated-token"
      );
      assert.equal(
        cryptoService.decrypt(updated?.webhookSecret ?? ""),
        originalSecret
      );
      assert.equal(updated?.isActive, true);
      assert.equal(api.webhookCalls.length, 1);
      assert.equal(api.webhookCalls[0].body.secret_token, originalSecret);
    } finally {
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "concurrent same-bot token rotations serialize webhook registration and stored credentials",
  async () => {
    const seller = await createSeller();
    const originalSecret = "concurrent-rotation-stable-secret";
    const existing = await prisma.channelConnection.create({
      data: {
        sellerId: seller.id,
        platform: "TELEGRAM",
        accessToken: cryptoService.encrypt("123456:initial-token"),
        webhookSecret: cryptoService.encrypt(originalSecret),
        externalAccountId: "123456",
        isActive: true,
      },
    });

    let getMeCalls = 0;
    let postCalls = 0;
    let signalSecondGetMe!: () => void;
    let signalFirstPost!: () => void;
    let releaseFirstPost!: () => void;

    const secondGetMeReached = new Promise<void>((resolve) => {
      signalSecondGetMe = resolve;
    });
    const firstPostStarted = new Promise<void>((resolve) => {
      signalFirstPost = resolve;
    });
    const firstPostGate = new Promise<void>((resolve) => {
      releaseFirstPost = resolve;
    });

    const api = mockTelegramApi(123456, {
      beforeGet: () => {
        getMeCalls += 1;
        if (getMeCalls === 2) signalSecondGetMe();
      },
      beforePost: async () => {
        postCalls += 1;
        if (postCalls === 1) {
          signalFirstPost();
          await firstPostGate;
        }
      },
    });
    const pendingRequests: Promise<unknown>[] = [];

    try {
      const firstResponse = makeResponse();
      const firstRequest = controller.connectTelegram(
        makeRequest(seller.id, "123456:first-rotated-token"),
        firstResponse
      );
      pendingRequests.push(firstRequest);

      // Hold the first request inside setWebhook while the second request
      // verifies its token and attempts to enter the seller's lifecycle.
      await firstPostStarted;

      const secondResponse = makeResponse();
      const secondRequest = controller.connectTelegram(
        makeRequest(seller.id, "123456:second-rotated-token"),
        secondResponse
      );
      pendingRequests.push(secondRequest);

      await secondGetMeReached;
      // Allow the second request to reach the serialized lifecycle before
      // asserting that it has not started a second Telegram API call.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(
        api.webhookCalls.length,
        1,
        "the second webhook request must wait for the first lifecycle"
      );

      releaseFirstPost();
      await Promise.all([firstRequest, secondRequest]);

      assert.equal(firstResponse.statusCode, 200);
      assert.equal(secondResponse.statusCode, 200);
      assert.equal(api.webhookCalls.length, 2);
      assert.match(api.webhookCalls[0].url, /first-rotated-token/);
      assert.match(api.webhookCalls[1].url, /second-rotated-token/);
      assert.equal(
        api.webhookCalls[0].body.secret_token,
        originalSecret
      );
      assert.equal(
        api.webhookCalls[1].body.secret_token,
        originalSecret
      );

      const updated = await prisma.channelConnection.findUnique({
        where: { id: existing.id },
      });

      assert.equal(updated?.id, existing.id);
      assert.equal(
        cryptoService.decrypt(updated?.accessToken ?? ""),
        "123456:second-rotated-token"
      );
      assert.equal(
        cryptoService.decrypt(updated?.webhookSecret ?? ""),
        originalSecret
      );
      assert.equal(updated?.isActive, true);
    } finally {
      // Prevent a failed assertion from leaving the first request blocked.
      releaseFirstPost();
      if (pendingRequests.length > 0) {
        await Promise.allSettled(pendingRequests);
      }
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "Telegram connection waits for a PostgreSQL advisory lock held by another session",
  async () => {
    const seller = await createSeller();
    let signalLockAcquired!: () => void;
    let releaseLock!: () => void;
    let signalGetMe!: () => void;

    const lockAcquired = new Promise<void>((resolve) => {
      signalLockAcquired = resolve;
    });
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const getMeReached = new Promise<void>((resolve) => {
      signalGetMe = resolve;
    });

    const api = mockTelegramApi(123456, {
      beforeGet: signalGetMe,
    });

    let connectRequest: Promise<unknown> | undefined;
    let externalLock: Promise<unknown> | undefined;

    try {
      externalLock = prisma.$transaction(
        async (tx: any) => {
          await tx.$executeRaw`
            SELECT pg_advisory_xact_lock(
              CAST(${0x54474c} AS INTEGER),
              CAST(${seller.id} AS INTEGER)
            )
          `;
          signalLockAcquired();
          await lockGate;
        },
        { maxWait: 10_000, timeout: 30_000 }
      );

      await lockAcquired;

      const response = makeResponse();
      connectRequest = controller.connectTelegram(
        makeRequest(seller.id, "123456:cross-instance-token"),
        response
      );

      await getMeReached;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(
        api.webhookCalls.length,
        0,
        "setWebhook must not run until the PostgreSQL advisory lock is released"
      );

      releaseLock();
      await externalLock;
      await connectRequest;

      assert.equal(response.statusCode, 200);
      assert.equal(api.webhookCalls.length, 1);

      const saved = await prisma.channelConnection.findFirst({
        where: { sellerId: seller.id, platform: "TELEGRAM" },
      });
      assert.equal(saved?.isActive, true);
      assert.equal(
        cryptoService.decrypt(saved?.accessToken ?? ""),
        "123456:cross-instance-token"
      );
    } finally {
      releaseLock();
      const pending = [externalLock, connectRequest].filter(
        (promise): promise is Promise<unknown> => Boolean(promise)
      );
      if (pending.length > 0) await Promise.allSettled(pending);
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "different Telegram bot identity is rejected without changing the connection",
  async () => {
    const seller = await createSeller();
    const existing = await prisma.channelConnection.create({
      data: {
        sellerId: seller.id,
        platform: "TELEGRAM",
        accessToken: cryptoService.encrypt("123456:old-token"),
        webhookSecret: cryptoService.encrypt("stable-secret"),
        externalAccountId: "123456",
        isActive: true,
      },
    });
    const api = mockTelegramApi(654321);

    try {
      const response = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "654321:other-bot-token"),
        response
      );

      assert.equal(response.statusCode, 409);
      assert.equal(api.webhookCalls.length, 0);

      const unchanged = await prisma.channelConnection.findUnique({
        where: { id: existing.id },
      });

      assert.equal(unchanged?.id, existing.id);
      assert.equal(
        cryptoService.decrypt(unchanged?.accessToken ?? ""),
        "123456:old-token"
      );
      assert.equal(
        cryptoService.decrypt(unchanged?.webhookSecret ?? ""),
        "stable-secret"
      );
    } finally {
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "legacy connection without webhook secret persists a new secret before registration",
  async () => {
    const seller = await createSeller();
    const existing = await prisma.channelConnection.create({
      data: {
        sellerId: seller.id,
        platform: "TELEGRAM",
        accessToken: cryptoService.encrypt("123456:old-token"),
        webhookSecret: null,
        externalAccountId: null,
        isActive: true,
      },
    });

    const api = mockTelegramApi(123456, {
      beforePost: async (_url, body) => {
        const row = await prisma.channelConnection.findUnique({
          where: { id: existing.id },
        });

        assert.ok(row?.webhookSecret);
        assert.equal(row?.isActive, false);
        assert.equal(
          cryptoService.decrypt(row?.accessToken ?? ""),
          "123456:new-token"
        );
        assert.equal(
          cryptoService.decrypt(row?.webhookSecret ?? ""),
          body.secret_token
        );
      },
    });

    try {
      const response = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:new-token"),
        response
      );

      assert.equal(response.statusCode, 200);

      const updated = await prisma.channelConnection.findUnique({
        where: { id: existing.id },
      });

      assert.equal(updated?.id, existing.id);
      assert.equal(updated?.isActive, true);
      assert.ok(updated?.webhookSecret);
      assert.equal(api.webhookCalls.length, 1);
    } finally {
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "failed first-time webhook registration retains an inactive retryable reservation",
  async () => {
    const seller = await createSeller();
    const api = mockTelegramApi(123456, { webhookOk: false });

    try {
      const firstResponse = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:test-token"),
        firstResponse
      );

      assert.equal(firstResponse.statusCode, 502);

      const reservation = await prisma.channelConnection.findFirst({
        where: { sellerId: seller.id, platform: "TELEGRAM" },
      });

      assert.ok(reservation);
      assert.equal(reservation?.isActive, false);
      assert.ok(reservation?.webhookSecret);

      api.options.webhookOk = true;

      const retryResponse = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:test-token"),
        retryResponse
      );

      assert.equal(retryResponse.statusCode, 200);

      const recovered = await prisma.channelConnection.findFirst({
        where: { sellerId: seller.id, platform: "TELEGRAM" },
      });

      assert.equal(recovered?.id, reservation?.id);
      assert.equal(recovered?.isActive, true);
      assert.equal(
        recovered?.webhookSecret,
        reservation?.webhookSecret
      );
      assert.equal(api.webhookCalls.length, 2);
    } finally {
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "thrown Telegram network error retains an inactive reservation for retry",
  async () => {
    const seller = await createSeller();
    const api = mockTelegramApi(123456, {
      postError: new Error("simulated network timeout"),
    });

    try {
      const firstResponse = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:test-token"),
        firstResponse
      );

      assert.equal(firstResponse.statusCode, 502);

      const reservation = await prisma.channelConnection.findFirst({
        where: { sellerId: seller.id, platform: "TELEGRAM" },
      });

      assert.ok(reservation);
      assert.equal(reservation?.isActive, false);

      api.options.postError = undefined;

      const retryResponse = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:test-token"),
        retryResponse
      );

      assert.equal(retryResponse.statusCode, 200);

      const recovered = await prisma.channelConnection.findUnique({
        where: { id: reservation?.id },
      });

      assert.equal(recovered?.isActive, true);
      assert.equal(api.webhookCalls.length, 2);
    } finally {
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "invalid bot-token verification does not modify an existing connection",
  async () => {
    const seller = await createSeller();
    const existing = await prisma.channelConnection.create({
      data: {
        sellerId: seller.id,
        platform: "TELEGRAM",
        accessToken: cryptoService.encrypt("123456:old-token"),
        webhookSecret: cryptoService.encrypt("stable-secret"),
        externalAccountId: "123456",
        isActive: true,
      },
    });
    const api = mockTelegramApi(123456, { getMeOk: false });

    try {
      const response = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:invalid-token"),
        response
      );

      assert.equal(response.statusCode, 400);
      assert.equal(api.webhookCalls.length, 0);

      const unchanged = await prisma.channelConnection.findUnique({
        where: { id: existing.id },
      });

      assert.equal(unchanged?.id, existing.id);
      assert.equal(
        cryptoService.decrypt(unchanged?.accessToken ?? ""),
        "123456:old-token"
      );
    } finally {
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "database credential update failure does not call Telegram or alter the existing row",
  async () => {
    const seller = await createSeller();
    const originalSecret = "stable-secret";
    const existing = await prisma.channelConnection.create({
      data: {
        sellerId: seller.id,
        platform: "TELEGRAM",
        accessToken: cryptoService.encrypt("123456:old-token"),
        webhookSecret: cryptoService.encrypt(originalSecret),
        externalAccountId: "123456",
        isActive: true,
      },
    });
    const api = mockTelegramApi(123456);
    const originalUpdate = prisma.channelConnection.update;

    try {
      (prisma.channelConnection as any).update = async () => {
        throw new Error("simulated database update failure");
      };

      const response = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:rotated-token"),
        response
      );

      assert.equal(response.statusCode, 500);
      assert.equal(api.webhookCalls.length, 0);

      const unchanged = await prisma.channelConnection.findUnique({
        where: { id: existing.id },
      });

      assert.equal(unchanged?.id, existing.id);
      assert.equal(
        cryptoService.decrypt(unchanged?.accessToken ?? ""),
        "123456:old-token"
      );
      assert.equal(
        cryptoService.decrypt(unchanged?.webhookSecret ?? ""),
        originalSecret
      );
    } finally {
      (prisma.channelConnection as any).update = originalUpdate;
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "activation database failure leaves a retryable inactive connection",
  async () => {
    const seller = await createSeller();
    const api = mockTelegramApi(123456);
    const originalUpdate = prisma.channelConnection.update;

    try {
      (prisma.channelConnection as any).update = async (args: any) => {
        if (args?.data?.isActive === true) {
          throw new Error("simulated activation database failure");
        }
        return originalUpdate.call(prisma.channelConnection, args);
      };

      const firstResponse = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:test-token"),
        firstResponse
      );

      assert.equal(firstResponse.statusCode, 500);
      assert.equal(api.webhookCalls.length, 1);

      const reservation = await prisma.channelConnection.findFirst({
        where: { sellerId: seller.id, platform: "TELEGRAM" },
      });

      assert.ok(reservation);
      assert.equal(reservation?.isActive, false);

      (prisma.channelConnection as any).update = originalUpdate;

      const retryResponse = makeResponse();
      await controller.connectTelegram(
        makeRequest(seller.id, "123456:test-token"),
        retryResponse
      );

      assert.equal(retryResponse.statusCode, 200);

      const recovered = await prisma.channelConnection.findUnique({
        where: { id: reservation?.id },
      });

      assert.equal(recovered?.id, reservation?.id);
      assert.equal(recovered?.isActive, true);
      assert.equal(api.webhookCalls.length, 2);
    } finally {
      (prisma.channelConnection as any).update = originalUpdate;
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);

dbTest(
  "concurrent first-time attempts for different bots create only one identity",
  async () => {
    const seller = await createSeller();
    const api = mockTelegramApi(123456);

    try {
      const firstResponse = makeResponse();
      const secondResponse = makeResponse();

      await Promise.all([
        controller.connectTelegram(
          makeRequest(seller.id, "123456:first-token"),
          firstResponse
        ),
        controller.connectTelegram(
          makeRequest(seller.id, "654321:second-token"),
          secondResponse
        ),
      ]);

      const rows = await prisma.channelConnection.findMany({
        where: { sellerId: seller.id, platform: "TELEGRAM" },
      });

      assert.equal(rows.length, 1);
      assert.ok([200, 409].includes(firstResponse.statusCode));
      assert.ok([200, 409].includes(secondResponse.statusCode));
      assert.equal(
        [firstResponse.statusCode, secondResponse.statusCode].filter(
          (status) => status === 200
        ).length,
        1
      );
      assert.equal(
        [firstResponse.statusCode, secondResponse.statusCode].filter(
          (status) => status === 409
        ).length,
        1
      );
      assert.equal(api.webhookCalls.length, 1);
    } finally {
      api.restore();
      await cleanupSeller(seller.id);
    }
  }
);


dbTest("two sellers cannot register the same Telegram bot, including a retained inactive reservation", async () => {
  const first = await createSeller();
  const second = await createSeller();
  const api = mockTelegramApi(123456, { webhookOk: false });
  try {
    const a = makeResponse();
    const b = makeResponse();
    await Promise.all([
      controller.connectTelegram(makeRequest(first.id, "123456:first-token"), a),
      controller.connectTelegram(makeRequest(second.id, "123456:second-token"), b),
    ]);
    assert.deepEqual([a.statusCode, b.statusCode].sort(), [409, 502]);
    assert.equal(api.webhookCalls.length, 1);
    const rows = await prisma.channelConnection.findMany({
      where: { sellerId: { in: [first.id, second.id] }, platform: "TELEGRAM" },
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].isActive, false);
  } finally {
    api.restore();
    await cleanupSeller(first.id);
    await cleanupSeller(second.id);
  }
});

dbTest("status is seller-scoped and excludes tokens, secrets and webhook URL", async () => {
  const seller = await createSeller();
  const other = await createSeller();
  const api = mockTelegramApi(123456);
  try {
    await controller.connectTelegram(makeRequest(seller.id, "123456:private-token"), makeResponse());
    const status = makeResponse();
    await controller.getTelegramStatus(makeRequest(seller.id, ""), status);
    assert.equal(status.statusCode, 200);
    assert.equal(status.body.connected, true);
    assert.equal(status.body.botUsername, "hypnate_test_bot");
    assert.equal(status.body.connectionStatus, "ACTIVE");
    for (const field of ["accessToken", "webhookSecret", "webhookUrl", "metadata"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(status.body, field), false);
    }
    assert.ok(!JSON.stringify(status.body).includes("private-token"));
    const otherStatus = makeResponse();
    await controller.getTelegramStatus(makeRequest(other.id, ""), otherStatus);
    assert.equal(otherStatus.body.connected, false);
    assert.equal(otherStatus.body.connectionStatus, "NOT_CONNECTED");
    const unauthorized = makeResponse();
    await controller.getTelegramStatus({ user: {} }, unauthorized);
    assert.equal(unauthorized.statusCode, 401);
  } finally {
    api.restore();
    await cleanupSeller(seller.id);
    await cleanupSeller(other.id);
  }
});

dbTest("revalidation checks the real webhook URL and marks a misdirected bot inactive", async () => {
  const seller = await createSeller();
  const api = mockTelegramApi(123456);
  try {
    const connected = makeResponse();
    await controller.connectTelegram(makeRequest(seller.id, "123456:test-token"), connected);
    assert.equal(connected.statusCode, 200);
    api.options.webhookUrl = connected.body.webhookUrl;
    const verified = makeResponse();
    await controller.validateTelegramConnection(makeRequest(seller.id, ""), verified);
    assert.equal(verified.statusCode, 200);
    assert.equal(verified.body.valid, true);
    api.options.webhookUrl = "https://elsewhere.example/webhook";
    const invalid = makeResponse();
    await controller.validateTelegramConnection(makeRequest(seller.id, ""), invalid);
    assert.equal(invalid.statusCode, 409);
    const status = makeResponse();
    await controller.getTelegramStatus(makeRequest(seller.id, ""), status);
    assert.equal(status.body.connectionStatus, "RECONNECT_REQUIRED");
    assert.equal(status.body.connected, false);
  } finally {
    api.restore();
    await cleanupSeller(seller.id);
  }
});

dbTest("disconnect is durable, retryable, and retains the same bot identity for reconnect", async () => {
  const seller = await createSeller();
  const api = mockTelegramApi(123456);
  try {
    const connected = makeResponse();
    await controller.connectTelegram(makeRequest(seller.id, "123456:test-token"), connected);
    assert.equal(connected.statusCode, 200);
    api.options.webhookUrl = connected.body.webhookUrl;
    const original = await prisma.channelConnection.findFirst({ where: { sellerId: seller.id, platform: "TELEGRAM" } });
    api.options.postError = new Error("provider unreachable");
    const failed = makeResponse();
    await controller.disconnectTelegram(makeRequest(seller.id, ""), failed);
    assert.equal(failed.statusCode, 502);
    let row = await prisma.channelConnection.findUnique({ where: { id: original.id } });
    assert.equal(row.isActive, false);
    assert.ok(row.accessToken);
    api.options.postError = undefined;
    const disconnected = makeResponse();
    await controller.disconnectTelegram(makeRequest(seller.id, ""), disconnected);
    assert.equal(disconnected.statusCode, 200);
    assert.equal(disconnected.body.connectionStatus, "DISCONNECTED");
    row = await prisma.channelConnection.findUnique({ where: { id: original.id } });
    assert.equal(row.externalAccountId, "123456");
    assert.equal(row.accessToken, null);
    assert.equal(row.webhookSecret, null);
    assert.equal(row.webhookUrl, null);
    assert.equal(api.webhookCalls.filter(call => call.url.endsWith("/deleteWebhook")).length, 2);
    const repeated = makeResponse();
    await controller.disconnectTelegram(makeRequest(seller.id, ""), repeated);
    assert.equal(repeated.statusCode, 200);
    assert.equal(api.webhookCalls.filter(call => call.url.endsWith("/deleteWebhook")).length, 2);
    const reconnected = makeResponse();
    await controller.connectTelegram(makeRequest(seller.id, "123456:new-token"), reconnected);
    assert.equal(reconnected.statusCode, 200);
    row = await prisma.channelConnection.findUnique({ where: { id: original.id } });
    assert.equal(row.isActive, true);
    assert.equal(row.externalAccountId, "123456");
  } finally {
    api.restore();
    await cleanupSeller(seller.id);
  }
});

dbTest("disconnect never deletes an unrelated external webhook", async () => {
  const seller = await createSeller();
  const api = mockTelegramApi(123456, { webhookUrl: "https://other.example/bot" });
  try {
    await controller.connectTelegram(makeRequest(seller.id, "123456:test-token"), makeResponse());
    const response = makeResponse();
    await controller.disconnectTelegram(makeRequest(seller.id, ""), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.connected, false);
    assert.equal(api.webhookCalls.filter(call => call.url.endsWith("/deleteWebhook")).length, 0);
  } finally {
    api.restore();
    await cleanupSeller(seller.id);
  }
});

dbTest("canonical webhook receives once and the Conversations send path records the Telegram provider ID", async () => {
  const seller = await createSeller();
  const api = mockTelegramApi(123456);
  const express = require("express");
  const router = require("../routes/webhook/telegram").default;
  const app = express();
  app.use(express.json());
  app.use("/api/webhooks/telegram", router);
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      if (server.listening) resolve();
      else {
        server.once("listening", resolve);
        server.once("error", reject);
      }
    });
    const response = makeResponse();
    await controller.connectTelegram(makeRequest(seller.id, "123456:test-token"), response);
    assert.equal(response.statusCode, 200);
    const registered = api.webhookCalls[0];
    assert.deepEqual(registered.body.allowed_updates, ["message", "edited_message"]);
    const port = (server.address() as { port: number }).port;
    const callback = `http://127.0.0.1:${port}${new URL(registered.body.url).pathname}`;
    const update = {
      update_id: 987654,
      message: {
        message_id: 1, chat: { id: 456789, type: "private" },
        from: { id: 456789, first_name: "Test Customer", is_bot: false },
        date: Math.floor(Date.now() / 1000), text: "Hello Hypnate",
      },
    };
    const post = (secret?: string) => fetch(callback, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(secret ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {}) },
      body: JSON.stringify(update),
    });
    assert.equal((await post()).status, 401);
    assert.equal((await post("wrong-secret")).status, 401);
    assert.equal((await post(registered.body.secret_token)).status, 200);
    assert.equal((await post(registered.body.secret_token)).status, 200);
    const conversation = await prisma.conversation.findFirst({ where: { sellerId: seller.id, platform: "TELEGRAM" } });
    assert.ok(conversation);
    assert.equal(conversation.unreadCount, 1);
    const messages = await prisma.message.findMany({ where: { conversationId: conversation.id } });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].text, "Hello Hypnate");

    // Exercise the actual Conversations API handler (not the old standalone
    // Telegram send handler). The HTTP provider is still stubbed.
    const conversationController = require("./conversation.controller");
    let outboundCalls = 0;
    axios.post = async (url: string, body: any) => {
      assert.ok(url.endsWith("/sendMessage"));
      assert.equal(body.chat_id, "456789");
      assert.equal(body.text, "Hello customer");
      outboundCalls += 1;
      return { data: { ok: true, result: { message_id: 2 } } };
    };
    const sendReq = {
      user: { sellerId: seller.id },
      params: { id: String(conversation.id) },
      body: { text: "Hello customer" },
      app: { get: () => undefined },
    };
    const sendRes = makeResponse();
    await conversationController.sendMessage(sendReq, sendRes, (error: unknown) => { throw error; });
    assert.equal(sendRes.statusCode, 200);
    assert.equal(sendRes.body.externalMessageId, "2");
    assert.equal(outboundCalls, 1);
    const outbound = await prisma.message.findFirst({
      where: { conversationId: conversation.id, direction: "OUTBOUND" },
    });
    assert.equal(outbound.externalMessageId, "2");
    axios.post = async () => ({ data: { ok: false } });
    const failedSend = makeResponse();
    await conversationController.sendMessage(sendReq, failedSend, (error: unknown) => { throw error; });
    assert.equal(failedSend.statusCode, 502);
    assert.equal(await prisma.message.count({ where: { conversationId: conversation.id, direction: "OUTBOUND" } }), 1);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    api.restore();
    await prisma.telegramWebhookUpdate.deleteMany({ where: { sellerId: seller.id } });
    await prisma.conversation.deleteMany({ where: { sellerId: seller.id } });
    await cleanupSeller(seller.id);
  }
});


dbTest("explicit local release of an unused disabled reservation permits a new bot and rejects old authenticated deliveries", async () => {
  const seller = await createSeller();
  const api = mockTelegramApi(123456);
  try {
    const first = makeResponse();
    await controller.connectTelegram(makeRequest(seller.id, "123456:old-token"), first);
    assert.equal(first.statusCode, 200);
    const original = await prisma.channelConnection.findFirst({ where: { sellerId: seller.id, platform: "TELEGRAM" } });
    // No local release of active bots or unconfirmed removal.
    const release = (id: number, confirm: boolean) => {
      const response = makeResponse();
      return controller.releaseUnusedTelegramReservation({ user: { sellerId: seller.id }, body: { reservationId: id, confirm } }, response).then(() => response);
    };
    assert.equal((await release(original.id, false)).statusCode, 400);
    assert.equal((await release(original.id, true)).statusCode, 409);
    api.options.webhookUrl = first.body.webhookUrl;
    api.options.postError = new Error("old provider token unavailable");
    const failed = makeResponse();
    await controller.disconnectTelegram(makeRequest(seller.id, ""), failed);
    assert.equal(failed.statusCode, 502);
    assert.equal((await prisma.channelConnection.findUnique({ where: { id: original.id } })).isActive, false);
    assert.equal((await release(original.id + 100000, true)).statusCode, 409);
    const result = await release(original.id, true);
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.released, true);
    assert.equal(result.body.remoteCleanupConfirmed, false);
    assert.equal(result.body.hasReservation, false);
    assert.equal(await prisma.channelConnection.findUnique({ where: { id: original.id } }), null);
    api.options.postError = undefined;
    const second = makeResponse();
    await controller.connectTelegram(makeRequest(seller.id, "654321:new-token"), second);
    assert.equal(second.statusCode, 200);
    const current = await prisma.channelConnection.findFirst({ where: { sellerId: seller.id, platform: "TELEGRAM" } });
    assert.notEqual(current.id, original.id);
    assert.equal(current.externalAccountId, "654321");
    assert.equal(current.isActive, true);
    const incoming = require("./webhook/telegram/incoming.controller");
    // Simulate webhook middleware accepting the old secret before retirement,
    // with its claim delayed until after the new reservation was activated.
    const stale = await incoming.acquireVerifiedTelegramClaim(seller.id, 777001, new Date(), {
      id: original.id, webhookSecret: original.webhookSecret,
    });
    assert.equal(stale, null);
    assert.equal(await prisma.telegramWebhookUpdate.count({ where: { sellerId: seller.id } }), 0);
    const fresh = await incoming.acquireVerifiedTelegramClaim(seller.id, 777001, new Date(), {
      id: current.id, webhookSecret: current.webhookSecret,
    });
    assert.equal(fresh.outcome, "owned");
  } finally {
    api.restore();
    await prisma.telegramWebhookUpdate.deleteMany({ where: { sellerId: seller.id } });
    await cleanupSeller(seller.id);
  }
});

dbTest("local release rejects existing Telegram conversations or previously claimed webhook updates", async () => {
  const seller = await createSeller();
  try {
    const connection = await prisma.channelConnection.create({ data: {
      sellerId: seller.id, platform: "TELEGRAM", externalAccountId: "123456",
      isActive: false,
    } });
    const release = async () => {
      const res = makeResponse();
      await controller.releaseUnusedTelegramReservation({ user: { sellerId: seller.id }, body: {
        reservationId: connection.id, confirm: true,
      } }, res);
      return res;
    };
    const conversation = await prisma.conversation.create({ data: {
      sellerId: seller.id, platform: "TELEGRAM", customerName: "Test", externalUserId: "123",
      externalThreadId: String(connection.id),
    } });
    let response = await release();
    assert.equal(response.statusCode, 409);
    assert.equal(response.body.code, "TELEGRAM_HISTORY_EXISTS");
    assert.ok(await prisma.conversation.findUnique({ where: { id: conversation.id } }));
    await prisma.conversation.delete({ where: { id: conversation.id } });
    await prisma.telegramWebhookUpdate.create({ data: { sellerId: seller.id, updateId: 777002, status: "FAILED" } });
    response = await release();
    assert.equal(response.statusCode, 409);
    assert.equal(response.body.code, "TELEGRAM_HISTORY_EXISTS");
    assert.ok(await prisma.channelConnection.findUnique({ where: { id: connection.id } }));
    assert.equal(await prisma.telegramWebhookUpdate.count({ where: { sellerId: seller.id } }), 1);
  } finally {
    await prisma.conversation.deleteMany({ where: { sellerId: seller.id, platform: "TELEGRAM" } });
    await prisma.telegramWebhookUpdate.deleteMany({ where: { sellerId: seller.id } });
    await cleanupSeller(seller.id);
  }
});

dbTest("release cannot remove another seller's Telegram reservation", async () => {
  const first = await createSeller();
  const second = await createSeller();
  try {
    const other = await prisma.channelConnection.create({ data: {
      sellerId: second.id, platform: "TELEGRAM", externalAccountId: "123456", isActive: false,
    } });
    const response = makeResponse();
    await controller.releaseUnusedTelegramReservation({
      user: { sellerId: first.id }, body: { confirm: true, reservationId: other.id },
    }, response);
    assert.equal(response.statusCode, 409);
    assert.ok(await prisma.channelConnection.findUnique({ where: { id: other.id } }));
  } finally {
    await cleanupSeller(first.id);
    await cleanupSeller(second.id);
  }
});

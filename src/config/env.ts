import "dotenv/config";
import { z } from "zod";

const optionalUrl = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim() === ""
      ? undefined
      : value,
  z.string().trim().url().optional()
);

const optionalString = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim() === ""
      ? undefined
      : value,
  z.string().trim().optional()
);

const envSchema = z.object({
  // ---------------------------------------------------------------------------
  // Application
  // ---------------------------------------------------------------------------

  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  PORT: z.coerce
    .number()
    .int()
    .positive()
    .default(4000),

  // ---------------------------------------------------------------------------
  // Database
  // ---------------------------------------------------------------------------

  DATABASE_URL: z
    .string()
    .trim()
    .min(1, "DATABASE_URL is required")
    .url("DATABASE_URL must be a valid URL"),

  // ---------------------------------------------------------------------------
  // Authentication / Security
  // ---------------------------------------------------------------------------

  JWT_SECRET: z
    .string()
    .trim()
    .min(32, "JWT_SECRET must be at least 32 characters"),

  REFRESH_SECRET: z
    .string()
    .trim()
    .min(32, "REFRESH_SECRET must be at least 32 characters"),

  ENCRYPTION_KEY: z
    .string()
    .trim()
    .min(32, "ENCRYPTION_KEY must be at least 32 characters"),

  INTERNAL_API_KEY: z
    .string()
    .trim()
    .min(32, "INTERNAL_API_KEY must be at least 32 characters"),

  // ---------------------------------------------------------------------------
  // Frontend / CORS
  // ---------------------------------------------------------------------------

  FRONTEND_URL: z
    .string()
    .trim()
    .url("FRONTEND_URL must be a valid URL"),

  // ---------------------------------------------------------------------------
  // Email / Contact
  // ---------------------------------------------------------------------------

  RESEND_API_KEY: z
    .string()
    .trim()
    .min(1, "RESEND_API_KEY is required"),

  CONTACT_NOTIFICATION_EMAIL: z
    .string()
    .trim()
    .email(
      "CONTACT_NOTIFICATION_EMAIL must be a valid email"
    ),

  CONTACT_FROM_EMAIL: z
    .string()
    .trim()
    .min(1, "CONTACT_FROM_EMAIL is required"),

  // ---------------------------------------------------------------------------
  // Meta / WhatsApp
  // ---------------------------------------------------------------------------

  META_APP_ID: z
    .string()
    .trim()
    .min(1, "META_APP_ID is required"),

  META_APP_SECRET: z
    .string()
    .trim()
    .min(1, "META_APP_SECRET is required"),

  META_REDIRECT_URI: z
    .string()
    .trim()
    .url("META_REDIRECT_URI must be a valid URL"),

  META_GRAPH_VERSION: z
    .string()
    .trim()
    .default("v25.0"),

  // Optional until the Instagram app and webhook are configured.
  INSTAGRAM_APP_ID: optionalString,
  INSTAGRAM_APP_SECRET: optionalString,
  INSTAGRAM_REDIRECT_URI: optionalUrl,
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: optionalString,
  INSTAGRAM_WEBHOOK_APP_SECRET: optionalString,
  INSTAGRAM_GRAPH_VERSION: z.string().trim().default("v25.0"),
  // Validated at media-send time so a bad optional value cannot disable
  // unrelated integrations or the whole service at startup.
  INSTAGRAM_MEDIA_BASE_URL: optionalString,

  // Messenger is optional until its own Page webhook and OAuth are configured.
  FACEBOOK_APP_ID: optionalString,
  FACEBOOK_APP_SECRET: optionalString,
  FACEBOOK_REDIRECT_URI: optionalUrl,
  FACEBOOK_WEBHOOK_VERIFY_TOKEN: optionalString,
  FACEBOOK_GRAPH_VERSION: z.string().trim().default("v25.0"),
  FACEBOOK_LOGIN_CONFIG_ID: optionalString,

  WHATSAPP_VERIFY_TOKEN: z
    .string()
    .trim()
    .min(
      16,
      "WHATSAPP_VERIFY_TOKEN must be at least 16 characters"
    ),

  // ---------------------------------------------------------------------------
  // Webhooks
  // ---------------------------------------------------------------------------

  WEBHOOK_BASE_URL: z
    .string()
    .trim()
    .url("WEBHOOK_BASE_URL must be a valid URL"),

  // ---------------------------------------------------------------------------
  // Telegram
  // ---------------------------------------------------------------------------
  // No global Telegram bot token is required here.
  // Telegram credentials are stored per ChannelConnection.

  // ---------------------------------------------------------------------------
  // AI / Workers
  // ---------------------------------------------------------------------------

  PYTHON_WORKER_URL: optionalUrl,

  GROQ_API_KEY: optionalString,

  GROQ_MODEL: z
    .string()
    .trim()
    .default("llama-3.3-70b-versatile"),

  // ---------------------------------------------------------------------------
  // Redis
  // ---------------------------------------------------------------------------

  REDIS_URL: optionalUrl,

  // ---------------------------------------------------------------------------
  // Cloudinary
  // ---------------------------------------------------------------------------

  CLOUDINARY_CLOUD_NAME: optionalString,
  CLOUDINARY_API_KEY: optionalString,
  CLOUDINARY_API_SECRET: optionalString,

  // ---------------------------------------------------------------------------
  // Cloudflare R2 — opt-in, with an old-image-compatible mirror mode.
  MEDIA_STORAGE_MODE: z.enum(["cloudinary", "r2-mirror", "r2"]).default("cloudinary"),
  R2_ACCOUNT_ID: optionalString,
  R2_ACCESS_KEY_ID: optionalString,
  R2_SECRET_ACCESS_KEY: optionalString,
  R2_PUBLIC_BUCKET: optionalString,
  R2_PRIVATE_BUCKET: optionalString,
  R2_PUBLIC_BASE_URL: optionalUrl,

  // ---------------------------------------------------------------------------
  // Authentication configuration
  // ---------------------------------------------------------------------------

  TOKEN_EXPIRY: z
    .string()
    .trim()
    .default("7d"),

  SALT_ROUNDS: z.coerce
    .number()
    .int()
    .min(10)
    .max(15)
    .default(10),

  // ---------------------------------------------------------------------------
  // Uploads
  // ---------------------------------------------------------------------------

  UPLOADS_DIR: z
    .string()
    .trim()
    .default("./uploads"),

  MAX_FILE_SIZE: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024),

  MAX_CATALOG_FILE_SIZE: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 1024 * 1024),

  // ---------------------------------------------------------------------------
  // Payments
  // ---------------------------------------------------------------------------

  RAZORPAY_KEY_ID: optionalString,

  RAZORPAY_KEY_SECRET: optionalString,

  RAZORPAY_WEBHOOK_SECRET: optionalString,

  RAZORPAY_PLAN_STARTER_MONTHLY: optionalString,
  RAZORPAY_PLAN_PRO_MONTHLY: optionalString,
  RAZORPAY_PLAN_BUSINESS_MONTHLY: optionalString,
  RAZORPAY_PLAN_STARTER_YEARLY: optionalString,
  RAZORPAY_PLAN_PRO_YEARLY: optionalString,
  RAZORPAY_PLAN_BUSINESS_YEARLY: optionalString,
});

const parsed = envSchema.superRefine((env, ctx) => {
  if (env.MEDIA_STORAGE_MODE !== "r2") {
    for (const path of ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] as const) {
      if (!env[path]) ctx.addIssue({ code: "custom", path: [path], message: "Required for legacy or mirror media storage" });
    }
  }
  if (env.MEDIA_STORAGE_MODE === "cloudinary") return;
  const requireField = (path: string, valid: boolean) => {
    if (!valid) ctx.addIssue({ code: "custom", path: [path], message: "Valid R2 configuration required" });
  };
  requireField("R2_ACCOUNT_ID", /^[a-f0-9]{32}$/i.test(env.R2_ACCOUNT_ID ?? ""));
  requireField("R2_ACCESS_KEY_ID", Boolean(env.R2_ACCESS_KEY_ID));
  requireField("R2_SECRET_ACCESS_KEY", Boolean(env.R2_SECRET_ACCESS_KEY));
  const bucket = (value?: string) => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value ?? "");
  requireField("R2_PUBLIC_BUCKET", bucket(env.R2_PUBLIC_BUCKET));
  requireField("R2_PRIVATE_BUCKET", bucket(env.R2_PRIVATE_BUCKET) && env.R2_PRIVATE_BUCKET !== env.R2_PUBLIC_BUCKET);
  let validOrigin = false;
  try {
    const u = new URL(env.R2_PUBLIC_BASE_URL ?? "");
    validOrigin = u.protocol === "https:" && !u.username && !u.password &&
      !u.port && u.pathname === "/" && !u.search && !u.hash;
  } catch { /* Invalid origin. */ }
  requireField("R2_PUBLIC_BASE_URL", validOrigin);
}).safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((issue) => {
      const path =
        issue.path.length > 0
          ? issue.path.join(".")
          : "environment";

      return `${path}: ${issue.message}`;
    })
    .join("\n");

  throw new Error(
    `Environment validation failed:\n${issues}`
  );
}

export const ENV = parsed.data;

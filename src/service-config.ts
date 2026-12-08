export interface JudgeVoiceConfig {
  accountSid: string;
  apiKeySid: string;
  apiKeySecret: string;
  from: string;
}

export interface PayGuardServiceConfig {
  host: string;
  port: number;
  publicBaseUrl: string;
  twilioAuthToken: string;
  dbPath: string;
  pinHmacKey: string;
  voice?: JudgeVoiceConfig;
  dailyCallbackCap: number;
  dailyInboundCap: number;
  inboundCallLimitMs: number;
}

export const DEFAULT_DAILY_CALLBACK_CAP = 25;
export const DEFAULT_DAILY_INBOUND_CAP = 20;
export const DEFAULT_INBOUND_CALL_LIMIT_MS = 90_000;

const REQUIRED_ENV = [
  "PORT",
  "PAYGUARD_PUBLIC_BASE_URL",
  "PAYGUARD_DB_PATH",
  "PAYGUARD_PIN_HMAC_KEY",
] as const;

export function loadServiceConfig(env: Record<string, string | undefined>): PayGuardServiceConfig {
  const missing = REQUIRED_ENV.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing required env: ${missing.join(", ")}`);
  }

  const twilioAuthToken = env.TWILIO_AUTH_TOKEN?.trim() ?? "";
  const accountSid = env.TWILIO_ACCOUNT_SID?.trim();
  const apiKeySid = env.TWILIO_API_KEY_SID?.trim();
  const apiKeySecret = env.TWILIO_API_KEY_SECRET?.trim();
  const from = env.TWILIO_PHONE_NUMBER?.trim();
  const voice = twilioAuthToken && accountSid && apiKeySid && apiKeySecret && from
    ? { accountSid, apiKeySid, apiKeySecret, from }
    : undefined;

  // Twilio signs the exact public URL; only credential-free loopback permits plain HTTP.
  const publicBaseUrl = (env.PAYGUARD_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  let parsedBase: URL | null = null;
  try {
    parsedBase = new URL(publicBaseUrl);
  } catch {
    parsedBase = null;
  }
  const isLocalReplay = !twilioAuthToken && parsedBase?.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(parsedBase.hostname);
  if (!parsedBase || (!isLocalReplay && parsedBase.protocol !== "https:") ||
      parsedBase.pathname !== "/" || parsedBase.search || parsedBase.hash || parsedBase.username || parsedBase.password) {
    throw new Error("PAYGUARD_PUBLIC_BASE_URL must be an https:// origin");
  }

  const port = Number(env.PORT?.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  const host = env.HOST?.trim() ?? "";
  const dailyCapEnv = env.PAYGUARD_DAILY_CALLBACK_CAP?.trim();
  const dailyCallbackCap = dailyCapEnv ? Number(dailyCapEnv) : DEFAULT_DAILY_CALLBACK_CAP;
  if (!Number.isSafeInteger(dailyCallbackCap) || dailyCallbackCap < 1) {
    throw new Error("PAYGUARD_DAILY_CALLBACK_CAP must be a positive integer");
  }

  const dailyInboundCapEnv = env.PAYGUARD_DAILY_INBOUND_CAP?.trim();
  const dailyInboundCap = dailyInboundCapEnv ? Number(dailyInboundCapEnv) : DEFAULT_DAILY_INBOUND_CAP;
  if (!Number.isSafeInteger(dailyInboundCap) || dailyInboundCap < 1) {
    throw new Error("PAYGUARD_DAILY_INBOUND_CAP must be a positive integer");
  }

  const inboundCallLimitEnv = env.PAYGUARD_INBOUND_CALL_LIMIT_MS?.trim();
  const inboundCallLimitMs = inboundCallLimitEnv ? Number(inboundCallLimitEnv) : DEFAULT_INBOUND_CALL_LIMIT_MS;
  if (!Number.isInteger(inboundCallLimitMs) || inboundCallLimitMs < 1 || inboundCallLimitMs > 2_147_483_647) {
    throw new Error("PAYGUARD_INBOUND_CALL_LIMIT_MS must be an integer between 1 and 2147483647");
  }

  return {
    host: host.length > 0 ? host : "127.0.0.1",
    port,
    publicBaseUrl: parsedBase.origin,
    dailyCallbackCap,
    dailyInboundCap,
    inboundCallLimitMs,
    twilioAuthToken,
    dbPath: (env.PAYGUARD_DB_PATH ?? "").trim(),
    pinHmacKey: (env.PAYGUARD_PIN_HMAC_KEY ?? "").trim(),
    ...(voice ? { voice } : {}),
  };
}

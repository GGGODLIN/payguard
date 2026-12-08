export interface PayGuardServiceConfig {
  host: string;
  port: number;
  publicBaseUrl: string;
  twilioAuthToken: string;
  dbPath: string;
  pinHmacKey: string;
}

const REQUIRED_ENV = [
  "TWILIO_AUTH_TOKEN",
  "PAYGUARD_PUBLIC_BASE_URL",
  "PAYGUARD_DB_PATH",
  "PAYGUARD_PIN_HMAC_KEY",
] as const;

const DEFAULT_PORT = 3420;

export function loadServiceConfig(env: Record<string, string | undefined>): PayGuardServiceConfig {
  const missing = REQUIRED_ENV.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing required env: ${missing.join(", ")}`);
  }

  // Twilio signs the exact public URL; a plain-http origin would make every live signature check fail.
  const publicBaseUrl = (env.PAYGUARD_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  let parsedBase: URL | null = null;
  try {
    parsedBase = new URL(publicBaseUrl);
  } catch {
    parsedBase = null;
  }
  if (!parsedBase || parsedBase.protocol !== "https:" || parsedBase.pathname !== "/") {
    throw new Error("PAYGUARD_PUBLIC_BASE_URL must be an https:// origin");
  }

  const rawPort = env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  const host = env.HOST?.trim() ?? "";

  return {
    host: host.length > 0 ? host : "127.0.0.1",
    port,
    publicBaseUrl,
    twilioAuthToken: (env.TWILIO_AUTH_TOKEN ?? "").trim(),
    dbPath: (env.PAYGUARD_DB_PATH ?? "").trim(),
    pinHmacKey: (env.PAYGUARD_PIN_HMAC_KEY ?? "").trim(),
  };
}

import { createPayGuardEngine } from "./core/engine.js";
import { createGroqLlmAdapter } from "./llm/groq-adapter.js";
import { createTwilioRestAdminAdapter } from "./ops/twilio-admin-adapter.js";
import { loadServiceConfig } from "./service-config.js";
import { createTwilioCallbackCreator } from "./twilio/outbound.js";
import { createPayGuardServer, type LlmAdapter } from "./twilio/server.js";

// Without a Groq key every Q&A turn takes the deterministic scripted fallback.
const llmNotConfigured = async (): Promise<never> => {
  throw new Error("LLM_NOT_CONFIGURED");
};
const unconfiguredLlm: LlmAdapter = { answer: llmNotConfigured, answerInbound: llmNotConfigured };
const DEFAULT_GROQ_MODELS = ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"];

async function main(): Promise<void> {
  const config = loadServiceConfig(process.env);
  const engine = createPayGuardEngine({ dbPath: config.dbPath, pinHmacKey: config.pinHmacKey });
  for (const { caseId } of engine.listUnconfirmedIntents()) {
    engine.reconcileAfterRestart(caseId, () => null);
  }
  const splitEnv = (name: string) => process.env[name]?.split(",").map((value) => value.trim()).filter(Boolean);
  const groqKey = process.env.GROQ_API_KEY?.trim();
  const groqModels = splitEnv("GROQ_MODELS");
  const llmAdapter = groqKey
    ? createGroqLlmAdapter({ apiKey: groqKey, models: groqModels?.length ? groqModels : DEFAULT_GROQ_MODELS })
    : unconfiguredLlm;
  const app = createPayGuardServer({
    engine,
    twilioAuthToken: config.twilioAuthToken,
    publicBaseUrl: config.publicBaseUrl,
    dailyInboundCap: config.dailyInboundCap,
    inboundCallLimitMs: config.inboundCallLimitMs,
    llmAdapter,
    hangupCall: config.voice && createTwilioRestAdminAdapter({
      accountSid: config.voice.accountSid,
      authToken: config.twilioAuthToken,
    }).hangupCall,
    judgeBench: {
      live: config.voice && {
        ...config.voice,
        calls: createTwilioCallbackCreator(config.voice.accountSid, config.twilioAuthToken),
      },
      dailyCallbackCap: config.dailyCallbackCap,
      pstnAllowlist: splitEnv("PSTN_ALLOWLIST"),
      pstnOneTimeTokens: splitEnv("PSTN_ONE_TIME_TOKENS"),
    },
  });

  await app.listen({ host: config.host, port: config.port });
  console.log(
    JSON.stringify({
      event: "listening",
      host: config.host,
      port: config.port,
      publicBaseUrl: config.publicBaseUrl,
      llm: groqKey ? "GROQ" : "UNCONFIGURED",
    }),
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(JSON.stringify({ event: "shutdown", signal }));
    await app.close();
    engine.close();
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  process.exitCode = 1;
});

import { createPayGuardEngine } from "./core/engine.js";
import { loadServiceConfig } from "./service-config.js";
import { createTwilioCallbackCreator, createTwilioCallHangup } from "./twilio/outbound.js";
import { createPayGuardServer, type LlmAdapter } from "./twilio/server.js";

// Keep Q&A on the scripted fallback until an LLM provider is configured.
const unconfiguredLlm: LlmAdapter = {
  answer: async () => {
    throw new Error("LLM_NOT_CONFIGURED");
  },
};

async function main(): Promise<void> {
  const config = loadServiceConfig(process.env);
  const engine = createPayGuardEngine({ dbPath: config.dbPath, pinHmacKey: config.pinHmacKey });
  for (const { caseId } of engine.listUnconfirmedIntents()) {
    engine.reconcileAfterRestart(caseId, () => null);
  }
  const splitEnv = (name: string) => process.env[name]?.split(",").map((value) => value.trim()).filter(Boolean);
  const app = createPayGuardServer({
    engine,
    twilioAuthToken: config.twilioAuthToken,
    publicBaseUrl: config.publicBaseUrl,
    llmAdapter: unconfiguredLlm,
    hangupCall: config.voice ? createTwilioCallHangup(config.voice.accountSid, config.twilioAuthToken) : undefined,
    judgeBench: {
      live: config.voice && {
        ...config.voice,
        calls: createTwilioCallbackCreator(config.voice.accountSid, config.twilioAuthToken),
      },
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
      llm: "UNCONFIGURED",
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

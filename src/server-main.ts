import { createPayGuardEngine } from "./core/engine.js";
import { loadServiceConfig } from "./service-config.js";
import { createPayGuardServer, type LlmAdapter } from "./twilio/server.js";

// No LLM provider is wired yet (Ticket 05); every Q&A turn takes the deterministic scripted fallback.
const unconfiguredLlm: LlmAdapter = {
  answer: async () => {
    throw new Error("LLM_NOT_CONFIGURED");
  },
};

async function main(): Promise<void> {
  const config = loadServiceConfig(process.env);
  const engine = createPayGuardEngine({ dbPath: config.dbPath, pinHmacKey: config.pinHmacKey });
  const app = createPayGuardServer({
    engine,
    twilioAuthToken: config.twilioAuthToken,
    publicBaseUrl: config.publicBaseUrl,
    llmAdapter: unconfiguredLlm,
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

import twilio from "twilio";
import { createPayGuardEngine } from "../core/engine.js";
import { runSelfLoopProbe } from "../ops/live-probe.js";
import { redactErrorMessage } from "../ops/twilio-admin-adapter.js";

async function main(): Promise<void> {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const ownNumber = process.env.TWILIO_PHONE_NUMBER;
  const publicBaseUrl = process.env.PAYGUARD_PUBLIC_BASE_URL;
  const dbPath = process.env.PAYGUARD_DB_PATH;
  if (!accountSid || !authToken || !ownNumber || !publicBaseUrl || !dbPath) {
    throw new Error(
      "Missing required env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, PAYGUARD_PUBLIC_BASE_URL, PAYGUARD_DB_PATH",
    );
  }

  const client = twilio(accountSid, authToken);
  const engine = createPayGuardEngine({ dbPath });
  try {
    const result = await runSelfLoopProbe({
      engine,
      ownNumber,
      publicBaseUrl,
      clientIdentity: process.env.PAYGUARD_PROBE_CLIENT_IDENTITY,
      secretsToRedact: [authToken],
      calls: {
        createCall: async (req) => {
          const call = await client.calls.create({
            to: req.to,
            from: req.from,
            url: req.url,
            method: "POST",
            statusCallback: req.statusCallback,
            statusCallbackMethod: "POST",
            timeLimit: req.timeLimit,
          });
          return { callSid: call.sid };
        },
      },
    });
    console.log(JSON.stringify(result));
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  const token = process.env.TWILIO_AUTH_TOKEN;
  console.error(JSON.stringify({ error: redactErrorMessage(err, token ? [token] : []) }));
  process.exitCode = 1;
});

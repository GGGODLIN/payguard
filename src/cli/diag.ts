import { createPayGuardEngine } from "../core/engine.js";
import { runDiag } from "../ops/diag.js";
import { createTwilioRestAdminAdapter } from "../ops/twilio-admin-adapter.js";

function parseFlag(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  return argv[idx + 1];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const sid = parseFlag(argv, "--sid");
  const since = parseFlag(argv, "--since");
  const dbPath = parseFlag(argv, "--db") ?? process.env.PAYGUARD_DB_PATH ?? "payguard.sqlite";
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;

  const engine = createPayGuardEngine({ dbPath });
  try {
    const twilioAdmin =
      accountSid && authToken
        ? createTwilioRestAdminAdapter({ accountSid, authToken })
        : undefined;
    const report = await runDiag({
      engine,
      twilioAdmin,
      sid,
      since,
      secretsToRedact: authToken ? [authToken] : [],
    });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  process.exitCode = 1;
});

import { createPayGuardEngine, normalizeUtcTimestamp } from "../core/engine.js";
import { runDiag } from "../ops/diag.js";
import { createTwilioRestAdminAdapter } from "../ops/twilio-admin-adapter.js";
import { parseStrictArgs } from "./parse-args.js";

async function main(): Promise<void> {
  const parsed = parseStrictArgs(process.argv.slice(2), {
    booleanFlags: [],
    valueFlags: ["--sid", "--since", "--db"],
  });

  const sid = parsed.values["--sid"];
  const since = parsed.values["--since"] ? normalizeUtcTimestamp(parsed.values["--since"]) : undefined;
  const dbPath = parsed.values["--db"] ?? process.env.PAYGUARD_DB_PATH ?? "payguard.sqlite";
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

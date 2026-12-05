import { createPayGuardEngine } from "../core/engine.js";
import { runTeardown } from "../ops/teardown.js";
import { createTwilioRestAdminAdapter } from "../ops/twilio-admin-adapter.js";
import { parseStrictArgs } from "./parse-args.js";

async function main(): Promise<void> {
  const parsed = parseStrictArgs(process.argv.slice(2), {
    booleanFlags: ["--dry-run", "--release-number"],
    valueFlags: ["--phone-sid", "--db"],
  });

  const dryRun = parsed.booleans["--dry-run"] ?? false;
  const releaseNumber = parsed.booleans["--release-number"] ?? false;
  const phoneNumberSid = parsed.values["--phone-sid"] ?? process.env.TWILIO_PHONE_NUMBER_SID;
  const dbPath = parsed.values["--db"] ?? process.env.PAYGUARD_DB_PATH ?? "payguard.sqlite";
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;

  const engine = createPayGuardEngine({ dbPath });
  try {
    const twilioAdmin =
      accountSid && authToken
        ? createTwilioRestAdminAdapter({ accountSid, authToken })
        : undefined;
    const report = await runTeardown({
      engine,
      twilioAdmin,
      phoneNumberSid,
      releaseNumber,
      dryRun,
      secretsToRedact: authToken ? [authToken] : [],
    });
    console.log(JSON.stringify(report, null, 2));

    if (!dryRun && (report.remoteCleanupSkipped || report.errors.length > 0 || report.hangupErrors.length > 0)) {
      process.exitCode = 1;
    }
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  process.exitCode = 1;
});

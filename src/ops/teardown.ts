import type { PayGuardEngine } from "../core/types.js";
import {
  redactErrorMessage,
  type TwilioAdminAdapter,
  type TwilioUsageSummary,
} from "./twilio-admin-adapter.js";

export interface TeardownOptions {
  engine: PayGuardEngine;
  twilioAdmin?: TwilioAdminAdapter;
  phoneNumberSid?: string;
  releaseNumber?: boolean;
  dryRun?: boolean;
  secretsToRedact?: string[];
  /** Cross-process drain window (ms) waiting for SQLite INTENT_RECORDED rows to resolve before freezing. */
  unconfirmedDrainMs?: number;
}

export interface TeardownReport {
  dryRun: boolean;
  killSwitchActive: boolean;
  remoteCleanupSkipped: boolean;
  unconfirmedIntentsFrozen: string[];
  activeCallsFound: number;
  callsHungUp: string[];
  hangupErrors: Array<{ callSid: string; error: string }>;
  webhooksUnbound: boolean;
  numberReleased: boolean;
  usage: TwilioUsageSummary | "UNKNOWN";
  errors: string[];
}

export async function runTeardown(options: TeardownOptions): Promise<TeardownReport> {
  const {
    engine,
    twilioAdmin,
    phoneNumberSid,
    releaseNumber = false,
    dryRun = false,
    secretsToRedact = [],
    unconfirmedDrainMs = 2000,
  } = options;

  const errors: string[] = [];
  const callsHungUp: string[] = [];
  const hangupErrors: Array<{ callSid: string; error: string }> = [];
  const unconfirmedIntentsFrozen: string[] = [];
  let activeCallsFound = 0;
  let webhooksUnbound = false;
  let numberReleased = false;
  let usage: TwilioUsageSummary | "UNKNOWN" = "UNKNOWN";
  const remoteCleanupSkipped = !twilioAdmin;

  if (!dryRun) {
    engine.activateKillSwitch("teardown");
    // Drain same-process in-flight dispatches first.
    await engine.waitForInFlightDispatches();
    // Cross-process SQLite coordination: wait briefly for any external process's INTENT_RECORDED
    // rows to either bind a Twilio CallSid or settle, then freeze remaining unconfirmed intents.
    const deadline = Date.now() + Math.max(0, unconfirmedDrainMs);
    while (engine.listUnconfirmedIntents().length > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    for (const intent of engine.listUnconfirmedIntents()) {
      const recon = engine.reconcileAfterRestart(intent.caseId, () => null);
      if (recon.applied && recon.caseState === "FROZEN") {
        unconfirmedIntentsFrozen.push(intent.caseId);
      }
    }
    if (unconfirmedIntentsFrozen.length > 0) {
      errors.push(
        `Unconfirmed cross-process intents were force-frozen (${unconfirmedIntentsFrozen.join(", ")}); verify no delayed Twilio call remains active`,
      );
    }
  }

  if (twilioAdmin) {
    const scanAndHangup = async (): Promise<void> => {
      const activeCalls = await twilioAdmin.listActiveCalls();
      activeCallsFound += activeCalls.length;
      if (!dryRun) {
        for (const call of activeCalls) {
          if (callsHungUp.includes(call.callSid)) continue;
          try {
            await twilioAdmin.hangupCall(call.callSid, call.status);
            callsHungUp.push(call.callSid);
          } catch (err) {
            hangupErrors.push({
              callSid: call.callSid,
              error: redactErrorMessage(err, secretsToRedact),
            });
          }
        }
      }
    };

    try {
      await scanAndHangup();
      if (!dryRun && unconfirmedIntentsFrozen.length > 0) {
        // Second sweep catches any Twilio call that materialized right as cross-process intents froze.
        await scanAndHangup();
      }
    } catch (err) {
      errors.push(`listActiveCalls: ${redactErrorMessage(err, secretsToRedact)}`);
    }

    if (!dryRun) {
      if (!phoneNumberSid) {
        errors.push(
          releaseNumber
            ? "Missing phoneNumberSid: webhook unbind and --release-number skipped"
            : "Missing phoneNumberSid: webhook unbind skipped",
        );
      } else {
        try {
          await twilioAdmin.unbindNumberWebhooks(phoneNumberSid);
          webhooksUnbound = true;
        } catch (err) {
          errors.push(`unbindNumberWebhooks: ${redactErrorMessage(err, secretsToRedact)}`);
        }

        if (releaseNumber) {
          try {
            await twilioAdmin.releasePhoneNumber(phoneNumberSid);
            numberReleased = true;
          } catch (err) {
            errors.push(`releasePhoneNumber: ${redactErrorMessage(err, secretsToRedact)}`);
          }
        }
      }
    }

    try {
      usage = await twilioAdmin.fetchUsageSummary();
    } catch (err) {
      usage = "UNKNOWN";
      errors.push(`fetchUsageSummary: ${redactErrorMessage(err, secretsToRedact)}`);
    }
  } else {
    errors.push("Twilio admin credentials not configured; remote cleanup skipped");
  }

  return {
    dryRun,
    killSwitchActive: engine.isKillSwitchActive(),
    remoteCleanupSkipped,
    unconfirmedIntentsFrozen,
    activeCallsFound,
    callsHungUp,
    hangupErrors,
    webhooksUnbound,
    numberReleased,
    usage,
    errors,
  };
}

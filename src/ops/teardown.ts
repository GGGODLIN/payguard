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
}

export interface TeardownReport {
  dryRun: boolean;
  killSwitchActive: boolean;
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
  } = options;

  const errors: string[] = [];
  const callsHungUp: string[] = [];
  const hangupErrors: Array<{ callSid: string; error: string }> = [];
  let activeCallsFound = 0;
  let webhooksUnbound = false;
  let numberReleased = false;
  let usage: TwilioUsageSummary | "UNKNOWN" = "UNKNOWN";

  if (!dryRun) {
    engine.setKillSwitch(true, "teardown");
  }

  if (twilioAdmin) {
    try {
      const activeCalls = await twilioAdmin.listActiveCalls();
      activeCallsFound = activeCalls.length;
      if (!dryRun) {
        for (const call of activeCalls) {
          try {
            await twilioAdmin.hangupCall(call.callSid);
            callsHungUp.push(call.callSid);
          } catch (err) {
            hangupErrors.push({
              callSid: call.callSid,
              error: redactErrorMessage(err, secretsToRedact),
            });
          }
        }
      }
    } catch (err) {
      errors.push(`listActiveCalls: ${redactErrorMessage(err, secretsToRedact)}`);
    }

    if (phoneNumberSid && !dryRun) {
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

    try {
      usage = await twilioAdmin.fetchUsageSummary();
    } catch (err) {
      usage = "UNKNOWN";
      errors.push(`fetchUsageSummary: ${redactErrorMessage(err, secretsToRedact)}`);
    }
  }

  return {
    dryRun,
    killSwitchActive: engine.isKillSwitchActive(),
    activeCallsFound,
    callsHungUp,
    hangupErrors,
    webhooksUnbound,
    numberReleased,
    usage,
    errors,
  };
}

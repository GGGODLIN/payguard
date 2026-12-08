import { randomInt } from "node:crypto";
import type { PayGuardEngine } from "../core/types.js";
import { redactErrorMessage } from "./twilio-admin-adapter.js";

export interface ProbeCallRequest {
  to: string;
  from: string;
  url: string;
  statusCallback: string;
  timeLimit: number;
}

export interface ProbeCallCreator {
  createCall(request: ProbeCallRequest): Promise<{ callSid: string }>;
}

export interface SelfLoopProbeInput {
  engine: PayGuardEngine;
  calls: ProbeCallCreator;
  ownNumber: string;
  publicBaseUrl: string;
  caseId?: string;
  /** Dial `client:<identity>` (a Voice SDK browser) instead of the own number. */
  clientIdentity?: string;
  secretsToRedact?: string[];
}

const US_E164 = /^\+1\d{10}$/;
const CLIENT_IDENTITY = /^[A-Za-z0-9_-]{1,64}$/;
// Caps a forgotten probe call at two minutes of ConversationRelay billing.
const PROBE_TIME_LIMIT_SECONDS = 120;

/**
 * Places one outbound callback from the account's own number so a real call exercises
 * /twiml/outbound -> /ws (ConversationRelay leg). Dialing the own number also hits /twiml/inbound,
 * but Twilio blocks +1 destinations for accounts outside the US/Canada without a Business profile
 * (error 21216), so those accounts probe through a Voice SDK browser via `clientIdentity`.
 */
export async function runSelfLoopProbe(
  input: SelfLoopProbeInput,
): Promise<{ caseId: string; attemptVersion: number; callSid: string }> {
  const { engine, calls, ownNumber } = input;
  if (!US_E164.test(ownNumber)) {
    throw new Error("PROBE_TARGET_NOT_US");
  }
  const baseUrl = input.publicBaseUrl.replace(/\/+$/, "");
  if (!baseUrl.startsWith("https://")) {
    throw new Error("PROBE_BASE_URL_NOT_HTTPS");
  }
  if (input.clientIdentity !== undefined && !CLIENT_IDENTITY.test(input.clientIdentity)) {
    throw new Error("PROBE_CLIENT_IDENTITY_INVALID");
  }
  if (engine.isKillSwitchActive()) {
    throw new Error("KILL_SWITCH_ACTIVE");
  }
  const target =
    input.clientIdentity !== undefined ? `client:${input.clientIdentity}` : ownNumber;

  const caseId = input.caseId ?? `probe-${Date.now()}`;
  engine.createCase({
    id: caseId,
    sessionId: "live-probe",
    vendorName: "PayGuard Live Probe Vendor",
    invoiceId: "INV-PROBE-0001",
    amountUsd: "$1.00",
    oldBankLast4: "0000",
    newBankLast4: "1111",
    requesterName: "PayGuard Ticket 01 Probe",
    verificationPin: String(randomInt(0, 10_000)).padStart(4, "0"),
    callbackTarget: target,
  });

  const intent = engine.initiateOutbound(caseId);
  if (!intent.ok || intent.attemptVersion === undefined) {
    throw new Error(`PROBE_INTENT_REJECTED: ${intent.reason ?? "UNKNOWN"}`);
  }
  const attemptVersion = intent.attemptVersion;
  const query = `caseId=${encodeURIComponent(caseId)}&attemptVersion=${attemptVersion}`;

  let callSid: string;
  try {
    const created = await engine.runWithOutboundDispatchGate(() =>
      calls.createCall({
        to: target,
        from: ownNumber,
        url: `${baseUrl}/twiml/outbound?${query}`,
        statusCallback: `${baseUrl}/twiml/status?${query}`,
        timeLimit: PROBE_TIME_LIMIT_SECONDS,
      }),
    );
    callSid = created.callSid;
  } catch (err) {
    engine.handleActiveFailure(caseId, attemptVersion, "failed");
    throw new Error(`PROBE_DIAL_FAILED: ${redactErrorMessage(err, input.secretsToRedact ?? [])}`);
  }

  engine.confirmOutboundDialed(caseId, attemptVersion, callSid);
  return { caseId, attemptVersion, callSid };
}

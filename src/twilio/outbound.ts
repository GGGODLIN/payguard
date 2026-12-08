import twilio from "twilio";
import type { PayGuardEngine } from "../core/types.js";

export interface CallbackCallRequest {
  to: string;
  from: string;
  url: string;
  statusCallback: string;
  timeLimit: number;
}

export interface CallbackCallCreator {
  createCall(request: CallbackCallRequest): Promise<{ callSid: string }>;
}

export const US_E164 = /^\+1\d{10}$/;

export function createTwilioCallbackCreator(accountSid: string, authToken: string): CallbackCallCreator {
  const client = twilio(accountSid, authToken);
  return {
    createCall: async (request) => {
      const call = await client.calls.create({ ...request, method: "POST", statusCallbackMethod: "POST" });
      return { callSid: call.sid };
    },
  };
}

export function createTwilioCallHangup(accountSid: string, authToken: string): (callSid: string) => Promise<void> {
  const client = twilio(accountSid, authToken);
  return async (callSid) => {
    await client.calls(callSid).update({ status: "completed" });
  };
}

export async function dispatchReservedCallback(input: {
  engine: PayGuardEngine;
  calls: CallbackCallCreator;
  from: string;
  publicBaseUrl: string;
  caseId: string;
  attemptVersion: number;
}): Promise<string> {
  const { engine, caseId, attemptVersion, calls, from } = input;
  const baseUrl = input.publicBaseUrl.replace(/\/+$/, "");
  const query = `caseId=${encodeURIComponent(caseId)}&attemptVersion=${attemptVersion}`;
  try {
    const record = engine.getCase(caseId);
    if (!record || record.state !== "CALLBACK_IN_PROGRESS" ||
        record.currentAttemptVersion !== attemptVersion || record.outboundStatus !== "INTENT_RECORDED") {
      throw new Error("NO_RESERVED_CALLBACK");
    }
    const { callSid } = await engine.runWithOutboundDispatchGate(() => calls.createCall({
      to: record.callbackTarget,
      from,
      url: `${baseUrl}/twiml/outbound?${query}`,
      statusCallback: `${baseUrl}/twiml/status?${query}`,
      timeLimit: 120,
    }));
    if (!callSid.trim()) throw new Error("MISSING_CALL_SID");
    engine.confirmOutboundDialed(caseId, attemptVersion, callSid);
    return callSid;
  } catch (err) {
    engine.handleActiveFailure(caseId, attemptVersion, "failed", engine.getCase(caseId)?.activeCallSid ?? undefined);
    throw err;
  }
}

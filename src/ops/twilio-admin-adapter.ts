import twilio from "twilio";

export interface TwilioPlatformEvent {
  callSid: string;
  status: string;
  direction: string;
  timestamp: string;
}

export interface TwilioUsageSummary {
  totalUsd: string;
  callCount: number;
}

export interface TwilioAdminAdapter {
  fetchCallEvents(filter: { callSid?: string; since?: string }): Promise<TwilioPlatformEvent[]>;
  listActiveCalls(): Promise<Array<{ callSid: string; status: string }>>;
  hangupCall(callSid: string): Promise<void>;
  unbindNumberWebhooks(phoneNumberSid: string): Promise<void>;
  releasePhoneNumber(phoneNumberSid: string): Promise<void>;
  fetchUsageSummary(): Promise<TwilioUsageSummary>;
}

export function redactErrorMessage(err: unknown, secrets: string[] = []): string {
  let msg = err instanceof Error ? err.message : String(err);
  for (const s of secrets) {
    if (s && s.length > 0) {
      msg = msg.split(s).join("[REDACTED]");
    }
  }
  return msg;
}

export function createTwilioRestAdminAdapter(config: {
  accountSid: string;
  authToken: string;
}): TwilioAdminAdapter {
  const client = twilio(config.accountSid, config.authToken);

  return {
    async fetchCallEvents(filter) {
      if (filter.callSid) {
        const call = await client.calls(filter.callSid).fetch();
        return [
          {
            callSid: call.sid,
            status: call.status,
            direction: call.direction,
            timestamp: call.dateUpdated?.toISOString() ?? new Date().toISOString(),
          },
        ];
      }
      const calls = await client.calls.list({
        startTimeAfter: filter.since ? new Date(filter.since) : undefined,
        limit: 50,
      });
      return calls.map((c) => ({
        callSid: c.sid,
        status: c.status,
        direction: c.direction,
        timestamp: c.dateUpdated?.toISOString() ?? new Date().toISOString(),
      }));
    },

    async listActiveCalls() {
      const [inProgress, ringing, queued] = await Promise.all([
        client.calls.list({ status: "in-progress", limit: 50 }),
        client.calls.list({ status: "ringing", limit: 50 }),
        client.calls.list({ status: "queued", limit: 50 }),
      ]);
      return [...inProgress, ...ringing, ...queued].map((c) => ({
        callSid: c.sid,
        status: c.status,
      }));
    },

    async hangupCall(callSid) {
      await client.calls(callSid).update({ status: "completed" });
    },

    async unbindNumberWebhooks(phoneNumberSid) {
      await client.incomingPhoneNumbers(phoneNumberSid).update({
        voiceUrl: "",
        statusCallback: "",
      });
    },

    async releasePhoneNumber(phoneNumberSid) {
      await client.incomingPhoneNumbers(phoneNumberSid).remove();
    },

    async fetchUsageSummary() {
      const records = await client.usage.records.today.list({ limit: 50 });
      const total = records.reduce((sum, r) => sum + Number(r.price ?? 0), 0);
      const calls = records
        .filter((r) => String(r.category).includes("calls"))
        .reduce((sum, r) => sum + Number(r.count ?? 0), 0);
      return { totalUsd: total.toFixed(4), callCount: calls };
    },
  };
}

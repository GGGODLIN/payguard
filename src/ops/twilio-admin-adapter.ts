import twilio from "twilio";

export interface TwilioPlatformEvent {
  callSid: string;
  status: string;
  direction: string;
  timestamp: string;
}

export interface TwilioUsageSummary {
  totalUsd: string;
  currency: string;
  callCount: number;
}

export interface TwilioAdminAdapter {
  fetchCallEvents(filter: { callSid?: string; since?: string }): Promise<TwilioPlatformEvent[]>;
  listActiveCalls(): Promise<Array<{ callSid: string; status: string }>>;
  hangupCall(callSid: string, currentStatus?: string): Promise<void>;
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
        const callCtx = client.calls(filter.callSid);
        const call = await callCtx.fetch();
        const eventsApi = (callCtx as unknown as {
          events?: { list: () => Promise<Array<{ request?: Record<string, unknown>; response?: Record<string, unknown> }>> };
        }).events;
        if (eventsApi && typeof eventsApi.list === "function") {
          try {
            const rawEvents = await eventsApi.list();
            if (Array.isArray(rawEvents) && rawEvents.length > 0) {
              return rawEvents.map((ev) => {
                const req = ev.request ?? {};
                const ts =
                  typeof req.timestamp === "string"
                    ? req.timestamp
                    : call.dateUpdated?.toISOString() ?? new Date().toISOString();
                const status =
                  typeof req.call_status === "string" ? req.call_status : call.status;
                return {
                  callSid: call.sid,
                  status,
                  direction: call.direction,
                  timestamp: ts,
                };
              });
            }
          } catch {
            // Fall through to authoritative Call resource snapshot when Call Events API is unavailable.
          }
        }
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
        client.calls.list({ status: "in-progress" }),
        client.calls.list({ status: "ringing" }),
        client.calls.list({ status: "queued" }),
      ]);
      return [...inProgress, ...ringing, ...queued].map((c) => ({
        callSid: c.sid,
        status: c.status,
      }));
    },

    async hangupCall(callSid, currentStatus) {
      const normalized = (currentStatus ?? "").toLowerCase();
      const targetStatus =
        normalized === "queued" || normalized === "ringing" ? "canceled" : "completed";
      await client.calls(callSid).update({ status: targetStatus });
    },

    async unbindNumberWebhooks(phoneNumberSid) {
      const updated = await client.incomingPhoneNumbers(phoneNumberSid).update({
        voiceUrl: "",
        voiceFallbackUrl: "",
        statusCallback: "",
        voiceApplicationSid: "",
      });
      if (
        updated.voiceUrl ||
        updated.voiceFallbackUrl ||
        updated.statusCallback ||
        updated.voiceApplicationSid
      ) {
        throw new Error("Twilio phone number voice webhook bindings were not cleared");
      }
    },

    async releasePhoneNumber(phoneNumberSid) {
      await client.incomingPhoneNumbers(phoneNumberSid).remove();
    },

    async fetchUsageSummary() {
      const [totalRecords, callRecords] = await Promise.all([
        client.usage.records.today.list({ category: "totalprice" }),
        client.usage.records.today.list({ category: "calls" }),
      ]);
      const totalRec = totalRecords.find((r) => String(r.category) === "totalprice");
      const callsRec = callRecords.find((r) => String(r.category) === "calls");
      if (!totalRec) {
        throw new Error("Authoritative totalprice usage record missing");
      }
      const priceNum = Number(totalRec.price);
      if (!Number.isFinite(priceNum)) {
        throw new Error("Invalid totalprice usage value");
      }
      const currency = String(totalRec.priceUnit ?? "").toUpperCase();
      if (!currency) {
        throw new Error("Missing usage currency");
      }
      const callCount = callsRec ? Number(callsRec.count ?? 0) : 0;
      if (!Number.isFinite(callCount)) {
        throw new Error("Invalid calls usage count");
      }
      return {
        totalUsd: priceNum.toFixed(4),
        currency,
        callCount,
      };
    },
  };
}

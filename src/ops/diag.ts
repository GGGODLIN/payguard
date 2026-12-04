import type { DiagnosticReceipt, PayGuardEngine } from "../core/types.js";
import {
  redactErrorMessage,
  type TwilioAdminAdapter,
  type TwilioPlatformEvent,
} from "./twilio-admin-adapter.js";

export interface DiagOptions {
  engine: PayGuardEngine;
  twilioAdmin?: TwilioAdminAdapter;
  sid?: string;
  since?: string;
  secretsToRedact?: string[];
}

export interface DiagReport {
  query: { sid: string | null; since: string | null };
  correlatedCaseIds: string[];
  platformStatus: "OK" | "UNKNOWN";
  platformError: string | null;
  platformEvents: TwilioPlatformEvent[];
  timeline: DiagnosticReceipt[];
}

export async function runDiag(options: DiagOptions): Promise<DiagReport> {
  const { engine, twilioAdmin, sid, since, secretsToRedact = [] } = options;

  let localReceipts: DiagnosticReceipt[] = [];
  const correlatedCaseIds = new Set<string>();

  if (sid) {
    const direct = engine.listReceipts({ callSid: sid });
    for (const r of direct) {
      if (r.caseId) correlatedCaseIds.add(r.caseId);
    }
    const merged = new Map<number, DiagnosticReceipt>();
    for (const r of direct) merged.set(r.id, r);
    for (const caseId of correlatedCaseIds) {
      for (const r of engine.listReceipts({ caseId })) {
        merged.set(r.id, r);
      }
    }
    localReceipts = [...merged.values()].sort((a, b) =>
      a.createdAt === b.createdAt ? a.id - b.id : a.createdAt.localeCompare(b.createdAt),
    );
  } else {
    localReceipts = engine.listReceipts({ since });
    for (const r of localReceipts) {
      if (r.caseId) correlatedCaseIds.add(r.caseId);
    }
  }

  let platformStatus: "OK" | "UNKNOWN" = "UNKNOWN";
  let platformError: string | null = null;
  let platformEvents: TwilioPlatformEvent[] = [];

  if (twilioAdmin) {
    try {
      const fetched = await twilioAdmin.fetchCallEvents({ callSid: sid, since });
      if (Array.isArray(fetched)) {
        platformStatus = "OK";
        platformEvents = fetched;
      } else {
        platformStatus = "UNKNOWN";
        platformError = "Malformed platform event response";
      }
    } catch (err) {
      platformStatus = "UNKNOWN";
      platformError = redactErrorMessage(err, secretsToRedact);
    }
  } else {
    platformError = "Twilio admin adapter not configured";
  }

  return {
    query: { sid: sid ?? null, since: since ?? null },
    correlatedCaseIds: [...correlatedCaseIds].sort(),
    platformStatus,
    platformError,
    platformEvents,
    timeline: localReceipts,
  };
}

import { z } from "zod";
import { normalizeUtcTimestamp } from "../core/engine.js";
import type { DiagnosticReceipt, PayGuardEngine } from "../core/types.js";
import {
  redactErrorMessage,
  type TwilioAdminAdapter,
  type TwilioPlatformEvent,
} from "./twilio-admin-adapter.js";

const platformEventSchema = z.object({
  callSid: z.string().min(1),
  status: z.string().min(1),
  direction: z.string().min(1),
  timestamp: z.string().refine((v) => Number.isFinite(Date.parse(v)), {
    message: "Invalid timestamp",
  }),
});

export interface DiagOptions {
  engine: PayGuardEngine;
  twilioAdmin?: TwilioAdminAdapter;
  sid?: string;
  since?: string;
  secretsToRedact?: string[];
}

export interface CorrelatedTimelineEntry {
  source: "local" | "twilio";
  timestamp: string;
  callSid: string | null;
  summary: string;
}

export interface DiagReport {
  query: { sid: string | null; since: string | null };
  correlatedCaseIds: string[];
  platformStatus: "OK" | "UNKNOWN";
  platformError: string | null;
  platformEvents: TwilioPlatformEvent[];
  timeline: DiagnosticReceipt[];
  correlatedEvents: CorrelatedTimelineEntry[];
}

export async function runDiag(options: DiagOptions): Promise<DiagReport> {
  const { engine, twilioAdmin, sid, secretsToRedact = [] } = options;
  const normalizedSince = options.since ? normalizeUtcTimestamp(options.since) : undefined;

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
    localReceipts = engine.listReceipts({ since: normalizedSince });
    for (const r of localReceipts) {
      if (r.caseId) correlatedCaseIds.add(r.caseId);
    }
  }

  let platformStatus: "OK" | "UNKNOWN" = "UNKNOWN";
  let platformError: string | null = null;
  let platformEvents: TwilioPlatformEvent[] = [];

  if (twilioAdmin) {
    try {
      const fetched = await twilioAdmin.fetchCallEvents({ callSid: sid, since: normalizedSince });
      const parsed = z.array(platformEventSchema).safeParse(fetched);
      if (parsed.success) {
        platformStatus = "OK";
        platformEvents = parsed.data.map((ev) => ({
          ...ev,
          timestamp: normalizeUtcTimestamp(ev.timestamp),
        }));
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

  const correlatedEvents: CorrelatedTimelineEntry[] = [
    ...localReceipts.map((r) => ({
      source: "local" as const,
      timestamp: r.createdAt,
      callSid: r.callSid,
      summary: `${r.category}:${r.stage}=${r.verdict}`,
    })),
    ...platformEvents.map((ev) => ({
      source: "twilio" as const,
      timestamp: ev.timestamp,
      callSid: ev.callSid,
      summary: `${ev.direction}:${ev.status}`,
    })),
  ].sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  return {
    query: { sid: sid ?? null, since: normalizedSince ?? null },
    correlatedCaseIds: [...correlatedCaseIds].sort(),
    platformStatus,
    platformError,
    platformEvents,
    timeline: localReceipts,
    correlatedEvents,
  };
}

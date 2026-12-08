import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { OUTBOUND_CALL_TIME_LIMIT_SECONDS } from "./types.js";
import type {
  ActiveAttemptPhase,
  ActiveFailureReason,
  AttemptPhase,
  CasePublicFacts,
  CaseRecord,
  CaseState,
  CreateCaseInput,
  DiagnosticReceipt,
  DtmfActionResult,
  InboundCallResult,
  InterruptResult,
  OutboundIntentResult,
  OutboundLimits,
  OutboundStatus,
  PayGuardEngine,
  PayGuardEngineOptions,
  SpeechPromptResult,
  TransitionResult,
} from "./types.js";

const INITIATOR_FROZEN_NOTICE = "Change NOT approved; contact vendor via original directory";
const DIRECTION_LOCK_MESSAGE =
  "Inbound calls can never authorize bank-account changes. A separate out-of-band callback to the pre-registered contact is required. To try a verification callback, open the PayGuard judge bench in your browser.";
const MAX_INVALID_CONSENT_ATTEMPTS = 3;
const MAX_FAILED_PIN_ATTEMPTS = 3;
const PIN_LENGTH = 4;
const OUTBOUND_SLOT_TTL_MS = (OUTBOUND_CALL_TIME_LIMIT_SECONDS + 30) * 1_000;
const DAILY_CALLBACK_WINDOW_MS = 24 * 60 * 60_000;

const VALID_ACTIVE_PHASES: ReadonlySet<string> = new Set([
  "GREETING_CONSENT",
  "ACTIVE_QA_AND_VERIFY",
  "PIN_ENTRY",
]);

const VALID_ACTIVE_OUTBOUND_STATUSES: ReadonlySet<string> = new Set([
  "INTENT_RECORDED",
  "DIALING",
]);

interface CaseRow {
  id: string;
  session_id: string;
  state: CaseState;
  current_attempt_version: number;
  active_phase: AttemptPhase | null;
  outbound_status: OutboundStatus | null;
  active_call_sid: string | null;
  active_chunk_id: number;
  failed_pin_attempts: number;
  invalid_consent_attempts: number;
  initiator_notice: string | null;
  vendor_name: string;
  invoice_id: string;
  amount_usd: string;
  old_bank_last4: string;
  new_bank_last4: string;
  requester_name: string;
  verification_pin_mac: string;
  callback_target: string;
  created_at: string;
  updated_at: string;
}

interface ReceiptRow {
  id: number;
  case_id: string | null;
  call_sid: string | null;
  attempt_version: number | null;
  category: DiagnosticReceipt["category"];
  stage: string;
  verdict: string;
  details_json: string;
  created_at: string;
}

const ISO_8601_WITH_TZ =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

const TWILIO_WEBHOOK_FAILURE_REASONS: ReadonlySet<ActiveFailureReason> = new Set([
  "no-answer",
  "busy",
  "failed",
  "canceled",
  "completed",
]);

export function normalizeUtcTimestamp(iso: string): string {
  const match = ISO_8601_WITH_TZ.exec(iso.trim());
  if (!match) {
    throw new Error(`Invalid ISO-8601 UTC/offset timestamp: ${iso}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Invalid calendar/time component in timestamp: ${iso}`);
  }
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    throw new Error(`Non-existent calendar date in timestamp: ${iso}`);
  }
  if (match[8] !== "Z") {
    const tzHour = Number(match[10]);
    const tzMin = Number(match[11]);
    if (tzHour > 23 || tzMin > 59) {
      throw new Error(`Invalid timezone offset in timestamp: ${iso}`);
    }
  }
  const ms = Date.parse(iso.trim());
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ISO-8601 UTC timestamp: ${iso}`);
  }
  return new Date(ms).toISOString();
}

function mapCaseRow(row: CaseRow): CaseRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    state: row.state,
    currentAttemptVersion: row.current_attempt_version,
    activePhase: row.active_phase,
    outboundStatus: row.outbound_status,
    activeCallSid: row.active_call_sid,
    activeChunkId: row.active_chunk_id,
    failedPinAttempts: row.failed_pin_attempts,
    invalidConsentAttempts: row.invalid_consent_attempts,
    initiatorNotice: row.initiator_notice,
    vendorName: row.vendor_name,
    invoiceId: row.invoice_id,
    amountUsd: row.amount_usd,
    oldBankLast4: row.old_bank_last4,
    newBankLast4: row.new_bank_last4,
    requesterName: row.requester_name,
    callbackTarget: row.callback_target,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toPublicFacts(row: CaseRow): CasePublicFacts {
  return {
    id: row.id,
    vendorName: row.vendor_name,
    invoiceId: row.invoice_id,
    amountUsd: row.amount_usd,
    oldBankLast4: row.old_bank_last4,
    newBankLast4: row.new_bank_last4,
    requesterName: row.requester_name,
  };
}

function computePinMac(key: Buffer, caseId: string, pin: string): string {
  return createHmac("sha256", key).update(`${caseId}:${pin}`).digest("hex");
}

function constantTimeHexMatch(candidateHex: string, expectedHex: string): boolean {
  const a = Buffer.from(candidateHex, "utf8");
  const b = Buffer.from(expectedHex, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function isTerminalState(state: CaseState): boolean {
  return state === "APPROVED" || state === "FROZEN";
}

function attemptKey(caseId: string, attemptVersion: number): string {
  return `${caseId}:${attemptVersion}`;
}

export function createPayGuardEngine(options: PayGuardEngineOptions): PayGuardEngine {
  const db = new DatabaseSync(options.dbPath);
  const rawNow = options.now ?? (() => new Date().toISOString());
  const now = (): string => normalizeUtcTimestamp(rawNow());
  const totalChunks = options.totalChunks ?? 3;
  const hmacKey: Buffer | null =
    typeof options.pinHmacKey === "string"
      ? Buffer.from(options.pinHmacKey, "utf8")
      : options.pinHmacKey ??
        (process.env.PAYGUARD_PIN_HMAC_KEY
          ? Buffer.from(process.env.PAYGUARD_PIN_HMAC_KEY, "utf8")
          : options.dbPath === ":memory:"
            ? randomBytes(32)
            : null);

  function requireHmacKey(): Buffer {
    if (!hmacKey) {
      throw new Error(
        "PAYGUARD_PIN_HMAC_KEY (or options.pinHmacKey) is required for file-backed SQLite databases",
      );
    }
    return hmacKey;
  }

  // In-memory only: raw DTMF PIN digits are never persisted to SQLite or logs.
  const pinBuffers = new Map<string, string>();
  const inFlightDispatches = new Set<Promise<unknown>>();

  db.exec("PRAGMA busy_timeout = 5000;");
  if (options.dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      state TEXT NOT NULL,
      current_attempt_version INTEGER NOT NULL,
      active_phase TEXT,
      outbound_status TEXT,
      active_call_sid TEXT,
      active_chunk_id INTEGER NOT NULL DEFAULT 0,
      failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
      invalid_consent_attempts INTEGER NOT NULL DEFAULT 0,
      initiator_notice TEXT,
      vendor_name TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      amount_usd TEXT NOT NULL,
      old_bank_last4 TEXT NOT NULL,
      new_bank_last4 TEXT NOT NULL,
      requester_name TEXT NOT NULL,
      verification_pin_mac TEXT NOT NULL,
      callback_target TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id TEXT,
      call_sid TEXT,
      attempt_version INTEGER,
      category TEXT NOT NULL,
      stage TEXT NOT NULL,
      verdict TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_receipts_case ON receipts(case_id);
    CREATE INDEX IF NOT EXISTS idx_receipts_call ON receipts(call_sid);
    CREATE INDEX IF NOT EXISTS idx_receipts_created ON receipts(created_at);

    CREATE TABLE IF NOT EXISTS pstn_dispatches (
      token_digest TEXT PRIMARY KEY,
      target TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_flags (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  function runInTransaction<T>(fn: () => T): T {
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let begun = false;
      try {
        db.exec("BEGIN IMMEDIATE;");
        begun = true;
        const result = fn();
        db.exec("COMMIT;");
        return result;
      } catch (err) {
        if (begun) {
          try {
            db.exec("ROLLBACK;");
          } catch {
            // Ignore rollback error if SQLite already aborted the transaction.
          }
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isBusy = msg.includes("database is locked") || msg.includes("SQLITE_BUSY");
        if (isBusy && attempt < maxAttempts - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new Error("Transaction retry exhausted");
  }

  function getCaseRow(caseId: string): CaseRow | null {
    const stmt = db.prepare("SELECT * FROM cases WHERE id = ?");
    const row = stmt.get(caseId) as CaseRow | undefined;
    return row ?? null;
  }

  function insertReceipt(
    receipt: Omit<DiagnosticReceipt, "id" | "createdAt">,
    createdAt = now(),
  ): DiagnosticReceipt {
    const stmt = db.prepare(`
      INSERT INTO receipts (case_id, call_sid, attempt_version, category, stage, verdict, details_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      receipt.caseId,
      receipt.callSid,
      receipt.attemptVersion,
      receipt.category,
      receipt.stage,
      receipt.verdict,
      JSON.stringify(receipt.details),
      createdAt,
    );
    return {
      id: Number(info.lastInsertRowid),
      ...receipt,
      createdAt,
    };
  }

  function isKillSwitchActiveInternal(): boolean {
    const row = db
      .prepare("SELECT value FROM system_flags WHERE key = 'kill_switch'")
      .get() as { value: string } | undefined;
    return row?.value === "1";
  }

  function insertCaseInternal(input: CreateCaseInput): CaseRow {
    if (!/^\d{4}$/.test(input.verificationPin)) {
      throw new Error("verificationPin must be exactly 4 ASCII digits");
    }
    const id = input.id ?? `case-${randomUUID().slice(0, 8)}`;
    const sessionId = input.sessionId ?? "default";
    const pinMac = computePinMac(requireHmacKey(), id, input.verificationPin);
    const ts = now();
    db.prepare(`
      INSERT INTO cases (
        id, session_id, state, current_attempt_version, active_phase, outbound_status,
        active_call_sid, active_chunk_id, failed_pin_attempts, invalid_consent_attempts,
        initiator_notice, vendor_name, invoice_id, amount_usd, old_bank_last4,
        new_bank_last4, requester_name, verification_pin_mac, callback_target,
        created_at, updated_at
      ) VALUES (?, ?, 'PENDING_CALLBACK', 0, NULL, NULL, NULL, 0, 0, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      sessionId,
      input.vendorName,
      input.invoiceId,
      input.amountUsd,
      input.oldBankLast4,
      input.newBankLast4,
      input.requesterName,
      pinMac,
      input.callbackTarget,
      ts,
      ts,
    );
    const created = getCaseRow(id);
    if (!created) {
      throw new Error("Failed to read created case");
    }
    return created;
  }

  function freezeActiveAttempt(
    row: CaseRow,
    attemptVersion: number,
    phase: "COMPLETED_FROZEN" | "INTERRUPTED",
    stage: string,
    reason: string,
  ): void {
    pinBuffers.delete(attemptKey(row.id, attemptVersion));
    const ts = now();
    const res = db
      .prepare(`
        UPDATE cases
        SET state = 'FROZEN',
            active_phase = ?,
            outbound_status = 'CLOSED',
            initiator_notice = ?,
            updated_at = ?
        WHERE id = ?
          AND state = 'CALLBACK_IN_PROGRESS'
          AND current_attempt_version = ?
      `)
      .run(phase, INITIATOR_FROZEN_NOTICE, ts, row.id, attemptVersion);
    if (res.changes !== 1) {
      throw new Error("Atomic freeze invariant violation");
    }
    insertReceipt({
      caseId: row.id,
      callSid: row.active_call_sid,
      attemptVersion,
      category: "STATE_TRANSITION",
      stage,
      verdict: "FROZEN",
      details: { reason, phase },
    });
  }

  function isActiveRowCorrupted(row: CaseRow): boolean {
    if (row.state !== "CALLBACK_IN_PROGRESS") return false;
    const validPhase = row.active_phase !== null && VALID_ACTIVE_PHASES.has(row.active_phase);
    const validOutbound =
      row.outbound_status !== null && VALID_ACTIVE_OUTBOUND_STATUSES.has(row.outbound_status);
    return !validPhase || !validOutbound;
  }

  function validateLiveCallGate(
    row: CaseRow | null,
    caseId: string,
    attemptVersion: number,
    stage: string,
    opts: { requireDialing: boolean; callSid?: string; requireCallSidMatch?: boolean },
  ): {
    status: "OK";
    row: CaseRow & { active_phase: ActiveAttemptPhase };
  } | {
    status: "FROZEN_CORRUPTED";
  } | {
    status: "IGNORED";
    ignoredReason: "NOT_FOUND" | "TERMINAL_STATE" | "STALE_EVENT_IGNORED";
    caseState: CaseState | null;
    attemptPhase: AttemptPhase | null;
  } {
    if (!row) {
      return { status: "IGNORED", ignoredReason: "NOT_FOUND", caseState: null, attemptPhase: null };
    }
    if (isTerminalState(row.state)) {
      insertReceipt({
        caseId,
        callSid: opts.callSid ?? row.active_call_sid,
        attemptVersion,
        category: "STALE_EVENT_IGNORED",
        stage,
        verdict: "TERMINAL_STATE",
        details: { currentState: row.state, currentVersion: row.current_attempt_version },
      });
      return {
        status: "IGNORED",
        ignoredReason: "TERMINAL_STATE",
        caseState: row.state,
        attemptPhase: row.active_phase,
      };
    }
    if (row.state !== "CALLBACK_IN_PROGRESS" || attemptVersion !== row.current_attempt_version) {
      insertReceipt({
        caseId,
        callSid: opts.callSid ?? row.active_call_sid,
        attemptVersion,
        category: "STALE_EVENT_IGNORED",
        stage,
        verdict: "STALE_VERSION",
        details: {
          currentState: row.state,
          currentVersion: row.current_attempt_version,
          receivedVersion: attemptVersion,
        },
      });
      return {
        status: "IGNORED",
        ignoredReason: "STALE_EVENT_IGNORED",
        caseState: row.state,
        attemptPhase: row.active_phase,
      };
    }
    if (isActiveRowCorrupted(row)) {
      freezeActiveAttempt(row, attemptVersion, "INTERRUPTED", `${stage}:corrupted_state`, "corrupted_state");
      return { status: "FROZEN_CORRUPTED" };
    }
    if (opts.requireDialing && (row.outbound_status !== "DIALING" || !row.active_call_sid)) {
      insertReceipt({
        caseId,
        callSid: opts.callSid ?? row.active_call_sid,
        attemptVersion,
        category: "STALE_EVENT_IGNORED",
        stage,
        verdict: "OUTBOUND_NOT_DIALING",
        details: { outboundStatus: row.outbound_status },
      });
      return {
        status: "IGNORED",
        ignoredReason: "STALE_EVENT_IGNORED",
        caseState: row.state,
        attemptPhase: row.active_phase,
      };
    }
    if (opts.requireCallSidMatch && row.active_call_sid !== null && !opts.callSid) {
      insertReceipt({
        caseId,
        callSid: null,
        attemptVersion,
        category: "STALE_EVENT_IGNORED",
        stage,
        verdict: "MISSING_CALL_SID",
        details: { expectedCallSid: row.active_call_sid },
      });
      return {
        status: "IGNORED",
        ignoredReason: "STALE_EVENT_IGNORED",
        caseState: row.state,
        attemptPhase: row.active_phase,
      };
    }
    if (opts.callSid !== undefined && row.active_call_sid !== null && opts.callSid !== row.active_call_sid) {
      insertReceipt({
        caseId,
        callSid: opts.callSid,
        attemptVersion,
        category: "STALE_EVENT_IGNORED",
        stage,
        verdict: "CALL_SID_MISMATCH",
        details: { expectedCallSid: row.active_call_sid },
      });
      return {
        status: "IGNORED",
        ignoredReason: "STALE_EVENT_IGNORED",
        caseState: row.state,
        attemptPhase: row.active_phase,
      };
    }
    return { status: "OK", row: row as CaseRow & { active_phase: ActiveAttemptPhase } };
  }

  return {
    createCase(input: CreateCaseInput): CaseRecord {
      return runInTransaction(() => mapCaseRow(insertCaseInternal(input)));
    },

    getCase(caseId: string): CaseRecord | null {
      const row = getCaseRow(caseId);
      return row ? mapCaseRow(row) : null;
    },

    listReceipts(filter?: { caseId?: string; callSid?: string; since?: string }): DiagnosticReceipt[] {
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (filter?.caseId) {
        clauses.push("case_id = ?");
        params.push(filter.caseId);
      }
      if (filter?.callSid) {
        clauses.push("call_sid = ?");
        params.push(filter.callSid);
      }
      if (filter?.since) {
        clauses.push("created_at >= ?");
        params.push(normalizeUtcTimestamp(filter.since));
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = db
        .prepare(`SELECT * FROM receipts ${where} ORDER BY created_at ASC, id ASC`)
        .all(...params) as unknown as ReceiptRow[];
      return rows.map((r) => ({
        id: r.id,
        caseId: r.case_id,
        callSid: r.call_sid,
        attemptVersion: r.attempt_version,
        category: r.category,
        stage: r.stage,
        verdict: r.verdict,
        details: JSON.parse(r.details_json) as Record<string, string | number | boolean | null>,
        createdAt: r.created_at,
      }));
    },

    recordInboundCall(input): InboundCallResult {
      return runInTransaction(() => {
        let row = input.caseId ? getCaseRow(input.caseId) : null;
        if (!row && input.syntheticCase) {
          row = input.syntheticCase.id ? getCaseRow(input.syntheticCase.id) : null;
          if (!row) {
            row = insertCaseInternal(input.syntheticCase);
          }
        }
        if (!row) {
          row = insertCaseInternal({
            vendorName: "Synthetic Vendor Inc.",
            invoiceId: `INV-${input.callSid.slice(-6)}`,
            amountUsd: "$48,500.00",
            oldBankLast4: "1104",
            newBankLast4: "9927",
            requesterName: "Inbound Caller",
            verificationPin: "4829",
            callbackTarget: "client:unassigned",
          });
        }

        insertReceipt({
          caseId: row.id,
          callSid: input.callSid,
          attemptVersion: row.current_attempt_version,
          category: "INBOUND_REJECTED",
          stage: "direction_lock",
          verdict: "REFUSED",
          details: {
            fromRedacted: input.from.length > 4 ? `***${input.from.slice(-4)}` : "***",
            caseState: row.state,
          },
        });

        return {
          authorized: false,
          caseId: row.id,
          state: row.state,
          message: DIRECTION_LOCK_MESSAGE,
        };
      });
    },

    initiateOutbound(caseId: string, limits?: OutboundLimits): OutboundIntentResult {
      return runInTransaction(() => {
        if (isKillSwitchActiveInternal()) {
          insertReceipt({
            caseId,
            callSid: null,
            attemptVersion: null,
            category: "KILL_SWITCH",
            stage: "initiate_outbound",
            verdict: "BLOCKED",
            details: { reason: "kill_switch_active" },
          });
          return { ok: false, reason: "KILL_SWITCH_ACTIVE", caseId };
        }

        const pstn = limits?.adminPstn;
        const row = getCaseRow(caseId);
        if (!row && !pstn) {
          return { ok: false, reason: "NOT_FOUND", caseId };
        }
        if (row && isTerminalState(row.state)) {
          return { ok: false, reason: "TERMINAL_STATE", caseId, state: row.state };
        }
        if (row?.state === "CALLBACK_IN_PROGRESS") {
          return {
            ok: false,
            reason: "ALREADY_IN_PROGRESS",
            caseId,
            attemptVersion: row.current_attempt_version,
            outboundStatus: row.outbound_status ?? undefined,
            state: row.state,
          };
        }

        const ts = now();
        const reservedAtMs = limits?.reservedAtMs ?? Date.parse(ts);
        const reservedAt = new Date(reservedAtMs).toISOString();
        const pstnTarget = pstn ? (row?.callback_target ?? pstn.newCase.callbackTarget) : null;
        if (pstn && pstnTarget) {
          const used = db.prepare("SELECT 1 FROM pstn_dispatches WHERE token_digest = ?").get(pstn.tokenDigest);
          if (used) return { ok: false, reason: "PSTN_TOKEN_USED", caseId };
          const since = new Date(reservedAtMs - pstn.windowMs).toISOString();
          const { count } = db.prepare("SELECT COUNT(*) AS count FROM pstn_dispatches WHERE target = ? AND created_at > ?")
            .get(pstnTarget, since) as { count: number };
          if (count >= pstn.maxCalls) return { ok: false, reason: "PSTN_RATE_LIMIT", caseId };
        }
        if (limits?.dailyCallbackCap !== undefined) {
          const since = new Date(reservedAtMs - DAILY_CALLBACK_WINDOW_MS).toISOString();
          // Count reserved dials in the same transaction so concurrent sessions cannot overspend.
          const { count } = db.prepare(`
            SELECT COUNT(*) AS count FROM receipts AS intent
            JOIN cases ON cases.id = intent.case_id
            WHERE intent.category = 'OUTBOUND_INTENT' AND intent.stage = 'reserve_intent'
              AND intent.created_at > ? AND cases.session_id GLOB 'judge_*'
              AND cases.callback_target = 'client:' || cases.session_id
              AND NOT EXISTS (
                SELECT 1 FROM receipts AS dial
                WHERE dial.case_id = intent.case_id AND dial.attempt_version = intent.attempt_version
                  AND dial.category = 'OUTBOUND_DIALING' AND dial.call_sid LIKE 'replay-%'
              )
          `).get(since) as { count: number };
          if (count >= limits.dailyCallbackCap) return { ok: false, reason: "DAILY_CALLBACK_CAP", caseId };
        }
        if (limits) {
          const since = new Date(reservedAtMs - OUTBOUND_SLOT_TTL_MS).toISOString();
          // The case can defer and change version before Twilio ends its previous call.
          const { count } = db.prepare(`
            SELECT COUNT(*) AS count FROM receipts AS intent
            WHERE intent.category = 'OUTBOUND_INTENT' AND intent.stage = 'reserve_intent'
              AND intent.created_at >= ?
              AND NOT EXISTS (
                SELECT 1 FROM receipts AS dial
                WHERE dial.case_id = intent.case_id AND dial.attempt_version = intent.attempt_version
                  AND dial.category = 'OUTBOUND_DIALING'
                  AND (dial.call_sid LIKE 'replay-%' OR EXISTS (
                    SELECT 1 FROM receipts AS ended
                    WHERE ended.case_id = dial.case_id AND ended.attempt_version = dial.attempt_version
                      AND ended.call_sid = dial.call_sid AND ended.category = 'OUTBOUND_ENDED'
                  ))
              )
          `).get(since) as { count: number };
          if (count >= limits.maxInProgress) return { ok: false, reason: "CALLBACK_CAPACITY", caseId };
        }

        if (!row && pstn) insertCaseInternal({ ...pstn.newCase, id: caseId });
        const nextVersion = (row?.current_attempt_version ?? 0) + 1;
        const res = db
          .prepare(`
            UPDATE cases
            SET state = 'CALLBACK_IN_PROGRESS',
                current_attempt_version = ?,
                active_phase = 'GREETING_CONSENT',
                outbound_status = 'INTENT_RECORDED',
                active_call_sid = NULL,
                active_chunk_id = 0,
                failed_pin_attempts = 0,
                invalid_consent_attempts = 0,
                updated_at = ?
            WHERE id = ?
              AND state IN ('PENDING_CALLBACK', 'CALLBACK_LATER')
          `)
          .run(nextVersion, ts, caseId);

        if (res.changes !== 1) {
          return { ok: false, reason: "ALREADY_IN_PROGRESS", caseId };
        }

        if (pstn && pstnTarget) {
          db.prepare("INSERT INTO pstn_dispatches (token_digest, target, created_at) VALUES (?, ?, ?)")
            .run(pstn.tokenDigest, pstnTarget, reservedAt);
        }
        insertReceipt({
          caseId,
          callSid: null,
          attemptVersion: nextVersion,
          category: "OUTBOUND_INTENT",
          stage: "reserve_intent",
          verdict: "INTENT_RECORDED",
          details: { attemptVersion: nextVersion },
        }, reservedAt);

        return {
          ok: true,
          caseId,
          attemptVersion: nextVersion,
          outboundStatus: "INTENT_RECORDED",
          state: "CALLBACK_IN_PROGRESS",
        };
      });
    },

    confirmOutboundDialed(caseId: string, attemptVersion: number, callSid: string): TransitionResult {
      return runInTransaction(() => {
        const row = getCaseRow(caseId);
        const gate = validateLiveCallGate(row, caseId, attemptVersion, "confirm_outbound_dialed", {
          requireDialing: false,
        });
        const recordCallCreated = () => insertReceipt({
          caseId,
          callSid,
          attemptVersion,
          category: "OUTBOUND_DIALING",
          stage: "call_created",
          verdict: "DIALING",
          details: { attemptVersion },
        });
        if (gate.status === "FROZEN_CORRUPTED") {
          return {
            applied: true,
            caseState: "FROZEN",
            attemptPhase: "INTERRUPTED",
            initiatorNotice: INITIATOR_FROZEN_NOTICE,
          };
        }
        if (gate.status === "IGNORED") {
          if (row?.outbound_status === "CLOSED" && row.current_attempt_version === attemptVersion &&
              row.active_call_sid === null && callSid.trim()) {
            // A terminal webhook can close the case before the REST reply supplies its CallSid.
            const earlyEnd = db.prepare(`
              SELECT 1 FROM receipts AS ended
              WHERE ended.case_id = ? AND ended.attempt_version = ? AND ended.call_sid = ?
                AND ended.category = 'OUTBOUND_ENDED' AND NOT EXISTS (
                  SELECT 1 FROM receipts AS dial
                  WHERE dial.case_id = ended.case_id AND dial.attempt_version = ended.attempt_version
                    AND dial.category = 'OUTBOUND_DIALING'
                )
              LIMIT 1
            `).get(caseId, attemptVersion, callSid);
            if (earlyEnd) recordCallCreated();
          }
          return {
            applied: false,
            ignoredReason: gate.ignoredReason,
            caseState: gate.caseState,
            attemptPhase: gate.attemptPhase,
          };
        }
        if (gate.row.outbound_status !== "INTENT_RECORDED" || !callSid.trim()) {
          return {
            applied: false,
            ignoredReason: "STALE_EVENT_IGNORED",
            caseState: gate.row.state,
            attemptPhase: gate.row.active_phase,
          };
        }

        const ts = now();
        db.prepare(`
          UPDATE cases
          SET outbound_status = 'DIALING',
              active_call_sid = ?,
              updated_at = ?
          WHERE id = ?
            AND state = 'CALLBACK_IN_PROGRESS'
            AND current_attempt_version = ?
        `).run(callSid, ts, caseId, attemptVersion);

        recordCallCreated();

        return {
          applied: true,
          caseState: "CALLBACK_IN_PROGRESS",
          attemptPhase: gate.row.active_phase,
        };
      });
    },

    reconcileAfterRestart(caseId, lookupCallSid): TransitionResult {
      return runInTransaction(() => {
        const row = getCaseRow(caseId);
        if (!row) {
          return { applied: false, ignoredReason: "NOT_FOUND", caseState: null, attemptPhase: null };
        }
        if (isTerminalState(row.state)) {
          return {
            applied: false,
            ignoredReason: "TERMINAL_STATE",
            caseState: row.state,
            attemptPhase: row.active_phase,
          };
        }
        if (row.state !== "CALLBACK_IN_PROGRESS" || row.outbound_status !== "INTENT_RECORDED") {
          return {
            applied: false,
            ignoredReason: "NOT_IN_PROGRESS",
            caseState: row.state,
            attemptPhase: row.active_phase,
          };
        }

        const confirmedCallSid = lookupCallSid(caseId, row.current_attempt_version);
        if (confirmedCallSid) {
          const ts = now();
          db.prepare(`
            UPDATE cases
            SET outbound_status = 'DIALING',
                active_call_sid = ?,
                updated_at = ?
            WHERE id = ? AND current_attempt_version = ?
          `).run(confirmedCallSid, ts, caseId, row.current_attempt_version);

          insertReceipt({
            caseId,
            callSid: confirmedCallSid,
            attemptVersion: row.current_attempt_version,
            category: "OUTBOUND_DIALING",
            stage: "restart_reconcile",
            verdict: "RECONCILED_DIALING",
            details: { attemptVersion: row.current_attempt_version },
          });

          return {
            applied: true,
            caseState: "CALLBACK_IN_PROGRESS",
            attemptPhase: row.active_phase,
          };
        }

        freezeActiveAttempt(
          row,
          row.current_attempt_version,
          "INTERRUPTED",
          "restart_reconcile",
          "unconfirmed_outbound_intent",
        );
        return {
          applied: true,
          caseState: "FROZEN",
          attemptPhase: "INTERRUPTED",
          initiatorNotice: INITIATOR_FROZEN_NOTICE,
        };
      });
    },

    handleDtmf(caseId: string, attemptVersion: number, digit: string, callSid?: string): DtmfActionResult {
      return runInTransaction(() => {
        const gate = validateLiveCallGate(getCaseRow(caseId), caseId, attemptVersion, "dtmf", {
          requireDialing: true,
          callSid,
        });
        if (gate.status === "FROZEN_CORRUPTED") {
          return {
            applied: true,
            caseState: "FROZEN",
            attemptPhase: "INTERRUPTED",
            initiatorNotice: INITIATOR_FROZEN_NOTICE,
            promptAction: "FROZEN_NOTICE",
          };
        }
        if (gate.status === "IGNORED") {
          return {
            applied: false,
            ignoredReason: gate.ignoredReason,
            caseState: gate.caseState,
            attemptPhase: gate.attemptPhase,
            promptAction: "NONE",
          };
        }

        const row = gate.row;
        const cleanDigit = typeof digit === "string" ? digit.trim() : "";
        const ts = now();

        if (row.active_phase === "GREETING_CONSENT") {
          insertReceipt({
            caseId,
            callSid: row.active_call_sid,
            attemptVersion,
            category: "DTMF_STAGE",
            stage: "consent_received",
            verdict: cleanDigit === "1" ? "consent_yes" : cleanDigit === "9" ? "consent_freeze" : "consent_invalid",
            details: { phase: "GREETING_CONSENT" },
          });

          if (cleanDigit === "1") {
            db.prepare(`
              UPDATE cases
              SET active_phase = 'ACTIVE_QA_AND_VERIFY',
                  updated_at = ?
              WHERE id = ? AND state = 'CALLBACK_IN_PROGRESS' AND current_attempt_version = ?
            `).run(ts, caseId, attemptVersion);

            insertReceipt({
              caseId,
              callSid: row.active_call_sid,
              attemptVersion,
              category: "STATE_TRANSITION",
              stage: "consent_granted",
              verdict: "ACTIVE_QA_AND_VERIFY",
              details: { attemptVersion },
            });

            return {
              applied: true,
              caseState: "CALLBACK_IN_PROGRESS",
              attemptPhase: "ACTIVE_QA_AND_VERIFY",
              promptAction: "CONSENT_GRANTED",
            };
          }

          if (cleanDigit === "9") {
            freezeActiveAttempt(row, attemptVersion, "COMPLETED_FROZEN", "consent_rejected", "callee_pressed_9");
            return {
              applied: true,
              caseState: "FROZEN",
              attemptPhase: "COMPLETED_FROZEN",
              initiatorNotice: INITIATOR_FROZEN_NOTICE,
              promptAction: "FROZEN_NOTICE",
            };
          }

          const nextInvalid = row.invalid_consent_attempts + 1;
          db.prepare(`
            UPDATE cases SET invalid_consent_attempts = ?, updated_at = ?
            WHERE id = ? AND current_attempt_version = ?
          `).run(nextInvalid, ts, caseId, attemptVersion);
          if (nextInvalid >= MAX_INVALID_CONSENT_ATTEMPTS) {
            freezeActiveAttempt(row, attemptVersion, "COMPLETED_FROZEN", "consent_invalid_limit", "max_invalid_consent_digits");
            return {
              applied: true,
              caseState: "FROZEN",
              attemptPhase: "COMPLETED_FROZEN",
              initiatorNotice: INITIATOR_FROZEN_NOTICE,
              promptAction: "FROZEN_NOTICE",
            };
          }

          return {
            applied: true,
            caseState: "CALLBACK_IN_PROGRESS",
            attemptPhase: "GREETING_CONSENT",
            promptAction: "REPLAY_CONSENT",
          };
        }

        if (row.active_phase === "ACTIVE_QA_AND_VERIFY") {
          if (cleanDigit === "1") {
            pinBuffers.delete(attemptKey(caseId, attemptVersion));
            db.prepare(`
              UPDATE cases SET active_phase = 'PIN_ENTRY', updated_at = ?
              WHERE id = ? AND state = 'CALLBACK_IN_PROGRESS' AND current_attempt_version = ?
            `).run(ts, caseId, attemptVersion);

            insertReceipt({
              caseId,
              callSid: row.active_call_sid,
              attemptVersion,
              category: "STATE_TRANSITION",
              stage: "enter_pin_entry",
              verdict: "PIN_ENTRY",
              details: { llmIsolated: true },
            });

            return {
              applied: true,
              caseState: "CALLBACK_IN_PROGRESS",
              attemptPhase: "PIN_ENTRY",
              promptAction: "ENTER_PIN_ENTRY",
            };
          }

          if (cleanDigit === "2") {
            pinBuffers.delete(attemptKey(caseId, attemptVersion));
            db.prepare(`
              UPDATE cases
              SET state = 'CALLBACK_LATER',
                  active_phase = 'DEFERRED_LATER',
                  outbound_status = 'CLOSED',
                  updated_at = ?
              WHERE id = ? AND state = 'CALLBACK_IN_PROGRESS' AND current_attempt_version = ?
            `).run(ts, caseId, attemptVersion);

            insertReceipt({
              caseId,
              callSid: row.active_call_sid,
              attemptVersion,
              category: "STATE_TRANSITION",
              stage: "defer_callback",
              verdict: "CALLBACK_LATER",
              details: { closedAttemptVersion: attemptVersion },
            });

            return {
              applied: true,
              caseState: "CALLBACK_LATER",
              attemptPhase: "DEFERRED_LATER",
              promptAction: "CALLBACK_LATER_ACK",
            };
          }

          if (cleanDigit === "9") {
            freezeActiveAttempt(row, attemptVersion, "COMPLETED_FROZEN", "qa_rejected", "callee_pressed_9");
            return {
              applied: true,
              caseState: "FROZEN",
              attemptPhase: "COMPLETED_FROZEN",
              initiatorNotice: INITIATOR_FROZEN_NOTICE,
              promptAction: "FROZEN_NOTICE",
            };
          }

          return {
            applied: true,
            caseState: "CALLBACK_IN_PROGRESS",
            attemptPhase: "ACTIVE_QA_AND_VERIFY",
            promptAction: "KEYPAD_REMINDER",
          };
        }

        // Narrowed by validateLiveCallGate to ActiveAttemptPhase: remaining phase is PIN_ENTRY.
        const _pinPhase: "PIN_ENTRY" = row.active_phase;
        void _pinPhase;
        const key = attemptKey(caseId, attemptVersion);
          if (cleanDigit === "*") {
            pinBuffers.delete(key);
            insertReceipt({
              caseId,
              callSid: row.active_call_sid,
              attemptVersion,
              category: "DTMF_STAGE",
              stage: "parsed",
              verdict: "buffer_cleared",
              details: { phase: "PIN_ENTRY" },
            });
            return {
              applied: true,
              caseState: "CALLBACK_IN_PROGRESS",
              attemptPhase: "PIN_ENTRY",
              promptAction: "BUFFER_CLEARED",
            };
          }

          if (cleanDigit === "#") {
            pinBuffers.delete(key);
            db.prepare(`
              UPDATE cases SET active_phase = 'ACTIVE_QA_AND_VERIFY', updated_at = ?
              WHERE id = ? AND state = 'CALLBACK_IN_PROGRESS' AND current_attempt_version = ?
            `).run(ts, caseId, attemptVersion);
            insertReceipt({
              caseId,
              callSid: row.active_call_sid,
              attemptVersion,
              category: "STATE_TRANSITION",
              stage: "exit_pin_entry",
              verdict: "ACTIVE_QA_AND_VERIFY",
              details: { attemptVersion },
            });
            return {
              applied: true,
              caseState: "CALLBACK_IN_PROGRESS",
              attemptPhase: "ACTIVE_QA_AND_VERIFY",
              promptAction: "EXIT_PIN_ENTRY",
            };
          }

          if (!/^\d$/.test(cleanDigit)) {
            insertReceipt({
              caseId,
              callSid: row.active_call_sid,
              attemptVersion,
              category: "DTMF_STAGE",
              stage: "parsed",
              verdict: "invalid_key_ignored",
              details: { phase: "PIN_ENTRY" },
            });
            return {
              applied: true,
              caseState: "CALLBACK_IN_PROGRESS",
              attemptPhase: "PIN_ENTRY",
              promptAction: "KEYPAD_REMINDER",
            };
          }

          const currentBuf = (pinBuffers.get(key) ?? "") + cleanDigit;
          insertReceipt({
            caseId,
            callSid: row.active_call_sid,
            attemptVersion,
            category: "DTMF_STAGE",
            stage: "received",
            verdict: "digit_buffered",
            details: { bufferedLength: currentBuf.length },
          });
          insertReceipt({
            caseId,
            callSid: row.active_call_sid,
            attemptVersion,
            category: "DTMF_STAGE",
            stage: "parsed",
            verdict: "digit_accepted",
            details: { bufferedLength: currentBuf.length },
          });

          if (currentBuf.length < PIN_LENGTH) {
            pinBuffers.set(key, currentBuf);
            return {
              applied: true,
              caseState: "CALLBACK_IN_PROGRESS",
              attemptPhase: "PIN_ENTRY",
              promptAction: "DIGIT_ACCEPTED",
            };
          }

          pinBuffers.delete(key);
          const candidateMac = computePinMac(requireHmacKey(), caseId, currentBuf);
          const matched = constantTimeHexMatch(candidateMac, row.verification_pin_mac);

          insertReceipt({
            caseId,
            callSid: row.active_call_sid,
            attemptVersion,
            category: "DTMF_STAGE",
            stage: "verdict",
            verdict: matched ? "match" : "mismatch",
            details: { attemptVersion },
          });

          if (matched) {
            const approveRes = db
              .prepare(`
                UPDATE cases
                SET state = 'APPROVED',
                    active_phase = 'COMPLETED_APPROVED',
                    outbound_status = 'CLOSED',
                    initiator_notice = 'Bank-account change APPROVED via out-of-band DTMF callback.',
                    updated_at = ?
                WHERE id = ?
                  AND state = 'CALLBACK_IN_PROGRESS'
                  AND current_attempt_version = ?
              `)
              .run(ts, caseId, attemptVersion);

            if (approveRes.changes !== 1) {
              throw new Error("Atomic single-use approval failed");
            }

            insertReceipt({
              caseId,
              callSid: row.active_call_sid,
              attemptVersion,
              category: "STATE_TRANSITION",
              stage: "pin_verified",
              verdict: "APPROVED",
              details: { attemptVersion },
            });

            return {
              applied: true,
              caseState: "APPROVED",
              attemptPhase: "COMPLETED_APPROVED",
              promptAction: "PIN_APPROVED",
            };
          }

          const nextFailed = row.failed_pin_attempts + 1;
          db.prepare(`
            UPDATE cases
            SET failed_pin_attempts = ?, updated_at = ?
            WHERE id = ? AND current_attempt_version = ?
          `).run(nextFailed, ts, caseId, attemptVersion);

          if (nextFailed >= MAX_FAILED_PIN_ATTEMPTS) {
            freezeActiveAttempt(row, attemptVersion, "COMPLETED_FROZEN", "pin_failed_limit", "max_failed_pin_attempts");
            return {
              applied: true,
              caseState: "FROZEN",
              attemptPhase: "COMPLETED_FROZEN",
              initiatorNotice: INITIATOR_FROZEN_NOTICE,
              failedPinAttempts: nextFailed,
              promptAction: "FROZEN_NOTICE",
            };
          }

          return {
            applied: true,
            caseState: "CALLBACK_IN_PROGRESS",
            attemptPhase: "PIN_ENTRY",
            failedPinAttempts: nextFailed,
            promptAction: "PIN_RETRY",
          };
      });
    },

    handleSpeechPrompt(
      caseId: string,
      attemptVersion: number,
      _text: string,
      callSid?: string,
    ): SpeechPromptResult {
      return runInTransaction(() => {
        const gate = validateLiveCallGate(getCaseRow(caseId), caseId, attemptVersion, "speech_prompt", {
          requireDialing: true,
          callSid,
        });
        if (gate.status === "FROZEN_CORRUPTED") {
          return { allowedForLlm: false, ignoredReason: "CORRUPTED_STATE_FROZEN" };
        }
        if (gate.status === "IGNORED") {
          return {
            allowedForLlm: false,
            ignoredReason: gate.ignoredReason === "NOT_FOUND" ? "NOT_IN_PROGRESS" : gate.ignoredReason,
          };
        }

        const row = gate.row;
        if (row.active_phase === "GREETING_CONSENT") {
          insertReceipt({
            caseId,
            callSid: row.active_call_sid,
            attemptVersion,
            category: "SPEECH_GATE",
            stage: "pre_consent_drop",
            verdict: "DROPPED",
            details: { reason: "consent_required" },
          });
          return { allowedForLlm: false, ignoredReason: "CONSENT_REQUIRED" };
        }

        if (row.active_phase === "PIN_ENTRY") {
          insertReceipt({
            caseId,
            callSid: row.active_call_sid,
            attemptVersion,
            category: "SPEECH_GATE",
            stage: "pin_entry_drop",
            verdict: "DROPPED",
            details: { reason: "pin_entry_isolated" },
          });
          return { allowedForLlm: false, ignoredReason: "PIN_ENTRY_ISOLATED" };
        }

        return {
          allowedForLlm: true,
          caseFacts: toPublicFacts(row),
        };
      });
    },

    handleInterrupt(
      caseId: string,
      attemptVersion: number,
      resolvedChunkId: number | null,
      callSid?: string,
    ): InterruptResult {
      return runInTransaction(() => {
        const gate = validateLiveCallGate(getCaseRow(caseId), caseId, attemptVersion, "interrupt", {
          requireDialing: true,
          callSid,
        });
        if (gate.status === "FROZEN_CORRUPTED") {
          return { applied: false, ignoredReason: "TERMINAL_STATE" };
        }
        if (gate.status === "IGNORED") {
          return {
            applied: false,
            ignoredReason: gate.ignoredReason === "NOT_FOUND" ? "NOT_IN_PROGRESS" : gate.ignoredReason,
          };
        }

        const row = gate.row;
        const isValidChunk =
          resolvedChunkId !== null &&
          Number.isInteger(resolvedChunkId) &&
          resolvedChunkId >= 0 &&
          resolvedChunkId < totalChunks;

        const resumeChunkId = isValidChunk ? resolvedChunkId : row.active_chunk_id;
        const replayedInterruptedChunk = !isValidChunk;
        const ts = now();

        db.prepare(`
          UPDATE cases
          SET active_chunk_id = ?, updated_at = ?
          WHERE id = ? AND state = 'CALLBACK_IN_PROGRESS' AND current_attempt_version = ?
        `).run(resumeChunkId, ts, caseId, attemptVersion);

        insertReceipt({
          caseId,
          callSid: row.active_call_sid,
          attemptVersion,
          category: "INTERRUPT_RESUME",
          stage: "chunk_cursor",
          verdict: replayedInterruptedChunk ? "REPLAY_CURRENT_CHUNK" : "RESOLVED_CHUNK",
          details: {
            previousChunkId: row.active_chunk_id,
            resumeChunkId,
            replayedInterruptedChunk,
          },
        });

        return {
          applied: true,
          resumeChunkId,
          replayedInterruptedChunk,
        };
      });
    },

    handleActiveFailure(
      caseId: string,
      attemptVersion: number,
      reason: ActiveFailureReason,
      callSid?: string,
    ): TransitionResult {
      return runInTransaction(() => {
        const gate = validateLiveCallGate(
          getCaseRow(caseId),
          caseId,
          attemptVersion,
          `active_failure:${reason}`,
          {
            requireDialing: false,
            callSid,
            requireCallSidMatch: TWILIO_WEBHOOK_FAILURE_REASONS.has(reason),
          },
        );
        if (gate.status === "FROZEN_CORRUPTED") {
          return {
            applied: true,
            caseState: "FROZEN",
            attemptPhase: "INTERRUPTED",
            initiatorNotice: INITIATOR_FROZEN_NOTICE,
          };
        }
        if (gate.status === "IGNORED") {
          return {
            applied: false,
            ignoredReason: gate.ignoredReason,
            caseState: gate.caseState,
            attemptPhase: gate.attemptPhase,
          };
        }

        freezeActiveAttempt(gate.row, attemptVersion, "INTERRUPTED", `active_failure:${reason}`, reason);
        return {
          applied: true,
          caseState: "FROZEN",
          attemptPhase: "INTERRUPTED",
          initiatorNotice: INITIATOR_FROZEN_NOTICE,
        };
      });
    },

    async runWithOutboundDispatchGate<T>(fn: () => Promise<T>): Promise<T> {
      if (isKillSwitchActiveInternal()) {
        throw new Error("KILL_SWITCH_ACTIVE");
      }
      const task = Promise.resolve().then(fn);
      inFlightDispatches.add(task);
      try {
        return await task;
      } finally {
        inFlightDispatches.delete(task);
      }
    },

    async waitForInFlightDispatches(): Promise<void> {
      while (inFlightDispatches.size > 0) {
        await Promise.allSettled([...inFlightDispatches]);
      }
    },

    listUnconfirmedIntents(): Array<{ caseId: string; attemptVersion: number }> {
      const rows = db
        .prepare(
          "SELECT id, current_attempt_version FROM cases WHERE state = 'CALLBACK_IN_PROGRESS' AND outbound_status = 'INTENT_RECORDED' ORDER BY updated_at ASC",
        )
        .all() as unknown as Array<{ id: string; current_attempt_version: number }>;
      return rows.map((r) => ({ caseId: r.id, attemptVersion: r.current_attempt_version }));
    },

    activateKillSwitch(reason = "teardown"): void {
      runInTransaction(() => {
        const ts = now();
        db.prepare(`
          INSERT INTO system_flags (key, value, updated_at)
          VALUES ('kill_switch', '1', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(ts);
        insertReceipt({
          caseId: null,
          callSid: null,
          attemptVersion: null,
          category: "KILL_SWITCH",
          stage: "activate_kill_switch",
          verdict: "ENABLED",
          details: { reason },
        });
      });
    },

    isKillSwitchActive(): boolean {
      return isKillSwitchActiveInternal();
    },

    recordDiagnosticReceipt(receipt) {
      return runInTransaction(() => insertReceipt(receipt));
    },

    close(): void {
      pinBuffers.clear();
      db.close();
    },
  };
}

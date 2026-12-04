import { randomUUID, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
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
  OutboundStatus,
  PayGuardEngine,
  PayGuardEngineOptions,
  SpeechPromptResult,
  TransitionResult,
} from "./types.js";

const INITIATOR_FROZEN_NOTICE = "Change NOT approved; contact vendor via original directory";
const DIRECTION_LOCK_MESSAGE =
  "Inbound calls can never authorize bank-account changes. A separate out-of-band callback to the pre-registered contact is required.";
const MAX_INVALID_CONSENT_ATTEMPTS = 3;
const MAX_FAILED_PIN_ATTEMPTS = 3;
const PIN_LENGTH = 4;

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
  verification_pin: string;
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

const CLOSED_PHASES: ReadonlySet<AttemptPhase> = new Set([
  "COMPLETED_APPROVED",
  "COMPLETED_FROZEN",
  "DEFERRED_LATER",
  "INTERRUPTED",
]);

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

function constantTimePinMatch(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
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
  const now = options.now ?? (() => new Date().toISOString());
  const totalChunks = options.totalChunks ?? 3;
  // In-memory only: raw DTMF PIN digits are never persisted to SQLite or logs.
  const pinBuffers = new Map<string, string>();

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
      verification_pin TEXT NOT NULL,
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

    CREATE TABLE IF NOT EXISTS system_flags (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  function runInTransaction<T>(fn: () => T): T {
    // Bounded retry guards against instantaneous SQLITE_BUSY under multi-connection WAL contention.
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
  ): DiagnosticReceipt {
    const createdAt = now();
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
    const ts = now();
    db.prepare(`
      INSERT INTO cases (
        id, session_id, state, current_attempt_version, active_phase, outbound_status,
        active_call_sid, active_chunk_id, failed_pin_attempts, invalid_consent_attempts,
        initiator_notice, vendor_name, invoice_id, amount_usd, old_bank_last4,
        new_bank_last4, requester_name, verification_pin, callback_target,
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
      input.verificationPin,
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

  function rejectStaleOrTerminal(
    row: CaseRow | null,
    caseId: string,
    attemptVersion: number,
    stage: string,
  ): {
    ignoredReason: "NOT_FOUND" | "TERMINAL_STATE" | "STALE_EVENT_IGNORED";
    caseState: CaseState | null;
    attemptPhase: AttemptPhase | null;
  } | null {
    if (!row) {
      return { ignoredReason: "NOT_FOUND", caseState: null, attemptPhase: null };
    }
    if (isTerminalState(row.state)) {
      insertReceipt({
        caseId,
        callSid: row.active_call_sid,
        attemptVersion,
        category: "STALE_EVENT_IGNORED",
        stage,
        verdict: "TERMINAL_STATE",
        details: { currentState: row.state, currentVersion: row.current_attempt_version },
      });
      return {
        ignoredReason: "TERMINAL_STATE",
        caseState: row.state,
        attemptPhase: row.active_phase,
      };
    }
    if (
      row.state !== "CALLBACK_IN_PROGRESS" ||
      attemptVersion !== row.current_attempt_version ||
      row.active_phase === null ||
      CLOSED_PHASES.has(row.active_phase)
    ) {
      insertReceipt({
        caseId,
        callSid: row.active_call_sid,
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
        ignoredReason: "STALE_EVENT_IGNORED",
        caseState: row.state,
        attemptPhase: row.active_phase,
      };
    }
    return null;
  }

  return {
    createCase(input: CreateCaseInput): CaseRecord {
      return runInTransaction(() => mapCaseRow(insertCaseInternal(input)));
    },

    getCase(caseId: string): CaseRecord | null {
      const row = getCaseRow(caseId);
      return row ? mapCaseRow(row) : null;
    },

    listCasesBySession(sessionId: string): CaseRecord[] {
      const rows = db
        .prepare("SELECT * FROM cases WHERE session_id = ? ORDER BY created_at DESC, id ASC")
        .all(sessionId) as unknown as CaseRow[];
      return rows.map(mapCaseRow);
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
        params.push(filter.since);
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

    initiateOutbound(caseId: string): OutboundIntentResult {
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

        const row = getCaseRow(caseId);
        if (!row) {
          return { ok: false, reason: "NOT_FOUND", caseId };
        }
        if (isTerminalState(row.state)) {
          return { ok: false, reason: "TERMINAL_STATE", caseId, state: row.state };
        }
        if (row.state === "CALLBACK_IN_PROGRESS") {
          return {
            ok: false,
            reason: "ALREADY_IN_PROGRESS",
            caseId,
            attemptVersion: row.current_attempt_version,
            outboundStatus: row.outbound_status ?? undefined,
            state: row.state,
          };
        }

        const nextVersion = row.current_attempt_version + 1;
        const ts = now();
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

        insertReceipt({
          caseId,
          callSid: null,
          attemptVersion: nextVersion,
          category: "OUTBOUND_INTENT",
          stage: "reserve_intent",
          verdict: "INTENT_RECORDED",
          details: { attemptVersion: nextVersion },
        });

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
        const rejected = rejectStaleOrTerminal(row, caseId, attemptVersion, "confirm_outbound_dialed");
        if (rejected) {
          return { applied: false, ...rejected };
        }
        if (!row || row.outbound_status !== "INTENT_RECORDED") {
          return {
            applied: false,
            ignoredReason: "STALE_EVENT_IGNORED",
            caseState: row?.state ?? null,
            attemptPhase: row?.active_phase ?? null,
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

        insertReceipt({
          caseId,
          callSid,
          attemptVersion,
          category: "OUTBOUND_DIALING",
          stage: "call_created",
          verdict: "DIALING",
          details: { attemptVersion },
        });

        return {
          applied: true,
          caseState: "CALLBACK_IN_PROGRESS",
          attemptPhase: row.active_phase,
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

    handleDtmf(caseId: string, attemptVersion: number, digit: string): DtmfActionResult {
      return runInTransaction(() => {
        const row = getCaseRow(caseId);
        const rejected = rejectStaleOrTerminal(row, caseId, attemptVersion, "dtmf");
        if (rejected) {
          return { applied: false, promptAction: "NONE", ...rejected };
        }
        if (!row) {
          return {
            applied: false,
            ignoredReason: "NOT_FOUND",
            caseState: null,
            attemptPhase: null,
            promptAction: "NONE",
          };
        }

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
          if (nextInvalid >= MAX_INVALID_CONSENT_ATTEMPTS) {
            db.prepare(`
              UPDATE cases SET invalid_consent_attempts = ?, updated_at = ?
              WHERE id = ? AND current_attempt_version = ?
            `).run(nextInvalid, ts, caseId, attemptVersion);
            freezeActiveAttempt(row, attemptVersion, "COMPLETED_FROZEN", "consent_invalid_limit", "max_invalid_consent_digits");
            return {
              applied: true,
              caseState: "FROZEN",
              attemptPhase: "COMPLETED_FROZEN",
              initiatorNotice: INITIATOR_FROZEN_NOTICE,
              promptAction: "FROZEN_NOTICE",
            };
          }

          db.prepare(`
            UPDATE cases SET invalid_consent_attempts = ?, updated_at = ?
            WHERE id = ? AND current_attempt_version = ?
          `).run(nextInvalid, ts, caseId, attemptVersion);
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

        if (row.active_phase === "PIN_ENTRY") {
          const key = attemptKey(caseId, attemptVersion);
          if (cleanDigit === "*") {
            pinBuffers.delete(key);
            insertReceipt({
              caseId,
              callSid: row.active_call_sid,
              attemptVersion,
              category: "DTMF_STAGE",
              stage: "buffer_cleared",
              verdict: "cleared",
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

          if (currentBuf.length < PIN_LENGTH) {
            pinBuffers.set(key, currentBuf);
            return {
              applied: true,
              caseState: "CALLBACK_IN_PROGRESS",
              attemptPhase: "PIN_ENTRY",
              promptAction: "DIGIT_ACCEPTED",
            };
          }

          // Wipe buffer immediately on 4th digit before comparison/logging.
          pinBuffers.delete(key);
          const matched = constantTimePinMatch(currentBuf, row.verification_pin);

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
        }

        return {
          applied: false,
          ignoredReason: "STALE_EVENT_IGNORED",
          caseState: row.state,
          attemptPhase: row.active_phase,
          promptAction: "NONE",
        };
      });
    },

    handleSpeechPrompt(caseId: string, attemptVersion: number, _text: string): SpeechPromptResult {
      return runInTransaction(() => {
        const row = getCaseRow(caseId);
        const rejected = rejectStaleOrTerminal(row, caseId, attemptVersion, "speech_prompt");
        if (rejected) {
          return {
            allowedForLlm: false,
            ignoredReason: rejected.ignoredReason === "NOT_FOUND" ? "NOT_IN_PROGRESS" : rejected.ignoredReason,
          };
        }
        if (!row) {
          return { allowedForLlm: false, ignoredReason: "NOT_IN_PROGRESS" };
        }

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
    ): InterruptResult {
      return runInTransaction(() => {
        const row = getCaseRow(caseId);
        const rejected = rejectStaleOrTerminal(row, caseId, attemptVersion, "interrupt");
        if (rejected) {
          return {
            applied: false,
            ignoredReason: rejected.ignoredReason === "NOT_FOUND" ? "NOT_IN_PROGRESS" : rejected.ignoredReason,
          };
        }
        if (!row) {
          return { applied: false, ignoredReason: "NOT_IN_PROGRESS" };
        }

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
    ): TransitionResult {
      return runInTransaction(() => {
        const row = getCaseRow(caseId);
        const rejected = rejectStaleOrTerminal(row, caseId, attemptVersion, `active_failure:${reason}`);
        if (rejected) {
          return { applied: false, ...rejected };
        }
        if (!row) {
          return { applied: false, ignoredReason: "NOT_FOUND", caseState: null, attemptPhase: null };
        }

        freezeActiveAttempt(row, attemptVersion, "INTERRUPTED", `active_failure:${reason}`, reason);
        return {
          applied: true,
          caseState: "FROZEN",
          attemptPhase: "INTERRUPTED",
          initiatorNotice: INITIATOR_FROZEN_NOTICE,
        };
      });
    },

    setKillSwitch(active: boolean, reason = "operator_toggle"): void {
      runInTransaction(() => {
        const ts = now();
        db.prepare(`
          INSERT INTO system_flags (key, value, updated_at)
          VALUES ('kill_switch', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(active ? "1" : "0", ts);
        insertReceipt({
          caseId: null,
          callSid: null,
          attemptVersion: null,
          category: "KILL_SWITCH",
          stage: "set_kill_switch",
          verdict: active ? "ENABLED" : "DISABLED",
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

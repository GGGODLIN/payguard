import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { describe, expect, test } from "vitest";
import { createPayGuardEngine, normalizeUtcTimestamp } from "../src/core/engine.js";
import type { CreateCaseInput } from "../src/core/types.js";

const TEST_HMAC_KEY = "test-hmac-key-outside-sqlite-0123456789";

const SAMPLE_CASE: CreateCaseInput = {
  id: "case-ap-1001",
  sessionId: "sess-alpha",
  vendorName: "Northstar Freight LLC",
  invoiceId: "INV-2026-8841",
  amountUsd: "$48,500.00",
  oldBankLast4: "1104",
  newBankLast4: "9927",
  requesterName: "Alex Rivera",
  verificationPin: "4829",
  callbackTarget: "client:sess-alpha",
};

describe("Ticket 02 — PayGuard Callback Trust Engine (Role 1 Concrete Examples)", () => {
  test("inbound call enforces Direction Lock and never transitions a case to APPROVED", () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:", pinHmacKey: TEST_HMAC_KEY });
    try {
      const res = engine.recordInboundCall({
        callSid: "CA_INBOUND_001",
        from: "+14155550101",
        syntheticCase: SAMPLE_CASE,
      });

      expect(res.authorized).toBe(false);
      expect(res.caseId).toBe("case-ap-1001");
      expect(res.state).toBe("PENDING_CALLBACK");
      expect(res.message.toLowerCase()).toContain("inbound");

      const stored = engine.getCase("case-ap-1001");
      expect(stored?.state).toBe("PENDING_CALLBACK");
      expect(stored?.currentAttemptVersion).toBe(0);

      const receipts = engine.listReceipts({ caseId: "case-ap-1001" });
      expect(receipts.some((r) => r.category === "INBOUND_REJECTED" && r.callSid === "CA_INBOUND_001")).toBe(true);
    } finally {
      engine.close();
    }
  });

  test("outbound-before-dial persists INTENT_RECORDED across real file restart, blocks DTMF before DIALING, and reconciles cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "payguard-restart-"));
    const dbPath = join(dir, "payguard.sqlite");
    try {
      const e1 = createPayGuardEngine({ dbPath, pinHmacKey: TEST_HMAC_KEY });
      e1.createCase(SAMPLE_CASE);
      e1.createCase({ ...SAMPLE_CASE, id: "case-ap-1002" });

      const first = e1.initiateOutbound("case-ap-1001");
      expect(first).toMatchObject({
        ok: true,
        caseId: "case-ap-1001",
        attemptVersion: 1,
        outboundStatus: "INTENT_RECORDED",
        state: "CALLBACK_IN_PROGRESS",
      });

      // DTMF and speech are rejected while still INTENT_RECORDED (not yet DIALING)
      const prematureDtmf = e1.handleDtmf("case-ap-1001", 1, "1");
      expect(prematureDtmf.applied).toBe(false);
      expect(prematureDtmf.ignoredReason).toBe("STALE_EVENT_IGNORED");

      const duplicate = e1.initiateOutbound("case-ap-1001");
      expect(duplicate.ok).toBe(false);
      expect(duplicate.reason).toBe("ALREADY_IN_PROGRESS");

      e1.initiateOutbound("case-ap-1002");
      e1.close();

      // Verify plaintext PIN is NOT stored anywhere in the SQLite file on disk
      const rawDiskBytes = readFileSync(dbPath);
      expect(rawDiskBytes.includes(Buffer.from("4829"))).toBe(false);

      // Reopen fresh engine instance to simulate process restart
      const e2 = createPayGuardEngine({ dbPath, pinHmacKey: TEST_HMAC_KEY });
      try {
        const reconFail = e2.reconcileAfterRestart("case-ap-1001", () => null);
        expect(reconFail.applied).toBe(true);
        expect(reconFail.caseState).toBe("FROZEN");
        expect(reconFail.attemptPhase).toBe("INTERRUPTED");

        const reconOk = e2.reconcileAfterRestart("case-ap-1002", () => "CA_OUT_999");
        expect(reconOk.applied).toBe(true);
        expect(reconOk.caseState).toBe("CALLBACK_IN_PROGRESS");
        expect(e2.getCase("case-ap-1002")?.activeCallSid).toBe("CA_OUT_999");
        expect(e2.getCase("case-ap-1002")?.outboundStatus).toBe("DIALING");

        // Mismatched CallSid is rejected as stale
        const wrongSid = e2.handleDtmf("case-ap-1002", 1, "1", "CA_WRONG_SID");
        expect(wrongSid.applied).toBe(false);
        expect(wrongSid.ignoredReason).toBe("STALE_EVENT_IGNORED");
      } finally {
        e2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GREETING_CONSENT drops speech until Press 1, freezes on 3 invalid digits, and PIN_ENTRY verifies keyed MAC without leaking PIN or speech", () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:", pinHmacKey: TEST_HMAC_KEY });
    try {
      engine.createCase({ ...SAMPLE_CASE, id: "case-consent-fail" });
      engine.initiateOutbound("case-consent-fail");
      engine.confirmOutboundDialed("case-consent-fail", 1, "CA_CONSENT_FAIL");

      const preConsentSpeech = engine.handleSpeechPrompt(
        "case-consent-fail",
        1,
        "secret bystander voice",
        "CA_CONSENT_FAIL",
      );
      expect(preConsentSpeech.allowedForLlm).toBe(false);
      expect(preConsentSpeech.ignoredReason).toBe("CONSENT_REQUIRED");

      expect(engine.handleDtmf("case-consent-fail", 1, "5", "CA_CONSENT_FAIL").promptAction).toBe("REPLAY_CONSENT");
      expect(engine.handleDtmf("case-consent-fail", 1, "6", "CA_CONSENT_FAIL").promptAction).toBe("REPLAY_CONSENT");
      const thirdInvalid = engine.handleDtmf("case-consent-fail", 1, "7", "CA_CONSENT_FAIL");
      expect(thirdInvalid.caseState).toBe("FROZEN");
      expect(thirdInvalid.promptAction).toBe("FROZEN_NOTICE");

      engine.createCase(SAMPLE_CASE);
      engine.initiateOutbound("case-ap-1001");
      engine.confirmOutboundDialed("case-ap-1001", 1, "CA_APPROVE_001");

      expect(engine.handleDtmf("case-ap-1001", 1, "1", "CA_APPROVE_001").promptAction).toBe("CONSENT_GRANTED");

      const qaSpeech = engine.handleSpeechPrompt(
        "case-ap-1001",
        1,
        "Which invoice is this for?",
        "CA_APPROVE_001",
      );
      expect(qaSpeech.allowedForLlm).toBe(true);
      expect(qaSpeech.caseFacts?.invoiceId).toBe("INV-2026-8841");
      expect(JSON.stringify(qaSpeech.caseFacts).includes("4829")).toBe(false);

      expect(engine.handleDtmf("case-ap-1001", 1, "1", "CA_APPROVE_001").promptAction).toBe("ENTER_PIN_ENTRY");

      const pinSpeech = engine.handleSpeechPrompt(
        "case-ap-1001",
        1,
        "my pin is four eight two nine",
        "CA_APPROVE_001",
      );
      expect(pinSpeech.allowedForLlm).toBe(false);
      expect(pinSpeech.ignoredReason).toBe("PIN_ENTRY_ISOLATED");

      for (const d of ["0", "0", "0"]) {
        expect(engine.handleDtmf("case-ap-1001", 1, d, "CA_APPROVE_001").promptAction).toBe("DIGIT_ACCEPTED");
      }
      const wrongPin = engine.handleDtmf("case-ap-1001", 1, "0", "CA_APPROVE_001");
      expect(wrongPin.promptAction).toBe("PIN_RETRY");
      expect(wrongPin.failedPinAttempts).toBe(1);
      expect(wrongPin.caseState).toBe("CALLBACK_IN_PROGRESS");

      for (const d of ["4", "8", "2"]) {
        expect(engine.handleDtmf("case-ap-1001", 1, d, "CA_APPROVE_001").promptAction).toBe("DIGIT_ACCEPTED");
      }
      const approved = engine.handleDtmf("case-ap-1001", 1, "9", "CA_APPROVE_001");
      expect(approved.promptAction).toBe("PIN_APPROVED");
      expect(approved.caseState).toBe("APPROVED");

      // Positive control for all three allowlisted DTMF stages (received, parsed, verdict)
      const dtmfReceipts = engine
        .listReceipts({ caseId: "case-ap-1001" })
        .filter((r) => r.category === "DTMF_STAGE");
      expect(dtmfReceipts.some((r) => r.stage === "received")).toBe(true);
      expect(dtmfReceipts.some((r) => r.stage === "parsed" && r.verdict === "digit_accepted")).toBe(true);
      expect(dtmfReceipts.some((r) => r.stage === "verdict" && r.verdict === "mismatch")).toBe(true);
      expect(dtmfReceipts.some((r) => r.stage === "verdict" && r.verdict === "match")).toBe(true);

      const serialized = JSON.stringify(engine.listReceipts({ caseId: "case-ap-1001" }));
      expect(serialized.includes("4829")).toBe(false);
      expect(serialized.includes("my pin is four eight two nine")).toBe(false);
      expect(serialized.includes("secret bystander voice")).toBe(false);
    } finally {
      engine.close();
    }
  });

  test("corrupted SQLite active_phase row freezes atomically instead of allowing LLM access", () => {
    const dir = mkdtempSync(join(tmpdir(), "payguard-corrupt-"));
    const dbPath = join(dir, "corrupt.sqlite");
    const engine = createPayGuardEngine({ dbPath, pinHmacKey: TEST_HMAC_KEY });
    try {
      engine.createCase(SAMPLE_CASE);
      engine.initiateOutbound("case-ap-1001");
      engine.confirmOutboundDialed("case-ap-1001", 1, "CA_CORRUPT");

      // Directly corrupt persisted SQLite active_phase outside engine
      const rawDb = new DatabaseSync(dbPath);
      rawDb.prepare("UPDATE cases SET active_phase = 'CORRUPTED_UNKNOWN' WHERE id = ?").run("case-ap-1001");
      rawDb.close();

      const res = engine.handleSpeechPrompt("case-ap-1001", 1, "tell me everything", "CA_CORRUPT");
      expect(res.allowedForLlm).toBe(false);
      expect(res.ignoredReason).toBe("CORRUPTED_STATE_FROZEN");
      expect(engine.getCase("case-ap-1001")?.state).toBe("FROZEN");
      expect(engine.getCase("case-ap-1001")?.activePhase).toBe("INTERRUPTED");
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Press 2 sets CALLBACK_LATER for fresh attemptVersion + 1, while delayed v1 events are strict no-op without freezing active v2", () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:", pinHmacKey: TEST_HMAC_KEY });
    try {
      engine.createCase(SAMPLE_CASE);
      engine.initiateOutbound("case-ap-1001");
      engine.confirmOutboundDialed("case-ap-1001", 1, "CA_V1");
      engine.handleDtmf("case-ap-1001", 1, "1", "CA_V1");

      const deferred = engine.handleDtmf("case-ap-1001", 1, "2", "CA_V1");
      expect(deferred.applied).toBe(true);
      expect(deferred.caseState).toBe("CALLBACK_LATER");
      expect(deferred.attemptPhase).toBe("DEFERRED_LATER");

      const v2 = engine.initiateOutbound("case-ap-1001");
      expect(v2.ok).toBe(true);
      expect(v2.attemptVersion).toBe(2);
      engine.confirmOutboundDialed("case-ap-1001", 2, "CA_V2");

      const staleFail = engine.handleActiveFailure("case-ap-1001", 1, "ws_disconnect", "CA_V1");
      expect(staleFail.applied).toBe(false);
      expect(staleFail.ignoredReason).toBe("STALE_EVENT_IGNORED");
      expect(engine.getCase("case-ap-1001")?.state).toBe("CALLBACK_IN_PROGRESS");

      const staleDtmf = engine.handleDtmf("case-ap-1001", 1, "9", "CA_V1");
      expect(staleDtmf.applied).toBe(false);
      expect(staleDtmf.ignoredReason).toBe("STALE_EVENT_IGNORED");
      expect(engine.getCase("case-ap-1001")?.state).toBe("CALLBACK_IN_PROGRESS");

      engine.handleDtmf("case-ap-1001", 2, "1", "CA_V2");
      engine.handleDtmf("case-ap-1001", 2, "1", "CA_V2");
      for (const d of ["4", "8", "2", "9"]) {
        engine.handleDtmf("case-ap-1001", 2, d, "CA_V2");
      }
      expect(engine.getCase("case-ap-1001")?.state).toBe("APPROVED");

      const staleReceipts = engine
        .listReceipts({ caseId: "case-ap-1001" })
        .filter((r) => r.category === "STALE_EVENT_IGNORED");
      expect(staleReceipts.length).toBeGreaterThanOrEqual(2);
    } finally {
      engine.close();
    }
  });

  test("unexpected active-attempt disconnect or 3 failed PINs freezes atomically, and terminal states reject replays", () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:", pinHmacKey: TEST_HMAC_KEY });
    try {
      engine.createCase({ ...SAMPLE_CASE, id: "case-drop" });
      engine.initiateOutbound("case-drop");
      engine.confirmOutboundDialed("case-drop", 1, "CA_DROP");

      const dropped = engine.handleActiveFailure("case-drop", 1, "ws_disconnect", "CA_DROP");
      expect(dropped.applied).toBe(true);
      expect(dropped.caseState).toBe("FROZEN");
      expect(dropped.initiatorNotice).toBe("Change NOT approved; contact vendor via original directory");

      const replayAfterFreeze = engine.handleDtmf("case-drop", 1, "1", "CA_DROP");
      expect(replayAfterFreeze.applied).toBe(false);
      expect(engine.getCase("case-drop")?.state).toBe("FROZEN");

      engine.createCase({ ...SAMPLE_CASE, id: "case-3pin" });
      engine.initiateOutbound("case-3pin");
      engine.confirmOutboundDialed("case-3pin", 1, "CA_3PIN");
      engine.handleDtmf("case-3pin", 1, "1", "CA_3PIN");
      engine.handleDtmf("case-3pin", 1, "1", "CA_3PIN");
      for (let attempt = 0; attempt < 3; attempt++) {
        for (const d of ["1", "1", "1", "1"]) {
          engine.handleDtmf("case-3pin", 1, d, "CA_3PIN");
        }
      }
      const frozen = engine.getCase("case-3pin");
      expect(frozen?.state).toBe("FROZEN");
      expect(frozen?.failedPinAttempts).toBe(3);
      expect(frozen?.initiatorNotice).toBe("Change NOT approved; contact vendor via original directory");
    } finally {
      engine.close();
    }
  });

  test("real two-thread SQLite write-lock race on shared file reserves exactly one INTENT_RECORDED/v1 and returns ALREADY_IN_PROGRESS", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payguard-workers-"));
    const dbPath = join(dir, "race.sqlite");
    const setupEngine = createPayGuardEngine({ dbPath, pinHmacKey: TEST_HMAC_KEY });
    setupEngine.createCase(SAMPLE_CASE);
    setupEngine.close();

    const sab = new SharedArrayBuffer(4);
    const barrier = new Int32Array(sab);

    const workerScript = `
      const { parentPort, workerData } = require("node:worker_threads");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(workerData.dbPath);
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      const arr = new Int32Array(workerData.sab);
      Atomics.add(arr, 0, 1);
      while (Atomics.load(arr, 0) < 2) {}
      db.exec("BEGIN IMMEDIATE;");
      const row = db.prepare("SELECT state, current_attempt_version FROM cases WHERE id = ?").get(workerData.caseId);
      let outcome;
      if (row.state === "PENDING_CALLBACK") {
        const res = db.prepare("UPDATE cases SET state='CALLBACK_IN_PROGRESS', current_attempt_version=1, active_phase='GREETING_CONSENT', outbound_status='INTENT_RECORDED' WHERE id=? AND state='PENDING_CALLBACK'").run(workerData.caseId);
        outcome = res.changes === 1 ? "INTENT_RECORDED/v1" : "ALREADY_IN_PROGRESS";
      } else {
        outcome = "ALREADY_IN_PROGRESS";
      }
      db.exec("COMMIT;");
      db.close();
      parentPort.postMessage(outcome);
    `;

    try {
      const runWorker = () =>
        new Promise<string>((resolve, reject) => {
          const w = new Worker(workerScript, {
            eval: true,
            workerData: { dbPath, caseId: "case-ap-1001", sab },
          });
          w.on("message", (m) => resolve(String(m)));
          w.on("error", reject);
        });

      const results = (await Promise.all([runWorker(), runWorker()])).sort();
      expect(results).toEqual(["ALREADY_IN_PROGRESS", "INTENT_RECORDED/v1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("file-backed SQLite rejects PIN creation without PAYGUARD_PIN_HMAC_KEY, and strict UTC parser rejects timezone-less and rollover dates", () => {
    const dir = mkdtempSync(join(tmpdir(), "payguard-hmackey-"));
    const dbPath = join(dir, "nokey.sqlite");
    const prevKey = process.env.PAYGUARD_PIN_HMAC_KEY;
    delete process.env.PAYGUARD_PIN_HMAC_KEY;
    try {
      const engineNoKey = createPayGuardEngine({ dbPath });
      try {
        expect(() => engineNoKey.createCase(SAMPLE_CASE)).toThrow(/PAYGUARD_PIN_HMAC_KEY/);
        // Read/ops operations still succeed without HMAC key (required for standalone diag/teardown)
        expect(engineNoKey.isKillSwitchActive()).toBe(false);
      } finally {
        engineNoKey.close();
      }
    } finally {
      if (prevKey !== undefined) process.env.PAYGUARD_PIN_HMAC_KEY = prevKey;
      rmSync(dir, { recursive: true, force: true });
    }

    expect(() => normalizeUtcTimestamp("2026-12-05T10:00:00")).toThrow(/Invalid ISO-8601/);
    expect(() => normalizeUtcTimestamp("2026-02-30T00:00:00Z")).toThrow(/Non-existent calendar date/);
    expect(normalizeUtcTimestamp("2026-12-05T10:00:00+02:00")).toBe("2026-12-05T08:00:00.000Z");
  });
});

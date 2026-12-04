import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createPayGuardEngine } from "../src/core/engine.js";
import type { CreateCaseInput } from "../src/core/types.js";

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
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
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

  test("outbound-before-dial persists INTENT_RECORDED, blocks concurrent double-dial, and reconciles on restart", () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    try {
      engine.createCase(SAMPLE_CASE);

      const first = engine.initiateOutbound("case-ap-1001");
      expect(first).toMatchObject({
        ok: true,
        caseId: "case-ap-1001",
        attemptVersion: 1,
        outboundStatus: "INTENT_RECORDED",
        state: "CALLBACK_IN_PROGRESS",
      });

      const duplicate = engine.initiateOutbound("case-ap-1001");
      expect(duplicate.ok).toBe(false);
      expect(duplicate.reason).toBe("ALREADY_IN_PROGRESS");

      // Restart reconciliation when Twilio lookup finds no call -> fails closed to FROZEN
      const reconFail = engine.reconcileAfterRestart("case-ap-1001", () => null);
      expect(reconFail.applied).toBe(true);
      expect(reconFail.caseState).toBe("FROZEN");
      expect(reconFail.attemptPhase).toBe("INTERRUPTED");

      // Restart reconciliation on a second case when Twilio confirms CallSid -> attaches DIALING
      engine.createCase({ ...SAMPLE_CASE, id: "case-ap-1002" });
      engine.initiateOutbound("case-ap-1002");
      const reconOk = engine.reconcileAfterRestart("case-ap-1002", () => "CA_OUT_999");
      expect(reconOk.applied).toBe(true);
      expect(reconOk.caseState).toBe("CALLBACK_IN_PROGRESS");
      expect(engine.getCase("case-ap-1002")?.activeCallSid).toBe("CA_OUT_999");
      expect(engine.getCase("case-ap-1002")?.outboundStatus).toBe("DIALING");
    } finally {
      engine.close();
    }
  });

  test("GREETING_CONSENT drops speech until Press 1, freezes on 3 invalid digits, and PIN_ENTRY verifies in constant time without leaking PIN or speech", () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    try {
      // Branch A: 3 invalid consent digits -> FROZEN
      engine.createCase({ ...SAMPLE_CASE, id: "case-consent-fail" });
      engine.initiateOutbound("case-consent-fail");
      engine.confirmOutboundDialed("case-consent-fail", 1, "CA_CONSENT_FAIL");

      const preConsentSpeech = engine.handleSpeechPrompt("case-consent-fail", 1, "secret bystander voice");
      expect(preConsentSpeech.allowedForLlm).toBe(false);
      expect(preConsentSpeech.ignoredReason).toBe("CONSENT_REQUIRED");

      expect(engine.handleDtmf("case-consent-fail", 1, "5").promptAction).toBe("REPLAY_CONSENT");
      expect(engine.handleDtmf("case-consent-fail", 1, "6").promptAction).toBe("REPLAY_CONSENT");
      const thirdInvalid = engine.handleDtmf("case-consent-fail", 1, "7");
      expect(thirdInvalid.caseState).toBe("FROZEN");
      expect(thirdInvalid.promptAction).toBe("FROZEN_NOTICE");

      // Branch B: Consent -> Q&A -> PIN_ENTRY (1 wrong PIN + 1 correct PIN -> APPROVED)
      engine.createCase(SAMPLE_CASE);
      engine.initiateOutbound("case-ap-1001");
      engine.confirmOutboundDialed("case-ap-1001", 1, "CA_APPROVE_001");

      expect(engine.handleDtmf("case-ap-1001", 1, "1").promptAction).toBe("CONSENT_GRANTED");

      const qaSpeech = engine.handleSpeechPrompt("case-ap-1001", 1, "Which invoice is this for?");
      expect(qaSpeech.allowedForLlm).toBe(true);
      expect(qaSpeech.caseFacts?.invoiceId).toBe("INV-2026-8841");
      expect(JSON.stringify(qaSpeech.caseFacts)).not.toContain("4829");

      expect(engine.handleDtmf("case-ap-1001", 1, "1").promptAction).toBe("ENTER_PIN_ENTRY");

      const pinSpeech = engine.handleSpeechPrompt("case-ap-1001", 1, "my pin is four eight two nine");
      expect(pinSpeech.allowedForLlm).toBe(false);
      expect(pinSpeech.ignoredReason).toBe("PIN_ENTRY_ISOLATED");

      // Wrong 4-digit PIN (0000) -> retry
      for (const d of ["0", "0", "0"]) {
        expect(engine.handleDtmf("case-ap-1001", 1, d).promptAction).toBe("DIGIT_ACCEPTED");
      }
      const wrongPin = engine.handleDtmf("case-ap-1001", 1, "0");
      expect(wrongPin.promptAction).toBe("PIN_RETRY");
      expect(wrongPin.failedPinAttempts).toBe(1);
      expect(wrongPin.caseState).toBe("CALLBACK_IN_PROGRESS");

      // Correct 4-digit PIN (4829) -> APPROVED
      for (const d of ["4", "8", "2"]) {
        expect(engine.handleDtmf("case-ap-1001", 1, d).promptAction).toBe("DIGIT_ACCEPTED");
      }
      const approved = engine.handleDtmf("case-ap-1001", 1, "9");
      expect(approved.promptAction).toBe("PIN_APPROVED");
      expect(approved.caseState).toBe("APPROVED");

      // Positive control + redaction assertion (no raw PIN or PIN speech in receipts)
      const receipts = engine.listReceipts({ caseId: "case-ap-1001" });
      const verdicts = receipts.filter((r) => r.category === "DTMF_STAGE").map((r) => r.verdict);
      expect(verdicts).toContain("mismatch");
      expect(verdicts).toContain("match");
      const serialized = JSON.stringify(receipts);
      expect(serialized.includes("4829")).toBe(false);
      expect(serialized.includes("my pin is four eight two nine")).toBe(false);
      expect(serialized.includes("secret bystander voice")).toBe(false);
    } finally {
      engine.close();
    }
  });

  test("Press 2 sets CALLBACK_LATER for fresh attemptVersion + 1, while delayed v1 events are strict no-op without freezing active v2", () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    try {
      engine.createCase(SAMPLE_CASE);
      engine.initiateOutbound("case-ap-1001");
      engine.confirmOutboundDialed("case-ap-1001", 1, "CA_V1");
      engine.handleDtmf("case-ap-1001", 1, "1");

      const deferred = engine.handleDtmf("case-ap-1001", 1, "2");
      expect(deferred.applied).toBe(true);
      expect(deferred.caseState).toBe("CALLBACK_LATER");
      expect(deferred.attemptPhase).toBe("DEFERRED_LATER");

      const v2 = engine.initiateOutbound("case-ap-1001");
      expect(v2.ok).toBe(true);
      expect(v2.attemptVersion).toBe(2);
      engine.confirmOutboundDialed("case-ap-1001", 2, "CA_V2");

      // Delayed v1 failure & stale v1 DTMF MUST NOT mutate or freeze v2
      const staleFail = engine.handleActiveFailure("case-ap-1001", 1, "ws_disconnect");
      expect(staleFail.applied).toBe(false);
      expect(staleFail.ignoredReason).toBe("STALE_EVENT_IGNORED");
      expect(engine.getCase("case-ap-1001")?.state).toBe("CALLBACK_IN_PROGRESS");

      const staleDtmf = engine.handleDtmf("case-ap-1001", 1, "9");
      expect(staleDtmf.applied).toBe(false);
      expect(staleDtmf.ignoredReason).toBe("STALE_EVENT_IGNORED");
      expect(engine.getCase("case-ap-1001")?.state).toBe("CALLBACK_IN_PROGRESS");

      // Active v2 can still complete cleanly to APPROVED
      engine.handleDtmf("case-ap-1001", 2, "1");
      engine.handleDtmf("case-ap-1001", 2, "1");
      for (const d of ["4", "8", "2", "9"]) {
        engine.handleDtmf("case-ap-1001", 2, d);
      }
      expect(engine.getCase("case-ap-1001")?.state).toBe("APPROVED");

      const staleReceipts = engine.listReceipts({ caseId: "case-ap-1001" }).filter((r) => r.category === "STALE_EVENT_IGNORED");
      expect(staleReceipts.length).toBeGreaterThanOrEqual(2);
    } finally {
      engine.close();
    }
  });

  test("unexpected active-attempt disconnect or 3 failed PINs freezes atomically, and terminal states reject replays", () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    try {
      // Branch A: unexpected WS disconnect on active attempt -> FROZEN with initiator notice
      engine.createCase({ ...SAMPLE_CASE, id: "case-drop" });
      engine.initiateOutbound("case-drop");
      engine.confirmOutboundDialed("case-drop", 1, "CA_DROP");

      const dropped = engine.handleActiveFailure("case-drop", 1, "ws_disconnect");
      expect(dropped.applied).toBe(true);
      expect(dropped.caseState).toBe("FROZEN");
      expect(dropped.initiatorNotice).toBe("Change NOT approved; contact vendor via original directory");

      // Replayed DTMF after FROZEN is rejected
      const replayAfterFreeze = engine.handleDtmf("case-drop", 1, "1");
      expect(replayAfterFreeze.applied).toBe(false);
      expect(engine.getCase("case-drop")?.state).toBe("FROZEN");

      // Branch B: 3 failed PINs -> FROZEN
      engine.createCase({ ...SAMPLE_CASE, id: "case-3pin" });
      engine.initiateOutbound("case-3pin");
      engine.confirmOutboundDialed("case-3pin", 1, "CA_3PIN");
      engine.handleDtmf("case-3pin", 1, "1");
      engine.handleDtmf("case-3pin", 1, "1");
      for (let attempt = 0; attempt < 3; attempt++) {
        for (const d of ["1", "1", "1", "1"]) {
          engine.handleDtmf("case-3pin", 1, d);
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

  test("regression (blind verifier): concurrent initiateOutbound across two SQLite connections on one DB file returns ALREADY_IN_PROGRESS cleanly without database-locked throw", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payguard-race-"));
    const dbPath = join(dir, "payguard.sqlite");
    const e1 = createPayGuardEngine({ dbPath });
    const e2 = createPayGuardEngine({ dbPath });
    try {
      e1.createCase(SAMPLE_CASE);
      const outcomes = await Promise.all([
        Promise.resolve().then(() => e1.initiateOutbound("case-ap-1001")),
        Promise.resolve().then(() => e2.initiateOutbound("case-ap-1001")),
      ]);
      const summaries = outcomes
        .map((r) => (r.ok ? `${r.outboundStatus}/v${r.attemptVersion}` : r.reason ?? "ERR"))
        .sort();
      expect(summaries).toEqual(["ALREADY_IN_PROGRESS", "INTENT_RECORDED/v1"]);
    } finally {
      e1.close();
      e2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

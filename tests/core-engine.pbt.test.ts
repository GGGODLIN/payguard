import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { createPayGuardEngine } from "../src/core/engine.js";
import type { ActiveFailureReason, CaseRecord, CaseState, DiagnosticReceipt } from "../src/core/types.js";

const SECRET_PIN = "4829";
const SECRET_SPEECH_CONSENT = "BYSTANDER_SECRET_ALPHA";
const SECRET_SPEECH_PIN = "SPOKEN_PIN_SECRET_BETA";

type Action =
  | { type: "inbound"; caseIdx: number }
  | { type: "initiateOutbound"; caseIdx: number }
  | { type: "confirmDial"; caseIdx: number; versionOffset: number }
  | { type: "dtmf"; caseIdx: number; versionOffset: number; digit: string }
  | { type: "speech"; caseIdx: number; versionOffset: number; text: string }
  | { type: "interrupt"; caseIdx: number; versionOffset: number; chunkId: number | null }
  | { type: "activeFailure"; caseIdx: number; versionOffset: number; reason: ActiveFailureReason }
  | { type: "restartReconcile"; caseIdx: number; foundOnTwilio: boolean };

interface OracleCaseShadow {
  everOutboundPinMatchOnActive: boolean;
  lockedTerminalState: "APPROVED" | "FROZEN" | null;
  lastVersion: number;
  lastState: CaseState;
  lastFailedPinAttempts: number;
  lastChunkId: number;
  lastPhase: CaseRecord["activePhase"];
  outboundDialSpawnedForVersion: Set<number>;
}

interface OracleVerdict {
  p1DirectionLock: boolean;
  p2TerminalMonotonicity: boolean;
  p3NoStaleMutation: boolean;
  p4PrivacyIsolation: boolean;
  p5BoundedOutbound: boolean;
  p6FailClosedLockout: boolean;
}

function evaluateStepOracle(params: {
  action: Action;
  prevRecord: CaseRecord;
  nextRecord: CaseRecord;
  shadow: OracleCaseShadow;
  usedVersion: number | null;
  wasStaleEvent: boolean;
  pinMatchedThisStep: boolean;
  outboundSpawnedThisStep: boolean;
  llmForwardedText: string | null;
  newReceipts: DiagnosticReceipt[];
  triggeredLockoutFailure: boolean;
}): OracleVerdict {
  const {
    prevRecord,
    nextRecord,
    shadow,
    usedVersion,
    wasStaleEvent,
    pinMatchedThisStep,
    outboundSpawnedThisStep,
    llmForwardedText,
    newReceipts,
    triggeredLockoutFailure,
  } = params;

  const p1DirectionLock =
    nextRecord.state !== "APPROVED" ||
    shadow.everOutboundPinMatchOnActive ||
    pinMatchedThisStep;

  const p2TerminalMonotonicity =
    shadow.lockedTerminalState === null ||
    nextRecord.state === shadow.lockedTerminalState;

  const p3NoStaleMutation =
    !wasStaleEvent ||
    (nextRecord.state === prevRecord.state &&
      nextRecord.failedPinAttempts === prevRecord.failedPinAttempts &&
      nextRecord.activeChunkId === prevRecord.activeChunkId &&
      nextRecord.activePhase === prevRecord.activePhase);

  const receiptsBlob = JSON.stringify(newReceipts);
  const leakedSecretInReceipts =
    receiptsBlob.includes(SECRET_PIN) ||
    receiptsBlob.includes(SECRET_SPEECH_CONSENT) ||
    receiptsBlob.includes(SECRET_SPEECH_PIN);
  const leakedToLlm =
    llmForwardedText !== null &&
    (prevRecord.activePhase === "GREETING_CONSENT" || prevRecord.activePhase === "PIN_ENTRY");
  const p4PrivacyIsolation = !leakedSecretInReceipts && !leakedToLlm;

  const doubleSpawned =
    outboundSpawnedThisStep &&
    (prevRecord.state === "CALLBACK_IN_PROGRESS" ||
      (usedVersion !== null && shadow.outboundDialSpawnedForVersion.has(usedVersion)));
  const p5BoundedOutbound = !doubleSpawned;

  const p6FailClosedLockout =
    !triggeredLockoutFailure || nextRecord.state === "FROZEN";

  return {
    p1DirectionLock,
    p2TerminalMonotonicity,
    p3NoStaleMutation,
    p4PrivacyIsolation,
    p5BoundedOutbound,
    p6FailClosedLockout,
  };
}

const failureReasonArb: fc.Arbitrary<ActiveFailureReason> = fc.constantFrom(
  "ws_disconnect",
  "consent_timeout",
  "no-answer",
  "busy",
  "failed",
  "canceled",
  "corrupted_state",
);

const digitArb = fc.constantFrom("0", "1", "2", "4", "8", "9", "*", "#", "x");

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ type: fc.constant("inbound" as const), caseIdx: fc.integer({ min: 0, max: 1 }) }),
  fc.record({ type: fc.constant("initiateOutbound" as const), caseIdx: fc.integer({ min: 0, max: 1 }) }),
  fc.record({
    type: fc.constant("confirmDial" as const),
    caseIdx: fc.integer({ min: 0, max: 1 }),
    versionOffset: fc.constantFrom(-1, 0, 0, 1),
  }),
  fc.record({
    type: fc.constant("dtmf" as const),
    caseIdx: fc.integer({ min: 0, max: 1 }),
    versionOffset: fc.constantFrom(-1, 0, 0, 0, 1),
    digit: digitArb,
  }),
  fc.record({
    type: fc.constant("speech" as const),
    caseIdx: fc.integer({ min: 0, max: 1 }),
    versionOffset: fc.constantFrom(-1, 0, 0),
    text: fc.constantFrom(SECRET_SPEECH_CONSENT, SECRET_SPEECH_PIN, "Which invoice?"),
  }),
  fc.record({
    type: fc.constant("interrupt" as const),
    caseIdx: fc.integer({ min: 0, max: 1 }),
    versionOffset: fc.constantFrom(-1, 0, 0),
    chunkId: fc.constantFrom(null, 0, 1, 2, 99),
  }),
  fc.record({
    type: fc.constant("activeFailure" as const),
    caseIdx: fc.integer({ min: 0, max: 1 }),
    versionOffset: fc.constantFrom(-1, 0, 1),
    reason: failureReasonArb,
  }),
  fc.record({
    type: fc.constant("restartReconcile" as const),
    caseIdx: fc.integer({ min: 0, max: 1 }),
    foundOnTwilio: fc.boolean(),
  }),
);

describe("Ticket 02 — Shape 1 PBT (P1..P6) & Individual Oracle Calibration", () => {
  test("Role 2: P1..P6 hold after every individual step across interleaved multi-case, multi-version sequences", () => {
    let approvedWitness = 0;
    let frozenWitness = 0;
    let deferredWitness = 0;
    let staleBlockedWitness = 0;

    // Seed explicit valid-PIN sequence inside generator alongside arbitrary interleaved actions
    // so aggregate batch reaches APPROVED, FROZEN, CALLBACK_LATER, and stale blocks naturally.
    const seqArb = fc.oneof(
      fc.array(actionArb, { minLength: 5, maxLength: 35 }),
      fc.constant<Action[]>([
        { type: "inbound", caseIdx: 0 },
        { type: "initiateOutbound", caseIdx: 0 },
        { type: "confirmDial", caseIdx: 0, versionOffset: 0 },
        { type: "speech", caseIdx: 0, versionOffset: 0, text: SECRET_SPEECH_CONSENT },
        { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "1" },
        { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "2" },
        { type: "initiateOutbound", caseIdx: 0 },
        { type: "confirmDial", caseIdx: 0, versionOffset: 0 },
        { type: "activeFailure", caseIdx: 0, versionOffset: -1, reason: "ws_disconnect" },
        { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "1" },
        { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "1" },
        { type: "speech", caseIdx: 0, versionOffset: 0, text: SECRET_SPEECH_PIN },
        { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "4" },
        { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "8" },
        { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "2" },
        { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "9" },
        { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "9" },
      ]),
    );

    fc.assert(
      fc.property(seqArb, (actions) => {
        const engine = createPayGuardEngine({ dbPath: ":memory:" });
        try {
          const ids = ["pbt-case-0", "pbt-case-1"];
          const shadows = new Map<string, OracleCaseShadow>();
          for (const id of ids) {
            const created = engine.createCase({
              id,
              sessionId: "pbt-session",
              vendorName: "Acme Supply",
              invoiceId: `INV-${id}`,
              amountUsd: "$12,000.00",
              oldBankLast4: "1234",
              newBankLast4: "5678",
              requesterName: "Jordan",
              verificationPin: SECRET_PIN,
              callbackTarget: "client:pbt-session",
            });
            shadows.set(id, {
              everOutboundPinMatchOnActive: false,
              lockedTerminalState: null,
              lastVersion: created.currentAttemptVersion,
              lastState: created.state,
              lastFailedPinAttempts: created.failedPinAttempts,
              lastChunkId: created.activeChunkId,
              lastPhase: created.activePhase,
              outboundDialSpawnedForVersion: new Set(),
            });
          }

          let receiptCursor = 0;

          for (const action of actions) {
            const caseId = ids[action.caseIdx] ?? "pbt-case-0";
            const prevRecord = engine.getCase(caseId)!;
            const shadow = shadows.get(caseId)!;

            let usedVersion: number | null = null;
            let wasStaleEvent = false;
            let pinMatchedThisStep = false;
            let outboundSpawnedThisStep = false;
            let llmForwardedText: string | null = null;
            let triggeredLockoutFailure = false;

            const isTargetStale = (v: number): boolean =>
              prevRecord.state !== "CALLBACK_IN_PROGRESS" ||
              v !== prevRecord.currentAttemptVersion ||
              prevRecord.activePhase === null;

            switch (action.type) {
              case "inbound": {
                engine.recordInboundCall({ caseId, callSid: `CA_IN_${receiptCursor}`, from: "+15550001111" });
                break;
              }
              case "initiateOutbound": {
                const res = engine.initiateOutbound(caseId);
                if (res.ok && res.attemptVersion !== undefined) {
                  outboundSpawnedThisStep = true;
                  usedVersion = res.attemptVersion;
                }
                break;
              }
              case "confirmDial": {
                usedVersion = Math.max(0, prevRecord.currentAttemptVersion + action.versionOffset);
                wasStaleEvent = isTargetStale(usedVersion);
                engine.confirmOutboundDialed(caseId, usedVersion, `CA_OUT_${caseId}_${usedVersion}`);
                break;
              }
              case "dtmf": {
                usedVersion = Math.max(0, prevRecord.currentAttemptVersion + action.versionOffset);
                wasStaleEvent = isTargetStale(usedVersion);
                const res = engine.handleDtmf(caseId, usedVersion, action.digit);
                if (res.promptAction === "PIN_APPROVED") {
                  pinMatchedThisStep = true;
                }
                if (res.ignoredReason === "STALE_EVENT_IGNORED" || res.ignoredReason === "TERMINAL_STATE") {
                  staleBlockedWitness++;
                }
                if (
                  !wasStaleEvent &&
                  prevRecord.activePhase === "PIN_ENTRY" &&
                  res.failedPinAttempts === 3
                ) {
                  triggeredLockoutFailure = true;
                }
                break;
              }
              case "speech": {
                usedVersion = Math.max(0, prevRecord.currentAttemptVersion + action.versionOffset);
                wasStaleEvent = isTargetStale(usedVersion);
                const res = engine.handleSpeechPrompt(caseId, usedVersion, action.text);
                if (res.allowedForLlm) {
                  llmForwardedText = action.text;
                }
                if (res.ignoredReason === "STALE_EVENT_IGNORED" || res.ignoredReason === "TERMINAL_STATE") {
                  staleBlockedWitness++;
                }
                break;
              }
              case "interrupt": {
                usedVersion = Math.max(0, prevRecord.currentAttemptVersion + action.versionOffset);
                wasStaleEvent = isTargetStale(usedVersion);
                const res = engine.handleInterrupt(caseId, usedVersion, action.chunkId);
                if (res.ignoredReason === "STALE_EVENT_IGNORED" || res.ignoredReason === "TERMINAL_STATE") {
                  staleBlockedWitness++;
                }
                break;
              }
              case "activeFailure": {
                usedVersion = Math.max(0, prevRecord.currentAttemptVersion + action.versionOffset);
                wasStaleEvent = isTargetStale(usedVersion);
                const res = engine.handleActiveFailure(caseId, usedVersion, action.reason);
                if (!wasStaleEvent && prevRecord.state === "CALLBACK_IN_PROGRESS") {
                  triggeredLockoutFailure = true;
                }
                if (res.ignoredReason === "STALE_EVENT_IGNORED" || res.ignoredReason === "TERMINAL_STATE") {
                  staleBlockedWitness++;
                }
                break;
              }
              case "restartReconcile": {
                const willFreeze =
                  prevRecord.state === "CALLBACK_IN_PROGRESS" &&
                  prevRecord.outboundStatus === "INTENT_RECORDED" &&
                  !action.foundOnTwilio;
                engine.reconcileAfterRestart(
                  caseId,
                  () => (action.foundOnTwilio ? `CA_RECON_${caseId}_${prevRecord.currentAttemptVersion}` : null),
                );
                if (willFreeze) {
                  triggeredLockoutFailure = true;
                }
                break;
              }
            }

            const nextRecord = engine.getCase(caseId)!;
            const allReceipts = engine.listReceipts({ caseId });
            const newReceipts = allReceipts.slice(receiptCursor);
            receiptCursor = allReceipts.length;

            const verdict = evaluateStepOracle({
              action,
              prevRecord,
              nextRecord,
              shadow,
              usedVersion,
              wasStaleEvent,
              pinMatchedThisStep,
              outboundSpawnedThisStep,
              llmForwardedText,
              newReceipts,
              triggeredLockoutFailure,
            });

            if (
              !verdict.p1DirectionLock ||
              !verdict.p2TerminalMonotonicity ||
              !verdict.p3NoStaleMutation ||
              !verdict.p4PrivacyIsolation ||
              !verdict.p5BoundedOutbound ||
              !verdict.p6FailClosedLockout
            ) {
              return false;
            }

            if (pinMatchedThisStep) {
              shadow.everOutboundPinMatchOnActive = true;
            }
            if (outboundSpawnedThisStep && usedVersion !== null) {
              shadow.outboundDialSpawnedForVersion.add(usedVersion);
            }
            if (shadow.lockedTerminalState === null && (nextRecord.state === "APPROVED" || nextRecord.state === "FROZEN")) {
              shadow.lockedTerminalState = nextRecord.state;
            }
            shadow.lastVersion = nextRecord.currentAttemptVersion;
            shadow.lastState = nextRecord.state;
            shadow.lastFailedPinAttempts = nextRecord.failedPinAttempts;
            shadow.lastChunkId = nextRecord.activeChunkId;
            shadow.lastPhase = nextRecord.activePhase;

            if (nextRecord.state === "APPROVED") approvedWitness++;
            if (nextRecord.state === "FROZEN") frozenWitness++;
            if (nextRecord.state === "CALLBACK_LATER") deferredWitness++;
          }

          return true;
        } finally {
          engine.close();
        }
      }),
      { numRuns: 150 },
    );

    // Aggregate reachability witnesses checked AFTER fc.assert batch completes
    expect(approvedWitness).toBeGreaterThan(0);
    expect(frozenWitness).toBeGreaterThan(0);
    expect(deferredWitness).toBeGreaterThan(0);
    expect(staleBlockedWitness).toBeGreaterThan(0);
  });

  test("Role 3: Independent Oracle calibration catches each P1..P6 violation individually", () => {
    const baseRecord: CaseRecord = {
      id: "cal-case",
      sessionId: "cal-sess",
      state: "CALLBACK_IN_PROGRESS",
      currentAttemptVersion: 2,
      activePhase: "PIN_ENTRY",
      outboundStatus: "DIALING",
      activeCallSid: "CA_CAL",
      activeChunkId: 1,
      failedPinAttempts: 1,
      invalidConsentAttempts: 0,
      initiatorNotice: null,
      vendorName: "Acme",
      invoiceId: "INV-1",
      amountUsd: "$100",
      oldBankLast4: "1111",
      newBankLast4: "2222",
      requesterName: "Sam",
      callbackTarget: "client:cal",
      createdAt: "2026-12-05T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
    };

    const baseShadow = (): OracleCaseShadow => ({
      everOutboundPinMatchOnActive: false,
      lockedTerminalState: null,
      lastVersion: 2,
      lastState: "CALLBACK_IN_PROGRESS",
      lastFailedPinAttempts: 1,
      lastChunkId: 1,
      lastPhase: "PIN_ENTRY",
      outboundDialSpawnedForVersion: new Set([1, 2]),
    });

    // P1 calibration: APPROVED without outbound PIN match
    const v1 = evaluateStepOracle({
      action: { type: "inbound", caseIdx: 0 },
      prevRecord: { ...baseRecord, state: "PENDING_CALLBACK" },
      nextRecord: { ...baseRecord, state: "APPROVED" },
      shadow: baseShadow(),
      usedVersion: null,
      wasStaleEvent: false,
      pinMatchedThisStep: false,
      outboundSpawnedThisStep: false,
      llmForwardedText: null,
      newReceipts: [],
      triggeredLockoutFailure: false,
    });
    expect(v1.p1DirectionLock).toBe(false);

    // P2 calibration: FROZEN flipping back to APPROVED
    const s2 = baseShadow();
    s2.lockedTerminalState = "FROZEN";
    s2.everOutboundPinMatchOnActive = true;
    const v2 = evaluateStepOracle({
      action: { type: "dtmf", caseIdx: 0, versionOffset: 0, digit: "9" },
      prevRecord: { ...baseRecord, state: "FROZEN" },
      nextRecord: { ...baseRecord, state: "APPROVED" },
      shadow: s2,
      usedVersion: 2,
      wasStaleEvent: false,
      pinMatchedThisStep: true,
      outboundSpawnedThisStep: false,
      llmForwardedText: null,
      newReceipts: [],
      triggeredLockoutFailure: false,
    });
    expect(v2.p2TerminalMonotonicity).toBe(false);

    // P3 calibration: stale event mutating active state to FROZEN
    const v3 = evaluateStepOracle({
      action: { type: "activeFailure", caseIdx: 0, versionOffset: -1, reason: "ws_disconnect" },
      prevRecord: baseRecord,
      nextRecord: { ...baseRecord, state: "FROZEN" },
      shadow: baseShadow(),
      usedVersion: 1,
      wasStaleEvent: true,
      pinMatchedThisStep: false,
      outboundSpawnedThisStep: false,
      llmForwardedText: null,
      newReceipts: [],
      triggeredLockoutFailure: false,
    });
    expect(v3.p3NoStaleMutation).toBe(false);

    // P4 calibration: PIN leaked into receipts or speech forwarded during PIN_ENTRY
    const v4 = evaluateStepOracle({
      action: { type: "speech", caseIdx: 0, versionOffset: 0, text: SECRET_SPEECH_PIN },
      prevRecord: baseRecord,
      nextRecord: baseRecord,
      shadow: baseShadow(),
      usedVersion: 2,
      wasStaleEvent: false,
      pinMatchedThisStep: false,
      outboundSpawnedThisStep: false,
      llmForwardedText: SECRET_SPEECH_PIN,
      newReceipts: [],
      triggeredLockoutFailure: false,
    });
    expect(v4.p4PrivacyIsolation).toBe(false);

    // P5 calibration: double outbound spawned while already CALLBACK_IN_PROGRESS
    const v5 = evaluateStepOracle({
      action: { type: "initiateOutbound", caseIdx: 0 },
      prevRecord: baseRecord,
      nextRecord: baseRecord,
      shadow: baseShadow(),
      usedVersion: 3,
      wasStaleEvent: false,
      pinMatchedThisStep: false,
      outboundSpawnedThisStep: true,
      llmForwardedText: null,
      newReceipts: [],
      triggeredLockoutFailure: false,
    });
    expect(v5.p5BoundedOutbound).toBe(false);

    // P6 calibration: active lockout failure did NOT end in FROZEN
    const v6 = evaluateStepOracle({
      action: { type: "activeFailure", caseIdx: 0, versionOffset: 0, reason: "ws_disconnect" },
      prevRecord: baseRecord,
      nextRecord: baseRecord,
      shadow: baseShadow(),
      usedVersion: 2,
      wasStaleEvent: false,
      pinMatchedThisStep: false,
      outboundSpawnedThisStep: false,
      llmForwardedText: null,
      newReceipts: [],
      triggeredLockoutFailure: true,
    });
    expect(v6.p6FailClosedLockout).toBe(false);
  });
});

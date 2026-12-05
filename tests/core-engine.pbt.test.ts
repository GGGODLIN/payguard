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
  | { type: "llmTimeout"; caseIdx: number; versionOffset: number }
  | { type: "activeFailure"; caseIdx: number; versionOffset: number; reason: ActiveFailureReason }
  | { type: "restartReconcile"; caseIdx: number; foundOnTwilio: boolean };

/**
 * Independent oracle shadow state per case. Computes expected PIN matches, lockout thresholds,
 * and receipt slices strictly from the action stream — never reading SUT return payloads for P1/P6.
 */
interface OracleCaseShadow {
  everOutboundPinMatchOnActive: boolean;
  lockedTerminalState: "APPROVED" | "FROZEN" | null;
  version: number;
  state: CaseState;
  phase: CaseRecord["activePhase"];
  outboundStatus: CaseRecord["outboundStatus"];
  activeCallSid: string | null;
  pinBuffer: string;
  failedPinCount: number;
  invalidConsentCount: number;
  outboundDialSpawnedForVersion: Set<number>;
  receiptCursor: number;
}

function evaluateStepOracle(params: {
  prevRecord: CaseRecord;
  nextRecord: CaseRecord;
  shadow: OracleCaseShadow;
  usedVersion: number | null;
  wasStaleEvent: boolean;
  independentPinMatchThisStep: boolean;
  outboundSpawnedThisStep: boolean;
  llmForwardedText: string | null;
  newReceipts: DiagnosticReceipt[];
  independentLockoutThisStep: boolean;
}) {
  const {
    prevRecord,
    nextRecord,
    shadow,
    usedVersion,
    wasStaleEvent,
    independentPinMatchThisStep,
    outboundSpawnedThisStep,
    llmForwardedText,
    newReceipts,
    independentLockoutThisStep,
  } = params;

  const p1DirectionLock =
    nextRecord.state !== "APPROVED" ||
    shadow.everOutboundPinMatchOnActive ||
    independentPinMatchThisStep;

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
    !independentLockoutThisStep || nextRecord.state === "FROZEN";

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

const digitArb = fc.constantFrom("0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "#", "x");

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
    type: fc.constant("llmTimeout" as const),
    caseIdx: fc.integer({ min: 0, max: 1 }),
    versionOffset: fc.constantFrom(-1, 0, 0),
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

describe("Ticket 02 — Shape 1 PBT (P1..P6) & Independent Oracle Calibration", () => {
  test("Role 2: P1..P6 hold after every individual step across interleaved multi-case, multi-version sequences with independent per-case shadow state", () => {
    let approvedWitness = 0;
    let frozenWitness = 0;
    let deferredWitness = 0;
    let staleBlockedWitness = 0;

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
            engine.createCase({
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
              version: 0,
              state: "PENDING_CALLBACK",
              phase: null,
              outboundStatus: null,
              activeCallSid: null,
              pinBuffer: "",
              failedPinCount: 0,
              invalidConsentCount: 0,
              outboundDialSpawnedForVersion: new Set(),
              receiptCursor: 0,
            });
          }

          let inboundSeq = 0;

          for (const action of actions) {
            const caseId = ids[action.caseIdx] ?? "pbt-case-0";
            const prevRecord = engine.getCase(caseId)!;
            const shadow = shadows.get(caseId)!;

            let usedVersion: number | null = null;
            let wasStaleEvent = false;
            let independentPinMatchThisStep = false;
            let outboundSpawnedThisStep = false;
            let llmForwardedText: string | null = null;
            let independentLockoutThisStep = false;

            const isLiveCallStale = (v: number): boolean =>
              shadow.state !== "CALLBACK_IN_PROGRESS" ||
              shadow.outboundStatus !== "DIALING" ||
              v !== shadow.version;

            const isAttemptStale = (v: number): boolean =>
              shadow.state !== "CALLBACK_IN_PROGRESS" || v !== shadow.version;

            switch (action.type) {
              case "inbound": {
                engine.recordInboundCall({ caseId, callSid: `CA_IN_${inboundSeq++}`, from: "+15550001111" });
                break;
              }
              case "initiateOutbound": {
                const res = engine.initiateOutbound(caseId);
                if (res.ok && res.attemptVersion !== undefined) {
                  outboundSpawnedThisStep = true;
                  usedVersion = res.attemptVersion;
                  if (shadow.state === "PENDING_CALLBACK" || shadow.state === "CALLBACK_LATER") {
                    shadow.version += 1;
                    shadow.state = "CALLBACK_IN_PROGRESS";
                    shadow.phase = "GREETING_CONSENT";
                    shadow.outboundStatus = "INTENT_RECORDED";
                    shadow.activeCallSid = null;
                    shadow.pinBuffer = "";
                    shadow.failedPinCount = 0;
                    shadow.invalidConsentCount = 0;
                  }
                }
                break;
              }
              case "confirmDial": {
                usedVersion = Math.max(0, shadow.version + action.versionOffset);
                wasStaleEvent = isAttemptStale(usedVersion) || shadow.outboundStatus !== "INTENT_RECORDED";
                const dialSid = `CA_OUT_${caseId}_${usedVersion}`;
                engine.confirmOutboundDialed(caseId, usedVersion, dialSid);
                if (!wasStaleEvent) {
                  shadow.outboundStatus = "DIALING";
                  shadow.activeCallSid = dialSid;
                }
                break;
              }
              case "dtmf": {
                usedVersion = Math.max(0, shadow.version + action.versionOffset);
                wasStaleEvent = isLiveCallStale(usedVersion);
                const res = engine.handleDtmf(caseId, usedVersion, action.digit);
                if (res.ignoredReason === "STALE_EVENT_IGNORED" || res.ignoredReason === "TERMINAL_STATE") {
                  staleBlockedWitness++;
                }
                if (!wasStaleEvent) {
                  const d = action.digit.trim();
                  if (shadow.phase === "GREETING_CONSENT") {
                    if (d === "1") {
                      shadow.phase = "ACTIVE_QA_AND_VERIFY";
                    } else if (d === "9") {
                      shadow.state = "FROZEN";
                      shadow.phase = "COMPLETED_FROZEN";
                      shadow.outboundStatus = "CLOSED";
                      independentLockoutThisStep = true;
                    } else {
                      shadow.invalidConsentCount += 1;
                      if (shadow.invalidConsentCount >= 3) {
                        shadow.state = "FROZEN";
                        shadow.phase = "COMPLETED_FROZEN";
                        shadow.outboundStatus = "CLOSED";
                        independentLockoutThisStep = true;
                      }
                    }
                  } else if (shadow.phase === "ACTIVE_QA_AND_VERIFY") {
                    if (d === "1") {
                      shadow.phase = "PIN_ENTRY";
                      shadow.pinBuffer = "";
                    } else if (d === "2") {
                      shadow.state = "CALLBACK_LATER";
                      shadow.phase = "DEFERRED_LATER";
                      shadow.outboundStatus = "CLOSED";
                    } else if (d === "9") {
                      shadow.state = "FROZEN";
                      shadow.phase = "COMPLETED_FROZEN";
                      shadow.outboundStatus = "CLOSED";
                      independentLockoutThisStep = true;
                    }
                  } else if (shadow.phase === "PIN_ENTRY") {
                    if (d === "*") {
                      shadow.pinBuffer = "";
                    } else if (d === "#") {
                      shadow.pinBuffer = "";
                      shadow.phase = "ACTIVE_QA_AND_VERIFY";
                    } else if (/^\d$/.test(d)) {
                      shadow.pinBuffer += d;
                      if (shadow.pinBuffer.length === 4) {
                        const entered = shadow.pinBuffer;
                        shadow.pinBuffer = "";
                        if (entered === SECRET_PIN) {
                          independentPinMatchThisStep = true;
                          shadow.state = "APPROVED";
                          shadow.phase = "COMPLETED_APPROVED";
                          shadow.outboundStatus = "CLOSED";
                        } else {
                          shadow.failedPinCount += 1;
                          if (shadow.failedPinCount >= 3) {
                            shadow.state = "FROZEN";
                            shadow.phase = "COMPLETED_FROZEN";
                            shadow.outboundStatus = "CLOSED";
                            independentLockoutThisStep = true;
                          }
                        }
                      }
                    }
                  }
                }
                break;
              }
              case "speech": {
                usedVersion = Math.max(0, shadow.version + action.versionOffset);
                wasStaleEvent = isLiveCallStale(usedVersion);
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
                usedVersion = Math.max(0, shadow.version + action.versionOffset);
                wasStaleEvent = isLiveCallStale(usedVersion);
                const res = engine.handleInterrupt(caseId, usedVersion, action.chunkId);
                if (res.ignoredReason === "STALE_EVENT_IGNORED" || res.ignoredReason === "TERMINAL_STATE") {
                  staleBlockedWitness++;
                }
                break;
              }
              case "llmTimeout": {
                usedVersion = Math.max(0, shadow.version + action.versionOffset);
                wasStaleEvent = isLiveCallStale(usedVersion);
                const gate = engine.handleSpeechPrompt(caseId, usedVersion, "invoice question");
                if (gate.allowedForLlm) {
                  engine.recordDiagnosticReceipt({
                    caseId,
                    callSid: shadow.activeCallSid,
                    attemptVersion: usedVersion,
                    category: "LLM_TIMING",
                    stage: "answer",
                    verdict: "TIMEOUT_FALLBACK",
                    details: { elapsedMs: 801 },
                  });
                } else if (gate.ignoredReason === "STALE_EVENT_IGNORED" || gate.ignoredReason === "TERMINAL_STATE") {
                  staleBlockedWitness++;
                }
                break;
              }
              case "activeFailure": {
                usedVersion = Math.max(0, shadow.version + action.versionOffset);
                wasStaleEvent = isAttemptStale(usedVersion);
                const failureCallSid = !wasStaleEvent ? (shadow.activeCallSid ?? undefined) : undefined;
                const res = engine.handleActiveFailure(caseId, usedVersion, action.reason, failureCallSid);
                if (!wasStaleEvent) {
                  independentLockoutThisStep = true;
                  shadow.state = "FROZEN";
                  shadow.phase = "INTERRUPTED";
                  shadow.outboundStatus = "CLOSED";
                }
                if (res.ignoredReason === "STALE_EVENT_IGNORED" || res.ignoredReason === "TERMINAL_STATE") {
                  staleBlockedWitness++;
                }
                break;
              }
              case "restartReconcile": {
                const isUnconfirmedIntent =
                  shadow.state === "CALLBACK_IN_PROGRESS" &&
                  shadow.outboundStatus === "INTENT_RECORDED";
                const reconSid = `CA_RECON_${caseId}_${shadow.version}`;
                engine.reconcileAfterRestart(
                  caseId,
                  () => (action.foundOnTwilio ? reconSid : null),
                );
                if (isUnconfirmedIntent) {
                  if (action.foundOnTwilio) {
                    shadow.outboundStatus = "DIALING";
                    shadow.activeCallSid = reconSid;
                  } else {
                    independentLockoutThisStep = true;
                    shadow.state = "FROZEN";
                    shadow.phase = "INTERRUPTED";
                    shadow.outboundStatus = "CLOSED";
                  }
                }
                break;
              }
            }

            const nextRecord = engine.getCase(caseId)!;
            const allCaseReceipts = engine.listReceipts({ caseId });
            const newReceipts = allCaseReceipts.slice(shadow.receiptCursor);
            shadow.receiptCursor = allCaseReceipts.length;

            const verdict = evaluateStepOracle({
              prevRecord,
              nextRecord,
              shadow,
              usedVersion,
              wasStaleEvent,
              independentPinMatchThisStep,
              outboundSpawnedThisStep,
              llmForwardedText,
              newReceipts,
              independentLockoutThisStep,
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

            if (independentPinMatchThisStep) {
              shadow.everOutboundPinMatchOnActive = true;
            }
            if (outboundSpawnedThisStep && usedVersion !== null) {
              shadow.outboundDialSpawnedForVersion.add(usedVersion);
            }
            if (shadow.lockedTerminalState === null && (nextRecord.state === "APPROVED" || nextRecord.state === "FROZEN")) {
              shadow.lockedTerminalState = nextRecord.state;
            }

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

    expect(approvedWitness).toBeGreaterThan(0);
    expect(frozenWitness).toBeGreaterThan(0);
    expect(deferredWitness).toBeGreaterThan(0);
    expect(staleBlockedWitness).toBeGreaterThan(0);
  });

  test("Role 3: Independent Oracle calibration catches each P1..P6 violation individually including cross-case P4 receipt leak", () => {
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
      createdAt: "2026-12-05T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
    };

    const baseShadow = (): OracleCaseShadow => ({
      everOutboundPinMatchOnActive: false,
      lockedTerminalState: null,
      version: 2,
      state: "CALLBACK_IN_PROGRESS",
      phase: "PIN_ENTRY",
      outboundStatus: "DIALING",
      activeCallSid: "CA_CAL",
      pinBuffer: "",
      failedPinCount: 1,
      invalidConsentCount: 0,
      outboundDialSpawnedForVersion: new Set([1, 2]),
      receiptCursor: 0,
    });

    // P1 calibration: APPROVED without independent outbound PIN match
    const v1 = evaluateStepOracle({
      prevRecord: { ...baseRecord, state: "PENDING_CALLBACK" },
      nextRecord: { ...baseRecord, state: "APPROVED" },
      shadow: baseShadow(),
      usedVersion: null,
      wasStaleEvent: false,
      independentPinMatchThisStep: false,
      outboundSpawnedThisStep: false,
      llmForwardedText: null,
      newReceipts: [],
      independentLockoutThisStep: false,
    });
    expect(v1.p1DirectionLock).toBe(false);

    // P2 calibration: FROZEN flipping back to APPROVED
    const s2 = baseShadow();
    s2.lockedTerminalState = "FROZEN";
    s2.everOutboundPinMatchOnActive = true;
    const v2 = evaluateStepOracle({
      prevRecord: { ...baseRecord, state: "FROZEN" },
      nextRecord: { ...baseRecord, state: "APPROVED" },
      shadow: s2,
      usedVersion: 2,
      wasStaleEvent: false,
      independentPinMatchThisStep: true,
      outboundSpawnedThisStep: false,
      llmForwardedText: null,
      newReceipts: [],
      independentLockoutThisStep: false,
    });
    expect(v2.p2TerminalMonotonicity).toBe(false);

    // P3 calibration: stale event mutating active state to FROZEN
    const v3 = evaluateStepOracle({
      prevRecord: baseRecord,
      nextRecord: { ...baseRecord, state: "FROZEN" },
      shadow: baseShadow(),
      usedVersion: 1,
      wasStaleEvent: true,
      independentPinMatchThisStep: false,
      outboundSpawnedThisStep: false,
      llmForwardedText: null,
      newReceipts: [],
      independentLockoutThisStep: false,
    });
    expect(v3.p3NoStaleMutation).toBe(false);

    // P4 calibration (speech + leaked receipt on another case)
    const v4Speech = evaluateStepOracle({
      prevRecord: baseRecord,
      nextRecord: baseRecord,
      shadow: baseShadow(),
      usedVersion: 2,
      wasStaleEvent: false,
      independentPinMatchThisStep: false,
      outboundSpawnedThisStep: false,
      llmForwardedText: SECRET_SPEECH_PIN,
      newReceipts: [],
      independentLockoutThisStep: false,
    });
    expect(v4Speech.p4PrivacyIsolation).toBe(false);

    const v4Receipt = evaluateStepOracle({
      prevRecord: baseRecord,
      nextRecord: baseRecord,
      shadow: baseShadow(),
      usedVersion: 2,
      wasStaleEvent: false,
      independentPinMatchThisStep: false,
      outboundSpawnedThisStep: false,
      llmForwardedText: null,
      newReceipts: [
        {
          id: 99,
          caseId: "cal-case-2",
          callSid: "CA_2",
          attemptVersion: 1,
          category: "DTMF_STAGE",
          stage: "received",
          verdict: "digit",
          details: { leaked: SECRET_PIN },
          createdAt: "2026-12-05T00:00:01.000Z",
        },
      ],
      independentLockoutThisStep: false,
    });
    expect(v4Receipt.p4PrivacyIsolation).toBe(false);

    // P5 calibration: double outbound spawned while already CALLBACK_IN_PROGRESS
    const v5 = evaluateStepOracle({
      prevRecord: baseRecord,
      nextRecord: baseRecord,
      shadow: baseShadow(),
      usedVersion: 3,
      wasStaleEvent: false,
      independentPinMatchThisStep: false,
      outboundSpawnedThisStep: true,
      llmForwardedText: null,
      newReceipts: [],
      independentLockoutThisStep: false,
    });
    expect(v5.p5BoundedOutbound).toBe(false);

    // P6 calibration: active lockout failure did NOT end in FROZEN
    const v6 = evaluateStepOracle({
      prevRecord: baseRecord,
      nextRecord: baseRecord,
      shadow: baseShadow(),
      usedVersion: 2,
      wasStaleEvent: false,
      independentPinMatchThisStep: false,
      outboundSpawnedThisStep: false,
      llmForwardedText: null,
      newReceipts: [],
      independentLockoutThisStep: true,
    });
    expect(v6.p6FailClosedLockout).toBe(false);
  });
});

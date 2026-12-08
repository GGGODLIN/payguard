export type CaseState =
  | "PENDING_CALLBACK"
  | "CALLBACK_IN_PROGRESS"
  | "CALLBACK_LATER"
  | "APPROVED"
  | "FROZEN";

export type ActiveAttemptPhase =
  | "GREETING_CONSENT"
  | "ACTIVE_QA_AND_VERIFY"
  | "PIN_ENTRY";

export type AttemptPhase =
  | ActiveAttemptPhase
  | "COMPLETED_APPROVED"
  | "COMPLETED_FROZEN"
  | "DEFERRED_LATER"
  | "INTERRUPTED";

export type OutboundStatus = "INTENT_RECORDED" | "DIALING" | "CLOSED";

export const OUTBOUND_CALL_TIME_LIMIT_SECONDS = 120;

export type ActiveFailureReason =
  | "ws_disconnect"
  | "consent_timeout"
  | "no-answer"
  | "busy"
  | "failed"
  | "canceled"
  | "completed"
  | "corrupted_state";

export interface CreateCaseInput {
  id?: string;
  sessionId?: string;
  vendorName: string;
  invoiceId: string;
  amountUsd: string;
  oldBankLast4: string;
  newBankLast4: string;
  requesterName: string;
  verificationPin: string;
  callbackTarget: string;
}

export interface CasePublicFacts {
  id: string;
  vendorName: string;
  invoiceId: string;
  amountUsd: string;
  oldBankLast4: string;
  newBankLast4: string;
  requesterName: string;
}

export interface CaseRecord {
  id: string;
  sessionId: string;
  state: CaseState;
  currentAttemptVersion: number;
  activePhase: AttemptPhase | null;
  outboundStatus: OutboundStatus | null;
  activeCallSid: string | null;
  activeChunkId: number;
  failedPinAttempts: number;
  invalidConsentAttempts: number;
  initiatorNotice: string | null;
  vendorName: string;
  invoiceId: string;
  amountUsd: string;
  oldBankLast4: string;
  newBankLast4: string;
  requesterName: string;
  callbackTarget: string;
  createdAt: string;
  updatedAt: string;
}

export interface DiagnosticReceipt {
  id: number;
  caseId: string | null;
  callSid: string | null;
  attemptVersion: number | null;
  category:
    | "INBOUND_REJECTED"
    | "OUTBOUND_INTENT"
    | "OUTBOUND_DIALING"
    | "OUTBOUND_ENDED"
    | "STATE_TRANSITION"
    | "STALE_EVENT_IGNORED"
    | "DTMF_STAGE"
    | "SPEECH_GATE"
    | "INTERRUPT_RESUME"
    | "SIGNATURE_CHECK"
    | "WS_LIFECYCLE"
    | "LLM_TIMING"
    | "KILL_SWITCH";
  stage: string;
  verdict: string;
  details: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export interface InboundCallResult {
  authorized: false;
  caseId: string | null;
  state: CaseState | null;
  message: string;
}

export interface OutboundLimits {
  maxInProgress: number;
  reservedAtMs: number;
  dailyCallbackCap?: number;
  adminPstn?: {
    newCase: CreateCaseInput;
    tokenDigest: string;
    maxCalls: number;
    windowMs: number;
  };
}

export interface OutboundIntentResult {
  ok: boolean;
  reason?:
    | "ALREADY_IN_PROGRESS"
    | "TERMINAL_STATE"
    | "NOT_FOUND"
    | "KILL_SWITCH_ACTIVE"
    | "CALLBACK_CAPACITY"
    | "DAILY_CALLBACK_CAP"
    | "PSTN_TOKEN_USED"
    | "PSTN_RATE_LIMIT";
  caseId: string;
  attemptVersion?: number;
  outboundStatus?: OutboundStatus;
  state?: CaseState;
}

export interface TransitionResult {
  applied: boolean;
  ignoredReason?: "STALE_EVENT_IGNORED" | "TERMINAL_STATE" | "NOT_FOUND" | "NOT_IN_PROGRESS";
  caseState: CaseState | null;
  attemptPhase: AttemptPhase | null;
  initiatorNotice?: string | null;
}

export interface DtmfActionResult extends TransitionResult {
  promptAction:
    | "NONE"
    | "CONSENT_GRANTED"
    | "REPLAY_CONSENT"
    | "ENTER_PIN_ENTRY"
    | "EXIT_PIN_ENTRY"
    | "BUFFER_CLEARED"
    | "DIGIT_ACCEPTED"
    | "PIN_APPROVED"
    | "PIN_RETRY"
    | "FROZEN_NOTICE"
    | "CALLBACK_LATER_ACK"
    | "KEYPAD_REMINDER";
  failedPinAttempts?: number;
}

export interface SpeechPromptResult {
  allowedForLlm: boolean;
  ignoredReason?:
    | "STALE_EVENT_IGNORED"
    | "TERMINAL_STATE"
    | "CONSENT_REQUIRED"
    | "PIN_ENTRY_ISOLATED"
    | "NOT_IN_PROGRESS"
    | "CORRUPTED_STATE_FROZEN";
  caseFacts?: CasePublicFacts;
}

export interface InterruptResult {
  applied: boolean;
  ignoredReason?: "STALE_EVENT_IGNORED" | "TERMINAL_STATE" | "NOT_IN_PROGRESS";
  resumeChunkId?: number;
  replayedInterruptedChunk?: boolean;
}

export interface PayGuardEngineOptions {
  dbPath: string;
  now?: () => string;
  totalChunks?: number;
  pinHmacKey?: string | Buffer;
}

export interface PayGuardEngine {
  createCase(input: CreateCaseInput): CaseRecord;
  getCase(caseId: string): CaseRecord | null;
  listReceipts(filter?: { caseId?: string; callSid?: string; since?: string }): DiagnosticReceipt[];
  recordInboundCall(input: {
    caseId?: string;
    callSid: string;
    from: string;
    syntheticCase?: CreateCaseInput;
  }): InboundCallResult;
  initiateOutbound(caseId: string, limits?: OutboundLimits): OutboundIntentResult;
  confirmOutboundDialed(caseId: string, attemptVersion: number, callSid: string): TransitionResult;
  reconcileAfterRestart(
    caseId: string,
    lookupCallSid: (caseId: string, attemptVersion: number) => string | null,
  ): TransitionResult;
  handleDtmf(
    caseId: string,
    attemptVersion: number,
    digit: string,
    callSid?: string,
  ): DtmfActionResult;
  handleSpeechPrompt(
    caseId: string,
    attemptVersion: number,
    text: string,
    callSid?: string,
  ): SpeechPromptResult;
  handleInterrupt(
    caseId: string,
    attemptVersion: number,
    resolvedChunkId: number | null,
    callSid?: string,
  ): InterruptResult;
  handleActiveFailure(
    caseId: string,
    attemptVersion: number,
    reason: ActiveFailureReason,
    callSid?: string,
  ): TransitionResult;
  runWithOutboundDispatchGate<T>(fn: () => Promise<T>): Promise<T>;
  waitForInFlightDispatches(): Promise<void>;
  listUnconfirmedIntents(): Array<{ caseId: string; attemptVersion: number }>;
  activateKillSwitch(reason?: string): void;
  isKillSwitchActive(): boolean;
  recordDiagnosticReceipt(
    receipt: Omit<DiagnosticReceipt, "id" | "createdAt">,
  ): DiagnosticReceipt;
  close(): void;
}

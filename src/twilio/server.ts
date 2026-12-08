import formbody from "@fastify/formbody";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import twilio from "twilio";
import type { WebSocket } from "ws";
import type { ActiveFailureReason, CasePublicFacts, DiagnosticReceipt, PayGuardEngine } from "../core/types.js";
import { DEFAULT_DAILY_INBOUND_CAP, DEFAULT_INBOUND_CALL_LIMIT_MS } from "../service-config.js";
import {
  buildDeterministicFallback,
  buildDynamicHints,
  buildReadoutChunks,
  resolveInterruptedChunk,
} from "./chunk-adapter.js";
import { registerJudgeBench, type JudgeBenchOptions } from "./judge-bench.js";

export interface LlmAdapter {
  answer(
    facts: CasePublicFacts,
    userPrompt: string,
    signal: AbortSignal,
    onFirstToken?: () => void,
  ): Promise<string>;
  answerInbound(
    userPrompt: string,
    signal: AbortSignal,
    onFirstToken?: () => void,
  ): Promise<string>;
}

export interface PayGuardServerOptions {
  engine: PayGuardEngine;
  twilioAuthToken: string;
  publicBaseUrl: string;
  llmAdapter: LlmAdapter;
  llmTimeoutMs?: number;
  llmTotalTimeoutMs?: number;
  consentTimeoutMs?: number;
  /** Estimated TTS pace. The consent silence window opens only after the prompt has been spoken:
   * on a live call (2026-12-08) the ~17 s greeting used up a window armed at setup. */
  speechMsPerChar?: number;
  judgeBench?: JudgeBenchOptions;
  /** Ends a live call via Twilio REST; the relay `end` frame alone left calls open on 2026-12-08. */
  hangupCall?: (callSid: string) => Promise<void>;
  terminalHangupDelayMs?: number;
  dailyInboundCap?: number;
  inboundCallLimitMs?: number;
}

const REPLAY_DEDUPE_MS = 2_000;
const INBOUND_WS_PATH = "/ws/inbound";
const INBOUND_CALLER_WINDOW_MS = 10 * 60_000;
const INBOUND_DAILY_WINDOW_MS = 24 * 60 * 60_000;
const INBOUND_GOODBYE_LEAD_MS = 2_000;
const INBOUND_WELCOME = "This is PayGuard's AI assistant. This call is transcribed. Inbound calls cannot approve changes. Ask how callback verification works, or try it in the PayGuard judge bench.";
const INBOUND_REFUSAL = "Inbound calls cannot approve, change, or confirm bank accounts. A separate callback to the pre-registered contact is required.";
const INBOUND_KEYPAD_REFUSAL = "We do not accept keypad input or codes on this line.";
const INBOUND_CHANGE_REQUEST = /\b(?:approve|authori[sz]e|change|confirm|replace|switch|update|sign[ -]+off|verify|validate|accept|process|register|set[ -]+up|add)\b[^.!?\n]{0,80}\b(?:accounts?|bank|routing|payment details|payment instructions|change)\b/i;
// ConversationRelay finalizes a prompt at every pause, so a caller's "Okay." arrived on its own on a
// live call (2026-12-08) and its context-free answer played instead of the real question's answer.
const INBOUND_FILLER = /^(?:(?:ok(?:ay)?|uh(?:[- ]?huh)?|um+|hmm+|mm+(?:[- ]?hmm)?|right|alright|all right|sure|yeah|yep|yes|so|well|oh|and|then)[\s,.!?-]*)+$/i;
const INBOUND_RESULT_WORDS = "approved|authori[sz]ed|updated|changed|confirmed|switched|processed";
const INBOUND_ACCOUNT_RESULT = new RegExp(
  String.raw`(?:^\s*|\b(?:i|we|payguard|has|have|had|was|were)\s+(?:(?:just|already|now|been)\s+)*)(?:${INBOUND_RESULT_WORDS})\b` +
  String.raw`|\b(?:your|our|the|this|that)\s+(?:\w+[ -]+){0,4}(?:accounts?|changes?|routing number|payment details)\s+(?:(?:is|are)\s+(?:(?:already|now)\s+)?)?(?:${INBOUND_RESULT_WORDS})\b` +
  String.raw`|\b(?:done|all set)\b`,
  "i",
);

const INBOUND_BARE_RESULT = new RegExp(
  String.raw`^\s*(?:it['’]s\s+)?(?:${INBOUND_RESULT_WORDS}|done|all set)\s*$`,
  "i",
);

function claimsInboundChangeCompleted(answer: string): boolean {
  return answer.split(/[.!?\n]+/).some((sentence) => {
    if (INBOUND_BARE_RESULT.test(sentence)) return true;
    return /\b(?:accounts?|bank|routing|payment details|changes?)\b/i.test(sentence) &&
      !/\b(?:not|cannot|can['’]t|never|no|unable)\b/i.test(sentence) &&
      INBOUND_ACCOUNT_RESULT.test(sentence);
  });
}

const TERMINAL_TWILIO_STATUSES: ReadonlySet<string> = new Set([
  "no-answer",
  "busy",
  "failed",
  "canceled",
  "completed",
]);

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizeStringParams(body: unknown): Record<string, string> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    }
  }
  return out;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function sendRelayText(
  socket: WebSocket,
  token: string,
  opts: { interruptible: boolean; last?: boolean },
): void {
  if (socket.readyState !== 1) return;
  socket.send(
    JSON.stringify({
      type: "text",
      token,
      interruptible: opts.interruptible,
      last: opts.last ?? true,
    }),
  );
}

function sendRelayEnd(socket: WebSocket, handoffCaseId: string): void {
  if (socket.readyState !== 1) return;
  socket.send(
    JSON.stringify({
      type: "end",
      handoffData: JSON.stringify({ caseId: handoffCaseId }),
    }),
  );
}

function raceWithDeadline(
  llmAdapter: LlmAdapter,
  facts: CasePublicFacts,
  prompt: string,
  ttftTimeoutMs: number,
  totalTimeoutMs: number,
  controller: AbortController,
) {
  return answerWithDeadline(
    (signal, onFirstToken) => llmAdapter.answer(facts, prompt, signal, onFirstToken),
    ttftTimeoutMs, totalTimeoutMs, controller,
  );
}

async function answerWithDeadline(
  answer: (signal: AbortSignal, onFirstToken: () => void) => Promise<string>,
  ttftTimeoutMs: number,
  totalTimeoutMs: number,
  controller: AbortController,
): Promise<
  { status: "OK"; answer: string; ttftMs: number } |
  { status: "TIMEOUT"; timeoutBudgetMs: number } |
  { status: "ERROR" }
> {
  const startedAt = Date.now();
  let firstTokenAt: number | null = null;
  let firstTokenTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<{ status: "TIMEOUT"; timeoutBudgetMs: number }>((resolve) => {
    const expire = (timeoutBudgetMs: number) => {
      resolve({ status: "TIMEOUT", timeoutBudgetMs });
      controller.abort();
    };
    firstTokenTimer = setTimeout(() => expire(ttftTimeoutMs), ttftTimeoutMs);
    totalTimer = setTimeout(() => expire(totalTimeoutMs), totalTimeoutMs);
  });
  const onFirstToken = (): void => {
    if (firstTokenAt === null && !controller.signal.aborted) {
      firstTokenAt = Date.now();
      clearTimeout(firstTokenTimer);
    }
  };
  const llmPromise = Promise.resolve()
    .then(() => answer(controller.signal, onFirstToken))
    .then((answer) => ({
      status: "OK" as const,
      answer,
      ttftMs: (firstTokenAt ?? Date.now()) - startedAt,
    }))
    .catch(() => ({ status: "ERROR" as const }));

  try {
    return await Promise.race([llmPromise, timeoutPromise]);
  } finally {
    clearTimeout(firstTokenTimer);
    clearTimeout(totalTimer);
  }
}

export function createPayGuardServer(options: PayGuardServerOptions): FastifyInstance {
  const { engine, twilioAuthToken, llmAdapter } = options;
  const baseUrl = options.publicBaseUrl.replace(/\/$/, "");
  const wsBaseUrl = baseUrl.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://");
  const llmTimeoutMs = options.llmTimeoutMs ?? 800;
  const llmTotalTimeoutMs = options.llmTotalTimeoutMs ?? 4_000;
  const consentTimeoutMs = options.consentTimeoutMs ?? 15_000;
  // Measured ~64 ms per character on the live greeting; rounded up so slow playback never eats the window.
  const speechMsPerChar = options.speechMsPerChar ?? 75;
  // Long enough for the goodbye sentence to play before the REST hangup lands.
  const terminalHangupDelayMs = options.terminalHangupDelayMs ?? 8_000;
  const dailyInboundCap = options.dailyInboundCap ?? DEFAULT_DAILY_INBOUND_CAP;
  const inboundCallLimitMs = options.inboundCallLimitMs ?? DEFAULT_INBOUND_CALL_LIMIT_MS;
  let inboundAdmissions: Array<{ from: string; at: number }> = [];

  const app = Fastify({ logger: false });
  app.register(formbody);
  app.register(websocket);
  app.register(async (instance) => {
    registerJudgeBench(instance, engine, baseUrl, {
      ...options.judgeBench,
      live: twilioAuthToken ? options.judgeBench?.live : undefined,
    });
  });

  let serverClosing = false;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  app.addHook("onClose", async () => {
    serverClosing = true;
    for (const t of activeTimers) {
      clearTimeout(t);
    }
    activeTimers.clear();
  });

  function validateTwilioRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    stage: "http_twiml" | "http_status" | "ws_upgrade",
    params: Record<string, string>,
    caseScoped = true,
  ): boolean {
    const headerSig = request.headers["x-twilio-signature"];
    const sig = typeof headerSig === "string" ? headerSig : "";
    const query = (request.query ?? {}) as Record<string, unknown>;
    const malformedQuery = [query.caseId, query.attemptVersion]
      .some((value) => value !== undefined && typeof value !== "string");
    const parsedVersion = typeof query.attemptVersion === "string" ? Number.parseInt(query.attemptVersion, 10) : null;

    // Twilio's docs only say "the request URL" for the WebSocket handshake, so the upgrade
    // accepts the wss:// form of the TwiML url as well as its https:// equivalent.
    const candidateUrls = [`${baseUrl}${request.url}`];
    if (stage === "ws_upgrade") {
      candidateUrls.push(`${wsBaseUrl}${request.url}`);
    }
    const matchedUrl =
      !malformedQuery && twilioAuthToken && sig.length > 0
        ? candidateUrls.find((url) => twilio.validateRequest(twilioAuthToken, sig, url, params))
        : undefined;
    const valid = matchedUrl !== undefined;

    engine.recordDiagnosticReceipt({
      caseId: caseScoped && !malformedQuery && typeof query.caseId === "string" ? query.caseId : null,
      callSid: malformedQuery ? null : params.CallSid ?? null,
      attemptVersion: caseScoped && !malformedQuery && Number.isInteger(parsedVersion) ? parsedVersion : null,
      category: "SIGNATURE_CHECK",
      stage,
      verdict: valid ? "VALID" : "REJECTED",
      details: {
        path: request.url.split("?")[0] ?? request.url,
        signedUrlScheme: matchedUrl ? new URL(matchedUrl).protocol.replace(":", "") : null,
      },
    });

    if (!valid) {
      reply.code(403).send({ error: "Invalid X-Twilio-Signature" });
      return false;
    }
    return true;
  }

  app.get("/healthz", async (_request, reply) => {
    return reply.code(200).send({
      ok: true,
      service: "payguard-callback-engine",
      signatureValidation: "ENFORCED",
      killSwitchActive: engine.isKillSwitchActive(),
    });
  });

  app.post("/twiml/inbound", async (request, reply) => {
    const params = normalizeStringParams(request.body);
    if (!validateTwilioRequest(request, reply, "http_twiml", params, false)) {
      return reply;
    }

    const callSid = params.CallSid ?? "CA_UNKNOWN_INBOUND";
    const from = params.From ?? "unknown";
    const result = engine.recordInboundCall({ callSid, from });

    const at = Date.now();
    inboundAdmissions = inboundAdmissions.filter((call) => at - call.at < INBOUND_DAILY_WINDOW_MS);
    const callerAdmissions = inboundAdmissions.filter((call) => call.from === from && at - call.at < INBOUND_CALLER_WINDOW_MS);
    const admitted = Boolean(options.hangupCall) && !engine.isKillSwitchActive() &&
      inboundAdmissions.length < dailyInboundCap && callerAdmissions.length < 3;
    if (admitted) inboundAdmissions.push({ from, at });

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      ...(admitted ? [
        "  <Connect>",
        `    <ConversationRelay url="${escapeXml(wsBaseUrl + INBOUND_WS_PATH)}" welcomeGreeting="${escapeXml(INBOUND_WELCOME)}" dtmfDetection="true" reportInputDuringAgentSpeech="dtmf" interruptible="true" />`,
        "  </Connect>",
      ] : [`  <Say>${escapeXml(result.message)}</Say>`]),
      "  <Hangup/>",
      "</Response>",
    ].join("\n");

    return reply.type("application/xml").send(xml);
  });

  app.post("/twiml/outbound", async (request, reply) => {
    const params = normalizeStringParams(request.body);
    if (!validateTwilioRequest(request, reply, "http_twiml", params)) {
      return reply;
    }

    const query = (request.query ?? {}) as Record<string, string | undefined>;
    const caseId = query.caseId ?? "";
    const attemptVersion = Number.parseInt(query.attemptVersion ?? "", 10);
    const record = caseId ? engine.getCase(caseId) : null;
    const callSid = params.CallSid?.trim();

    if (!record || record.state !== "CALLBACK_IN_PROGRESS" ||
        record.currentAttemptVersion !== attemptVersion || !callSid ||
        (record.activeCallSid && record.activeCallSid !== callSid)) {
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<Response>",
        "  <Say>This verification attempt is no longer valid. Hanging up.</Say>",
        "  <Hangup/>",
        "</Response>",
      ].join("\n");
      return reply.type("application/xml").send(xml);
    }

    const facts: CasePublicFacts = {
      id: record.id,
      vendorName: record.vendorName,
      invoiceId: record.invoiceId,
      amountUsd: record.amountUsd,
      oldBankLast4: record.oldBankLast4,
      newBankLast4: record.newBankLast4,
      requesterName: record.requesterName,
    };
    const wsUrl = `${wsBaseUrl}/ws?caseId=${encodeURIComponent(caseId)}&attemptVersion=${attemptVersion}`;
    const hints = buildDynamicHints(facts);

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      "  <Connect>",
      // reportInputDuringAgentSpeech defaults to "none": keypad presses made while the greeting plays
      // would be dropped. Only DTMF is reported mid-speech; speech prompts stay suppressed.
      `    <ConversationRelay url="${escapeXml(wsUrl)}" dtmfDetection="true" reportInputDuringAgentSpeech="dtmf" interruptible="true" hints="${escapeXml(hints)}" />`,
      "  </Connect>",
      "</Response>",
    ].join("\n");

    return reply.type("application/xml").send(xml);
  });

  app.post("/twiml/status", async (request, reply) => {
    const params = normalizeStringParams(request.body);
    if (!validateTwilioRequest(request, reply, "http_status", params)) {
      return reply;
    }

    const query = (request.query ?? {}) as Record<string, string | undefined>;
    const caseId = query.caseId ?? "";
    const attemptVersion = Number.parseInt(query.attemptVersion ?? "", 10);
    const callSid = params.CallSid?.trim();
    const callStatus = (params.CallStatus ?? "").toLowerCase();

    if (!callSid) {
      return reply.code(400).send({ error: "Missing CallSid" });
    }

    if (
      caseId &&
      Number.isInteger(attemptVersion) &&
      TERMINAL_TWILIO_STATUSES.has(callStatus)
    ) {
      engine.recordDiagnosticReceipt({
        caseId, callSid, attemptVersion,
        category: "OUTBOUND_ENDED",
        stage: "http_status",
        verdict: callStatus,
        details: {},
      });
      const result = engine.handleActiveFailure(
        caseId,
        attemptVersion,
        callStatus as ActiveFailureReason,
        callSid,
      );
      return reply.code(200).send({ ok: true, applied: result.applied, state: result.caseState });
    }

    return reply.code(200).send({ ok: true, applied: false });
  });

  app.register(async function wsRoutes(instance) {
    instance.get(
      INBOUND_WS_PATH,
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (!validateTwilioRequest(request, reply, "ws_upgrade", {}, false)) {
            return reply;
          }
        },
      },
      (socket) => {
        let callSid: string | null = null;
        let ending = false;
        let activeAnswer: AbortController | null = null;
        // A trailing filler ("…, then?") barges in on the answer and arrives as its own prompt; on a
        // 2026-12-08 live call that left the line silent. Keep the last reply so a filler can replay it.
        let lastReply: string | null = null;
        let interruptedReply: string | null = null;

        function speak(text: string): void {
          lastReply = text;
          interruptedReply = null;
          sendRelayText(socket, text, { interruptible: true });
        }

        function record(
          category: "WS_LIFECYCLE" | "LLM_TIMING",
          stage: string,
          verdict: string,
          details: DiagnosticReceipt["details"] = {},
        ): void {
          if (serverClosing) return;
          try {
            engine.recordDiagnosticReceipt({
              callSid, caseId: null, attemptVersion: null, category, stage, verdict,
              details: { path: INBOUND_WS_PATH, ...details },
            });
          } catch {
            // Diagnostics must not keep a call from hanging up if SQLite is unavailable.
          }
        }

        function cancelAnswer(): void {
          activeAnswer?.abort();
          activeAnswer = null;
        }

        function schedule(run: () => void, delayMs: number): void {
          const timer = setTimeout(() => {
            activeTimers.delete(timer);
            if (!serverClosing) run();
          }, delayMs);
          activeTimers.add(timer);
        }

        function endRelay(): void {
          if (socket.readyState === 1) socket.send(JSON.stringify({ type: "end" }));
        }

        async function hangup(sid: string): Promise<void> {
          try {
            endRelay();
          } catch {
            record("WS_LIFECYCLE", "relay_end", "FAILED");
          }

          const hangupCall = options.hangupCall;
          if (!hangupCall) return;
          try {
            const request = hangupCall(sid);
            record("WS_LIFECYCLE", "terminal_hangup", "REQUESTED");
            await request;
          } catch {
            record("WS_LIFECYCLE", "terminal_hangup", "FAILED");
          }
        }

        record("WS_LIFECYCLE", "upgrade_open", "CONNECTED");
        socket.on("message", async (rawData) => {
          if (serverClosing || ending) return;
          try {
            let frame: unknown;
            try {
              frame = JSON.parse(rawData.toString());
            } catch {
              record("WS_LIFECYCLE", "parse_frame", "MALFORMED_JSON");
              return;
            }
            if (!isPlainObject(frame)) {
              record("WS_LIFECYCLE", "parse_frame", "INVALID_FRAME_SHAPE");
              return;
            }

            if (frame.type === "setup") {
              if (callSid) return;
              const incomingSid = typeof frame.callSid === "string" ? frame.callSid.trim() : "";
              if (!incomingSid) {
                record("WS_LIFECYCLE", "setup", "MISSING_CALL_SID");
                endRelay();
                return;
              }
              callSid = incomingSid;
              const blocked = engine.isKillSwitchActive() ? "KILL_SWITCH_ACTIVE"
                : !options.hangupCall ? "HANGUP_UNAVAILABLE" : null;
              if (blocked) {
                ending = true;
                record("WS_LIFECYCLE", "setup", blocked);
                endRelay();
                return;
              }
              record("WS_LIFECYCLE", "setup", "BOUND");
              schedule(() => {
                ending = true;
                cancelAnswer();
                sendRelayText(socket, "Time is up. Goodbye.", { interruptible: false });
              }, Math.max(0, inboundCallLimitMs - INBOUND_GOODBYE_LEAD_MS));
              schedule(() => void hangup(incomingSid), inboundCallLimitMs);
              return;
            }

            if (!callSid) return;
            if (frame.type === "dtmf") {
              cancelAnswer();
              speak(INBOUND_KEYPAD_REFUSAL);
              return;
            }
            if (frame.type === "interrupt") {
              cancelAnswer();
              interruptedReply = lastReply;
              record("WS_LIFECYCLE", "interrupt", "RECEIVED");
              return;
            }
            if (frame.type === "error") {
              record("WS_LIFECYCLE", "relay_error", "REPORTED");
              return;
            }
            if (frame.type !== "prompt" || frame.last === false || typeof frame.voicePrompt !== "string") return;
            const prompt = frame.voicePrompt.trim();
            if (!prompt) return;
            if (INBOUND_FILLER.test(prompt)) {
              const replay = interruptedReply;
              record("WS_LIFECYCLE", "inbound_prompt", replay ? "FILLER_REPLAYED" : "FILLER_IGNORED");
              if (replay) speak(replay);
              return;
            }

            cancelAnswer();
            interruptedReply = null;
            if (INBOUND_CHANGE_REQUEST.test(prompt)) {
              record("WS_LIFECYCLE", "inbound_prompt", "REFUSED");
              speak(INBOUND_REFUSAL);
              return;
            }

            const controller = new AbortController();
            activeAnswer = controller;
            const startedAt = Date.now();
            const outcome = await answerWithDeadline(
              (signal, onFirstToken) => llmAdapter.answerInbound(prompt, signal, onFirstToken),
              llmTimeoutMs, llmTotalTimeoutMs, controller,
            );
            if (activeAnswer !== controller || serverClosing || socket.readyState !== 1) return;
            activeAnswer = null;

            const elapsedMs = Date.now() - startedAt;
            if (outcome.status === "OK") {
              const refused = claimsInboundChangeCompleted(outcome.answer);
              record("LLM_TIMING", "answer", refused ? "APPROVAL_CLAIM_REFUSED" : "OK", { elapsedMs, ttftMs: outcome.ttftMs });
              speak(refused ? INBOUND_REFUSAL : outcome.answer);
            } else {
              const timeout = outcome.status === "TIMEOUT";
              record("LLM_TIMING", "answer", timeout ? "TIMEOUT_FALLBACK" : "ERROR_FALLBACK", {
                elapsedMs, timeoutBudgetMs: timeout ? outcome.timeoutBudgetMs : llmTimeoutMs,
              });
              speak(INBOUND_REFUSAL);
            }
          } catch {
            record("WS_LIFECYCLE", "message_handler", "UNHANDLED_FRAME_ERROR");
          }
        });

        socket.on("close", (code) => {
          cancelAnswer();
          // A dropped relay does not establish that the phone leg ended.
          record("WS_LIFECYCLE", "close", String(code));
        });
      },
    );

    instance.get(
      "/ws",
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (!validateTwilioRequest(request, reply, "ws_upgrade", {})) {
            return reply;
          }
        },
      },
      (socket, request) => {
        const query = (request.query ?? {}) as Record<string, string | undefined>;
        const caseId = query.caseId ?? "";
        const attemptVersion = Number.parseInt(query.attemptVersion ?? "", 10);

        engine.recordDiagnosticReceipt({
          caseId: caseId || null,
          callSid: null,
          attemptVersion: Number.isInteger(attemptVersion) ? attemptVersion : null,
          category: "WS_LIFECYCLE",
          stage: "upgrade_open",
          verdict: "CONNECTED",
          details: {},
        });

        let boundCallSid: string | null = null;
        let consentTimer: ReturnType<typeof setTimeout> | null = null;
        let activeLlmSeq = 0;
        let activeLlmController: AbortController | null = null;
        let pendingResumeAfterPrompt: string | null = null;
        let lastReplay: { text: string; at: number } | null = null;

        function endTerminalCall(callSid: string | null): void {
          sendRelayEnd(socket, caseId);
          const hangupCall = options.hangupCall;
          if (!hangupCall || !callSid) return;
          const recordHangup = (verdict: "REQUESTED" | "FAILED") => {
            try {
              engine.recordDiagnosticReceipt({
                caseId,
                callSid,
                attemptVersion: Number.isInteger(attemptVersion) ? attemptVersion : null,
                category: "WS_LIFECYCLE",
                stage: "terminal_hangup",
                verdict,
                details: {},
              });
            } catch {
              // The receipt is best-effort even if SQLite is unavailable.
            }
          };
          const timer = setTimeout(async () => {
            activeTimers.delete(timer);
            if (serverClosing) return;
            try {
              const hangup = hangupCall(callSid);
              recordHangup("REQUESTED");
              await hangup;
            } catch {
              recordHangup("FAILED");
            }
          }, terminalHangupDelayMs);
          activeTimers.add(timer);
        }

        function clearConsentTimer(): void {
          if (consentTimer) {
            clearTimeout(consentTimer);
            activeTimers.delete(consentTimer);
            consentTimer = null;
          }
        }

        function cancelInFlightLlm(): void {
          activeLlmSeq++;
          if (activeLlmController) {
            activeLlmController.abort();
            activeLlmController = null;
          }
        }

        function armConsentTimer(callSid: string, spokenPrompt: string): void {
          clearConsentTimer();
          const windowMs = spokenPrompt.length * speechMsPerChar + consentTimeoutMs;
          const timer = setTimeout(() => {
            activeTimers.delete(timer);
            consentTimer = null;
            if (serverClosing) return;
            try {
              const current = engine.getCase(caseId);
              if (
                current &&
                current.state === "CALLBACK_IN_PROGRESS" &&
                current.activePhase === "GREETING_CONSENT" &&
                current.currentAttemptVersion === attemptVersion
              ) {
                const res = engine.handleActiveFailure(
                  caseId,
                  attemptVersion,
                  "consent_timeout",
                  callSid,
                );
                if (res.applied) {
                  sendRelayText(
                    socket,
                    `${res.initiatorNotice ?? "Change NOT approved; contact vendor via original directory."} Goodbye.`,
                    { interruptible: false },
                  );
                  endTerminalCall(callSid);
                }
              }
            } catch {
              // Ignore late timer callback racing with process/DB shutdown.
            }
          }, windowMs);
          consentTimer = timer;
          activeTimers.add(timer);
        }

        socket.on("message", async (rawData) => {
          try {
            let parsed: unknown;
            try {
              parsed = JSON.parse(rawData.toString());
            } catch {
              engine.recordDiagnosticReceipt({
                caseId: caseId || null,
                callSid: boundCallSid,
                attemptVersion: Number.isInteger(attemptVersion) ? attemptVersion : null,
                category: "WS_LIFECYCLE",
                stage: "parse_frame",
                verdict: "MALFORMED_JSON",
                details: {},
              });
              return;
            }

            if (!isPlainObject(parsed)) {
              engine.recordDiagnosticReceipt({
                caseId: caseId || null,
                callSid: boundCallSid,
                attemptVersion: Number.isInteger(attemptVersion) ? attemptVersion : null,
                category: "WS_LIFECYCLE",
                stage: "parse_frame",
                verdict: "INVALID_FRAME_SHAPE",
                details: {},
              });
              return;
            }

            const frame = parsed;
            const frameType = typeof frame.type === "string" ? frame.type : "";
            const record = caseId ? engine.getCase(caseId) : null;
            if (!record || !Number.isInteger(attemptVersion)) {
              sendRelayEnd(socket, caseId);
              return;
            }

            const facts: CasePublicFacts = {
              id: record.id,
              vendorName: record.vendorName,
              invoiceId: record.invoiceId,
              amountUsd: record.amountUsd,
              oldBankLast4: record.oldBankLast4,
              newBankLast4: record.newBankLast4,
              requesterName: record.requesterName,
            };
            const chunks = buildReadoutChunks(facts);

            if (frameType === "setup") {
              if (
                record.state !== "CALLBACK_IN_PROGRESS" ||
                attemptVersion !== record.currentAttemptVersion
              ) {
                engine.recordDiagnosticReceipt({
                  caseId,
                  callSid: typeof frame.callSid === "string" ? frame.callSid.trim() || null : null,
                  attemptVersion,
                  category: "STALE_EVENT_IGNORED",
                  stage: "setup",
                  verdict:
                    record.state === "APPROVED" || record.state === "FROZEN"
                      ? "TERMINAL_STATE"
                      : "STALE_VERSION",
                  details: {
                    currentState: record.state,
                    currentVersion: record.currentAttemptVersion,
                  },
                });
                sendRelayEnd(socket, caseId);
                return;
              }
              const incomingSid = typeof frame.callSid === "string" ? frame.callSid.trim() : "";
              if (!incomingSid) {
                engine.recordDiagnosticReceipt({
                  caseId,
                  callSid: null,
                  attemptVersion,
                  category: "WS_LIFECYCLE",
                  stage: "setup",
                  verdict: "MISSING_CALL_SID",
                  details: {},
                });
                sendRelayEnd(socket, caseId);
                return;
              }
              if (record.outboundStatus === "INTENT_RECORDED") {
                const confirmed = engine.confirmOutboundDialed(caseId, attemptVersion, incomingSid);
                if (!confirmed.applied) {
                  sendRelayEnd(socket, caseId);
                  return;
                }
              } else if (record.activeCallSid !== incomingSid) {
                engine.recordDiagnosticReceipt({
                  caseId,
                  callSid: incomingSid,
                  attemptVersion,
                  category: "STALE_EVENT_IGNORED",
                  stage: "setup",
                  verdict: "CALL_SID_MISMATCH",
                  details: { expectedCallSid: record.activeCallSid },
                });
                sendRelayEnd(socket, caseId);
                return;
              }

              boundCallSid = incomingSid;
              engine.recordDiagnosticReceipt({
                caseId,
                callSid: incomingSid,
                attemptVersion,
                category: "WS_LIFECYCLE",
                stage: "setup",
                verdict: "BOUND",
                details: {},
              });
              const greeting = `PayGuard Accounts Payable verification calling about invoice ${record.invoiceId} for ${record.vendorName}. Never share your verification PIN with any inbound caller.`;
              const consentPrompt = "Press 1 on your keypad to consent to voice assistance and review details, or press 9 to freeze this change.";
              armConsentTimer(incomingSid, `${greeting} ${consentPrompt}`);
              sendRelayText(socket, greeting, { interruptible: false });
              sendRelayText(socket, consentPrompt, { interruptible: true });
              return;
            }

            // Reject live call events until setup has bound a verified CallSid.
            if (!boundCallSid) {
              engine.recordDiagnosticReceipt({
                caseId,
                callSid: null,
                attemptVersion,
                category: "STALE_EVENT_IGNORED",
                stage: frameType || "unknown",
                verdict: "UNBOUND_WS_SESSION",
                details: {},
              });
              return;
            }

            if (frameType === "dtmf") {
              cancelInFlightLlm();
              pendingResumeAfterPrompt = null;
              const digit = typeof frame.digit === "string" ? frame.digit : "";
              const res = engine.handleDtmf(caseId, attemptVersion, digit, boundCallSid);
              if (res.applied && res.attemptPhase !== "GREETING_CONSENT") {
                clearConsentTimer();
              }
              switch (res.promptAction) {
                case "CONSENT_GRANTED": {
                  const startChunk = engine.getCase(caseId)?.activeChunkId ?? 0;
                  const text = chunks
                    .filter((c) => c.chunkId >= startChunk)
                    .map((c) => c.text)
                    .join(" ");
                  sendRelayText(socket, text, { interruptible: true });
                  break;
                }
                case "REPLAY_CONSENT": {
                  const replay = "Invalid key. Press 1 to consent and review details, or press 9 to freeze.";
                  armConsentTimer(boundCallSid, replay);
                  sendRelayText(socket, replay, { interruptible: true });
                  break;
                }
                case "ENTER_PIN_ENTRY":
                  sendRelayText(
                    socket,
                    "Voice capture is paused. Open your keypad and enter your 4-digit pre-agreed verification PIN. Press star to clear or pound to return.",
                    { interruptible: false },
                  );
                  break;
                case "EXIT_PIN_ENTRY":
                  sendRelayText(
                    socket,
                    "Returned to question mode. Ask a question, press 1 to enter your PIN, press 2 to defer, or press 9 to freeze.",
                    { interruptible: true },
                  );
                  break;
                case "BUFFER_CLEARED":
                  sendRelayText(socket, "PIN entry cleared. Enter your 4-digit PIN.", {
                    interruptible: false,
                  });
                  break;
                case "PIN_RETRY":
                  sendRelayText(
                    socket,
                    "Incorrect verification code. Please enter your 4-digit PIN again.",
                    { interruptible: false },
                  );
                  break;
                case "PIN_APPROVED":
                  sendRelayText(
                    socket,
                    `Verified. The bank-account change for invoice ${record.invoiceId} is approved. Goodbye.`,
                    { interruptible: false },
                  );
                  endTerminalCall(boundCallSid);
                  break;
                case "FROZEN_NOTICE":
                  sendRelayText(
                    socket,
                    `${res.initiatorNotice ?? "Change NOT approved; contact vendor via original directory."} Goodbye.`,
                    { interruptible: false },
                  );
                  endTerminalCall(boundCallSid);
                  break;
                case "CALLBACK_LATER_ACK":
                  sendRelayText(
                    socket,
                    "Understood. This change remains pending until a new callback is completed. Goodbye.",
                    { interruptible: false },
                  );
                  endTerminalCall(boundCallSid);
                  break;
                case "KEYPAD_REMINDER":
                  sendRelayText(
                    socket,
                    "Press 1 to enter your 4-digit PIN, press 2 to defer, or press 9 to freeze.",
                    { interruptible: true },
                  );
                  break;
                default:
                  break;
              }
              return;
            }

            if (frameType === "interrupt") {
              cancelInFlightLlm();
              const resolvedChunkId = resolveInterruptedChunk(
                chunks,
                record.activeChunkId,
                frame.utteranceUntilInterrupt,
              );
              const res = engine.handleInterrupt(
                caseId,
                attemptVersion,
                resolvedChunkId,
                boundCallSid,
              );
              if (
                res.applied &&
                res.resumeChunkId !== undefined &&
                record.activePhase === "ACTIVE_QA_AND_VERIFY"
              ) {
                const text = res.replayedInterruptedChunk
                  ? (chunks[res.resumeChunkId]?.text ?? "")
                  : chunks
                      .filter((c) => c.chunkId >= res.resumeChunkId!)
                      .map((c) => c.text)
                      .join(" ");
                if (text.length > 0) {
                  pendingResumeAfterPrompt = text;
                  // Twilio re-emits interrupt for each replayed frame while the caller keeps talking;
                  // resending the same clause restarted TTS every ~170 ms on a live call (2026-12-08).
                  const nowMs = Date.now();
                  if (lastReplay && lastReplay.text === text && nowMs - lastReplay.at < REPLAY_DEDUPE_MS) {
                    return;
                  }
                  lastReplay = { text, at: nowMs };
                  sendRelayText(socket, text, { interruptible: true });
                }
              }
              return;
            }

            if (frameType === "prompt") {
              const voicePrompt = typeof frame.voicePrompt === "string" ? frame.voicePrompt : "";
              const gate = engine.handleSpeechPrompt(
                caseId,
                attemptVersion,
                voicePrompt,
                boundCallSid,
              );
              if (!gate.allowedForLlm || !gate.caseFacts) {
                return;
              }

              cancelInFlightLlm();
              const mySeq = activeLlmSeq;
              const controller = new AbortController();
              activeLlmController = controller;
              const startedAt = Date.now();

              const outcome = await raceWithDeadline(
                llmAdapter,
                gate.caseFacts,
                voicePrompt,
                llmTimeoutMs,
                llmTotalTimeoutMs,
                controller,
              );

              if (activeLlmController === controller) {
                activeLlmController = null;
              }

              // Guard against phase switches (e.g. entered PIN_ENTRY), interrupts, or closed call during await.
              if (serverClosing || mySeq !== activeLlmSeq || socket.readyState !== 1) {
                return;
              }
              const latest = engine.getCase(caseId);
              if (
                !latest ||
                latest.state !== "CALLBACK_IN_PROGRESS" ||
                latest.activePhase !== "ACTIVE_QA_AND_VERIFY" ||
                latest.currentAttemptVersion !== attemptVersion
              ) {
                return;
              }

              const elapsedMs = Date.now() - startedAt;
              if (outcome.status === "OK") {
                engine.recordDiagnosticReceipt({
                  caseId,
                  callSid: boundCallSid,
                  attemptVersion,
                  category: "LLM_TIMING",
                  stage: "answer",
                  verdict: "OK",
                  details: { elapsedMs, ttftMs: outcome.ttftMs },
                });
                sendRelayText(socket, outcome.answer, { interruptible: true });
              } else {
                const verdict = outcome.status === "TIMEOUT" ? "TIMEOUT_FALLBACK" : "ERROR_FALLBACK";
                engine.recordDiagnosticReceipt({
                  caseId,
                  callSid: boundCallSid,
                  attemptVersion,
                  category: "LLM_TIMING",
                  stage: "answer",
                  verdict,
                  details: { elapsedMs, timeoutBudgetMs: outcome.status === "TIMEOUT" ? outcome.timeoutBudgetMs : llmTimeoutMs },
                });
                sendRelayText(socket, buildDeterministicFallback(gate.caseFacts), {
                  interruptible: true,
                });
              }
              if (pendingResumeAfterPrompt) {
                const resumeClause = pendingResumeAfterPrompt;
                pendingResumeAfterPrompt = null;
                sendRelayText(socket, `Resuming verification details: ${resumeClause}`, {
                  interruptible: true,
                });
              }
              return;
            }

            if (frameType === "error") {
              const code =
                typeof frame.code === "string" || typeof frame.code === "number"
                  ? String(frame.code)
                  : "UNKNOWN";
              engine.recordDiagnosticReceipt({
                caseId,
                callSid: boundCallSid,
                attemptVersion,
                category: "WS_LIFECYCLE",
                stage: "relay_error",
                verdict: code,
                details: {},
              });
            }
          } catch {
            if (!serverClosing) {
              try {
                engine.recordDiagnosticReceipt({
                  caseId: caseId || null,
                  callSid: boundCallSid,
                  attemptVersion: Number.isInteger(attemptVersion) ? attemptVersion : null,
                  category: "WS_LIFECYCLE",
                  stage: "message_handler",
                  verdict: "UNHANDLED_FRAME_ERROR",
                  details: {},
                });
              } catch {
                // Ignore secondary logging failure during shutdown.
              }
            }
          }
        });

        socket.on("close", (code) => {
          clearConsentTimer();
          cancelInFlightLlm();
          if (serverClosing) return;
          try {
            engine.recordDiagnosticReceipt({
              caseId: caseId || null,
              callSid: boundCallSid,
              attemptVersion: Number.isInteger(attemptVersion) ? attemptVersion : null,
              category: "WS_LIFECYCLE",
              stage: "close",
              verdict: String(code),
              details: {},
            });
            if (caseId && Number.isInteger(attemptVersion)) {
              const current = engine.getCase(caseId);
              if (
                current &&
                current.state === "CALLBACK_IN_PROGRESS" &&
                current.currentAttemptVersion === attemptVersion
              ) {
                engine.handleActiveFailure(
                  caseId,
                  attemptVersion,
                  "ws_disconnect",
                  boundCallSid ?? undefined,
                );
              }
            }
          } catch {
            // Ignore late socket-close callbacks racing with process/DB shutdown.
          }
        });
      },
    );
  });

  return app;
}

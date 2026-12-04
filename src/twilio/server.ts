import formbody from "@fastify/formbody";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import twilio from "twilio";
import type { WebSocket } from "ws";
import type { CasePublicFacts, PayGuardEngine } from "../core/types.js";
import {
  buildDeterministicFallback,
  buildDynamicHints,
  buildReadoutChunks,
  resolveInterruptedChunk,
} from "./chunk-adapter.js";

export interface LlmAdapter {
  answer(facts: CasePublicFacts, userPrompt: string, signal: AbortSignal): Promise<string>;
}

export interface PayGuardServerOptions {
  engine: PayGuardEngine;
  twilioAuthToken: string;
  publicBaseUrl: string;
  llmAdapter: LlmAdapter;
  llmTimeoutMs?: number;
}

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

export function createPayGuardServer(options: PayGuardServerOptions): FastifyInstance {
  const { engine, twilioAuthToken, llmAdapter } = options;
  const baseUrl = options.publicBaseUrl.replace(/\/$/, "");
  const llmTimeoutMs = options.llmTimeoutMs ?? 800;

  const app = Fastify({ logger: false });
  app.register(formbody);
  app.register(websocket);

  let serverClosing = false;
  app.addHook("onClose", async () => {
    serverClosing = true;
  });

  function validateTwilioRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    stage: "http_twiml" | "ws_upgrade",
    params: Record<string, string>,
  ): boolean {
    const headerSig = request.headers["x-twilio-signature"];
    const sig = typeof headerSig === "string" ? headerSig : "";
    const fullUrl = `${baseUrl}${request.url}`;
    const query = (request.query ?? {}) as Record<string, string | undefined>;
    const caseId = query.caseId ?? null;
    const parsedVersion = query.attemptVersion ? Number.parseInt(query.attemptVersion, 10) : null;
    const attemptVersion = Number.isInteger(parsedVersion) ? parsedVersion : null;
    const callSid = params.CallSid ?? null;

    const valid =
      sig.length > 0 && twilio.validateRequest(twilioAuthToken, sig, fullUrl, params);

    engine.recordDiagnosticReceipt({
      caseId,
      callSid,
      attemptVersion,
      category: "SIGNATURE_CHECK",
      stage,
      verdict: valid ? "VALID" : "REJECTED",
      details: { path: request.url.split("?")[0] ?? request.url },
    });

    if (!valid) {
      reply.code(403).send({ error: "Invalid X-Twilio-Signature" });
      return false;
    }
    return true;
  }

  app.post("/twiml/inbound", async (request, reply) => {
    const params = normalizeStringParams(request.body);
    if (!validateTwilioRequest(request, reply, "http_twiml", params)) {
      return reply;
    }

    const callSid = params.CallSid ?? "CA_UNKNOWN_INBOUND";
    const from = params.From ?? "unknown";
    const result = engine.recordInboundCall({ callSid, from });

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      `  <Say>${escapeXml(result.message)}</Say>`,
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

    if (!record || !Number.isInteger(attemptVersion) || attemptVersion < 1) {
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
    const wsProtocolBase = baseUrl.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://");
    const wsUrl = `${wsProtocolBase}/ws?caseId=${encodeURIComponent(caseId)}&attemptVersion=${attemptVersion}`;
    const hints = buildDynamicHints(facts);

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      "  <Connect>",
      `    <ConversationRelay url="${escapeXml(wsUrl)}" dtmfDetection="true" interruptible="true" hints="${escapeXml(hints)}" />`,
      "  </Connect>",
      "</Response>",
    ].join("\n");

    return reply.type("application/xml").send(xml);
  });

  app.register(async function wsRoutes(instance) {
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

        socket.on("message", async (rawData) => {
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(rawData.toString()) as Record<string, unknown>;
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
            boundCallSid = typeof frame.callSid === "string" ? frame.callSid : null;
            if (boundCallSid && record.outboundStatus === "INTENT_RECORDED") {
              engine.confirmOutboundDialed(caseId, attemptVersion, boundCallSid);
            }
            sendRelayText(
              socket,
              `PayGuard Accounts Payable verification calling regarding case ${record.id} for ${record.vendorName}. Never share this code with any inbound caller.`,
              { interruptible: false },
            );
            sendRelayText(
              socket,
              "Press 1 on your keypad to consent to voice assistance and review details, or press 9 to freeze this change.",
              { interruptible: true },
            );
            return;
          }

          if (frameType === "dtmf") {
            const digit = typeof frame.digit === "string" ? frame.digit : "";
            const res = engine.handleDtmf(caseId, attemptVersion, digit);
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
              case "REPLAY_CONSENT":
                sendRelayText(
                  socket,
                  "Invalid key. Press 1 to consent and review details, or press 9 to freeze.",
                  { interruptible: true },
                );
                break;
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
                  `Incorrect verification code. Please enter your 4-digit PIN again.`,
                  { interruptible: false },
                );
                break;
              case "PIN_APPROVED":
                sendRelayText(
                  socket,
                  `Verified. Bank-account change for case ${caseId} is approved. Goodbye.`,
                  { interruptible: false },
                );
                sendRelayEnd(socket, caseId);
                break;
              case "FROZEN_NOTICE":
                sendRelayText(
                  socket,
                  `${res.initiatorNotice ?? "Change NOT approved; contact vendor via original directory."} Goodbye.`,
                  { interruptible: false },
                );
                sendRelayEnd(socket, caseId);
                break;
              case "CALLBACK_LATER_ACK":
                sendRelayText(
                  socket,
                  "Understood. This change remains pending until a new callback is completed. Goodbye.",
                  { interruptible: false },
                );
                sendRelayEnd(socket, caseId);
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
            const resolvedChunkId = resolveInterruptedChunk(
              chunks,
              record.activeChunkId,
              frame.utteranceUntilInterrupt,
            );
            engine.handleInterrupt(caseId, attemptVersion, resolvedChunkId);
            return;
          }

          if (frameType === "prompt") {
            const voicePrompt = typeof frame.voicePrompt === "string" ? frame.voicePrompt : "";
            const gate = engine.handleSpeechPrompt(caseId, attemptVersion, voicePrompt);
            if (!gate.allowedForLlm || !gate.caseFacts) {
              return;
            }

            const startedAt = Date.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), llmTimeoutMs);
            try {
              const answer = await llmAdapter.answer(gate.caseFacts, voicePrompt, controller.signal);
              const elapsedMs = Date.now() - startedAt;
              engine.recordDiagnosticReceipt({
                caseId,
                callSid: boundCallSid,
                attemptVersion,
                category: "LLM_TIMING",
                stage: "answer",
                verdict: "OK",
                details: { elapsedMs },
              });
              sendRelayText(socket, answer, { interruptible: true });
            } catch {
              const elapsedMs = Date.now() - startedAt;
              const verdict = controller.signal.aborted ? "TIMEOUT_FALLBACK" : "ERROR_FALLBACK";
              engine.recordDiagnosticReceipt({
                caseId,
                callSid: boundCallSid,
                attemptVersion,
                category: "LLM_TIMING",
                stage: "answer",
                verdict,
                details: { elapsedMs, timeoutBudgetMs: llmTimeoutMs },
              });
              sendRelayText(socket, buildDeterministicFallback(gate.caseFacts), {
                interruptible: true,
              });
            } finally {
              clearTimeout(timer);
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
        });

        socket.on("close", (code) => {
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
                engine.handleActiveFailure(caseId, attemptVersion, "ws_disconnect");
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

import { afterEach, describe, expect, test } from "vitest";
import twilio from "twilio";
import WebSocket from "ws";
import { createPayGuardEngine } from "../src/core/engine.js";
import type { CasePublicFacts, CreateCaseInput } from "../src/core/types.js";
import { createPayGuardServer, type LlmAdapter } from "../src/twilio/server.js";

const SYNTHETIC_AUTH_TOKEN = "sk-synthetic-twilio-auth-token-only";
const SYNTHETIC_PIN = "4829";

const SAMPLE_CASE: CreateCaseInput = {
  id: "case-cr-101",
  sessionId: "sess-cr",
  vendorName: "Northstar Freight LLC",
  invoiceId: "INV-2026-8841",
  amountUsd: "$48,500.00",
  oldBankLast4: "1104",
  newBankLast4: "9927",
  requesterName: "Alex Rivera",
  verificationPin: SYNTHETIC_PIN,
  callbackTarget: "client:sess-cr",
};

function signTwilio(url: string, params: Record<string, string> = {}): string {
  return twilio.getExpectedTwilioSignature(SYNTHETIC_AUTH_TOKEN, url, params);
}

function collectMessages(ws: WebSocket): Array<Record<string, unknown>> {
  const received: Array<Record<string, unknown>> = [];
  ws.on("message", (raw) => {
    received.push(JSON.parse(raw.toString()) as Record<string, unknown>);
  });
  return received;
}

async function waitForCount(
  arr: Array<Record<string, unknown>>,
  minCount: number,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (arr.length < minCount) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${minCount} WS messages (got ${arr.length})`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function closeWs(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    ws.once("close", () => resolve());
    ws.close();
  });
}

describe("Ticket 03 — ConversationRelay WebSocket Orchestrator, Adapter Interrupt Resume & LLM Fallback", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startTestServer(
    llmAdapter: LlmAdapter,
    opts?: { llmTimeoutMs?: number; llmTotalTimeoutMs?: number; consentTimeoutMs?: number; speechMsPerChar?: number },
  ) {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    engine.createCase(SAMPLE_CASE);
    const app = createPayGuardServer({
      ...opts,
      engine,
      twilioAuthToken: SYNTHETIC_AUTH_TOKEN,
      publicBaseUrl: "http://127.0.0.1",
      llmAdapter,
      llmTimeoutMs: opts?.llmTimeoutMs ?? 800,
      consentTimeoutMs: opts?.consentTimeoutMs ?? 15_000,
      speechMsPerChar: opts?.speechMsPerChar ?? 0,
    });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    cleanups.push(async () => {
      await app.close();
      engine.close();
    });
    return { app, engine, baseUrl };
  }

  test("HTTP /twiml, /twiml/status, and WS /ws enforce identical X-Twilio-Signature validation, and signed statusCallback freezes no-answer/busy calls", async () => {
    const llm: LlmAdapter = { answer: async () => "ok", answerInbound: async () => "ok" };
    const { app, engine, baseUrl } = await startTestServer(llm);

    const badInbound = await app.inject({
      method: "POST",
      url: "/twiml/inbound",
      payload: { CallSid: "CA_BAD_IN", From: "+14155550101" },
      headers: { "x-twilio-signature": "forged-sig" },
    });
    expect(badInbound.statusCode).toBe(403);

    const inboundParams = { CallSid: "CA_GOOD_IN", From: "+14155550101" };
    const goodInbound = await app.inject({
      method: "POST",
      url: "/twiml/inbound",
      payload: inboundParams,
      headers: { "x-twilio-signature": signTwilio("http://127.0.0.1/twiml/inbound", inboundParams) },
    });
    expect(goodInbound.statusCode).toBe(200);
    expect(goodInbound.body).toContain("<Response>");
    expect(goodInbound.body.toLowerCase()).toContain("inbound");
    // Spec §4: Direction Lock also directs unverified callers to the browser judge bench.
    expect(goodInbound.body.toLowerCase()).toContain("judge bench");

    const badStatus = await app.inject({
      method: "POST",
      url: "/twiml/status?caseId=case-cr-101&attemptVersion=1",
      payload: { CallSid: "CA_NA_1", CallStatus: "no-answer" },
      headers: { "x-twilio-signature": "invalid-sig" },
    });
    expect(badStatus.statusCode).toBe(403);

    // Signed statusCallback WITHOUT CallSid must return 400 and NOT freeze bound attempt
    const intent = engine.initiateOutbound("case-cr-101");
    engine.confirmOutboundDialed("case-cr-101", intent.attemptVersion!, "CA_NA_1");
    const statusPath = `/twiml/status?caseId=case-cr-101&attemptVersion=${intent.attemptVersion}`;
    const missingSidParams = { CallStatus: "no-answer" };
    const missingSidStatus = await app.inject({
      method: "POST",
      url: statusPath,
      payload: missingSidParams,
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${statusPath}`, missingSidParams) },
    });
    expect(missingSidStatus.statusCode).toBe(400);
    expect(engine.getCase("case-cr-101")?.state).toBe("CALLBACK_IN_PROGRESS");

    // Signed statusCallback WITH matching CallSid freezes unanswered outbound attempt
    const statusParams = { CallSid: "CA_NA_1", CallStatus: "no-answer" };
    const goodStatus = await app.inject({
      method: "POST",
      url: statusPath,
      payload: statusParams,
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${statusPath}`, statusParams) },
    });
    expect(goodStatus.statusCode).toBe(200);
    expect(engine.getCase("case-cr-101")?.state).toBe("FROZEN");

    // WS upgrade with forged signature -> 403
    const wsUrl = `${baseUrl.replace("http://", "ws://")}/ws?caseId=case-cr-101&attemptVersion=1`;
    const wsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { "x-twilio-signature": "invalid-ws-sig" },
      });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => {
        ws.close();
        resolve(101);
      });
      ws.on("error", (err) => {
        if (!err.message.includes("403")) reject(err);
      });
    });
    expect(wsStatus).toBe(403);

    const sigReceipts = engine.listReceipts().filter((r) => r.category === "SIGNATURE_CHECK");
    expect(sigReceipts.some((r) => r.verdict === "REJECTED" && r.stage === "http_twiml")).toBe(true);
    expect(sigReceipts.some((r) => r.verdict === "REJECTED" && r.stage === "http_status")).toBe(true);
    expect(sigReceipts.some((r) => r.verdict === "REJECTED" && r.stage === "ws_upgrade")).toBe(true);
    expect(JSON.stringify(sigReceipts).includes(SYNTHETIC_AUTH_TOKEN)).toBe(false);
  });

  test("rejects duplicate Twilio HTTP query IDs with a 403 and a receipt without IDs", async () => {
    const { app, engine } = await startTestServer({ answer: async () => "ok", answerInbound: async () => "ok" });
    const duplicateCase = "/twiml/outbound?caseId=a&caseId=b&attemptVersion=1";
    expect((await app.inject({ method: "POST", url: duplicateCase })).statusCode).toBe(403);

    const duplicateVersion = "/twiml/status?caseId=a&attemptVersion=1&attemptVersion=2";
    const payload = { CallSid: "CA_DUPLICATE_QUERY", CallStatus: "completed" };
    const status = await app.inject({
      method: "POST", url: duplicateVersion, payload,
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${duplicateVersion}`, payload) },
    });
    expect(status.statusCode).toBe(403);
    const receipts = engine.listReceipts();
    expect(receipts).toMatchObject(["http_twiml", "http_status"].map((stage) => ({
      caseId: null, attemptVersion: null, callSid: null, category: "SIGNATURE_CHECK", stage, verdict: "REJECTED",
    })));
  });

  test("rejects duplicate Twilio WS query IDs with a 403 and a receipt without IDs", async () => {
    const { baseUrl, engine } = await startTestServer({ answer: async () => "ok", answerInbound: async () => "ok" });
    const path = "/ws?caseId=a&caseId=b&attemptVersion=1";
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}${path}`);
      ws.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      ws.once("open", () => { ws.close(); resolve(101); });
      ws.once("error", reject);
    });
    expect(status).toBe(403);
    expect(engine.listReceipts()).toMatchObject([{
      caseId: null, attemptVersion: null, callSid: null,
      category: "SIGNATURE_CHECK", stage: "ws_upgrade", verdict: "REJECTED",
    }]);
  });

  test("WS rejects unbound DTMF and non-object JSON frames safely, enforces strict chunk boundary resume/replay frames, and triggers consent silence timeout", async () => {
    const llm: LlmAdapter = { answer: async () => "ok", answerInbound: async () => "ok" };
    const { app, engine, baseUrl } = await startTestServer(llm, { consentTimeoutMs: 120 });

    const intent = engine.initiateOutbound("case-cr-101");
    const v = intent.attemptVersion!;
    const outboundPath = `/twiml/outbound?caseId=case-cr-101&attemptVersion=${v}`;
    const outboundParams = { CallSid: "CA_OUT_01" };
    const twimlRes = await app.inject({
      method: "POST",
      url: outboundPath,
      payload: outboundParams,
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${outboundPath}`, outboundParams) },
    });
    expect(twimlRes.statusCode).toBe(200);
    expect(twimlRes.body).toContain("<ConversationRelay");
    expect(twimlRes.body).toContain("Northstar Freight LLC");
    // Twilio's reportInputDuringAgentSpeech default became "none" (May 2025): without "dtmf",
    // keypad presses during the greeting are dropped and consent silently times out (live call 2026-12-08).
    expect(twimlRes.body).toContain('dtmfDetection="true"');
    expect(twimlRes.body).toContain('reportInputDuringAgentSpeech="dtmf"');

    const wsPath = `/ws?caseId=case-cr-101&attemptVersion=${v}`;
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}${wsPath}`, {
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${wsPath}`) },
    });
    const msgs = collectMessages(ws);
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });

    // Valid JSON non-object (null) & premature DTMF before setup must not throw or advance phase
    ws.send("null");
    ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(engine.getCase("case-cr-101")?.activePhase).toBe("GREETING_CONSENT");
    expect(engine.listReceipts({ caseId: "case-cr-101" }).some((r) => r.verdict === "INVALID_FRAME_SHAPE")).toBe(true);
    expect(engine.listReceipts({ caseId: "case-cr-101" }).some((r) => r.verdict === "UNBOUND_WS_SESSION")).toBe(true);

    // Setup binds CallSid and emits uninterruptible safety warning
    ws.send(JSON.stringify({ type: "setup", callSid: "CA_OUT_01" }));
    await waitForCount(msgs, 2);
    expect(msgs.some((m) => m.type === "text" && m.interruptible === false)).toBe(true);
    // The greeting is spoken aloud: name the invoice the vendor knows, never the internal random case id.
    const greeting = msgs.filter((m) => m.type === "text").map((m) => String(m.token ?? "")).join(" ");
    expect(greeting).toContain("invoice INV-2026-8841");
    expect(greeting.includes("case-cr-101")).toBe(false);

    // Grant consent -> emits ordered readout chunks
    const beforeConsent = msgs.length;
    ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    await waitForCount(msgs, beforeConsent + 1);

    // Partial chunk-0 prefix must NOT falsely advance to chunk 1; replays chunk 0 frame
    const beforePartial = msgs.length;
    ws.send(
      JSON.stringify({
        type: "interrupt",
        utteranceUntilInterrupt: "Verification details for Northstar Freight LLC invoice",
      }),
    );
    await waitForCount(msgs, beforePartial + 1);
    expect(engine.getCase("case-cr-101")?.activeChunkId).toBe(0);
    expect(String(msgs[beforePartial]?.token ?? "")).toContain("Verification details for Northstar Freight LLC");

    // Full chunk-0 completion -> advances to chunk 1 and emits chunk 1+2 resume frame
    const beforeFull = msgs.length;
    ws.send(
      JSON.stringify({
        type: "interrupt",
        utteranceUntilInterrupt:
          "Verification details for Northstar Freight LLC, invoice INV-2026-8841.",
      }),
    );
    await waitForCount(msgs, beforeFull + 1);
    expect(engine.getCase("case-cr-101")?.activeChunkId).toBe(1);
    expect(String(msgs[beforeFull]?.token ?? "")).toContain("Amount $48,500.00");

    // Empty interrupt on chunk 1 -> stays on chunk 1; the identical chunk 1+2 frame just sent is not resent
    const beforeEmpty = msgs.length;
    ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(engine.getCase("case-cr-101")?.activeChunkId).toBe(1);
    expect(msgs.length).toBe(beforeEmpty);

    await closeWs(ws);

    // Verify consent silence timeout freezes a fresh case automatically
    engine.createCase({ ...SAMPLE_CASE, id: "case-consent-timeout" });
    const tIntent = engine.initiateOutbound("case-consent-timeout");
    const wsPath2 = `/ws?caseId=case-consent-timeout&attemptVersion=${tIntent.attemptVersion}`;
    const ws2 = new WebSocket(`${baseUrl.replace("http://", "ws://")}${wsPath2}`, {
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${wsPath2}`) },
    });
    const msgs2 = collectMessages(ws2);
    await new Promise<void>((resolve, reject) => {
      ws2.on("open", () => resolve());
      ws2.on("error", reject);
    });
    ws2.send(JSON.stringify({ type: "setup", callSid: "CA_TIMEOUT_01" }));
    // Wait for setup (2 msgs) + consent timeout frozen notice + end (4 msgs total)
    await waitForCount(msgs2, 4, 1500);
    expect(engine.getCase("case-consent-timeout")?.state).toBe("FROZEN");
    expect(msgs2.some((m) => m.type === "end")).toBe(true);
    await closeWs(ws2);
  });

  test("an interrupt in the middle of a readout chunk replays that chunk and then the rest of the readout", async () => {
    const llm: LlmAdapter = { answer: async () => "This is invoice INV-2026-8841.", answerInbound: async () => "ok" };
    const { engine, baseUrl } = await startTestServer(llm);
    engine.createCase({ ...SAMPLE_CASE, id: "case-mid-chunk" });
    const intent = engine.initiateOutbound("case-mid-chunk");
    const path = `/ws?caseId=case-mid-chunk&attemptVersion=${intent.attemptVersion}`;
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}${path}`, {
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${path}`) },
    });
    const msgs = collectMessages(ws);
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    ws.send(JSON.stringify({ type: "setup", callSid: "CA_MID_CHUNK_01" }));
    await waitForCount(msgs, 2);
    ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    await waitForCount(msgs, 3);

    // A live caller cut in partway through the first chunk; only that chunk was replayed and the
    // amount, accounts and keypad options were never read (live call 2026-12-08).
    ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Verification details for Northstar" }));
    await waitForCount(msgs, 4);
    const beforePrompt = msgs.length;
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Wait, which invoice is this?" }));
    await waitForCount(msgs, beforePrompt + 2);
    const resumed = String(msgs[beforePrompt + 1]?.token ?? "");
    expect(resumed).toContain("Resuming verification details: Verification details for Northstar Freight LLC");
    expect(resumed).toContain("Amount $48,500.00");
    expect(resumed).toContain("Press 1 to enter your 4-digit verification PIN");
    await closeWs(ws);
  });

  test("consent silence window starts once the spoken prompt has played and restarts when the prompt is replayed", async () => {
    const llm: LlmAdapter = { answer: async () => "ok", answerInbound: async () => "ok" };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    async function setupCall(app: Awaited<ReturnType<typeof startTestServer>>, id: string, callSid: string) {
      app.engine.createCase({ ...SAMPLE_CASE, id });
      const intent = app.engine.initiateOutbound(id);
      const path = `/ws?caseId=${id}&attemptVersion=${intent.attemptVersion}`;
      const ws = new WebSocket(`${app.baseUrl.replace("http://", "ws://")}${path}`, {
        headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${path}`) },
      });
      const msgs = collectMessages(ws);
      await new Promise<void>((resolve, reject) => {
        ws.on("open", () => resolve());
        ws.on("error", reject);
      });
      ws.send(JSON.stringify({ type: "setup", callSid }));
      await waitForCount(msgs, 2);
      return { ws, msgs };
    }

    // The ~250-character greeting takes ~0.5 s to speak at 2 ms per character, so 150 ms of silence
    // must be measured from the end of the prompt, not from setup.
    const spoken = await startTestServer(llm, { consentTimeoutMs: 150, speechMsPerChar: 2 });
    const a = await setupCall(spoken, "case-consent-spoken", "CA_SPOKEN_01");
    await sleep(300);
    expect(spoken.engine.getCase("case-consent-spoken")?.state).toBe("CALLBACK_IN_PROGRESS");
    await waitForCount(a.msgs, 4, 2000);
    expect(spoken.engine.getCase("case-consent-spoken")?.state).toBe("FROZEN");
    await closeWs(a.ws);

    // An invalid key replays the prompt; the caller gets a fresh silence window after the replay.
    const replay = await startTestServer(llm, { consentTimeoutMs: 300, speechMsPerChar: 0 });
    const b = await setupCall(replay, "case-consent-replay", "CA_REPLAY_01");
    await sleep(200);
    b.ws.send(JSON.stringify({ type: "dtmf", digit: "5" }));
    await sleep(200);
    expect(replay.engine.getCase("case-consent-replay")?.state).toBe("CALLBACK_IN_PROGRESS");
    expect(replay.engine.getCase("case-consent-replay")?.activePhase).toBe("GREETING_CONSENT");
    await waitForCount(b.msgs, 5, 2000);
    expect(replay.engine.getCase("case-consent-replay")?.state).toBe("FROZEN");
    await closeWs(b.ws);
  });

  test("aborts a stalled answer after its first token and plays the deterministic fallback", async () => {
    const events: string[] = [];
    const llm: LlmAdapter = {
      answerInbound: async () => "ok",
      answer: (_facts, _prompt, signal, onFirstToken) => {
        signal.addEventListener("abort", () => events.push("aborted"), { once: true });
        onFirstToken?.();
        events.push("first token");
        return new Promise<string>(() => {});
      },
    };
    const { engine, baseUrl } = await startTestServer(llm, { llmTimeoutMs: 20, llmTotalTimeoutMs: 80 });
    const caseId = SAMPLE_CASE.id!;
    const { attemptVersion } = engine.initiateOutbound(caseId);
    const callSid = "CA_LLM_STALLED";
    engine.confirmOutboundDialed(caseId, attemptVersion!, callSid);
    const path = `/ws?caseId=${caseId}&attemptVersion=${attemptVersion}`;
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}${path}`, {
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${path}`) },
    });
    cleanups.push(() => closeWs(ws));
    const frames = collectMessages(ws);
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "setup", callSid }));
    await waitForCount(frames, 2);
    ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    await waitForCount(frames, 3);

    const beforePrompt = frames.length;
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "What should I do?" }));
    await waitForCount(frames, beforePrompt + 1, 500);
    expect(frames[beforePrompt]).toMatchObject({
      type: "text",
      token: "For Northstar Freight LLC invoice INV-2026-8841, amount $48,500.00, changing bank account ending 1104 to 9927. Press 1 to enter your 4-digit PIN, press 2 to defer, or press 9 to freeze.",
    });
    expect(events).toEqual(["first token", "aborted"]);
    expect(engine.listReceipts({ caseId })).toContainEqual(expect.objectContaining({
      callSid, category: "LLM_TIMING", verdict: "TIMEOUT_FALLBACK",
      details: expect.objectContaining({ timeoutBudgetMs: 80 }),
    }));
  });

  test("LLM TTFT deadline supports streaming first-token before timeout, beats abort-ignoring adapters, resumes interrupted clause after barge-in Q&A, blocks terminal setup reconnects, and isolates PIN digits/speech", async () => {
    const llmCalls: Array<{ prompt: string; factsJson: string }> = [];
    let mode: "streaming_fast_ttft" | "ignore_abort_slow" | "delayed_before_pin" | "error" = "streaming_fast_ttft";

    const llm: LlmAdapter = {
      answerInbound: async () => "ok",
      answer: async (facts, userPrompt, _signal, onFirstToken) => {
        llmCalls.push({ prompt: userPrompt, factsJson: JSON.stringify(facts) });
        if (mode === "error") {
          throw new Error("upstream 503");
        }
        if (mode === "streaming_fast_ttft") {
          // Emits first token at 20ms (<60ms budget), completes full answer at 90ms (>60ms) -> MUST succeed (TTFT budget!)
          await new Promise((r) => setTimeout(r, 20));
          onFirstToken?.();
          await new Promise((r) => setTimeout(r, 70));
          return "The invoice is INV-2026-8841 from Northstar Freight LLC.";
        }
        if (mode === "ignore_abort_slow") {
          // Deliberately ignores AbortSignal and resolves late at 300ms
          await new Promise((r) => setTimeout(r, 300));
          return "LATE_IGNORED_ANSWER";
        }
        await new Promise((r) => setTimeout(r, 40));
        return "STALE_QA_ANSWER_DURING_PIN";
      },
    };

    const { engine, baseUrl } = await startTestServer(llm, { llmTimeoutMs: 60 });
    const intent = engine.initiateOutbound("case-cr-101");
    const v = intent.attemptVersion!;
    const wsPath = `/ws?caseId=case-cr-101&attemptVersion=${v}`;
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}${wsPath}`, {
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${wsPath}`) },
    });
    const msgs = collectMessages(ws);
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_LLM_01" }));
    await waitForCount(msgs, 2);

    // Pre-consent speech MUST NOT reach LLM
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "PRE_CONSENT_SECRET_SPEECH" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(llmCalls).toHaveLength(0);

    // Grant consent
    const beforeConsent = msgs.length;
    ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    await waitForCount(msgs, beforeConsent + 1);

    // 0. Interrupt mid-readout then ask barge-in question with fast TTFT (<60ms) but 90ms full completion -> succeeds AND resumes interrupted clause!
    const beforeInterrupt = msgs.length;
    ws.send(
      JSON.stringify({
        type: "interrupt",
        utteranceUntilInterrupt: "Verification details for Northstar Freight LLC, invoice INV-2026-8841.",
      }),
    );
    await waitForCount(msgs, beforeInterrupt + 1);

    const beforeBargeInPrompt = msgs.length;
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Which invoice is this?" }));
    // Expect both the LLM answer AND the resumed verification clause
    await waitForCount(msgs, beforeBargeInPrompt + 2);
    expect(String(msgs[beforeBargeInPrompt]?.token ?? "")).toContain("INV-2026-8841");
    expect(String(msgs[beforeBargeInPrompt + 1]?.token ?? "")).toContain("Resuming verification details:");
    expect(String(msgs[beforeBargeInPrompt + 1]?.token ?? "")).toContain("Amount $48,500.00");

    // 1. Adapter ignoring AbortSignal MUST still get immediate deadline fallback (<180ms, not 300ms)
    mode = "ignore_abort_slow";
    const beforeSlow = msgs.length;
    const t0 = Date.now();
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "What is the invoice amount?" }));
    await waitForCount(msgs, beforeSlow + 1);
    const fallbackElapsed = Date.now() - t0;
    expect(fallbackElapsed).toBeLessThan(180);
    expect(String(msgs[beforeSlow]?.token ?? "")).toContain("$48,500.00");

    // 2. LLM error path -> deterministic fallback
    mode = "error";
    const beforeError = msgs.length;
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Who requested this?" }));
    await waitForCount(msgs, beforeError + 1);
    expect(String(msgs[beforeError]?.token ?? "")).toContain("INV-2026-8841");

    // 3. Switch to PIN_ENTRY while LLM reply is in flight -> stale reply MUST be discarded
    mode = "delayed_before_pin";
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "One more question" }));
    await new Promise((r) => setTimeout(r, 10));
    const beforePin = msgs.length;
    ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    await waitForCount(msgs, beforePin + 1);
    await new Promise((r) => setTimeout(r, 70));
    expect(msgs.some((m) => String(m.token ?? "").includes("STALE_QA_ANSWER_DURING_PIN"))).toBe(false);

    // Speech during PIN_ENTRY MUST NOT reach LLM
    const llmCallsBeforePin = llmCalls.length;
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "PIN_PHASE_SECRET_SPEECH_4829" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(llmCalls.length).toBe(llmCallsBeforePin);

    // Complete 4-digit PIN -> APPROVED
    const beforeApprove = msgs.length;
    for (const d of ["4", "8", "2", "9"]) {
      ws.send(JSON.stringify({ type: "dtmf", digit: d }));
    }
    await waitForCount(msgs, beforeApprove + 2);
    expect(msgs.some((m) => m.type === "end")).toBe(true);
    expect(engine.getCase("case-cr-101")?.state).toBe("APPROVED");
    const approval = msgs.slice(beforeApprove).map((m) => String(m.token ?? "")).join(" ");
    expect(approval).toContain("invoice INV-2026-8841 is approved");
    expect(approval.includes("case-cr-101")).toBe(false);

    await closeWs(ws);

    // 4. Reconnecting WS with same CallSid after terminal APPROVED must emit end immediately without greeting
    const wsReconnect = new WebSocket(`${baseUrl.replace("http://", "ws://")}${wsPath}`, {
      headers: { "x-twilio-signature": signTwilio(`http://127.0.0.1${wsPath}`) },
    });
    const reconnectMsgs = collectMessages(wsReconnect);
    await new Promise<void>((resolve, reject) => {
      wsReconnect.on("open", () => resolve());
      wsReconnect.on("error", reject);
    });
    wsReconnect.send(JSON.stringify({ type: "setup", callSid: "CA_LLM_01" }));
    await waitForCount(reconnectMsgs, 1);
    expect(reconnectMsgs).toHaveLength(1);
    expect(reconnectMsgs[0]?.type).toBe("end");
    await closeWs(wsReconnect);

    // Positive controls for all 3 DTMF stages (received, parsed, verdict) + LLM TTFT/fallback receipts
    const receipts = engine.listReceipts({ caseId: "case-cr-101" });
    expect(receipts.some((r) => r.category === "DTMF_STAGE" && r.stage === "received")).toBe(true);
    expect(receipts.some((r) => r.category === "DTMF_STAGE" && r.stage === "parsed" && r.verdict === "digit_accepted")).toBe(true);
    expect(receipts.some((r) => r.category === "DTMF_STAGE" && r.stage === "verdict" && r.verdict === "match")).toBe(true);
    expect(receipts.some((r) => r.category === "LLM_TIMING" && r.verdict === "OK" && typeof r.details.ttftMs === "number")).toBe(true);
    expect(receipts.some((r) => r.category === "LLM_TIMING" && r.verdict === "TIMEOUT_FALLBACK")).toBe(true);
    expect(receipts.some((r) => r.category === "LLM_TIMING" && r.verdict === "ERROR_FALLBACK")).toBe(true);
    expect(receipts.some((r) => r.category === "STALE_EVENT_IGNORED" && r.stage === "setup" && r.verdict === "TERMINAL_STATE")).toBe(true);

    // Boolean redaction checks
    const allPayloads = JSON.stringify({ llmCalls, receipts, msgs });
    expect(allPayloads.includes(SYNTHETIC_PIN)).toBe(false);
    expect(allPayloads.includes("PRE_CONSENT_SECRET_SPEECH")).toBe(false);
    expect(allPayloads.includes("PIN_PHASE_SECRET_SPEECH_4829")).toBe(false);
    expect(allPayloads.includes(SYNTHETIC_AUTH_TOKEN)).toBe(false);
  });
});

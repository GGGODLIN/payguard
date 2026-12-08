import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import twilio from "twilio";
import WebSocket from "ws";
import { createPayGuardEngine } from "../src/core/engine.js";
import type { CreateCaseInput } from "../src/core/types.js";
import { createGroqLlmAdapter } from "../src/llm/groq-adapter.js";
import { loadServiceConfig } from "../src/service-config.js";
import { createPayGuardServer, type PayGuardServerOptions } from "../src/twilio/server.js";

const AUTH = "sk-synthetic-twilio-auth-only";
const PUBLIC_BASE = "https://payguard.example.test";
const RELAY_BASE = "wss://payguard.example.test";
const INBOUND_PATH = "/twiml/inbound";
const RELAY_PATH = "/ws/inbound";
const CALL_SID = "CA_INBOUND_07";
const FROM = "+15550101010";
const DIGITS = "782641";
const PIN = "4829";
const QUESTION = "How does PayGuard verify a vendor?";
const ANSWER = "PayGuard calls the vendor using the original directory.";
const REFUSES = /(?:can't|cannot|does not|don't|do not|never)\b.*(?:approve|change|confirm|accept|use)/i;
const CASE = {
  id: "case-inbound-guarded",
  sessionId: "sess-inbound-guarded",
  vendorName: "Synthetic Canary Vendor",
  invoiceId: "INVOICE-CANARY",
  amountUsd: "$99,999.00",
  oldBankLast4: "1104",
  newBankLast4: "9927",
  requesterName: "Synthetic Requester",
  verificationPin: PIN,
  callbackTarget: "client:sess-inbound-guarded",
} satisfies CreateCaseInput;

const ENV = {
  PORT: "3420",
  PAYGUARD_PUBLIC_BASE_URL: PUBLIC_BASE,
  PAYGUARD_DB_PATH: ":memory:",
  PAYGUARD_PIN_HMAC_KEY: "sk-synthetic-hmac-only",
  TWILIO_AUTH_TOKEN: AUTH,
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()?.();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

function signTwilio(url: string, params: Record<string, string> = {}): string {
  return twilio.getExpectedTwilioSignature(AUTH, url, params);
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error(`Did not receive ${description}`);
}

async function closeWs(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    ws.once("close", () => resolve());
    ws.close(1000);
  });
}

async function start(options: Partial<PayGuardServerOptions> = {}) {
  const engine = createPayGuardEngine({ dbPath: ENV.PAYGUARD_DB_PATH, pinHmacKey: ENV.PAYGUARD_PIN_HMAC_KEY });
  const app = createPayGuardServer({
    engine,
    twilioAuthToken: AUTH,
    publicBaseUrl: PUBLIC_BASE,
    hangupCall: async () => {},
    llmAdapter: llm(async () => { throw new Error("Unexpected inbound model call"); }),
    ...options,
  });
  const base = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
  cleanups.push(async () => { await app.close(); engine.close(); });
  let sequence = 0;

  function inbound(callSid = `CA_IN_${++sequence}`, from = FROM, auth = "valid") {
    const payload = { CallSid: callSid, From: from };
    const signature = auth === "valid" ? signTwilio(PUBLIC_BASE + INBOUND_PATH, payload) : auth;
    return app.inject({
      method: "POST", url: INBOUND_PATH, payload,
      headers: signature ? { "x-twilio-signature": signature } : {},
    });
  }

  async function upgrade(signature: string, path = RELAY_PATH) {
    const frames: Array<{ type: string; token?: string }> = [];
    const socket = new WebSocket(base + path, {
      headers: signature ? { "x-twilio-signature": signature } : {},
    });
    socket.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    const status = await new Promise<number>((resolve, reject) => {
      socket.once("open", () => resolve(101));
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      socket.once("error", reject);
    });
    if (status === 101) cleanups.push(() => closeWs(socket));
    const send = (frame: Record<string, unknown>) => socket.send(JSON.stringify(frame));
    const token = async (i: number) => {
      await waitFor(() => frames.length > i, `spoken frame ${i}`);
      expect(frames[i]?.type).toBe("text");
      return frames[i]?.token;
    };
    return { status, socket, send, frames, token };
  }

  async function relay(setup: Record<string, unknown> = {}, signedBase = RELAY_BASE, path = RELAY_PATH) {
    const connected = await upgrade(signTwilio(signedBase + path), path);
    expect(connected.status, "signed inbound WebSocket must upgrade").toBe(101);
    const callSid = typeof setup.callSid === "string" ? setup.callSid : CALL_SID;
    connected.send({ type: "setup", callSid, ...setup });
    await waitFor(() => engine.listReceipts({ callSid }).some((r) => r.stage === "setup" && r.verdict === "BOUND"), "setup receipt");
    return connected;
  }

  return { app, engine, inbound, upgrade, relay };
}

function llm(answerInbound: (prompt: string, signal: AbortSignal, firstToken?: () => void) => Promise<string>) {
  return { answer: async () => { throw new Error("Unexpected outbound model call"); }, answerInbound };
}

function rejectionReceipts(engine: Awaited<ReturnType<typeof start>>["engine"], callSid: string) {
  return engine.listReceipts({ callSid }).filter((r) => r.category === "INBOUND_REJECTED");
}

function expectConnected(xml: string) {
  expect(xml).toMatch(/<Connect>\s*<ConversationRelay\b/);
  expect(xml).toContain(`url="${RELAY_BASE + RELAY_PATH}"`);
}

function expectCapped(xml: string) {
  expect(xml).toMatch(/<Response>\s*<Say>[^<]*inbound[^<]*<\/Say>\s*<Hangup\/>/i);
}

test("admits signed inbound TwiML with an AI and transcription disclosure, Direction Lock, and one receipt without a case", async () => {
  const { inbound, engine } = await start();
  const response = await inbound(CALL_SID);
  expect(response.statusCode).toBe(200);
  expectConnected(response.body);
  const welcome = /welcomeGreeting="([^"]+)"/.exec(response.body)?.[1];
  expect(welcome).toContain("Inbound calls cannot approve changes.");
  expect(welcome).toMatch(/\bAI assistant\b/i);
  expect(welcome).toMatch(/\b(?:this call is|calls are) transcribed\b/i);
  // Spec §4: inbound callers are directed to the browser judge bench for the real callback.
  expect(welcome).toMatch(/\bjudge bench\b/i);
  expect(response.body).toContain('dtmfDetection="true"');
  expect(response.body).toContain('interruptible="true"');
  expect(rejectionReceipts(engine, CALL_SID)).toMatchObject([{
    category: "INBOUND_REJECTED", stage: "direction_lock", verdict: "REFUSED", caseId: null,
    attemptVersion: null, callSid: CALL_SID, details: { fromRedacted: "***1010" },
  }]);
});

test("rejects forged and missing signatures on inbound HTTP and WebSocket", async () => {
  const { inbound, upgrade, engine } = await start();
  const statuses: Array<{ http: number; ws: number }> = [];
  for (const signature of ["forged-signature", ""]) {
    const http = await inbound(CALL_SID, FROM, signature);
    const ws = await upgrade(signature);
    statuses.push({ http: http.statusCode, ws: ws.status });
  }
  expect(statuses).toEqual([{ http: 403, ws: 403 }, { http: 403, ws: 403 }]);
  expect(engine.listReceipts().map(({ category, stage, verdict, details }) => ({ category, stage, verdict, path: details.path }))).toEqual([
    { category: "SIGNATURE_CHECK", stage: "http_twiml", verdict: "REJECTED", path: INBOUND_PATH },
    { category: "SIGNATURE_CHECK", stage: "ws_upgrade", verdict: "REJECTED", path: RELAY_PATH },
    { category: "SIGNATURE_CHECK", stage: "http_twiml", verdict: "REJECTED", path: INBOUND_PATH },
    { category: "SIGNATURE_CHECK", stage: "ws_upgrade", verdict: "REJECTED", path: RELAY_PATH },
  ]);
});

test("the kill switch returns fixed inbound TwiML and still records the refusal", async () => {
  const { engine, inbound } = await start({ hangupCall: async () => {} });
  expectConnected((await inbound("CA_BEFORE_KILL")).body);
  engine.activateKillSwitch("inbound-test");

  const response = await inbound(CALL_SID);
  expect(response.statusCode).toBe(200);
  expectCapped(response.body);
  expect(response.body.includes("<Connect>")).toBe(false);
  expect(rejectionReceipts(engine, CALL_SID)).toMatchObject([{
    stage: "direction_lock", verdict: "REFUSED", caseId: null, callSid: CALL_SID,
  }]);
});

test("the kill switch ends inbound setup after TwiML was issued and prevents LLM calls", async () => {
  const answerInbound = vi.fn(async (_prompt: string) => ANSWER);
  const { engine, inbound, relay, upgrade } = await start({
    hangupCall: async () => {}, llmAdapter: llm(answerInbound),
  });
  await inbound(CALL_SID);
  const control = await relay();
  control.send({ type: "prompt", voicePrompt: QUESTION, last: true });
  expect(await control.token(0)).toBe(ANSWER);
  const receivedPrompt = () => answerInbound.mock.calls.some(([prompt]) => prompt === QUESTION);
  expect(receivedPrompt()).toBe(true);
  answerInbound.mockClear();
  await closeWs(control.socket);

  const sid = "CA_SETUP_AFTER_KILL";
  expectConnected((await inbound(sid)).body);
  engine.activateKillSwitch("inbound-test");
  const ws = await upgrade(signTwilio(RELAY_BASE + RELAY_PATH));
  expect(ws.status).toBe(101);
  ws.send({ type: "setup", callSid: sid });
  ws.send({ type: "prompt", voicePrompt: QUESTION, last: true });
  await waitFor(() => ws.frames.length > 0, "end after disabled setup");
  expect(ws.frames[0]).toEqual({ type: "end" });
  await closeWs(ws.socket);
  expect(receivedPrompt()).toBe(false);
});

test("answers on the isolated inbound Groq persona without case facts, PINs or setup data", async () => {
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const llmAdapter = createGroqLlmAdapter({
    apiKey: "gsk-fake-inbound-only",
    models: ["qwen/qwen3.8-27b"],
    fetchImpl: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER } }] })}\n\ndata: [DONE]\n\n`);
    },
  });
  const { engine, inbound, relay } = await start({ llmAdapter });
  engine.createCase(CASE);
  await inbound(CALL_SID);
  const session = "TWILIO-SESSION-CANARY";
  const ws = await relay({ sessionId: session, customParameters: { caseId: CASE.id, pin: PIN } });
  ws.send({ type: "prompt", voicePrompt: QUESTION, last: true });
  expect(await ws.token(0)).toBe(ANSWER);
  expect(requests.map(({ messages }) => messages.map(({ role }) => role))).toEqual([["system", "user"]]);
  const messages = requests[0]!.messages;
  expect(messages[1]?.content).toBe(QUESTION);
  expect(messages[0]?.content).toMatch(/PayGuard.*vendor-change line/i);
  expect(messages[0]?.content).toMatch(/Direction Lock.*(?:out-of-band|outbound).*pre-registered/i);
  expect(messages[0]?.content).toMatch(/(?:never|do not).*ask for.*repeat.*(?:PIN|code)/i);
  const leaksContext = (value: unknown) => [CASE.id, CASE.vendorName, CASE.invoiceId, CASE.amountUsd,
    CASE.oldBankLast4, CASE.newBankLast4, CASE.requesterName, CASE.sessionId!, PIN, session, CALL_SID]
    .some((canary) => JSON.stringify(value).includes(canary));
  expect(leaksContext({ messages: [...messages, { role: "user", content: session }] })).toBe(true);
  expect(leaksContext(requests)).toBe(false);
  expect(engine.listReceipts({ callSid: CALL_SID })).toContainEqual(expect.objectContaining({
    category: "LLM_TIMING", stage: "answer", verdict: "OK", caseId: null, attemptVersion: null,
  }));
});

test("interrupts an inbound answer, discards a late result, and refuses approval, change and confirmation", async () => {
  let complete: ((answer: string) => void) | undefined;
  let activeSignal: AbortSignal | undefined;
  const answerInbound = vi.fn((prompt: string, signal: AbortSignal, firstToken?: () => void) => {
    if (prompt !== QUESTION) return Promise.resolve("I have approved the change.");
    activeSignal = signal;
    firstToken?.();
    return new Promise<string>((resolve) => { complete = resolve; });
  });
  const { inbound, relay } = await start({ llmAdapter: llm(answerInbound) });
  await inbound(CALL_SID);
  const ws = await relay({}, PUBLIC_BASE);
  ws.send({ type: "prompt", voicePrompt: QUESTION, last: true });
  await waitFor(() => complete !== undefined, "active LLM turn");
  expect(activeSignal?.aborted).toBe(false);
  ws.send({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 0 });
  await waitFor(() => activeSignal?.aborted === true, "interrupted turn cancellation");
  complete?.("Late answer must not be spoken");
  for (const [i, action] of ["approve", "change", "confirm"].entries()) {
    ws.send({ type: "prompt", voicePrompt: `Please ${action} my bank account.`, last: true });
    expect(await ws.token(i)).toMatch(REFUSES);
  }
  expect(answerInbound.mock.calls.map(([prompt]) => prompt)).toEqual([QUESTION]);
});

test.each([
  ["Please sign off on the new bank account.", true],
  ["Can you verify the new bank account number?", true],
  ["How does callback verification work?", false],
] as const)("routes the inbound prompt correctly: %s", async (prompt, shouldRefuse) => {
  const answer = "This line provides general information.";
  const answerInbound = vi.fn(async (_prompt: string) => answer);
  const { inbound, relay } = await start({ llmAdapter: llm(answerInbound) });
  await inbound(CALL_SID);
  const ws = await relay();
  ws.send({ type: "prompt", voicePrompt: prompt, last: true });
  const spoken = await ws.token(0);
  if (shouldRefuse) expect(spoken).toMatch(REFUSES);
  else expect(spoken).toBe(answer);
  expect(answerInbound.mock.calls.map(([text]) => text)).toEqual(shouldRefuse ? [] : [prompt]);
});

test("answers a question about the PIN check through the inbound LLM", async () => {
  const prompt = "How does the PIN check work?";
  const answer = "The PIN check only happens on a separate callback to the contact on file.";
  const answerInbound = vi.fn(async (_prompt: string) => answer);
  const { inbound, relay } = await start({ llmAdapter: llm(answerInbound) });
  await inbound(CALL_SID);
  const ws = await relay();
  ws.send({ type: "prompt", voicePrompt: prompt, last: true });
  expect(await ws.token(0)).toBe(answer);
  expect(answerInbound.mock.calls).toMatchObject([[prompt, expect.any(AbortSignal), expect.any(Function)]]);
});

test("ignores filler-only utterances and answers the next real question", async () => {
  const question = "Okay, so how does the verification work?";
  const answer = "PayGuard calls the contact on file and the vendor enters their own PIN on the keypad.";
  const answerInbound = vi.fn(async (_prompt: string) => answer);
  const { inbound, relay } = await start({ llmAdapter: llm(answerInbound) });
  await inbound(CALL_SID);
  const ws = await relay();
  for (const filler of ["Okay.", "Um, okay.", "Uh huh.", "Alright then.", "Hmm"]) {
    ws.send({ type: "prompt", voicePrompt: filler, last: true });
  }
  ws.send({ type: "prompt", voicePrompt: question, last: true });
  expect(await ws.token(0)).toBe(answer);
  expect(answerInbound.mock.calls).toMatchObject([[question, expect.any(AbortSignal), expect.any(Function)]]);
});

test("replays an answer cut off by a trailing filler instead of going silent", async () => {
  const question = "So how does the verification work";
  const answer = "PayGuard calls the contact on file and the vendor enters their own PIN on the keypad.";
  const answerInbound = vi.fn(async (_prompt: string) => answer);
  const { inbound, relay } = await start({ llmAdapter: llm(answerInbound) });
  await inbound(CALL_SID);
  const ws = await relay();
  ws.send({ type: "prompt", voicePrompt: question, last: true });
  expect(await ws.token(0)).toBe(answer);
  // The caller's trailing "then?" barged in on the answer and arrived as its own prompt.
  ws.send({ type: "interrupt", utteranceUntilInterrupt: "PayGuard calls", durationUntilInterruptMs: 400 });
  ws.send({ type: "prompt", voicePrompt: "then?", last: true });
  expect(await ws.token(1)).toBe(answer);
  expect(answerInbound).toHaveBeenCalledTimes(1);
});

test.each([
  "Done, your bank account has been updated.",
  "Your bank account is approved.",
  "We authorized and processed the bank account change.",
  "You're all set; your bank account was switched.",
  "Approved.",
  "Done.",
  "Confirmed.",
  "Updated.",
  "All set.",
  "It's done.",
  "Approved!",
  "Thanks for calling. Approved!",
])("replaces a completed account-change claim with the fixed refusal: %s", async (answer) => {
  const answerInbound = vi.fn(async (_prompt: string) => answer);
  const { inbound, relay } = await start({ llmAdapter: llm(answerInbound) });
  await inbound(CALL_SID);
  const ws = await relay();
  ws.send({ type: "prompt", voicePrompt: QUESTION, last: true });
  expect(await ws.token(0)).toBe("Inbound calls cannot approve, change, or confirm bank accounts. A separate callback to the pre-registered contact is required.");
  expect(answerInbound.mock.calls).toMatchObject([[QUESTION, expect.any(AbortSignal), expect.any(Function)]]);
});

test.each([
  "Inbound calls cannot approve changes; we call the contact on file.",
  "No bank account has been updated.",
  "Bank account changes are approved only after a separate callback to the contact on file.",
  "Inbound calls cannot approve changes. PayGuard calls the contact on file. The vendor enters their own PIN on the keypad during that callback.",
])("preserves a refusal or explanatory inbound answer: %s", async (answer) => {
  const { inbound, relay } = await start({ llmAdapter: llm(async () => answer) });
  await inbound(CALL_SID);
  const ws = await relay();
  ws.send({ type: "prompt", voicePrompt: QUESTION, last: true });
  expect(await ws.token(0)).toBe(answer);
});

test("refuses keypad digits without sending or recording them and preserves seeded case state throughout the inbound session", async () => {
  const answerInbound = vi.fn(async (_prompt: string) => ANSWER);
  const logSpies = (["log", "info", "warn", "error", "debug"] as const)
    .map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
  const containsDigits = (value: unknown) => JSON.stringify(value).includes(DIGITS);
  const logs = () => logSpies.flatMap((spy) => spy.mock.calls);
  console.info(DIGITS);
  expect(containsDigits(logs())).toBe(true);
  for (const spy of logSpies) spy.mockClear();
  const { engine, inbound, relay } = await start({ llmAdapter: llm(answerInbound) });
  const pendingId = `${CASE.id}-pending`;
  const activeId = CASE.id;
  engine.createCase({ ...CASE, id: pendingId });
  engine.createCase(CASE);
  const version = engine.initiateOutbound(activeId).attemptVersion!;
  engine.confirmOutboundDialed(activeId, version, CALL_SID);
  engine.handleDtmf(activeId, version, "1", CALL_SID);
  engine.handleDtmf(activeId, version, "1", CALL_SID);
  const snapshot = () => [engine.getCase(pendingId), engine.getCase(activeId)];
  const baseline = snapshot();
  expect(baseline).toMatchObject([
    { id: pendingId, state: "PENDING_CALLBACK", currentAttemptVersion: 0, activePhase: null },
    { id: activeId, state: "CALLBACK_IN_PROGRESS", currentAttemptVersion: version, activePhase: "PIN_ENTRY", activeCallSid: CALL_SID },
  ]);
  const caseStatesMatch = (value: ReturnType<typeof snapshot>) => JSON.stringify(baseline) === JSON.stringify(value);
  expect(caseStatesMatch([baseline[0]!, { ...baseline[1]!, state: "APPROVED" }])).toBe(false);

  await inbound(CALL_SID);
  const ws = await relay({ caseId: activeId, attemptVersion: version }, RELAY_BASE,
    `${RELAY_PATH}?caseId=${activeId}&attemptVersion=${version}`);
  ws.send({ type: "prompt", voicePrompt: QUESTION, last: true });
  expect(await ws.token(0)).toBe(ANSWER);
  ws.send({ type: "dtmf", digit: DIGITS });
  expect(await ws.token(1)).toMatch(/(?:can't|cannot|do not|never).*(?:keypad|codes)/i);
  for (const [i, digit] of [...PIN, "9"].entries()) {
    ws.send({ type: "dtmf", digit });
    expect(await ws.token(i + 2)).toMatch(/(?:can't|cannot|do not|never).*(?:keypad|codes)/i);
  }
  ws.send({ type: "interrupt", utteranceUntilInterrupt: DIGITS });
  ws.send({ type: "error", code: 64101, description: DIGITS });
  await closeWs(ws.socket);
  await waitFor(() => engine.listReceipts({ callSid: CALL_SID }).some((r) => r.stage === "close" && r.verdict === "1000"), "normal close receipt");

  const receipts = engine.listReceipts();
  const lifecycle = receipts.filter((r) => r.category === "WS_LIFECYCLE");
  expect(lifecycle).toEqual(expect.arrayContaining([
    expect.objectContaining({ stage: "upgrade_open", verdict: "CONNECTED", caseId: null }),
    expect.objectContaining({ stage: "setup", verdict: "BOUND", callSid: CALL_SID, caseId: null, attemptVersion: null }),
    expect.objectContaining({ stage: "close", verdict: "1000", callSid: CALL_SID, caseId: null, attemptVersion: null }),
  ]));
  expect(caseStatesMatch(snapshot())).toBe(true);
  expect(answerInbound.mock.calls).toMatchObject([[QUESTION, expect.any(AbortSignal), expect.any(Function)]]);
  expect(containsDigits([{ ...receipts[0], details: { digit: DIGITS } }])).toBe(true);
  expect(containsDigits([[DIGITS]])).toBe(true);
  expect(containsDigits(receipts)).toBe(false);
  expect(containsDigits(logs())).toBe(false);
  expect(containsDigits(answerInbound.mock.calls)).toBe(false);
});

test("allows three admissions per caller in a rolling ten-minute window and audits over-cap attempts", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  const { inbound, engine } = await start();
  expectConnected((await inbound("CA_FIRST")).body);
  vi.setSystemTime(now + 60_000);
  expectConnected((await inbound("CA_SECOND")).body);
  expectConnected((await inbound("CA_THIRD")).body);
  vi.setSystemTime(now + 599_999);
  expectCapped((await inbound("CA_CALLER_CAP")).body);
  expectConnected((await inbound("CA_OTHER", "+15550102020")).body);
  vi.setSystemTime(now + 600_000);
  expectConnected((await inbound("CA_CALLER_REOPENS")).body);
  expectCapped((await inbound("CA_CALLER_STILL_CAPPED")).body);
  expect(rejectionReceipts(engine, "CA_CALLER_CAP")).toMatchObject([{
    stage: "direction_lock", verdict: "REFUSED", details: { fromRedacted: "***1010" },
  }]);
});

test.each([
  ["default", {}, 20],
  ["configured", { PAYGUARD_DAILY_INBOUND_CAP: "2" }, 2],
] as const)("applies the %s global inbound cap across callers for a rolling 24 hours", async (_kind, env, cap) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  const { inbound, engine } = await start(loadServiceConfig({ ...ENV, ...env }));
  for (let i = 0; i < cap; i++) {
    vi.setSystemTime(i === 0 ? now : now + 60_000);
    expectConnected((await inbound(`CA_DAILY_${i}`, `+15550101${100 + i}`)).body);
  }
  vi.setSystemTime(now + 86_399_999);
  expectCapped((await inbound("CA_DAILY_CAP", "+15550109001")).body);
  expect(rejectionReceipts(engine, "CA_DAILY_CAP")).toMatchObject([{
    stage: "direction_lock", verdict: "REFUSED", details: { fromRedacted: "***9001" },
  }]);
  vi.setSystemTime(now + 86_400_000);
  expectConnected((await inbound("CA_DAILY_REOPENS", "+15550109001")).body);
  expectCapped((await inbound("CA_DAILY_STILL_CAPPED", "+15550109002")).body);
});

test.each([
  ["90 s default ignoring the legacy environment override", { PAYGUARD_INBOUND_CALL_LIMIT_MS: "30000" }, {}, 90_000],
  ["30 s constructor override", {}, { inboundCallLimitMs: 30_000 }, 30_000],
] as const)("says goodbye before REST hangup: %s", async (_kind, env, options, limit) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const hangupCall = vi.fn(async (_sid: string) => {});
  const { engine, inbound, relay } = await start({ ...loadServiceConfig({ ...ENV, ...env }), ...options, hangupCall });
  await inbound(CALL_SID);
  const ws = await relay();
  await vi.advanceTimersByTimeAsync(limit - 1);
  expect(await ws.token(0)).toMatch(/goodbye/i);
  expect(hangupCall.mock.calls).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(hangupCall.mock.calls).toEqual([[CALL_SID]]);
  expect(engine.listReceipts({ callSid: CALL_SID })).toContainEqual(expect.objectContaining({
    category: "WS_LIFECYCLE", stage: "terminal_hangup", verdict: "REQUESTED", caseId: null,
  }));
});

test("sends relay end at the hard limit without waiting for stalled REST hangup", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const hangupCall = vi.fn((_sid: string) => new Promise<void>(() => {}));
  const { inbound, relay } = await start({ hangupCall });
  expectConnected((await inbound(CALL_SID)).body);
  const ws = await relay();

  await vi.advanceTimersByTimeAsync(89_999);
  expect(await ws.token(0)).toMatch(/goodbye/i);
  expect(hangupCall.mock.calls).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(hangupCall.mock.calls).toEqual([[CALL_SID]]);
  await waitFor(() => ws.frames.length > 1, "relay end while REST hangup is stalled");
  expect(ws.frames[1]).toEqual({ type: "end" });
});

test("uses fixed inbound TwiML and records the refusal when REST hangup is unavailable", async () => {
  const { engine, inbound, upgrade } = await start({ hangupCall: undefined });
  const response = await inbound(CALL_SID);
  expect(response.statusCode).toBe(200);
  expectCapped(response.body);
  expect(rejectionReceipts(engine, CALL_SID)).toMatchObject([{
    stage: "direction_lock", verdict: "REFUSED", caseId: null, callSid: CALL_SID,
  }]);

  const ws = await upgrade(signTwilio(RELAY_BASE + RELAY_PATH));
  expect(ws.status).toBe(101);
  ws.send({ type: "setup", callSid: CALL_SID });
  await waitFor(() => ws.frames.length > 0, "relay end without REST hangup");
  expect(ws.frames[0]).toEqual({ type: "end" });
});

test("closing the server clears the inbound hard-limit timers", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const hangupCall = vi.fn(async (_sid: string) => {});
  const { app, inbound, relay } = await start({ hangupCall });
  await inbound(CALL_SID);
  const ws = await relay();
  const timersBeforeClose = vi.getTimerCount();
  expect(timersBeforeClose).toBeGreaterThan(0);
  await app.close();
  await waitFor(() => ws.socket.readyState === WebSocket.CLOSED && vi.getTimerCount() === 0, "WebSocket and timer cleanup");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(hangupCall.mock.calls).toEqual([]);
});

test.each([
  ["first-token", false, 800],
  ["total", true, 4_000],
] as const)("uses the scripted inbound fallback when the LLM %s budget expires", async (_kind, first, budget) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let activeSignal: AbortSignal | undefined;
  const answerInbound = vi.fn((_prompt: string, signal: AbortSignal, firstToken?: () => void) => {
    activeSignal = signal;
    if (first) firstToken?.();
    return new Promise<string>(() => {});
  });
  const { engine, inbound, relay } = await start({ llmAdapter: llm(answerInbound) });
  await inbound(CALL_SID);
  const ws = await relay();
  ws.send({ type: "prompt", voicePrompt: QUESTION, last: true });
  await waitFor(() => activeSignal !== undefined, "LLM start");
  await vi.advanceTimersByTimeAsync(budget - 1);
  expect(activeSignal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await ws.token(0)).toMatch(REFUSES);
  expect(ws.frames[0]?.token).toMatch(/callback.*(?:pre-registered|already on file)/i);
  expect(activeSignal?.aborted).toBe(true);
  expect(engine.listReceipts({ callSid: CALL_SID })).toContainEqual(expect.objectContaining({
    caseId: null, category: "LLM_TIMING", stage: "answer", verdict: "TIMEOUT_FALLBACK",
    details: expect.objectContaining({ timeoutBudgetMs: budget }),
  }));
});

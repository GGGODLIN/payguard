import { afterEach, describe, expect, test } from "vitest";
import twilio from "twilio";
import WebSocket from "ws";
import { createPayGuardEngine } from "../src/core/engine.js";
import type { CreateCaseInput } from "../src/core/types.js";
import { runSelfLoopProbe, type ProbeCallRequest } from "../src/ops/live-probe.js";
import { loadServiceConfig } from "../src/service-config.js";
import { createPayGuardServer, type LlmAdapter } from "../src/twilio/server.js";

const SYNTHETIC_AUTH_TOKEN = "sk-synthetic-twilio-auth-token-only";
const SYNTHETIC_HMAC_KEY = "synthetic-pin-hmac-key-test-only-0001";
const OWN_NUMBER = "+14155550123";
const PUBLIC_BASE = "https://payguard.example.test";

const BOUND_CASE: CreateCaseInput = {
  id: "case-bound-01",
  sessionId: "sess-bound",
  vendorName: "Northstar Freight LLC",
  invoiceId: "INV-2026-8841",
  amountUsd: "$48,500.00",
  oldBankLast4: "1104",
  newBankLast4: "9927",
  requesterName: "Alex Rivera",
  verificationPin: "4829",
  callbackTarget: "client:sess-bound",
};

describe("Ticket 01 — live probe gate: service entry, health, WS signature scheme, self-loop probe", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startServer() {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    const llm: LlmAdapter = { answer: async () => "ok" };
    const app = createPayGuardServer({
      engine,
      twilioAuthToken: SYNTHETIC_AUTH_TOKEN,
      publicBaseUrl: "http://127.0.0.1",
      llmAdapter: llm,
    });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    cleanups.push(async () => {
      await app.close();
      engine.close();
    });
    return { app, engine, baseUrl };
  }

  test("GET /healthz answers without a Twilio signature and reflects the kill switch", async () => {
    const { app, engine } = await startServer();

    const before = await app.inject({ method: "GET", url: "/healthz" });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toEqual({
      ok: true,
      service: "payguard-callback-engine",
      signatureValidation: "ENFORCED",
      killSwitchActive: false,
    });

    engine.activateKillSwitch("ticket-01-test");
    const after = await app.inject({ method: "GET", url: "/healthz" });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({
      ok: true,
      service: "payguard-callback-engine",
      signatureValidation: "ENFORCED",
      killSwitchActive: true,
    });
  });

  test("normalizes the configured public base to its canonical HTTPS origin", () => {
    const config = loadServiceConfig({
      PORT: "3420",
      PAYGUARD_PUBLIC_BASE_URL: "HTTPS://PayGuard.Example.Test/",
      PAYGUARD_DB_PATH: ":memory:",
      PAYGUARD_PIN_HMAC_KEY: SYNTHETIC_HMAC_KEY,
    });
    expect(config.publicBaseUrl).toBe("https://payguard.example.test");
  });

  test("loadServiceConfig builds the production config from env and rejects missing or non-https settings without echoing the token", () => {
    const env = {
      PORT: "3420",
      TWILIO_AUTH_TOKEN: SYNTHETIC_AUTH_TOKEN,
      PAYGUARD_PUBLIC_BASE_URL: `${PUBLIC_BASE}/`,
      PAYGUARD_DB_PATH: "/var/lib/payguard/payguard.sqlite",
      PAYGUARD_PIN_HMAC_KEY: SYNTHETIC_HMAC_KEY,
    };

    expect(loadServiceConfig(env)).toEqual({
      host: "127.0.0.1",
      port: 3420,
      publicBaseUrl: PUBLIC_BASE,
      dailyCallbackCap: 25,
      twilioAuthToken: SYNTHETIC_AUTH_TOKEN,
      dbPath: "/var/lib/payguard/payguard.sqlite",
      pinHmacKey: SYNTHETIC_HMAC_KEY,
    });
    expect(loadServiceConfig({ ...env, HOST: "0.0.0.0", PORT: "4100" })).toEqual(
      expect.objectContaining({ host: "0.0.0.0", port: 4100 }),
    );

    expect(() => loadServiceConfig({ PAYGUARD_PUBLIC_BASE_URL: PUBLIC_BASE })).toThrow(
      "Missing required env: PORT, PAYGUARD_DB_PATH, PAYGUARD_PIN_HMAC_KEY",
    );
    expect(() => loadServiceConfig({ ...env, PORT: "not-a-port" })).toThrow(
      "PORT must be an integer between 1 and 65535",
    );

    let httpMessage = "";
    try {
      loadServiceConfig({ ...env, PAYGUARD_PUBLIC_BASE_URL: "http://payguard.example.test" });
    } catch (err) {
      httpMessage = err instanceof Error ? err.message : String(err);
    }
    expect(httpMessage).toBe("PAYGUARD_PUBLIC_BASE_URL must be an https:// origin");
    expect(httpMessage.includes(SYNTHETIC_AUTH_TOKEN)).toBe(false);
  });

  test("WS upgrade accepts a signature over the ws(s):// URL, records which scheme matched, and binds setup with a BOUND receipt while HTTP webhooks stay http(s)-only", async () => {
    const { app, engine, baseUrl } = await startServer();
    engine.createCase(BOUND_CASE);
    const intent = engine.initiateOutbound("case-bound-01");
    engine.confirmOutboundDialed("case-bound-01", intent.attemptVersion!, "CA_BOUND_0001");

    const wsPath = `/ws?caseId=case-bound-01&attemptVersion=${intent.attemptVersion}`;
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}${wsPath}`, {
      headers: {
        "x-twilio-signature": twilio.getExpectedTwilioSignature(
          SYNTHETIC_AUTH_TOKEN,
          `ws://127.0.0.1${wsPath}`,
          {},
        ),
      },
    });
    const received: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => received.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    });

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_BOUND_0001" }));
    const start = Date.now();
    while (received.length < 2 && Date.now() - start < 2000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(received[0]).toEqual(expect.objectContaining({ type: "text", interruptible: false }));

    const receipts = engine.listReceipts({ caseId: "case-bound-01" });
    expect(receipts).toContainEqual(
      expect.objectContaining({
        category: "SIGNATURE_CHECK",
        stage: "ws_upgrade",
        verdict: "VALID",
        details: expect.objectContaining({ path: "/ws", signedUrlScheme: "ws" }),
      }),
    );
    expect(receipts).toContainEqual(
      expect.objectContaining({
        category: "WS_LIFECYCLE",
        stage: "setup",
        verdict: "BOUND",
        callSid: "CA_BOUND_0001",
        attemptVersion: intent.attemptVersion,
      }),
    );

    const inboundParams = { CallSid: "CA_WS_SCHEME_HTTP", From: "+14155550101" };
    const wsSignedHttp = await app.inject({
      method: "POST",
      url: "/twiml/inbound",
      payload: inboundParams,
      headers: {
        "x-twilio-signature": twilio.getExpectedTwilioSignature(
          SYNTHETIC_AUTH_TOKEN,
          "ws://127.0.0.1/twiml/inbound",
          inboundParams,
        ),
      },
    });
    expect(wsSignedHttp.statusCode).toBe(403);

    const httpSigned = await app.inject({
      method: "POST",
      url: "/twiml/inbound",
      payload: inboundParams,
      headers: {
        "x-twilio-signature": twilio.getExpectedTwilioSignature(
          SYNTHETIC_AUTH_TOKEN,
          "http://127.0.0.1/twiml/inbound",
          inboundParams,
        ),
      },
    });
    expect(httpSigned.statusCode).toBe(200);
  });

  test("runSelfLoopProbe dials only the account's own US number into the signed outbound TwiML and records the CallSid", async () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    cleanups.push(async () => engine.close());
    const requests: ProbeCallRequest[] = [];
    const calls = {
      createCall: async (req: ProbeCallRequest) => {
        requests.push(req);
        return { callSid: "CA_PROBE_0001" };
      },
    };

    const result = await runSelfLoopProbe({
      engine,
      calls,
      ownNumber: OWN_NUMBER,
      publicBaseUrl: PUBLIC_BASE,
      caseId: "probe-happy-01",
    });

    expect(result).toEqual({ caseId: "probe-happy-01", attemptVersion: 1, callSid: "CA_PROBE_0001" });
    expect(requests).toEqual([
      {
        to: OWN_NUMBER,
        from: OWN_NUMBER,
        url: `${PUBLIC_BASE}/twiml/outbound?caseId=probe-happy-01&attemptVersion=1`,
        statusCallback: `${PUBLIC_BASE}/twiml/status?caseId=probe-happy-01&attemptVersion=1`,
        timeLimit: 120,
      },
    ]);
    expect(engine.getCase("probe-happy-01")).toEqual(
      expect.objectContaining({
        id: "probe-happy-01",
        state: "CALLBACK_IN_PROGRESS",
        outboundStatus: "DIALING",
        activeCallSid: "CA_PROBE_0001",
        currentAttemptVersion: 1,
        vendorName: "PayGuard Live Probe Vendor",
      }),
    );
  });

  test("runSelfLoopProbe can target a browser client identity from the own number", async () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    cleanups.push(async () => engine.close());
    const requests: ProbeCallRequest[] = [];
    const calls = {
      createCall: async (req: ProbeCallRequest) => {
        requests.push(req);
        return { callSid: "CA_PROBE_CLIENT_01" };
      },
    };

    const result = await runSelfLoopProbe({
      engine,
      calls,
      ownNumber: OWN_NUMBER,
      publicBaseUrl: PUBLIC_BASE,
      caseId: "probe-client-01",
      clientIdentity: "payguard-probe-7f3a",
    });

    expect(result).toEqual({ caseId: "probe-client-01", attemptVersion: 1, callSid: "CA_PROBE_CLIENT_01" });
    expect(requests).toEqual([
      {
        to: "client:payguard-probe-7f3a",
        from: OWN_NUMBER,
        url: `${PUBLIC_BASE}/twiml/outbound?caseId=probe-client-01&attemptVersion=1`,
        statusCallback: `${PUBLIC_BASE}/twiml/status?caseId=probe-client-01&attemptVersion=1`,
        timeLimit: 120,
      },
    ]);
    expect(engine.getCase("probe-client-01")).toEqual(
      expect.objectContaining({ callbackTarget: "client:payguard-probe-7f3a", activeCallSid: "CA_PROBE_CLIENT_01" }),
    );

  });

  test("runSelfLoopProbe refuses non-US numbers and an active kill switch before dialing, and freezes the case when Twilio rejects the call", async () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    cleanups.push(async () => engine.close());
    const requests: ProbeCallRequest[] = [];
    const calls = {
      createCall: async (req: ProbeCallRequest) => {
        requests.push(req);
        return { callSid: "CA_SHOULD_NOT_HAPPEN" };
      },
    };

    await expect(
      runSelfLoopProbe({
        engine,
        calls,
        ownNumber: "+886912345678",
        publicBaseUrl: PUBLIC_BASE,
        caseId: "probe-intl-01",
      }),
    ).rejects.toThrow("PROBE_TARGET_NOT_US");
    expect(requests).toEqual([]);
    expect(engine.getCase("probe-intl-01")).toBeNull();

    const failing = {
      createCall: async (_req: ProbeCallRequest): Promise<{ callSid: string }> => {
        throw new Error(`Twilio 21210 rejected request using ${SYNTHETIC_AUTH_TOKEN}`);
      },
    };
    let failMessage = "";
    try {
      await runSelfLoopProbe({
        engine,
        calls: failing,
        ownNumber: OWN_NUMBER,
        publicBaseUrl: PUBLIC_BASE,
        caseId: "probe-fail-01",
        secretsToRedact: [SYNTHETIC_AUTH_TOKEN],
      });
    } catch (err) {
      failMessage = err instanceof Error ? err.message : String(err);
    }
    expect(failMessage).toBe("PROBE_DIAL_FAILED: Twilio 21210 rejected request using [REDACTED]");
    expect(engine.getCase("probe-fail-01")).toEqual(
      expect.objectContaining({ id: "probe-fail-01", state: "FROZEN" }),
    );

    engine.activateKillSwitch("ticket-01-test");
    await expect(
      runSelfLoopProbe({
        engine,
        calls,
        ownNumber: OWN_NUMBER,
        publicBaseUrl: PUBLIC_BASE,
        caseId: "probe-killed-01",
      }),
    ).rejects.toThrow("KILL_SWITCH_ACTIVE");
    expect(requests).toEqual([]);
  });
});

describe("Live finding 2026-12-08 — ConversationRelay end frame did not hang up the call", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startWithHangup(hangups: string[]) {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    const app = createPayGuardServer({
      engine,
      twilioAuthToken: SYNTHETIC_AUTH_TOKEN,
      publicBaseUrl: "http://127.0.0.1",
      llmAdapter: { answer: async () => "ok" },
      hangupCall: async (callSid: string) => {
        hangups.push(callSid);
      },
      terminalHangupDelayMs: 30,
    });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    cleanups.push(async () => {
      await app.close();
      engine.close();
    });
    return { engine, baseUrl };
  }

  async function openRelay(baseUrl: string, caseId: string, attemptVersion: number) {
    const wsPath = `/ws?caseId=${caseId}&attemptVersion=${attemptVersion}`;
    const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}${wsPath}`, {
      headers: {
        "x-twilio-signature": twilio.getExpectedTwilioSignature(SYNTHETIC_AUTH_TOKEN, `ws://127.0.0.1${wsPath}`, {}),
      },
    });
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    });
    return ws;
  }

  const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test("a bound call is hung up via REST after the case reaches APPROVED, and never before a terminal state", async () => {
    const hangups: string[] = [];
    const { engine, baseUrl } = await startWithHangup(hangups);
    engine.createCase({ ...BOUND_CASE, id: "case-hangup-ok" });
    const intent = engine.initiateOutbound("case-hangup-ok");
    engine.confirmOutboundDialed("case-hangup-ok", intent.attemptVersion!, "CA_HANGUP_OK");
    const ws = await openRelay(baseUrl, "case-hangup-ok", intent.attemptVersion!);

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_HANGUP_OK" }));
    await settle(60);
    for (const digit of ["1", "1", "4", "8", "2"]) {
      ws.send(JSON.stringify({ type: "dtmf", digit }));
      await settle(15);
    }
    await settle(80);
    expect(hangups).toEqual([]);

    ws.send(JSON.stringify({ type: "dtmf", digit: "9" }));
    await settle(150);
    expect(engine.getCase("case-hangup-ok")?.state).toBe("APPROVED");
    expect(hangups).toEqual(["CA_HANGUP_OK"]);
    expect(engine.listReceipts({ caseId: "case-hangup-ok" })).toContainEqual(
      expect.objectContaining({ category: "WS_LIFECYCLE", stage: "terminal_hangup", verdict: "REQUESTED", callSid: "CA_HANGUP_OK" }),
    );
  });

  test("hangs up even when the terminal hangup receipt write throws", async () => {
    const hangups: string[] = [];
    const { engine, baseUrl } = await startWithHangup(hangups);
    const caseId = "case-hangup-receipt-error";
    const callSid = "CA_HANGUP_RECEIPT_ERROR";
    engine.createCase({ ...BOUND_CASE, id: caseId });
    const { attemptVersion } = engine.initiateOutbound(caseId);
    engine.confirmOutboundDialed(caseId, attemptVersion!, callSid);
    const writeReceipt = engine.recordDiagnosticReceipt;
    const failedWrites: string[] = [];
    engine.recordDiagnosticReceipt = (receipt) => {
      if (receipt.stage === "terminal_hangup") {
        failedWrites.push(receipt.verdict);
        throw new Error("synthetic terminal receipt write failure");
      }
      return writeReceipt(receipt);
    };
    const ws = await openRelay(baseUrl, caseId, attemptVersion!);
    const uncaught: string[] = [];
    const onUncaught = (err: Error) => uncaught.push(err.message);
    process.on("uncaughtException", onUncaught);
    try {
      ws.send(JSON.stringify({ type: "setup", callSid }));
      ws.send(JSON.stringify({ type: "dtmf", digit: "9" }));
      await settle(150);
      expect(engine.getCase(caseId)?.state).toBe("FROZEN");
      expect({ hangups, failedWrites, uncaught }).toEqual({ hangups: [callSid], failedWrites: ["REQUESTED"], uncaught: [] });
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  test("repeated interrupts while the caller keeps talking replay the interrupted clause once, not on every interrupt", async () => {
    const hangups: string[] = [];
    const { engine, baseUrl } = await startWithHangup(hangups);
    engine.createCase({ ...BOUND_CASE, id: "case-interrupt-storm" });
    const intent = engine.initiateOutbound("case-interrupt-storm");
    engine.confirmOutboundDialed("case-interrupt-storm", intent.attemptVersion!, "CA_STORM");
    const ws = await openRelay(baseUrl, "case-interrupt-storm", intent.attemptVersion!);
    const frames: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_STORM" }));
    await settle(60);
    ws.send(JSON.stringify({ type: "dtmf", digit: "1" }));
    await settle(80);
    const beforeStorm = frames.length;
    for (let i = 0; i < 4; i += 1) {
      ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "" }));
      await settle(20);
    }
    await settle(80);

    const replays = frames.slice(beforeStorm).filter((f) => f.type === "text");
    expect(replays).toHaveLength(1);
    expect(String(replays[0]?.token ?? "")).toContain("Northstar Freight LLC");
  });

  test("pressing 9 during the greeting freezes the case and hangs the call up", async () => {
    const hangups: string[] = [];
    const { engine, baseUrl } = await startWithHangup(hangups);
    engine.createCase({ ...BOUND_CASE, id: "case-hangup-freeze" });
    const intent = engine.initiateOutbound("case-hangup-freeze");
    engine.confirmOutboundDialed("case-hangup-freeze", intent.attemptVersion!, "CA_HANGUP_FREEZE");
    const ws = await openRelay(baseUrl, "case-hangup-freeze", intent.attemptVersion!);

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_HANGUP_FREEZE" }));
    await settle(60);
    ws.send(JSON.stringify({ type: "dtmf", digit: "9" }));
    await settle(150);
    expect(engine.getCase("case-hangup-freeze")?.state).toBe("FROZEN");
    expect(hangups).toEqual(["CA_HANGUP_FREEZE"]);
  });
});

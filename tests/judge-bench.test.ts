import { mkdtempSync, rmSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import twilio from "twilio";
import WebSocket from "ws";
import { createPayGuardEngine } from "../src/core/engine.js";
import type { CallbackCallRequest } from "../src/twilio/outbound.js";
import { loadServiceConfig } from "../src/service-config.js";
import { createPayGuardServer } from "../src/twilio/server.js";

const AUTH = "synthetic-twilio-auth-token";
const KEY_SECRET = "synthetic-twilio-api-key-secret";
const PUBLIC_BASE = "https://bench.example.test";
const FROM = "+14155550120";
const ALLOWED = "+14155550121";
const INTERNATIONAL = "+886912345678";
const ADMIN_TOKENS = [1, 2, 3, 4].map((n) => `synthetic-one-time-pstn-token-${n}`);
const NOTICE = "Change NOT approved; contact vendor via original directory";

type Session = {
  sessionId: string;
  sessionToken: string;
  verificationPin: string;
  mode: string;
  cases: Array<{ id: string; vendorName: string; invoiceId: string; amountUsd: string }>;
};

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const sessionPath = (session: Session) => `/api/sessions/${session.sessionId}`;
const casePath = (session: Session, index = 0) => `${sessionPath(session)}/cases/${session.cases[index]!.id}`;

describe("Ticket 05 — judge bench public contracts", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function server(missing?: string, engineNow?: () => string, options: {
    dbPath?: string;
    dailyCallbackCap?: number;
    beforeDialConfirmation?: (call: CallbackCallRequest & { callSid: string }) => Promise<void>;
  } = {}) {
    let clock = Date.parse("2026-12-08T12:00:00Z");
    const env: Record<string, string | undefined> = {
      PORT: "3420",
      PAYGUARD_PUBLIC_BASE_URL: PUBLIC_BASE,
      PAYGUARD_DB_PATH: options.dbPath ?? ":memory:",
      PAYGUARD_DAILY_CALLBACK_CAP: options.dailyCallbackCap?.toString(),
      PAYGUARD_PIN_HMAC_KEY: "synthetic-pin-hmac-key-for-bench",
      TWILIO_ACCOUNT_SID: `AC${"1".repeat(32)}`,
      TWILIO_AUTH_TOKEN: AUTH,
      TWILIO_API_KEY_SID: `SK${"2".repeat(32)}`,
      TWILIO_API_KEY_SECRET: KEY_SECRET,
      TWILIO_PHONE_NUMBER: FROM,
    };
    if (missing) delete env[missing];
    const config = loadServiceConfig(env);
    const engine = createPayGuardEngine({ ...config, now: engineNow ?? (() => new Date(clock).toISOString()) });
    const dialed: Array<CallbackCallRequest & { callSid: string }> = [];
    const calls = {
      createCall: async (request: CallbackCallRequest) => {
        const callSid = `CA${String(dialed.length + 1).padStart(32, "0")}`;
        const call = { ...request, callSid };
        dialed.push(call);
        if (options.beforeDialConfirmation) await options.beforeDialConfirmation(call);
        return { callSid };
      },
    };
    const llmNotConfigured = async () => { throw new Error("LLM_NOT_CONFIGURED"); };
    const settings = {
      ...config,
      engine,
      llmAdapter: { answer: llmNotConfigured, answerInbound: llmNotConfigured },
      judgeBench: {
        live: config.voice && { ...config.voice, calls },
        pstnAllowlist: [ALLOWED, INTERNATIONAL],
        pstnOneTimeTokens: ADMIN_TOKENS,
        dailyCallbackCap: config.dailyCallbackCap,
        now: () => clock,
      },
    };
    const app = createPayGuardServer(settings);
    cleanups.push(async () => { await app.close(); engine.close(); });

    const bootstrap = async (): Promise<Session> => {
      const res = await app.inject({ method: "POST", url: "/api/sessions" });
      expect(res.statusCode, "session bootstrap").toBe(201);
      expect(res.headers["cache-control"]).toBe("no-store");
      return res.json<Session>();
    };
    const timeline = (session: Session, index = 0) => app.inject({
      method: "GET", url: `${casePath(session, index)}/timeline`, headers: bearer(session.sessionToken),
    });
    const callback = (session: Session, index = 0) => app.inject({
      method: "POST", url: `${casePath(session, index)}/callback`, headers: bearer(session.sessionToken),
    });
    const signedPost = (url: string, payload: Record<string, string>) => app.inject({
      method: "POST", url: url.slice(PUBLIC_BASE.length), payload,
      headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH, url, payload) },
    });
    const status = (call: typeof dialed[number], CallStatus: string) =>
      signedPost(call.statusCallback, { CallSid: call.callSid, CallStatus });

    let listening: string;
    async function relay(call: typeof dialed[number]) {
      const xml = await signedPost(call.url, { CallSid: call.callSid });
      expect(xml.statusCode).toBe(200);
      expect(xml.body.includes('<ConversationRelay ')).toBe(true);
      const relayUrl = new URL(xml.body.match(/<ConversationRelay url="([^"]+)"/)![1]!.replaceAll("&amp;", "&"));
      listening ??= await app.listen({ port: 0, host: "127.0.0.1" });
      const socket = new WebSocket(`${listening.replace("http://", "ws://")}${relayUrl.pathname}${relayUrl.search}`, {
        headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(AUTH, relayUrl.href, {}) },
      });
      cleanups.push(async () => {
        if (socket.readyState === WebSocket.CLOSED) return;
        await new Promise<void>((resolve) => { socket.once("close", resolve); socket.close(); });
      });
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      socket.send(JSON.stringify({ type: "setup", callSid: call.callSid }));
      const waitFor = async (session: Session, state: string, index = 0) => {
        for (let n = 0; n < 50; n++) {
          const snapshot = (await timeline(session, index)).json();
          if (snapshot.case.state === state) return snapshot;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`Timeline never reached ${state}`);
      };
      const digits = (input: string) => {
        for (const digit of input) socket.send(JSON.stringify({ type: "dtmf", digit }));
      };
      return { digits, waitFor };
    }

    return { app, engine, bootstrap, timeline, callback, dialed, signedPost, status, relay, advance: (ms: number) => { clock += ms; } };
  }

  test("isolates concurrent sessions, cases and receipts, and issues only the owner's incoming Voice grant", async () => {
    const { app, bootstrap, timeline, callback, advance } = server();
    const [a, b] = await Promise.all([bootstrap(), bootstrap()]);
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.sessionToken === b.sessionToken).toBe(false);
    expect(a.verificationPin).toMatch(/^\d{4}$/);
    expect(b.verificationPin).toMatch(/^\d{4}$/);
    expect(a.cases.length).toBeGreaterThanOrEqual(2);
    expect(a.cases[0]).toEqual(expect.objectContaining({ vendorName: expect.any(String), invoiceId: expect.any(String), amountUsd: expect.stringMatching(/^\$/) }));
    expect(a.cases[0]!.id).not.toBe(b.cases[0]!.id);
    const voicePath = `${sessionPath(a)}/voice-token`;
    const voice = await app.inject({ method: "POST", url: voicePath, headers: bearer(a.sessionToken) });
    expect(voice.statusCode).toBe(200);
    const payload = JSON.parse(Buffer.from(voice.json<{ token: string }>().token.split(".")[1]!, "base64url").toString());
    expect(payload.grants).toEqual({ identity: a.sessionId, voice: { incoming: { allow: true } } });
    expect(payload.exp - payload.iat).toBeGreaterThan(0);
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(300);
    expect(KEY_SECRET.length > 0 && voice.body.includes(KEY_SECRET)).toBe(false);
    expect((await app.inject({ method: "POST", url: voicePath, headers: bearer(a.sessionToken), payload: { identity: b.sessionId } })).statusCode).toBe(403);

    expect((await callback(a)).statusCode).toBe(202);
    const owned = await timeline(a);
    expect(owned.json().receipts).toContainEqual(expect.objectContaining({ category: "INBOUND_REJECTED", verdict: "REFUSED" }));
    expect(owned.body.includes(JSON.stringify(a.verificationPin))).toBe(false);
    expect(owned.body.includes(a.sessionToken)).toBe(false);
    const foreignCase = `${sessionPath(b)}/cases/${a.cases[0]!.id}`;
    for (const [method, url, token] of [
      ["POST", voicePath, b.sessionToken],
      ["GET", `${casePath(a)}/timeline`, b.sessionToken],
      ["POST", `${casePath(a)}/callback`, b.sessionToken],
      ["GET", `${foreignCase}/timeline`, b.sessionToken],
    ] as const) {
      const forbidden = await app.inject({ method, url, headers: bearer(token) });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.body.includes(a.cases[0]!.id) || forbidden.body.includes(a.sessionToken)).toBe(false);
    }
    expect((await timeline(b)).json()).toMatchObject({ case: { id: b.cases[0]!.id, state: "PENDING_CALLBACK" }, receipts: [] });
    advance(30 * 60_000);
    expect((await timeline(a)).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: voicePath, headers: bearer(a.sessionToken) })).statusCode).toBe(403);
  });

  test("records Direction Lock before the one-click outbound callback to the same browser identity", async () => {
    const { app, bootstrap, callback, timeline, dialed, relay, status } = server();
    const session = await bootstrap();
    const preview = await app.inject({ method: "POST", url: `${casePath(session, 1)}/simulate-inbound`, headers: bearer(session.sessionToken) });
    expect(preview.json()).toMatchObject({ authorized: false, mode: "LIVE" });
    expect((await timeline(session, 1)).json()).toMatchObject({ case: { state: "PENDING_CALLBACK" }, receipts: [{ category: "INBOUND_REJECTED", verdict: "REFUSED" }] });
    expect(dialed).toEqual([]);
    const res = await callback(session);
    expect(res.statusCode).toBe(202);
    expect(dialed).toEqual([expect.objectContaining({
      to: `client:${session.sessionId}`, from: FROM,
      url: `${PUBLIC_BASE}/twiml/outbound?caseId=${session.cases[0]!.id}&attemptVersion=1`,
      statusCallback: `${PUBLIC_BASE}/twiml/status?caseId=${session.cases[0]!.id}&attemptVersion=1`,
    })]);
    expect(dialed[0]!.timeLimit).toBeLessThanOrEqual(180);
    const resTimeline = await timeline(session);
    expect(resTimeline.json()).toMatchObject({
      case: { state: "CALLBACK_IN_PROGRESS", activePhase: "GREETING_CONSENT" },
      receipts: [
        { category: "INBOUND_REJECTED", stage: "direction_lock", verdict: "REFUSED", attemptVersion: 0 },
        { category: "OUTBOUND_INTENT", stage: "reserve_intent", verdict: "INTENT_RECORDED", attemptVersion: 1 },
        { category: "OUTBOUND_DIALING", stage: "call_created", verdict: "DIALING", attemptVersion: 1 },
      ],
    });
    const phone = await relay(dialed[0]!);
    phone.digits(`11${session.verificationPin}`);
    const approved = await phone.waitFor(session, "APPROVED");
    expect(approved.receipts).toContainEqual(expect.objectContaining({ category: "WS_LIFECYCLE", stage: "setup", verdict: "BOUND", attemptVersion: 1 }));
    expect(approved.receipts).toContainEqual(expect.objectContaining({ category: "DTMF_STAGE", verdict: "match", mode: "LIVE" }));
    expect(JSON.stringify(session).includes(JSON.stringify(session.verificationPin))).toBe(true);
    expect(JSON.stringify(approved).includes(JSON.stringify(session.verificationPin))).toBe(false);
    expect((await status(dialed[0]!, "completed")).json()).toMatchObject({ applied: false, state: "APPROVED" });
    expect((await timeline(session)).json().case.state).toBe("APPROVED");
  });

  test("public destinations get HTTP 403; admin +1 allowlist and single-use tokens get HTTP 429 on the fourth dial", async () => {
    const { app, bootstrap, callback, dialed, status, advance } = server();
    const session = await bootstrap();
    for (const payload of [{ to: ALLOWED }, { to: INTERNATIONAL }, { target: `client:${session.sessionId}` }, { callbackTarget: ALLOWED }]) {
      const res = await app.inject({ method: "POST", url: `${casePath(session)}/callback`, headers: bearer(session.sessionToken), payload });
      expect(res.statusCode, "public callback rejects caller-supplied routing").toBe(403);
    }
    const queryTarget = await app.inject({ method: "POST", url: `${casePath(session)}/callback?to=%2B14155550121`, headers: bearer(session.sessionToken) });
    expect(queryTarget.statusCode).toBe(403);
    const pstn = (to: string, token: string) => app.inject({ method: "POST", url: "/api/admin/pstn", headers: bearer(token), payload: { to } });
    expect((await pstn(ALLOWED, "invalid-token")).statusCode).toBe(403);
    expect((await pstn(INTERNATIONAL, ADMIN_TOKENS[0]!)).statusCode).toBe(403);
    expect((await pstn(FROM, ADMIN_TOKENS[0]!)).statusCode).toBe(403);
    expect((await pstn(` ${ALLOWED}`, ADMIN_TOKENS[0]!)).statusCode).toBe(403);
    for (const token of ADMIN_TOKENS.slice(0, 3)) {
      expect((await pstn(ALLOWED, token)).statusCode).toBe(202);
      expect((await status(dialed.at(-1)!, "no-answer")).json()).toMatchObject({ applied: true, state: "FROZEN" });
    }
    expect((await pstn(ALLOWED, ADMIN_TOKENS[0]!)).statusCode).toBe(403);
    expect((await pstn(ALLOWED, ADMIN_TOKENS[3]!)).statusCode).toBe(429);
    expect(dialed.map(({ to }) => to)).toEqual([ALLOWED, ALLOWED, ALLOWED]);
    advance(10 * 60_000);
    expect((await pstn(ALLOWED, ADMIN_TOKENS[3]!)).statusCode).toBe(202);
    expect((await callback(session)).statusCode).toBe(202);
    expect(dialed.map(({ to }) => to)).toEqual([ALLOWED, ALLOWED, ALLOWED, ALLOWED, `client:${session.sessionId}`]);
  });

  test("expires the admin PSTN quota when only the judge bench clock advances", async () => {
    const { app, dialed, status, advance } = server(undefined, () => "2026-12-09T12:00:00.000Z");
    const pstn = (token: string) => app.inject({
      method: "POST", url: "/api/admin/pstn", headers: bearer(token), payload: { to: ALLOWED },
    });
    for (const token of ADMIN_TOKENS.slice(0, 3)) {
      expect((await pstn(token)).statusCode).toBe(202);
      expect((await status(dialed.at(-1)!, "completed")).json()).toMatchObject({ applied: true, state: "FROZEN" });
    }
    const fourthToken = ADMIN_TOKENS[3]!;
    const insideWindow = await pstn(fourthToken);
    expect(insideWindow.statusCode).toBe(429);
    expect(insideWindow.json()).toEqual({ error: "PSTN_RATE_LIMIT" });
    expect(dialed.map(({ to }) => to)).toEqual([ALLOWED, ALLOWED, ALLOWED]);

    advance(600_001);
    const outsideWindow = await pstn(fourthToken);
    expect(outsideWindow.statusCode, "same number is callable again after ten minutes").toBe(202);
    expect(dialed.map(({ to }) => to)).toEqual([ALLOWED, ALLOWED, ALLOWED, ALLOWED]);
  });

  test("keeps a deferred call's slot until its signed matching terminal status", async () => {
    const { bootstrap, callback, dialed, relay, status, signedPost } = server();
    const [a, b, c] = await Promise.all([bootstrap(), bootstrap(), bootstrap()]);
    expect((await callback(a)).statusCode).toBe(202);
    expect((await callback(b)).statusCode).toBe(202);
    const call = dialed[0]!;
    const phone = await relay(call);
    phone.digits("12");
    await phone.waitFor(a, "CALLBACK_LATER");

    const expectFull = async () => {
      const blocked = await callback(c);
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toEqual({ error: "CALLBACK_CAPACITY" });
      expect(dialed).toHaveLength(2);
    };
    await expectFull();
    await status(call, "in-progress");
    await signedPost(call.statusCallback, { CallSid: dialed[1]!.callSid, CallStatus: "completed" });
    await expectFull();

    expect((await status(call, "completed")).json()).toMatchObject({ applied: false, state: "CALLBACK_LATER" });
    expect((await callback(c)).statusCode).toBe(202);
    expect(dialed.map(({ to }) => to)).toEqual([a, b, c].map(({ sessionId }) => `client:${sessionId}`));
  });

  test("releases a slot when the signed terminal status reaches the server before the REST reply", async () => {
    const { bootstrap, callback, dialed, status, timeline } = server(undefined, undefined, {
      beforeDialConfirmation: async (call) => {
        if (dialed.length === 1) expect((await status(call, "busy")).statusCode).toBe(200);
      },
    });
    const [a, b, c] = await Promise.all([bootstrap(), bootstrap(), bootstrap()]);
    expect((await callback(a)).statusCode).toBe(202);
    expect((await timeline(a)).json().case.state).toBe("FROZEN");
    expect((await callback(b)).statusCode).toBe(202);
    expect((await callback(c)).statusCode).toBe(202);
    expect(dialed.map(({ to }) => to)).toEqual([a, b, c].map(({ sessionId }) => `client:${sessionId}`));
  });

  test("releases two stale dialing slots after 150 seconds on the bench clock", async () => {
    const { bootstrap, callback, dialed, advance } = server(undefined, () => "2026-12-09T12:00:00.000Z");
    const [a, b, c] = await Promise.all([bootstrap(), bootstrap(), bootstrap()]);
    expect((await callback(a)).statusCode).toBe(202);
    expect((await callback(b)).statusCode).toBe(202);
    advance(150_000);
    expect((await callback(c)).json()).toEqual({ error: "CALLBACK_CAPACITY" });
    advance(1);
    expect((await callback(c)).statusCode).toBe(202);
    expect(dialed.map(({ to }) => to)).toEqual([a, b, c].map(({ sessionId }) => `client:${sessionId}`));
  });

  test("enforces two concurrent reservations globally and at most three callbacks per judge per ten minutes", async () => {
    const { bootstrap, callback, dialed, relay, status, advance } = server();
    const [a, b, c] = await Promise.all([bootstrap(), bootstrap(), bootstrap()]);
    const results = await Promise.all([callback(a), callback(b), callback(c)]);
    expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([202, 202, 429]);
    const active = [a, b, c].find((session) => `client:${session.sessionId}` === dialed[0]?.to)!;
    expect((await status(dialed[1]!, "busy")).json()).toMatchObject({ applied: true, state: "FROZEN" });
    expect((await callback(active, 1)).statusCode).toBe(409);
    const defer = async (call: typeof dialed[number]) => {
      const phone = await relay(call);
      phone.digits("12");
      await phone.waitFor(active, "CALLBACK_LATER");
      expect((await status(call, "completed")).json()).toMatchObject({ applied: false, state: "CALLBACK_LATER" });
    };
    await defer(dialed[0]!);
    for (let n = 0; n < 2; n++) {
      expect((await callback(active)).statusCode).toBe(202);
      await defer(dialed.at(-1)!);
    }
    expect((await callback(active)).statusCode).toBe(429);
    expect(dialed.filter(({ to }) => to === `client:${active.sessionId}`)).toHaveLength(3);
    advance(10 * 60_000);
    expect((await callback(active)).statusCode).toBe(202);
  });

  test("caps public dials across sessions and restarts while leaving admin PSTN separate", async () => {
    const dir = mkdtempSync(".test-daily-cap-");
    cleanups.push(async () => rmSync(dir, { recursive: true }));
    const options = { dbPath: `${dir}/payguard.sqlite`, dailyCallbackCap: 2 };
    const engineNow = () => "2026-12-09T12:00:00.000Z";
    const firstRun = server(undefined, engineNow, options);
    const firstTwo = await Promise.all([firstRun.bootstrap(), firstRun.bootstrap()]);
    for (const session of firstTwo) {
      expect((await firstRun.callback(session)).statusCode).toBe(202);
      expect((await firstRun.status(firstRun.dialed.at(-1)!, "completed")).statusCode).toBe(200);
    }
    const checkBlocked = async (run: typeof firstRun) => {
      const before = run.dialed.length;
      const blocked = await run.callback(await run.bootstrap());
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toEqual({ error: "DAILY_CALLBACK_CAP" });
      expect(run.dialed).toHaveLength(before);
    };
    await checkBlocked(firstRun);
    expect(firstRun.dialed).toHaveLength(2);
    await cleanups.pop()!();

    const secondRun = server(undefined, engineNow, options);
    await checkBlocked(secondRun);
    expect(secondRun.dialed).toHaveLength(0);
    const admin = await secondRun.app.inject({
      method: "POST", url: "/api/admin/pstn", headers: bearer(ADMIN_TOKENS[0]!), payload: { to: ALLOWED },
    });
    expect(admin.statusCode).toBe(202);
    expect((await secondRun.status(secondRun.dialed[0]!, "completed")).statusCode).toBe(200);
    secondRun.advance(86_400_000);
    const nextSession = await secondRun.bootstrap();
    expect((await secondRun.callback(nextSession)).statusCode).toBe(202);
    expect(secondRun.dialed.map(({ to }) => to)).toEqual([ALLOWED, `client:${nextSession.sessionId}`]);
  });

  test("rejects the 31st session in ten minutes and keeps expired cases for diagnostics", async () => {
    const { app, bootstrap, advance, timeline, callback, dialed, status, engine } = server();
    const first = await bootstrap();
    expect((await callback(first)).statusCode).toBe(202);
    expect((await status(dialed[0]!, "completed")).statusCode).toBe(200);
    for (let n = 1; n < 30; n++) await bootstrap();

    const create = () => app.inject({ method: "POST", url: "/api/sessions" });
    const blocked = await create();
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: "SESSION_RATE_LIMIT" });
    advance(599_999);
    expect((await create()).statusCode).toBe(429);
    advance(1);
    await bootstrap();

    advance(20 * 60_000);
    await bootstrap();
    const caseId = first.cases[0]!.id;
    expect((await timeline(first)).statusCode).toBe(403);
    expect(engine.getCase(caseId)).toMatchObject({ id: caseId, sessionId: first.sessionId, state: "FROZEN" });
    expect(engine.listReceipts({ caseId })).toContainEqual(expect.objectContaining({ category: "INBOUND_REJECTED" }));
  });

  test("reads the daily public callback cap from the environment", () => {
    expect(loadServiceConfig({
      PORT: "3420", PAYGUARD_PUBLIC_BASE_URL: PUBLIC_BASE, PAYGUARD_DB_PATH: ":memory:",
      PAYGUARD_PIN_HMAC_KEY: "synthetic-pin-hmac-key-for-bench", PAYGUARD_DAILY_CALLBACK_CAP: "2",
    })).toMatchObject({ dailyCallbackCap: 2 });
  });

  test("serves controls using the backend mode and labels all credential-free replay receipts SEEDED_FIXTURE", async () => {
    const { app, bootstrap, callback, timeline, dialed } = server("TWILIO_AUTH_TOKEN");
    const html = await app.inject({ method: "GET", url: "/" });
    expect(html.statusCode).toBe(200);
    expect(html.headers["content-type"]).toContain("text/html");
    for (const id of ["mode-badge", "keypad", "inbound-verdict", "initiator-notice", "simulate-inbound", "request-callback"]) expect(html.body).toContain(`id="${id}"`);
    expect([...html.body.matchAll(/data-digit="([0-9*#])"/g)].map((m) => m[1])).toEqual([..."123456789*0#"]);
    const js = await app.inject({ method: "GET", url: "/judge-bench.js" });
    expect(js.statusCode).toBe(200);
    expect(js.body).toMatch(/modeBadge\.textContent = snapshot\.mode/);
    expect(js.body).toContain("call.sendDigits");
    const session = await bootstrap();
    expect(session.mode).toBe("DETERMINISTIC_REPLAY");
    expect((await app.inject({ method: "POST", url: `${sessionPath(session)}/voice-token`, headers: bearer(session.sessionToken) })).json()).toEqual({ mode: "DETERMINISTIC_REPLAY" });
    expect((await callback(session)).statusCode).toBe(200);
    const replay = (await timeline(session)).json();
    expect(replay).toMatchObject({ mode: "DETERMINISTIC_REPLAY", case: { state: "APPROVED" } });
    expect(replay.receipts).toContainEqual(expect.objectContaining({ category: "INBOUND_REJECTED", verdict: "REFUSED" }));
    expect(replay.receipts).toContainEqual(expect.objectContaining({ category: "DTMF_STAGE", verdict: "match" }));
    expect(replay.receipts.map((receipt: { mode: string; source: string }) => [receipt.mode, receipt.source])).toEqual(replay.receipts.map(() => ["DETERMINISTIC_REPLAY", "SEEDED_FIXTURE"]));
    expect((await callback(session, 1)).statusCode).toBe(200);
    expect((await timeline(session, 1)).json()).toMatchObject({
      mode: "DETERMINISTIC_REPLAY",
      case: { state: "FROZEN", failedPinAttempts: 3, initiatorNotice: NOTICE },
    });
    const inboundUrl = `${PUBLIC_BASE}/twiml/inbound`;
    const emptyKeySignature = twilio.getExpectedTwilioSignature("", inboundUrl, {});
    expect((await app.inject({ method: "POST", url: "/twiml/inbound", headers: { "x-twilio-signature": emptyKeySignature } })).statusCode).toBe(403);
    expect(dialed).toEqual([]);
  });

  test("freezes a signed completed call that ended before verification, even without a WebSocket", async () => {
    const { bootstrap, callback, timeline, dialed, status } = server();
    const session = await bootstrap();
    expect((await callback(session)).statusCode).toBe(202);
    expect((await status(dialed[0]!, "completed")).json()).toMatchObject({ applied: true, state: "FROZEN" });
    expect((await timeline(session)).json().case).toMatchObject({ state: "FROZEN", initiatorNotice: NOTICE });
  });

  test("hangs up a late signed answer to a frozen callback before opening ConversationRelay", async () => {
    const { bootstrap, callback, dialed, status, signedPost } = server();
    const session = await bootstrap();
    expect((await callback(session)).statusCode).toBe(202);
    const call = dialed[0]!;
    expect((await status(call, "busy")).json()).toMatchObject({ applied: true, state: "FROZEN" });
    const late = await signedPost(call.url, { CallSid: call.callSid });
    expect(late.statusCode).toBe(200);
    expect(late.body).toContain("<Hangup/>");
    expect(late.body.includes("<ConversationRelay ")).toBe(false);
  });

  test("freezes a missed call and a three-wrong-PIN call, exposes the notice, and refuses stale approval controls", async () => {
    const { app, bootstrap, callback, timeline, dialed, status, relay } = server();
    const session = await bootstrap();
    expect((await callback(session)).statusCode).toBe(202);
    expect((await status(dialed[0]!, "no-answer")).json()).toMatchObject({ applied: true, state: "FROZEN" });
    expect((await timeline(session)).json().case).toMatchObject({ state: "FROZEN", initiatorNotice: NOTICE });
    expect((await callback(session)).statusCode).toBe(409);

    expect((await callback(session, 1)).statusCode).toBe(202);
    const phone = await relay(dialed[1]!);
    const pin = session.verificationPin;
    const wrong = `${(Number(pin[0]) + 1) % 10}${pin.slice(1)}`;
    phone.digits(`11${wrong.repeat(3)}`);
    const frozen = await phone.waitFor(session, "FROZEN", 1);
    expect(frozen.case).toMatchObject({ state: "FROZEN", failedPinAttempts: 3, initiatorNotice: NOTICE });
    expect(frozen.receipts.filter((item: { category: string; verdict: string }) => item.category === "DTMF_STAGE" && item.verdict === "mismatch")).toHaveLength(3);
    phone.digits(pin);
    expect((await callback(session, 1)).statusCode).toBe(409);
    expect((await timeline(session, 1)).json().case).toMatchObject({ state: "FROZEN", initiatorNotice: NOTICE });
    expect(dialed).toHaveLength(2);
    const js = await app.inject({ method: "GET", url: "/judge-bench.js" });
    expect(js.body).toMatch(/notice\.textContent = current\.initiatorNotice/);
    expect(js.body).toMatch(/button\.disabled = !canSendDigits/);
  });
});

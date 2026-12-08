import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import twilio from "twilio";
import type { CaseRecord, DiagnosticReceipt, OutboundIntentResult, PayGuardEngine } from "../core/types.js";
import { DEFAULT_DAILY_CALLBACK_CAP, type JudgeVoiceConfig } from "../service-config.js";
import { JUDGE_BENCH_HTML, JUDGE_BENCH_JS } from "./judge-page.js";
import { dispatchReservedCallback, US_E164, type CallbackCallCreator } from "./outbound.js";

export interface JudgeBenchOptions {
  live?: JudgeVoiceConfig & { calls: CallbackCallCreator };
  pstnAllowlist?: readonly string[];
  pstnOneTimeTokens?: readonly string[];
  dailyCallbackCap?: number;
  now?: () => number;
}

type Session = {
  token: Buffer;
  expiresAt: number;
  cases: Map<string, { replayDigits: string; inboundSimulated: boolean }>;
  callbackTimes: number[];
};

type SessionParams = { sessionId: string };
type CaseParams = SessionParams & { caseId: string };

const SESSION_TTL_MS = 30 * 60_000;
const VOICE_TTL_SECONDS = 300;
const MAX_CALLS = 3;
const MAX_SESSION_CREATIONS = 30;
const WINDOW_MS = 10 * 60_000;
const MAX_IN_PROGRESS = 2;
const TIMELINE_CATEGORIES = new Set<DiagnosticReceipt["category"]>([
  "INBOUND_REJECTED", "OUTBOUND_INTENT", "OUTBOUND_DIALING", "STATE_TRANSITION", "DTMF_STAGE",
]);

const SYNTHETIC_CASES = [
  { vendorName: "Northstar Freight", invoiceId: "DEMO-1042", amountUsd: "$4,850.00", oldBankLast4: "1104", newBankLast4: "9927", requesterName: "Alex Rivera" },
  { vendorName: "Juniper Office Supply", invoiceId: "DEMO-2076", amountUsd: "$1,275.50", oldBankLast4: "3041", newBankLast4: "7820", requesterName: "Sam Chen" },
];

const randomPin = () => String(randomInt(10_000)).padStart(4, "0");
const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");
const bearerToken = (request: FastifyRequest) => /^Bearer ([A-Za-z0-9_.-]+)$/i.exec(request.headers.authorization ?? "")?.[1];
const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: "FORBIDDEN" });

function hasKeysOutside(body: unknown, allowed: readonly string[]): boolean {
  return body !== undefined && (body === null || typeof body !== "object" || Array.isArray(body) ||
    Object.keys(body).some((key) => !allowed.includes(key)));
}

function refusedIntent(reply: FastifyReply, { reason }: OutboundIntentResult) {
  if (reason === "PSTN_TOKEN_USED") return forbidden(reply);
  if (reason === "PSTN_RATE_LIMIT" || reason === "CALLBACK_CAPACITY" || reason === "DAILY_CALLBACK_CAP") {
    return reply.code(429).send({ error: reason });
  }
  return reply.code(reason === "KILL_SWITCH_ACTIVE" ? 503 : 409).send({ error: reason });
}

function publicFacts({ id, vendorName, invoiceId, amountUsd, oldBankLast4, newBankLast4, requesterName }: CaseRecord) {
  return { id, vendorName, invoiceId, amountUsd, oldBankLast4, newBankLast4, requesterName };
}

export function registerJudgeBench(
  app: FastifyInstance,
  engine: PayGuardEngine,
  publicBaseUrl: string,
  options: JudgeBenchOptions,
): void {
  const { live } = options;
  const mode = live ? "LIVE" : "DETERMINISTIC_REPLAY";
  const now = options.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const allowlist = new Set(options.pstnAllowlist?.filter((number) => US_E164.test(number)));
  const adminTokens = new Set(options.pstnOneTimeTokens?.map(tokenDigest));

  function authenticatedSession(request: FastifyRequest<{ Params: SessionParams }>) {
    const session = sessions.get(request.params.sessionId);
    const token = Buffer.from(bearerToken(request) ?? "");
    return session && session.expiresAt > now() && token.length === session.token.length &&
      timingSafeEqual(token, session.token) ? session : null;
  }

  function ownedCase(request: FastifyRequest<{ Params: CaseParams }>) {
    const session = authenticatedSession(request);
    const { caseId, sessionId } = request.params;
    const fixture = session?.cases.get(caseId);
    if (!session || !fixture) return null;
    const record = engine.getCase(caseId);
    return record?.sessionId === sessionId ? { fixture, record, session } : null;
  }

  function simulateInbound(caseId: string, fixture: { inboundSimulated: boolean }) {
    if (!fixture.inboundSimulated) {
      engine.recordInboundCall({ caseId, callSid: `simulated-${caseId}`, from: "synthetic impersonator" });
      fixture.inboundSimulated = true;
    }
  }

  async function dial(caseId: string, attemptVersion: number, reply: FastifyReply) {
    if (!live) return reply.code(503).send({ error: "LIVE_UNAVAILABLE", mode });
    try {
      await dispatchReservedCallback({ engine, caseId, attemptVersion, publicBaseUrl, ...live });
      return reply.code(202).send({ mode, caseId, attemptVersion });
    } catch {
      return reply.code(502).send({ error: "CALLBACK_DIAL_FAILED", mode });
    }
  }

  app.addHook("onRequest", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("referrer-policy", "no-referrer");
  });
  app.get("/", async (_request, reply) => reply
    .header("content-security-policy", "frame-ancestors 'none'; script-src 'self' https://cdn.jsdelivr.net")
    .type("text/html; charset=utf-8").send(JUDGE_BENCH_HTML));
  app.get("/judge-bench.js", async (_request, reply) => reply.type("text/javascript; charset=utf-8").send(JUDGE_BENCH_JS));

  app.post("/api/sessions", async (request, reply) => {
    if (request.url.includes("?") || hasKeysOutside(request.body, [])) return forbidden(reply);
    const ts = now();
    const recentExpiryCutoff = ts - WINDOW_MS + SESSION_TTL_MS;
    let recentCreations = 0;
    for (const [id, session] of sessions) {
      if (session.expiresAt <= ts) sessions.delete(id);
      else if (session.expiresAt > recentExpiryCutoff) recentCreations++;
    }
    if (recentCreations >= MAX_SESSION_CREATIONS) return reply.code(429).send({ error: "SESSION_RATE_LIMIT" });
    const sessionId = `judge_${randomUUID().replaceAll("-", "")}`;
    const sessionToken = randomBytes(32).toString("base64url");
    const verificationPin = randomPin();
    const wrongPin = `${(Number(verificationPin[0]) + 1) % 10}${verificationPin.slice(1)}`;
    const cases = SYNTHETIC_CASES.map((facts) => publicFacts(engine.createCase({
      ...facts,
      id: `case-${randomBytes(8).toString("hex")}`,
      sessionId,
      verificationPin,
      callbackTarget: `client:${sessionId}`,
    })));
    sessions.set(sessionId, {
      token: Buffer.from(sessionToken),
      expiresAt: ts + SESSION_TTL_MS,
      cases: new Map(cases.map(({ id }, index) => [id, {
        replayDigits: live ? "" : `11${index === 0 ? verificationPin : wrongPin.repeat(3)}`,
        inboundSimulated: false,
      }])),
      callbackTimes: [],
    });
    return reply.code(201).send({ sessionId, sessionToken, verificationPin, cases, mode });
  });

  const sessionPath = "/api/sessions/:sessionId";
  const casePath = `${sessionPath}/cases/:caseId`;
  app.post<{ Params: SessionParams }>(`${sessionPath}/voice-token`, async (request, reply) => {
    const session = authenticatedSession(request);
    if (!session || request.url.includes("?") || hasKeysOutside(request.body, [])) return forbidden(reply);
    if (!live) return reply.send({ mode });
    const ttl = Math.min(VOICE_TTL_SECONDS, Math.floor((session.expiresAt - now()) / 1000));
    if (ttl < 1) return forbidden(reply);
    const { AccessToken } = twilio.jwt;
    const token = new AccessToken(live.accountSid, live.apiKeySid, live.apiKeySecret, {
      identity: request.params.sessionId,
      ttl,
    });
    token.addGrant(new AccessToken.VoiceGrant({ incomingAllow: true }));
    return reply.send({ mode, token: token.toJwt() });
  });

  app.post<{ Params: CaseParams }>(`${casePath}/simulate-inbound`, async (request, reply) => {
    const owned = ownedCase(request);
    if (!owned || request.url.includes("?") || hasKeysOutside(request.body, [])) return forbidden(reply);
    simulateInbound(owned.record.id, owned.fixture);
    return reply.send({ mode, authorized: false });
  });

  app.get<{ Params: CaseParams }>(`${casePath}/timeline`, async (request, reply) => {
    const owned = ownedCase(request);
    if (!owned || request.url.includes("?")) return forbidden(reply);
    const { id, state, activePhase, currentAttemptVersion, failedPinAttempts, initiatorNotice } = owned.record;
    const receipts = engine.listReceipts({ caseId: id })
      .filter(({ category, stage, verdict }) => TIMELINE_CATEGORIES.has(category) ||
        (category === "WS_LIFECYCLE" && stage === "setup" && verdict === "BOUND"))
      .map(({ category, stage, verdict, attemptVersion, createdAt }) => ({
        category, stage, verdict, attemptVersion, createdAt, mode,
        ...(!live ? { source: "SEEDED_FIXTURE" } : {}),
      }));
    return reply.send({
      mode,
      case: { id, state, activePhase, attemptVersion: currentAttemptVersion, failedPinAttempts, initiatorNotice },
      receipts,
    });
  });

  app.post<{ Params: CaseParams }>(`${casePath}/callback`, async (request, reply) => {
    const owned = ownedCase(request);
    if (!owned || request.url.includes("?") || hasKeysOutside(request.body, [])) return forbidden(reply);
    const { record, session, fixture } = owned;
    if (record.callbackTarget !== `client:${request.params.sessionId}`) return forbidden(reply);
    if (record.state === "APPROVED" || record.state === "FROZEN") {
      return reply.code(409).send({ error: "TERMINAL_STATE" });
    }
    if ([...session.cases.keys()].some((id) => engine.getCase(id)?.state === "CALLBACK_IN_PROGRESS")) {
      return reply.code(409).send({ error: "ALREADY_IN_PROGRESS" });
    }
    const ts = now();
    session.callbackTimes = session.callbackTimes.filter((time) => time > ts - WINDOW_MS);
    if (session.callbackTimes.length >= MAX_CALLS) return reply.code(429).send({ error: "SESSION_RATE_LIMIT" });

    simulateInbound(record.id, fixture);
    const intent = engine.initiateOutbound(record.id, live ? {
      maxInProgress: MAX_IN_PROGRESS,
      reservedAtMs: ts,
      dailyCallbackCap: options.dailyCallbackCap ?? DEFAULT_DAILY_CALLBACK_CAP,
    } : undefined);
    if (!intent.ok || intent.attemptVersion === undefined) return refusedIntent(reply, intent);
    session.callbackTimes.push(ts);
    if (live) return dial(record.id, intent.attemptVersion, reply);

    const replaySid = `replay-${record.id}-${intent.attemptVersion}`;
    engine.confirmOutboundDialed(record.id, intent.attemptVersion, replaySid);
    for (const digit of fixture.replayDigits) engine.handleDtmf(record.id, intent.attemptVersion, digit, replaySid);
    fixture.replayDigits = "";
    return reply.send({ mode, caseId: record.id, attemptVersion: intent.attemptVersion });
  });

  app.post<{ Body: { to?: unknown } }>("/api/admin/pstn", async (request, reply) => {
    const token = bearerToken(request);
    const to = request.body?.to;
    if (!token || typeof to !== "string" || !allowlist.has(to) ||
        request.url.includes("?") || hasKeysOutside(request.body, ["to"])) return forbidden(reply);
    const digest = tokenDigest(token);
    if (!adminTokens.has(digest)) return forbidden(reply);
    if (!live) return reply.code(503).send({ error: "LIVE_UNAVAILABLE", mode });

    const caseId = `admin-${randomUUID()}`;
    const intent = engine.initiateOutbound(caseId, {
      maxInProgress: MAX_IN_PROGRESS,
      reservedAtMs: now(),
      adminPstn: {
        tokenDigest: digest,
        maxCalls: MAX_CALLS,
        windowMs: WINDOW_MS,
        newCase: {
          ...SYNTHETIC_CASES[0]!,
          sessionId: "admin-pstn",
          verificationPin: randomPin(),
          callbackTarget: to,
        },
      },
    });
    if (!intent.ok || intent.attemptVersion === undefined) return refusedIntent(reply, intent);
    return dial(caseId, intent.attemptVersion, reply);
  });
}

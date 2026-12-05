import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createPayGuardEngine } from "../src/core/engine.js";
import type { CreateCaseInput } from "../src/core/types.js";
import { runDiag } from "../src/ops/diag.js";
import { runTeardown } from "../src/ops/teardown.js";
import type { TwilioAdminAdapter, TwilioPlatformEvent } from "../src/ops/twilio-admin-adapter.js";

const SYNTHETIC_AUTH_TOKEN = "sk-synthetic-test-only";
const SYNTHETIC_PIN = "4829";

const SAMPLE_CASE: CreateCaseInput = {
  id: "case-diag-01",
  sessionId: "sess-diag",
  vendorName: "Apex Logistics",
  invoiceId: "INV-9001",
  amountUsd: "$22,000.00",
  oldBankLast4: "2211",
  newBankLast4: "8899",
  requesterName: "Taylor Chen",
  verificationPin: SYNTHETIC_PIN,
  callbackTarget: "client:sess-diag",
};

function seedDiagnosticActivity(engine: ReturnType<typeof createPayGuardEngine>) {
  engine.recordInboundCall({
    callSid: "CA_IN_DIAG",
    from: "+14155550199",
    syntheticCase: SAMPLE_CASE,
  });
  engine.recordDiagnosticReceipt({
    caseId: "case-diag-01",
    callSid: "CA_OUT_DIAG",
    attemptVersion: 1,
    category: "SIGNATURE_CHECK",
    stage: "ws_upgrade",
    verdict: "VALID",
    details: { path: "/ws" },
  });
  engine.initiateOutbound("case-diag-01");
  engine.confirmOutboundDialed("case-diag-01", 1, "CA_OUT_DIAG");
  engine.handleDtmf("case-diag-01", 1, "1", "CA_OUT_DIAG");
  engine.handleInterrupt("case-diag-01", 1, 1, "CA_OUT_DIAG");
  engine.recordDiagnosticReceipt({
    caseId: "case-diag-01",
    callSid: "CA_OUT_DIAG",
    attemptVersion: 1,
    category: "LLM_TIMING",
    stage: "answer",
    verdict: "OK",
    details: { elapsedMs: 310 },
  });
  engine.handleDtmf("case-diag-01", 1, "1", "CA_OUT_DIAG");
  engine.handleSpeechPrompt("case-diag-01", 1, "PIN_TRANSCRIPT_SECRET_4829", "CA_OUT_DIAG");
  for (const d of ["0", "0", "0", "0"]) {
    engine.handleDtmf("case-diag-01", 1, d, "CA_OUT_DIAG");
  }
}

describe("Ticket 04 — Diagnostic CLI (diag) & Post-Judging Teardown Command", () => {
  test("diag --sid and --since correlate chronological timeline and include fractional-second receipts within same second", async () => {
    let tick = 0;
    const engine = createPayGuardEngine({
      dbPath: ":memory:",
      now: () => `2026-12-05T10:00:00.${String(500 + tick++).padStart(3, "0")}Z`,
    });
    try {
      seedDiagnosticActivity(engine);

      const twilioAdmin: TwilioAdminAdapter = {
        fetchCallEvents: async ({ callSid }) => [
          {
            callSid: callSid ?? "CA_OUT_DIAG",
            status: "in-progress",
            direction: "outbound-api",
            timestamp: "2026-12-05T10:00:00.505Z",
          },
        ],
        listActiveCalls: async () => [],
        hangupCall: async () => {},
        unbindNumberWebhooks: async () => {},
        releasePhoneNumber: async () => {},
        fetchUsageSummary: async () => ({ totalUsd: "1.4200", currency: "USD" }),
      };

      const bySid = await runDiag({
        engine,
        twilioAdmin,
        sid: "CA_OUT_DIAG",
        secretsToRedact: [SYNTHETIC_AUTH_TOKEN],
      });

      expect(bySid.platformStatus).toBe("OK");
      expect(bySid.correlatedCaseIds).toEqual(["case-diag-01"]);
      expect(bySid.timeline.some((e) => e.source === "twilio" && e.callSid === "CA_OUT_DIAG")).toBe(true);
      const localCategories = bySid.timeline
        .filter((e): e is Extract<(typeof bySid.timeline)[number], { source: "local" }> => e.source === "local")
        .map((e) => e.category);
      expect(localCategories).toEqual(
        expect.arrayContaining([
          "INBOUND_REJECTED",
          "SIGNATURE_CHECK",
          "OUTBOUND_INTENT",
          "OUTBOUND_DIALING",
          "INTERRUPT_RESUME",
          "LLM_TIMING",
          "DTMF_STAGE",
        ]),
      );

      // Whole-second UTC --since MUST include .500Z receipts in the same second
      const bySince = await runDiag({
        engine,
        twilioAdmin,
        since: "2026-12-05T10:00:00Z",
        secretsToRedact: [SYNTHETIC_AUTH_TOKEN],
      });
      expect(bySince.timeline.length).toBeGreaterThanOrEqual(bySid.timeline.length);
    } finally {
      engine.close();
    }
  });

  test("diag labels Twilio platform events UNKNOWN on REST failure OR malformed [{}] elements and redacts synthetic secrets", async () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    try {
      seedDiagnosticActivity(engine);

      const failingAdmin: TwilioAdminAdapter = {
        fetchCallEvents: async () => {
          throw new Error(`Twilio 503 with leaked auth ${SYNTHETIC_AUTH_TOKEN}`);
        },
        listActiveCalls: async () => [],
        hangupCall: async () => {},
        unbindNumberWebhooks: async () => {},
        releasePhoneNumber: async () => {},
        fetchUsageSummary: async () => {
          throw new Error("usage unavailable");
        },
      };

      const failedReport = await runDiag({
        engine,
        twilioAdmin: failingAdmin,
        sid: "CA_OUT_DIAG",
        secretsToRedact: [SYNTHETIC_AUTH_TOKEN],
      });

      expect(failedReport.platformStatus).toBe("UNKNOWN");
      expect(failedReport.timeline.some((e) => e.source === "twilio")).toBe(false);
      expect(failedReport.timeline.length).toBeGreaterThan(0);
      expect(
        failedReport.timeline.some(
          (r) => r.source === "local" && r.category === "DTMF_STAGE" && r.verdict === "mismatch",
        ),
      ).toBe(true);

      // Malformed [{}] payload must ALSO return UNKNOWN (not OK)
      const malformedAdmin: TwilioAdminAdapter = {
        ...failingAdmin,
        fetchCallEvents: async () => [{}] as unknown as TwilioPlatformEvent[],
      };
      const malformedReport = await runDiag({
        engine,
        twilioAdmin: malformedAdmin,
        sid: "CA_OUT_DIAG",
      });
      expect(malformedReport.platformStatus).toBe("UNKNOWN");
      expect(malformedReport.timeline.some((e) => e.source === "twilio")).toBe(false);

      const serialized = JSON.stringify(failedReport);
      expect(serialized.includes(SYNTHETIC_PIN)).toBe(false);
      expect(serialized.includes("PIN_TRANSCRIPT_SECRET")).toBe(false);
      expect(serialized.includes(SYNTHETIC_AUTH_TOKEN)).toBe(false);
    } finally {
      engine.close();
    }
  });

  test("teardown drains in-flight dispatch gate, persists kill switch, passes call status to hangup, unbinds webhooks, releases number, and marks usage UNKNOWN on error", async () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    try {
      engine.createCase(SAMPLE_CASE);

      const eventsOrder: string[] = [];
      const hungUp: Array<{ sid: string; status?: string }> = [];
      let unboundSid: string | null = null;
      let releasedSid: string | null = null;

      const twilioAdmin: TwilioAdminAdapter = {
        fetchCallEvents: async () => [],
        listActiveCalls: async () => {
          eventsOrder.push("scan_active_calls");
          return [
            { callSid: "CA_LIVE_1", status: "in-progress" },
            { callSid: "CA_LIVE_2", status: "ringing" },
          ];
        },
        hangupCall: async (sid, status) => {
          if (sid === "CA_LIVE_1") {
            throw new Error(`hangup failed for ${SYNTHETIC_AUTH_TOKEN}`);
          }
          hungUp.push({ sid, status });
        },
        unbindNumberWebhooks: async (sid) => {
          unboundSid = sid;
        },
        releasePhoneNumber: async (sid) => {
          releasedSid = sid;
        },
        fetchUsageSummary: async () => {
          throw new Error("502 bad gateway");
        },
      };

      // Dry-run does NOT activate kill switch or mutate Twilio resources
      const dryReport = await runTeardown({
        engine,
        twilioAdmin,
        phoneNumberSid: "PN_TEST_01",
        releaseNumber: true,
        dryRun: true,
        secretsToRedact: [SYNTHETIC_AUTH_TOKEN],
      });
      expect(dryReport.dryRun).toBe(true);
      expect(dryReport.killSwitchActive).toBe(false);
      expect(engine.isKillSwitchActive()).toBe(false);
      expect(hungUp).toEqual([]);
      expect(releasedSid).toBeNull();

      // Start an in-flight outbound dispatch; teardown must drain it BEFORE scanning Twilio calls
      const inFlight = engine.runWithOutboundDispatchGate(async () => {
        await new Promise((r) => setTimeout(r, 40));
        eventsOrder.push("in_flight_dispatch_done");
        return "CA_DISPATCHED";
      });

      const execReport = await runTeardown({
        engine,
        twilioAdmin,
        phoneNumberSid: "PN_TEST_01",
        releaseNumber: true,
        dryRun: false,
        secretsToRedact: [SYNTHETIC_AUTH_TOKEN],
      });
      await inFlight;

      const idxDispatch = eventsOrder.indexOf("in_flight_dispatch_done");
      const idxScan = eventsOrder.lastIndexOf("scan_active_calls");
      expect(idxDispatch).toBeGreaterThanOrEqual(0);
      expect(idxScan).toBeGreaterThan(idxDispatch);

      expect(execReport.killSwitchActive).toBe(true);
      expect(execReport.remoteCleanupSkipped).toBe(false);
      expect(hungUp).toEqual([{ sid: "CA_LIVE_2", status: "ringing" }]);
      expect(execReport.hangupErrors).toHaveLength(1);
      expect(execReport.webhooksUnbound).toBe(true);
      expect(unboundSid).toBe("PN_TEST_01");
      expect(execReport.numberReleased).toBe(true);
      expect(releasedSid).toBe("PN_TEST_01");
      expect(execReport.usage).toBe("UNKNOWN");
      expect(JSON.stringify(execReport).includes(SYNTHETIC_AUTH_TOKEN)).toBe(false);

      // Kill switch blocks both new outbound intents and outbound dispatch gate
      const blockedOutbound = engine.initiateOutbound("case-diag-01");
      expect(blockedOutbound.ok).toBe(false);
      expect(blockedOutbound.reason).toBe("KILL_SWITCH_ACTIVE");
      await expect(engine.runWithOutboundDispatchGate(async () => "nope")).rejects.toThrow("KILL_SWITCH_ACTIVE");
    } finally {
      engine.close();
    }
  });

  test("CLI rejects flag typos and invalid --since before touching DB, and exits non-zero on live teardown without Twilio credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payguard-cli-"));
    const dbPath = join(dir, "cli-test.sqlite");
    const env = { ...process.env };
    delete env.TWILIO_ACCOUNT_SID;
    delete env.TWILIO_AUTH_TOKEN;
    try {
      // Typo --dryrun MUST fail with non-zero exit and NOT create/touch SQLite DB
      const typoRes = spawnSync(
        "pnpm",
        ["exec", "tsx", "src/cli/teardown.ts", "--db", dbPath, "--dryrun"],
        { cwd: process.cwd(), env, encoding: "utf8" },
      );
      expect(typoRes.status).not.toBe(0);
      expect(existsSync(dbPath)).toBe(false);

      // Invalid --since date MUST fail with non-zero exit
      const badSinceRes = spawnSync(
        "pnpm",
        ["exec", "tsx", "src/cli/diag.ts", "--db", dbPath, "--since", "not-a-valid-date"],
        { cwd: process.cwd(), env, encoding: "utf8" },
      );
      expect(badSinceRes.status).not.toBe(0);

      // Live teardown without Twilio credentials MUST activate kill switch AND exit non-zero
      const liveMissingCreds = spawnSync(
        "pnpm",
        ["exec", "tsx", "src/cli/teardown.ts", "--db", dbPath],
        { cwd: process.cwd(), env, encoding: "utf8" },
      );
      expect(liveMissingCreds.status).not.toBe(0);
      const parsed = JSON.parse(liveMissingCreds.stdout) as {
        killSwitchActive: boolean;
        remoteCleanupSkipped: boolean;
      };
      expect(parsed.killSwitchActive).toBe(true);
      expect(parsed.remoteCleanupSkipped).toBe(true);

      // Cross-process SQLite coordination: an INTENT_RECORDED row created by engine A is frozen by separate engine B teardown
      const dbPathCross = join(dir, "cross-proc.sqlite");
      const serverEngine = createPayGuardEngine({
        dbPath: dbPathCross,
        pinHmacKey: "cross-proc-test-hmac-key",
      });
      serverEngine.createCase(SAMPLE_CASE);
      serverEngine.initiateOutbound("case-diag-01");
      serverEngine.close();

      const cliEngine = createPayGuardEngine({ dbPath: dbPathCross });
      try {
        let activeCallScanCount = 0;
        const crossAdmin: TwilioAdminAdapter = {
          fetchCallEvents: async () => [],
          listActiveCalls: async () => {
            activeCallScanCount++;
            return activeCallScanCount === 2 ? [{ callSid: "CA_LATE_ARRIVAL", status: "ringing" }] : [];
          },
          hangupCall: async () => {},
          unbindNumberWebhooks: async () => {},
          releasePhoneNumber: async () => {},
          fetchUsageSummary: async () => ({ totalUsd: "0.0500", currency: "USD" }),
        };
        const crossReport = await runTeardown({
          engine: cliEngine,
          twilioAdmin: crossAdmin,
          releaseNumber: true,
          dryRun: false,
          unconfirmedDrainMs: 50,
        });
        expect(crossReport.unconfirmedIntentsFrozen).toEqual(["case-diag-01"]);
        expect(cliEngine.getCase("case-diag-01")?.state).toBe("FROZEN");
        // Second sweep caught the late-arriving Twilio call AND missing phoneNumberSid + forced freeze both surface as errors
        expect(activeCallScanCount).toBe(2);
        expect(crossReport.callsHungUp).toEqual(["CA_LATE_ARRIVAL"]);
        expect(crossReport.errors.some((e) => e.includes("Unconfirmed cross-process intents"))).toBe(true);
        expect(crossReport.errors.some((e) => e.includes("Missing phoneNumberSid"))).toBe(true);
      } finally {
        cliEngine.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

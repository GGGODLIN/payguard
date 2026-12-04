import { describe, expect, test } from "vitest";
import { createPayGuardEngine } from "../src/core/engine.js";
import type { CreateCaseInput } from "../src/core/types.js";
import { runDiag } from "../src/ops/diag.js";
import { runTeardown } from "../src/ops/teardown.js";
import type { TwilioAdminAdapter } from "../src/ops/twilio-admin-adapter.js";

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
  engine.handleDtmf("case-diag-01", 1, "1");
  engine.handleInterrupt("case-diag-01", 1, 1);
  engine.recordDiagnosticReceipt({
    caseId: "case-diag-01",
    callSid: "CA_OUT_DIAG",
    attemptVersion: 1,
    category: "LLM_TIMING",
    stage: "answer",
    verdict: "OK",
    details: { elapsedMs: 310 },
  });
  engine.handleDtmf("case-diag-01", 1, "1");
  engine.handleSpeechPrompt("case-diag-01", 1, "PIN_TRANSCRIPT_SECRET_4829");
  for (const d of ["0", "0", "0", "0"]) {
    engine.handleDtmf("case-diag-01", 1, d);
  }
}

describe("Ticket 04 — Diagnostic CLI (diag) & Post-Judging Teardown Command", () => {
  test("diag --sid and --since correlate chronological timeline across signature, WS, state, interrupt, LLM timing, and allowlisted DTMF receipts", async () => {
    let tick = 0;
    const engine = createPayGuardEngine({
      dbPath: ":memory:",
      now: () => `2026-12-05T10:00:${String(tick++).padStart(2, "0")}Z`,
    });
    try {
      seedDiagnosticActivity(engine);

      const twilioAdmin: TwilioAdminAdapter = {
        fetchCallEvents: async ({ callSid }) => [
          {
            callSid: callSid ?? "CA_OUT_DIAG",
            status: "in-progress",
            direction: "outbound-api",
            timestamp: "2026-12-05T10:00:05Z",
          },
        ],
        listActiveCalls: async () => [],
        hangupCall: async () => {},
        unbindNumberWebhooks: async () => {},
        releasePhoneNumber: async () => {},
        fetchUsageSummary: async () => ({ totalUsd: "1.42", callCount: 4 }),
      };

      const bySid = await runDiag({
        engine,
        twilioAdmin,
        sid: "CA_OUT_DIAG",
        secretsToRedact: [SYNTHETIC_AUTH_TOKEN],
      });

      expect(bySid.platformStatus).toBe("OK");
      expect(bySid.correlatedCaseIds).toEqual(["case-diag-01"]);
      expect(bySid.platformEvents).toHaveLength(1);
      expect(bySid.timeline.map((e) => e.category)).toEqual(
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
      // Verify deterministic chronological ordering
      for (let i = 1; i < bySid.timeline.length; i++) {
        expect(bySid.timeline[i]!.createdAt >= bySid.timeline[i - 1]!.createdAt).toBe(true);
      }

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

  test("diag labels Twilio platform events UNKNOWN when Twilio REST fails and redacts synthetic Auth Token, PIN digits, and PIN transcripts with positive controls", async () => {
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

      const report = await runDiag({
        engine,
        twilioAdmin: failingAdmin,
        sid: "CA_OUT_DIAG",
        secretsToRedact: [SYNTHETIC_AUTH_TOKEN],
      });

      expect(report.platformStatus).toBe("UNKNOWN");
      expect(report.platformEvents).toEqual([]);
      expect(report.timeline.length).toBeGreaterThan(0);

      // Positive control: allowlisted DTMF verdict is present
      expect(report.timeline.some((r) => r.category === "DTMF_STAGE" && r.verdict === "mismatch")).toBe(true);

      // Boolean redaction assertions (never dump raw logs)
      const serialized = JSON.stringify(report);
      expect(serialized.includes(SYNTHETIC_PIN)).toBe(false);
      expect(serialized.includes("PIN_TRANSCRIPT_SECRET")).toBe(false);
      expect(serialized.includes(SYNTHETIC_AUTH_TOKEN)).toBe(false);
    } finally {
      engine.close();
    }
  });

  test("teardown persists global kill switch blocking new outbound calls, hangs up active calls, unbinds webhooks, honors --release-number, and marks usage UNKNOWN on error", async () => {
    const engine = createPayGuardEngine({ dbPath: ":memory:" });
    try {
      engine.createCase(SAMPLE_CASE);

      const hungUp: string[] = [];
      let unboundSid: string | null = null;
      let releasedSid: string | null = null;

      const twilioAdmin: TwilioAdminAdapter = {
        fetchCallEvents: async () => [],
        listActiveCalls: async () => [
          { callSid: "CA_LIVE_1", status: "in-progress" },
          { callSid: "CA_LIVE_2", status: "ringing" },
        ],
        hangupCall: async (sid) => {
          if (sid === "CA_LIVE_1") {
            throw new Error(`hangup failed for ${SYNTHETIC_AUTH_TOKEN}`);
          }
          hungUp.push(sid);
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

      // Execute teardown: persists kill switch, continues past single hangup error, unbinds + releases, marks usage UNKNOWN
      const execReport = await runTeardown({
        engine,
        twilioAdmin,
        phoneNumberSid: "PN_TEST_01",
        releaseNumber: true,
        dryRun: false,
        secretsToRedact: [SYNTHETIC_AUTH_TOKEN],
      });
      expect(execReport.killSwitchActive).toBe(true);
      expect(engine.isKillSwitchActive()).toBe(true);
      expect(execReport.callsHungUp).toEqual(["CA_LIVE_2"]);
      expect(execReport.hangupErrors).toHaveLength(1);
      expect(execReport.webhooksUnbound).toBe(true);
      expect(unboundSid).toBe("PN_TEST_01");
      expect(execReport.numberReleased).toBe(true);
      expect(releasedSid).toBe("PN_TEST_01");
      expect(execReport.usage).toBe("UNKNOWN");
      expect(JSON.stringify(execReport).includes(SYNTHETIC_AUTH_TOKEN)).toBe(false);

      // Kill switch blocks all new outbound attempts immediately
      const blockedOutbound = engine.initiateOutbound("case-diag-01");
      expect(blockedOutbound.ok).toBe(false);
      expect(blockedOutbound.reason).toBe("KILL_SWITCH_ACTIVE");
    } finally {
      engine.close();
    }
  });
});

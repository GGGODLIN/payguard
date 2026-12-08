import { describe, expect, test } from "vitest";
import type { CasePublicFacts } from "../src/core/types.js";
import { createGroqLlmAdapter } from "../src/llm/groq-adapter.js";

const FAKE_KEY = "gsk-synthetic-test-only";
const FACTS: CasePublicFacts = {
  id: "case-llm-01",
  vendorName: "Northstar Freight",
  invoiceId: "DEMO-1042",
  amountUsd: "$4,850.00",
  oldBankLast4: "1104",
  newBankLast4: "9927",
  requesterName: "Alex Rivera",
};

type Recorded = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function sse(chunks: string[]): Response {
  const lines = chunks.map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(lines, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function fakeFetch(responses: Array<() => Response>, recorded: Recorded[]): typeof fetch {
  let call = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    recorded.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    const next = responses[call++];
    if (!next) throw new Error("unexpected extra fetch");
    return next();
  }) as typeof fetch;
}

describe("Spec §6/§7 gap — Groq-backed LLM adapter for grounded Q&A", () => {
  test("streams a grounded answer from the first model, signals the first token once, and keeps the case facts in the system prompt", async () => {
    const recorded: Recorded[] = [];
    const adapter = createGroqLlmAdapter({
      apiKey: FAKE_KEY,
      models: ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"],
      fetchImpl: fakeFetch([() => sse(["This is invoice ", "DEMO-1042, ", "requested by Alex Rivera."])], recorded),
    });
    let firstTokens = 0;

    const answer = await adapter.answer(FACTS, "Which invoice is this?", new AbortController().signal, () => {
      firstTokens += 1;
    });

    expect(answer).toBe("This is invoice DEMO-1042, requested by Alex Rivera.");
    expect(firstTokens).toBe(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(recorded[0]?.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(recorded[0]?.body).toEqual(
      expect.objectContaining({ model: "qwen/qwen3.8-27b", stream: true, reasoning_effort: "none" }),
    );
    const messages = recorded[0]?.body.messages as Array<{ role: string; content: string }>;
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    for (const fact of ["Northstar Freight", "DEMO-1042", "$4,850.00", "1104", "9927", "Alex Rivera"]) {
      expect(system.includes(fact)).toBe(true);
    }
    expect(messages.find((m) => m.role === "user")?.content).toBe("Which invoice is this?");
  });

  test("falls back to the next model when the first answers 429 before any token", async () => {
    const recorded: Recorded[] = [];
    const adapter = createGroqLlmAdapter({
      apiKey: FAKE_KEY,
      models: ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"],
      fetchImpl: fakeFetch(
        [() => new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429 }), () => sse(["Press 1 to enter the PIN."])],
        recorded,
      ),
    });

    const answer = await adapter.answer(FACTS, "What now?", new AbortController().signal);

    expect(answer).toBe("Press 1 to enter the PIN.");
    expect(recorded.map((r) => r.body.model)).toEqual(["qwen/qwen3.8-27b", "openai/gpt-oss-20b"]);
    expect(recorded[1]?.body).toEqual(expect.objectContaining({ reasoning_effort: "low" }));
  });

  test("tries the next Groq model after malformed SSE before the first token", async () => {
    const recorded: Recorded[] = [];
    const adapter = createGroqLlmAdapter({
      apiKey: FAKE_KEY,
      models: ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"],
      fetchImpl: fakeFetch([
        () => new Response("data: {broken}\n\n", { status: 200 }),
        () => sse(["Use the verification keypad."]),
      ], recorded),
    });
    const tokenModels: unknown[] = [];
    const answer = await adapter.answer(FACTS, "What now?", new AbortController().signal, () => {
      tokenModels.push(recorded.at(-1)?.body.model);
    });
    expect(answer).toBe("Use the verification keypad.");
    expect(recorded.map(({ body }) => body.model)).toEqual(["qwen/qwen3.8-27b", "openai/gpt-oss-20b"]);
    expect(tokenModels).toEqual(["openai/gpt-oss-20b"]);
  });

  test("propagates malformed SSE after the first token without switching Groq models", async () => {
    const recorded: Recorded[] = [];
    const adapter = createGroqLlmAdapter({
      apiKey: FAKE_KEY,
      models: ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"],
      fetchImpl: fakeFetch([
        () => new Response('data: {"choices":[{"delta":{"content":"First token"}}]}\n\ndata: {broken}\n\n', { status: 200 }),
        () => sse(["Another model's answer."]),
      ], recorded),
    });
    await expect(adapter.answer(FACTS, "What now?", new AbortController().signal)).rejects.toThrow(SyntaxError);
    expect(recorded.map(({ body }) => body.model)).toEqual(["qwen/qwen3.8-27b"]);
  });

  test("rejects without retrying when every model fails, and never puts the API key in the error", async () => {
    const recorded: Recorded[] = [];
    const adapter = createGroqLlmAdapter({
      apiKey: FAKE_KEY,
      models: ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"],
      fetchImpl: fakeFetch(
        [() => new Response("{}", { status: 503 }), () => new Response(`bad key ${FAKE_KEY}`, { status: 401 })],
        recorded,
      ),
    });

    let message = "";
    try {
      await adapter.answer(FACTS, "Hello?", new AbortController().signal);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toBe("LLM_UNAVAILABLE");
    expect(message.includes(FAKE_KEY)).toBe(false);
    expect(recorded).toHaveLength(2);
  });
});

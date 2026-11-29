import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { setupSchema } from "../../services/sqlite";
import { setTokenUsageDatabase } from "../../services/token-usage";

let requests: RequestInit[] = [];
let statuses: number[] = [];
let retryAfter = "1";
let hang = false;
const provider = createGoogleGenerativeAI({
  apiKey: "fixture-only-not-a-real-key",
  fetch: (async (_input: unknown, init?: RequestInit) => {
    requests.push(init!);
    if (hang) {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    const status = statuses.shift() ?? 200;
    const body = JSON.stringify(status === 200 ? {
      candidates: [{ content: { role: "model", parts: [{ text: "Complete analysis" }] }, finishReason: "STOP" }],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 3,
        cachedContentTokenCount: 4,
        thoughtsTokenCount: 2,
        toolUsePromptTokenCount: 1,
        totalTokenCount: 16,
      },
    } : { error: { code: status, message: "This model is currently experiencing high demand. Please try again later.", status: "UNAVAILABLE" } });
    const streaming = status === 200 && String(_input).includes(":streamGenerateContent");
    return new Response(streaming ? `data: ${body}\n\n` : body, {
      status,
      headers: {
        "content-type": streaming ? "text/event-stream" : "application/json",
        "retry-after-ms": retryAfter,
      },
    });
  }) as typeof fetch,
});
// Use the real AI SDK and Google adapter, but intercept every provider HTTP call.
mock.module("@ai-sdk/google", () => ({ google: provider }));
const { detectUserHeresy } = await import("../../services/heresy");
const input = { messages: ["Synthetic theological opinion"] };

beforeEach(() => { requests = []; statuses = []; retryAfter = "1"; hang = false; });
afterEach(() => mock.restore());

describe("real SDK /my_heresy retry policy with mocked HTTP", () => {
  it.each([false, true])("records one usage row after a retry with streaming=%s", async (streaming) => {
    using db = new Database(":memory:");
    setupSchema(db);
    setTokenUsageDatabase(db);
    statuses = [503, 200];
    try {
      const options = streaming ? { onPartialText: () => {} } : undefined;
      expect((await detectUserHeresy(input, options)).text).toBe("Complete analysis");
      expect(requests).toHaveLength(2);
      expect(db.query("SELECT * FROM llm_token_usage").all()).toEqual([
        {
          id: 1, recorded_at: expect.any(Number),
          operation: "/my_heresy", provider: "google", model: "gemini-4-hydrogen",
          service_tier: "flex", input_tokens: 10, output_tokens: 5, total_tokens: 16,
          cached_input_tokens: 4, reasoning_tokens: 2, tool_input_tokens: 1,
          google_search_queries: null,
        },
      ]);
    } finally {
      setTokenUsageDatabase(undefined);
    }
  });

  it("recovers from one saturation failure on the same model and Flex tier", async () => {
    statuses = [503, 200];
    expect((await detectUserHeresy(input)).text).toBe("Complete analysis");
    expect(requests).toHaveLength(2);
    expect(requests.map((r) => JSON.parse(r.body as string).serviceTier)).toEqual(["flex", "flex"]);
  });

  it("stops after two calls when saturation persists", async () => {
    statuses = [503, 503, 200];
    await expect(detectUserHeresy(input)).rejects.toMatchObject({
      name: "AI_RetryError", lastError: { statusCode: 503 },
    });
    expect(requests).toHaveLength(2);
  });

  it("recovers from a transient rate limit", async () => {
    statuses = [429, 200];
    expect((await detectUserHeresy(input)).text).toBe("Complete analysis");
    expect(requests).toHaveLength(2);
  });

  it.each([400, 401, 403, 404])("does not retry terminal HTTP %i", async (status) => {
    statuses = [status, 200];
    await expect(detectUserHeresy(input)).rejects.toMatchObject({ statusCode: status });
    expect(requests).toHaveLength(1);
  });

  function accelerateDeadlineTimers() {
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const delays: number[] = [];
    spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
      delays.push(delay);
      return originalTimeout(delay === 60_000 ? 30 : delay);
    });
    return delays;
  }

  it("aborts a stalled provider request at the total deadline without retrying", async () => {
    hang = true;
    const delays = accelerateDeadlineTimers();
    expect((await detectUserHeresy(input).catch((error) => error)).name).toBe("TimeoutError");
    expect(delays).toEqual([60_000]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal?.aborted).toBe(true);
  });

  it("includes Retry-After backoff in the overall deadline", async () => {
    statuses = [503, 200];
    retryAfter = "59000";
    const delays = accelerateDeadlineTimers();
    expect((await detectUserHeresy(input).catch((error) => error)).name).toBe("AbortError");
    expect(delays).toContain(60_000);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal?.reason.name).toBe("TimeoutError");
  });
});

// Exercise the installed provider without the service tests' module mocks.
it("sends Google Search for Hydrogen without unsupported-tool warnings", async () => {
  const result = await provider("gemini-4-hydrogen").doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "Find a source." }] }],
    tools: [{ type: "provider", id: "google.google_search", name: "google_search", args: {} }],
  });
  expect(JSON.parse(requests[0]!.body as string).tools).toEqual([{ googleSearch: {} }]);
  expect(result.warnings).toEqual([]);
});

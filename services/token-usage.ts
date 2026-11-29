import type { Database } from "bun:sqlite";

interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

let usageDatabase: Database | undefined;

export function setTokenUsageDatabase(database: Database | undefined): void {
  usageDatabase = database;
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

export function recordTokenUsage(call: {
  operation: string;
  provider: string;
  model: string;
  serviceTier?: string;
  inputTokens?: unknown;
  outputTokens?: unknown;
  totalTokens?: unknown;
  cachedInputTokens?: unknown;
  reasoningTokens?: unknown;
  toolInputTokens?: unknown;
  googleSearchQueries?: number;
}): void {
  if (!usageDatabase) {
    return;
  }

  const input = tokenCount(call.inputTokens);
  const output = tokenCount(call.outputTokens);
  const toolInput = tokenCount(call.toolInputTokens);
  const total = tokenCount(call.totalTokens) ??
    (input === null || output === null ? null : tokenCount(input + output + (toolInput ?? 0)));

  try {
    usageDatabase.run(
      `INSERT INTO llm_token_usage (
        operation, provider, model, service_tier, input_tokens, output_tokens,
        total_tokens, cached_input_tokens, reasoning_tokens, tool_input_tokens, google_search_queries
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        call.operation, call.provider, call.model, call.serviceTier ?? null,
        input, output, total, tokenCount(call.cachedInputTokens),
        tokenCount(call.reasoningTokens), toolInput, call.googleSearchQueries ?? null,
      ],
    );
  } catch (error) {
    console.warn(
      "Failed to record LLM usage:",
      call.operation,
      error instanceof Error ? error.name : "UnknownError",
    );
  }
}

export function logTokenUsage(
  command: string,
  usage?: TokenUsage,
  modelDetails?: { provider: string; model: string; tier: string },
) {
  if (!usage) return;

  console.log(`🧮 ${command} token usage:`, {
    ...modelDetails,
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    totalTokens: usage.totalTokens ?? null,
  });
}

import { generateText, streamText } from "ai";
import { GOOGLE_MODEL_BASIC } from "../constants";
import { tryAntigravity } from "./antigravity";
import { recordTokenUsage } from "./token-usage";

export interface PartialTextOptions {
  onPartialText?: (text: string) => Promise<void> | void;
  validateAntigravityText?: (text: string) => void;
}

export interface LoggedTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface GeneratedTextResponse {
  text: string;
  sources: unknown;
  providerMetadata: unknown;
  usage: LoggedTokenUsage | undefined;
  antigravity?: true;
}

function acceptsAntigravityText(text: string, validate?: (text: string) => void): boolean {
  try {
    validate?.(text);
    return true;
  } catch {
    return false;
  }
}

export async function generateTextResponse(
  operation: string,
  request: Parameters<typeof generateText>[0],
  options?: PartialTextOptions,
): Promise<GeneratedTextResponse> {
  const { model, system, messages, tools } = request;
  const modelId = typeof model === "string" ? model : model.modelId;
  const toolNames = Object.keys(tools ?? {});
  const webSearch = toolNames.length === 1 &&
    (toolNames[0] === "google_search" || toolNames[0] === "web_search");
  let abortSignal = request.abortSignal;
  if (process.env.ANTIGRAVITY_ACP_PATH?.trim() &&
      typeof system === "string" && (toolNames.length === 0 || webSearch) && messages?.length &&
      messages.every(message => message.role === "user" && typeof message.content === "string")) {
    const totalMs = typeof request.timeout === "number" ? request.timeout : request.timeout?.totalMs;
    if (totalMs !== undefined) {
      const totalDeadline = AbortSignal.timeout(totalMs);
      abortSignal = abortSignal ? AbortSignal.any([abortSignal, totalDeadline]) : totalDeadline;
    }
    abortSignal?.throwIfAborted();
    const instructions = request.maxOutputTokens
      ? `${system}\n\nKeep the response within ${request.maxOutputTokens} tokens.`
      : system;
    const response = await tryAntigravity(
      instructions,
      messages.map(message => String(message.content)),
      { webSearch, fast: modelId === GOOGLE_MODEL_BASIC, signal: abortSignal },
    );
    abortSignal?.throwIfAborted();
    if (response) {
      recordTokenUsage({ operation, provider: "antigravity", model: response.model });
      if (response.refused || ((!webSearch || response.sources.length > 0) &&
          acceptsAntigravityText(response.text, options?.validateAntigravityText))) {
        return {
          text: response.text,
          sources: response.sources,
          providerMetadata: undefined,
          usage: undefined,
          antigravity: true,
        };
      }
    }
  }

  const trackedRequest: typeof request = {
    ...request,
    abortSignal,
    onStepFinish: (step) => {
      const provider = step.model.provider.replace(/\..*$/, "");
      const googleMetadata = step.providerMetadata?.google;
      const grounding = googleMetadata?.groundingMetadata;
      const queries = grounding && typeof grounding === "object" && !Array.isArray(grounding)
        ? grounding.webSearchQueries
        : undefined;
      const serviceTier = googleMetadata?.serviceTier ?? request.providerOptions?.google?.serviceTier;
      // The xAI adapter supplies zeroes when the provider omits usage.
      const usage = provider === "xai" && !step.usage.raw ? undefined : step.usage;
      recordTokenUsage({
        operation,
        provider,
        model: step.model.modelId,
        serviceTier: typeof serviceTier === "string"
          ? serviceTier === "unspecified" ? "standard" : serviceTier
          : undefined,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        totalTokens: usage?.raw?.totalTokenCount ?? usage?.raw?.total_tokens,
        cachedInputTokens: usage?.inputTokenDetails.cacheReadTokens,
        reasoningTokens: usage?.outputTokenDetails.reasoningTokens,
        toolInputTokens: usage?.raw?.toolUsePromptTokenCount,
        googleSearchQueries: Array.isArray(queries) ? queries.length : undefined,
      });
      return request.onStepFinish?.(step);
    },
  };

  if (!options?.onPartialText) {
    const { text, sources, providerMetadata, usage } =
      await generateText(trackedRequest);
    return { text, sources, providerMetadata, usage };
  }

  const result = streamText(trackedRequest);
  let streamedText = "";

  for await (const textPart of result.textStream) {
    streamedText += textPart;
    await options.onPartialText(streamedText);
  }

  const [text, sources, providerMetadata, usage] = await Promise.all([
    result.text,
    result.sources,
    result.providerMetadata,
    result.totalUsage,
  ]);

  return { text, sources, providerMetadata, usage };
}

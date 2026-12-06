import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

const DEFAULT_DEADLINE_MS = 30_000;
const WEB_SEARCH_DEADLINE_MS = 60_000;
const RETRY_DELAY_MS = 60_000;
const MAX_STDOUT_BYTES = 256 * 1024;
type WebSource = { sourceType: "url"; url: string };
type PromptOptions = { webSearch?: boolean; fast?: boolean; signal?: AbortSignal };
let cooldown: { binary: string; until: number } | undefined;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function addSearchLinks(sources: Map<string, WebSource>, output: unknown): void {
  if (sources.size >= 8) return;
  const serialized = typeof output === "string" ? output : JSON.stringify(output) ?? "";
  for (const match of serialized.matchAll(/https?:\/\/[^\s"<>()\\\[\]{}]+/g)) {
    const url = URL.parse(match[0].replace(/[.,;:]+$/, ""));
    if (url && !url.username && !url.password) {
      sources.set(url.href, { sourceType: "url", url: url.href });
    }
    if (sources.size >= 8) break;
  }
}

function isWebSearchRequest(tool: Record<string, unknown> | undefined): boolean {
  return tool?.name === "search_web" ||
    (tool?.name == null && tool?.kind === "search" && typeof asObject(tool.rawInput)?.query === "string");
}

function readSelector(result: Record<string, unknown> | undefined, category: string) {
  return Array.isArray(result?.configOptions)
    ? result.configOptions.map(asObject).find(option =>
      option?.category === category || option?.id === category)
    : undefined;
}

function selectValues(options: unknown) {
  if (!Array.isArray(options)) return [];
  return options.map(asObject).flatMap(option =>
    (Array.isArray(option?.options) ? option.options.map(asObject) : [option])
      .map(item => item?.value));
}

function preferredModel(options: unknown, fast: boolean | undefined): string | undefined {
  const models = selectValues(options);
  const choices = fast
    ? ["gemini-3.8-flash-low", "gemini-3.8-flash", "gemini-4-hydrogen-low", "gemini-4-hydrogen"]
    : ["gemini-4-hydrogen-medium", "gemini-4-hydrogen"];
  return choices.find(choice => models.includes(choice));
}

async function promptAgent(
  binary: string,
  cwd: string,
  agentName: string,
  messages: string[],
  { webSearch, fast, signal }: PromptOptions,
) {
  signal?.throwIfAborted();
  const child = spawn(binary, ["acp", "--agent", agentName, "--sandbox", "--disable-telemetry"], {
    cwd,
    // Keep the saved Antigravity sign-in available without forwarding bot or API credentials.
    env: { HOME: homedir(), PATH: process.env.PATH, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stop = () => {
    lines.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill("SIGKILL");
  };
  const timer = setTimeout(stop, webSearch ? WEB_SEARCH_DEADLINE_MS : DEFAULT_DEADLINE_MS);
  signal?.addEventListener("abort", stop, { once: true });
  child.once("error", stop);
  child.stdin.on("error", stop);
  let receivedBytes = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_STDOUT_BYTES) stop();
  });

  const send = (message: object) => child.stdin.write(JSON.stringify({
    jsonrpc: "2.0",
    ...message,
  }) + "\n");

  let sessionId: string | undefined;
  let expectedId = 1;
  let pendingSetting: "model" | "thought_level" | undefined;
  let model = "unknown";
  let text = "";
  const searchCalls = new Map<string, { status?: string; links: Map<string, WebSource> }>();
  const sendPrompt = () => send({ id: expectedId, method: "session/prompt", params: {
    sessionId,
    prompt: messages.map(text => ({ type: "text", text })),
  } });
  const setOption = (category: "model" | "thought_level", configId: string, value: string) => {
    pendingSetting = category;
    send({ id: expectedId, method: "session/set_config_option", params: { sessionId, configId, value } });
  };
  const setThoughtLevelOrPrompt = (result: Record<string, unknown> | undefined) => {
    const selector = readSelector(result, "thought_level");
    const value = fast ? "low" : "medium";
    if (typeof selector?.id === "string" && selector.currentValue !== value &&
        selectValues(selector.options).includes(value)) {
      setOption("thought_level", selector.id, value);
    } else {
      sendPrompt();
    }
  };
  try {
    send({ id: 1, method: "initialize", params: {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "veritheo", version: "1.0.0" },
    } });
    for await (const line of lines) {
      if (receivedBytes > MAX_STDOUT_BYTES) return undefined;
      const message = asObject(JSON.parse(line));
      if (message?.jsonrpc !== "2.0") return undefined;
      const result = asObject(message.result);
      if (typeof message.method === "string") {
        const params = asObject(message.params);
        if (typeof message.id === "string" || typeof message.id === "number") {
          const tool = asObject(params?.toolCall);
          if (message.method === "session/request_permission" && webSearch && sessionId &&
              params?.sessionId === sessionId && isWebSearchRequest(tool) &&
              Array.isArray(params.options)) {
            const option = params.options.map(asObject).find(option => option?.kind === "allow_once");
            if (typeof option?.optionId === "string") {
              send({ id: message.id, result: { outcome: { outcome: "selected", optionId: option.optionId } } });
              continue;
            }
          }
          send(message.method === "session/request_permission"
            ? { id: message.id, result: { outcome: { outcome: "cancelled" } } }
            : { id: message.id, error: { code: -32601, message: "Method not available" } });
          return undefined;
        }
        if (message.method !== "session/update" || !sessionId || params?.sessionId !== sessionId) {
          continue;
        }
        const update = asObject(params.update);
        const content = asObject(update?.content);
        if (update?.sessionUpdate === "config_option_update") {
          const currentModel = readSelector(update, "model")?.currentValue;
          if (typeof currentModel === "string") model = currentModel;
        }
        if (update?.sessionUpdate === "agent_message_chunk" &&
            content?.type === "text" && typeof content.text === "string") {
          text += content.text;
        }
        if (webSearch && typeof update?.toolCallId === "string" &&
            (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
          const { toolCallId, name, kind, status, rawOutput, content } = update;
          if (typeof name === "string" && name !== "search_web") {
            searchCalls.delete(toolCallId);
            continue;
          }
          let call = searchCalls.get(toolCallId);
          if (!call && (name === "search_web" || kind === "search")) {
            call = { links: new Map() };
            searchCalls.set(toolCallId, call);
          }
          if (call) {
            if (typeof status === "string") call.status = status;
            addSearchLinks(call.links, [rawOutput, content]);
          }
        }
        continue;
      }

      if (message.error || message.id !== expectedId) return undefined;
      expectedId++;
      if (message.id === 1 && result?.protocolVersion === 1) {
        send({ id: 2, method: "session/new", params: { cwd, mcpServers: [] } });
      } else if (message.id === 2 && typeof result?.sessionId === "string") {
        sessionId = result.sessionId;
        const selector = readSelector(result, "model");
        const currentModel = selector?.currentValue ?? asObject(result.models)?.currentModelId;
        if (typeof currentModel === "string") model = currentModel;
        const selected = preferredModel(selector?.options, fast);
        if (selected && typeof selector?.id === "string" && selected !== model) {
          setOption("model", selector.id, selected);
        } else {
          setThoughtLevelOrPrompt(result);
        }
      } else if (pendingSetting === "model") {
        pendingSetting = undefined;
        const currentModel = readSelector(result, "model")?.currentValue;
        if (typeof currentModel === "string") model = currentModel;
        setThoughtLevelOrPrompt(result);
      } else if (pendingSetting === "thought_level") {
        pendingSetting = undefined;
        sendPrompt();
      } else if (sessionId) {
        // An explicit refusal is a completed response, even when it has no text.
        if (result?.stopReason === "refusal" ||
            (result?.stopReason === "end_turn" && text.trim())) {
          const sources = new Map<string, WebSource>();
          let completedSearch = false;
          for (const call of searchCalls.values()) {
            if (call.status === "completed") {
              completedSearch = true;
              for (const [url, source] of call.links) sources.set(url, source);
            }
          }
          // agy 1.5.20 may report search completion without exposing tool output over ACP.
          if (completedSearch && sources.size === 0) addSearchLinks(sources, text);
          return { text, model, sources: [...sources.values()].slice(0, 8), refused: result.stopReason === "refusal" };
        }
        return undefined;
      } else {
        return undefined;
      }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    stop();
  }
}

export async function tryAntigravity(system: string, messages: string[], options: PromptOptions = {}) {
  const binary = process.env.ANTIGRAVITY_ACP_PATH?.trim();
  if (!binary || !isAbsolute(binary) ||
      (cooldown?.binary === binary && cooldown.until > Date.now())) {
    return undefined;
  }

  let cwd: string | undefined;
  try {
    cwd = await mkdtemp(join(await realpath(tmpdir()), "veritheo-acp-"));
    const agentName = basename(cwd).toLowerCase();
    const agents = join(cwd, ".agents", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, agentName + ".md"), `---
name: ${agentName}
description: Generates text responses for Veritheo.
mainAgent: true
subagent: false
tools: ${options.webSearch ? "[search_web]" : "[]"}
commandExecutionPolicy: "off"
excludeDefaultComponents: true
inheritMcp: false
inheritCustomizations: false
---
${system}
${options.webSearch ? "\nUse search_web to verify the answer. Cite the exact public URLs returned by that search in your final answer." : ""}
`);
    const response = await promptAgent(binary, cwd, agentName, messages, options);
    if (response) return response;
  } catch {
    // Avoid logging prompts, response text, and CLI diagnostics.
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
  if (options.signal?.aborted) return undefined;
  cooldown = { binary, until: Date.now() + RETRY_DELAY_MS };
  console.warn("Antigravity ACP unavailable. Using Gemini API.");
  return undefined;
}

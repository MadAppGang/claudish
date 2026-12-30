// Nothing Claude Code sends is dropped silently on the way to the wire.
//
// One request that holds every kind of piece Claude Code really sends goes
// through `ComposedHandler.handle` once per wire format, and the test reads the
// body claudish puts on the wire. Each piece carries its own marker string.
// For every format: each marker the format can carry is in the body, in
// conversation order, and every tool call keeps its own result. A marker the
// format cannot carry is listed in that format's `limits` with the reason; a
// marker that is missing and not listed fails the test, and so does a listed
// limit that stops being true.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "hono";
import { AnthropicAPIFormat } from "../adapters/anthropic-api-format.js";
import type { BaseAPIFormat } from "../adapters/base-api-format.js";
import { CodexAPIFormat } from "../adapters/codex-api-format.js";
import { DevinAPIFormat } from "../adapters/devin-api-format.js";
import { GeminiAPIFormat } from "../adapters/gemini-api-format.js";
import { LiteLLMAPIFormat } from "../adapters/litellm-api-format.js";
import { LocalModelAdapter } from "../adapters/local-adapter.js";
import * as modelCatalog from "../adapters/model-catalog.js";
import { OllamaAPIFormat } from "../adapters/ollama-api-format.js";
import { OpenAIAPIFormat } from "../adapters/openai-api-format.js";
import { OpenRouterAPIFormat } from "../adapters/openrouter-api-format.js";
import * as logger from "../logger.js";
import type { DiskCacheV3 } from "../providers/all-models-cache.js";
import {
  AntigravityConversations,
  buildAntigravityEnvelope,
} from "../providers/antigravity-envelope.js";
import type { ResolvedConnection } from "../providers/connection-resolver.js";
import type { WireApi } from "../providers/connection-wire.js";
import { OllamaProviderTransport } from "../providers/transport/ollamacloud.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler, type ComposedHandlerOptions } from "./composed-handler.js";
import { convertMessagesToOpenAI } from "./shared/format/openai-messages.js";
import type { RemoteProvider } from "./shared/remote-provider-types.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const WIRE_URL = "http://wire.test/v1";
// base64 of "IMAGE-MARK"; the marker is the encoded data itself.
const IMAGE_DATA = "SU1BR0UtTUFSSw==";

const M = {
  SYS_A: "SYS-BLOCK-A",
  SYS_B: "SYS-BLOCK-B",
  TOOL_DESC_READ: "TOOL-DESC-READ",
  TOOL_DESC_GREP: "TOOL-DESC-GREP",
  SCHEMA_DEEP: "SCHEMA-DEEP-MARK",
  USER_FIRST: "USER-FIRST",
  IMAGE: IMAGE_DATA,
  THINKING: "THINKING-MARK",
  ASSIST_TEXT: "ASSIST-BEFORE-TOOLS",
  RESULT_A: "RESULT-A",
  NOTIFY: "NOTIFY-BETWEEN-RESULTS",
  RESULT_B: "RESULT-B-ERROR",
  TOOL_REF: "DEFERRED-TOOL-REF",
  // base64 of "DOCUMENT-MARK"
  DOCUMENT: "RE9DVU1FTlQtTUFSSw==",
  TOOL_ADDITION: "TOOL-ADDITION-MARK",
  ASSIST_SECOND: "ASSIST-SECOND",
  INLINE_MID: "INLINE-SYSTEM-MID",
  USER_LAST: "USER-LAST",
} as const;
type Piece = keyof typeof M;

/**
 * The order the conversation markers must have inside the conversation part of
 * the body. The notification arrives between the two results, but step 2c
 * holds text that arrives inside an open tool round until the round's last
 * result (`inline-system.ts`), so on the wire it follows RESULT_B.
 */
const WIRE_ORDER: Piece[] = [
  "USER_FIRST",
  "ASSIST_TEXT",
  "RESULT_A",
  "RESULT_B",
  "NOTIFY",
  "ASSIST_SECOND",
  "INLINE_MID",
  "USER_LAST",
];

/** Everything Claude Code sends, one piece each, in its own shape. */
function fullRequest(model: string, extraBeforeLast: unknown[] = []) {
  return {
    model,
    max_tokens: 64,
    system: [
      { type: "text", text: M.SYS_A },
      { type: "text", text: M.SYS_B, cache_control: { type: "ephemeral" } },
    ],
    tools: [
      {
        name: "Read",
        description: M.TOOL_DESC_READ,
        input_schema: {
          type: "object",
          properties: {
            file_path: { type: "string" },
            opts: {
              type: "object",
              properties: {
                ranges: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: { deep: { type: "string", description: M.SCHEMA_DEEP } },
                  },
                },
              },
            },
          },
          required: ["file_path"],
        },
      },
      {
        name: "Grep",
        description: M.TOOL_DESC_GREP,
        input_schema: { type: "object", properties: { pattern: { type: "string" } } },
      },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: M.USER_FIRST },
          { type: "image", source: { type: "base64", media_type: "image/png", data: IMAGE_DATA } },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: M.THINKING, signature: "sig" },
          { type: "text", text: M.ASSIST_TEXT },
          { type: "text", text: "" },
          { type: "tool_use", id: "toolu_A", name: "Read", input: { file_path: "/a" } },
          { type: "tool_use", id: "toolu_B", name: "Grep", input: { pattern: "x" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_A", content: M.RESULT_A }],
      },
      { role: "system", content: M.NOTIFY },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_B",
            is_error: true,
            content: [
              { type: "text", text: M.RESULT_B },
              // What ToolSearch returns: a reference to a deferred tool.
              { type: "tool_reference", tool_name: M.TOOL_REF },
              // What Read returns for a PDF.
              {
                type: "document",
                source: { type: "base64", media_type: "application/pdf", data: M.DOCUMENT },
              },
            ],
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: M.ASSIST_SECOND }] },
      {
        role: "system",
        content: [
          { type: "text", text: M.INLINE_MID },
          // A tool definition added mid-session.
          {
            type: "tool_addition",
            tool: {
              definition: {
                name: "DeferredTool",
                description: M.TOOL_ADDITION,
                input_schema: { type: "object", properties: {} },
              },
            },
          },
        ],
      },
      ...extraBeforeLast,
      { role: "user", content: M.USER_LAST },
    ],
  };
}

/**
 * The shape of a captured Claude Code request (a 15-hour session over `ag@`):
 * one Read call, its string result, then a background-task notification as a
 * `role: "system"` message, which is the last message of that request. The
 * text here is synthetic.
 */
function taskNotificationRequest(model: string) {
  return {
    model,
    max_tokens: 64,
    system: "BASE-SYSTEM",
    tools: [
      {
        name: "Read",
        description: "Reads a file.",
        input_schema: { type: "object", properties: { file_path: { type: "string" } } },
      },
    ],
    messages: [
      { role: "user", content: "TASK-USER-ASK" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_R", name: "Read", input: { file_path: "/f" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_R", content: "TASK-READ-RESULT" }],
      },
      {
        role: "system",
        content:
          "<task-notification>\nBackground task TASK-DONE-MARK completed with exit code 0.\n</task-notification>",
      },
    ],
  };
}

/** Two calls of the same tool whose results arrive in the other order. */
function outOfOrderRequest(model: string) {
  return {
    model,
    max_tokens: 64,
    system: "BASE-SYSTEM",
    tools: [
      {
        name: "Read",
        description: "Reads a file.",
        input_schema: { type: "object", properties: { file_path: { type: "string" } } },
      },
    ],
    messages: [
      { role: "user", content: "read both" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_A", name: "Read", input: { file_path: "/a" } },
          { type: "tool_use", id: "toolu_B", name: "Read", input: { file_path: "/b" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_B", content: "CONTENT-OF-B" },
          { type: "tool_result", tool_use_id: "toolu_A", content: "CONTENT-OF-A" },
        ],
      },
    ],
  };
}

/** One call and one result with `content`, the last message of the request. */
function oneResultRequest(model: string, content: unknown, failed = false) {
  const flag = failed ? { is_error: true } : {};
  return {
    model,
    max_tokens: 64,
    system: "BASE-SYSTEM",
    tools: [{ name: "Probe", description: "Probes.", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: "probe" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_R", name: "Probe", input: { x: 1 } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_R", content, ...flag }],
      },
    ],
  };
}

function makeContext(): Context {
  return {
    req: { header: () => ({}) },
    header: () => {},
    body: (body: BodyInit | null, init?: ResponseInit) => new Response(body, init),
    json: (body: unknown, status?: number) =>
      new Response(JSON.stringify(body), { status: status ?? 200 }),
  } as unknown as Context;
}

function transportNamed(name: string, transformPayload?: (payload: any) => any): ProviderTransport {
  return {
    name,
    ...(transformPayload && { transformPayload }),
    displayName: name,
    streamFormat: "openai-sse",
    getEndpoint: () => WIRE_URL,
    getHeaders: async () => ({}),
  } as unknown as ProviderTransport;
}

/** What `wire` needs to know about a route. */
interface Route {
  provider: string;
  model: string;
  adapter?: () => BaseAPIFormat;
  transformPayload?: (payload: any) => any;
  /** The catalog connection and the catalog it is read from. */
  options?: Pick<ComposedHandlerOptions, "connection" | "catalogCachePath">;
}

/**
 * Sends one request and returns the parsed body sent to the wire endpoint and
 * the log lines written on the way. A non-vision route first calls the vision
 * proxy; only the call to the transport's endpoint is the wire body. At "debug"
 * the handler also logs the last user message, so the level is fixed here and
 * not left to what ran before in the process.
 */
async function wire(
  format: Route,
  request: unknown,
  logLevel: "debug" | "info" = "info"
): Promise<{ body: any; lines: string[] }> {
  const sent: { url: string; body: string }[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ error: { message: "stop" } }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const adapter = format.adapter?.();
  const handler = new ComposedHandler(
    transportNamed(format.provider, format.transformPayload),
    format.model,
    format.model,
    8080,
    { ...(adapter && { adapter }), ...format.options }
  );
  const level = spyOn(logger, "getLogLevel").mockReturnValue(logLevel);
  const logged = spyOn(logger, "log");
  try {
    await handler.handle(makeContext(), request);
    const bodies = sent.filter((s) => s.url === WIRE_URL);
    expect(bodies.length).toBeGreaterThan(0);
    return {
      body: JSON.parse(bodies[0].body),
      lines: logged.mock.calls.map((call) => String(call[0])),
    };
  } finally {
    logged.mockRestore();
    level.mockRestore();
  }
}

const wireBody = async (format: Route, request: unknown) => (await wire(format, request)).body;

/** The one line a request writes about content that no wire field carries. */
const notSentLines = (lines: string[]) => lines.filter((line) => line.includes("not sent:"));

/** How many blocks of `type` that line reports; 0 when it names none. */
function notSentCount(lines: string[], type: string): number {
  const counts = notSentLines(lines).flatMap((line) =>
    [...line.matchAll(/([\w-]+) x(\d+)/g)].filter((m) => m[1] === type).map((m) => Number(m[2]))
  );
  return counts.reduce((sum, count) => sum + count, 0);
}

/**
 * Every empty text part or empty message content in `body`. A tool result is
 * skipped: it stays, empty or not, because its call needs an answer.
 */
function emptyTexts(node: any, path = "body"): string[] {
  if (Array.isArray(node)) return node.flatMap((item, i) => emptyTexts(item, `${path}[${i}]`));
  if (!node || typeof node !== "object") return [];
  const isToolResult =
    node.type === "tool_result" ||
    node.type === "function_call_output" ||
    node.role === "tool" ||
    node.role === "tool_result" ||
    node.functionResponse !== undefined;
  if (isToolResult) return [];
  return Object.entries(node).flatMap(([key, value]) => {
    const isContent = key === "text" || key === "content" || key === "parts";
    const isEmpty = value === "" || (Array.isArray(value) && value.length === 0);
    return isContent && isEmpty ? [`${path}.${key}`] : emptyTexts(value, `${path}.${key}`);
  });
}

/** One tool call as the wire carries it, with the result the wire binds to it. */
interface Pair {
  name: string;
  args: unknown;
  result: string;
}
/**
 * Reads every tool call from the body and binds each result to its call: by id
 * where the wire has ids, by position where it has none. A result with no call
 * fails; a call with no result has `result: ""`.
 */
type PairReader = (body: any) => Record<string, Pair>;

const flat = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

function bindById(
  calls: { id: string; name: string; args: unknown }[],
  results: { id: string; text: string }[]
): Record<string, Pair> {
  const out: Record<string, Pair> = {};
  for (const c of calls) out[c.id] = { name: c.name, args: c.args, result: "" };
  for (const r of results) {
    expect(out[r.id]).toBeDefined();
    out[r.id].result += r.text;
  }
  return out;
}

const chatPairs: PairReader = (body) =>
  bindById(
    body.messages.flatMap((m: any) =>
      (m.tool_calls ?? []).map((c: any) => ({
        id: c.id,
        name: c.function.name,
        args: JSON.parse(c.function.arguments),
      }))
    ),
    body.messages
      .filter((m: any) => m.role === "tool")
      .map((m: any) => ({ id: m.tool_call_id, text: flat(m.content) }))
  );

const responsesPairs: PairReader = (body) =>
  bindById(
    body.input
      .filter((i: any) => i.type === "function_call")
      .map((i: any) => ({ id: i.call_id, name: i.name, args: JSON.parse(i.arguments) })),
    body.input
      .filter((i: any) => i.type === "function_call_output")
      .map((i: any) => ({ id: i.call_id, text: flat(i.output) }))
  );

const anthropicPairs: PairReader = (body) => {
  const blocks = body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
  return bindById(
    blocks
      .filter((b: any) => b.type === "tool_use")
      .map((b: any) => ({ id: b.id, name: b.name, args: b.input })),
    blocks
      .filter((b: any) => b.type === "tool_result")
      .map((b: any) => ({ id: b.tool_use_id, text: flat(b.content) }))
  );
};

const devinPairs: PairReader = (body) =>
  bindById(
    body.messages
      .filter((m: any) => m.toolCall)
      .map((m: any) => ({
        id: m.toolCall.id,
        name: m.toolCall.name,
        args: JSON.parse(m.toolCall.argumentsJson),
      })),
    body.messages
      .filter((m: any) => m.role === "tool_result")
      .map((m: any) => ({ id: m.toolCallId, text: m.text }))
  );

/**
 * Gemini's function responses carry the function NAME, not the call id, and
 * pair by position with the function calls of the model turn directly before
 * them. So every response of a round must sit in that one turn, and the n-th
 * response belongs to the n-th call. Keyed `<turn>:<position>`.
 */
const geminiPairs: PairReader = (body) => {
  const out: Record<string, Pair> = {};
  body.contents.forEach((content: any, turn: number) => {
    const calls = content.parts.filter((p: any) => p.functionCall);
    if (content.role !== "model" || calls.length === 0) return;
    const next = body.contents[turn + 1];
    expect(next?.role).toBe("user");
    const responses = next.parts.filter((p: any) => p.functionResponse);
    expect(responses).toHaveLength(calls.length);
    calls.forEach((call: any, i: number) => {
      expect(responses[i].functionResponse.name).toBe(call.functionCall.name);
      out[`${turn}:${i}`] = {
        name: call.functionCall.name,
        args: call.functionCall.args,
        result: flat(responses[i].functionResponse.response),
      };
    });
  });
  return out;
};

/**
 * Ollama's calls and results carry no id: the results of a round are the `tool`
 * messages right after its calls, in call order, each with the call's name.
 * Keyed `<message>:<position>`.
 */
const ollamaPairs: PairReader = (body) => {
  const out: Record<string, Pair> = {};
  body.messages.forEach((m: any, turn: number) => {
    const calls = m.tool_calls ?? [];
    const after = body.messages.slice(turn + 1);
    const end = after.findIndex((next: any) => next.role !== "tool");
    if (calls.length > 0) expect(end < 0 ? after.length : end).toBe(calls.length);
    calls.forEach((call: any, i: number) => {
      expect(after[i].tool_name).toBe(call.function.name);
      out[`${turn}:${i}`] = {
        name: call.function.name,
        args: call.function.arguments,
        result: after[i].content,
      };
    });
  });
  return out;
};

/**
 * The local adapter's simple mode numbers the calls of each tool over the whole
 * history and puts the number on both texts: `[Tool Call: X #1]: {args}` and
 * `[Tool Result: X #1]: …`. Keyed by that label.
 */
const labelledPairs: PairReader = (body) => {
  const paragraphs = body.messages.flatMap((m: any) => flat(m.content).split("\n\n"));
  const calls = [
    ...paragraphs.join("\n").matchAll(/^\[Tool Call: ((\S+) #\d+)\]: (\{[^\n]*\})$/gm),
  ];
  return bindById(
    calls.map((c) => ({ id: c[1], name: c[2], args: JSON.parse(c[3]) })),
    paragraphs
      .map((p: string) => p.match(/^\[Tool Result: (\S+ #\d+)\]: ([^]*)$/))
      .filter((m: RegExpMatchArray | null) => m !== null)
      .map((m: RegExpMatchArray) => ({ id: m[1], text: m[2] }))
  );
};

interface Format extends Route {
  label: string;
  /** The conversation part of the body: where the order is checked. */
  conversation: (body: any) => unknown;
  pairs: PairReader;
  /** The result each call must get, keyed as `pairs` keys it. */
  expectedPairs: Record<string, Pair>;
  /** Markers this format does not carry, each with the reason. */
  limits: Partial<Record<Piece, string>>;
  /** Text that stands in for a piece the format cannot carry. */
  standIns?: string[];
  /** Step 2e writes the image note, so step 2f finds a text to mark in an image-only result. */
  imageIsNoted?: true;
  /** `true`, or the reason only their order pairs results with calls on this wire (step 2f sets it). */
  outOfOrder: true | string;
  /** Whether the error flag of an `is_error` tool result is on the wire. */
  carriesErrorFlag: boolean;
  /**
   * The wire takes Claude's own message shape, so a role or a block type that
   * claudish does not know is sent as it came. Every other wire is converted.
   */
  claudeShaped?: true;
}

const CALL_A: Pair = { name: "Read", args: { file_path: "/a" }, result: M.RESULT_A };
const CALL_B: Pair = { name: "Grep", args: { pattern: "x" }, result: M.RESULT_B };
const BY_ID = { toolu_A: CALL_A, toolu_B: CALL_B };
// The calls are in `contents[1]`, the second turn.
const BY_GEMINI_TURN = { "1:0": CALL_A, "1:1": CALL_B };
// The calls are in `messages[2]`, after the system prompt and the first user turn.
const BY_OLLAMA_TURN = { "2:0": CALL_A, "2:1": CALL_B };
const BY_LABEL = { "Read #1": CALL_A, "Grep #1": CALL_B };

const chat = (
  label: string,
  provider: string,
  model: string,
  adapter?: () => BaseAPIFormat
): Format => ({
  label,
  provider,
  model,
  adapter,
  conversation: (b) => b.messages.slice(1),
  pairs: chatPairs,
  expectedPairs: BY_ID,
  limits: {},
  outOfOrder: true,
  carriesErrorFlag: false,
});

/** Limits of the handler, before any adapter runs. */
const EVERY_FORMAT_LIMITS: Partial<Record<Piece, string>> = {
  TOOL_ADDITION:
    "step 2c moves only the text of an inline system message (inline-system.ts); a tool_addition block is not carried",
};

const NO_THINKING_TEXT =
  "a thinking block is the model's own earlier reasoning; this wire takes none back as text";
const NO_IMAGES = "the route takes no image input";
const IMAGE_NOTE = "[image omitted: this model does not accept image input]";

/** The adapters are those the provider profiles, the wire handler and the handler set build. */
const FORMATS: Format[] = [
  chat("Chat Completions (no adapter: DefaultAPIFormat)", "sakana", "fugu-ultra"),
  chat("Chat Completions (OpenAIAPIFormat)", "openai", "gpt-6", () => new OpenAIAPIFormat("gpt-6")),
  chat(
    "OpenRouter (OpenRouterAPIFormat)",
    "openrouter",
    "vendor/model",
    () => new OpenRouterAPIFormat("vendor/model", { vendor: "" })
  ),
  chat(
    "LiteLLM (LiteLLMAPIFormat)",
    "litellm",
    "model",
    () => new LiteLLMAPIFormat("model", "http://wire.test")
  ),
  chat(
    "local (LocalModelAdapter)",
    "ollama",
    "llama4",
    () => new LocalModelAdapter("llama4", "ollama")
  ),
  {
    label: "local, simple mode (LocalModelAdapter on mlx)",
    provider: "mlx",
    model: "llama4",
    adapter: () => new LocalModelAdapter("llama4", "mlx"),
    conversation: (b) => b.messages.slice(1),
    pairs: labelledPairs,
    expectedPairs: BY_LABEL,
    limits: {
      THINKING: NO_THINKING_TEXT,
      IMAGE: "simple mode sends string content only; step 2e puts a note in its place",
    },
    standIns: [IMAGE_NOTE],
    imageIsNoted: true,
    outOfOrder: true,
    carriesErrorFlag: false,
  },
  {
    label: "Gemini (GeminiAPIFormat)",
    provider: "gemini",
    model: "gemini-4-carbon",
    adapter: () => new GeminiAPIFormat("gemini-4-carbon"),
    conversation: (b) => b.contents,
    pairs: geminiPairs,
    expectedPairs: BY_GEMINI_TURN,
    limits: {
      THINKING:
        "Gemini continues its reasoning from the thoughtSignature on each functionCall, not from thought text",
    },
    outOfOrder: true,
    carriesErrorFlag: false,
  },
  {
    label: "Responses (CodexAPIFormat)",
    provider: "openai-codex",
    model: "gpt-6.1-sol",
    adapter: () => new CodexAPIFormat("gpt-6.1-sol"),
    conversation: (b) => b.input,
    pairs: responsesPairs,
    expectedPairs: BY_ID,
    limits: {
      THINKING:
        "Responses replays the encrypted reasoning items it cached (reasoning-cache.ts), not thinking text",
    },
    outOfOrder: true,
    carriesErrorFlag: false,
  },
  {
    label: "Anthropic-shaped (AnthropicAPIFormat)",
    provider: "kimi-coding",
    model: "kimi-k3",
    adapter: () => new AnthropicAPIFormat("kimi-k3"),
    conversation: (b) => b.messages,
    pairs: anthropicPairs,
    expectedPairs: BY_ID,
    limits: {},
    outOfOrder: true,
    carriesErrorFlag: true,
    claudeShaped: true,
  },
  {
    label: "Devin (DevinAPIFormat)",
    provider: "devin",
    model: "swe-1.7",
    adapter: () => new DevinAPIFormat("swe-1.7"),
    // The first message is the relocated system prompt.
    conversation: (b) => b.messages.slice(1),
    pairs: devinPairs,
    expectedPairs: BY_ID,
    limits: {
      THINKING: NO_THINKING_TEXT,
      IMAGE: `${NO_IMAGES} (DevinAPIFormat.supportsVision); the handler puts a note in its place`,
      TOOL_DESC_READ:
        "the backend rejects Claude Code's Read description; claudish's own text replaces it (providers/devin/tool-descriptions.ts)",
    },
    standIns: ["[image omitted: this model does not accept image input]"],
    outOfOrder: true,
    carriesErrorFlag: false,
  },
  {
    label: "Ollama Cloud (OllamaAPIFormat)",
    provider: "ollama-cloud",
    model: "llama4",
    adapter: () => new OllamaAPIFormat("llama4"),
    conversation: (b) => b.messages.slice(1),
    pairs: ollamaPairs,
    expectedPairs: BY_OLLAMA_TURN,
    limits: {
      THINKING: NO_THINKING_TEXT,
      IMAGE: "this wire's messages are strings; step 2e puts a note in its place",
    },
    standIns: [IMAGE_NOTE],
    imageIsNoted: true,
    outOfOrder: true,
    carriesErrorFlag: false,
  },
];

/** The text of the only tool result on a converted wire; undefined when the field is missing. */
function onlyResultText(format: Format, body: any): string | undefined {
  if (format.pairs === geminiPairs) {
    const response = body.contents.flatMap((c: any) => c.parts).find((p: any) => p.functionResponse)
      .functionResponse.response;
    return Object.values(response)[0] as string | undefined;
  }
  const pairs = Object.values(format.pairs(body));
  expect(pairs).toHaveLength(1);
  return pairs[0].result;
}

/** The only tool_result block of a body in Claude's own message shape. */
const claudeResultOf = (body: any) =>
  body.messages.flatMap((m: any) => m.content).find((b: any) => b?.type === "tool_result");

/** What a converted wire puts before the text of a failed tool result. */
const FAILED = "[Tool error] ";
const FAILED_NO_TEXT = `${FAILED}The call failed and returned no text.`;
const text = (value: string) => ({ type: "text", text: value });

const DOCUMENT_NOTE = "[document omitted: this model does not accept document input]";
const NO_FILE_FACT = "no catalog fact says that this connection takes files; step 2e puts a note";

function expectInOrder(haystack: string, markers: string[]) {
  let at = -1;
  for (const marker of markers) {
    const next = haystack.indexOf(marker, at + 1);
    if (next <= at) throw new Error(`"${marker}" is not after the marker before it`);
    at = next;
  }
}

describe("every piece Claude Code sends reaches the wire, or a stated limit says why not", () => {
  for (const format of FORMATS) {
    describe(format.label, () => {
      test("every marker the format can carry is in the body, in conversation order", async () => {
        const body = await wireBody(format, fullRequest(format.model));
        const text = JSON.stringify(body);
        for (const piece of Object.keys(M) as Piece[]) {
          const reason = {
            ...EVERY_FORMAT_LIMITS,
            ...(!format.claudeShaped && { DOCUMENT: NO_FILE_FACT }),
            ...format.limits,
          }[piece];
          // A stated limit must still be true: a fix that starts carrying the
          // piece updates this table, so nobody widens it by accident.
          expect({ piece, onWire: text.includes(M[piece]), reason }).toEqual({
            piece,
            onWire: reason === undefined,
            reason,
          });
        }
        for (const standIn of format.standIns ?? []) expect(text).toContain(standIn);
        expect(text.includes(DOCUMENT_NOTE)).toBe(!format.claudeShaped);
        const conversation = JSON.stringify(format.conversation(body));
        expectInOrder(
          conversation,
          WIRE_ORDER.map((p) => M[p])
        );
      });

      test("every tool call keeps its own result", async () => {
        const body = await wireBody(format, fullRequest(format.model));
        const pairs = format.pairs(body);
        expect(Object.keys(pairs).sort()).toEqual(Object.keys(format.expectedPairs).sort());
        for (const [key, expected] of Object.entries(format.expectedPairs)) {
          expect({ name: pairs[key].name, args: pairs[key].args }).toEqual({
            name: expected.name,
            args: expected.args,
          });
          expect(pairs[key].result).toContain(expected.result);
        }
        // Each result is bound to one call only.
        expect(pairs[Object.keys(format.expectedPairs)[0]].result).not.toContain(M.RESULT_B);
      });

      test(`results that arrive out of call order still reach their own call${format.outOfOrder === true ? "" : " (paired by order alone)"}`, async () => {
        const body = await wireBody(format, outOfOrderRequest(format.model));
        const pairs = Object.values(format.pairs(body));
        // Which content each call got: "A", "B" or "?".
        const got = (path: string) => {
          const result =
            pairs.find((p) => (p.args as { file_path?: string }).file_path === path)?.result ?? "";
          return result.includes("CONTENT-OF-A")
            ? "A"
            : result.includes("CONTENT-OF-B")
              ? "B"
              : "?";
        };
        expect([got("/a"), got("/b")]).toEqual(["A", "B"]);
      });

      test("cache_control on the system prompt is on no wire (stated limit)", async () => {
        // transformOpenAIToClaude (step 1) joins a block-form system prompt into
        // one string before any adapter runs, so its cache breakpoint is gone on
        // every route (adapters.md, "keeps the SHAPE of system").
        const body = await wireBody(format, fullRequest(format.model));
        expect(JSON.stringify(body)).not.toContain("cache_control");
      });

      test(`the is_error flag is ${format.carriesErrorFlag ? "kept" : "not on this wire; the result text says so"}`, async () => {
        const body = await wireBody(format, fullRequest(format.model));
        const text = JSON.stringify(body);
        expect(text.includes('"is_error":true')).toBe(format.carriesErrorFlag);
        // One of the two results failed; only that one is marked.
        expect(text.split(FAILED).length - 1).toBe(format.carriesErrorFlag ? 0 : 1);
        const marked = format.carriesErrorFlag ? M.RESULT_B : `${FAILED}${M.RESULT_B}`;
        expect(JSON.stringify(format.pairs(body))).toContain(marked);
      });

      for (const [label, content, expected] of [
        ["text", "boom", `${FAILED}boom`],
        ["two text blocks", [text("boom"), text("bang")], `${FAILED}boom\nbang`],
        ["undefined content", undefined, FAILED_NO_TEXT],
        ["an empty array", [], FAILED_NO_TEXT],
        ["an empty string", "", FAILED_NO_TEXT],
        ["blank text only", [text(" \n")], FAILED_NO_TEXT],
        [
          "content that was lost",
          [{ type: "opaque_new", data: "OPAQUE-PAYLOAD-MARK" }],
          `${FAILED}[tool result omitted: its content has no readable text]`,
        ],
      ] as const) {
        test(`a failed result with ${label} ${format.claudeShaped ? "keeps its flag and gets no prefix" : "says that it failed"}`, async () => {
          const body = await wireBody(format, oneResultRequest(format.model, content, true));
          if (format.claudeShaped) {
            const good = claudeResultOf(
              await wireBody(format, oneResultRequest(format.model, content))
            );
            expect(claudeResultOf(body)).toEqual({ ...good, is_error: true });
            expect(JSON.stringify(body)).not.toContain(FAILED.trim());
            return;
          }
          const result = onlyResultText(format, body);
          // The text-block join is the converter's own.
          if (label === "two text blocks") {
            expect(result).toContain(`${FAILED}boom`);
            expect(result).toContain("bang");
            expect(result?.split(FAILED)).toHaveLength(2);
          } else {
            expect(result).toBe(expected);
          }
        });
      }

      test("a failed result with only an image sends the image as a good result does", async () => {
        const image = {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: IMAGE_DATA },
        };
        const failed = await wireBody(format, oneResultRequest(format.model, [image], true));
        const good = await wireBody(format, oneResultRequest(format.model, [image]));
        const imagesIn = (body: any) => JSON.stringify(body).split(IMAGE_DATA).length;
        expect(imagesIn(failed)).toBe(imagesIn(good));
        if (format.claudeShaped) {
          expect(claudeResultOf(failed)).toEqual({ ...claudeResultOf(good), is_error: true });
          return;
        }
        expect(onlyResultText(format, failed)).toContain(
          format.imageIsNoted ? `${FAILED}${IMAGE_NOTE}` : FAILED_NO_TEXT
        );
        expect(JSON.stringify(good)).not.toContain(FAILED.trim());
        for (const standIn of format.standIns ?? []) {
          expect(JSON.stringify(failed)).toContain(standIn);
        }
      });

      test("no empty text block and no empty message reaches the wire", async () => {
        const baseline = await wireBody(format, fullRequest(format.model));
        expect(emptyTexts(baseline)).toEqual([]);
        // A message left with nothing is not sent at all.
        const body = await wireBody(
          format,
          fullRequest(format.model, [
            { role: "user", content: "" },
            { role: "user", content: [{ type: "text", text: "" }] },
            { role: "assistant", content: [{ type: "text", text: "" }] },
          ])
        );
        expect(emptyTexts(body)).toEqual([]);
        expectInOrder(JSON.stringify(format.conversation(body)), [M.INLINE_MID, M.USER_LAST]);
      });

      test("a task notification after a tool result follows that result (captured shape)", async () => {
        const body = await wireBody(format, taskNotificationRequest(format.model));
        const conversation = JSON.stringify(format.conversation(body));
        expectInOrder(conversation, ["TASK-USER-ASK", "TASK-READ-RESULT", "TASK-DONE-MARK"]);
        const pairs = Object.values(format.pairs(body));
        expect(pairs).toHaveLength(1);
        expect(pairs[0].name).toBe("Read");
        expect(pairs[0].result).toContain("TASK-READ-RESULT");
      });

      test("an unknown role and an unknown block with text reach the wire at their position", async () => {
        const developer = { role: "developer", content: "DEVELOPER-ROLE-MARK" };
        const userBlock = { type: "something_new", text: "NEW-USER-BLOCK-MARK" };
        const assistantBlock = { type: "something_new", text: "NEW-ASSISTANT-BLOCK-MARK" };
        const { body } = await wire(
          format,
          fullRequest(format.model, [
            developer,
            {
              role: "user",
              content: [userBlock, { type: "text", text: "TEXT-AFTER-NEW-USER-BLOCK" }],
            },
            {
              role: "assistant",
              content: [assistantBlock, { type: "text", text: "TEXT-AFTER-NEW-ASSISTANT-BLOCK" }],
            },
          ])
        );
        const conversation = JSON.stringify(format.conversation(body));
        expectInOrder(conversation, [
          M.INLINE_MID,
          "DEVELOPER-ROLE-MARK",
          "NEW-USER-BLOCK-MARK",
          "TEXT-AFTER-NEW-USER-BLOCK",
          "NEW-ASSISTANT-BLOCK-MARK",
          "TEXT-AFTER-NEW-ASSISTANT-BLOCK",
          M.USER_LAST,
        ]);
        if (format.claudeShaped) {
          expect(body.messages).toContainEqual(developer);
          const blocks = body.messages.flatMap((m: any) => m.content);
          expect(blocks).toContainEqual(userBlock);
          expect(blocks).toContainEqual(assistantBlock);
        } else {
          expect(conversation).not.toContain('"developer"');
          expect(conversation).not.toContain("something_new");
          // Only Claude Code's own system messages are reminders.
          expect(conversation).not.toContain("<system-reminder>\\nDEVELOPER-ROLE-MARK");
        }
      });

      test("a role other than system keeps its text, unknown block and image", async () => {
        const roleImage = "Uk9MRS1JTUFHRQ==";
        const message = {
          role: "developer",
          content: [
            { type: "text", text: "ROLE-TEXT-MARK" },
            { type: "something_new", text: "ROLE-NEW-BLOCK-MARK" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: roleImage } },
          ],
        };
        const body = await wireBody(format, fullRequest(format.model, [message]));
        if (format.claudeShaped) expect(body.messages).toContainEqual(message);
        const markers = ["ROLE-TEXT-MARK", "ROLE-NEW-BLOCK-MARK"];
        if (format.limits.IMAGE === undefined) markers.push(roleImage);
        expectInOrder(JSON.stringify(format.conversation(body)), [...markers, M.USER_LAST]);
      });

      test("a role message inside an open tool round leaves the round whole", async () => {
        const request = outOfOrderRequest(format.model);
        const result = (id: string, content: string) => ({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content }],
        });
        const developer = { role: "developer", content: "ROLE-IN-ROUND-MARK" };
        request.messages = [
          ...request.messages.slice(0, 2),
          result("toolu_A", "CONTENT-OF-A"),
          developer,
          result("toolu_B", "CONTENT-OF-B"),
        ] as typeof request.messages;
        const body = await wireBody(format, request);
        const pairs = Object.values(format.pairs(body));
        expect(pairs.map((p) => p.args)).toEqual([{ file_path: "/a" }, { file_path: "/b" }]);
        expect(pairs[0].result).toContain("CONTENT-OF-A");
        expect(pairs[1].result).toContain("CONTENT-OF-B");
        if (format.claudeShaped) {
          expect(body.messages).toContainEqual(developer);
        } else {
          expectInOrder(JSON.stringify(format.conversation(body)), [
            "CONTENT-OF-A",
            "CONTENT-OF-B",
            "ROLE-IN-ROUND-MARK",
          ]);
        }
      });

      test("an unknown block with no text is removed and counted, and its content is in no log line", async () => {
        const opaque = { type: "opaque_new", data: "OPAQUE-PAYLOAD-MARK" };
        const { body, lines } = await wire(
          format,
          fullRequest(format.model, [
            { role: "user", content: [opaque] },
            { role: "assistant", content: [opaque] },
          ])
        );
        expect(lines.filter((line) => line.includes("OPAQUE-PAYLOAD-MARK"))).toEqual([]);
        if (format.claudeShaped) {
          expect(body.messages.flatMap((m: any) => m.content)).toContainEqual(opaque);
          expect(notSentCount(lines, "opaque_new")).toBe(0);
          return;
        }
        expect(JSON.stringify(body)).not.toContain("OPAQUE-PAYLOAD-MARK");
        expect(emptyTexts(body)).toEqual([]);
        expect(notSentLines(lines)).toHaveLength(1);
        expect(notSentCount(lines, "opaque_new")).toBe(2);
      });

      test("a block of an inline system message that cannot be placed is counted", async () => {
        const { lines } = await wire(format, fullRequest(format.model));
        expect(notSentLines(lines)).toHaveLength(1);
        expect(notSentCount(lines, "tool_addition")).toBe(1);
        expect(lines.filter((line) => line.includes(M.TOOL_ADDITION))).toEqual([]);
      });

      test("thinking that the wire does not carry is counted", async () => {
        // One thinking block beside text and calls (in `fullRequest`), one
        // alone in its message, one beside an empty text block only.
        const { body, lines } = await wire(
          format,
          fullRequest(format.model, [
            { role: "assistant", content: [{ type: "thinking", thinking: "THINK-ALONE-MARK" }] },
            { role: "user", content: "BETWEEN-THINKING" },
            {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "THINK-EMPTY-MARK" },
                { type: "text", text: "" },
              ],
            },
          ])
        );
        const text = JSON.stringify(body);
        const markers = [M.THINKING, "THINK-ALONE-MARK", "THINK-EMPTY-MARK"];
        const missing = markers.filter((marker) => !text.includes(marker));
        // Chat Completions carries thinking only beside text or a call.
        const expected = format.claudeShaped ? 0 : format.limits.THINKING === undefined ? 2 : 3;
        expect(missing).toHaveLength(expected);
        expect(notSentCount(lines, "thinking")).toBe(expected);
        for (const marker of markers) {
          expect(lines.filter((line) => line.includes(marker))).toEqual([]);
        }
      });

      test("a tool result keeps an unknown block's text, and says so when all its content was lost", async () => {
        const opaque = { type: "opaque_new", data: "OPAQUE-PAYLOAD-MARK" };
        const readable = { type: "something_new", text: "NEW-RESULT-BLOCK-MARK" };
        const kept = await wireBody(format, oneResultRequest(format.model, [readable]));
        const lost = await wireBody(format, oneResultRequest(format.model, [opaque]));
        if (format.claudeShaped) {
          expect(claudeResultOf(kept).content).toEqual([readable]);
          expect(claudeResultOf(lost).content).toEqual([opaque]);
          return;
        }
        expect(onlyResultText(format, kept)).toContain("NEW-RESULT-BLOCK-MARK");
        expect(onlyResultText(format, kept)).not.toContain("something_new");
        const note = onlyResultText(format, lost);
        expect(note).toBeString();
        expect(note?.trim()).not.toBe("");
        expect(note).not.toBe("OK");
        expect(note).not.toContain("OPAQUE-PAYLOAD-MARK");
      });

      for (const [label, content] of [
        ["undefined", undefined],
        ["an empty array", []],
        ["an empty string", ""],
      ] as const) {
        test(`a tool result whose content is ${label} stays and answers its call`, async () => {
          const body = await wireBody(format, oneResultRequest(format.model, content));
          if (format.claudeShaped) {
            const result = claudeResultOf(body);
            expect(result.tool_use_id).toBe("toolu_R");
            // The Messages API takes a result with no content field.
            if (content !== "") expect(result).not.toHaveProperty("content");
          } else {
            // Gemini answers a result that has no content item with "OK".
            const isGemini = format.pairs === geminiPairs;
            expect(onlyResultText(format, body)).toBe(isGemini && content !== "" ? "OK" : "");
          }
        });
      }
    });
  }
});

/** A Gemini route and an `ag@` route, whose body goes out in the Antigravity envelope. */
const GEMINI: Route = {
  provider: "gemini",
  model: "gemini-4-carbon",
  adapter: () => new GeminiAPIFormat("gemini-4-carbon"),
};
const antigravity = (): Route => {
  const conversations = new AntigravityConversations();
  return {
    provider: "antigravity",
    model: "gemini-4-carbon",
    adapter: () =>
      new GeminiAPIFormat("gemini-4-carbon", undefined, {
        thinkingFromModelName: true,
        serverCallIds: true,
      }),
    transformPayload: (inner) =>
      buildAntigravityEnvelope({
        inner,
        model: "gemini-4-carbon",
        projectId: "project-test",
        conversation: conversations.of(inner, "session-test"),
        sessionId: "1",
        now: Date.UTC(2026, 0, 2, 3, 4, 5),
        environment: { os: "mac", shell: "zsh", workspace: "/work", appDataDir: "/data" },
      }),
  };
};

const URL_IMAGE_NOTE = "[image omitted: this connection takes an image only as data]";

describe("an image by URL on a Gemini wire", () => {
  for (const [label, route, contentsOf] of [
    ["Gemini", () => GEMINI, (body: any) => body.contents],
    ["ag@", antigravity, (body: any) => body.request.contents],
  ] as const) {
    const image = { type: "image", source: { type: "url", url: "https://images.test/URL-MARK" } };

    test(`${label}: a top-level image becomes a note`, async () => {
      const { body, lines } = await wire(route(), {
        model: "gemini-4-carbon",
        max_tokens: 64,
        messages: [{ role: "user", content: [{ type: "text", text: "see" }, image] }],
      });
      const contents = JSON.stringify(contentsOf(body));
      expect(contents).toContain(URL_IMAGE_NOTE);
      expect(contents).not.toContain("inlineData");
      expect(contents).not.toContain("URL-MARK");
      expect(lines.filter((line) => line.includes("URL-MARK"))).toEqual([]);
    });

    test(`${label}: an image in a tool result becomes a note in that result`, async () => {
      const { body, lines } = await wire(route(), oneResultRequest("gemini-4-carbon", [image]));
      const contents = contentsOf(body);
      const outputs = contents
        .flatMap((c: any) => c.parts)
        .filter((p: any) => p.functionResponse)
        .map((p: any) => JSON.stringify(p.functionResponse.response));
      expect(outputs).toHaveLength(1);
      expect(outputs[0]).toContain(URL_IMAGE_NOTE);
      expect(JSON.stringify(contents)).not.toContain("inlineData");
      expect(JSON.stringify(contents)).not.toContain("URL-MARK");
      expect(lines.filter((line) => line.includes("URL-MARK"))).toEqual([]);
    });
  }
});

describe("local, simple mode: images and tool rounds as text", () => {
  const route: Route = {
    provider: "mlx",
    model: "llama4",
    adapter: () => new LocalModelAdapter("llama4", "mlx"),
  };
  /** Sends `messages` and returns the conversation part of the body, and the log. */
  const send = async (messages: unknown[]) => {
    const { body, lines } = await wire(route, {
      model: route.model,
      max_tokens: 64,
      system: "BASE-SYSTEM",
      messages,
    });
    return { sent: body.messages.slice(1), lines };
  };
  const call = (id: string, name: string, input: unknown) => ({
    type: "tool_use",
    id,
    name,
    input,
  });
  const result = (id: string, content: unknown, failed = false) => ({
    type: "tool_result",
    tool_use_id: id,
    content,
    ...(failed && { is_error: true }),
  });
  const assistant = (...content: unknown[]) => ({ role: "assistant", content });
  const user = (...content: unknown[]) => ({ role: "user", content });

  for (const [label, source] of [
    ["base64", { type: "base64", media_type: "image/png", data: IMAGE_DATA }],
    ["URL", { type: "url", url: "https://images.test/URL-MARK" }],
  ] as const) {
    test(`a ${label} image becomes a note at its position, and the vision proxy is not asked`, async () => {
      const image = { type: "image", source };
      const { sent, lines } = await send([
        user(text("before"), image, text("after")),
        assistant(call("c1", "Read", { file_path: "/a.png" })),
        user(result("c1", [text("shot"), image])),
        assistant(call("c2", "Read", { file_path: "/b.png" })),
        user(result("c2", [image])),
      ]);
      expect(sent.map((m: any) => m.content)).toEqual([
        `before\n\n${IMAGE_NOTE}\n\nafter`,
        '[Tool Call: Read #1]: {"file_path":"/a.png"}',
        `[Tool Result: Read #1]: shot\n${IMAGE_NOTE}`,
        '[Tool Call: Read #2]: {"file_path":"/b.png"}',
        `[Tool Result: Read #2]: ${IMAGE_NOTE}`,
      ]);
      expect(lines.filter((line) => /vision proxy|URL-MARK/.test(line))).toEqual([]);
    });
  }

  test("calls are numbered per tool, and a number does not change on a later turn", async () => {
    const history = [
      user(text("go")),
      assistant(
        call("a", "Read", { file_path: "/a" }),
        call("g", "Grep", { pattern: "x" }),
        call("b", "Read", { file_path: "/b" })
      ),
      user(result("b", "OF-B"), result("g", "OF-G"), result("a", "OF-A")),
    ];
    const first = (await send(history)).sent;
    expect(first[1].content.split("\n")).toEqual([
      '[Tool Call: Read #1]: {"file_path":"/a"}',
      '[Tool Call: Grep #1]: {"pattern":"x"}',
      '[Tool Call: Read #2]: {"file_path":"/b"}',
    ]);
    expect(first[2].content.split("\n\n").sort()).toEqual([
      "[Tool Result: Grep #1]: OF-G",
      "[Tool Result: Read #1]: OF-A",
      "[Tool Result: Read #2]: OF-B",
    ]);
    const later = (
      await send([
        ...history,
        assistant(call("c", "Read", { file_path: "/c" })),
        user(result("c", "OF-C")),
      ])
    ).sent;
    expect(later.slice(0, first.length)).toEqual(first);
    expect(later.slice(first.length).map((m: any) => m.content)).toEqual([
      '[Tool Call: Read #3]: {"file_path":"/c"}',
      "[Tool Result: Read #3]: OF-C",
    ]);
  });

  test("a call id used again gets a new number, and each result has its own call's", async () => {
    const { sent } = await send([
      user(text("go")),
      assistant(call("call_0", "Read", { file_path: "/a" })),
      user(result("call_0", "OF-A")),
      assistant(call("call_0", "Read", { file_path: "/b" })),
      user(result("call_0", "OF-B")),
    ]);
    expect(sent.slice(1).map((m: any) => m.content)).toEqual([
      '[Tool Call: Read #1]: {"file_path":"/a"}',
      "[Tool Result: Read #1]: OF-A",
      '[Tool Call: Read #2]: {"file_path":"/b"}',
      "[Tool Result: Read #2]: OF-B",
    ]);
  });

  test("the failure prefix stands after the label, and a result with no call has no label", async () => {
    const { sent } = await send([
      user(result("gone", "OF-GONE"), result("gone_2", "OF-GONE-2", true)),
      assistant(call("c1", "Read", { file_path: "/a" })),
      user(result("c1", "boom", true)),
    ]);
    expect(sent.map((m: any) => m.content)).toEqual([
      "[Tool Result]: OF-GONE\n\n[Tool Result]: [Tool error] OF-GONE-2",
      '[Tool Call: Read #1]: {"file_path":"/a"}',
      "[Tool Result: Read #1]: [Tool error] boom",
    ]);
  });
});

describe("ag@: unknown and empty content in the final envelope", () => {
  const opaque = { type: "opaque_new", data: "OPAQUE-PAYLOAD-MARK" };

  test("role text and block text are user text, and no empty part is sent", async () => {
    const { body, lines } = await wire(
      antigravity(),
      fullRequest("gemini-4-carbon", [
        { role: "developer", content: "DEVELOPER-ROLE-MARK" },
        {
          role: "user",
          content: [{ type: "something_new", text: "NEW-USER-BLOCK-MARK" }, opaque],
        },
        {
          role: "assistant",
          content: [
            { type: "something_new", text: "NEW-ASSISTANT-BLOCK-MARK" },
            { type: "text", text: "" },
          ],
        },
      ])
    );
    const contents = body.request.contents;
    const partsOf = (role: string) =>
      JSON.stringify(contents.filter((c: any) => c.role === role).flatMap((c: any) => c.parts));
    expectInOrder(partsOf("user"), ["DEVELOPER-ROLE-MARK", "NEW-USER-BLOCK-MARK", M.USER_LAST]);
    expect(partsOf("model")).toContain("NEW-ASSISTANT-BLOCK-MARK");
    expect(emptyTexts(contents)).toEqual([]);
    expect(JSON.stringify(contents)).not.toContain("OPAQUE-PAYLOAD-MARK");
    expect(notSentLines(lines)).toHaveLength(1);
    expect(notSentCount(lines, "thinking")).toBe(1);
    expect(notSentCount(lines, "opaque_new")).toBe(1);
  });

  test("a tool result whose whole content was lost holds a note under output", async () => {
    const { body } = await wire(antigravity(), oneResultRequest("gemini-4-carbon", [opaque]));
    const entry = body.request.contents.find((c: any) =>
      c.parts.some((p: any) => p.functionResponse)
    );
    expect(entry.role).toBe("model");
    const output = entry.parts[0].functionResponse.response.output;
    expect(output).toBeString();
    expect(output.trim()).not.toBe("");
    expect(output).not.toBe("OK");
    expect(output).not.toContain("OPAQUE-PAYLOAD-MARK");
  });
});

describe("ag@: a failed tool result in the final envelope", () => {
  const SERVER_ID = "call_1607774118844346888";
  /** A route whose converter read the call from a server response. */
  const route = (): Route => {
    const base = antigravity();
    const adapter = base.adapter?.() as GeminiAPIFormat;
    adapter.registerToolCall("toolu_R", "Probe", "signature", SERVER_ID);
    return { ...base, adapter: () => adapter };
  };
  const contentsFor = async (content: unknown, failed: boolean) =>
    (await wireBody(route(), oneResultRequest("gemini-4-carbon", content, failed))).request
      .contents;
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: IMAGE_DATA },
  };

  for (const [label, content, output] of [
    ["text", "boom", `${FAILED}boom`],
    ["no content", [], FAILED_NO_TEXT],
    ["only an image", [image], FAILED_NO_TEXT],
  ] as const) {
    test(`${label}: only the output text differs from a good result`, async () => {
      const good = await contentsFor(content, false);
      const failed = await contentsFor(content, true);
      const entry = failed.find((c: any) => c.parts.some((p: any) => p.functionResponse));
      expect(entry).toEqual({
        role: "model",
        parts: [{ functionResponse: { id: SERVER_ID, name: "Probe", response: { output } } }],
      });
      const response = (contents: any[]) =>
        contents.flatMap((c) => c.parts).find((p) => p.functionResponse).functionResponse;
      response(good).response.output = output;
      expect(failed).toEqual(good);
    });
  }

  /** The output of a `Bash` result, with the name its call was sent under. */
  const shellResult = async (content: string, failed: boolean) => {
    const request = oneResultRequest("gemini-4-carbon", content, failed);
    const call = { type: "tool_use", id: "toolu_R", name: "Bash", input: { command: "false" } };
    const body = await wireBody(antigravity(), {
      ...request,
      tools: [
        {
          name: "Bash",
          description: "Runs a command.",
          input_schema: { type: "object", properties: { command: { type: "string" } } },
        },
      ],
      messages: [request.messages[0], { role: "assistant", content: [call] }, request.messages[2]],
    });
    const { name, response } = body.request.contents
      .flatMap((c: any) => c.parts)
      .find((p: any) => p.functionResponse).functionResponse;
    expect(name).toBe("run_command");
    const header = /^Created At: \S+\nCompleted At: \S+\n/;
    expect(response.output).toMatch(header);
    return response.output.replace(header, "");
  };

  for (const [label, content, failed, output] of [
    [
      "a command that exited with a code",
      "Exit code 1\nboom\nbang",
      true,
      "Command exited with code 1.\n\nCommand output:\nboom\nbang",
    ],
    [
      "a command that exited with a code and wrote nothing",
      "Exit code 127",
      true,
      "Command exited with code 127.\n\nCommand output:",
    ],
    ["a command that did not run", "Permission denied.", true, `${FAILED}Permission denied.`],
    ["a good command whose output names a code", "Exit code 7\nx", false, "Exit code 7\nx"],
    [
      "a good command whose output is the text of a failure",
      "[Tool error] Exit code 7\nx",
      false,
      "[Tool error] Exit code 7\nx",
    ],
  ] as const) {
    test(`the shell result of ${label}`, async () => {
      expect(await shellResult(content, failed)).toBe(output);
    });
  }
});

/**
 * The conversation as the wire states it, one line per piece: `call <path>`,
 * `result <text>`, `user <text>`, `assistant <text>`, `image`. A text-only wire
 * writes a result and a result that answers no call alike, both as `result`.
 */
function timeline(format: Format, body: any): string[] {
  const said = (role: string, value: unknown): string[] =>
    typeof value === "string"
      ? value
          .split(/\n+/)
          .filter((line) => line !== "")
          .map((line) => `${role} ${line}`)
      : [];
  const pathOf = (args: any) =>
    `call ${(typeof args === "string" ? JSON.parse(args) : args).file_path}`;
  if (format.pairs === geminiPairs) {
    return body.contents.flatMap((content: any) =>
      content.parts.flatMap((part: any) => {
        if (part.functionCall) return [pathOf(part.functionCall.args)];
        if (part.functionResponse) {
          return [`result ${Object.values(part.functionResponse.response)[0]}`];
        }
        if (part.inlineData) return ["image"];
        return said(content.role === "model" ? "assistant" : "user", part.text);
      })
    );
  }
  if (format.pairs === responsesPairs) {
    return body.input.flatMap((item: any) => {
      if (item.type === "function_call") return [pathOf(item.arguments)];
      if (item.type === "function_call_output") return [`result ${item.output}`];
      return item.content.flatMap((part: any) =>
        part.type === "input_image" ? ["image"] : said(item.role, part.text)
      );
    });
  }
  const conversation = format.conversation(body) as any[];
  if (format.pairs === devinPairs) {
    return conversation.flatMap((m: any) => {
      if (m.role === "tool_result") return [`result ${m.text}`];
      return [...said(m.role, m.text), ...(m.toolCall ? [pathOf(m.toolCall.argumentsJson)] : [])];
    });
  }
  if (format.pairs === chatPairs || format.pairs === ollamaPairs) {
    return conversation.flatMap((m: any) => {
      if (m.role === "tool") return [`result ${m.content}`];
      const parts = Array.isArray(m.content) ? m.content : [{ text: m.content }];
      return [
        ...parts.flatMap((p: any) => (p.type === "image_url" ? ["image"] : said(m.role, p.text))),
        ...(m.tool_calls ?? []).map((c: any) => pathOf(c.function.arguments)),
      ];
    });
  }
  return conversation
    .flatMap((m: any) => said(m.role, m.content))
    .map((line) => {
      const call = /^assistant \[Tool Call[^\]]*\]: (\{.*\})$/.exec(line);
      return call ? pathOf(call[1]) : line.replace(/^user \[Tool Result[^\]]*\]: /, "result ");
    });
}

const NO_RESULT =
  "[No tool result was provided for this `Read` call — it was interrupted, cancelled, or dropped from the conversation history.]";
const MOVED = "[The tool result sent here is shown after its call.]";
/** What Claude Code writes for a call the user stopped with Esc (captured, 2.1.290). */
const REJECTED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
const INTERRUPTED = "[Request interrupted by user for tool use]";

const user = (...content: unknown[]) => ({ role: "user", content });
const assistant = (...content: unknown[]) => ({ role: "assistant", content });
const readCall = (id: string, path = `/${id}`) => ({
  type: "tool_use",
  id,
  name: "Read",
  input: { file_path: path },
});
const resultOf = (id: string, content: unknown, failed = false) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  ...(failed && { is_error: true }),
});
const PNG = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: IMAGE_DATA },
};
const pairingRequest = (model: string, messages: unknown[]) => ({
  model,
  max_tokens: 64,
  system: "BASE-SYSTEM",
  tools: [
    {
      name: "Read",
      description: "Reads a file.",
      input_schema: { type: "object", properties: { file_path: { type: "string" } } },
    },
  ],
  messages,
});

/** Histories whose results are not all in the user turn after their call, and what the model reads. */
const PAIRING: { label: string; messages: unknown[]; expected: string[] }[] = [
  {
    label: "a result later than the next message goes to its call, the text around it stays",
    messages: [
      user(text("GO")),
      assistant(readCall("a")),
      user(text("MID")),
      assistant(text("SAID")),
      user(resultOf("a", "RESULT-A"), text("LATER")),
    ],
    expected: ["user GO", "call /a", "result RESULT-A", "user MID", "assistant SAID", "user LATER"],
  },
  {
    label: "a user turn that held only a late result says where it went",
    messages: [
      user(text("GO")),
      assistant(readCall("a")),
      user(text("MID")),
      assistant(text("SAID")),
      user(resultOf("a", "RESULT-A")),
    ],
    expected: [
      "user GO",
      "call /a",
      "result RESULT-A",
      "user MID",
      "assistant SAID",
      `user ${MOVED}`,
    ],
  },
  {
    label: "results split over several messages with text between, in call order",
    messages: [
      user(text("GO")),
      assistant(readCall("a"), readCall("b"), readCall("c")),
      user(resultOf("c", "RESULT-C")),
      user(text("MID")),
      user(resultOf("b", "RESULT-B")),
      user(resultOf("a", "RESULT-A"), text("LATER")),
    ],
    expected: [
      "user GO",
      "call /a",
      "call /b",
      "call /c",
      "result RESULT-A",
      "result RESULT-B",
      "result RESULT-C",
      "user MID",
      "user LATER",
    ],
  },
  {
    label: "two calls in a row whose results come together after the second",
    messages: [
      user(text("GO")),
      assistant(readCall("a")),
      assistant(readCall("b")),
      user(resultOf("b", "RESULT-B"), resultOf("a", "RESULT-A")),
    ],
    expected: ["user GO", "call /a", "result RESULT-A", "call /b", "result RESULT-B"],
  },
  {
    label: "a call with no result anywhere gets a stand-in",
    messages: [user(text("GO")), assistant(readCall("a")), { role: "user", content: "LATER" }],
    expected: ["user GO", "call /a", `result ${NO_RESULT}`, "user LATER"],
  },
  {
    label: "one of two calls with no result gets a stand-in at its place",
    messages: [
      user(text("GO")),
      assistant(readCall("a"), readCall("b")),
      user(resultOf("b", "RESULT-B")),
    ],
    expected: ["user GO", "call /a", "call /b", `result ${NO_RESULT}`, "result RESULT-B"],
  },
  {
    label: "a call with no user turn after it gets one",
    messages: [
      user(text("GO")),
      assistant(readCall("a")),
      assistant(text("SAID")),
      user(text("LATER")),
    ],
    expected: ["user GO", "call /a", `result ${NO_RESULT}`, "assistant SAID", "user LATER"],
  },
  {
    label: "a result whose call is not in this request is user text at its position",
    messages: [
      user(text("BEFORE"), resultOf("gone", "ORPHAN"), text("AFTER")),
      assistant(text("SAID")),
      user(resultOf("gone2", [text("ONE"), text("TWO")]), text("LATER")),
    ],
    expected: [
      "user BEFORE",
      "user [Tool Result]: ORPHAN",
      "user AFTER",
      "assistant SAID",
      "user [Tool Result]: ONE",
      "user TWO",
      "user LATER",
    ],
  },
  {
    label: "a result before its call does not answer it",
    messages: [
      user(resultOf("a", "EARLY")),
      assistant(readCall("a")),
      user(resultOf("a", "RESULT-A")),
    ],
    expected: ["user [Tool Result]: EARLY", "call /a", "result RESULT-A"],
  },
  {
    label: "a second result for one call is user text, in the same message and in a later one",
    messages: [
      user(text("GO")),
      assistant(readCall("a")),
      user(resultOf("a", "FIRST"), resultOf("a", "SECOND")),
      assistant(text("SAID")),
      user(resultOf("a", "THIRD")),
    ],
    expected: [
      "user GO",
      "call /a",
      "result FIRST",
      "user [Tool Result]: SECOND",
      "assistant SAID",
      "user [Tool Result]: THIRD",
    ],
  },
  {
    label: "a failure is stated on a late result, a result with no call and a second result",
    messages: [
      user(resultOf("gone", { code: 7 }, true)),
      assistant(readCall("a"), readCall("b")),
      user(resultOf("b", "RESULT-B")),
      user(resultOf("a", [], true), resultOf("b", "AGAIN", true), text("LATER")),
    ],
    expected: [
      `user [Tool Result]: ${FAILED}{"code":7}`,
      "call /a",
      "call /b",
      `result ${FAILED_NO_TEXT}`,
      "result RESULT-B",
      `user [Tool Result]: ${FAILED}AGAIN`,
      "user LATER",
    ],
  },
  {
    label: "a call id used in two rounds pairs each result with its own round",
    messages: [
      user(text("GO")),
      assistant(readCall("call_0", "/a")),
      user(resultOf("call_0", "RESULT-A")),
      assistant(readCall("call_0", "/b")),
      user(resultOf("call_0", "RESULT-B")),
    ],
    expected: ["user GO", "call /a", "result RESULT-A", "call /b", "result RESULT-B"],
  },
  {
    label: "a result never answers an earlier call when the id was used again",
    messages: [
      user(text("GO")),
      assistant(readCall("call_0", "/a")),
      user(text("MID")),
      assistant(readCall("call_0", "/b")),
      user(resultOf("call_0", "RESULT-B")),
    ],
    expected: [
      "user GO",
      "call /a",
      `result ${NO_RESULT}`,
      "user MID",
      "call /b",
      "result RESULT-B",
    ],
  },
  {
    label: "a turn stopped with Esc keeps the result Claude Code wrote for the call",
    messages: [
      user(text("GO")),
      assistant(readCall("a"), readCall("b")),
      user(resultOf("a", REJECTED, true)),
      user(resultOf("b", REJECTED, true)),
      user(text(INTERRUPTED)),
      { role: "user", content: "LATER" },
    ],
    expected: [
      "user GO",
      "call /a",
      "call /b",
      `result ${FAILED}${REJECTED}`,
      `result ${FAILED}${REJECTED}`,
      `user ${INTERRUPTED}`,
      "user LATER",
    ],
  },
  {
    label: "a turn stopped with Esc, sent as one user message",
    messages: [
      user(text("GO")),
      assistant(readCall("a")),
      user(resultOf("a", REJECTED, true), text(INTERRUPTED), text("LATER")),
    ],
    expected: [
      "user GO",
      "call /a",
      `result ${FAILED}${REJECTED}`,
      `user ${INTERRUPTED}`,
      "user LATER",
    ],
  },
  {
    label: "a stopped call whose result is missing gets the stand-in before the interrupt text",
    messages: [
      user(text("GO")),
      assistant(text("SAID"), readCall("a")),
      user(text(INTERRUPTED), text("LATER")),
    ],
    expected: [
      "user GO",
      "assistant SAID",
      "call /a",
      `result ${NO_RESULT}`,
      `user ${INTERRUPTED}`,
      "user LATER",
    ],
  },
];

describe("tool results and their calls on every converted wire", () => {
  for (const format of FORMATS.filter((f) => !f.claudeShaped)) {
    const textOnly = format.pairs === labelledPairs;
    const linesFor = async (messages: unknown[]) =>
      timeline(format, await wireBody(format, pairingRequest(format.model, messages)));
    /** `lines` as this wire can state them. */
    const asSent = (lines: string[]) => {
      if (textOnly) return lines.map((line) => line.replace(/^user \[Tool Result\]: /, "result "));
      if (format.pairs !== devinPairs) return lines;
      // Devin writes each result right after its own call, also in one round.
      const out: string[] = [];
      const open: string[] = [];
      for (const line of lines) {
        if (line.startsWith("call ")) open.push(line);
        else if (line.startsWith("result ")) out.push(open.shift() as string, line);
        else out.push(line);
      }
      return out;
    };

    describe(format.label, () => {
      for (const { label, messages, expected } of PAIRING) {
        test(label, async () => {
          const body = await wireBody(format, pairingRequest(format.model, messages));
          expect(timeline(format, body)).toEqual(asSent(expected));
          expect(JSON.stringify(body)).not.toContain("[object Object]");
          // Every call round is followed by exactly its responses.
          if (format.pairs === geminiPairs) geminiPairs(body);
        });
      }

      test("a request that ends on a call gets no stand-in", async () => {
        const lines = await linesFor([user(text("GO")), assistant(readCall("a"))]);
        expect(lines).toEqual(["user GO", "call /a"]);
      });

      test("an image result split from the next result leaves both results real", async () => {
        const lines = await linesFor([
          user(text("GO")),
          assistant(readCall("a"), readCall("b")),
          user(resultOf("a", [text("RESULT-A"), PNG])),
          user(resultOf("b", "RESULT-B")),
        ]);
        const results = lines.filter((line) => line.startsWith("result "));
        expect(results).toHaveLength(2);
        expect(results[0]).toContain("RESULT-A");
        expect(results[1]).toBe("result RESULT-B");
        const images = format.limits.IMAGE === undefined ? 1 : 0;
        expect(lines.filter((line) => line === "image")).toHaveLength(images);
      });

      test("the image of a result with no call stays its own block after the text", async () => {
        const lines = await linesFor([user(resultOf("gone", [text("SHOT"), PNG]), text("LATER"))]);
        const shot = asSent(["user [Tool Result]: SHOT"])[0];
        const after = format.limits.IMAGE === undefined ? "image" : undefined;
        const at = lines.indexOf(shot);
        expect(at).toBeGreaterThanOrEqual(0);
        if (after) expect(lines[at + 1]).toBe(after);
        expect(lines.at(-1)).toBe("user LATER");
      });
    });
  }

  test("a wire in Claude's own shape gets every message and result where it came", async () => {
    const format = FORMATS.find((f) => f.claudeShaped) as Format;
    for (const { messages } of PAIRING) {
      const body = await wireBody(format, pairingRequest(format.model, messages));
      const shape = (list: any[]) =>
        list.map(({ role, content }) => [
          role,
          typeof content === "string" ? content : content.map((b: any) => b.tool_use_id ?? b.type),
        ]);
      expect(shape(body.messages)).toEqual(shape(messages));
    }
  });
});

describe("ag@: a late result and a stand-in in the final envelope", () => {
  const SERVER_ID = "call_1607774118844346888";
  const call = { type: "tool_use", id: "toolu_R", name: "Probe", input: { x: 1 } };
  const send = async (messages: unknown[]) => {
    const base = antigravity();
    const adapter = base.adapter?.() as GeminiAPIFormat;
    adapter.registerToolCall("toolu_R", "Probe", "signature", SERVER_ID);
    const body = await wireBody(
      { ...base, adapter: () => adapter },
      { ...oneResultRequest("gemini-4-carbon", ""), messages }
    );
    return {
      contents: body.request.contents,
      steps: [body.requestId.split("/").at(-1), body.request.labels.last_step_index],
    };
  };
  const responseEntry = (output: string) => ({
    role: "model",
    parts: [{ functionResponse: { id: SERVER_ID, name: "Probe", response: { output } } }],
  });

  test("a late result is sent as one that came in time", async () => {
    const late = await send([
      user(text("GO")),
      assistant(call),
      user(text("MID")),
      assistant(text("SAID")),
      user(resultOf("toolu_R", "RESULT"), text("LATER")),
    ]);
    const inTime = await send([
      user(text("GO")),
      assistant(call),
      user(resultOf("toolu_R", "RESULT"), text("MID")),
      assistant(text("SAID")),
      user(text("LATER")),
    ]);
    expect(late.contents[1].parts[0].functionCall.id).toBe(SERVER_ID);
    expect(late.contents[2]).toEqual(responseEntry("RESULT"));
    expect(late).toEqual(inTime);
  });

  test("a stand-in counts as one step, like a real result", async () => {
    const standIn = NO_RESULT.replace("Read", "Probe");
    const missing = await send([user(text("GO")), assistant(call), user(text("LATER"))]);
    const answered = await send([
      user(text("GO")),
      assistant(call),
      user(resultOf("toolu_R", standIn), text("LATER")),
    ]);
    expect(missing.contents[2]).toEqual(responseEntry(standIn));
    expect(missing).toEqual(answered);
  });
});

describe("documents: a file where the connection takes files, else a note", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** `route` on a catalog connection of a model with these input modalities. */
  function connected(
    route: Route,
    api: WireApi,
    inputModalities: string[] | undefined,
    generationId = "documents-test"
  ): Route {
    const dir = mkdtempSync(join(tmpdir(), "documents-wire-"));
    directories.push(dir);
    const catalogCachePath = join(dir, "catalog.json");
    const cache: DiskCacheV3 = {
      version: 3,
      catalogGenerationId: generationId,
      lastUpdated: new Date().toISOString(),
      entries: [{ modelId: route.model, aliases: [], ...(inputModalities && { inputModalities }) }],
      models: [],
      plans: [],
    };
    writeFileSync(catalogCachePath, JSON.stringify(cache));
    const connection: ResolvedConnection = {
      provider: route.provider,
      modelId: route.model,
      externalModelId: route.model,
      generationId,
      route: { routeId: "documents-test", routeProfileId: "test" },
      profile: { kind: "direct", apis: { [api]: { baseUrl: WIRE_URL } } },
      wire: {
        status: "known",
        api,
        tokenParam: "max_tokens",
        toolsWithReasoning: "ok",
        reasoning: { status: "not_applicable" },
        speed: { status: "not_applicable" },
        evidence: [],
      },
    };
    return { ...route, options: { connection, catalogCachePath } };
  }

  const PDF_DATA = "UERGLURBVEE=";
  const pdf = (title?: string) => ({
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: PDF_DATA },
    ...(title !== undefined && { title }),
  });
  const RESPONSES: Route = {
    provider: "openai",
    model: "model-r",
    adapter: () => new CodexAPIFormat("model-r"),
  };
  const GEMINI_ROUTE: Route = {
    provider: "gemini",
    model: "gemini-4-carbon",
    adapter: () => new GeminiAPIFormat("gemini-4-carbon"),
  };
  const FILES = ["text", "file"];
  const ask = (...content: unknown[]) => ({
    model: "m",
    max_tokens: 64,
    messages: [{ role: "user", content }],
  });
  const inputFile = (filename: string) => ({
    type: "input_file",
    filename,
    file_data: `data:application/pdf;base64,${PDF_DATA}`,
  });
  const inlinePdf = { inlineData: { mimeType: "application/pdf", data: PDF_DATA } };

  test("Responses: a PDF is an input_file at its position, named by its title", async () => {
    const body = await wireBody(
      connected(RESPONSES, "responses", FILES),
      ask(text("SEE"), pdf("Q3 report.pdf"), pdf(), pdf(""), text("END"))
    );
    expect(body.input[0].content).toEqual([
      { type: "input_text", text: "SEE" },
      inputFile("Q3 report.pdf"),
      inputFile("document.pdf"),
      inputFile("document.pdf"),
      { type: "input_text", text: "END" },
    ]);
  });

  test("Responses: a PDF of a tool result follows it, and the result points at it", async () => {
    const route = connected(RESPONSES, "responses", [...FILES, "image"]);
    const outcome = async (content: unknown[], failed = false) => {
      const { input } = await wireBody(route, oneResultRequest("m", content, failed));
      return { output: input[2].output, files: input[3].content };
    };
    expect(await outcome([pdf()])).toEqual({
      output: "[document returned; see following message]",
      files: [inputFile("document.pdf")],
    });
    expect(await outcome([text("PAGES"), pdf()])).toEqual({
      output: "PAGES",
      files: [inputFile("document.pdf")],
    });
    expect(await outcome([pdf()], true)).toEqual({
      output: FAILED_NO_TEXT,
      files: [inputFile("document.pdf")],
    });
    const both = await outcome([PNG, pdf()]);
    expect(both.output).toBe("[image and document returned; see following message]");
    expect(both.files.map((p: any) => p.type)).toEqual(["input_image", "input_file"]);
  });

  test("Gemini: a PDF is inlineData, at the top level and beside its response", async () => {
    const route = connected(GEMINI_ROUTE, "gemini", FILES);
    const top = await wireBody(route, ask(text("SEE"), pdf("Q3 report.pdf")));
    expect(top.contents[0].parts).toEqual([{ text: "SEE" }, inlinePdf]);
    const result = await wireBody(route, oneResultRequest("m", [text("PAGES"), pdf()]));
    expect(result.contents[2].parts).toEqual([
      { functionResponse: { name: "Probe", response: { content: "PAGES" } } },
      inlinePdf,
    ]);
    const failed = await wireBody(route, oneResultRequest("m", [pdf()], true));
    expect(failed.contents[2].parts).toEqual([
      { functionResponse: { name: "Probe", response: { content: FAILED_NO_TEXT } } },
      inlinePdf,
    ]);
  });

  test("pairing keeps the PDF of a late result, of a result with no call and of a second one", async () => {
    const messages = [
      user(resultOf("gone", [text("ORPHAN"), pdf("orphan.pdf")])),
      assistant(readCall("a")),
      user(text("MID")),
      assistant(text("SAID")),
      user(resultOf("a", [pdf("late.pdf")]), resultOf("a", [pdf("again.pdf")])),
    ];
    const { input } = await wireBody(
      connected(RESPONSES, "responses", FILES),
      pairingRequest("m", messages)
    );
    const names = input.map((item: any) =>
      item.type === "message"
        ? item.content.map((p: any) => p.filename ?? p.text)
        : (item.output ?? item.type)
    );
    expect(names).toEqual([
      ["[Tool Result]: ORPHAN", "orphan.pdf"],
      "function_call",
      "[document returned; see following message]",
      ["late.pdf", "MID"],
      ["SAID"],
      ["[Tool Result]: ", "again.pdf"],
    ]);
    const { contents } = await wireBody(
      connected(GEMINI_ROUTE, "gemini", FILES),
      pairingRequest("m", messages)
    );
    expect(JSON.stringify(contents).split(PDF_DATA)).toHaveLength(4);
    expect(contents[2].parts[1]).toEqual(inlinePdf);
  });

  const noFile: [string, () => Route][] = [
    ["Responses, a list without file", () => connected(RESPONSES, "responses", ["text", "image"])],
    ["Responses, no list", () => connected(RESPONSES, "responses", undefined)],
    ["Responses, a declared wire", () => connected(RESPONSES, "responses", FILES, "declared")],
    ["Responses, no connection", () => RESPONSES],
    ["Gemini, a list without file", () => connected(GEMINI_ROUTE, "gemini", ["text", "video"])],
    ["Gemini, no connection", () => GEMINI_ROUTE],
    [
      "Chat Completions",
      () =>
        connected(
          { provider: "openai", model: "model-c", adapter: () => new OpenAIAPIFormat("model-c") },
          "chat-completions",
          FILES
        ),
    ],
    ["ag@", () => connected(antigravity(), "gemini", FILES)],
  ];
  for (const [label, routeOf] of noFile) {
    test(`${label}: a PDF is a note, at the top level and in a tool result`, async () => {
      const secret = "TITLE-MARK.pdf";
      const requests = [
        ask(text("SEE"), pdf(secret)),
        oneResultRequest("m", [pdf(secret)]),
        oneResultRequest("m", [pdf(secret)], true),
      ];
      for (const request of requests) {
        const { body, lines } = await wire(routeOf(), request);
        const sent = JSON.stringify(body);
        expect(sent.split(DOCUMENT_NOTE)).toHaveLength(2);
        expect(sent.includes(`${FAILED}${DOCUMENT_NOTE}`)).toBe(request === requests[2]);
        for (const lost of [PDF_DATA, secret]) {
          expect(sent).not.toContain(lost);
          expect(lines.filter((line) => line.includes(lost))).toEqual([]);
        }
      }
    });
  }

  for (const format of FORMATS.filter((f) => !f.claudeShaped)) {
    test(`${format.label}: a text document is its text, any other source a note`, async () => {
      const doc = (source: unknown) => ({ type: "document", title: "TITLE-MARK", source });
      const content = [
        doc({ type: "text", media_type: "text/plain", data: "PLAIN-TEXT-MARK" }),
        doc({ type: "url", url: "https://documents.test/URL-MARK" }),
        doc({ type: "base64", media_type: "application/zip", data: PDF_DATA }),
        doc({ type: "file", file_id: "FILE-ID-MARK" }),
      ];
      for (const request of [ask(...content), oneResultRequest(format.model, content)]) {
        const { body, lines } = await wire(format, request);
        const sent = JSON.stringify(body);
        expect(sent).toContain("PLAIN-TEXT-MARK");
        expect(sent.split(DOCUMENT_NOTE)).toHaveLength(4);
        for (const lost of ["URL-MARK", PDF_DATA, "FILE-ID-MARK", "TITLE-MARK"]) {
          expect(sent).not.toContain(lost);
          expect(lines.filter((line) => line.includes(lost))).toEqual([]);
        }
      }
    });
  }

  test("a wire in Claude's own shape keeps a document as it came", async () => {
    const format = FORMATS.find((f) => f.claudeShaped) as Format;
    const documents = [
      pdf("Q3 report.pdf"),
      { type: "document", source: { type: "text", media_type: "text/plain", data: "PLAIN" } },
      { type: "document", source: { type: "url", url: "https://documents.test/a.pdf" } },
    ];
    const top = await wireBody(format, ask(...documents));
    expect(top.messages[0].content).toEqual(documents);
    const result = await wireBody(format, oneResultRequest(format.model, documents));
    expect(claudeResultOf(result).content).toEqual(documents);
  });

  test("ag@: a PDF result has the entry, id and step count of a text result", async () => {
    const SERVER_ID = "call_1607774118844346888";
    const send = async (content: unknown) => {
      const base = connected(antigravity(), "gemini", FILES);
      const adapter = base.adapter?.() as GeminiAPIFormat;
      adapter.registerToolCall("toolu_R", "Probe", "signature", SERVER_ID);
      return wireBody(
        { ...base, adapter: () => adapter },
        oneResultRequest("gemini-4-carbon", content)
      );
    };
    const asPdf = await send([pdf()]);
    const asText = await send(DOCUMENT_NOTE);
    expect(asPdf.request.contents[2]).toEqual({
      role: "model",
      parts: [
        {
          functionResponse: {
            id: SERVER_ID,
            name: "Probe",
            response: { output: DOCUMENT_NOTE },
          },
        },
      ],
    });
    expect(asPdf.request.contents).toEqual(asText.request.contents);
    expect(asPdf.request.labels.last_step_index).toBe(asText.request.labels.last_step_index);
    expect(asPdf.requestId.split("/").at(-1)).toBe(asText.requestId.split("/").at(-1));
  });

  test("the debug log names a file by its type only", async () => {
    const { lines } = await wire(
      connected(RESPONSES, "responses", FILES),
      ask(text("SEE"), pdf("TITLE-MARK.pdf")),
      "debug"
    );
    const [line] = lines.filter((l) => l.includes("Last user message"));
    expect(line).toContain("SEE");
    expect(line).toContain('{"type":"document"}');
    expect(lines.filter((l) => /TITLE-MARK|UERGLURBVEE|base64/.test(l))).toEqual([]);
  });

  test("the catalog is asked only for a request with a PDF, and once", async () => {
    const lookup = spyOn(modelCatalog, "lookupModelAcceptsFiles");
    try {
      const route = connected(RESPONSES, "responses", FILES);
      const textDocument = { type: "document", source: { type: "text", data: "PLAIN" } };
      // No image: a model without image input would ask the vision proxy.
      await wire(route, ask(text("SEE"), textDocument));
      expect(lookup).toHaveBeenCalledTimes(0);
      await wire(route, ask(pdf(), pdf(), resultOf("gone", [pdf()])));
      expect(lookup).toHaveBeenCalledTimes(1);
      await wire(route, ask(pdf()));
      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      lookup.mockRestore();
    }
  });

  test("one PDF object as a tool result is a file where the connection takes files", async () => {
    const route = connected(RESPONSES, "responses", FILES);
    const { input } = await wireBody(route, oneResultRequest("m", pdf("alone.pdf"), true));
    expect(input[2].output).toBe(FAILED_NO_TEXT);
    expect(input[3].content).toEqual([inputFile("alone.pdf")]);
  });

  test("a converter called without the handler never writes a document as JSON", () => {
    const request = oneResultRequest("m", [pdf(), { type: "document", source: { type: "url" } }]);
    const simple = JSON.stringify(convertMessagesToOpenAI(request, "m", undefined, true));
    expect(simple.split(DOCUMENT_NOTE)).toHaveLength(3);
    expect(simple).not.toContain(PDF_DATA);
    const chat = convertMessagesToOpenAI(request, "m");
    expect(chat.find((m: any) => m.role === "tool").content).toBe(DOCUMENT_NOTE);
    expect(chat.at(-1).content[0].type).toBe("file");
  });
});

describe("ag@: the failure flag of a result is not on the wire", () => {
  test("a function response holds id, name and response only, for every tool", async () => {
    const calls = ["Bash", "Probe"].map((name) => ({
      type: "tool_use",
      id: name,
      name,
      input: {},
    }));
    for (const failed of [true, false]) {
      const body = await wireBody(antigravity(), {
        ...oneResultRequest("gemini-4-carbon", ""),
        messages: [
          user(text("GO")),
          assistant(...calls),
          user(resultOf("Bash", "Exit code 3", failed), resultOf("Probe", "boom", failed)),
        ],
      });
      const parts = body.request.contents
        .flatMap((c: any) => c.parts)
        .filter((p: any) => p.functionResponse);
      expect(parts).toHaveLength(2);
      for (const part of parts) {
        expect(Object.keys(part)).toEqual(["functionResponse"]);
        expect(Object.keys(part.functionResponse).sort()).toEqual(["name", "response"]);
        expect(Object.keys(part.functionResponse.response)).toEqual(["output"]);
      }
    }
  });

  test("a Gemini body in Google's own shape holds none either", async () => {
    const body = await wireBody(GEMINI, oneResultRequest("gemini-4-carbon", "boom", true));
    const part = body.contents.flatMap((c: any) => c.parts).find((p: any) => p.functionResponse);
    expect(part).toEqual({
      functionResponse: { name: "Probe", response: { content: `${FAILED}boom` } },
    });
  });
});

describe("one document or image object as the content of a tool result", () => {
  const DATA = "UERGLURBVEE=";
  const pdf = {
    type: "document",
    title: "TITLE-MARK.pdf",
    source: { type: "base64", media_type: "application/pdf", data: DATA },
  };

  for (const format of FORMATS.filter((f) => !f.claudeShaped)) {
    for (const failed of [false, true]) {
      test(`${format.label}: ${failed ? "failed" : "good"}, sent as a list of one`, async () => {
        for (const block of [pdf, PNG]) {
          const alone = await wireBody(format, oneResultRequest(format.model, block, failed));
          const listed = await wireBody(format, oneResultRequest(format.model, [block], failed));
          expect(alone).toEqual(listed);
        }
        const body = await wireBody(format, oneResultRequest(format.model, pdf, failed));
        expect(onlyResultText(format, body)).toBe(`${failed ? FAILED : ""}${DOCUMENT_NOTE}`);
        expect(JSON.stringify(body)).not.toContain(DATA);
      });
    }

    test(`${format.label}: any other object is sent as its JSON`, async () => {
      const body = await wireBody(format, oneResultRequest(format.model, { type: "row", n: 7 }));
      expect(onlyResultText(format, body)).toBe('{"type":"row","n":7}');
    });
  }

  test("a wire in Claude's own shape keeps the object", async () => {
    const format = FORMATS.find((f) => f.claudeShaped) as Format;
    const body = await wireBody(format, oneResultRequest(format.model, pdf));
    expect(claudeResultOf(body).content).toEqual(pdf);
  });

  test("a converter called without the handler reads it as a list of one", () => {
    const request = oneResultRequest("m", pdf);
    const chat = convertMessagesToOpenAI(request, "m");
    expect(chat.find((m: any) => m.role === "tool").content).not.toContain(DATA);
    expect(chat.at(-1).content[0].type).toBe("file");
    const contents = new GeminiAPIFormat("gemini-4-carbon").convertMessages(request);
    expect(contents[2].parts.map((p: any) => Object.keys(p)[0])).toEqual([
      "functionResponse",
      "inlineData",
    ]);
    expect(JSON.stringify(contents[2].parts[0])).not.toContain(DATA);
  });
});

describe("a document whose source holds content", () => {
  const doc = (content: unknown) => ({
    type: "document",
    title: "TITLE-MARK",
    source: { type: "content", content },
  });
  for (const format of FORMATS.filter((f) => !f.claudeShaped)) {
    test(`${format.label}: its text is sent, and an image in it follows the image rule`, async () => {
      const image = { type: "image", source: { ...PNG.source } };
      const requests = (content: unknown) => [
        { model: format.model, max_tokens: 64, messages: [user(doc(content))] },
        oneResultRequest(format.model, [doc(content)]),
      ];
      for (const request of requests("AS-A-STRING")) {
        const sent = JSON.stringify(await wireBody(format, request));
        expect(sent).toContain("AS-A-STRING");
        expect(sent).not.toContain(DOCUMENT_NOTE);
      }
      for (const request of requests([text("ONE-MARK"), image, text("TWO-MARK")])) {
        const sent = JSON.stringify(await wireBody(format, request));
        expect(sent).toContain("ONE-MARK");
        expect(sent).toContain("TWO-MARK");
        expect(sent).not.toContain(DOCUMENT_NOTE);
        if (format.limits.IMAGE === undefined) expect(sent).toContain(IMAGE_DATA);
        else expect(sent).toContain(IMAGE_NOTE);
      }
      for (const nothing of [undefined, "", [], [text("")]]) {
        for (const request of requests(nothing)) {
          const sent = JSON.stringify(await wireBody(format, request));
          expect(sent).toContain(DOCUMENT_NOTE);
          expect(sent).not.toContain("TITLE-MARK");
        }
      }
    });
  }
});

describe("an image by file id on a Gemini wire", () => {
  const image = { type: "image", source: { type: "file", file_id: "FILE-ID-MARK" } };
  for (const [label, route] of [
    ["Gemini", () => GEMINI],
    ["ag@", antigravity],
  ] as const) {
    test(`${label}: it is a note, at the top level and in a tool result`, async () => {
      for (const request of [
        { model: "m", max_tokens: 64, messages: [user(text("SEE"), image)] },
        oneResultRequest("m", [image]),
      ]) {
        const { body, lines } = await wire(route(), request);
        const sent = JSON.stringify(body);
        expect(sent).toContain(URL_IMAGE_NOTE);
        expect(sent).not.toMatch(/inlineData|FILE-ID-MARK|"OK"/);
        expect(lines.filter((line) => line.includes("FILE-ID-MARK"))).toEqual([]);
      }
    });
  }

  test("an image with data and no source type is still sent", async () => {
    const { type: _type, ...source } = PNG.source;
    const body = await wireBody(GEMINI, {
      model: "m",
      max_tokens: 64,
      messages: [user({ type: "image", source })],
    });
    expect(body.contents[0].parts).toEqual([
      { inlineData: { mimeType: "image/png", data: IMAGE_DATA } },
    ]);
  });
});

describe("a search_result block", () => {
  const block = (content: unknown) => ({
    type: "search_result",
    title: "TITLE-MARK",
    source: "https://search.test/SOURCE-MARK",
    content,
  });
  for (const format of FORMATS.filter((f) => !f.claudeShaped)) {
    test(`${format.label}: title and source stand before its text`, async () => {
      for (const request of [
        { model: format.model, max_tokens: 64, messages: [user(block([text("BODY-MARK")]))] },
        oneResultRequest(format.model, [block([text("BODY-MARK")])]),
      ]) {
        const { body, lines } = await wire(format, request);
        expect(JSON.stringify(body)).toContain(
          "TITLE-MARK\\nhttps://search.test/SOURCE-MARK\\nBODY-MARK"
        );
        expect(lines.filter((l) => /TITLE-MARK|SOURCE-MARK|BODY-MARK/.test(l))).toEqual([]);
      }
      const empty = await wireBody(format, oneResultRequest(format.model, [block([])]));
      expect(onlyResultText(format, empty)).toContain("SOURCE-MARK");
    });
  }
});

describe("the debug log of the last user message", () => {
  const ATTACHED = ["DOC-DATA", "DOC-BLOCK", "HIT-TITLE", "HIT-URL", "HIT-TEXT", "RESULT"];
  const attached = [
    { type: "tool_result", tool_use_id: "toolu_R", content: [text("RESULT-MARK")] },
    {
      type: "document",
      source: { type: "text", media_type: "text/plain", data: "DOC-DATA-MARK" },
    },
    { type: "document", source: { type: "content", content: [text("DOC-BLOCK-MARK")] } },
    {
      type: "search_result",
      title: "HIT-TITLE-MARK",
      source: "https://search.test/HIT-URL-MARK",
      content: [text("HIT-TEXT-MARK")],
    },
  ];
  for (const format of [...FORMATS, { label: "ag@", ...antigravity() }]) {
    test(`${format.label}: only the user's own text, and the type of every other block`, async () => {
      const request = oneResultRequest(format.model, "");
      (request.messages[2] as { content: unknown }).content = [...attached, text("OWN-MARK")];
      const { body, lines } = await wire(format, request, "debug");
      const sent = JSON.stringify(body);
      for (const mark of ATTACHED) {
        expect(sent).toContain(`${mark}-MARK`);
        expect(lines.filter((line) => line.includes(`${mark}-MARK`))).toEqual([]);
      }
      const [line] = lines.filter((l) => l.includes("Last user message"));
      expect(line).toContain("OWN-MARK");
      expect(line).toContain('{"type":"tool_result"},{"type":"document"},{"type":"document"}');
    });
  }

  test("a message that is a string stands as it is", async () => {
    const { lines } = await wire(FORMATS[0], fullRequest("m"), "debug");
    expect(lines.filter((l) => l.endsWith(`Last user message: ${M.USER_LAST}`))).toHaveLength(1);
  });
});

describe("a last user message with nothing to send", () => {
  const PLACEHOLDER = "[The message sent here has no content this model can read.]";
  for (const format of FORMATS) {
    const sentFor = async (...messages: unknown[]) =>
      wireBody(format, { model: format.model, max_tokens: 64, messages });
    const count = (body: any) => JSON.stringify(body).split(PLACEHOLDER).length - 1;

    test(`${format.label}: the request never ends on an assistant message, and is never empty`, async () => {
      for (const last of [
        { role: "user", content: "" },
        user(text("")),
        user(),
        ...(format.claudeShaped ? [] : [user({ type: "opaque_new", data: "OPAQUE" })]),
      ]) {
        expect(count(await sentFor(last))).toBe(1);
        const body = await sentFor(user(text("GO")), assistant(text("SAID")), last);
        expect(count(body)).toBe(1);
        expectInOrder(JSON.stringify(body), ["SAID", PLACEHOLDER]);
      }
    });

    test(`${format.label}: nothing is added when the request ends well without it`, async () => {
      const empty = { role: "user", content: "" };
      expect(count(await sentFor(user(text("GO")), empty))).toBe(0);
      expect(count(await sentFor(empty, user(text("GO"))))).toBe(0);
      // The client's own list ends on an assistant message.
      expect(count(await sentFor(user(text("GO")), empty, assistant(text("SAID"))))).toBe(0);
    });
  }
});

describe("the simple format called without the handler", () => {
  test("an image is a note at its place, beside text and in a tool result", () => {
    const convert = (request: unknown) =>
      convertMessagesToOpenAI(request, "m", undefined, true).at(-1)?.content;
    expect(convert({ messages: [user(text("ONE"), PNG, text("TWO"))] })).toBe(
      `ONE\n\n${IMAGE_NOTE}\n\nTWO`
    );
    expect(convert({ messages: [user(PNG)] })).toBe(IMAGE_NOTE);
    expect(convert(oneResultRequest("m", [text("ONE"), PNG]))).toBe(
      `[Tool Result: Probe #1]: ONE\n${IMAGE_NOTE}`
    );
  });
});

describe("the controls of a request on every wire", () => {
  const controls = { top_p: 0.4, stop_sequences: ["", "STOP-MARK", ""] };
  const ask = (model: string, extra: object = {}) => ({
    model,
    max_tokens: 64,
    messages: [user(text("GO"))],
    ...extra,
  });
  /** Where the wire holds top_p and the stop sequences; undefined: it has no such field. */
  const sentControls = (body: any) => ({
    top_p: body.top_p ?? body.generationConfig?.topP ?? body.options?.top_p,
    stop:
      body.stop ??
      body.stop_sequences ??
      body.generationConfig?.stopSequences ??
      body.options?.stop,
  });
  const BOTH = { top_p: 0.4, stop: ["STOP-MARK"] };
  const notTaken = (lines: string[]) =>
    lines.filter((line) => line.includes("controls this wire does not take"));

  for (const format of FORMATS) {
    const isResponses = format.label.startsWith("Responses");
    const isDevin = format.label.startsWith("Devin");
    const isOllama = format.label.startsWith("Ollama Cloud");

    test(`${format.label}: top_p and stop_sequences`, async () => {
      const request = ask(format.model, controls);
      const { body, lines } = await wire(format, request);
      expect(sentControls(body)).toEqual(
        isDevin
          ? { top_p: undefined, stop: undefined }
          : isResponses
            ? { top_p: 0.4, stop: undefined }
            : format.claudeShaped
              ? { top_p: 0.4, stop: controls.stop_sequences }
              : BOTH
      );
      const missing = [
        ...(isDevin ? ["top_p"] : []),
        ...(isDevin || isResponses ? ["stop_sequences"] : []),
      ];
      expect(notTaken(lines)).toHaveLength(missing.length > 0 ? 1 : 0);
      for (const name of missing) expect(notTaken(lines)[0]).toContain(name);
      expect(lines.filter((line) => line.includes("STOP-MARK"))).toEqual([]);
    });

    test(`${format.label}: neither field without the control, and an unsent tool_choice is named`, async () => {
      const { body, lines } = await wire(format, ask(format.model, { stop_sequences: [""] }));
      if (!format.label.startsWith("local") && !format.claudeShaped) {
        expect(sentControls(body)).toEqual({ top_p: undefined, stop: undefined });
      }
      expect(notTaken(lines)).toEqual([]);
      const forced = await wire(
        format,
        ask(format.model, {
          tools: [{ name: "Probe", input_schema: { type: "object" } }],
          tool_choice: { type: "tool", name: "Probe" },
        })
      );
      expect(notTaken(forced.lines)).toHaveLength(isDevin || isOllama ? 1 : 0);
      if (isDevin || isOllama) {
        expect(notTaken(forced.lines)[0]).toContain("tool_choice");
        expect(JSON.stringify(forced.body)).not.toContain("tool_choice");
      }
    });
  }

  test("ag@: the envelope is the same with and without them, and the log names both", async () => {
    const route = antigravity();
    const without = await wire(route, ask(route.model));
    const withThem = await wire(route, ask(route.model, controls));
    // The one difference is the envelope's own count of the conversation's requests.
    const uncounted = (body: any) => {
      const text = JSON.stringify(body);
      const id: string = body.request.labels.request_id;
      return text.replace(id, id.replace(/-\d+$/, "-N"));
    };
    expect(uncounted(withThem.body)).toBe(uncounted(without.body));
    expect(notTaken(without.lines)).toEqual([]);
    expect(notTaken(withThem.lines)).toHaveLength(1);
    expect(notTaken(withThem.lines)[0]).toContain("top_p, stop_sequences");
  });
});

describe("Ollama Cloud: tools, tool rounds and sampling on the native chat wire", () => {
  const MODEL = "llama4";
  // 65 characters, one more than the OpenAI-shaped wires allow.
  const LONG_NAME = "mcp__plugin_browser-use_browser-use__retry_with_browser_use_agent";
  const route: Route = {
    provider: "ollamacloud",
    model: MODEL,
    adapter: () => new OllamaAPIFormat(MODEL),
  };
  const send = (messages: unknown[], extra = {}) =>
    wire(route, { ...pairingRequest(MODEL, messages), ...extra });
  /** The conversation part of the body, without the system prompt. */
  const sentFor = async (messages: unknown[]) => (await send(messages)).body.messages.slice(1);
  const called = (path: string) => ({
    function: { name: "Read", arguments: { file_path: path } },
  });
  const answered = (content: string) => ({ role: "tool", tool_name: "Read", content });

  test("the tools are declared as functions, with the request's limits as options", async () => {
    const { body } = await send([user(text("GO"))], { max_tokens: 512, temperature: 0 });
    expect(body).toEqual({
      model: MODEL,
      messages: [
        { role: "system", content: "BASE-SYSTEM" },
        { role: "user", content: "GO" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "Read",
            description: "Reads a file.",
            parameters: { type: "object", properties: { file_path: { type: "string" } } },
          },
        },
      ],
      options: { num_predict: 512, temperature: 0 },
      stream: true,
    });
  });

  test("a request with no tools and no limits sends neither field", async () => {
    const { body } = await send([user(text("GO"))], { tools: undefined, max_tokens: undefined });
    expect(Object.keys(body).sort()).toEqual(["messages", "model", "stream"]);
  });

  test("two calls of one tool: object arguments, and results in call order, not in arrival order", async () => {
    const sent = await sentFor([
      user(text("GO")),
      assistant(text("SAID"), readCall("a"), readCall("b")),
      user(resultOf("b", "OF-B"), resultOf("a", "OF-A"), text("LATER")),
    ]);
    expect(sent).toEqual([
      { role: "user", content: "GO" },
      { role: "assistant", content: "SAID", tool_calls: [called("/a"), called("/b")] },
      answered("OF-A"),
      answered("OF-B"),
      { role: "user", content: "LATER" },
    ]);
  });

  test("a failed result says so one time, and its neighbour does not", async () => {
    const sent = await sentFor([
      user(text("GO")),
      assistant(readCall("a"), readCall("b")),
      user(resultOf("a", [text("boom"), text("bang")], true), resultOf("b", "fine")),
    ]);
    expect(sent.slice(1)).toEqual([
      { role: "assistant", content: "", tool_calls: [called("/a"), called("/b")] },
      answered(`${FAILED}boom\nbang`),
      answered("fine"),
    ]);
  });

  test("a call id used again by another tool: each result has the name of its own call", async () => {
    const grep = { type: "tool_use", id: "call_0", name: "Grep", input: { pattern: "x" } };
    const sent = await sentFor([
      user(text("GO")),
      assistant(readCall("call_0")),
      user(resultOf("call_0", "OF-READ")),
      assistant(grep),
      user(resultOf("call_0", "OF-GREP")),
    ]);
    expect(sent.filter((m: any) => m.role === "tool")).toEqual([
      answered("OF-READ"),
      { role: "tool", tool_name: "Grep", content: "OF-GREP" },
    ]);
  });

  for (const [label, source] of [
    ["base64", { type: "base64", media_type: "image/png", data: IMAGE_DATA }],
    ["URL", { type: "url", url: "https://images.test/URL-MARK" }],
  ] as const) {
    test(`a ${label} image becomes a note at its position, and the vision proxy is not asked`, async () => {
      const image = { type: "image", source };
      const { body, lines } = await send([
        user(text("before"), image, text("after")),
        assistant(readCall("a")),
        user(resultOf("a", [text("shot"), image])),
      ]);
      expect(body.messages.slice(1)).toEqual([
        { role: "user", content: `before\n\n${IMAGE_NOTE}\n\nafter` },
        { role: "assistant", content: "", tool_calls: [called("/a")] },
        answered(`shot\n${IMAGE_NOTE}`),
      ]);
      expect(lines.filter((line) => /vision proxy|URL-MARK/.test(line))).toEqual([]);
    });
  }

  test("the converter alone writes a note of the block's own type, never its data", () => {
    const pdf = {
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: M.DOCUMENT },
    };
    const messages = new OllamaAPIFormat(MODEL).convertMessages({
      messages: [
        user(PNG, pdf),
        assistant(readCall("a")),
        user(resultOf("a", [text("page"), pdf, PNG]), resultOf("gone", "ORPHAN")),
      ],
    });
    expect(messages).toEqual([
      { role: "user", content: `${IMAGE_NOTE}\n\n${DOCUMENT_NOTE}` },
      { role: "assistant", content: "", tool_calls: [called("/a")] },
      answered(`page\n${DOCUMENT_NOTE}\n${IMAGE_NOTE}`),
      { role: "user", content: "[Tool Result]: ORPHAN" },
    ]);
  });

  test("a name over 64 characters goes out whole, and its call comes back under it", async () => {
    const provider = {
      name: "ollamacloud",
      baseUrl: "http://wire.test",
      apiPath: "/api/chat",
      apiKeyEnvVar: "",
      prefixes: [],
    } as RemoteProvider;
    const handler = new ComposedHandler(
      new OllamaProviderTransport(provider, "test-key"),
      MODEL,
      MODEL,
      8080,
      { adapter: new OllamaAPIFormat(MODEL) }
    );
    const sent: any[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      const call = { function: { name: body.tools?.[0].function.name, arguments: { x: 1 } } };
      const answer = [
        { message: { role: "assistant", content: "", tool_calls: [call] }, done: false },
        { done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 },
      ];
      return new Response(answer.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    }) as unknown as typeof fetch;
    const response = await handler.handle(makeContext(), {
      ...pairingRequest(MODEL, [
        user(text("GO")),
        assistant({ type: "tool_use", id: "a", name: LONG_NAME, input: { x: 0 } }),
        user(resultOf("a", "DONE")),
      ]),
      stream: true,
      tools: [{ name: LONG_NAME, description: "Retries.", input_schema: { type: "object" } }],
    });
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)));

    expect(sent).toHaveLength(1);
    expect(sent[0].tools?.[0].function.name).toBe(LONG_NAME);
    expect(sent[0].messages[2].tool_calls[0].function.name).toBe(LONG_NAME);
    expect(sent[0].messages[3].tool_name).toBe(LONG_NAME);
    const block = events.find((e) => e.content_block?.type === "tool_use").content_block;
    expect(block.name).toBe(LONG_NAME);
    expect(events.find((e) => e.type === "message_delta").delta.stop_reason).toBe("tool_use");
  });
});

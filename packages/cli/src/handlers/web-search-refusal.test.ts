import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Context } from "hono";
import { AnthropicAPIFormat } from "../adapters/anthropic-api-format.js";
import { OpenAIAPIFormat } from "../adapters/openai-api-format.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { isProtocolMismatch } from "../providers/wire-try-in-turn.js";
import { ComposedHandler, type ComposedHandlerOptions } from "./composed-handler.js";
import { FallbackHandler } from "./fallback-handler.js";
import { sanitizeErrorMessage } from "./shared/anthropic-error.js";
import {
  decideHopFailure,
  isRejectedCredentialAnswer,
  isRetryableError,
} from "./shared/hop-decision.js";
import { hasQuotaExhaustionWording } from "./shared/quota-exhaustion.js";
import {
  isWebSearchRequest,
  webSearchRefusalMessage,
  webSearchRefusalResponse,
} from "./web-search-refusal.js";

const WEB_SEARCH = { type: "web_search_20250305", name: "web_search", max_uses: 8 };
const READ = { name: "Read", description: "Read a file", input_schema: { type: "object" } };

function searchPayload(model: string, tools: unknown[] = [WEB_SEARCH]) {
  return {
    model,
    max_tokens: 64,
    stream: true,
    tool_choice: { type: "auto" },
    tools,
    messages: [{ role: "user", content: "Perform a web search for the query: bun 2" }],
  };
}

function makeContext(): Context {
  return {
    req: { header: () => ({}) },
    header: () => {},
    get: () => undefined,
    set: () => {},
    body: (body: BodyInit | null, init?: ResponseInit) => new Response(body, init),
    json: (body: unknown, status?: number, headers?: HeadersInit) =>
      new Response(JSON.stringify(body), { status: status ?? 200, headers }),
  } as unknown as Context;
}

function makeTransport(name: string): ProviderTransport {
  return {
    name,
    displayName: name,
    streamFormat: "openai-sse",
    getEndpoint: () => "http://upstream.test/v1/messages",
    getHeaders: async () => ({ Authorization: "Bearer sk-test" }),
  } as unknown as ProviderTransport;
}

function makeHandler(provider: string, model: string, options: ComposedHandlerOptions) {
  return new ComposedHandler(makeTransport(provider), model, model, 0, options);
}

const openaiFormat = (model: string) => ({ adapter: new OpenAIAPIFormat(model) });
const anthropicFormat = (model: string) => ({ adapter: new AnthropicAPIFormat(model, "test") });

const realFetch = globalThis.fetch;
let sentBodies: any[] = [];

beforeEach(() => {
  sentBodies = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sentBodies.push(JSON.parse(String(init?.body)));
    return new Response(
      JSON.stringify({ error: { type: "invalid_request_error", message: "stub upstream" } }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("isWebSearchRequest", () => {
  test.each(["web_search_20250305", "web_search_20260209"])("accepts a lone %s", (type) => {
    expect(isWebSearchRequest({ tools: [{ ...WEB_SEARCH, type }] })).toBe(true);
  });

  test.each([
    ["another tool beside it", { tools: [WEB_SEARCH, READ] }],
    ["two web_search entries", { tools: [WEB_SEARCH, WEB_SEARCH] }],
    ["a client function named web_search", { tools: [{ ...READ, name: "web_search" }] }],
    [
      "a custom tool named web_search",
      { tools: [{ ...READ, type: "custom", name: "web_search" }] },
    ],
    ["another server tool", { tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] }],
    ["an empty list", { tools: [] }],
    ["a null tool", { tools: [null] }],
    ["tools that are not a list", { tools: "web_search_20250305" }],
    ["no tools", {}],
    ["null", null],
    ["undefined", undefined],
  ])("rejects %s", (_name, payload) => {
    expect(isWebSearchRequest(payload)).toBe(false);
  });
});

describe("webSearchRefusalResponse", () => {
  const model = "gpt-6.2-sol";

  test("is a 400 Anthropic error envelope carrying the whole message", async () => {
    const res = webSearchRefusalResponse(model);
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: webSearchRefusalMessage(model) },
    });
  });

  test("names the model and the alternatives", () => {
    const message = webSearchRefusalMessage(model);
    for (const word of [model, "WebSearch", "claudish", "MCP", "Exa", "Firecrawl", "WebFetch"]) {
      expect(message).toContain(word);
    }
  });

  test("a long model id does not cut the alternatives off", () => {
    const message = webSearchRefusalMessage("vendor/".padEnd(150, "x"));
    expect(sanitizeErrorMessage(message)).toBe(message);
  });

  test("no classifier reads it as a reason to try another API or hop", async () => {
    const res = webSearchRefusalResponse(model);
    const body = await res.text();
    expect(isProtocolMismatch(res.status, body)).toBe(false);
    expect(hasQuotaExhaustionWording(body)).toBe(false);
    expect(isRejectedCredentialAnswer(res.status, body)).toBe(false);
    for (const name of ["OpenRouter", "Antigravity", "OpenCode Zen Go"]) {
      expect(isRetryableError(res.status, body, name, res.headers)).toBe(false);
      expect(
        decideHopFailure({
          kind: "response",
          status: res.status,
          headers: res.headers,
          body,
          name,
        })
      ).toEqual({ action: "stop", reason: "non-retryable" });
    }
  });
});

describe("ComposedHandler", () => {
  test.each([
    ["a foreign model, OpenAI format", "openrouter", "gpt-6.2-sol", openaiFormat, {}],
    ["a foreign model, Anthropic format", "kimi", "kimi-k3", anthropicFormat, {}],
    ["a Claude model, OpenAI format", "openrouter", "claude-opus-5", openaiFormat, {}],
    [
      "a claude-* id its provider marks foreign",
      "aggregator",
      "claude-opus-5",
      anthropicFormat,
      { forceForeignModel: true },
    ],
  ])("refuses for %s, with no upstream call", async (_name, provider, model, format, extra) => {
    const handler = makeHandler(provider, model, { ...format(model), ...extra });
    const res = await handler.handle(makeContext(), searchPayload(model));
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toBe(webSearchRefusalMessage(model));
    expect(sentBodies).toHaveLength(0);
  });

  test("forwards the server tool of a Claude model on an Anthropic-format route", async () => {
    const model = "claude-opus-5";
    const handler = makeHandler("anthropic", model, anthropicFormat(model));
    await handler.handle(makeContext(), searchPayload(model));
    expect(sentBodies.length).toBeGreaterThan(0);
    expect(sentBodies[0].tools).toEqual([WEB_SEARCH]);
  });

  test("does not refuse a foreign request that has other tools too", async () => {
    const model = "gpt-6.2-sol";
    const handler = makeHandler("openrouter", model, openaiFormat(model));
    await handler.handle(makeContext(), searchPayload(model, [WEB_SEARCH, READ]));
    expect(sentBodies.length).toBeGreaterThan(0);
  });

  test("a refusal drops the fallback metadata set for this request", async () => {
    const model = "gpt-6.2-sol";
    const handler = makeHandler("openrouter", model, openaiFormat(model));
    handler.setFallbackMeta(["first", "openrouter"], 1);
    await handler.handle(makeContext(), searchPayload(model));
    expect((handler as any).pendingFallbackMeta).toBeUndefined();
  });
});

test("a routing chain returns the first hop's refusal, with no upstream call", async () => {
  const chain = new FallbackHandler([
    { name: "First", handler: makeHandler("first", "model-one", openaiFormat("model-one")) },
    { name: "Second", handler: makeHandler("second", "model-two", openaiFormat("model-two")) },
  ]);
  const res = await chain.handle(makeContext(), searchPayload("model-one"));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    type: "error",
    error: { type: "invalid_request_error", message: webSearchRefusalMessage("model-one") },
  });
  expect(sentBodies).toHaveLength(0);
});

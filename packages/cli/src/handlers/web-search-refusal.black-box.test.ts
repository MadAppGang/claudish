import { afterEach, beforeEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { AnthropicAPIFormat } from "../adapters/anthropic-api-format.js";
import { OpenAIAPIFormat } from "../adapters/openai-api-format.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";
import { FallbackHandler } from "./fallback-handler.js";
import { isWebSearchRequest, webSearchRefusalMessage } from "./web-search-refusal.js";

const QUERY = "Perform a web search for the query: bun runtime";
const GPT_MODEL = "gpt-6";
const KIMI_MODEL = "kimi-k3";
const CLAUDE_MODEL = "claude-opus-5";
const SEARCH_TOOL = { type: "web_search_20250305", name: "web_search", max_uses: 8 };
const READ_TOOL = {
  name: "Read",
  description: "Read a file.",
  input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function searchRequest(model: string, tools: unknown[] = [SEARCH_TOOL]) {
  return {
    model,
    stream: true,
    max_tokens: 32000,
    tool_choice: { type: "auto" },
    system: [{ type: "text", text: "You run a web search for another Claude model." }],
    messages: [{ role: "user", content: [{ type: "text", text: QUERY }] }],
    tools,
  };
}

const realFetch = globalThis.fetch;
const sent: { url: string; body: string }[] = [];

beforeEach(() => {
  sent.length = 0;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body ?? "") });
    // Stop after receipt so forwarding tests do not depend on a stream parser.
    return Response.json(
      { error: { message: "Stub received the provider request" } },
      { status: 400 }
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function fakeHop(
  provider: "anthropic" | "kimi-coding" | "openai",
  model: string,
  format: "chat-completions" | "messages"
) {
  const url = `https://${provider}.test/v1/${format === "messages" ? "messages" : "chat/completions"}`;
  const transport: ProviderTransport = {
    name: provider,
    displayName: provider,
    streamFormat: format === "messages" ? "anthropic-sse" : "openai-sse",
    getEndpoint: () => url,
    getHeaders: async () => ({}),
  };
  const adapter =
    format === "messages" ? new AnthropicAPIFormat(model) : new OpenAIAPIFormat(model);
  const handler = new ComposedHandler(transport, model, model, 8080, { adapter });
  return { name: provider, provider, handler, url };
}

function send(
  handler: ComposedHandler | FallbackHandler,
  payload: ReturnType<typeof searchRequest>
) {
  const app = new Hono();
  app.post("/v1/messages", async (c) => handler.handle(c, await c.req.json()));
  return app.request("/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function readRefusal(response: Response) {
  expect(sent).toHaveLength(0);
  expect(response.status).toBe(400);
  expect(response.headers.get("content-type")).toMatch(/^application\/json(?:;|$)/i);
  const raw = await response.text();
  const body = JSON.parse(raw);
  expect(body).toEqual({
    type: "error",
    error: { type: "invalid_request_error", message: expect.any(String) },
  });
  return { raw, message: body.error.message as string };
}

function forwardedBody(url: string, model: string) {
  expect(sent).toHaveLength(1);
  expect(sent[0].url).toBe(url);
  const body = JSON.parse(sent[0].body);
  expect(body.model).toBe(model);
  expect(body.messages).toEqual(
    expect.arrayContaining([expect.objectContaining({ role: "user" })])
  );
  const userMessage = body.messages.find((message: { role: string }) => message.role === "user");
  expect(JSON.stringify(userMessage.content)).toContain(QUERY);
  return body;
}

test("refuses a standalone WebSearch request with a JSON 400", async () => {
  const { handler } = fakeHop("openai", GPT_MODEL, "chat-completions");
  await readRefusal(await send(handler, searchRequest(GPT_MODEL)));
});

test("refuses WebSearch on a foreign Anthropic Messages route", async () => {
  const { handler } = fakeHop("kimi-coding", KIMI_MODEL, "messages");
  const tool = { ...SEARCH_TOOL, type: "web_search_20260209", blocked_domains: ["blocked.test"] };
  const { message } = await readRefusal(await send(handler, searchRequest(KIMI_MODEL, [tool])));
  expect(message).toContain(KIMI_MODEL);
});

test("returns the complete WebSearch guidance for the model", async () => {
  const { handler } = fakeHop("openai", GPT_MODEL, "chat-completions");
  const tool = { ...SEARCH_TOOL, type: "web_search_20260318", allowed_domains: ["docs.test"] };
  const { message } = await readRefusal(await send(handler, searchRequest(GPT_MODEL, [tool])));
  expect(message).toBe(webSearchRefusalMessage(GPT_MODEL));
  for (const term of [GPT_MODEL, "WebSearch", "claudish", "MCP", "Exa", "Firecrawl", "WebFetch"]) {
    expect(message).toContain(term);
  }
});

test("returns one hop's refusal unchanged from a two-hop routing chain", async () => {
  const first = fakeHop("openai", GPT_MODEL, "chat-completions");
  const second = fakeHop("kimi-coding", KIMI_MODEL, "messages");
  const payload = searchRequest(GPT_MODEL);
  const firstRefusal = await readRefusal(await send(first.handler, payload));
  const secondRefusal = await readRefusal(await send(second.handler, payload));
  const chain = new FallbackHandler([first, second]);
  const chainRefusal = await readRefusal(await send(chain, payload));

  expect([firstRefusal.raw, secondRefusal.raw]).toContain(chainRefusal.raw);
  expect(chainRefusal.message).not.toMatch(/all providers failed/i);
});

test("forwards a conversation with WebSearch beside another tool", async () => {
  const { handler, url } = fakeHop("openai", GPT_MODEL, "chat-completions");
  await send(handler, searchRequest(GPT_MODEL, [SEARCH_TOOL, READ_TOOL]));

  expect(forwardedBody(url, GPT_MODEL).tools).toContainEqual(
    expect.objectContaining({
      type: "function",
      function: expect.objectContaining({
        name: READ_TOOL.name,
        parameters: READ_TOOL.input_schema,
      }),
    })
  );
});

test("forwards an ordinary function named web_search", async () => {
  const { handler, url } = fakeHop("openai", GPT_MODEL, "chat-completions");
  const tool = {
    name: "web_search",
    description: "Look up a term in the local index.",
    input_schema: {
      type: "object",
      properties: { term: { type: "string" } },
      required: ["term"],
    },
  };
  await send(handler, searchRequest(GPT_MODEL, [tool]));

  expect(forwardedBody(url, GPT_MODEL).tools).toEqual([
    expect.objectContaining({
      type: "function",
      function: expect.objectContaining({ name: tool.name, parameters: tool.input_schema }),
    }),
  ]);
});

test("forwards the WebSearch tool unchanged to the Claude API", async () => {
  const { handler, url } = fakeHop("anthropic", CLAUDE_MODEL, "messages");
  const tool = { ...SEARCH_TOOL, type: "web_search_20260318", allowed_domains: ["docs.test"] };
  await send(handler, searchRequest(`anthropic@${CLAUDE_MODEL}`, [tool]));

  expect(forwardedBody(url, CLAUDE_MODEL).tools).toEqual([tool]);
});

test("refuses a Claude-named model on an OpenAI-format route", async () => {
  const { handler } = fakeHop("openai", CLAUDE_MODEL, "chat-completions");
  const { message } = await readRefusal(await send(handler, searchRequest(CLAUDE_MODEL)));
  expect(message).toContain(CLAUDE_MODEL);
});

test("treats malformed payloads as non-WebSearch requests", () => {
  for (const payload of [null, {}, { tools: null }, { tools: [null] }]) {
    expect(isWebSearchRequest(payload)).toBe(false);
  }
});

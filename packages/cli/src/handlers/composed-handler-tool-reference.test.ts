// End to end through the handler: a ToolSearch result that holds only a
// `tool_reference` item reaches the model as a sentence that names the tool,
// not as `OK` or the item's JSON, through the Gemini and the Chat Completions
// converter and under the tool-name alias. The Claude API and Claude on Vertex
// replace the item with the tool's definition, so there it is sent as it came.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Context } from "hono";
import { AnthropicAPIFormat } from "../adapters/anthropic-api-format.js";
import { GeminiAPIFormat } from "../adapters/gemini-api-format.js";
import { OllamaAPIFormat } from "../adapters/ollama-api-format.js";
import { OpenAIAPIFormat } from "../adapters/openai-api-format.js";
import { credentials } from "../auth/credentials/authority.js";
import type { CredentialProvider } from "../auth/credentials/types.js";
import * as logger from "../logger.js";
import { AnthropicProviderTransport } from "../providers/transport/anthropic-compat.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { VertexProviderTransport } from "../providers/transport/vertex-oauth.js";
import { ComposedHandler } from "./composed-handler.js";
import type { RemoteProvider } from "./shared/remote-provider-types.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function makeContext(): Context {
  return {
    req: { header: () => ({}) },
    header: () => {},
    body: (body: BodyInit | null, init?: ResponseInit) => new Response(body, init),
    json: (body: unknown, status?: number) =>
      new Response(JSON.stringify(body), { status: status ?? 200 }),
  } as unknown as Context;
}

function geminiTransport(providerName: string) {
  const sentBodies: string[] = [];
  const transport = {
    name: providerName,
    displayName: providerName,
    streamFormat: "gemini-sse",
    getEndpoint: () => "http://localhost/v1/stream",
    getHeaders: async () => ({}),
    transformPayload: (p: any) => p,
  } as unknown as ProviderTransport;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sentBodies.push(String(init?.body ?? ""));
    const chunk = `data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 },
    })}\n\n`;
    return new Response(chunk, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { transport, sentBodies };
}

const tool = (name: string) => ({
  name,
  description: `${name}.`,
  input_schema: { type: "object", properties: {} },
});

type Wire = "gemini" | "chat-completions" | "openai" | "ollama";

/** The body sent for a ToolSearch whose result holds only a reference to `loaded`. */
async function sentBody(
  providerName: string,
  model: string,
  loaded: string,
  wire: Wire,
  otherTools: string[] = []
) {
  const { transport, sentBodies } = geminiTransport(providerName);
  // The handler takes its converter from `adapter`, never from the provider
  // name; with none it builds a Chat Completions body.
  const adapters = {
    gemini: () => ({ adapter: new GeminiAPIFormat(model) }),
    openai: () => ({ adapter: new OpenAIAPIFormat(model) }),
    ollama: () => ({ adapter: new OllamaAPIFormat(model) }),
    "chat-completions": () => ({}),
  };
  const options = adapters[wire]();
  const handler = new ComposedHandler(transport, model, model, 8080, options);
  const res = await handler.handle(makeContext(), {
    model,
    max_tokens: 64,
    stream: true,
    system: "You are a coding agent.",
    tools: [tool("ToolSearch"), ...otherTools.map(tool), tool(loaded)],
    messages: [
      { role: "user", content: "load the tool" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: { query: loaded } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "tool_reference", tool_name: loaded }],
          },
        ],
      },
    ],
  });
  await res.body?.getReader().read();
  return JSON.parse(sentBodies[0] ?? "{}");
}

/** What each `functionResponse` part of a Gemini-shaped body says. */
const functionResponses = (body: any) =>
  (body.contents ?? [])
    .flatMap((turn: any) => turn.parts ?? [])
    .filter((part: any) => part.functionResponse)
    .map((part: any) => part.functionResponse.response.content);

/** What each `tool` message of a Chat Completions body says. */
const toolMessages = (body: any) =>
  (body.messages ?? [])
    .filter((message: any) => message.role === "tool")
    .map((message: any) => message.content);

describe("a ToolSearch result that holds only a tool reference", () => {
  test("Gemini converter: the model reads which tool was loaded, not OK", async () => {
    const body = await sentBody("gemini", "gemini-4-argon", "WebFetch", "gemini");
    expect(functionResponses(body)).toEqual(["Loaded: WebFetch. It is in your tool list now."]);
  });

  test("antigravity: the sentence uses the name the tool is declared under", async () => {
    const body = await sentBody("antigravity", "gemini-4-argon", "Read", "gemini");
    expect(functionResponses(body)).toEqual(["Loaded: read_file. It is in your tool list now."]);
  });

  test("antigravity serving a Claude model: the sentence is sent as well", async () => {
    const body = await sentBody("antigravity", "claude-opus-5-5", "WebFetch", "gemini");
    expect(functionResponses(body)).toEqual(["Loaded: WebFetch. It is in your tool list now."]);
  });

  test("Chat Completions converter: the tool message is the sentence, not the item's JSON", async () => {
    const body = await sentBody("openrouter", "kimi-k3", "WebFetch", "chat-completions");
    expect(toolMessages(body)).toEqual(["Loaded: WebFetch. It is in your tool list now."]);
  });

  test("a name over the converter's length limit: the sentence uses the encoded name", async () => {
    const long = "mcp__plugin_browser-use_browser-use__retry_with_browser_use_agent";
    const body = await sentBody("openai", "gpt-6-astra", long, "openai");
    const declared = body.tools.map((t: any) => t.function.name);
    const sent = declared.find((name: string) => name.startsWith("mcp__plugin_browser-use"));
    expect(sent).not.toBe(long);
    expect(toolMessages(body)).toEqual([`Loaded: ${sent}. It is in your tool list now.`]);
  });

  test("a long name whose encoded form another tool already has: the sentence uses the salted name", async () => {
    const long = "mcp__plugin_browser-use_browser-use__retry_with_browser_use_agent";
    const taken = "mcp__plugin_browser-use_browser-use__retry_with_browser_1c0e0367";
    const body = await sentBody("openai", "gpt-6-astra", long, "openai", [taken]);
    const declared = body.tools.map((t: any) => t.function.name);
    const sent = declared[declared.length - 1];
    expect(declared).toContain(taken);
    expect(sent).not.toBe(taken);
    expect(sent).not.toBe(long);
    expect(toolMessages(body)).toEqual([`Loaded: ${sent}. It is in your tool list now.`]);
  });

  test("Gemini converter, a name it cuts at 64 characters: the sentence uses the cut name", async () => {
    const long = "mcp__plugin_browser-use_browser-use__retry_with_browser_use_agent";
    const body = await sentBody("gemini", "gemini-4-argon", long, "gemini");
    const declared = body.tools[0].functionDeclarations.map((d: any) => d.name);
    const sent = declared.find((name: string) => name.startsWith("mcp__plugin_browser-use"));
    expect(sent).not.toBe(long);
    expect(functionResponses(body)).toEqual([`Loaded: ${sent}. It is in your tool list now.`]);
  });

  test("Ollama Cloud, a name over 64 characters: the sentence uses it whole, as declared", async () => {
    const long = "mcp__plugin_browser-use_browser-use__retry_with_browser_use_agent";
    const body = await sentBody("ollamacloud", "kimi-k3", long, "ollama");
    expect(body.tools?.map((t: any) => t.function.name)).toEqual(["ToolSearch", long]);
    expect(toolMessages(body)).toEqual([`Loaded: ${long}. It is in your tool list now.`]);
  });

  test("a tool past the converter's tool-count cap: the sentence says it is not loaded", async () => {
    const others = Array.from({ length: 127 }, (_, i) => `deferred_${i}`);
    const body = await sentBody("openai", "gpt-6-astra", "deferred_last", "openai", others);
    const declared = body.tools.map((t: any) => t.function.name);
    expect(declared).toHaveLength(128);
    expect(declared).not.toContain("deferred_last");
    expect(toolMessages(body)).toEqual(["Not loaded: deferred_last. It is not in your tool list."]);
  });
});

/** A transport of `name` on Claude's own message shape, signed with a fake key. */
const messagesTransport = (name: string) =>
  new AnthropicProviderTransport(
    {
      name,
      baseUrl: "http://localhost",
      apiPath: "/v1/messages",
      apiKeyEnvVar: "",
      prefixes: [],
    } as RemoteProvider,
    "test-key"
  );

const CLAUDE = "claude-opus-5-5";
const vertexTransport = () =>
  new VertexProviderTransport(
    { projectId: "test-project", location: "global" },
    { publisher: "anthropic", model: CLAUDE }
  );

const reference = (name: string) => ({ type: "tool_reference", tool_name: name });
const result = (id: string, content: any[]) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
});
const text = (value: string) => ({ type: "text", text: value });
const notLoaded = (name: string) => text(`Not loaded: ${name}. It is not in your tool list.`);
const DEFERRED = { ...tool("WebFetch"), defer_loading: true };

/**
 * The body on the wire for one ToolSearch call per entry of `results`, whose
 * result holds that entry, then `after` in the same message. And the log lines.
 */
async function sentMessagesBody(
  transport: ProviderTransport,
  model: string,
  results: any[][],
  tools: any[] = [tool("ToolSearch"), DEFERRED],
  after: any[] = []
) {
  const sent: any[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json(
      { type: "error", error: { type: "invalid_request_error", message: "stop here" } },
      { status: 400 }
    );
  }) as unknown as typeof fetch;
  const handler = new ComposedHandler(transport, model, model, 8080, {
    adapter: new AnthropicAPIFormat(model, transport.name),
  });
  const logged = spyOn(logger, "log");
  try {
    await handler.handle(makeContext(), {
      model,
      max_tokens: 64,
      stream: true,
      tools,
      messages: [
        { role: "user", content: "load the tool" },
        {
          role: "assistant",
          content: results.map((_, i) => ({
            type: "tool_use",
            id: `t${i + 1}`,
            name: "ToolSearch",
            input: { query: "q" },
          })),
        },
        {
          role: "user",
          content: [...results.map((content, i) => result(`t${i + 1}`, content)), ...after],
        },
      ],
    });
    return { sent, lines: logged.mock.calls.map((call) => String(call[0])) };
  } finally {
    logged.mockRestore();
    await handler.shutdown();
  }
}

const resultMessage = (body: any) => body.messages[2].content;
const resultOf = (body: any) => resultMessage(body)[0];

/** Runs `body` with a Vertex credential that signs without reading any login. */
async function withVertexCredential(body: () => Promise<void>) {
  const real = credentials.get("vertex");
  if (!real) throw new Error("the authority has no vertex credential to restore");
  const fake: CredentialProvider = {
    catalogName: "vertex",
    isAvailable: async () => true,
    describeReadiness: async () => ({ readiness: "present" }),
    getRequestAuth: async () => ({ headers: { Authorization: "Bearer test-token" } }),
  };
  credentials.register(fake, ["vertex"]);
  credentials.invalidate("vertex");
  try {
    await body();
  } finally {
    credentials.register(real, ["vertex"]);
    credentials.invalidate("vertex");
  }
}

describe("a tool reference on a provider that expands it", () => {
  const wires: [string, () => ProviderTransport][] = [
    ["the Claude API", () => messagesTransport("anthropic")],
    ["Claude on Vertex", vertexTransport],
  ];
  for (const [name, transport] of wires) {
    test(`${name}: the reference to a declared tool is sent as it came`, () =>
      withVertexCredential(async () => {
        const { sent, lines } = await sentMessagesBody(transport(), CLAUDE, [
          [reference("WebFetch")],
        ]);
        expect(sent).toHaveLength(1);
        expect(resultOf(sent[0])).toEqual({
          type: "tool_result",
          tool_use_id: "t1",
          content: [reference("WebFetch")],
        });
        expect(sent[0].tools).toEqual([tool("ToolSearch"), DEFERRED]);
        expect(lines.filter((line) => line.includes("not sent:"))).toEqual([]);
      }));

    test(`${name}: the reference to a tool that is not declared is the sentence`, () =>
      withVertexCredential(async () => {
        const { sent } = await sentMessagesBody(
          transport(),
          CLAUDE,
          [[reference("WebFetch")]],
          [tool("ToolSearch")]
        );
        expect(resultOf(sent[0]).content).toEqual([
          { type: "text", text: "Not loaded: WebFetch. It is not in your tool list." },
        ]);
      }));

    // The API documents a result that holds references only, so no sentence is
    // put beside a reference that is sent.
    test(`${name}: the sentence for an undeclared reference follows a result that keeps one`, () =>
      withVertexCredential(async () => {
        const { sent } = await sentMessagesBody(transport(), CLAUDE, [
          [reference("Missing"), reference("WebFetch")],
        ]);
        expect(resultMessage(sent[0])).toEqual([
          result("t1", [reference("WebFetch")]),
          notLoaded("Missing"),
        ]);
      }));

    test(`${name}: text the client put beside a reference stays there`, () =>
      withVertexCredential(async () => {
        const { sent } = await sentMessagesBody(transport(), CLAUDE, [
          [text("found two"), reference("WebFetch"), reference("Missing")],
        ]);
        expect(resultMessage(sent[0])).toEqual([
          result("t1", [text("found two"), reference("WebFetch")]),
          notLoaded("Missing"),
        ]);
      }));

    test(`${name}: with two results in one message the sentence follows the last result`, () =>
      withVertexCredential(async () => {
        const { sent } = await sentMessagesBody(
          transport(),
          CLAUDE,
          [[reference("Missing"), reference("WebFetch")], [reference("Gone")]],
          undefined,
          [text("go on")]
        );
        expect(resultMessage(sent[0])).toEqual([
          result("t1", [reference("WebFetch")]),
          result("t2", [notLoaded("Gone")]),
          notLoaded("Missing"),
          text("go on"),
        ]);
      }));
  }

  test("another provider on the same message shape, a Claude model included: the sentence", async () => {
    for (const model of ["kimi-k3", CLAUDE]) {
      const { sent } = await sentMessagesBody(messagesTransport("minimax"), model, [
        [reference("WebFetch")],
      ]);
      expect(resultOf(sent[0]).content).toEqual([
        { type: "text", text: "Loaded: WebFetch. It is in your tool list now." },
      ]);
    }
  });
});

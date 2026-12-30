/**
 * Optional controls that an upstream refuses: they are dropped and the request
 * is sent again, and a control refused as a FIELD is left out of the next
 * request on the same connection.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Context } from "hono";
import { AnthropicAPIFormat } from "../adapters/anthropic-api-format.js";
import type { BaseAPIFormat } from "../adapters/base-api-format.js";
import { CodexAPIFormat } from "../adapters/codex-api-format.js";
import { GeminiAPIFormat } from "../adapters/gemini-api-format.js";
import { resetReasoningEffortMemo } from "../adapters/grok-effort-support.js";
import { GrokModelDialect } from "../adapters/grok-model-dialect.js";
import { OllamaAPIFormat } from "../adapters/ollama-api-format.js";
import { OpenAIAPIFormat } from "../adapters/openai-api-format.js";
import * as logger from "../logger.js";
import type { ResolvedConnection } from "../providers/connection-resolver.js";
import type { KnownWire, WireApi } from "../providers/connection-wire.js";
import { declaredConnection } from "../providers/declared-wire.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler, type ComposedHandlerOptions } from "./composed-handler.js";
import { _resetRefusedControlsForTest } from "./shared/refused-controls.js";

const realFetch = globalThis.fetch;
beforeEach(_resetRefusedControlsForTest);
afterEach(() => {
  globalThis.fetch = realFetch;
  _resetRefusedControlsForTest();
});

const MODEL = "vendor/model-c";
const ENDPOINT = "http://refuses.test/v1";

const ANSWER = `data: ${JSON.stringify({
  id: "c1",
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
})}\n\ndata: [DONE]\n\n`;

/** An upstream: `judge` returns the error text for a body, or undefined to answer. */
function upstream(judge: (body: any, call: number) => string | undefined, status = 400) {
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const message = judge(body, bodies.length);
    return message === undefined
      ? new Response(ANSWER, { headers: { "content-type": "text/event-stream" } })
      : Response.json({ error: { message } }, { status });
  }) as unknown as typeof fetch;
  return bodies;
}

const wireOf = (api: WireApi, overrides: Partial<KnownWire> = {}): KnownWire => ({
  status: "known",
  api,
  tokenParam: "max_tokens",
  toolsWithReasoning: "ok",
  reasoning: { status: "not_applicable" },
  speed: { status: "not_applicable" },
  evidence: [],
  ...overrides,
});

function connection(
  over: Partial<ResolvedConnection> = {},
  api: WireApi = "chat-completions"
): ResolvedConnection {
  return {
    provider: "openai",
    modelId: "model-c",
    externalModelId: MODEL,
    generationId: "refused-test",
    route: { routeId: "route-a", routeProfileId: "direct" },
    profile: { kind: "direct", apis: { [api]: { baseUrl: ENDPOINT } } },
    wire: wireOf(api),
    ...over,
  };
}

function handlerFor(
  options: ComposedHandlerOptions = {},
  { name = "openai", endpoint = ENDPOINT, format = "openai-sse" } = {}
): ComposedHandler {
  const transport = {
    name,
    displayName: name,
    streamFormat: format,
    getEndpoint: () => endpoint,
    getHeaders: async () => ({}),
  } as unknown as ProviderTransport;
  return new ComposedHandler(transport, MODEL, MODEL, 8080, {
    adapter: new OpenAIAPIFormat(MODEL),
    ...options,
  });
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

const TOOL = { name: "Read", description: "Reads.", input_schema: { type: "object" } };
const request = (extra: object = {}) => ({
  model: MODEL,
  max_tokens: 64,
  top_p: 0.4,
  stop_sequences: ["END"],
  messages: [{ role: "user", content: "hi" }],
  ...extra,
});

/** One turn: the answer's status and text, and the log lines. */
async function turn(handler: ComposedHandler, extra: object = {}) {
  const level = spyOn(logger, "getLogLevel").mockReturnValue("info");
  const logged = spyOn(logger, "log");
  try {
    const response = await handler.handle(makeContext(), request(extra));
    return {
      status: response.status,
      text: await response.text(),
      lines: logged.mock.calls.map((call) => String(call[0])),
    };
  } finally {
    logged.mockRestore();
    level.mockRestore();
  }
}

const refuse = (field: string, message: string) => (body: any) =>
  body[field] === undefined ? undefined : message;
const UNKNOWN_TOP_P = "Unknown parameter: 'top_p'";
const LEFT_OUT = "refused earlier by this connection";

describe("what one refusal costs on the next turn", () => {
  test("a refused field: 3 requests for two turns, and a log line for the field left out", async () => {
    const bodies = upstream(refuse("top_p", UNKNOWN_TOP_P));
    const handler = handlerFor({ connection: connection() });
    const first = await turn(handler);
    const second = await turn(handler);
    expect(bodies.map((b) => [b.top_p, b.stop])).toEqual([
      [0.4, ["END"]],
      [undefined, ["END"]],
      [undefined, ["END"]],
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.lines.filter((l) => l.includes(LEFT_OUT))).toEqual([]);
    const [line, ...more] = second.lines.filter((l) => l.includes(LEFT_OUT));
    expect(more).toEqual([]);
    expect(line).toContain("top_p");
    expect(line).not.toContain("0.4");
  });

  test("a refused value: 4 requests for two turns, and nothing is stored", async () => {
    const bodies = upstream(refuse("top_p", "Invalid value for 'top_p': must be <= 0.3"));
    const handler = handlerFor({ connection: connection() });
    await turn(handler);
    const { lines } = await turn(handler);
    expect(bodies.map((b) => b.top_p)).toEqual([0.4, undefined, 0.4, undefined]);
    expect(lines.filter((l) => l.includes(LEFT_OUT))).toEqual([]);
  });

  test("a new handler for the same connection knows it", async () => {
    const bodies = upstream(refuse("top_p", UNKNOWN_TOP_P));
    await turn(handlerFor({ connection: connection() }));
    await turn(handlerFor({ connection: connection() }));
    expect(bodies).toHaveLength(3);
  });

  test("a request without the control writes no line", async () => {
    upstream(refuse("top_p", UNKNOWN_TOP_P));
    const handler = handlerFor({ connection: connection() });
    await turn(handler);
    const { lines } = await turn(handler, { top_p: undefined });
    expect(lines.filter((l) => l.includes(LEFT_OUT))).toEqual([]);
  });

  test("--model-params still has the last word", async () => {
    const bodies = upstream(refuse("top_p", UNKNOWN_TOP_P));
    const handler = handlerFor({ connection: connection(), modelParams: { top_p: 0.9 } });
    await turn(handler);
    await turn(handler);
    expect(bodies.map((b) => b.top_p)).toEqual([0.9, undefined, 0.9, undefined]);
  });
});

describe("a refusal stays with its connection", () => {
  const others: [string, () => ComposedHandler][] = [
    [
      "another route of the same model",
      () =>
        handlerFor({
          connection: connection({ route: { routeId: "route-b", routeProfileId: "direct" } }),
        }),
    ],
    [
      "another profile of the route",
      () =>
        handlerFor({
          connection: connection({ route: { routeId: "route-a", routeProfileId: "plan" } }),
        }),
    ],
    [
      "another wire id",
      () => handlerFor({ connection: connection({ externalModelId: "vendor/other" }) }),
    ],
    [
      "another API of the route",
      () =>
        handlerFor({
          connection: connection({}, "responses"),
          adapter: new CodexAPIFormat(MODEL, undefined, { codexExtras: false }),
        }),
    ],
    ["a provider without a connection", () => handlerFor()],
  ];
  for (const [label, other] of others) {
    test(`${label} still sends the field`, async () => {
      const bodies = upstream(refuse("top_p", UNKNOWN_TOP_P));
      await turn(handlerFor({ connection: connection() }));
      const before = bodies.length;
      await turn(other());
      expect(bodies[before].top_p).toBe(0.4);
    });
  }

  const custom = (name: string, url: string) => () =>
    handlerFor(
      { connection: declaredConnection(name, MODEL, url, wireOf("chat-completions")) },
      { name, endpoint: url }
    );
  const local = (name: string, url: string) => () => handlerFor({}, { name, endpoint: url });
  for (const [label, one, two] of [
    ["two custom endpoints", custom("corp", "http://a.test/v1"), custom("lab", "http://a.test/v1")],
    [
      "one custom name at two addresses",
      custom("corp", "http://a.test/v1"),
      custom("corp", "http://b.test/v1"),
    ],
    [
      "two local servers",
      local("ollama", "http://localhost:1/v1"),
      local("ollama", "http://localhost:2/v1"),
    ],
    [
      "two local providers",
      local("ollama", "http://localhost:1/v1"),
      local("vllm", "http://localhost:1/v1"),
    ],
  ] as const) {
    test(`${label}: each has its own memory`, async () => {
      const bodies = upstream(refuse("top_p", UNKNOWN_TOP_P));
      await turn(one());
      await turn(two());
      expect(bodies.map((b) => b.top_p)).toEqual([0.4, undefined, 0.4, undefined]);
      await turn(one());
      await turn(two());
      expect(bodies.slice(4).map((b) => b.top_p)).toEqual([undefined, undefined]);
    });
  }
});

describe("several refusals in one turn", () => {
  test("the resend's own 400 names another field: 3 requests, then an answer", async () => {
    const bodies = upstream((body) =>
      body.top_p !== undefined
        ? UNKNOWN_TOP_P
        : body.stop !== undefined
          ? "Unknown parameter: 'stop'"
          : undefined
    );
    const handler = handlerFor({ connection: connection() });
    const { status } = await turn(handler);
    expect(status).toBe(200);
    expect(bodies.map((b) => ["top_p" in b, "stop" in b])).toEqual([
      [true, true],
      [false, true],
      [false, false],
    ]);
    await turn(handler);
    expect(bodies).toHaveLength(4);
  });

  test("one 400 names both fields: 2 requests", async () => {
    const bodies = upstream((body) =>
      body.top_p === undefined ? undefined : "Unsupported parameters: 'top_p', 'stop'"
    );
    await turn(handlerFor({ connection: connection() }));
    expect(bodies.map((b) => ["top_p" in b, "stop" in b])).toEqual([
      [true, true],
      [false, false],
    ]);
  });

  test("the client gets the last provider error, and a round that removes nothing ends it", async () => {
    const bodies = upstream((body) =>
      body.top_p === undefined ? "LAST-ERROR-MARK" : `FIRST-ERROR-MARK. ${UNKNOWN_TOP_P}`
    );
    const answer = await turn(handlerFor({ connection: connection() }));
    expect(bodies).toHaveLength(2);
    expect(answer.status).toBe(400);
    expect(answer.text).toContain("LAST-ERROR-MARK");
    expect(answer.text).not.toContain("FIRST-ERROR-MARK");
  });

  test("a field that is refused and is not there any more is not dropped again", async () => {
    const bodies = upstream(() => UNKNOWN_TOP_P);
    const answer = await turn(handlerFor({ connection: connection() }));
    expect(bodies).toHaveLength(2);
    expect(answer.status).toBe(400);
  });

  test("a 422 is read like a 400", async () => {
    const bodies = upstream(refuse("top_p", UNKNOWN_TOP_P), 422);
    expect((await turn(handlerFor({ connection: connection() }))).status).toBe(200);
    expect(bodies).toHaveLength(2);
  });
});

test("tool_choice refused: the Grok dialect does not change the effort either", async () => {
  resetReasoningEffortMemo();
  try {
    const bodies = upstream(
      () => "Model g does not support parameter reasoningEffort. Unknown parameter: 'tool_choice'"
    );
    const answer = await turn(handlerFor({ dialect: new GrokModelDialect("grok-unlisted-9") }), {
      tools: [TOOL],
      tool_choice: { type: "any" },
      output_config: { effort: "high" },
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].reasoning_effort).toBeDefined();
    expect(answer.status).toBe(400);
  } finally {
    resetReasoningEffortMemo();
  }
});

test("a body that cannot be read: 1 request, and the client gets the error", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response('{"error":'.repeat(100_000), { status: 400 });
  }) as unknown as typeof fetch;
  expect((await turn(handlerFor({ connection: connection() }))).status).toBe(400);
  expect(calls).toBe(1);
});

describe("together with a field taken from the owner's connection", () => {
  const ownerWire = wireOf("chat-completions", { tokenParam: "max_completion_tokens" });
  const borrowing = () =>
    handlerFor({
      connection: connection({
        wire: wireOf("chat-completions", { tokenParam: { status: "unknown" } }),
        ownerWire,
      }),
    });
  const THINKING_WIRE: KnownWire["reasoning"] = {
    status: "supported",
    enable: [{ path: "/thinking/type", value: "enabled" }],
    disable: { status: "unknown" },
    effort: { status: "not_applicable" },
    mode: { status: "not_applicable" },
  };
  const seen = (bodies: any[]) =>
    bodies.map((b) => ["max_completion_tokens" in b, "top_p" in b, "stop" in b]);

  test("a refusal of top_p keeps it", async () => {
    const bodies = upstream(refuse("top_p", UNKNOWN_TOP_P));
    await turn(borrowing());
    expect(seen(bodies)).toEqual([
      [true, true, true],
      [true, false, true],
    ]);
  });

  test("one error names both: both go", async () => {
    const bodies = upstream(
      refuse("top_p", "Unsupported parameters: 'max_completion_tokens', 'top_p'")
    );
    await turn(borrowing());
    expect(seen(bodies)).toEqual([
      [true, true, true],
      [false, false, true],
    ]);
  });

  test("one after the other: 3 requests, and only top_p is stored", async () => {
    const bodies = upstream((body) =>
      "max_completion_tokens" in body
        ? "Unknown parameter: 'max_completion_tokens'"
        : "top_p" in body
          ? UNKNOWN_TOP_P
          : undefined
    );
    expect((await turn(borrowing())).status).toBe(200);
    expect(seen(bodies)).toEqual([
      [true, true, true],
      [false, true, true],
      [false, false, true],
    ]);
    await turn(borrowing());
    expect(seen(bodies.slice(3))).toEqual([
      [true, false, true],
      [false, false, true],
    ]);
  });

  test("a refusal of top_p that comes again does not cost the borrowed field", async () => {
    const bodies = upstream(() => UNKNOWN_TOP_P);
    expect((await turn(borrowing())).status).toBe(400);
    expect(seen(bodies)).toEqual([
      [true, true, true],
      [true, false, true],
    ]);
  });

  test("the same, with the name another wire uses", async () => {
    const bodies = upstream(() => 'Unknown name "topP": Cannot find field.');
    expect((await turn(borrowing())).status).toBe(400);
    expect(seen(bodies)).toEqual([
      [true, true, true],
      [true, false, true],
    ]);
  });

  test("a list of what the provider takes does not cost it", async () => {
    const bodies = upstream(
      refuse(
        "top_p",
        "Unsupported parameter: 'top_p'. Supported parameters: 'max_completion_tokens'"
      )
    );
    expect((await turn(borrowing())).status).toBe(200);
    expect(seen(bodies)).toEqual([
      [true, true, true],
      [true, false, true],
    ]);
  });

  for (const [status, message] of [
    [400, "prompt is too long: 210000 tokens > 200000 maximum"],
    [429, "Rate limit reached"],
  ] as const) {
    test(`a borrowed /thinking/type and a ${status} with a "type" key: 1 request`, async () => {
      const bodies: any[] = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ type: "error", error: { type: "some_error", message } }, { status });
      }) as unknown as typeof fetch;
      const thinking = wireOf("chat-completions", { reasoning: THINKING_WIRE });
      const handler = handlerFor({
        connection: connection({
          wire: wireOf("chat-completions", { reasoning: { status: "unknown" } }),
          ownerWire: thinking,
        }),
      });
      await turn(handler, { thinking: { type: "enabled", budget_tokens: 2000 } });
      expect(bodies[0].thinking?.type).toBeDefined();
      expect(bodies).toHaveLength(1);
    });
  }

  test("an error that names no field still drops it", async () => {
    const bodies = upstream(
      refuse("max_completion_tokens", "Unsupported parameter in the request")
    );
    await turn(borrowing());
    expect(seen(bodies)).toEqual([
      [true, true, true],
      [false, true, true],
    ]);
  });

  for (const [label, message] of [
    ["alone", "Unsupported parameter: 'tool_choice'"],
    ["with a list", "Unknown parameter: 'tool_choice'. Supported parameters: 'top_p', 'stop'"],
  ]) {
    for (const [route, make] of [
      ["with a borrowed field", borrowing],
      ["without one", () => handlerFor({ connection: connection() })],
    ] as const) {
      test(`tool_choice refused, ${label}, ${route}: 1 request, and the client gets the error`, async () => {
        for (const type of ["auto", "none", "any"]) {
          const bodies = upstream(() => message);
          const answer = await turn(make(), { tools: [TOOL], tool_choice: { type } });
          expect(bodies).toHaveLength(1);
          expect(bodies[0].tool_choice).toBeDefined();
          expect(answer.status).toBe(400);
          expect(answer.text).toContain("tool_choice");
        }
      });
    }
  }
});

describe("the field is removed where each wire holds it", () => {
  const wires: [string, () => BaseAPIFormat, string, string[], string[]][] = [
    ["Chat", () => new OpenAIAPIFormat(MODEL), "openai-sse", ["top_p"], ["stop"]],
    ["Responses", () => new CodexAPIFormat(MODEL), "openai-responses-sse", ["top_p"], []],
    [
      "Anthropic-shaped",
      () => new AnthropicAPIFormat(MODEL),
      "anthropic-sse",
      ["top_p"],
      ["stop_sequences"],
    ],
    [
      "Gemini",
      () => new GeminiAPIFormat(MODEL),
      "gemini-sse",
      ["generationConfig", "topP"],
      ["generationConfig", "stopSequences"],
    ],
    [
      "Ollama Cloud",
      () => new OllamaAPIFormat(MODEL),
      "ollama-jsonl",
      ["options", "top_p"],
      ["options", "stop"],
    ],
  ];
  const at = (body: any, path: string[]) => path.reduce((node, key) => node?.[key], body);
  for (const [label, adapter, format, topP, stop] of wires) {
    for (const [control, path] of [
      ["top_p", topP],
      ["stop_sequences", stop],
    ] as const) {
      if (path.length === 0) continue;
      test(`${label}: ${control}`, async () => {
        const bodies = upstream((body) =>
          at(body, path) === undefined
            ? undefined
            : `Unknown name "${path.at(-1)}": Cannot find field.`
        );
        await turn(handlerFor({ adapter: adapter() }, { name: label, format }));
        await turn(handlerFor({ adapter: adapter() }, { name: label, format }));
        expect(bodies).toHaveLength(3);
        const expected = structuredClone(bodies[0]);
        const parent = at(expected, path.slice(0, -1));
        delete parent[path.at(-1) as string];
        expect(bodies.slice(1)).toEqual([expected, expected]);
      });
    }
  }
});

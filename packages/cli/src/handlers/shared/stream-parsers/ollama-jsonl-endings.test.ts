/**
 * What an Ollama JSONL answer becomes for Claude Code: its thinking, text and tool
 * calls as blocks, its token counts, and how the message ends, also when the
 * provider broke the stream.
 */
import { describe, expect, spyOn, test } from "bun:test";
import type { Context } from "hono";
import { OpenAIAPIFormat } from "../../../adapters/openai-api-format.js";
import * as logger from "../../../logger.js";
import { OpenAIProviderTransport } from "../../../providers/transport/openai.js";
import type { StatsEvent } from "../../../stats.js";
import * as stats from "../../../stats.js";
import { ComposedHandler } from "../../composed-handler.js";
import type { RemoteProvider } from "../remote-provider-types.js";
import { TokenTracker } from "../token-tracker.js";
import { createOllamaJsonlStream } from "./ollama-jsonl.js";

const ctx = {} as Context;
const line = (data: unknown) => `${JSON.stringify(data)}\n`;
const said = (message: unknown) => line({ message, done: false });
const TEXT = said({ role: "assistant", content: "half an answer" });
const THOUGHT = said({ role: "assistant", content: "", thinking: "hm" });
const call = (name: string, args: unknown) => ({ function: { name, arguments: args } });
const CALL = said({ content: "", tool_calls: [call("Bash", { command: "ls" })] });
const done = (extra = {}) =>
  line({ done: true, done_reason: "stop", prompt_eval_count: 12, eval_count: 3, ...extra });

/** Sends each piece as its own network chunk, then closes or drops the socket. */
function upstream(pieces: Array<string | Uint8Array>, drop: boolean): Response {
  const queue = [...pieces];
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const piece = queue.shift();
        if (piece !== undefined)
          controller.enqueue(typeof piece === "string" ? new TextEncoder().encode(piece) : piece);
        else if (drop) controller.error(new Error("The socket connection was closed unexpectedly"));
        else controller.close();
      },
    })
  );
}

const dataOf = (sse: string) =>
  sse
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5)))
    .filter((d) => d.type !== "ping" && d.type !== "message_start");

function shapeOf(d: any): string {
  if (d.type === "content_block_start") return `open${d.index}:${d.content_block.type}`;
  if (d.type === "content_block_delta") return `delta${d.index}`;
  if (d.type === "content_block_stop") return `stop${d.index}`;
  if (d.type === "message_delta") return `end:${d.delta.stop_reason}`;
  if (d.type === "error") return `error:${d.error.type}:${d.error.message}`;
  return d.type;
}

/** Every block that was opened, with the content its deltas carried. */
function blocksOf(data: any[]) {
  return data
    .filter((d) => d.type === "content_block_start")
    .map((start) => ({
      ...start.content_block,
      body: data
        .filter((d) => d.type === "content_block_delta" && d.index === start.index)
        .map((d) => d.delta.text ?? d.delta.thinking ?? d.delta.partial_json)
        .join(""),
    }));
}

async function replay(body: string | Array<string | Uint8Array>, { drop = false } = {}) {
  const calls: string[] = [];
  const failures: Array<[string, string]> = [];
  const observed: string[] = [];
  const tokens: Array<[number, number]> = [];
  const opts = {
    modelName: "test-model",
    onTokenUpdate: (input: number, output: number) => {
      calls.push("usage");
      tokens.push([input, output]);
    },
    onToolCallObserved: (name: string) => {
      observed.push(name);
    },
    onApiError: (code: string, message: string) => {
      calls.push("failure");
      failures.push([code, message]);
    },
  };
  const raw = await createOllamaJsonlStream(ctx, upstream([body].flat(), drop), opts).text();
  const data = dataOf(raw);
  return {
    events: data.map(shapeOf),
    blocks: blocksOf(data),
    usage: data.find((d) => d.type === "message_delta")?.usage,
    calls,
    failures,
    observed,
    tokens,
  };
}

const TEXT_BLOCK = ["open0:text", "delta0", "stop0"];
const CALL_BLOCK = ["open0:tool_use", "delta0", "stop0"];
const CUT_OFF = ["end:max_tokens", "message_stop"];
const RUN_CALL = ["end:tool_use", "message_stop"];
const FINISHED = ["end:end_turn", "message_stop"];

describe("the content of an Ollama answer", () => {
  test("thinking becomes a thinking block that closes before the text", async () => {
    const r = await replay(THOUGHT + THOUGHT + TEXT + done());
    expect(r.events).toEqual([
      "open0:thinking",
      "delta0",
      "delta0",
      "stop0",
      "open1:text",
      "delta1",
      "stop1",
      ...FINISHED,
    ]);
    expect(r.blocks).toEqual([
      { type: "thinking", thinking: "", body: "hmhm" },
      { type: "text", text: "", body: "half an answer" },
    ]);
  });

  test("one chunk with thinking, text and a call gives the three blocks in that order", async () => {
    const r = await replay(
      said({ thinking: "hm", content: "Listing.", tool_calls: [call("Bash", {})] }) + done()
    );
    expect(r.blocks.map((b) => [b.type, b.body])).toEqual([
      ["thinking", "hm"],
      ["text", "Listing."],
      ["tool_use", "{}"],
    ]);
    expect(r.events.slice(-2)).toEqual(RUN_CALL);
  });

  test("calls in one chunk and in later chunks each get a block with its own id", async () => {
    const r = await replay(
      said({ tool_calls: [call("Read", { file_path: "/a" }), call("Read", { file_path: "/b" })] }) +
        said({ tool_calls: [call("Bash", { command: "ls", nested: { deep: [1] } })] }) +
        done()
    );
    expect(r.blocks.map((b) => [b.type, b.name, JSON.parse(b.body)])).toEqual([
      ["tool_use", "Read", { file_path: "/a" }],
      ["tool_use", "Read", { file_path: "/b" }],
      ["tool_use", "Bash", { command: "ls", nested: { deep: [1] } }],
    ]);
    const ids = r.blocks.map((b) => b.id);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(r.events.filter((e) => e.startsWith("stop"))).toEqual(["stop0", "stop1", "stop2"]);
    expect(r.events.slice(-2)).toEqual(RUN_CALL);
    expect(r.observed).toEqual(["Read", "Read", "Bash"]);
  });

  test("a call without arguments has an empty input", async () => {
    const r = await replay(said({ tool_calls: [{ function: { name: "List" } }] }) + done());
    expect(r.blocks).toMatchObject([{ type: "tool_use", name: "List", body: "{}" }]);
  });

  test("the done chunk's own calls are read", async () => {
    const r = await replay(
      TEXT + done({ message: { content: "", tool_calls: [call("Bash", { command: "ls" })] } })
    );
    expect(r.blocks.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(r.events.slice(-2)).toEqual(RUN_CALL);
  });

  test("the done chunk's own thinking and text are read", async () => {
    const r = await replay(TEXT + done({ message: { content: ", and the rest" } }));
    expect(r.blocks).toEqual([{ type: "text", text: "", body: "half an answer, and the rest" }]);
    const whole = await replay(done({ message: { thinking: "hm", content: "All." } }));
    expect(whole.blocks.map((b) => b.body)).toEqual(["hm", "All."]);
    expect(whole.events.slice(-2)).toEqual(FINISHED);
  });
});

describe("the provider's own ending", () => {
  test("stop, and a done chunk without a reason, end the turn", async () => {
    for (const body of [TEXT + done(), TEXT + done({ done_reason: undefined })]) {
      const r = await replay(body);
      expect(r.events).toEqual([...TEXT_BLOCK, ...FINISHED]);
      expect(r.failures).toEqual([]);
    }
  });

  test("length is a cut-off answer, not a failure", async () => {
    const r = await replay(TEXT + done({ done_reason: "length" }));
    expect(r.events).toEqual([...TEXT_BLOCK, ...CUT_OFF]);
    expect(r.failures).toEqual([]);
  });

  test("length after a whole call keeps the call closed", async () => {
    const r = await replay(CALL + done({ done_reason: "length" }));
    expect(r.events).toEqual([...CALL_BLOCK, ...CUT_OFF]);
    expect(r.failures).toEqual([]);
  });

  test("a last line without a line break is read", async () => {
    const r = await replay(TEXT + done().trimEnd());
    expect(r.events).toEqual([...TEXT_BLOCK, ...FINISHED]);
    expect(r.failures).toEqual([]);
    expect(r.tokens).toEqual([[12, 3]]);
  });

  test("the token counts reach the client and the tracker", async () => {
    const r = await replay(TEXT + done());
    expect(r.usage).toEqual({ input_tokens: 12, output_tokens: 3 });
    expect(r.tokens).toEqual([[12, 3]]);
  });

  test("a character split between two network chunks is kept whole", async () => {
    const bytes = new TextEncoder().encode(said({ content: "café" }) + done());
    const cut = bytes.indexOf(0xc3) + 1;
    const r = await replay([bytes.slice(0, cut), bytes.slice(cut)]);
    expect(r.blocks[0].body).toBe("café");
  });
});

describe("a stream that stops without a done chunk", () => {
  for (const [name, tail, drop] of [
    ["the body ends", "", false],
    ["the body ends inside a line", '{"message":{"content":"HALF', false],
    ["the socket drops", "", true],
  ] as const) {
    test(`${name}: text is kept as a cut-off answer`, async () => {
      const r = await replay(TEXT + tail, { drop });
      expect(r.events).toEqual([...TEXT_BLOCK, ...CUT_OFF]);
      expect(r.failures.map(([code]) => code)).toEqual(["stream_cut"]);
      expect(r.calls).toEqual(["failure", "usage"]);
    });

    test(`${name}: a call arrives whole, so it runs`, async () => {
      const r = await replay(CALL + tail, { drop });
      expect(r.events).toEqual([...CALL_BLOCK, ...RUN_CALL]);
      expect(r.failures).toHaveLength(1);
    });

    test(`${name}: nothing visible is a retryable error and no block is finished`, async () => {
      const empty = await replay(tail, { drop });
      expect(empty.events).toEqual([expect.stringMatching(/^error:api_error:./)]);
      const thought = await replay(THOUGHT + tail, { drop });
      expect(thought.events).toEqual([
        "open0:thinking",
        "delta0",
        expect.stringMatching(/^error:api_error:./),
      ]);
      expect(thought.failures).toHaveLength(1);
    });
  }

  test("a call on a line that was cut is never sent", async () => {
    for (const drop of [false, true]) {
      const r = await replay(TEXT + CALL.slice(0, CALL.indexOf("ls") + 1), { drop });
      expect(r.events).toEqual([...TEXT_BLOCK, ...CUT_OFF]);
      expect(r.observed).toEqual([]);
      expect(r.failures).toHaveLength(1);
    }
  });
});

describe("an error line inside the stream", () => {
  const ERROR = line({ error: "model runner has unexpectedly stopped" });

  test("before any output it is a retryable error with the provider's message", async () => {
    const r = await replay(ERROR);
    expect(r.events).toEqual(["error:api_error:model runner has unexpectedly stopped"]);
    expect(r.failures).toEqual([["api_error", "model runner has unexpectedly stopped"]]);
    expect(r.calls).toEqual(["failure", "usage"]);
  });

  test("after text the text is kept, after a call the call runs", async () => {
    const text = await replay(TEXT + ERROR + TEXT + done());
    expect(text.events).toEqual([...TEXT_BLOCK, ...CUT_OFF]);
    expect(text.failures).toHaveLength(1);
    expect((await replay(CALL + ERROR)).events).toEqual([...CALL_BLOCK, ...RUN_CALL]);
  });

  test("an error object keeps its type, and a refusal follows a finished block", async () => {
    const busy = await replay(line({ error: { code: 503, message: "Busy." } }));
    expect(busy.events).toEqual([expect.stringMatching(/^error:overloaded_error:.*Busy\./)]);
    const refused = line({ error: { code: 400, message: "Bad schema." } });
    const shown = expect.stringMatching(/^error:invalid_request_error:.*Bad schema\./);
    expect((await replay(refused)).events).toEqual(["open0:text", "stop0", shown]);
    expect((await replay(TEXT + refused)).events).toEqual([...TEXT_BLOCK, shown]);
    expect((await replay(THOUGHT + refused)).events).toEqual([
      "open0:thinking",
      "delta0",
      "stop0",
      shown,
    ]);
  });
});

describe("a line that cannot be read", () => {
  test("is skipped, and the log has its length and never its content", async () => {
    const bad = '{"message":{"content":"SECRET-CONTENT"';
    const logged = spyOn(logger, "log").mockImplementation(() => {});
    try {
      const r = await replay(`${TEXT}${bad}\nnull\n${TEXT}${done()}`);
      expect(r.events).toEqual(["open0:text", "delta0", "delta0", "stop0", ...FINISHED]);
      const lines = logged.mock.calls.map(([message]) => String(message));
      expect(lines.join("\n")).not.toContain("SECRET");
      expect(lines.filter((l) => l.includes(`${bad.length} characters`))).toHaveLength(1);
    } finally {
      logged.mockRestore();
    }
  });

  test("a call without a name, or with arguments that are not an object, does not run", async () => {
    const r = await replay(
      TEXT +
        said({
          tool_calls: [{ function: { arguments: {} } }, null, call("Bash", '{"command":"l')],
        }) +
        done()
    );
    expect(r.events).toEqual([...TEXT_BLOCK, ...FINISHED]);
    expect(r.observed).toEqual([]);
  });
});

describe("an OpenAI-shaped custom endpoint that answers in Ollama JSONL", () => {
  // 65 characters, one more than the OpenAI-shaped wires allow.
  const longName = "mcp__plugin_browser-use_browser-use__retry_with_browser_use_agent";
  const LONG_CALL = said({ tool_calls: [call(longName, { x: 1 })] });

  /** One request through the handler, answered with `body`. */
  async function handled(body: string) {
    const provider: RemoteProvider = {
      name: "corp-proxy",
      baseUrl: "https://relay.example.invalid",
      apiPath: "/v1/chat/completions",
      apiKeyEnvVar: "CORP_PROXY_API_KEY",
      prefixes: ["corp/"],
      authScheme: "bearer",
      streamFormatOverride: "ollama-jsonl",
    };
    const handler = new ComposedHandler(
      new OpenAIProviderTransport(provider, "relay-model", "sk-test"),
      "corp@relay-model",
      "relay-model",
      8080,
      { adapter: new OpenAIAPIFormat("relay-model") }
    );
    const c = {
      req: { header: () => ({}) },
      header: () => {},
      body: (b: BodyInit | null, init?: ResponseInit) => new Response(b, init),
      json: (b: unknown, status?: number) =>
        new Response(JSON.stringify(b), { status: status ?? 200 }),
    } as unknown as Context;
    const sent: any[] = [];
    const recorded: Partial<StatsEvent>[] = [];
    const spies = [
      spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return upstream([body], false);
      }) as unknown as typeof fetch),
      spyOn(stats, "recordStats").mockImplementation((event) => {
        recorded.push(event);
      }),
    ];
    const counted = spyOn(TokenTracker.prototype, "recordToolUse");
    const broke = spyOn(TokenTracker.prototype, "recordInBandApiError");
    try {
      const response = await handler.handle(c, {
        model: "relay-model",
        max_tokens: 64,
        stream: true,
        tools: [{ name: longName, description: "Retries.", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "go" }],
      });
      const data = dataOf(await response.text());
      return {
        data,
        sent,
        recorded,
        counted: counted.mock.calls.map(([name]) => name),
        broke: broke.mock.calls.map(([code]) => code),
      };
    } finally {
      for (const spy of [...spies, counted, broke]) spy.mockRestore();
    }
  }

  test("gets the same blocks, with the declared tool name", async () => {
    const r = await handled(THOUGHT + LONG_CALL + done());
    expect(r.sent.map((body) => body.tools[0].function.name)).toEqual([longName]);
    expect(blocksOf(r.data)).toMatchObject([
      { type: "thinking", body: "hm" },
      { type: "tool_use", name: longName, body: '{"x":1}' },
    ]);
    expect(r.data.map(shapeOf).slice(-2)).toEqual(RUN_CALL);
  });

  test("a tool call is counted, and a finished turn is recorded as a success", async () => {
    const r = await handled(LONG_CALL + LONG_CALL + done());
    expect(r.recorded).toMatchObject([{ success: true }]);
    expect(r.counted).toEqual([longName, longName]);
  });

  test("a broken stream is recorded as a failed turn", async () => {
    for (const [body, code] of [
      [TEXT, "stream_cut"],
      [TEXT + line({ error: "model runner has unexpectedly stopped" }), "api_error"],
    ]) {
      const r = await handled(body);
      expect(r.recorded).toMatchObject([{ success: false }]);
      expect(r.broke).toEqual([code]);
    }
  });
});

describe("text that is only white space", () => {
  const BLANK = said({ role: "assistant", content: "\n\n" });
  const ERROR = line({ error: "model runner has unexpectedly stopped" });
  const RETRY = expect.stringMatching(/^error:api_error:./);

  test("in an open block it is nothing: the client asks again", async () => {
    for (const [tail, drop] of [
      ["", false],
      ["", true],
      [ERROR, false],
    ] as const) {
      const r = await replay(BLANK + BLANK + tail, { drop });
      expect(r.events).toEqual(["open0:text", "delta0", "delta0", RETRY]);
      expect(r.failures).toHaveLength(1);
    }
  });

  test("after thinking it is still nothing", async () => {
    const r = await replay(THOUGHT + said({ content: "\n" }));
    expect(r.events).toEqual(["open0:thinking", "delta0", "stop0", "open1:text", "delta1", RETRY]);
  });

  test("in a closed block the turn is cut off: an error there would stop the session", async () => {
    const r = await replay(BLANK + THOUGHT);
    expect(r.events).toEqual([...TEXT_BLOCK, "open1:thinking", "delta1", "stop1", ...CUT_OFF]);
  });

  test("before visible text it is part of the answer", async () => {
    const r = await replay(BLANK + TEXT);
    expect(r.events).toEqual(["open0:text", "delta0", "delta0", "stop0", ...CUT_OFF]);
    expect(r.blocks[0].body).toBe("\n\nhalf an answer");
  });

  test("a finished answer keeps it", async () => {
    expect((await replay(BLANK + done())).events).toEqual([...TEXT_BLOCK, ...FINISHED]);
  });
});

test("an error line ends the read of a body that stays open", async () => {
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(TEXT + line({ error: "stopped" })));
    },
    cancel() {
      cancelled++;
    },
  });
  const raw = await createOllamaJsonlStream(ctx, new Response(body), {
    modelName: "test-model",
  }).text();
  expect(dataOf(raw).map(shapeOf)).toEqual([...TEXT_BLOCK, ...CUT_OFF]);
  expect(cancelled).toBe(1);
});

describe("a field that is not a string", () => {
  for (const value of [7, true, { a: 1 }, ["x"]]) {
    const shown = JSON.stringify(value);

    test(`${shown} as thinking or content is skipped, and the turn goes on`, async () => {
      const r = await replay(
        said({ thinking: value }) +
          said({ content: value }) +
          said({ thinking: value, content: "half an answer" }) +
          done()
      );
      expect(r.events).toEqual([...TEXT_BLOCK, ...FINISHED]);
      expect(r.failures).toEqual([]);
    });

    test(`a call named ${shown} is skipped`, async () => {
      const bad = { function: { name: value, arguments: {} } };
      const r = await replay(said({ tool_calls: [bad, call("Bash", { command: "ls" })] }) + done());
      expect(r.events).toEqual([...CALL_BLOCK, ...RUN_CALL]);
      expect(r.observed).toEqual(["Bash"]);
    });
  }
});

/**
 * How a chat-completions stream ends for Claude Code when the provider broke it:
 * an error inside the stream, a dropped socket, or a body without a finish_reason.
 */
import { describe, expect, test } from "bun:test";
import { DefaultAPIFormat } from "../../../adapters/base-api-format.js";
import { createStreamingResponseHandler } from "./openai-sse.js";

const ctx: any = { body: (stream: any, init: any) => new Response(stream, init) };
const TOOLS = [
  {
    name: "Bash",
    input_schema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const chunk = (delta: unknown, finish_reason: string | null = null) =>
  frame({ choices: [{ delta, finish_reason }] });
const TEXT = chunk({ content: "half an answer" });
const THOUGHT = chunk({ reasoning_content: "hm" });
const call = (index: number, args: string) =>
  chunk({
    tool_calls: [
      { index, id: `call_${index}`, type: "function", function: { name: "Bash", arguments: args } },
    ],
  });
const CUT_CALL = call(0, '{"command":"rm -rf /tmp/x');
const errorFrame = (error: unknown) => frame({ choices: [], error });

function upstream(body: string, drop: boolean): Response {
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent && body) controller.enqueue(new TextEncoder().encode(body));
        else if (drop) controller.error(new Error("The socket connection was closed unexpectedly"));
        else controller.close();
        sent = true;
      },
    })
  );
}

async function replay(body: string, { drop = false, tools = TOOLS } = {}) {
  const calls: string[] = [];
  const failures: Array<[string, string]> = [];
  const raw = await createStreamingResponseHandler(
    ctx,
    upstream(body, drop),
    new DefaultAPIFormat("test-model"),
    "test-model",
    null,
    () => calls.push("usage"),
    tools,
    undefined,
    undefined,
    {
      onApiError: (code, message) => {
        calls.push("failure");
        failures.push([code, message]);
      },
    }
  ).text();
  const events = raw
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(5)))
    .filter((data) => data.type !== "ping" && data.type !== "message_start")
    .map((data) => {
      if (data.type === "content_block_start")
        return `open${data.index}:${data.content_block.type}`;
      if (data.type === "content_block_delta") return `delta${data.index}`;
      if (data.type === "content_block_stop") return `stop${data.index}`;
      if (data.type === "message_delta") return `end:${data.delta.stop_reason}`;
      if (data.type === "error") return `error:${data.error.type}:${data.error.message}`;
      return data.type;
    });
  return { events, failures, calls };
}

const TEXT_BLOCK = ["open0:text", "delta0", "stop0"];
const CUT_OFF = ["end:max_tokens", "message_stop"];
const RETRYABLE = expect.stringMatching(/^error:api_error:./);
const NO_SCHEMAS = { tools: [] };

describe("a chat stream without a finish_reason", () => {
  for (const [name, tail, drop] of [
    ["the body ends", "", false],
    ["only [DONE] follows", "data: [DONE]\n\n", false],
    ["the socket drops", "", true],
  ] as const) {
    test(`${name}: text is kept as a cut-off answer`, async () => {
      const r = await replay(TEXT + tail, { drop });
      expect(r.events).toEqual([...TEXT_BLOCK, ...CUT_OFF]);
      expect(r.failures.map(([code]) => code)).toEqual(["stream_cut"]);
      expect(r.calls).toEqual(["failure", "usage"]);
    });

    test(`${name}: nothing visible is a retryable error and no block is finished`, async () => {
      expect((await replay(tail, { drop })).events).toEqual([RETRYABLE]);
      const thought = await replay(THOUGHT + tail, { drop });
      expect(thought.events).toEqual(["open0:thinking", "delta0", RETRYABLE]);
      expect(thought.failures).toHaveLength(1);
    });

    test(`${name} inside a call: the call is never closed`, async () => {
      // With schemas the arguments wait for the end, so the client saw no block.
      expect((await replay(CUT_CALL + tail, { drop })).events).toEqual([RETRYABLE]);
      expect((await replay(TEXT + CUT_CALL + tail, { drop })).events).toEqual([
        ...TEXT_BLOCK,
        ...CUT_OFF,
      ]);
      expect((await replay(CUT_CALL + tail, { drop, ...NO_SCHEMAS })).events).toEqual([
        "open0:tool_use",
        "delta0",
        RETRYABLE,
      ]);
      expect((await replay(TEXT + CUT_CALL + tail, { drop, ...NO_SCHEMAS })).events).toEqual([
        ...TEXT_BLOCK,
        "open1:tool_use",
        "delta1",
        ...CUT_OFF,
      ]);
    });

    test(`${name} inside a second call: the first one runs`, async () => {
      const both = call(0, '{"command":"ls"}') + call(1, '{"command":"rm');
      expect((await replay(both + tail, { drop, ...NO_SCHEMAS })).events).toEqual([
        "open0:tool_use",
        "delta0",
        "stop0",
        "open1:tool_use",
        "delta1",
        "end:tool_use",
        "message_stop",
      ]);
    });
  }

  test("a call written as text and cut off is not shown when nothing else was", async () => {
    const written = "<function=Bash><parameter=command>ls";
    expect((await replay(chunk({ content: written }))).events).toEqual([RETRYABLE]);
  });

  test("a last line without a line break is read", async () => {
    const r = await replay(TEXT + chunk({}, "stop").trimEnd());
    expect(r.events).toEqual([...TEXT_BLOCK, "end:end_turn", "message_stop"]);
    expect(r.failures).toEqual([]);
  });
});

describe("a chat stream that breaks after its finish_reason", () => {
  test("ends as the provider said, and is no failure", async () => {
    for (const r of [
      await replay(TEXT + chunk({}, "stop"), { drop: true }),
      await replay(TEXT + chunk({}, "stop") + errorFrame({ code: 502, message: "late" })),
    ]) {
      expect(r.events).toEqual([...TEXT_BLOCK, "end:end_turn", "message_stop"]);
      expect(r.failures).toEqual([]);
    }
  });
});

describe("an error the provider puts inside a chat stream", () => {
  test("before any output it is an error of its own type, with the provider's message", async () => {
    for (const [code, type] of [
      [503, "overloaded_error"],
      [429, "rate_limit_error"],
      [502, "api_error"],
      ["made_up", "api_error"],
    ] as const) {
      const r = await replay(errorFrame({ code, message: "Provider says no." }));
      expect(r.events).toEqual([
        expect.stringMatching(new RegExp(`^error:${type}:.*Provider says no\\.`)),
      ]);
      expect(r.failures).toEqual([[type, expect.stringContaining("Provider says no.")]]);
    }
    expect((await replay(frame({ error: "gateway died" }))).events).toEqual([
      "error:api_error:gateway died",
    ]);
  });

  test("an error the same request meets again is shown once, whatever type stands beside it", async () => {
    for (const code of [
      "insufficient_quota",
      "credit_balance_exhausted",
      "billing_hard_limit_reached",
      "usage_not_included",
      "model_not_found",
      "context_length_exceeded",
      "invalid_prompt",
      "authentication_error",
      401,
      402,
      404,
    ]) {
      for (const type of [undefined, "api_error", "rate_limit_error"]) {
        const r = await replay(errorFrame({ type, code, message: "Provider says no." }));
        expect(r.events).toEqual([
          "open0:text",
          "stop0",
          expect.stringMatching(/^error:invalid_request_error:.*Provider says no\./),
        ]);
      }
    }
  });

  test("after text the text is kept as a cut-off answer", async () => {
    const r = await replay(TEXT + errorFrame({ code: 502, message: "Provider died." }));
    expect(r.events).toEqual([...TEXT_BLOCK, ...CUT_OFF]);
    expect(r.failures).toEqual([["api_error", expect.stringContaining("Provider died.")]]);
    expect(r.calls).toEqual(["failure", "usage"]);
  });

  test("a refused request follows a finished block, so the client shows it once", async () => {
    const refused = errorFrame({ code: 400, message: "Bad schema." });
    const shown = expect.stringMatching(/^error:invalid_request_error:.*Bad schema\./);
    expect((await replay(refused)).events).toEqual(["open0:text", "stop0", shown]);
    expect((await replay(TEXT + refused)).events).toEqual([...TEXT_BLOCK, shown]);
    // The open call stays open: a closed one would run.
    expect((await replay(CUT_CALL + refused, NO_SCHEMAS)).events).toEqual([
      "open0:tool_use",
      "delta0",
      "open1:text",
      "stop1",
      shown,
    ]);
  });
});

describe("text that is only white space", () => {
  const BLANK = chunk({ content: "\n \n" });

  test("in an open block it is nothing: the client asks again", async () => {
    const r = await replay(BLANK);
    expect(r.events).toEqual(["open0:text", "delta0", expect.stringMatching(/^error:api_error:/)]);
  });

  test("in a closed block the turn is cut off: an error there would stop the session", async () => {
    const r = await replay(chunk({ content: "</think>\n\n" }) + CUT_CALL, NO_SCHEMAS);
    expect(r.events).toEqual([...TEXT_BLOCK, "open1:tool_use", "delta1", ...CUT_OFF]);
  });

  test("before a cut call it does not close that call", async () => {
    const cut = ["open0:tool_use", "delta0"];
    expect((await replay(BLANK + CUT_CALL, NO_SCHEMAS)).events).toEqual([...cut, RETRYABLE]);
    const limited = await replay(BLANK + CUT_CALL + chunk({}, "length"), NO_SCHEMAS);
    expect(limited.events).toEqual([...cut, ...CUT_OFF]);
  });
});

describe("text the parser still holds behind a call that is cut", () => {
  const HELD = [chunk({ content: "," }), chunk({ content: "{" })];
  const OPEN = ["open0:tool_use", "delta0"];

  test("in an unfinished turn it does not close the call", async () => {
    for (const held of HELD) {
      for (const drop of [false, true]) {
        const r = await replay(CUT_CALL + held, { drop, ...NO_SCHEMAS });
        expect(r.events).toEqual([...OPEN, RETRYABLE]);
      }
    }
    const visible = await replay(TEXT + CUT_CALL + chunk({ content: "<" }), NO_SCHEMAS);
    expect(visible.events).toEqual([...TEXT_BLOCK, "open1:tool_use", "delta1", ...CUT_OFF]);
  });

  test("a call before the cut one still runs", async () => {
    const both = call(0, '{"command":"ls"}') + call(1, '{"command":"rm');
    expect((await replay(both + HELD[0], NO_SCHEMAS)).events).toEqual([
      ...OPEN,
      "stop0",
      "open1:tool_use",
      "delta1",
      "end:tool_use",
      "message_stop",
    ]);
  });

  for (const [reason, end] of [
    ["length", "end:max_tokens"],
    ["content_filter", "end:refusal"],
  ] as const) {
    test(`${reason}: it does not close the call`, async () => {
      for (const held of HELD) {
        const r = await replay(CUT_CALL + held + chunk({}, reason), NO_SCHEMAS);
        expect(r.events).toEqual([...OPEN, end, "message_stop"]);
      }
    });

    test(`${reason} behind a whole call: the call runs and the text goes out`, async () => {
      const whole = call(0, '{"command":"ls"}');
      const r = await replay(whole + HELD[0] + chunk({}, reason), NO_SCHEMAS);
      const text = ["open1:text", "delta1", "stop1"];
      expect(r.events).toEqual([...OPEN, "stop0", ...text, end, "message_stop"]);
    });
  }

  test("in a turn the model finished it goes out as before", async () => {
    for (const reason of ["stop", "tool_calls"]) {
      const r = await replay(CUT_CALL + HELD[0] + chunk({}, reason), NO_SCHEMAS);
      const text = ["open1:text", "delta1", "stop1"];
      expect(r.events).toEqual([...OPEN, "stop0", ...text, "end:tool_use", "message_stop"]);
    }
  });
});

describe("a tool call the provider cut at its own limit", () => {
  for (const [reason, end] of [
    ["length", "end:max_tokens"],
    ["content_filter", "end:refusal"],
  ] as const) {
    const cutOff = [end, "message_stop"];

    test(`${reason} inside a call: the call is never closed`, async () => {
      const cut = TEXT + CUT_CALL + chunk({}, reason);
      expect((await replay(cut)).events).toEqual([...TEXT_BLOCK, ...cutOff]);
      expect((await replay(cut, NO_SCHEMAS)).events).toEqual([
        ...TEXT_BLOCK,
        "open1:tool_use",
        "delta1",
        ...cutOff,
      ]);
    });

    test(`${reason} after a call whose arguments parse: that call is closed`, async () => {
      const whole = call(0, '{"command":"ls"}');
      for (const options of [{}, NO_SCHEMAS]) {
        expect((await replay(whole + chunk({}, reason), options)).events).toEqual([
          "open0:tool_use",
          "delta0",
          "stop0",
          ...cutOff,
        ]);
        const r = await replay(whole + call(1, '{"command":"rm') + chunk({}, reason), options);
        expect(r.events.filter((e) => e.startsWith("stop"))).toEqual(["stop0"]);
        expect(r.events.slice(-2)).toEqual(cutOff);
      }
    });
  }

  test("bad JSON in a turn the model finished is still closed: the client reports it", async () => {
    for (const reason of ["tool_calls", "stop"]) {
      const r = await replay(CUT_CALL + chunk({}, reason), NO_SCHEMAS);
      expect(r.events).toEqual([
        "open0:tool_use",
        "delta0",
        "stop0",
        "end:tool_use",
        "message_stop",
      ]);
    }
  });
});

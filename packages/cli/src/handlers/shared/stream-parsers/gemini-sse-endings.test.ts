/**
 * How a Gemini stream ends for Claude Code when the provider broke it, refused the
 * prompt, or stopped for a reason other than a finished answer.
 */
import { describe, expect, test } from "bun:test";
import { createGeminiSseStream } from "./gemini-sse.js";

const ctx: any = {};
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const parts = (content: unknown[], finishReason?: string) =>
  frame({
    candidates: [{ content: { parts: content }, ...(finishReason ? { finishReason } : {}) }],
  });
const TEXT = parts([{ text: "half an answer" }]);
const THOUGHT = parts([{ text: "hm", thought: true }]);
const CALL = parts([{ functionCall: { name: "Bash", args: { command: "ls" } } }]);
const finish = (finishReason: string, extra = {}) =>
  frame({ candidates: [{ finishReason, ...extra }] });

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

async function replay(body: string, { drop = false, unwrapResponse = false } = {}) {
  const calls: string[] = [];
  const failures: Array<[string, string]> = [];
  const raw = await createGeminiSseStream(ctx, upstream(body, drop), {
    modelName: "gemini-4-neon",
    unwrapResponse,
    onTokenUpdate: () => calls.push("usage"),
    onApiError: (code, message) => {
      calls.push("failure");
      failures.push([code, message]);
    },
  }).text();
  const events = raw
    .split("\n")
    .filter((line) => line.startsWith("data:"))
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
const CALL_BLOCK = ["open0:tool_use", "delta0", "stop0"];
const CUT_OFF = ["end:max_tokens", "message_stop"];
const RUN_CALL = ["end:tool_use", "message_stop"];

describe("a Gemini stream that stops without a finishReason", () => {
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

    test(`${name}: a call arrives whole, so it runs`, async () => {
      const r = await replay(CALL + tail, { drop });
      expect(r.events).toEqual([...CALL_BLOCK, ...RUN_CALL]);
      expect(r.failures).toHaveLength(1);
    });

    test(`${name}: nothing visible is a retryable error and no block is finished`, async () => {
      const empty = await replay(tail, { drop });
      expect(empty.events).toHaveLength(1);
      expect(empty.events[0]).toMatch(/^error:api_error:./);
      const thought = await replay(THOUGHT + tail, { drop });
      expect(thought.events.slice(0, -1)).toEqual(["open0:thinking", "delta0"]);
      expect(thought.events.at(-1)).toMatch(/^error:api_error:./);
      expect(thought.failures).toHaveLength(1);
    });
  }

  test("text that is only white space is nothing visible", async () => {
    const r = await replay(parts([{ text: "\n" }]));
    expect(r.events).toEqual(["open0:text", "delta0", expect.stringMatching(/^error:api_error:/)]);
  });

  test("a last line without a line break is read", async () => {
    const r = await replay(TEXT + finish("STOP").trimEnd());
    expect(r.events).toEqual([...TEXT_BLOCK, "end:end_turn", "message_stop"]);
    expect(r.failures).toEqual([]);
  });
});

describe("an error the provider puts inside a Gemini stream", () => {
  const OVERLOADED = {
    error: { code: 503, message: "The model is overloaded.", status: "UNAVAILABLE" },
  };
  const INVALID = { error: { code: 400, message: "Bad schema.", status: "INVALID_ARGUMENT" } };

  test("before any output it is an error of its own type, with the provider's message", async () => {
    for (const [body, unwrapResponse] of [
      [frame(OVERLOADED), false],
      [frame(OVERLOADED), true],
      [frame({ response: OVERLOADED }), true],
    ] as const) {
      const r = await replay(body, { unwrapResponse });
      expect(r.events).toEqual([
        expect.stringMatching(/^error:overloaded_error:.*The model is overloaded\./),
      ]);
      expect(r.failures).toEqual([["overloaded_error", expect.stringContaining("overloaded")]]);
    }
    const limited = await replay(frame({ error: { code: 429, message: "Quota." } }));
    expect(limited.events).toEqual([expect.stringMatching(/^error:rate_limit_error:/)]);
    // Never a 401: Claude Code takes that for a failure of its own login.
    const login = await replay(frame({ error: { code: 401, message: "Bad key." } }));
    expect(login.events).toEqual([
      "open0:text",
      "stop0",
      expect.stringMatching(/^error:invalid_request_error:.*Bad key\./),
    ]);
  });

  test("after text the text is kept, after a call the call runs", async () => {
    const text = await replay(TEXT + frame(OVERLOADED));
    expect(text.events).toEqual([...TEXT_BLOCK, ...CUT_OFF]);
    expect(text.failures[0][1]).toContain("overloaded");
    expect((await replay(CALL + frame(OVERLOADED))).events).toEqual([...CALL_BLOCK, ...RUN_CALL]);
  });

  test("a refused request follows a finished block, so the client shows it once", async () => {
    const shown = expect.stringMatching(/^error:invalid_request_error:.*Bad schema\./);
    expect((await replay(frame(INVALID))).events).toEqual(["open0:text", "stop0", shown]);
    expect((await replay(TEXT + frame(INVALID))).events).toEqual([...TEXT_BLOCK, shown]);
    expect((await replay(THOUGHT + frame(INVALID))).events).toEqual([
      "open0:thinking",
      "delta0",
      "stop0",
      shown,
    ]);
  });
});

describe("a Gemini finishReason that is not a finished answer", () => {
  for (const reason of [
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "LANGUAGE",
  ]) {
    test(`${reason} is an invalid_request_error that names it`, async () => {
      const named = expect.stringMatching(new RegExp(`^error:invalid_request_error:.*${reason}`));
      const empty = await replay(finish(reason));
      expect(empty.events).toEqual(["open0:text", "stop0", named]);
      expect(empty.failures).toHaveLength(1);
      expect((await replay(TEXT + finish(reason))).events).toEqual([...TEXT_BLOCK, named]);
    });
  }

  test("a blocked prompt names the block reason and the provider's message", async () => {
    const promptFeedback = {
      blockReason: "PROHIBITED_CONTENT",
      blockReasonMessage: "Not allowed.",
    };
    const r = await replay(frame({ promptFeedback }));
    expect(r.events.slice(0, 2)).toEqual(["open0:text", "stop0"]);
    expect(r.events[2]).toMatch(/^error:invalid_request_error:.*PROHIBITED_CONTENT.*Not allowed\./);
  });

  for (const reason of [
    "MALFORMED_FUNCTION_CALL",
    "UNEXPECTED_TOOL_CALL",
    "OTHER",
    "SOMETHING_NEW",
  ]) {
    test(`${reason} is retried when nothing is visible, and cuts off visible text`, async () => {
      const r = await replay(finish(reason, { finishMessage: "Broken call." }));
      expect(r.events).toEqual([
        expect.stringMatching(new RegExp(`^error:api_error:.*${reason}.*Broken call\\.`)),
      ]);
      const text = await replay(TEXT + finish(reason));
      expect(text.events).toEqual([...TEXT_BLOCK, ...CUT_OFF]);
      expect(text.failures[0][1]).toContain(reason);
    });
  }

  test("STOP and MAX_TOKENS are the provider's own endings, not failures", async () => {
    for (const [reason, end] of [
      ["STOP", "end_turn"],
      ["MAX_TOKENS", "max_tokens"],
    ]) {
      const r = await replay(TEXT + finish(reason));
      expect(r.events).toEqual([...TEXT_BLOCK, `end:${end}`, "message_stop"]);
      expect(r.failures).toEqual([]);
    }
  });
});

/**
 * A Responses stream that goes silent after its first output: when the limit runs, and how the
 * turn ends. Time is a fake clock; nothing waits.
 */
import { describe, expect, test } from "bun:test";
import type { Context } from "hono";
import type { CodeModeTurnHooks } from "../../../../code-mode/types.js";
import { createResponsesStreamHandler } from "../openai-responses-sse.js";
import { EXEC_DRAIN_MS } from "./responses-leg.js";
import type { StallClock } from "./stall-guard.js";

// biome-ignore lint/suspicious/noExplicitAny: SSE payloads are untyped JSON
type Json = any;
type Opts = Parameters<typeof createResponsesStreamHandler>[2];

const LIMIT = 300_000;
const MESSAGE =
  "Test Cloud sent no content for 300 s. Set CLAUDISH_STREAM_STALL_MS to wait longer.";

const frame = (event: Json) => `data: ${JSON.stringify(event)}\n\n`;
const CREATED = frame({ type: "response.created", response: { id: "r" } });
const KEEPALIVES = [
  CREATED,
  frame({ type: "response.in_progress", response: { id: "r" } }),
  frame({ type: "keepalive" }),
  frame({ type: "response.metadata" }),
  ": keepalive\n\n",
];
const added = (item: Json) => frame({ type: "response.output_item.added", item });
const done = (item: Json) => frame({ type: "response.output_item.done", item });
const REASONING_ITEM = added({ type: "reasoning", id: "rs_1" });
const text = (delta: string) => frame({ type: "response.output_text.delta", delta });
const COMPLETED = frame({
  type: "response.completed",
  response: { usage: { input_tokens: 5, output_tokens: 1 } },
});
const CALL = { type: "function_call", id: "fc_1", call_id: "1", name: "Bash" };
const args = (delta: string) =>
  frame({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta });
const WRAPPER = { type: "function_call", id: "fc_2", call_id: "2", name: "parallel" };
const EXEC = { type: "custom_tool_call", id: "ct_1", call_id: "e1", name: "exec" };

function fakeClock() {
  let now = 0;
  let id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: StallClock = {
    now: () => now,
    setTimeout(fn, ms) {
      timers.set(++id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (key) => void timers.delete(key as number),
  };
  return {
    clock,
    pending: () => timers.size,
    advance(ms: number) {
      now += ms;
      for (const [key, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(key);
        timer.fn();
      }
    },
  };
}

async function settle() {
  for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** A body that sends `sse` and stays open. */
function open(sse: string) {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const send = (more: string) => source.enqueue(new TextEncoder().encode(more));
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        if (sse) send(sse);
      },
    })
  );
  return { response, send };
}

interface Setup {
  /** The later legs, in order. */
  legs?: Response[];
  limitMs?: number;
  /** No limit at all. */
  noLimit?: boolean;
  guard?: { thresholdMs: number; finalThresholdMs: number };
  options?: Partial<Opts>;
}

/** One turn whose first leg is a body that sent `sse` and stays open. */
async function start(sse: string, { legs = [], limitMs = LIMIT, ...setup }: Setup = {}) {
  const time = fakeClock();
  const first = open(sse);
  const issuedAt: number[] = [];
  /** The signal of each later leg. */
  const signals: AbortSignal[] = [];
  const failures: Array<[string, string]> = [];
  let released = 0;
  const response = createResponsesStreamHandler({} as Context, first.response, {
    modelName: "m",
    onApiError: (code, message) => failures.push([code, message]),
    ...(setup.noLimit
      ? {}
      : {
          streamStall: {
            limitMs,
            provider: "Test Cloud",
            clock: time.clock,
            release: () => released++,
          },
        }),
    retry: {
      stallClock: time.clock,
      firstHeadersAt: 0,
      stall: setup.guard,
      issueLeg: async (_body, signal) => {
        issuedAt.push(time.clock.now());
        signals.push(signal);
        const next = legs[issuedAt.length - 1];
        if (!next) throw new Error("unexpected retry");
        return { kind: "ok", response: next, headersAt: time.clock.now() };
      },
    },
    ...setup.options,
  });
  let wire = "";
  let ended = false;
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const drained = (async () => {
    const decoder = new TextDecoder();
    while (true) {
      const { done: isDone, value } = await reader.read();
      if (isDone) break;
      wire += decoder.decode(value, { stream: true });
    }
    ended = true;
  })();
  await settle();
  return {
    time,
    issuedAt,
    signals,
    failures,
    released: () => released,
    ended: () => ended,
    async send(more: string) {
      first.send(more);
      await settle();
    },
    async advance(ms: number) {
      time.advance(ms);
      await settle();
    },
    async leave() {
      await reader.cancel();
      await drained;
    },
    /** What the client got, one word per event. */
    shapes: () =>
      wire
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line): Json => JSON.parse(line.slice(6)))
        .filter((e) => e.type !== "ping" && e.type !== "message_start")
        .map((e) => {
          if (e.type === "content_block_start") return `open${e.index}:${e.content_block.type}`;
          if (e.type === "content_block_delta") return `delta${e.index}`;
          if (e.type === "content_block_stop") return `stop${e.index}`;
          if (e.type === "message_delta") return `end:${e.delta.stop_reason}`;
          if (e.type === "error") return `error:${e.error.type}:${e.error.message}`;
          return e.type;
        }),
  };
}

const TEXT_BLOCK = ["open0:text", "delta0", "stop0"];

describe("a Responses stream that sends no content for the limit after its first output", () => {
  test("text and then keepalives keeps the text and ends max_tokens", async () => {
    const turn = await start(CREATED + text("half an answer"));
    for (const keepalive of KEEPALIVES) {
      await turn.send(keepalive);
      await turn.advance(LIMIT / KEEPALIVES.length);
    }
    expect(turn.ended()).toBe(true);
    expect(turn.shapes()).toEqual([...TEXT_BLOCK, "end:max_tokens", "message_stop"]);
    expect(turn.failures).toEqual([["stream_error", `Stream error: ${MESSAGE}`]]);
    expect(turn.issuedAt).toEqual([]);
    expect(turn.released()).toBe(1);
    expect(turn.time.pending()).toBe(0);
  });

  test("a reasoning item and then keepalives is retried in the turn", async () => {
    const turn = await start(CREATED + REASONING_ITEM, {
      legs: [new Response(CREATED + text("RECOVERED") + COMPLETED)],
    });
    await turn.advance(LIMIT);
    // Only the wait before the retry runs.
    expect(turn.time.pending()).toBe(1);
    await turn.advance(3_000);
    expect(turn.ended()).toBe(true);
    expect(turn.issuedAt).toEqual([LIMIT + 3_000]);
    expect(turn.shapes()).toEqual([...TEXT_BLOCK, "end:end_turn", "message_stop"]);
    expect(turn.failures).toEqual([]);
    expect(turn.released()).toBe(1);
    expect(turn.signals.map((signal) => signal.aborted)).toEqual([false]);
    expect(turn.time.pending()).toBe(0);
  });

  test("when every attempt stalls the client gets an error it retries", async () => {
    const stalled = () => open(CREATED + REASONING_ITEM).response;
    const turn = await start(CREATED + REASONING_ITEM, { legs: [stalled(), stalled()] });
    await turn.advance(LIMIT);
    await turn.advance(3_000);
    expect(turn.signals.map((signal) => signal.aborted)).toEqual([false]);
    await turn.advance(LIMIT);
    await turn.advance(15_000);
    // Each leg has a signal of its own: closing one leaves the next alone.
    expect(turn.signals.map((signal) => signal.aborted)).toEqual([true, false]);
    await turn.advance(LIMIT);
    expect(turn.signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(turn.ended()).toBe(true);
    expect(turn.shapes()).toEqual([`error:api_error:Stream error: ${MESSAGE} (after 3 attempts)`]);
    expect(turn.failures).toHaveLength(1);
    expect(turn.released()).toBe(1);
  });

  test("an open tool call is never closed, and nothing is asked again", async () => {
    const turn = await start(CREATED + added(CALL) + args('{"command":"rm -rf /tmp'));
    await turn.advance(LIMIT);
    expect(turn.ended()).toBe(true);
    expect(turn.shapes()).toEqual([
      "open0:tool_use",
      "delta0",
      `error:api_error:Stream error: ${MESSAGE}`,
    ]);
    expect(turn.issuedAt).toEqual([]);
  });

  test("a complete tool call runs", async () => {
    const turn = await start(CREATED + added(CALL) + done({ ...CALL, arguments: "{}" }));
    await turn.advance(LIMIT);
    expect(turn.shapes()).toEqual([
      "open0:tool_use",
      "delta0",
      "stop0",
      "end:tool_use",
      "message_stop",
    ]);
  });

  test("empty deltas do not keep it alive", async () => {
    for (const empty of [
      args(""),
      frame({ type: "response.function_call_arguments.delta", item_id: "fc_1" }),
    ]) {
      const turn = await start(CREATED + added(CALL));
      for (let i = 0; i < 5; i++) {
        await turn.send(empty);
        await turn.advance(LIMIT / 5);
      }
      expect(turn.ended()).toBe(true);
      expect(turn.released()).toBe(1);
      expect(turn.shapes().at(-1)).toBe(`error:api_error:Stream error: ${MESSAGE}`);
    }
  });

  test("a parallel wrapper cut in its arguments does not repeat text the user can see", async () => {
    const turn = await start(CREATED + text("half an answer") + added(WRAPPER));
    await turn.advance(LIMIT);
    expect(turn.shapes()).toEqual([...TEXT_BLOCK, "end:max_tokens", "message_stop"]);
    expect(turn.issuedAt).toEqual([]);
  });

  test("a degenerate wrapper that only waits for its usage is still retried at once", async () => {
    const turn = await start(CREATED + added(WRAPPER) + done({ ...WRAPPER, arguments: "{" }), {
      limitMs: 5_000,
      legs: [new Response(CREATED + text("RECOVERED") + COMPLETED)],
    });
    await turn.advance(5_000);
    expect(turn.issuedAt).toEqual([5_000]);
    expect(turn.shapes().at(-2)).toBe("end:end_turn");
  });
});

describe("a connection that stays open after the terminal event", () => {
  const usage = (output_tokens: number) => ({ usage: { input_tokens: 5, output_tokens } });
  const INCOMPLETE = frame({
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" }, ...usage(1) },
  });

  test.each([
    ["response.completed", COMPLETED, "end_turn", 1],
    ["response.done", frame({ type: "response.done", response: usage(1) }), "end_turn", 1],
    ["response.incomplete", INCOMPLETE, "max_tokens", 1],
    ["[DONE]", "data: [DONE]\n\n", "end_turn", 0],
  ])("%s: the turn ends normally after the drain", async (_name, terminal, reason, output) => {
    for (const limit of [{}, { limitMs: 5_000 }, { noLimit: true }]) {
      const tokens: number[] = [];
      const turn = await start(CREATED + text("an answer") + terminal, {
        ...limit,
        options: { onTokenUpdate: (_input, out) => tokens.push(out) },
      });
      // Only the drain runs, and keepalives do not extend it.
      expect(turn.time.pending()).toBe(1);
      await turn.advance(EXEC_DRAIN_MS - 1);
      await turn.send(KEEPALIVES.join(""));
      expect(turn.ended()).toBe(false);
      await turn.advance(1);
      expect(turn.ended()).toBe(true);
      expect(turn.shapes()).toEqual([...TEXT_BLOCK, `end:${reason}`, "message_stop"]);
      expect(tokens).toEqual([output]);
      expect(turn.released()).toBe(0);
      expect(turn.failures).toEqual([]);
      expect(turn.issuedAt).toEqual([]);
      expect(turn.time.pending()).toBe(0);
    }
  });

  test("what the provider still sends is read, and starts no new limit", async () => {
    const tokens: number[] = [];
    const turn = await start(CREATED + text("an ans") + COMPLETED, {
      options: { onTokenUpdate: (_input, out) => tokens.push(out) },
    });
    await turn.send(text("wer") + frame({ type: "response.done", response: usage(7) }));
    expect(turn.time.pending()).toBe(1);
    await turn.advance(EXEC_DRAIN_MS);
    expect(turn.shapes()).toEqual([
      "open0:text",
      "delta0",
      "delta0",
      "stop0",
      "end:end_turn",
      "message_stop",
    ]);
    expect(tokens).toEqual([7]);
  });

  test("a client that leaves during the drain has only left", async () => {
    const turn = await start(CREATED + text("an answer") + COMPLETED);
    await turn.leave();
    expect(turn.time.pending()).toBe(0);
    expect(turn.failures).toEqual([]);
    expect(turn.released()).toBe(0);
  });
});

describe("code mode", () => {
  function hooks() {
    const inputs: string[] = [];
    const codeMode = {
      onExecCall: async ({ input }: { input: string }) => {
        inputs.push(input);
        return {
          kind: "emit-tool-uses",
          blocks: [{ id: "toolu_1", name: "Bash", input: { command: "ls" } }],
        };
      },
      onTurnEnd: () => {},
      onTurnAbandoned: () => {},
    } as unknown as CodeModeTurnHooks;
    return { inputs, codeMode };
  }
  const input = (delta: string) =>
    frame({ type: "response.custom_tool_call_input.delta", item_id: "ct_1", delta });

  test("a whole exec call runs", async () => {
    const { inputs, codeMode } = hooks();
    // Shorter than the wait for the exec call's usage, so the limit is what ends the leg.
    const turn = await start(CREATED + added(EXEC) + done({ ...EXEC, input: "ls()" }), {
      limitMs: 5_000,
      options: { codeMode },
    });
    await turn.advance(5_000);
    expect(turn.released()).toBe(1);
    expect(inputs).toEqual(["ls()"]);
    expect(turn.shapes().slice(-2)).toEqual(["end:tool_use", "message_stop"]);
    expect(turn.failures).toEqual([]);
    expect(turn.time.pending()).toBe(0);
  });

  test("an exec call cut in its input does not", async () => {
    const { inputs, codeMode } = hooks();
    const turn = await start(CREATED + added(EXEC) + input("rm("), { options: { codeMode } });
    await turn.advance(LIMIT);
    expect(inputs).toEqual([]);
    expect(turn.shapes()).toEqual([`error:api_error:Stream error: ${MESSAGE}`]);
  });
});

describe("when the limit runs", () => {
  test.each([
    ["a new item", added({ type: "reasoning", id: "rs_2" })],
    ["a text delta", text(".")],
    ["a reasoning delta", frame({ type: "response.reasoning_summary_text.delta", delta: "." })],
    ["exec input", frame({ type: "response.custom_tool_call_input.delta", delta: "." })],
    ["a finished item", done({ type: "reasoning", id: "rs_1" })],
    [
      "a call's whole arguments",
      frame({ type: "response.function_call_arguments.done", item_id: "fc_1", arguments: "{}" }),
    ],
    [
      "a hosted tool's progress",
      frame({ type: "response.web_search_call.searching", item_id: "ws_1" }),
    ],
  ])("%s starts it again", async (_name, content) => {
    const turn = await start(CREATED + REASONING_ITEM);
    for (let i = 0; i < 4; i++) {
      await turn.advance(LIMIT - 1);
      await turn.send(content);
    }
    expect(turn.time.pending()).toBe(1);
    await turn.send(COMPLETED);
    await turn.send("data: [DONE]\n\n");
    expect(turn.released()).toBe(0);
    expect(turn.failures).toEqual([]);
    await turn.leave();
    expect(turn.time.pending()).toBe(0);
  });

  test("not before the first output", async () => {
    const turn = await start(CREATED);
    for (const keepalive of KEEPALIVES) {
      await turn.send(keepalive);
      await turn.advance(LIMIT);
    }
    expect(turn.time.pending()).toBe(0);
    expect(turn.ended()).toBe(false);
    await turn.leave();
  });

  test("the guard before the first output keeps its own limit, and ends at that output", async () => {
    const guard = { thresholdMs: 150_000, finalThresholdMs: 300_000 };
    const legs = [new Response(CREATED + text("RECOVERED") + COMPLETED)];
    const silent = await start(CREATED, { guard, legs });
    await silent.advance(150_000);
    expect(silent.issuedAt).toEqual([150_000]);

    const speaking = await start(CREATED + text("half"), { guard, noLimit: true });
    expect(speaking.time.pending()).toBe(0);
    await speaking.leave();
  });

  test.each([
    ["no limit", { noLimit: true }],
    ["a limit of 0", { limitMs: 0 }],
  ])("%s sets no timer", async (_name, setup) => {
    const turn = await start(CREATED + text("half"), setup);
    expect(turn.time.pending()).toBe(0);
    await turn.advance(LIMIT * 10);
    expect(turn.ended()).toBe(false);
    await turn.leave();
  });

  test("a client that leaves clears it and is not a stall", async () => {
    const turn = await start(CREATED + text("half"));
    expect(turn.time.pending()).toBe(1);
    await turn.leave();
    expect(turn.time.pending()).toBe(0);
    await turn.advance(LIMIT * 2);
    expect(turn.failures).toEqual([]);
    expect(turn.released()).toBe(0);
    expect(turn.issuedAt).toEqual([]);
  });
});

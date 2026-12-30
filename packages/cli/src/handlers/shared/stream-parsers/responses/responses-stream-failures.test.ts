/**
 * How a Responses turn ends when its upstream stream breaks: a transient error inside the
 * stream, a dropped socket, or a body that stops with no terminal event. The fake clock
 * drives the wait before a retry, so no test waits for real.
 */

import { describe, expect, test } from "bun:test";
import type { Context } from "hono";
import { createResponsesStreamHandler } from "../openai-responses-sse.js";
import type { StallClock } from "./stall-guard.js";

// biome-ignore lint/suspicious/noExplicitAny: SSE payloads are untyped JSON
type Json = any;
type Opts = Parameters<typeof createResponsesStreamHandler>[2];

const frame = (event: Json) => `data: ${JSON.stringify(event)}\n\n`;
const CREATED = frame({ type: "response.created", response: { id: "r" } });
const REASONING_ITEM = frame({
  type: "response.output_item.added",
  item: { type: "reasoning", id: "rs_1" },
});
const THINKING = frame({ type: "response.reasoning_summary_text.delta", delta: "pondering" });
const text = (delta: string) => frame({ type: "response.output_text.delta", delta });
const COMPLETED = frame({
  type: "response.completed",
  response: { usage: { input_tokens: 5, output_tokens: 1 } },
});
const HEALTHY = CREATED + text("RECOVERED") + COMPLETED;
const errorFrame = (error: Json) => frame({ type: "error", error });
const OVERLOADED = errorFrame({
  type: "service_unavailable_error",
  code: "server_is_overloaded",
  message: "Our servers are currently overloaded.",
});
const call = (id: string) => ({ type: "function_call", id: `fc_${id}`, call_id: id, name: "Bash" });
const toolStart = (id: string) => frame({ type: "response.output_item.added", item: call(id) });
const toolArgs = (id: string, delta: string) =>
  frame({ type: "response.function_call_arguments.delta", item_id: `fc_${id}`, delta });
const toolDone = (id: string, args: string) =>
  frame({ type: "response.output_item.done", item: { ...call(id), arguments: args } });

const SOCKET_DROP = new TypeError("The socket connection was closed unexpectedly");
function dropAfter(sse: string): Response {
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(SOCKET_DROP);
        sent = true;
        controller.enqueue(new TextEncoder().encode(sse));
      },
    })
  );
}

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
    clearTimeout(key) {
      timers.delete(key as number);
    },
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

async function flush() {
  for (let i = 0; i < 200; i++) await Promise.resolve();
}

const decode = (wire: string): Json[] =>
  wire
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
const ofType = (events: Json[], type: string) => events.filter((e) => e.type === type);
const textOf = (events: Json[]) =>
  ofType(events, "content_block_delta")
    .map((e) => e.delta.text ?? "")
    .join("");
const stopReasons = (events: Json[]) =>
  ofType(events, "message_delta").map((e) => e.delta.stop_reason);
/** Indexes of the blocks that were started and never stopped. */
function openBlocks(events: Json[]): number[] {
  const stopped = new Set(ofType(events, "content_block_stop").map((e) => e.index));
  return ofType(events, "content_block_start")
    .map((e) => e.index)
    .filter((index) => !stopped.has(index));
}

/** One turn whose retry legs come from `legs`; records when each was issued. */
function startTurn(first: Response, legs: Array<() => Response> = [], options: Partial<Opts> = {}) {
  const time = fakeClock();
  const issuedAt: number[] = [];
  const failures: Array<[string, string]> = [];
  const response = createResponsesStreamHandler({} as Context, first, {
    modelName: "m",
    onApiError: (code, message) => failures.push([code, message]),
    retry: {
      stallClock: time.clock,
      issueLeg: async () => {
        issuedAt.push(time.clock.now());
        const next = legs[issuedAt.length - 1];
        if (!next) throw new Error("unexpected retry");
        return { kind: "ok", response: next(), headersAt: time.clock.now() };
      },
    },
    ...options,
  });
  return { response, time, issuedAt, failures };
}

/** Run the turn to its end, firing both retry waits when they are due. */
async function finishTurn(turn: ReturnType<typeof startTurn>): Promise<Json[]> {
  const wire = turn.response.text();
  await flush();
  turn.time.advance(3_000);
  await flush();
  turn.time.advance(15_000);
  return decode(await wire);
}

describe("a transient failure before visible output is retried", () => {
  const cases: Array<[string, () => Response]> = [
    [
      "server_error as the type, no code",
      () =>
        new Response(CREATED + errorFrame({ type: "server_error", code: null, message: "Sorry" })),
    ],
    ["code bad_gateway", () => new Response(CREATED + errorFrame({ code: "bad_gateway" }))],
    ["code 503", () => new Response(CREATED + errorFrame({ code: 503, message: "no" }))],
    ["code timeout", () => new Response(CREATED + errorFrame({ code: "timeout" }))],
    [
      "an overload after a reasoning item",
      () => new Response(CREATED + REASONING_ITEM + OVERLOADED),
    ],
    ["an overload after thinking", () => new Response(CREATED + THINKING + OVERLOADED)],
    ["an overload with no last newline", () => new Response(CREATED + OVERLOADED.trimEnd())],
    ["a dropped socket", () => dropAfter(CREATED)],
    ["a dropped socket after thinking", () => dropAfter(CREATED + THINKING)],
    ["a body that stops after response.created", () => new Response(CREATED)],
    ["an empty body", () => new Response("")],
  ];
  for (const [name, first] of cases) {
    test(name, async () => {
      const turn = startTurn(first(), [() => new Response(HEALTHY)]);
      const events = await finishTurn(turn);
      expect(turn.issuedAt).toEqual([3_000]);
      expect(textOf(events)).toBe("RECOVERED");
      expect(stopReasons(events)).toEqual(["end_turn"]);
      expect(ofType(events, "message_start")).toHaveLength(1);
      expect(ofType(events, "error")).toEqual([]);
      expect(turn.failures).toEqual([]);
    });
  }

  test("two retries, after 3 s and 15 s, then an error the client retries", async () => {
    const overloaded = () => new Response(CREATED + OVERLOADED);
    const turn = startTurn(overloaded(), [overloaded, overloaded]);
    const events = await finishTurn(turn);
    expect(turn.issuedAt).toEqual([3_000, 18_000]);
    expect(ofType(events, "error").map((e) => e.error.type)).toEqual(["overloaded_error"]);
    expect(ofType(events, "error")[0].error.message).toContain("currently overloaded");
    expect(ofType(events, "error")[0].error.message).toContain("3 attempts");
    expect(ofType(events, "message_stop")).toEqual([]);
    expect(turn.failures.map(([code]) => code)).toEqual(["server_is_overloaded"]);
  });

  test("a client that leaves during the wait ends the turn without another request", async () => {
    const turn = startTurn(new Response(CREATED + OVERLOADED), [() => new Response(HEALTHY)]);
    const reader = turn.response.body?.getReader();
    await reader?.read();
    await flush();
    expect(turn.time.pending()).toBe(1);
    await reader?.cancel();
    expect(turn.time.pending()).toBe(0);
    turn.time.advance(60_000);
    await flush();
    expect(turn.issuedAt).toEqual([]);
  });
});

describe("a failure that is not retried", () => {
  for (const [name, error] of [
    ["a policy refusal", { type: "invalid_request", code: "cyber_policy", message: "flagged" }],
    [
      "a spent allowance worded like a transient fault",
      {
        type: "api_error",
        code: "usage_limit_reached",
        message: "Usage limit. Please retry later.",
      },
    ],
    [
      "a billing failure worded like a transient fault",
      { type: "api_error", code: "credit_balance_exhausted", message: "Top up, please retry." },
    ],
  ] as Array<[string, Json]>) {
    test(name, async () => {
      const turn = startTurn(new Response(CREATED + errorFrame(error)));
      await finishTurn(turn);
      expect(turn.issuedAt).toEqual([]);
      expect(turn.failures.map(([code]) => code)).toEqual([error.code]);
    });
  }

  for (const [name, broken] of [
    ["a transient error", () => new Response(CREATED + text("long answer") + OVERLOADED)],
    ["a dropped socket", () => dropAfter(CREATED + text("long answer"))],
    ["a body that stops", () => new Response(CREATED + text("long answer"))],
  ] as Array<[string, () => Response]>) {
    test(`${name} after text keeps the text and ends max_tokens`, async () => {
      const turn = startTurn(broken());
      const events = await finishTurn(turn);
      expect(turn.issuedAt).toEqual([]);
      expect(textOf(events)).toBe("long answer");
      expect(openBlocks(events)).toEqual([]);
      expect(stopReasons(events)).toEqual(["max_tokens"]);
      expect(ofType(events, "error")).toEqual([]);
      expect(turn.failures).toHaveLength(1);
    });
  }
});

test("white space is retried in the turn, and then ends max_tokens, because its block is closed", async () => {
  const blank = () => dropAfter(CREATED + text("\n"));
  const turn = startTurn(blank(), [blank, blank]);
  const events = await finishTurn(turn);
  expect(turn.issuedAt).toHaveLength(2);
  expect(ofType(events, "error")).toEqual([]);
  expect(stopReasons(events)).toEqual(["max_tokens"]);
});

describe("a tool call that was cut off stays unclosed", () => {
  const CUT = toolStart("cut") + toolArgs("cut", '{"command":"rm -rf /tmp/x');

  for (const [name, broken] of [
    ["a dropped socket", (sse: string) => dropAfter(sse)],
    ["a body that stops", (sse: string) => new Response(sse)],
    ["a transient error", (sse: string) => new Response(sse + OVERLOADED)],
  ] as Array<[string, (sse: string) => Response]>) {
    test(`${name}, nothing else in the message: an error event`, async () => {
      const turn = startTurn(broken(CREATED + CUT));
      const events = await finishTurn(turn);
      expect(turn.issuedAt).toEqual([]);
      expect(openBlocks(events)).toEqual([0]);
      expect(ofType(events, "error")).toHaveLength(1);
      expect(ofType(events, "message_stop")).toEqual([]);
      expect(turn.failures).toHaveLength(1);
    });

    test(`${name} after text: max_tokens`, async () => {
      const events = await finishTurn(startTurn(broken(CREATED + text("I will clean up") + CUT)));
      expect(openBlocks(events)).toEqual([1]);
      expect(stopReasons(events)).toEqual(["max_tokens"]);
      expect(ofType(events, "error")).toEqual([]);
    });

    test(`${name} beside a complete call: tool_use`, async () => {
      const turn = startTurn(
        broken(CREATED + toolStart("ok") + toolDone("ok", '{"command":"ls"}') + CUT)
      );
      const events = await finishTurn(turn);
      expect(turn.issuedAt).toEqual([]);
      expect(openBlocks(events)).toEqual([1]);
      expect(stopReasons(events)).toEqual(["tool_use"]);
      expect(ofType(events, "error")).toEqual([]);
      expect(turn.failures).toHaveLength(1);
    });
  }

  test("the provider's own output limit: max_tokens, and not a failure", async () => {
    const incomplete = frame({
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" } },
    });
    const turn = startTurn(new Response(CREATED + CUT + incomplete));
    const events = await finishTurn(turn);
    expect(openBlocks(events)).toEqual([0]);
    expect(stopReasons(events)).toEqual(["max_tokens"]);
    expect(turn.failures).toEqual([]);
  });

  test("an item that is done but incomplete: the call stays open, a complete one beside it runs", async () => {
    const cutDone = frame({
      type: "response.output_item.done",
      item: { ...call("cut"), arguments: '{"command":"rm -rf /tmp/x', status: "incomplete" },
    });
    const incomplete = frame({
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" } },
    });
    const whole = toolStart("ok") + toolDone("ok", '{"command":"ls"}');
    const turn = startTurn(new Response(CREATED + whole + CUT + cutDone + incomplete));
    const events = await finishTurn(turn);
    expect(openBlocks(events)).toEqual([1]);
    expect(stopReasons(events)).toEqual(["max_tokens"]);
    expect(turn.failures).toEqual([]);
  });
});

describe("a finished response is not a failure", () => {
  test("[DONE] ends a response that sent no response.completed", async () => {
    const turn = startTurn(new Response(`${CREATED}${text("answer")}data: [DONE]\n\n`));
    expect(stopReasons(await finishTurn(turn))).toEqual(["end_turn"]);
    expect(turn.failures).toEqual([]);
  });

  test("a socket that drops after response.completed changes nothing", async () => {
    const turn = startTurn(dropAfter(CREATED + text("answer") + COMPLETED));
    const events = await finishTurn(turn);
    expect(textOf(events)).toBe("answer");
    expect(stopReasons(events)).toEqual(["end_turn"]);
    expect(turn.issuedAt).toEqual([]);
    expect(turn.failures).toEqual([]);
  });

  test("a terminal event with no last newline is read", async () => {
    const turn = startTurn(new Response((CREATED + text("answer") + COMPLETED).trimEnd()));
    const events = await finishTurn(turn);
    expect(stopReasons(events)).toEqual(["end_turn"]);
    expect(ofType(events, "message_delta")[0].usage.output_tokens).toBe(1);
  });
});

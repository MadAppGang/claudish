/**
 * A provider that keeps its stream open and sends no content for the limit: how the message
 * ends on each wire, and what counts as content. Time is a fake clock; nothing waits.
 */
import { describe, expect, test } from "bun:test";
import type { Context } from "hono";
import type { RawStreamTap } from "../../../hooks/raw.js";
import { bytes, envelope, msg, vint } from "../../../providers/devin/proto-codec.js";
import { createAnthropicPassthroughStream } from "./anthropic-sse.js";
import { createDevinConnectStream } from "./devin-connect.js";
import { createGeminiSseStream } from "./gemini-sse.js";
import { createOllamaJsonlStream } from "./ollama-jsonl.js";
import { createStreamingResponseHandler } from "./openai-sse.js";
import type { StallClock } from "./responses/stall-guard.js";
import type { StreamStall } from "./stream-stall.js";

const LIMIT = 300_000;
const MESSAGE =
  "Test Cloud sent no content for 300 s. Set CLAUDISH_STREAM_STALL_MS to wait longer.";

function fakeClock() {
  let now = 0;
  let sequence = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const clock: StallClock = {
    now: () => now,
    setTimeout(fn, ms) {
      pending.set(++sequence, { at: now + ms, fn });
      return sequence;
    },
    clearTimeout: (id) => void pending.delete(id as number),
  };
  return {
    clock,
    timers: () => pending.size,
    started: () => sequence,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...pending]) {
        if (timer.at > now) continue;
        pending.delete(id);
        timer.fn();
      }
    },
  };
}

type Piece = string | Uint8Array;
interface Observed {
  onApiError: (code: string, message: string) => void;
  onTokenUpdate: () => void;
}
const ctx = {
  body: (body: BodyInit, init?: ResponseInit) => new Response(body, init),
} as unknown as Context;

const sse = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const line = (data: unknown) => `${JSON.stringify(data)}\n`;

const claude = (data: { type: string; [key: string]: unknown }) =>
  `event: ${data.type}\n${sse(data)}`;
const claudeStart = claude({ type: "message_start", message: { id: "m", content: [] } });
const claudeBlock = (index: number, content_block: unknown) =>
  claude({ type: "content_block_start", index, content_block });
const claudeDelta = (index: number, delta: unknown) =>
  claude({ type: "content_block_delta", index, delta });

const chat = (delta: unknown, finish_reason: string | null = null) =>
  sse({ choices: [{ index: 0, delta, finish_reason }] });
const chatCall = (name: string | undefined, args: string) =>
  chat({ tool_calls: [{ index: 0, id: "c1", function: { name, arguments: args } }] });

const gemini = (parts?: unknown[], finishReason?: string) =>
  sse({ candidates: [{ content: { parts }, finishReason }] });
const ollama = (message: unknown) => line({ message, done: false });

// Every Devin frame carries ids and a served model, whether or not it has content.
const devin = (...fields: Uint8Array[]) =>
  envelope(msg(bytes(1, "id"), bytes(2, "stamp"), ...fields, bytes(17, "trace")));
const devinCall = (...fields: Uint8Array[]) => devin(bytes(6, msg(...fields)));

interface Wire {
  open: (upstream: Response, stall: StreamStall | undefined, on: Observed) => Response;
  /** What a provider sends while it says nothing. */
  keepalives: Record<string, Piece>;
  text: Piece[];
  /** Content that keeps the stream alive, shown to the client or not. */
  content: Record<string, { first?: Piece[]; again: Piece }>;
  finish: Piece[];
  /** The provider's stop reason with the stream still open. */
  stopReason?: Piece[];
  /** A tool block that is open on the client's side, its arguments unfinished. */
  openTool?: Piece[];
  completeTool: Piece[];
}

const WIRES: Record<string, Wire> = {
  "anthropic-sse": {
    open: (upstream, stall, on) =>
      createAnthropicPassthroughStream(ctx, upstream, {
        modelName: "m",
        adapter: { shouldFilterThinking: () => true } as never,
        stall,
        ...on,
      }),
    keepalives: {
      ping: claude({ type: "ping" }),
      "a repeated message_start": claudeStart,
      comment: ": keepalive\n\n",
    },
    text: [
      claudeStart,
      claudeBlock(0, { type: "text", text: "" }),
      claudeDelta(0, { type: "text_delta", text: "half an answer" }),
    ],
    content: {
      "thinking the client never sees": {
        first: [claudeStart, claudeBlock(0, { type: "thinking", thinking: "" })],
        again: claudeDelta(0, { type: "thinking_delta", thinking: "hm" }),
      },
      "a new block": {
        first: [claudeStart],
        again: claudeBlock(0, { type: "redacted_thinking", data: "x" }),
      },
      "tool arguments": {
        first: [claudeStart, claudeBlock(0, { type: "tool_use", id: "t", name: "Bash" })],
        again: claudeDelta(0, { type: "input_json_delta", partial_json: " " }),
      },
    },
    finish: [
      claude({ type: "content_block_stop", index: 0 }),
      claude({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      claude({ type: "message_stop" }),
    ],
    stopReason: [
      claude({ type: "content_block_stop", index: 0 }),
      claude({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
    ],
    openTool: [
      claudeStart,
      claudeBlock(0, { type: "tool_use", id: "t", name: "Bash" }),
      claudeDelta(0, { type: "input_json_delta", partial_json: '{"command":"rm -rf /tmp' }),
    ],
    completeTool: [
      claudeStart,
      claudeBlock(0, { type: "tool_use", id: "t", name: "Bash" }),
      claudeDelta(0, { type: "input_json_delta", partial_json: '{"command":"ls"}' }),
      claude({ type: "content_block_stop", index: 0 }),
    ],
  },
  "openai-sse": {
    open: (upstream, stall, on) =>
      createStreamingResponseHandler(
        ctx,
        upstream,
        { processTextContent: (text: string) => ({ cleanedText: text, wasTransformed: false }) },
        "m",
        null,
        on.onTokenUpdate,
        undefined,
        undefined,
        undefined,
        { onApiError: on.onApiError },
        stall
      ),
    keepalives: {
      comment: ": PROCESSING\n\n",
      "a role-only chunk": chat({ role: "assistant", content: "" }),
      "an empty delta": chat({}),
      "empty fields": chat({ content: null, reasoning: "", reasoning_details: [], tool_calls: [] }),
      "a usage-only chunk": sse({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 0 } }),
    },
    text: [chat({ content: "half an answer" })],
    content: {
      reasoning_content: { again: chat({ reasoning_content: "hm" }) },
      reasoning: { again: chat({ reasoning: "hm" }) },
      "hidden reasoning_details": {
        again: chat({ reasoning_details: [{ type: "reasoning.encrypted", data: "x" }] }),
      },
      "tool arguments before the name": { again: chatCall(undefined, " ") },
      refusal: { again: chat({ refusal: "no" }) },
      function_call: { again: chat({ function_call: { arguments: " " } }) },
      images: { again: chat({ images: [{ image_url: { url: "data:," } }] }) },
      audio: { again: chat({ audio: { data: "x" } }) },
    },
    finish: [chat({}, "stop"), "data: [DONE]\n\n"],
    stopReason: [chat({}, "stop")],
    openTool: [chatCall("Bash", '{"command":"rm -rf /tmp')],
    completeTool: [chatCall("Bash", '{"command":"ls"}'), chat({ reasoning: "next" })],
  },
  "gemini-sse": {
    open: (upstream, stall, on) =>
      createGeminiSseStream(ctx, upstream, { modelName: "m", stall, ...on }),
    keepalives: {
      comment: ": keepalive\n\n",
      "a usage-only chunk": sse({ usageMetadata: { promptTokenCount: 5 } }),
      "a candidate with no parts": gemini(),
      "a candidate with empty parts": gemini([]),
    },
    text: [gemini([{ text: "half an answer" }])],
    content: {
      thought: { again: gemini([{ text: "hm", thought: true }]) },
      "a thoughtSignature alone": { again: gemini([{ thoughtSignature: "x" }]) },
      inlineData: { again: gemini([{ inlineData: { mimeType: "image/png", data: "x" } }]) },
    },
    finish: [gemini([{ text: "." }], "STOP")],
    completeTool: [gemini([{ functionCall: { name: "Bash", args: { command: "ls" } } }])],
  },
  "ollama-jsonl": {
    open: (upstream, stall, on) =>
      createOllamaJsonlStream(ctx, upstream, { modelName: "m", stall, ...on }),
    keepalives: {
      "an empty line": "\n",
      "an empty message": ollama({ role: "assistant", content: "", tool_calls: [] }),
    },
    text: [ollama({ content: "half an answer" })],
    content: {
      thinking: { again: ollama({ content: "", thinking: "hm" }) },
      images: { again: ollama({ content: "", images: ["x"] }) },
      "a tool call": { again: ollama({ tool_calls: [{ function: { name: "Bash" } }] }) },
    },
    finish: [line({ done: true, done_reason: "stop" })],
    completeTool: [ollama({ tool_calls: [{ function: { name: "Bash", arguments: {} } }] })],
  },
  "devin-connect": {
    open: (upstream, stall, on) =>
      createDevinConnectStream(ctx, upstream, { modelName: "m", stall, ...on }),
    keepalives: {
      "an empty frame": envelope(new Uint8Array()),
      "a metadata frame": devin(bytes(7, bytes(9, "served-model"))),
      "an empty text field": devin(bytes(3, "")),
    },
    text: [devin(bytes(3, "half an answer"))],
    content: {
      reasoning: { again: devin(bytes(9, "hm")) },
      "tool arguments": {
        first: [devinCall(bytes(1, "t"), bytes(2, "Bash"))],
        again: devinCall(bytes(3, " ")),
      },
    },
    finish: [envelope(new TextEncoder().encode("{}"), 2)],
    stopReason: [devin(vint(5, 2))],
    openTool: [
      devinCall(bytes(1, "t"), bytes(2, "Bash")),
      devinCall(bytes(3, '{"command":"rm -rf /tmp')),
    ],
    completeTool: [
      devinCall(bytes(1, "t"), bytes(2, "Bash")),
      devinCall(bytes(3, "{}")),
      devin(bytes(9, "next")),
    ],
  },
};

async function settle() {
  for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function run(wire: Wire, stall?: Partial<StreamStall> | "no option") {
  const time = fakeClock();
  let upstreamCancelled = false;
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const upstream = new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        source = controller;
      },
      cancel: () => {
        upstreamCancelled = true;
      },
    })
  );
  const calls: string[] = [];
  const failures: Array<[string, string]> = [];
  const response = wire.open(
    upstream,
    stall === "no option"
      ? undefined
      : { limitMs: LIMIT, provider: "Test Cloud", clock: time.clock, ...stall },
    {
      onApiError: (code, message) => {
        calls.push("failure");
        failures.push([code, message]);
      },
      onTokenUpdate: () => void calls.push("usage"),
    }
  );
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  let ended = false;
  const drained = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
    }
    ended = true;
  })();
  const shapes = () =>
    raw
      .split("\n")
      .filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(5)))
      .filter((d) => d.type !== "ping" && d.type !== "message_start")
      .map((d) => {
        if (d.type === "content_block_start") return `open${d.index}:${d.content_block.type}`;
        if (d.type === "content_block_delta") return `delta${d.index}`;
        if (d.type === "content_block_stop") return `stop${d.index}`;
        if (d.type === "message_delta") return `end:${d.delta.stop_reason}`;
        if (d.type === "error") return `error:${d.error.type}:${d.error.message}`;
        return d.type;
      });
  return {
    time,
    calls,
    failures,
    shapes,
    raw: () => raw,
    ended: () => ended,
    upstreamCancelled: () => upstreamCancelled,
    async send(...pieces: Piece[]) {
      for (const piece of pieces) {
        // A stream the parser has already left cannot take more.
        if (upstreamCancelled) return;
        source.enqueue(typeof piece === "string" ? new TextEncoder().encode(piece) : piece);
      }
      await settle();
    },
    /** The provider ends the body. */
    async close() {
      if (!upstreamCancelled) source.close();
      await settle();
    },
    async advance(ms: number) {
      time.advance(ms);
      await settle();
    },
    /** The client goes away. */
    async leave() {
      await reader.cancel();
      await drained;
    },
  };
}

for (const [name, wire] of Object.entries(WIRES)) {
  describe(`${name}: a stream with no content`, () => {
    for (const [what, keepalive] of Object.entries(wire.keepalives)) {
      test(`${what} for the whole limit ends in an error the client retries`, async () => {
        const r = run(wire);
        for (let i = 0; i < 3; i++) {
          await r.send(keepalive);
          await r.advance(LIMIT / 3);
        }
        const ended = r.ended();
        await r.leave();
        expect(ended).toBe(true);
        expect(r.shapes()).toEqual([`error:api_error:${MESSAGE}`]);
        expect(r.calls).toEqual(["failure", "usage"]);
        expect(r.failures).toEqual([["stream_cut", MESSAGE]]);
        expect(r.upstreamCancelled()).toBe(true);
        expect(r.time.timers()).toBe(0);
      });
    }

    test("text and then keepalives keeps the text and ends max_tokens", async () => {
      const r = run(wire);
      await r.send(...wire.text);
      for (let i = 0; i < 3; i++) {
        await r.send(Object.values(wire.keepalives)[0]);
        await r.advance(LIMIT / 3);
      }
      const ended = r.ended();
      await r.leave();
      expect(ended).toBe(true);
      expect(r.raw()).toContain("half an answer");
      expect(r.shapes()).toEqual([
        "open0:text",
        "delta0",
        "stop0",
        "end:max_tokens",
        "message_stop",
      ]);
      expect(r.failures).toEqual([["stream_cut", MESSAGE]]);
    });

    test("a complete tool call runs", async () => {
      const r = run(wire);
      await r.send(...wire.completeTool);
      await r.advance(LIMIT);
      const ended = r.ended();
      await r.leave();
      expect(ended).toBe(true);
      expect(r.shapes()).toContain("stop0");
      expect(r.shapes().slice(-2)).toEqual(["end:tool_use", "message_stop"]);
    });

    const { openTool, stopReason } = wire;
    if (openTool) {
      test("a tool block that is still open is never closed", async () => {
        const r = run(wire);
        await r.send(...openTool);
        await r.advance(LIMIT);
        const ended = r.ended();
        await r.leave();
        expect(ended).toBe(true);
        expect(r.shapes()).toEqual(["open0:tool_use", "delta0", `error:api_error:${MESSAGE}`]);
      });
    }
    if (stopReason) {
      test("a stream that gave its stop reason and then hangs ends normally", async () => {
        const r = run(wire);
        await r.send(...wire.text, ...stopReason);
        await r.advance(LIMIT);
        const ended = r.ended();
        await r.leave();
        expect(ended).toBe(true);
        expect(r.shapes().slice(-3)).toEqual(["stop0", "end:end_turn", "message_stop"]);
        expect(r.failures).toEqual([]);
      });
    }
  });

  describe(`${name}: a stream with content`, () => {
    for (const [what, { first = [], again }] of Object.entries(wire.content)) {
      test(`${what} starts the limit again`, async () => {
        const r = run(wire);
        await r.send(...first);
        for (let i = 0; i < 4; i++) {
          await r.advance(LIMIT - 1);
          await r.send(again);
        }
        expect(r.upstreamCancelled()).toBe(false);
        await r.send(...wire.finish);
        await r.close();
        const ended = r.ended();
        await r.leave();
        expect(ended).toBe(true);
        expect(r.shapes().at(-1)).toBe("message_stop");
        expect(r.failures).toEqual([]);
        expect(r.time.started()).toBeGreaterThan(4);
        expect(r.time.timers()).toBe(0);
      });
    }

    for (const stall of ["no option", { limitMs: 0 }] as const) {
      test(`${stall === "no option" ? stall : "a limit of 0"} sets no timer`, async () => {
        const r = run(wire, stall);
        await r.send(...wire.text);
        await r.advance(LIMIT * 10);
        expect(r.time.started()).toBe(0);
        expect(r.ended()).toBe(false);
        await r.leave();
      });
    }

    test("a client that leaves clears the timer and is not a stall", async () => {
      const r = run(wire);
      await r.send(...wire.text);
      expect(r.time.timers()).toBe(1);
      await r.leave();
      expect(r.time.timers()).toBe(0);
      await r.advance(LIMIT * 2);
      expect(r.failures).toEqual([]);
      expect(r.raw()).not.toContain("sent no content");
    });
  });
}

/** An end hook that is still running until `finish`. */
function slowEndHook() {
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const raw: RawStreamTap = { chunk: (chunk) => chunk, streamEnd: () => ended };
  return { raw, finish };
}

describe.each([
  [
    "openai-sse",
    (raw: RawStreamTap): Wire["open"] =>
      (upstream, stall, on) =>
        createStreamingResponseHandler(
          ctx,
          upstream,
          {},
          "m",
          raw,
          on.onTokenUpdate,
          undefined,
          undefined,
          undefined,
          { onApiError: on.onApiError },
          stall
        ),
  ],
  [
    "gemini-sse",
    (raw: RawStreamTap): Wire["open"] =>
      (upstream, stall, on) =>
        createGeminiSseStream(ctx, upstream, { modelName: "m", raw, stall, ...on }),
  ],
] as const)("%s: a slow end hook", (name, open) => {
  test("the limit passing meanwhile does nothing to a finished turn", async () => {
    const { raw, finish } = slowEndHook();
    let released = 0;
    const r = run({ ...WIRES[name], open: open(raw) }, { release: () => released++ });
    await r.send(...WIRES[name].text, ...WIRES[name].finish);
    expect(r.ended()).toBe(false);
    expect(r.time.timers()).toBe(0);
    await r.advance(LIMIT * 2);
    expect(released).toBe(0);
    expect(r.upstreamCancelled()).toBe(false);
    finish();
    await r.advance(0);
    await r.leave();
    expect(r.shapes().slice(-2)).toEqual(["end:end_turn", "message_stop"]);
    expect(r.failures).toEqual([]);
  });

  test("a stalled turn keeps its message", async () => {
    const { raw, finish } = slowEndHook();
    let released = 0;
    const r = run({ ...WIRES[name], open: open(raw) }, { release: () => released++ });
    await r.advance(LIMIT);
    expect(r.ended()).toBe(false);
    await r.advance(LIMIT * 2);
    finish();
    await r.advance(0);
    await r.leave();
    expect(r.shapes()).toEqual([`error:api_error:${MESSAGE}`]);
    expect(r.failures).toEqual([["stream_cut", MESSAGE]]);
    expect(released).toBe(1);
  });
});

test("chat: buffered tool arguments the client cannot see yet keep the turn alive", async () => {
  const buffered: Wire = {
    ...WIRES["openai-sse"],
    open: (upstream, stall, on) =>
      createStreamingResponseHandler(
        ctx,
        upstream,
        {},
        "m",
        null,
        on.onTokenUpdate,
        [{ name: "Write", input_schema: { type: "object", properties: {} } }],
        undefined,
        undefined,
        { onApiError: on.onApiError },
        stall
      ),
  };
  const r = run(buffered);
  await r.send(chatCall("Write", '{"content":"'));
  for (let i = 0; i < 4; i++) {
    await r.advance(LIMIT - 1);
    await r.send(chatCall(undefined, "x"));
  }
  expect(r.shapes()).toEqual([]);
  expect(r.time.timers()).toBe(1);
  await r.send(chatCall(undefined, '"}'), chat({}, "tool_calls"), "data: [DONE]\n\n");
  await r.leave();
  expect(r.raw()).toContain("xxxx");
  expect(r.shapes()).toEqual(["open0:tool_use", "delta0", "stop0", "end:tool_use", "message_stop"]);
});

test("a message without a provider name", async () => {
  const time = fakeClock();
  let released = 0;
  const response = createAnthropicPassthroughStream(ctx, new Response(new ReadableStream()), {
    modelName: "m",
    stall: { limitMs: 1_500, clock: time.clock, release: () => released++ },
  });
  const answer = response.text();
  time.advance(1_500);
  expect(await answer).toContain('"message":"The provider sent no content for 1.5 s.');
  expect(released).toBe(1);
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Context } from "hono";
import { CodexAPIFormat } from "../../../../adapters/codex-api-format.js";
import { clearReasoningCache, reasoningForCall } from "../../../../adapters/reasoning-cache.js";
import { HookEngine } from "../../../../hooks/engine.js";
import { UnavailableSink } from "../../../../hooks/injection/sinks.js";
import type { HookDefinition } from "../../../../hooks/public.js";
import { HookRegistry } from "../../../../hooks/registry.js";
import { RequestHooks } from "../../../../hooks/request-stage.js";
import { applyResponseSeam } from "../../../../hooks/response-seam.js";
import {
  type ResponsesJson,
  claudeContentOf,
  itemEvents,
  modelItems,
  nextInput,
  readCapture,
  terminalEvent,
  withText,
} from "../../../../test-helpers/responses-replay.js";
import { collectSseMessage } from "../../collect-sse-message.js";
import { createResponsesStreamHandler } from "../openai-responses-sse.js";

const base = new URL("../../../../test-fixtures/sse-responses/", import.meta.url);
// All derived streams below use real events/arguments from the named captures, not invented protocol.
function capture(name: string): any[] {
  return readFileSync(new URL(name, base), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)));
}
function upstream(events: any[]): Response {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
}
function translated(
  events: any[],
  opts: Partial<Parameters<typeof createResponsesStreamHandler>[2]> = {}
) {
  return createResponsesStreamHandler({} as Context, upstream(events), {
    modelName: "capture-model",
    ...opts,
  });
}
async function folded(response: Response): Promise<any[]> {
  return (await response.text())
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)));
}
function toolArguments(events: any[]) {
  return events
    .filter((e) => e.type === "content_block_start" && e.content_block.type === "tool_use")
    .map((start) => {
      const deltas = events.filter(
        (e) =>
          e.type === "content_block_delta" &&
          e.index === start.index &&
          e.delta.type === "input_json_delta"
      );
      const stop = events.findIndex(
        (e) => e.type === "content_block_stop" && e.index === start.index
      );
      expect(stop).toBeGreaterThan(events.indexOf(start));
      for (const delta of deltas) expect(events.indexOf(delta)).toBeLessThan(stop);
      return {
        name: start.content_block.name,
        deltas,
        args: JSON.parse(deltas.map((d) => d.delta.partial_json).join("")),
      };
    });
}
const zero = () => capture("codex-zero-delta-multicall.sse");
const realCalls = () =>
  zero().filter((e) => e.type === "response.output_item.done" && e.item.type === "function_call");

describe("REQ-1/REQ-2 Responses final arguments", () => {
  test("REQ-1 TEST-1 emits one full argument delta per real zero-delta Read before stop", async () => {
    const calls = toolArguments(await folded(translated(zero())));
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.name)).toEqual(["Read", "Read", "Read"]);
    expect(calls.map((c) => c.deltas.length)).toEqual([1, 1, 1]);
    expect(calls.map((c) => c.args)).toEqual(realCalls().map((e) => JSON.parse(e.item.arguments)));
    expect(calls.map((c) => c.args.file_path.split("/").at(-1))).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  test("REQ-1 TEST-2 uses item.arguments when argument-done events are absent", async () => {
    const calls = toolArguments(
      await folded(
        translated(zero().filter((e) => e.type !== "response.function_call_arguments.done"))
      )
    );
    expect(calls.map((c) => c.args)).toEqual(realCalls().map((e) => JSON.parse(e.item.arguments)));
    expect(calls.map((c) => c.deltas.length)).toEqual([1, 1, 1]);
  });

  test("REQ-1 TEST-2 prefers argument-done over a different item final", async () => {
    // Derived from V0-1: first item final uses the second real Read arguments; argument-done stays unchanged.
    const source = zero();
    const finals = source.filter((e) => e.type === "response.output_item.done");
    finals[0].item.arguments = finals[1].item.arguments;
    const calls = toolArguments(await folded(translated(source)));
    expect(calls.map((c) => c.args)).toEqual(realCalls().map((e) => JSON.parse(e.item.arguments)));
    expect(calls.map((c) => c.deltas.length)).toEqual([1, 1, 1]);
  });

  test("REQ-2 TEST-3 buffers final real arguments before repair and JSON collection", async () => {
    // Tool-argument repair runs at the hook response seam, above every parser:
    // a fix-severity toolCall hook there must see each call's final real
    // arguments, not the empty string a zero-delta call streams.
    const observed: string[] = [];
    const def = {
      apiVersion: 1,
      id: "observe-repair-input",
      on: {
        toolCall: {
          tools: ["*"],
          handle: (ctx) => {
            observed.push(ctx.tool.rawArgs);
            return [];
          },
        },
      },
    } satisfies HookDefinition;
    const engine = new HookEngine({
      registry: new HookRegistry(
        [],
        [{ id: "hook:t/observe", module: "/t.ts", moduleIndex: 0, exportIndex: 0, def }],
        undefined
      ),
      config: {},
      hostMode: "other",
      journalSink: () => {},
      warn: () => {},
      drainTelemetryOutbox: false,
    });
    const vars = new Map<string, unknown>();
    const context = {
      get: (k: string) => vars.get(k),
      set: (k: string, v: unknown) => vars.set(k, v),
    };
    const scope = await new RequestHooks(engine, null, new UnavailableSink(() => {})).beginAttempt(
      context as never,
      {
        claudeRequest: { messages: [{ role: "user", content: "read" }] },
        route: { modelId: "capture-model", provider: "openai-codex", native: false },
        model: "capture-model",
        stream: true,
      }
    );
    const result = await collectSseMessage(
      await applyResponseSeam(translated(zero()), scope),
      "capture-model"
    );
    expect(observed.map((s) => JSON.parse(s))).toEqual(
      realCalls().map((e) => JSON.parse(e.item.arguments))
    );
    expect(result.content.filter((c) => c.type === "tool_use").map((c) => c.input)).toEqual(
      realCalls().map((e) => JSON.parse(e.item.arguments))
    );
    expect(result.stop_reason).toBe("tool_use");
  });
});

describe("REQ-6 Responses incremental argument compatibility", () => {
  test("REQ-6 TEST-4 preserves many deltas per Codex call without resending final arguments", async () => {
    // Derived from V0-1 final arguments and native toolsonly-turn1's real delta event envelope.
    const template = capture("gpt-5.6-sol-responses-toolsonly-turn1.sse").find(
      (e) => e.type === "response.function_call_arguments.delta"
    );
    const source = zero();
    const derived = source.flatMap((e) => {
      if (e.type !== "response.function_call_arguments.done") return [e];
      const split = Math.floor(e.arguments.length / 2);
      return [
        {
          ...template,
          item_id: e.item_id,
          output_index: e.output_index,
          delta: e.arguments.slice(0, split),
        },
        {
          ...template,
          item_id: e.item_id,
          output_index: e.output_index,
          delta: e.arguments.slice(split),
        },
        e,
      ];
    });
    const calls = toolArguments(await folded(translated(derived)));
    expect(calls.map((c) => c.deltas.length)).toEqual([2, 2, 2]);
    expect(calls.map((c) => c.args)).toEqual(realCalls().map((e) => JSON.parse(e.item.arguments)));
  });

  test("REQ-6 TEST-4 native one-delta plus done never duplicates arguments", async () => {
    const source = capture("gpt-5.6-sol-responses-toolsonly-turn1.sse");
    const calls = toolArguments(await folded(translated(source)));
    expect(calls.map((c) => c.deltas.length)).toEqual([1, 1, 1]);
    expect(calls.map((c) => c.args)).toEqual([
      { path: "a.ts" },
      { path: "b.ts" },
      { path: "c.ts" },
    ]);
  });

  test("REQ-6 TEST-5 emits only the missing suffix when final arguments extend a real delta", async () => {
    // Derived from native one-delta capture: shorten each actual delta, retain original final arguments.
    const source = capture("gpt-5.6-sol-responses-toolsonly-turn1.sse");
    for (const e of source)
      if (e.type === "response.function_call_arguments.delta") e.delta = e.delta.slice(0, 6);
    const calls = toolArguments(await folded(translated(source)));
    expect(calls.map((c) => c.args)).toEqual([
      { path: "a.ts" },
      { path: "b.ts" },
      { path: "c.ts" },
    ]);
    expect(calls.map((c) => c.deltas.length)).toEqual([2, 2, 2]);
  });

  test("REQ-6 TEST-5 does not append divergent final bytes to streamed arguments", async () => {
    // Derived from native capture: real first-call finals are replaced with real second-call finals.
    const source = capture("gpt-5.6-sol-responses-toolsonly-turn1.sse");
    const dones = source.filter((e) => e.type === "response.function_call_arguments.done");
    dones[0].arguments = dones[1].arguments;
    source.find((e) => e.type === "response.output_item.done").item.arguments = dones[1].arguments;
    const calls = toolArguments(await folded(translated(source)));
    expect(calls.map((c) => c.args)).toEqual([
      { path: "a.ts" },
      { path: "b.ts" },
      { path: "c.ts" },
    ]);
    expect(calls.map((c) => c.deltas.length)).toEqual([1, 1, 1]);
  });
});

// The DashScope capture writes bare `data:` lines (no space after the colon),
// which the shared capture() reader above does not pick up.
function captureBare(name: string): any[] {
  return readFileSync(new URL(name, base), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("data:") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(5).trim()));
}

// A plaintext-reasoning turn (real DashScope reasoning events: the item's
// content is reasoning_text and there is no encrypted_content) followed by a
// real function call (first call of the Codex zero-delta capture).
function plaintextReasoningThenCall(withReasoning: boolean): any[] {
  const dash = captureBare("dashscope-qwen3.8-max-0902-bare-data-lines.sse");
  const reasoningId = dash.find((e) => e.item?.type === "reasoning")?.item.id;
  const reasoning = dash.filter((e) => e.item?.id === reasoningId || e.item_id === reasoningId);
  const zeroEvents = capture("codex-zero-delta-multicall.sse");
  const firstCall = zeroEvents.find(
    (e) => e.type === "response.output_item.added" && e.item.type === "function_call"
  );
  const callEvents = zeroEvents.filter(
    (e) =>
      e.item?.id === firstCall.item.id ||
      e.item_id === firstCall.item.id ||
      e.call_id === firstCall.item.call_id
  );
  return withReasoning ? [...reasoning, ...callEvents] : callEvents;
}

describe("plaintext reasoning items are kept for passback", () => {
  test("reasoning_text content preceding a tool call is cached under the client-facing call id", async () => {
    clearReasoningCache();
    const events = await folded(translated(plaintextReasoningThenCall(true)));
    const toolId = events.find(
      (e) => e.type === "content_block_start" && e.content_block.type === "tool_use"
    )?.content_block.id;
    expect(toolId).toBeDefined();

    const cached = reasoningForCall(toolId);
    expect(cached).toHaveLength(1);
    expect(cached?.[0].type).toBe("reasoning");
    expect(cached?.[0].encrypted_content).toBeUndefined();
    const parts = (cached?.[0].content ?? []) as any[];
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe("reasoning_text");
    expect(parts[0].text).toContain("Say hi in one word");
    clearReasoningCache();
  });

  test("a tool call with no preceding reasoning caches nothing", async () => {
    clearReasoningCache();
    const events = await folded(translated(plaintextReasoningThenCall(false)));
    const toolId = events.find(
      (e) => e.type === "content_block_start" && e.content_block.type === "tool_use"
    )?.content_block.id;
    expect(toolId).toBeDefined();
    expect(reasoningForCall(toolId)).toBeUndefined();
    clearReasoningCache();
  });

  test("the next request replays the plaintext reasoning item before its function_call", async () => {
    clearReasoningCache();
    const events = await folded(translated(plaintextReasoningThenCall(true)));
    const start = events.find(
      (e) => e.type === "content_block_start" && e.content_block.type === "tool_use"
    );
    expect(start).toBeDefined();
    const [call] = toolArguments(events);

    // The client's next request: the tool_use it was given, then its result.
    const claudeRequest = {
      model: "capture-model",
      messages: [
        { role: "user", content: [{ type: "text", text: "Say hi in one word" }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: start.content_block.id,
              name: call.name,
              input: call.args,
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: start.content_block.id, content: "hi" }],
        },
      ],
    };
    const { convertMessagesToOpenAI } = await import("../../format/openai-messages.js");
    const messages = convertMessagesToOpenAI(claudeRequest, "capture-model");
    const input = new CodexAPIFormat("capture-model").buildPayload(claudeRequest, messages, [])
      .input as any[];

    const callIdx = input.findIndex(
      (i) => i.type === "function_call" && i.call_id === start.content_block.id
    );
    expect(callIdx).toBeGreaterThan(0);
    const reasoning = input[callIdx - 1];
    expect(reasoning.type).toBe("reasoning");
    expect(reasoning.encrypted_content).toBeUndefined();
    expect(reasoning.content).toHaveLength(1);
    expect(reasoning.content[0].type).toBe("reasoning_text");
    expect(reasoning.content[0].text).toContain("Say hi in one word");
    clearReasoningCache();
  });
});

describe("the next request replays a response's items as the provider sent them", () => {
  beforeEach(clearReasoningCache);
  afterEach(clearReasoningCache);

  const MUSE = "meta-muse-code|muse-wonder-full-1.0";
  const muse = () => readCapture("muse-wonder-full-1.0-commentary-then-call.sse");
  const codex = () => readCapture("gpt-5.6-sol-responses-turn1.sse");
  const types = (items: ResponsesJson[]) => items.map((item) => item.type);
  const texts = (items: ResponsesJson[]) =>
    items.filter((i) => i.type === "message").map((i) => i.content[0].text);
  async function replayed(events: ResponsesJson[], origin: string) {
    return modelItems(nextInput(await claudeContentOf(events, origin), origin));
  }

  test("muse@ (a route with phase): the next request replays reasoning, commentary note and call in the provider's order", async () => {
    const items = await replayed(muse(), MUSE);
    expect(types(items)).toEqual(["reasoning", "message", "function_call"]);
    expect(items[1].phase).toBe("commentary");
    expect(items[1].content).toEqual([
      { type: "output_text", text: "Now I will read 01-overview.md." },
    ]);
  });

  test("DashScope (a route without phase): the note keeps its place after the reasoning and gets no phase key", async () => {
    const dash = readCapture("dashscope-qwen3.8-max-0902-bare-data-lines.sse");
    const items = await replayed(
      [
        ...itemEvents(dash, "reasoning"),
        ...itemEvents(dash, "message"),
        ...itemEvents(zero(), "function_call"),
        terminalEvent(dash),
      ],
      "qwen-payg|qwen3.8-max-0902"
    );
    expect(types(items)).toEqual(["reasoning", "message", "function_call"]);
    expect(texts(items)).toEqual(["Hi"]);
    expect("phase" in items[1]).toBe(false);
  });

  test("two notes and two calls stay beside their own call", async () => {
    const source = codex();
    const note = itemEvents(source, "message");
    const items = await replayed(
      [
        ...withText(note, "msg_a", "Reading a.ts."),
        ...itemEvents(source, "function_call", 0),
        ...withText(note, "msg_b", "Reading b.ts."),
        ...itemEvents(source, "function_call", 1),
        terminalEvent(source),
      ],
      "openai-codex|gpt-5.6-sol"
    );
    expect(types(items)).toEqual(["message", "function_call", "message", "function_call"]);
    expect(texts(items)).toEqual(["Reading a.ts.", "Reading b.ts."]);
    expect([items[0].phase, items[2].phase]).toEqual(["commentary", "commentary"]);
    expect([items[1].arguments, items[3].arguments]).toEqual([
      '{"path":"a.ts"}',
      '{"path":"b.ts"}',
    ]);
  });

  test("a parallel wrapper replays its note once, before the _p0 call", async () => {
    const wrapper = readCapture("codex-parallel-valid-DERIVED.sse");
    const items = await replayed(
      [
        ...itemEvents(muse(), "reasoning"),
        ...itemEvents(codex(), "message"),
        ...itemEvents(wrapper, "function_call"),
        terminalEvent(wrapper),
      ],
      "openai-codex|gpt-6.1-sol"
    );
    const calls = items.filter((i) => i.type === "function_call");
    expect(calls.length).toBeGreaterThan(1);
    expect(types(items)).toEqual(["reasoning", "message", ...calls.map(() => "function_call")]);
    expect(items[1].phase).toBe("commentary");
    expect(items[2].call_id).toEndWith("_p0");
    expect(items[3].call_id).toEndWith("_p1");
  });

  test("a call after a parallel wrapper does not get the wrapper's reasoning and note again", async () => {
    const wrapper = readCapture("codex-parallel-valid-DERIVED.sse");
    const items = await replayed(
      [
        ...itemEvents(muse(), "reasoning"),
        ...itemEvents(codex(), "message"),
        ...itemEvents(wrapper, "function_call"),
        ...itemEvents(codex(), "function_call"),
        terminalEvent(wrapper),
      ],
      "openai-codex|gpt-6.1-sol"
    );
    const calls = items.filter((i) => i.type === "function_call");
    expect(calls.at(-1)?.arguments).toBe('{"path":"a.ts"}');
    expect(types(items)).toEqual(["reasoning", "message", ...calls.map(() => "function_call")]);
    expect(items[1].phase).toBe("commentary");
  });

  test("a call read in code mode replays only its reasoning, and only to its origin", async () => {
    const response = translated(muse(), {
      replayOrigin: MUSE,
      codeMode: {
        onExecCall: () => {
          throw new Error("the response has no exec call");
        },
        onTurnEnd: () => {},
        onTurnAbandoned: () => {},
      },
    });
    const { content } = await collectSseMessage(response, "capture-model");
    const items = modelItems(nextInput(content, MUSE));
    expect(types(items)).toEqual(["message", "reasoning", "function_call"]);
    expect("phase" in items[0]).toBe(false);
    const elsewhere = modelItems(nextInput(content, "meta|muse-wonder-full-1.0"));
    expect(types(elsewhere)).toEqual(["message", "function_call"]);
  });

  test("a parallel wrapper's encrypted reasoning goes back only to its origin", async () => {
    const wrapper = readCapture("codex-parallel-valid-DERIVED.sse");
    const events = [
      ...itemEvents(muse(), "reasoning"),
      ...itemEvents(wrapper, "function_call"),
      terminalEvent(wrapper),
    ];
    const content = await claudeContentOf(events, "openai-codex|gpt-6.1-sol");
    const reasoningFor = (origin: string) =>
      nextInput(content, origin).filter((item) => item.type === "reasoning");
    expect(reasoningFor("openai-codex|gpt-6.1-sol")).toHaveLength(1);
    expect(reasoningFor("openai|gpt-6.1-sol")).toEqual([]);
  });

  test("a final message read in code mode is not recorded for a classic request", async () => {
    const response = translated(readCapture("codex-exec-turn2.sse"), {
      replayOrigin: MUSE,
      codeMode: {
        onExecCall: () => {
          throw new Error("the response has no exec call");
        },
        onTurnEnd: () => {},
        onTurnAbandoned: () => {},
      },
    });
    const { content } = await collectSseMessage(response, "capture-model");
    const items = modelItems(nextInput(content, MUSE));
    expect(types(items)).toEqual(["message"]);
    expect("phase" in items[0]).toBe(false);
  });

  test("a call id used again replays the later response's reasoning, not the earlier one's", async () => {
    const reasoning = (value: string) =>
      itemEvents(muse(), "reasoning").map((e) =>
        e.item?.encrypted_content ? { ...e, item: { ...e.item, encrypted_content: value } } : e
      );
    const note = itemEvents(muse(), "message");
    const call = itemEvents(muse(), "function_call");
    const end = terminalEvent(muse());
    await claudeContentOf([...reasoning("old"), ...note, ...call, end], MUSE);
    const items = await replayed([...reasoning("new"), ...call, ...note, end], MUSE);
    expect(types(items)).toEqual(["message", "reasoning", "function_call"]);
    expect(items[1].encrypted_content).toBe("new");
  });

  test("reasoning before the first call is replayed once, not again with a later call's note", async () => {
    const source = codex();
    const items = await replayed(
      [
        ...itemEvents(muse(), "reasoning"),
        ...itemEvents(source, "function_call", 0),
        ...itemEvents(source, "message"),
        ...itemEvents(source, "function_call", 1),
        terminalEvent(source),
      ],
      "openai-codex|gpt-5.6-sol"
    );
    expect(types(items)).toEqual(["reasoning", "function_call", "message", "function_call"]);
    expect(items[2].phase).toBe("commentary");
  });

  // A message item that carried no text: no parts at all, or one empty part.
  const silent = (parts: ResponsesJson[]) =>
    itemEvents(muse(), "message")
      .filter((e) => e.type.startsWith("response.output_item."))
      .map((e) => ({ ...e, item: { ...e.item, id: "msg_silent", content: parts } }));

  test.each([
    ["no parts", []],
    ["an empty output_text", [{ type: "output_text", text: "" }]],
  ])("a message item with %s is not replayed as an empty message", async (_label, parts) => {
    const items = await replayed(
      [
        ...itemEvents(muse(), "reasoning"),
        ...silent(parts),
        ...itemEvents(muse(), "function_call"),
        terminalEvent(muse()),
      ],
      MUSE
    );
    expect(types(items)).toEqual(["reasoning", "function_call"]);
  });

  test("a message item without text does not hide the note that follows it", async () => {
    const items = await replayed(
      [
        ...itemEvents(muse(), "reasoning"),
        ...silent([]),
        ...itemEvents(muse(), "message"),
        ...itemEvents(muse(), "function_call"),
        terminalEvent(muse()),
      ],
      MUSE
    );
    expect(types(items)).toEqual(["reasoning", "message", "function_call"]);
    expect(texts(items)).toEqual(["Now I will read 01-overview.md."]);
    expect(items[1].phase).toBe("commentary");
  });
});

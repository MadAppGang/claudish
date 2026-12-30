import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as logger from "../logger.js";
import {
  type ClaudeBlock,
  type ResponsesJson,
  claudeContentOf,
  itemEvents,
  modelItems,
  nextInput,
  readCapture,
  terminalEvent,
  withText,
} from "../test-helpers/responses-replay.js";
import { clearReasoningCache } from "./reasoning-cache.js";

const ORIGIN = "meta-muse-code|muse-wonder-full-1.0";
const NOTE = "Now I will read 01-overview.md.";
const capture = () => readCapture("muse-wonder-full-1.0-commentary-then-call.sse");

// The items as the provider sent them, without the ids and the status a replay leaves out.
const REASONING = {
  type: "reasoning",
  content: [],
  encrypted_content: "ENCRYPTED_REASONING_PLACEHOLDER",
  summary: [],
};

/** The body when nothing recorded applies: the whole note first, with no phase. */
function plainInput(content: ClaudeBlock[], note: string, reasoning: ResponsesJson[]) {
  const call = content.find((block) => block.type === "tool_use");
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Read the docs" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: note }] },
    ...reasoning,
    {
      type: "function_call",
      call_id: call?.id,
      name: "Read",
      arguments: '{"file_path":"/work/docs/01-overview.md"}',
      status: "completed",
    },
    { type: "function_call_output", call_id: call?.id, output: "done" },
  ];
}

/** The same answer after something on the client changed its note. */
function withNote(content: ClaudeBlock[], text: string): ClaudeBlock[] {
  return content.map((block) => (block.type === "text" ? { ...block, text } : block));
}

/** A plaintext reasoning item (no encrypted_content) before a captured tool call. */
function plaintextReasoningThenCall(): ResponsesJson[] {
  const dashscope = readCapture("dashscope-qwen3.8-max-0902-bare-data-lines.sse");
  return [
    ...itemEvents(dashscope, "reasoning"),
    ...itemEvents(capture(), "function_call"),
    terminalEvent(capture()),
  ];
}

describe("a recorded note is replayed only to its origin and only unchanged", () => {
  beforeEach(clearReasoningCache);
  afterEach(clearReasoningCache);

  test("another provider gets the note without phase and no encrypted reasoning", async () => {
    const content = await claudeContentOf(capture(), ORIGIN);
    expect(nextInput(content, "meta|muse-wonder-full-1.0")).toEqual(plainInput(content, NOTE, []));
  });

  test("another model of the same provider gets no encrypted reasoning", async () => {
    const content = await claudeContentOf(capture(), ORIGIN);
    expect(nextInput(content, "meta-muse-code|muse-spark-1.3")).toEqual(
      plainInput(content, NOTE, [])
    );
  });

  test("a body for another origin equals the body after a restart", async () => {
    const content = await claudeContentOf(capture(), ORIGIN);
    const elsewhere = nextInput(content, "meta|muse-wonder-full-1.0");
    clearReasoningCache();
    expect(elsewhere).toEqual(nextInput(content, ORIGIN));
  });

  test("plaintext reasoning goes to every origin, right before its call", async () => {
    const content = await claudeContentOf(plaintextReasoningThenCall(), "qwen|qwen3.8-max");
    for (const origin of ["qwen|qwen3.8-max", "deepseek|deepseek-flash"]) {
      const items = modelItems(nextInput(content, origin));
      expect(items.map((item) => item.type)).toEqual(["reasoning", "function_call"]);
      expect(items[0].content[0].type).toBe("reasoning_text");
      expect(items[0].content[0].text).toContain("Say hi in one word");
    }
  });

  test("changed note text is sent first, as the client has it, without phase", async () => {
    const content = withNote(await claudeContentOf(capture(), ORIGIN), "Reading the overview.");
    expect(nextInput(content, ORIGIN)).toEqual(
      plainInput(content, "Reading the overview.", [REASONING])
    );
  });

  test("records that are not used log the reason and the number of calls, and nothing else", async () => {
    const content = await claudeContentOf(capture(), ORIGIN);
    const spy = spyOn(logger, "log");
    try {
      const lines = () =>
        spy.mock.calls
          .splice(0)
          .map(([line]) => line)
          .filter((line) => !/replaying \d+/.test(line));
      nextInput(content, ORIGIN);
      expect(lines()).toEqual([]);
      nextInput(content, "meta|muse-wonder-full-1.0");
      expect(lines()).toEqual(["[ResponsesReplay] recorded items not used: origin, 1 call(s)"]);
      nextInput(withNote(content, "Reading the overview."), ORIGIN);
      expect(lines()).toEqual(["[ResponsesReplay] recorded items not used: text, 1 call(s)"]);
      clearReasoningCache();
      nextInput(content, ORIGIN);
      expect(lines()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test("a note changed only in its inner whitespace keeps the client's text", async () => {
    const source = capture();
    const events = [
      ...itemEvents(source, "reasoning"),
      ...withText(itemEvents(source, "message"), "msg_a", "Read file A"),
      ...itemEvents(source, "function_call"),
      terminalEvent(source),
    ];
    const content = withNote(await claudeContentOf(events, ORIGIN), "Read fileA");
    expect(nextInput(content, ORIGIN)).toEqual(plainInput(content, "Read fileA", [REASONING]));
  });

  test("a cache miss sends the note first, without phase", async () => {
    const content = await claudeContentOf(capture(), ORIGIN);
    clearReasoningCache();
    expect(nextInput(content, ORIGIN)).toEqual(plainInput(content, NOTE, []));
  });
});

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as logger from "../logger.js";
import {
  type ClaudeBlock,
  type ResponsesJson,
  claudeContentOf,
  inputFor,
  itemEvents,
  modelItems,
  nextClaudeMessages,
  nextInput,
  readCapture,
  terminalEvent,
  withText,
} from "../test-helpers/responses-replay.js";
import { clearReasoningCache, rememberFinalNotes } from "./reasoning-cache.js";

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

describe("a final message with no tool call gets its phase back", () => {
  beforeEach(clearReasoningCache);
  afterEach(clearReasoningCache);

  const SOL = "openai-codex|gpt-6.1-sol";
  const finalTurn = () => readCapture("codex-exec-turn2.sse");
  const codexNote = () => itemEvents(readCapture("gpt-5.6-sol-responses-turn1.sse"), "message");
  const dashscope = () => readCapture("dashscope-qwen3.8-max-0902-bare-data-lines.sse");
  const textOf = (content: ClaudeBlock[]) => content.find((b) => b.type === "text")?.text;
  /** The body of a message no record applies to. */
  const plain = (text: unknown) => ({
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text }],
  });
  const replayed = (content: ClaudeBlock[], origin = SOL) => modelItems(nextInput(content, origin));

  test("final_answer goes back to the origin that sent it", async () => {
    const content = await claudeContentOf(finalTurn(), SOL);
    expect(textOf(content)).toBeTruthy();
    expect(replayed(content)).toEqual([{ ...plain(textOf(content)), phase: "final_answer" }]);
  });

  test.each(["openai|gpt-6.1-sol", "openai-codex|gpt-6.1-luna"])(
    "%s gets the message without phase",
    async (origin) => {
      const content = await claudeContentOf(finalTurn(), SOL);
      expect(replayed(content, origin)).toEqual([plain(textOf(content))]);
    }
  );

  test("changed text goes out as the client has it, without phase and without a log line", async () => {
    const content = withNote(await claudeContentOf(finalTurn(), SOL), "Something else.");
    const spy = spyOn(logger, "log");
    try {
      expect(replayed(content)).toEqual([plain("Something else.")]);
      expect(spy.mock.calls.filter(([line]) => line.includes("[ResponsesReplay]"))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  // Two notes with a thinking block between them reach the client as two text blocks.
  const twoNotes = (first: ResponsesJson[], second: ResponsesJson[]) => [
    ...withText(first, "msg_a", "All files read."),
    ...itemEvents(dashscope(), "reasoning"),
    ...withText(second, "msg_b", "The answer is 4."),
    terminalEvent(finalTurn()),
  ];

  test("a commentary note and a final_answer come back as two messages, in order", async () => {
    const events = twoNotes(codexNote(), itemEvents(finalTurn(), "message"));
    expect(replayed(await claudeContentOf(events, SOL))).toEqual([
      { ...plain("All files read."), phase: "commentary" },
      { ...plain("The answer is 4."), phase: "final_answer" },
    ]);
  });

  test("two notes the client got as one block go back as that block", async () => {
    const events = [
      ...withText(codexNote(), "msg_a", "All files read."),
      ...withText(itemEvents(finalTurn(), "message"), "msg_b", "The answer is 4."),
      terminalEvent(finalTurn()),
    ];
    expect(replayed(await claudeContentOf(events, SOL))).toEqual([
      plain("All files read.The answer is 4."),
    ]);
  });

  test("notes without phase are not recorded: the body is the client's one joined text", async () => {
    const note = itemEvents(dashscope(), "message");
    const content = await claudeContentOf(twoNotes(note, note), SOL);
    expect(replayed(content)).toEqual([plain("All files read. The answer is 4.")]);
  });

  const LUNA = "openai-codex|gpt-6.1-luna";
  /** The captured final turn with another phase on its message, or none. */
  const withPhase = (phase: string | undefined) =>
    finalTurn().map((e) => (e.item ? { ...e, item: { ...e.item, phase } } : e));

  test("the same text and phase from the same origin twice keeps the label", async () => {
    await claudeContentOf(finalTurn(), SOL);
    const content = await claudeContentOf(finalTurn(), SOL);
    expect(replayed(content)).toEqual([{ ...plain(textOf(content)), phase: "final_answer" }]);
  });

  test.each([
    ["another origin without a phase", LUNA, undefined],
    ["another origin with the same phase", LUNA, "final_answer"],
    ["the same origin without a phase", SOL, undefined],
    ["the same origin with another phase", SOL, "commentary"],
  ])(
    "equal text also sent by %s is labelled for nobody, in either order",
    async (_by, from, phase) => {
      const orders = [
        [() => claudeContentOf(finalTurn(), SOL), () => claudeContentOf(withPhase(phase), from)],
        [() => claudeContentOf(withPhase(phase), from), () => claudeContentOf(finalTurn(), SOL)],
      ];
      for (const [first, second] of orders) {
        clearReasoningCache();
        const messages = [
          { role: "assistant", content: await first() },
          { role: "user", content: "again" },
          { role: "assistant", content: await second() },
        ];
        for (const origin of [SOL, LUNA]) {
          const items = modelItems(inputFor(messages, origin));
          expect(items.map((item) => [item.type, item.phase])).toEqual([
            ["message", undefined],
            ["message", undefined],
          ]);
        }
        // A third equal reply does not bring the label back.
        const content = await claudeContentOf(finalTurn(), SOL);
        expect(replayed(content)).toEqual([plain(textOf(content))]);
      }
    }
  );

  test("one note with the text of two joined notes leaves both unlabelled", async () => {
    const two = await claudeContentOf(
      twoNotes(codexNote(), itemEvents(finalTurn(), "message")),
      SOL
    );
    const joined = "All files read. The answer is 4.";
    await claudeContentOf(
      [
        ...withText(itemEvents(finalTurn(), "message"), "msg_c", joined),
        terminalEvent(finalTurn()),
      ],
      SOL
    );
    expect(replayed(two)).toEqual([plain(joined)]);
  });

  const endings: Array<[string, (end: ResponsesJson) => ResponsesJson[]]> = [
    [
      "incomplete",
      (end) => [
        {
          ...end,
          type: "response.incomplete",
          response: {
            ...end.response,
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
          },
        },
      ],
    ],
    [
      "failed",
      () => [
        {
          type: "response.failed",
          response: { status: "failed", error: { code: "server_error", message: "failed" } },
        },
      ],
    ],
    ["cut off", () => []],
  ];
  test.each(endings)("a response that ended %s records nothing", async (_how, ending) => {
    const text = textOf(await claudeContentOf(finalTurn(), SOL));
    clearReasoningCache();
    const events = [...itemEvents(finalTurn(), "message"), ...ending(terminalEvent(finalTurn()))];
    // A failed response may end in an error instead of a message.
    await claudeContentOf(events, SOL).catch(() => undefined);
    expect(replayed([{ type: "text", text }])).toEqual([plain(text)]);
  });

  test("a turn with a tool call and the final message after it both keep their phase", async () => {
    const withCall = await claudeContentOf(capture(), SOL);
    const final = await claudeContentOf(finalTurn(), SOL);
    const messages = [
      ...nextClaudeMessages(withCall),
      { role: "assistant", content: final },
      { role: "user", content: "go on" },
    ];
    const items = modelItems(inputFor(messages, SOL));
    expect(items.map((item) => [item.type, item.phase])).toEqual([
      ["reasoning", undefined],
      ["message", "commentary"],
      ["function_call", undefined],
      ["message", "final_answer"],
    ]);
  });

  test("a user message with the same text is untouched", async () => {
    const text = textOf(await claudeContentOf(finalTurn(), SOL));
    expect(inputFor([{ role: "user", content: text }], SOL)).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text }] },
    ]);
  });

  test("the reasoning of the final response is not sent", async () => {
    const events = [...itemEvents(capture(), "reasoning"), ...finalTurn()];
    const content = await claudeContentOf(events, SOL);
    expect(replayed(content)).toEqual([{ ...plain(textOf(content)), phase: "final_answer" }]);
  });

  test.each([
    ["a function call", () => itemEvents(capture(), "function_call")],
    [
      "a parallel wrapper",
      () => itemEvents(readCapture("codex-parallel-valid-DERIVED.sse"), "function_call"),
    ],
  ])("a note after %s is not recorded as a final message", async (_what, call) => {
    const events = [...call(), ...itemEvents(finalTurn(), "message"), terminalEvent(finalTurn())];
    const text = textOf(await claudeContentOf(events, SOL));
    expect(text).toBeTruthy();
    expect(replayed([{ type: "text", text }])).toEqual([plain(text)]);
  });

  test.each([
    ["completed", "final_answer"],
    [undefined, "final_answer"],
    ["incomplete", undefined],
    ["failed", undefined],
  ])("response.done with status %p keeps the phase %p", async (status, phase) => {
    const end = terminalEvent(finalTurn());
    const events = [
      ...itemEvents(finalTurn(), "message"),
      { ...end, type: "response.done", response: { ...end.response, status } },
    ];
    const items = replayed(await claudeContentOf(events, SOL));
    expect(items.map((item) => [item.type, item.phase])).toEqual([["message", phase]]);
  });

  test("many final messages do not push out a tool call's note, and are bounded themselves", async () => {
    const withCall = await claudeContentOf(capture(), ORIGIN);
    const labelled = (text: string) =>
      rememberFinalNotes(ORIGIN, [{ type: "message", text, phase: "final_answer" }]);
    for (let i = 0; i < 501; i++) labelled(`Answer ${i}.`);
    expect(modelItems(nextInput(withCall, ORIGIN)).map((item) => [item.type, item.phase])).toEqual([
      ["reasoning", undefined],
      ["message", "commentary"],
      ["function_call", undefined],
    ]);
    const phaseOf = (text: string) => replayed([{ type: "text", text }], ORIGIN)[0].phase;
    expect(phaseOf("Answer 0.")).toBeUndefined();
    expect(phaseOf("Answer 1.")).toBe("final_answer");
  });
});

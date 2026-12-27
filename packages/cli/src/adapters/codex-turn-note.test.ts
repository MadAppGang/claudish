import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convertMessagesToOpenAI } from "../handlers/shared/format/openai-messages.js";
import { PERSISTENCE_NOTE_TEXT as note } from "../handlers/shared/persistence-note.js";
import { CARRIED_SIGNATURE_PREFIX } from "../handlers/shared/thinking-signature.js";
import { CodexAPIFormat } from "./codex-api-format.js";

const strictEnv = "CLAUDISH_CODEX_TOOL_STRICT_FALSE";
const noteEnv = "CLAUDISH_CODEX_TURN_NOTE";
const savedEnv = new Map<string, string | undefined>();
beforeEach(() => {
  for (const key of [strictEnv, noteEnv]) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});
afterEach(() => {
  for (const [key, val] of savedEnv) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

const model = "gpt-6.1-terra";
const adapter = new CodexAPIFormat(model);
const user = (content: string) => ({ role: "user", content });
const developer = {
  type: "message",
  role: "developer",
  content: [{ type: "input_text", text: note }],
};
const serving = "[claudish] You are serving this session as the first fallback.";
const system = `Client instructions.\n\n${note}`;
const build = (messages: unknown[], instructions: unknown = system) =>
  adapter.buildPayload({ system: instructions }, messages, []);

const parameters = {
  type: "object",
  properties: { command: { type: "string" }, run_in_background: { type: "boolean" } },
  required: ["command"],
};
const flat = { type: "function", name: "Bash", description: "Run a command", parameters };
const wrapped = {
  type: "function",
  function: { name: flat.name, description: flat.description, parameters },
};
const explicit = { ...flat, name: "Explicit", strict: true };
const search = { type: "web_search", search_context_size: "low" };
const buildTools = (tools: unknown[]) => adapter.buildPayload({}, [], tools);

describe("#2027 Responses function tools", () => {
  test("strict default: wrapped tools become flat and non-strict", () => {
    expect(buildTools([wrapped]).tools).toEqual([{ ...flat, strict: false }]);
  });

  test("strict default: flat tools without their own strict become non-strict", () => {
    expect(buildTools([flat]).tools).toEqual([{ ...flat, strict: false }]);
    expect(flat).not.toHaveProperty("strict");
  });

  test("strict default: explicit strict and non-function tools are untouched", () => {
    // Include a function-shaped extension on a non-function tool to pin the type guard.
    const custom = { type: "custom", function: { name: "extension" } };
    const { tools } = buildTools([explicit, search, custom]);
    expect(tools[0]).toBe(explicit);
    expect(tools[1]).toBe(search);
    expect(tools[2]).toBe(custom);
  });

  test("strict default: a wrapped tool keeps the strict it carries, inside function first", () => {
    const { tools } = buildTools([
      { ...wrapped, function: { ...wrapped.function, strict: true } },
      { ...wrapped, strict: true },
      { type: "function", strict: true, function: { ...wrapped.function, strict: false } },
      { type: "function", strict: false, function: { ...wrapped.function, strict: true } },
    ]);
    expect(tools).toEqual([true, true, false, true].map((strict) => ({ ...flat, strict })));
  });

  test("strict switch: 0 is byte-identical to legacy, empty is on", () => {
    // The legacy wire dropped the strict of a wrapped tool: `0` restores that too.
    const tools = [{ ...wrapped, strict: true }, flat, explicit, search];
    const enabled = JSON.stringify(buildTools(tools));
    process.env[strictEnv] = "0";
    const legacy = { ...buildTools([]), tools: [flat, flat, explicit, search] };
    expect(JSON.stringify(buildTools(tools))).toBe(JSON.stringify(legacy));
    process.env[strictEnv] = "";
    expect(JSON.stringify(buildTools(tools))).toBe(enabled);
  });
});

describe("#2027 Responses turn-opening persistence note", () => {
  test("after every real user message: skips reminder-only and blank, keeps mixed text and image-only", () => {
    const reminder =
      "<system-reminder>first\nline</system-reminder> <system-reminder>second</system-reminder>";
    const messages = [
      user("Start"),
      user(reminder),
      user("  "),
      user(`${reminder} continue`),
      { role: "user", content: [{ type: "image_url", image_url: "data:image/png;base64,AA==" }] },
      { role: "assistant", content: "Done" },
    ];
    const control = build(messages, "Client instructions.");
    const [start, reminders, blank, mixed, image, assistant] = control.input;
    const actual = build(messages);
    expect(actual.instructions).toBe(control.instructions);
    expect(actual.input).toEqual([
      start,
      developer,
      reminders,
      blank,
      mixed,
      developer,
      image,
      developer,
      assistant,
    ]);
  });

  test("tool_result plus text: developer only follows the user message after all tool outputs", () => {
    const blob = "gAAAAABofQc9c3VwZXJTeYNyZXQtYmxvYg";
    const req = {
      system,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "", signature: CARRIED_SIGNATURE_PREFIX + blob },
            { type: "tool_use", id: "first", name: "Bash", input: { command: "one" } },
            { type: "tool_use", id: "second", name: "Bash", input: { command: "two" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "first", content: "one" },
            { type: "tool_result", tool_use_id: "second", content: "two" },
            { type: "text", text: "Continue with both results" },
          ],
        },
      ],
    };
    const messages = convertMessagesToOpenAI(req, model, undefined, false, true);
    const { input } = adapter.buildPayload(req, messages, []);
    expect(input.map((item: { type: string }) => item.type)).toEqual([
      "reasoning",
      "function_call",
      "function_call",
      "function_call_output",
      "function_call_output",
      "message",
      "message",
    ]);
    expect(input[0].encrypted_content).toBe(blob);
    expect(input[3].call_id).toBe(input[1].call_id);
    expect(input[4].call_id).toBe(input[2].call_id);
    expect(input[5]).toMatchObject({ role: "user" });
    expect(input[6]).toEqual(developer);
  });

  test("no real user: keep the note in instructions with no synthetic item", () => {
    const messages = [
      { role: "assistant", content: "Hello" },
      { role: "tool", tool_call_id: "one", content: "result" },
      user("<system-reminder>only a reminder</system-reminder>"),
    ];
    expect(build(messages)).toEqual({
      ...build(messages, "Client instructions."),
      instructions: system,
    });
  });

  test("no exact note at the tail: payload identical with the switch on or off", () => {
    const instructions = [
      "Client instructions.",
      `Quoted: ${note}`,
      `${note}\n\nOther instructions.`,
      42,
    ];
    const enabled = instructions.map((text) => JSON.stringify(build([user("Start")], text)));
    process.env[noteEnv] = "0";
    expect(instructions.map((text) => JSON.stringify(build([user("Start")], text)))).toEqual(
      enabled
    );
  });

  test("serving note stays in instructions in both orders; the body is not mutated", () => {
    for (const texts of [
      ["Client instructions.", serving, note],
      ["Client instructions.", note, serving],
    ]) {
      const blocks = Object.freeze(texts.map((text) => Object.freeze({ type: "text", text })));
      for (const s of [blocks, texts.join("\n\n")]) {
        const body = Object.freeze({ system: s });
        const before = JSON.stringify(body);
        const payload = adapter.buildPayload(body, [user("Start")], []);
        expect(payload.instructions).toBe(`Client instructions.\n\n${serving}`);
        expect(payload.input.at(-1)).toEqual(developer);
        expect(JSON.stringify(body)).toBe(before);
        expect(body.system).toBe(s);
      }
    }
  });

  test("turn-note switch: 0 preserves instructions and input, empty is on", () => {
    const messages = [user("Start")];
    const enabled = JSON.stringify(build(messages));
    process.env[noteEnv] = "0";
    const legacy = { ...build(messages, "Client instructions."), instructions: system };
    expect(JSON.stringify(build(messages))).toBe(JSON.stringify(legacy));
    process.env[noteEnv] = "";
    expect(JSON.stringify(build(messages))).toBe(enabled);
  });

  test("N and N+1 turns share the whole earlier input as an exact prefix", () => {
    const earlier = [user("First"), { role: "assistant", content: "Answer" }, user("Second")];
    const next = [...earlier, { role: "assistant", content: "Another answer" }, user("Third")];
    const a = build(earlier);
    const b = build(next);
    expect(a.instructions).toBe(b.instructions);
    expect(JSON.stringify(b.input.slice(0, a.input.length))).toBe(JSON.stringify(a.input));
    expect(b.input.at(-1)).toEqual(developer);
  });
});

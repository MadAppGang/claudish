import { describe, expect, it } from "bun:test";

import {
  extractToolCallsFromText,
  hasExtractableFunctionTag,
  parseFunctionTagEnvelope,
  validateAndRepairToolCall,
} from "./tool-call-recovery.js";

describe("extractToolCallsFromText tool-name validation", () => {
  it("rejects a swallowed argument value without breaking Qwen-style recovery", () => {
    const malformed =
      '<function=web_search_query_listOpposed["macos security add-generic-password -X hex password flag"]>';

    expect(extractToolCallsFromText(malformed)).toEqual([]);

    const recovered = extractToolCallsFromText('<function=web_search><parameter=query_list>["x"]');
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      name: "web_search",
      arguments: { query_list: '["x"]' },
    });
  });

  it("drops well-shaped unadvertised names only when an allowlist is supplied", () => {
    const text = "<function=Unadvertised><parameter=value>x";

    expect(extractToolCallsFromText(text, ["Read"])).toEqual([]);
    expect(extractToolCallsFromText(text)).toEqual([
      {
        name: "Unadvertised",
        arguments: { value: "x" },
        source: "xml_text",
      },
    ]);
  });

  it("canonicalizes an advertised tool name case-insensitively", () => {
    expect(extractToolCallsFromText("<function=read>", ["Read"])).toEqual([
      {
        name: "Read",
        arguments: {},
        source: "xml_text",
      },
    ]);
  });

  it("rejects tool names longer than 64 characters", () => {
    const tooLong = `A${"a".repeat(64)}`;

    expect(extractToolCallsFromText(`<function=${tooLong}>`)).toEqual([]);
  });

  it("detects exactly the function tags that Pattern 0 can extract", () => {
    const valid = "<function=Read>";
    const invalid = "<function=not a name!>";

    expect(hasExtractableFunctionTag(valid)).toBe(true);
    expect(extractToolCallsFromText(valid)).toHaveLength(1);
    expect(hasExtractableFunctionTag(invalid)).toBe(false);
    expect(extractToolCallsFromText(invalid)).toEqual([]);
  });
});

/**
 * The envelope parser runs BEFORE the loose regex patterns and
 * short-circuits on success, so its strictness is the only thing keeping that
 * safe. Every case below is about what it REFUSES.
 *
 * No case here claims a model emitted anything — these are the parser's own
 * contract. The positive cases are the existing Qwen recovery cases above, which
 * now flow through this path.
 */
describe("parseFunctionTagEnvelope strictness", () => {
  it("refuses text that merely describes the format", () => {
    expect(parseFunctionTagEnvelope("Use the <function=NAME> format to call a tool.")).toBeNull();
    expect(parseFunctionTagEnvelope("I'll use the Read tool to read the file.")).toBeNull();
    expect(parseFunctionTagEnvelope("")).toBeNull();
  });

  it("refuses an envelope with anything in front of it", () => {
    expect(parseFunctionTagEnvelope("Let me read it: <function=Read><parameter=file_path>/a")).toBe(
      null
    );
  });

  it("refuses a name that is not an identifier, exactly as the shape gate does", () => {
    expect(parseFunctionTagEnvelope("<function=not a name!><parameter=x>1")).toBeNull();
  });

  it("parses two blocks as two calls, each with its own parameters", () => {
    expect(
      parseFunctionTagEnvelope(
        "<function=Read><parameter=file_path>/a\n<function=Bash><parameter=command>ls"
      )
    ).toEqual([
      { name: "Read", arguments: { file_path: "/a" }, source: "xml_text" },
      { name: "Bash", arguments: { command: "ls" }, source: "xml_text" },
    ]);
  });

  it("honours explicit closing tags rather than swallowing them into the value", () => {
    expect(
      parseFunctionTagEnvelope("<function=Read><parameter=file_path>/a</parameter></function>")?.[0]
        ?.arguments
    ).toEqual({ file_path: "/a" });
  });

  it("keeps a multi-line value whole", () => {
    expect(
      parseFunctionTagEnvelope("<function=Write><parameter=file_path>/a\n<parameter=content>x\ny")
    ).toEqual([
      { name: "Write", arguments: { file_path: "/a", content: "x\ny" }, source: "xml_text" },
    ]);
  });

  it("still applies the advertised-tool allowlist through the extractor", () => {
    const envelope = "<function=Unadvertised><parameter=value>x";
    expect(parseFunctionTagEnvelope(envelope)).not.toBeNull();
    expect(extractToolCallsFromText(envelope, ["Read"])).toEqual([]);
  });
});

/**
 * The `<tool_call>`-wrapped envelope.
 *
 * Reproduced live against the published 9.5.0 binary through a mock upstream:
 * the wrapped form produced `{"city":"Paris</parameter></function></tool_call>"}`
 * while the identical unwrapped form produced `{"city":"Paris"}`. The failure is
 * silent — the tool runs on the corrupted argument — so every assertion here
 * checks the VALUE, not merely that a call came out.
 */
describe("parseFunctionTagEnvelope with a <tool_call> wrapper", () => {
  it("parses the wrapped form identically to the unwrapped one", () => {
    const wrapped =
      "<tool_call><function=get_weather><parameter=city>Paris</parameter></function></tool_call>";
    const unwrapped = "<function=get_weather><parameter=city>Paris</parameter></function>";
    expect(parseFunctionTagEnvelope(wrapped)).toEqual(parseFunctionTagEnvelope(unwrapped));
    expect(parseFunctionTagEnvelope(wrapped)).toEqual([
      { name: "get_weather", arguments: { city: "Paris" }, source: "xml_text" },
    ]);
  });

  it("never leaves a closing tag inside the last parameter value", () => {
    const calls = extractToolCallsFromText(
      "<tool_call><function=get_weather><parameter=city>Paris</parameter></function></tool_call>",
      ["get_weather"]
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].arguments.city).toBe("Paris");
    expect(JSON.stringify(calls[0].arguments)).not.toContain("</");
  });

  it("handles several wrapped calls in one response", () => {
    expect(
      parseFunctionTagEnvelope(
        "<tool_call><function=Read><parameter=file_path>/a</parameter></function></tool_call>\n" +
          "<tool_call><function=Bash><parameter=command>ls -la</parameter></function></tool_call>"
      )
    ).toEqual([
      { name: "Read", arguments: { file_path: "/a" }, source: "xml_text" },
      { name: "Bash", arguments: { command: "ls -la" }, source: "xml_text" },
    ]);
  });

  it("accepts a wrapper the stream never closed", () => {
    expect(parseFunctionTagEnvelope("<tool_call><function=Read><parameter=file_path>/a")).toEqual([
      { name: "Read", arguments: { file_path: "/a" }, source: "xml_text" },
    ]);
  });

  it("still refuses a wrapped envelope with prose in front of it", () => {
    expect(
      parseFunctionTagEnvelope(
        "Let me check: <tool_call><function=Read><parameter=file_path>/a</parameter></function></tool_call>"
      )
    ).toBeNull();
  });

  it("leaves the JSON-payload <tool_call> shape to the legacy pattern that owns it", () => {
    const json = '<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>';
    expect(parseFunctionTagEnvelope(json)).toBeNull();
    expect(extractToolCallsFromText(json, ["Read"])).toEqual([
      { name: "Read", arguments: { file_path: "/a" }, source: "xml_text" },
    ]);
  });
});

/**
 * One place in the text is one call, however many patterns match it. Each case
 * holds text that at least two patterns match, except where it says otherwise.
 */
describe("extractToolCallsFromText: one place gives one call", () => {
  type Call = [name: string, args: Record<string, unknown>];
  const TOOLS = ["Bash", "Read", "Write", "Agent"];
  const calls = (text: string): Call[] =>
    extractToolCallsFromText(text, TOOLS).map((c) => [c.name, c.arguments]);

  const ls: Call = ["Bash", { command: "ls" }];
  const read: Call = ["Read", { file_path: "/a" }];
  const LS = '{"name":"Bash","arguments":{"command":"ls"}}';
  const READ = '{"name":"Read","arguments":{"file_path":"/a"}}';
  const LS_TOOL_INPUT = '{"tool":"Bash","tool_input":{"command":"ls"}}';
  const LS_TOOL_USE = '{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}';
  const LS_TOOL_CALL = `{"type":"tool_call","id":"t1","tool_call":${LS}}`;
  const tag = (json: string) => `<tool_call>${json}</tool_call>`;
  const fence = (json: string) => `\`\`\`json\n${json}\n\`\`\``;

  const once: [form: string, text: string][] = [
    ["plain JSON (one pattern)", LS],
    ["tool/tool_input JSON (one pattern)", LS_TOOL_INPUT],
    ["a tool_use block (one pattern)", LS_TOOL_USE],
    ["JSON in <tool_call>", tag(LS)],
    ["JSON in <tool_call> after a sentence", `I will look. ${tag(LS)}`],
    ["JSON in a code block", fence(LS)],
    ["a code block in <tool_call>", tag(`\n${fence(LS)}\n`)],
    ["<tool_call> in a code block", fence(tag(LS))],
    ["a tool_use block in <tool_call>", tag(LS_TOOL_USE)],
    ["a tool_use block in a code block", fence(LS_TOOL_USE)],
    ["tool/tool_input JSON in a code block", fence(LS_TOOL_INPUT)],
    ["a tool_call object", `[${LS_TOOL_CALL}]`],
    ["a tool_call object in <tool_call>", tag(LS_TOOL_CALL)],
    ["a tool_call object in a code block", fence(LS_TOOL_CALL)],
  ];
  for (const [form, text] of once) {
    it(`gives one call for ${form}`, () => {
      expect(calls(text)).toEqual([ls]);
    });
  }

  it("keeps two equal calls the model wrote one after the other", () => {
    expect(calls(`${LS}\n${LS}`)).toEqual([ls, ls]);
    expect(calls(`${LS}${LS}`)).toEqual([ls, ls]);
    expect(calls(`${tag(LS)}${tag(LS)}`)).toEqual([ls, ls]);
    expect(calls(`${fence(LS)}\n${fence(LS)}`)).toEqual([ls, ls]);
    expect(calls(fence(`${LS}\n${LS}`))).toEqual([ls, ls]);
  });

  it("returns the calls in the order of the text, whatever pattern reads each", () => {
    expect(calls(`${tag(LS)}\n${tag(READ)}`)).toEqual([ls, read]);
    expect(calls(`${fence(LS)}\n${tag(READ)}`)).toEqual([ls, read]);
    expect(calls(`${LS_TOOL_USE}\n${READ}\n${LS_TOOL_INPUT}`)).toEqual([ls, read, ls]);
  });

  /** The whole object is the call; an object inside its arguments is a value. */
  it("keeps the whole JSON object over a call-shaped object in its arguments", () => {
    for (const inner of [LS, LS_TOOL_INPUT, LS_TOOL_USE, LS_TOOL_CALL]) {
      const json = `{"type":"function","name":"Agent","arguments":{"step":${inner}}}`;
      const agent: Call = ["Agent", { step: JSON.parse(inner) }];
      expect(calls(tag(json))).toEqual([agent]);
      expect(calls(fence(json))).toEqual([agent]);
    }
  });

  /** A JSON string is a value too, also when it holds another form of a call. */
  it("keeps the JSON call over a tag or a sentence inside one of its strings", () => {
    for (const content of [
      "<function=Bash><parameter=command>ls</parameter></function>",
      "<function=Bash><parameter=command>ls",
      "I'll use the Bash tool with command=ls",
    ]) {
      const args = JSON.stringify({ content });
      const write: Call = ["Write", { content }];
      for (const json of [
        `{"name":"Write","arguments":${args}}`,
        `{"tool":"Write","tool_input":${args}}`,
        `{"type":"tool_use","id":"t1","name":"Write","input":${args}}`,
        `{"type":"tool_call","id":"t1","tool_call":{"name":"Write","arguments":${args}}}`,
      ]) {
        expect(calls(`${json}\n${READ}`)).toEqual([write, read]);
      }
      const json = `{"name":"Write","arguments":${args}}`;
      expect(calls(tag(json))).toEqual([write]);
      expect(calls(fence(json))).toEqual([write]);
    }
  });

  it("keeps the function tag over a call inside a parameter value", () => {
    for (const value of [
      LS,
      LS_TOOL_INPUT,
      LS_TOOL_USE,
      LS_TOOL_CALL,
      tag(LS),
      fence(LS),
      "I'll use the Bash tool with command=ls",
    ]) {
      const text = `Saving. <function=Write><parameter=file_path>/a</parameter><parameter=content>${value}</parameter></function>`;
      expect(calls(text).map(([name]) => name)).toEqual(["Write"]);
    }
  });

  it("keeps a call that follows a closed function tag", () => {
    const block = "<function=Bash><parameter=command>ls</parameter></function>";
    for (const text of [
      `${block}\n${READ}`,
      `<tool_call>${block}</tool_call>\n${tag(READ)}`,
      `<tool_call><function=Bash><parameter=command>ls</tool_call>\n${tag(READ)}`,
      `<function=Bash></function>\n${READ}`,
    ]) {
      expect(calls(text).map(([name]) => name)).toEqual(["Bash", "Read"]);
    }
  });

  it("keeps the JSON call over a function tag that has no parameter around it", () => {
    expect(calls(`<function=Bash>${LS}</function>`)).toEqual([ls]);
    expect(calls(`<function=Bash>\n${LS}`)).toEqual([ls]);
  });

  it("does not run an advertised call that is a part of a call to an unadvertised tool", () => {
    expect(calls(`The form: <function=example><parameter=p>v\n${LS}`)).toEqual([]);
    expect(calls(tag(`{"type":"x","name":"nope","arguments":{"step":${LS}}}`))).toEqual([]);
  });
});

/** Text that names a tool describes it, or warns against it. Only a tag or JSON calls it. */
describe("extractToolCallsFromText: a sentence is never a call", () => {
  const TOOLS = ["Bash", "Read"];
  const REBOOT = "Do not use the Bash tool with command=reboot because it is dangerous.";
  const sentences = [
    REBOOT,
    "I'll use the Read tool with file_path=/a",
    "Let me use the Bash tool to run command=ls",
    "use the Bash tool to a=1 and I'll use the Read tool with file_path=/a",
  ];
  for (const sentence of sentences) {
    it(`reads no call from: ${sentence}`, () => {
      expect(extractToolCallsFromText(sentence, TOOLS)).toEqual([]);
      expect(extractToolCallsFromText(sentence, [])).toEqual([]);
      expect(extractToolCallsFromText(sentence)).toEqual([]);
    });
  }

  const LS = '{"name":"Bash","arguments":{"command":"ls"}}';
  const realCalls: [form: string, text: string, gaps: string[]][] = [
    ["JSON", LS, ["\n"]],
    ["JSON in <tool_call>", `<tool_call>${LS}</tool_call>`, [" ", "\n"]],
    ["JSON in a code block", `\`\`\`json\n${LS}\n\`\`\``, ["\n"]],
    ["a function tag", "<function=Bash><parameter=command>ls", ["\n"]],
  ];
  for (const [form, call, gaps] of realCalls) {
    it(`reads only the real call after a sentence: ${form}`, () => {
      for (const sentence of sentences) {
        for (const gap of gaps) {
          const found = extractToolCallsFromText(`${sentence}${gap}${call}`, TOOLS);
          expect(found.map((c) => [c.name, c.arguments])).toEqual([["Bash", { command: "ls" }]]);
        }
      }
    });
  }

  it("does not fill broken structured arguments from a sentence", () => {
    const bash = {
      name: "Bash",
      input_schema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    };
    expect(validateAndRepairToolCall("Bash", '{"command":', [bash], REBOOT)).toEqual({
      valid: false,
      args: {},
      repaired: false,
      missingParams: ["command"],
    });
    // The same fallback still reads a call that stands in the text as JSON.
    expect(validateAndRepairToolCall("Bash", '{"command":', [bash], LS)).toMatchObject({
      valid: true,
      args: { command: "ls" },
    });
  });
});

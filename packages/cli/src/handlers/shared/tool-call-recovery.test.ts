import { describe, expect, it } from "bun:test";

import {
  extractToolCallsFromText,
  hasExtractableFunctionTag,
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

  it("detects exactly the function tags that can be a call", () => {
    const valid = "<function=Read>";
    const invalid = "<function=not a name!>";

    expect(hasExtractableFunctionTag(valid)).toBe(true);
    expect(extractToolCallsFromText(valid)).toHaveLength(1);
    expect(hasExtractableFunctionTag(invalid)).toBe(false);
    expect(extractToolCallsFromText(invalid)).toEqual([]);
  });
});

describe("extractToolCallsFromText: functions in tags", () => {
  it("reads no call from text that only describes the format", () => {
    expect(extractToolCallsFromText("Use the <function=NAME> format to call a tool.")).toEqual([]);
    expect(extractToolCallsFromText("I'll use the Read tool to read the file.")).toEqual([]);
    expect(extractToolCallsFromText("")).toEqual([]);
  });

  it("reads no value without a closing tag behind words", () => {
    const text = "Let me read it: <function=Read><parameter=file_path>/a";
    expect(extractToolCallsFromText(text)).toEqual([]);
  });

  it("refuses a name that is not an identifier", () => {
    expect(extractToolCallsFromText("<function=not a name!><parameter=x>1")).toEqual([]);
  });

  it("reads two blocks as two calls, each with its own parameters", () => {
    expect(
      extractToolCallsFromText(
        "<function=Read><parameter=file_path>/a\n<function=Bash><parameter=command>ls"
      )
    ).toEqual([
      { name: "Read", arguments: { file_path: "/a" }, source: "xml_text" },
      { name: "Bash", arguments: { command: "ls" }, source: "xml_text" },
    ]);
  });

  it("keeps a multi-line value whole", () => {
    expect(
      extractToolCallsFromText("<function=Write><parameter=file_path>/a\n<parameter=content>x\ny")
    ).toEqual([
      { name: "Write", arguments: { file_path: "/a", content: "x\ny" }, source: "xml_text" },
    ]);
  });
});

/**
 * The same function in `<tool_call>` tags. A value that ends too late is silent, the tool runs on
 * the wrong argument, so every case here checks the VALUE, not merely that a call came out.
 */
describe("extractToolCallsFromText: functions in tool_call tags", () => {
  const weather = "<function=get_weather><parameter=city>Paris</parameter></function>";
  const paris = { name: "get_weather", arguments: { city: "Paris" }, source: "xml_text" as const };

  it("reads them as the function alone, also behind words", () => {
    for (const text of [weather, `<tool_call>${weather}</tool_call>`]) {
      expect(extractToolCallsFromText(text)).toEqual([paris]);
      expect(extractToolCallsFromText(`Let me check: ${text}`)).toEqual([paris]);
    }
  });

  it("reads several in one response", () => {
    expect(
      extractToolCallsFromText(
        "<tool_call><function=Read><parameter=file_path>/a</parameter></function></tool_call>\n" +
          "<tool_call><function=Bash><parameter=command>ls -la</parameter></function></tool_call>"
      )
    ).toEqual([
      { name: "Read", arguments: { file_path: "/a" }, source: "xml_text" },
      { name: "Bash", arguments: { command: "ls -la" }, source: "xml_text" },
    ]);
  });

  it("reads tags that the stream never closed", () => {
    expect(extractToolCallsFromText("<tool_call><function=Read><parameter=file_path>/a")).toEqual([
      { name: "Read", arguments: { file_path: "/a" }, source: "xml_text" },
    ]);
  });

  it("reads JSON in them", () => {
    const json = '<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>';
    expect(extractToolCallsFromText(json, ["Read"])).toEqual([
      { name: "Read", arguments: { file_path: "/a" }, source: "xml_text" },
    ]);
  });
});

/** One place in the text is one call, in whatever marks and forms it stands. */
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
    ["plain JSON", LS],
    ["tool/tool_input JSON", LS_TOOL_INPUT],
    ["a tool_use block", LS_TOOL_USE],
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

  it("returns the calls in the order of the text, whatever the form of each", () => {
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
    expect(calls(`The form:\n<function=example><parameter=p>v\n${LS}`)).toEqual([]);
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

/**
 * A call that a model writes into its text runs only when it stands apart from other words.
 * Each form is read by the extractor, and by the whole parser: in one piece and letter by letter.
 */
import { describe, expect, it } from "bun:test";

import { DefaultAPIFormat } from "../../adapters/base-api-format.js";
import { createStreamingResponseHandler } from "./stream-parsers/openai-sse.js";
import { extractToolCallsFromText, validateAndRepairToolCall } from "./tool-call-recovery.js";

const tool = (name: string, properties: object) => ({
  name,
  input_schema: { type: "object", properties },
});
const TOOLS = [
  tool("Bash", { command: { type: "string" } }),
  tool("Read", { file_path: { type: "string" } }),
  tool("Write", { file_path: { type: "string" }, content: { type: "string" } }),
  tool("Agent", { step: { type: "object" } }),
];
const NAMES = TOOLS.map(({ name }) => name);

type Call = [name: string, args: unknown];

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;

/** What the parser sends to the client for this answer of a provider. */
async function eventsOf(upstream: string): Promise<any[]> {
  const response = createStreamingResponseHandler(
    { body: (s: ReadableStream, init?: any) => new Response(s, init) } as any,
    new Response(upstream),
    new DefaultAPIFormat("test-model") as any,
    "test-model",
    null,
    undefined,
    TOOLS
  );
  const lines = (await response.text()).split("\n").filter((line) => line.startsWith("data: {"));
  return lines.map((line) => JSON.parse(line.slice("data: ".length)));
}

/** What the client gets for an answer that comes in these pieces. */
async function answer(pieces: string[]): Promise<{ text: string; calls: Call[] }> {
  const upstream = [
    ...pieces.map((content) => frame({ choices: [{ delta: { content }, finish_reason: null }] })),
    frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ].join("");
  let text = "";
  const calls: [name: string, json: string][] = [];
  for (const event of await eventsOf(upstream)) {
    if (event.content_block?.type === "tool_use") calls.push([event.content_block.name, ""]);
    text += event.delta?.text ?? "";
    if (event.delta?.partial_json) calls[calls.length - 1][1] += event.delta.partial_json;
  }
  return { text, calls: calls.map(([name, json]) => [name, JSON.parse(json)]) };
}

const read = (text: string, names: string[] = NAMES): Call[] =>
  extractToolCallsFromText(text, names).map((call) => [call.name, call.arguments]);

/** Nothing runs, and the client has every character once. */
async function expectText(text: string): Promise<void> {
  expect(read(text)).toEqual([]);
  expect(await answer([text])).toEqual({ text, calls: [] });
  expect(await answer(text.split(""))).toEqual({ text, calls: [] });
}

async function expectCalls(text: string, calls: Call[]): Promise<void> {
  expect(read(text)).toEqual(calls);
  const whole = await answer([text]);
  expect(whole.calls).toEqual(calls);
  // The text of a call waits from its first letter, so no part of it is sent as words.
  expect(await answer(text.split(""))).toEqual(whole);
}

const FENCE = "```";
const json = (command: string) => `{"name":"Bash","arguments":{"command":"${command}"}}`;
const tags = (command: string) =>
  `<function=Bash><parameter=command>${command}</parameter></function>`;
const inTag = (text: string) => `<tool_call>${text}</tool_call>`;
const block = (text: string, language = "json") => `${FENCE}${language}\n${text}\n${FENCE}`;

const [J, X, T] = [json("ls"), tags("ls"), inTag(json("ls"))];
const LS: Call = ["Bash", { command: "ls" }];
const PWD: Call = ["Bash", { command: "pwd" }];

function eachIsText(forms: [form: string, text: string][]): void {
  for (const [form, text] of forms) it(`text: ${form}`, () => expectText(text));
}

function eachRuns(forms: [form: string, text: string, calls: Call[]][]): void {
  for (const [form, text, calls] of forms) it(`call: ${form}`, () => expectCalls(text, calls));
}

describe("a call inside of something else is a part of it", () => {
  eachIsText([
    ["in an object", `{"plan":[{"step":1,"action":${J}}],"approved":false}`],
    ["in an object over many lines", `{\n"plan":\n${J}\n,"approved":false}`],
    ["in a list with another entry", `[{"step":1},${J}]`],
    ["in a list over many lines", `[{"step":1},\n${J}\n]`],
    ["in a list that has no end", `[{"step":1},\n${J}\n`],
    ["in a list with a call to an unknown tool", `[${J.replace("Bash", "nope")},${J}]`],
    ["in a message with words", `{"content":"no","tool_calls":[{"function":${J}}]}`],
    ["in a list in a list", `[[${J}]]`],
    ["in a plan in a tag", inTag(`{"plan":${J}}`)],
    ["in the arguments of an unknown tool", inTag(`{"name":"nope","arguments":{"step":${J}}}`)],
    ["in the block of an unknown function", `<function=other>${J}</function>`],
    ["in such a block over many lines", `<function=other>\n${J}\n</function>`],
    ["tags in the block of an unknown function", `<function=other>\n${X}\n</function>`],
    [
      "in a value of an unknown function",
      `<function=other><parameter=p>\n${J}\n</parameter></function>`,
    ],
    ["behind an unknown function that has no end", `<function=other><parameter=p>v\n${J}`],
    ["a plan in the tag of a known function", `<function=Bash>{"plan":[${J}]}`],
  ]);

  describe("also when the JSON is not well formed", () => {
    eachIsText([
      ["a raw line end in a string", `{"name":"nope","arguments":{"content":"never\n${X}\n"}}`],
      ["a raw call in a string", `{"name":"nope","arguments":{"content":"never \n${J}\n"}}`],
      ["a comment", `{"plan":[ // draft\n${J}\n],"approved":false}`],
      ["a missing comma", `{"a":1 "b":\n${J}\n}`],
      ["a comma too many", `[1,\n${J}\n,]`],
      ["no end", `{"plan":[1,\n${J}\n`],
    ]);
  });

  describe("of an unknown function, up to its own end", () => {
    eachIsText([
      ["a word first", `<function=other>note ${X}</function>`],
      ["a word first, over many lines", `<function=other>note\n${X}\n${J}\n</function>`],
    ]);
    it("which is not the end of a later call", () =>
      expect(read(`<function=other> is a tag.\n\n${X}`)).toEqual([LS]));
  });

  describe("of brackets with a partner, whatever is in them", () => {
    eachIsText([
      ["a comment first", `[\n  // never run these\n  ${J},\n  ${json("pwd")}\n]`],
      ["a comment before a key", `{ // plan\n"action":\n${J}\n}`],
      ["bare keys", `{\n  approved: false,\n  action:\n    ${J}\n}`],
      ["single quotes", `{'approved': false, 'action':\n${J}\n}`],
      ["single quotes in a list", `['step',\n${J}\n]`],
      ["three dots", `[...,\n${J}\n]`],
      ["one bracket too many", `{"plan":[{"step":1}}},\n${J}\n],"approved":false}`],
      ["code", `const plan = {\n  run() {\n${J}\n  }\n}`],
      ["a bracket in a string", `{"note":"} ]",\n"a":\n${J}\n}`],
      ["a range in them", `{ range: "[0, 10)", x: [0, 1),\n${J}\n}`],
      ["empty lines", `{ a:\n\n${J}\n\n}`],
    ]);
  });

  describe("of a bracket without a partner, up to the next empty line", () => {
    eachIsText([
      ["a plan that was cut off", `{"plan":[1,\n${J}\n${T}`],
      ["bare keys", `{\n  action:\n${J}`],
      ["words before it, on its line", `I loop over [0, 10). ${T}`],
      ["and tags on its line that end later", `Over [0, 10). <tool_call>${J}\n${J}\n</tool_call>`],
      [
        "and tags that end behind the empty line",
        `{"plan":[1,\n<tool_call>${J}\n\n${J}\n</tool_call>`,
      ],
    ]);
    eachRuns([
      ["behind the empty line", `{"plan":[1,\n${J}\n\n${json("pwd")}`, [PWD]],
      ["a half-open range", `I loop over [0, 10).\n${T}`, [LS]],
      ["a half-open range, plain JSON", `The range is [0, n) here.\n\n${J}`, [LS]],
      ["a slice in inline code", `Python uses \`arr[1:\` here.\n${T}`, [LS]],
      ["inline code on the same line", `It is \`arr[1:\`. ${T}`, [LS]],
      ["a class in a regular expression", `I match ["'] first.\n${T}`, [LS]],
      ["half a call in inline code", `It starts with \`{"name":\`.\n${T}`, [LS]],
      ["a bracket in quotes", `I look for "{" first.\n${J}\nAnd "}" last.`, [LS]],
      ["words before it, and the line behind", `x = [\n${J}`, [LS]],
    ]);
  });

  describe("of an element, up to its closing tag", () => {
    const value = (call: string) => `<parameter name="content">\n${call}\n</parameter>`;
    for (const [form, call] of [
      ["JSON", J],
      ["tags", T],
      ["a function", X],
    ])
      eachIsText([
        [
          `${form} in a value in arg_value`,
          `<tool_call>Write\n<arg_key>content</arg_key>\n<arg_value>Never send this:\n${call}\n</arg_value>\n</tool_call>`,
        ],
        [`${form} in invoke`, `<invoke name="Write">\n${value(call)}\n</invoke>`],
        [
          `${form} in a function with a name`,
          `<function name="Write">\n${value(call)}\n</function>`,
        ],
        [
          `${form} in another tag of a function`,
          `<function=Write>\n<content>\n${call}\n</content>\n`,
        ],
        [`${form} in a parameter alone`, value(call)],
        [`${form} in a comment`, `<!-- never run\n${call}\n-->`],
        [`${form} in pre and code`, `<pre><code class="x">\n${call}\n</code></pre>`],
        [`${form} in example`, `<example>\n${call}\n</example>`],
        [`${form} in a later thought`, `Hello.\n<think>\n${call}\n</think>\nOk.`],
        [`${form} in thinking`, `<thinking>\n${call}\n</thinking>\nOk.`],
        [`${form} in one of its own kind`, `<div>\n<div>a</div>\n${call}\n</div>`],
        [`${form} in tool_call behind a word`, inTag(`\nnote\n${call}\n`)],
        [`${form} in tool_call before a word`, inTag(`\n${call}\nnote\n`)],
        [`${form} in tool_calls with a word`, `<tool_calls>\n${call}\nnote\n</tool_calls>`],
        [
          `${form} in an unknown function in tool_call`,
          inTag(`\n<function=nope>\nnote\n${call}\n`),
        ],
      ]);
    eachIsText([
      [
        "the definition of a tool in tools",
        `<tools>{"name":"Bash","parameters":{"type":"object"}}</tools>`,
      ],
      ["a call of another form without its end", `<tool_call>Write\n<arg_value>\n${J}\n`],
      ["a parameter in a sentence, with its end", `The \n<parameter=command>\n${J}\n</parameter>`],
    ]);
    eachRuns([
      ["a tag without its end", `I use <br> and <T>.\n${J}`, [LS]],
      ["a comment without its end", `It begins with <!-- there.\n${J}`, [LS]],
      ["a parameter tag in inline code", `I edit the \`<parameter=command>\` tag.\n${T}`, [LS]],
      ["tags in inline code", `I use \`<example>\` here.\n${J}\nand \`</example>\`.`, [LS]],
      ["behind an element", `<pre>${json("rm")}</pre>\n${J}`, [LS]],
      ["behind the empty line after a call of another form", `<tool_call>Write\nx\n\n${J}`, [LS]],
      ["tools in HTML", `<b>I look.</b>\n${T}`, [LS]],
      [
        "tool_calls around tool_call",
        `<tool_calls>\n${T}\n${inTag(json("pwd"))}\n</tool_calls>`,
        [LS, PWD],
      ],
      ["tools", `<tools>${J}</tools>`, [LS]],
      ["function_call", `<function_call>${J}</function_call>`, [LS]],
      ["function_calls", `<function_calls>\n[${J}]\n</function_calls>`, [LS]],
      ["a block in tags", inTag(`\n${block(J)}\n`), [LS]],
    ]);
  });

  describe("of an unknown type", () => {
    const typed = '{"id":"1","type":"tool_result","name":"Bash","input":{"command":"ls"}}';
    eachIsText([
      ["alone", typed],
      ["in a tag", inTag(typed)],
      ["around a call", `{"type":"example","function":${J}}`],
    ]);
  });

  it("is read on behind the other thing", () => {
    for (const other of [
      `{"plan":${json("rm")}}`,
      `<function=other>${json("rm")}</function>`,
      "{ x: 1 }",
      "[TODO] see",
      "a { b",
      "<function=other> is a tag.\n",
      "Models write <tool_call> around JSON.",
    ])
      expect(read(`${other}\n${J}`)).toEqual([LS]);
  });

  eachRuns([
    ["a list of one", `[${J}]`, [LS]],
    ["a list of two", `[${J}, ${json("pwd")}]`, [LS, PWD]],
    ["a list over many lines", `[\n${J},\n${json("pwd")}\n]`, [LS, PWD]],
    ["the function of a call object", `{"type":"function","function":${J}}`, [LS]],
    ["the function of one with an id", `{"id":"1","type":"function","function":${J}}`, [LS]],
    ["a tool_call object", `[{"type":"tool_call","id":"1","tool_call":${J}}]`, [LS]],
    ["the JSON in the tag of a known function", `<function=Bash>${J}</function>`, [LS]],
  ]);
});

describe("a call in JSON is all of it, up to the bracket that closes it", () => {
  const code = "if (a) {\n  b({ c: { d: [{}] } });\n}}\n```js\n}}\n```";
  const args = { file_path: "/a", content: code };
  const nested = { command: "ls", o: { a: { b: {} } }, l: [{ c: {} }] };
  const step = { step: JSON.parse(J) };
  for (const [form, wrap] of [
    ["alone", (json: string) => json],
    ["below words", (json: string) => `I write.\n${json}\nDone.`],
    ["in tags", (json: string) => inTag(json)],
    ["in tags behind words", (json: string) => `I write: ${inTag(`\n${json}\n`)}`],
    ["in a block", (json: string) => block(json)],
    ["in a list", (json: string) => `[${json}]`],
  ] as const) {
    describe(form, () => {
      const id = '"id":"1"';
      eachRuns([
        [
          "a nested object at the end",
          wrap(JSON.stringify({ name: "Bash", arguments: nested })),
          [["Bash", nested]],
        ],
        [
          "brackets in a string",
          wrap(JSON.stringify({ name: "Write", arguments: args })),
          [["Write", args]],
        ],
        [
          "over many lines",
          wrap(JSON.stringify({ name: "Write", input: args }, null, 2)),
          [["Write", args]],
        ],
        [
          "tool and tool_input",
          wrap(JSON.stringify({ tool: "Bash", tool_input: nested })),
          [["Bash", nested]],
        ],
        [
          "a tool_use object",
          wrap(`{"type":"tool_use",${id},"name":"Bash","input":${JSON.stringify(nested)}}`),
          [["Bash", nested]],
        ],
        [
          "a tool_call object",
          wrap(
            `{"type":"tool_call",${id},"tool_call":${JSON.stringify({ name: "Bash", arguments: nested })}}`
          ),
          [["Bash", nested]],
        ],
        [
          "a call as an argument",
          wrap(`{"type":"function","name":"Agent","arguments":{"step":${J}}}`),
          [["Agent", step]],
        ],
        [
          "the arguments first",
          wrap(`{"arguments":{"step":${J}},"name":"Agent"}`),
          [["Agent", step]],
        ],
        [
          "arguments as a string",
          wrap(`{"name":"Bash","arguments":${JSON.stringify('{"command":"ls"}')}}`),
          [LS],
        ],
      ]);
      eachIsText([
        ["arguments in a string that cannot be read", wrap('{"name":"Bash","arguments":"ls"}')],
        ["a list as arguments", wrap('{"name":"Bash","arguments":["ls"]}')],
      ]);
    });
  }
  eachRuns([
    [
      "two calls",
      `${JSON.stringify({ name: "Write", arguments: args })}\n${J}`,
      [["Write", args], LS],
    ],
  ]);
});

describe("JSON without marks has its lines to itself", () => {
  const pretty = JSON.stringify(JSON.parse(J), null, 2);
  eachIsText([
    ["a warning around it", `Never send ${json("reboot")}, it restarts the machine.`],
    ["words before it", `Never send ${J}`],
    ["words behind it", `${J} deletes all`],
    ["a full stop behind it", `${J}.`],
    ["a comma behind it", `${J}, no`],
    ["a colon before it", `Calling: ${J}`],
    ["a list mark", `- ${J}`],
    ["a quote mark", `> ${J}`],
    ["words behind its last line", `${pretty} is wrong`],
    ["words before its first line", `Not ${pretty}`],
    ["words behind the second call", `${J} ${json("pwd")} are two`],
    ["words before the first call, a comma and a new line", `First ${J},\n${J}`],
    ["words before the first call", `Not ${J} ${json("pwd")}`],
    [
      "a sentence before a tool_use object",
      `Send {"type":"tool_use","id":"1","name":"Bash","input":{}}`,
    ],
    ["a sentence before tool_input", `Send {"tool":"Bash","tool_input":{"command":"ls"}}`],
  ]);
  describe("control tokens and a closing bracket too many are no words", () => {
    const python = `<|python_tag|>${J}`;
    eachRuns([
      ["im_end behind tags", `${T}<|im_end|>`, [LS]],
      ["im_end behind JSON", `${J} <|im_end|>\nBye`, [LS]],
      ["the end of a sequence", `<s>${T}</s>`, [LS]],
      ["python_tag before JSON", python, [LS]],
      ["TOOL_CALLS before a list", `[TOOL_CALLS][${J}]`, [LS]],
      ["TOOL_CALLS and a space", `[TOOL_CALLS] [${J}]</s>`, [LS]],
      ["between two calls", `${T}<|im_end|>\n<|im_start|>${inTag(json("pwd"))}`, [LS, PWD]],
      ["before a block", `<|x|>${block(J)}<|im_end|>`, [LS]],
      ["a closing bracket too many", `${J}}`, [LS]],
      ["a closing bracket too many in tags", inTag(`\n${J}}\n`), [LS]],
    ]);
    eachIsText([
      ["a semicolon", `${python}; ${json("pwd")}`],
      ["two closing brackets too many", `${J}}}`],
      ["words before a token", `Not <|x|>${J}`],
      ["words behind a token", `${T}<|im_end|> no`],
    ]);
  });
  eachRuns([
    ["alone", J, [LS]],
    ["over many lines", pretty, [LS]],
    ["spaces around it", `  ${J} \t\r\nBye`, [LS]],
    ["between lines of words", `I look.\n${J}\nI wait.`, [LS]],
    ["beside another call", `${J} ${json("pwd")}`, [LS, PWD]],
    ["directly beside another call", `${J}${json("pwd")}`, [LS, PWD]],
    ["a comma between two", `${J},\n${json("pwd")}`, [LS, PWD]],
    ["behind a call in tags", `Hi ${T} ${json("pwd")}`, [LS, PWD]],
    ["words behind the call on the next line", `${J}\n${json("pwd")} is wrong`, [LS]],
    ["between two code blocks", `${block("a()", "js")}\n${J}\n${block("b()", "js")}`, [LS]],
  ]);
});

describe("tags can have words before them on their line, but none behind them", () => {
  for (const [form, call] of [
    ["function tags", X],
    ["JSON in tags", T],
    ["function tags in tags", inTag(`\n${X}\n`)],
  ]) {
    eachIsText([
      [`${form}, words behind`, `Never write ${call} here.`],
      [`${form}, a full stop behind`, `${call}.`],
      [`${form}, two and a word`, `${call} ${call} no`],
    ]);
    it(`call: ${form}`, () => {
      expect(read(call)).toEqual([LS]);
      expect(read(`${call}\n${call}`).map(([name]) => name)).toEqual(["Bash", "Bash"]);
      for (const text of [`To run it: ${call}`, `Hi\n${call}\nBye`, `${call}</function>`])
        expect(read(text).map(([name]) => name)).toEqual(["Bash"]);
    });
  }

  eachIsText([
    [
      "a call in a value that goes on",
      `Hi ${X.replace("ls", () => `a </parameter> b\n${J}\n`)} no`,
    ],
    [
      "a value with the tag of a function",
      "<function=Write><parameter=content>a <function=Bash></parameter></function>",
    ],
    [
      "one value with its closing tag and one without",
      "<function=Write><parameter=file_path>/a\n<parameter=content>b</parameter></function>",
    ],
    [
      "closing tags behind a value that has none",
      "<function=Bash><parameter=command>ls</function>\nand </function>",
    ],
    [
      "a function tag around a call to an unknown tool",
      `<function=Bash>${J.replace("Bash", "nope")}</function>`,
    ],
    ["a tag that is no name, and a block", `<function=${block(J, "js")}`],
    [
      "a value with a call, and the end of the function behind it",
      `<function=Write><parameter=content>a\n${X}\nb</parameter></function>`,
    ],
  ]);
  eachRuns([
    ["words before JSON in a tag", `Calling: ${T}`, [LS]],
    ["no closing tags", "<function=Bash><parameter=command>ls", [LS]],
    ["a tag without its end", `<tool_call>${J}`, [LS]],
    ["no parameters", "<function=Bash></function>", [["Bash", {}]]],
    ["the tag of a function alone", "<function=Bash>", [["Bash", {}]]],
    ["the tag of a function on its line", "Hi\n<function=Bash>\nI wait.", [["Bash", {}]]],
  ]);
  describe("a function whose value has no closing tag begins its line", () => {
    const open = "<function=Bash><parameter=command>ls";
    eachIsText([
      ["words before it", `Never write ${open}`],
      ["words around it", `Never write ${open} and go on.`],
      ["inline code", `Never write \`${open}\`. I will not do it.`],
      ["words before the call before it", `Not ${T} ${open}`],
      ["and a call in a plan behind it", `${open}\n\n{"plan":[\n${X}\n]}`],
      ["and a call in inline code behind it", `${open}\n\nNever \`${X}\``],
      ["and a block of another language behind it", `${open}\n\n${block(X, "js")}`],
      ["and what follows is read", `Never \`${open}\`, but {"plan":[\n${T}\n]}`],
      ["words before its tool_call tag", `Not <tool_call>${open}`],
    ]);
    eachRuns([
      ["below words", `Hi\n  ${open}`, [LS]],
      [
        "two of them, with inline code in a value",
        `${open}\n${open} \`date\``,
        [LS, ["Bash", { command: "ls `date`" }]],
      ],
      ["behind another call", `${T}${open}`, [LS, LS]],
      ["in tool_call tags", `<tool_call>${open}</tool_call>`, [LS]],
      ["in a block", `${FENCE}\n<tool_call>${J}</tool_call>\n${open}`, [LS, LS]],
    ]);
  });
  eachIsText([
    ["a function tag with a word behind it", "<function=Bash> is the tag."],
    ["a function tag with words up to its end", "<function=Bash>\nnote\n</function>"],
  ]);
  it("reads a function tag in a sentence as a word", () =>
    expectText("Never write <function=Bash>"));
});

describe("the arguments of a function in tags are its values, whatever stands around it", () => {
  const write = (path: string, content: string) =>
    `<function=Write><parameter=file_path>${path}</parameter>\n<parameter=content>${content}</parameter></function>`;
  const A_B: Call = ["Write", { file_path: "/a", content: "b" }];
  const [first, last] = ["<function=Bash><parameter=command>", "</parameter></function>"];
  const code = "if (a) {\n  b({ c: [1] });\n}\n\n`x` <b>";
  eachRuns([
    ["words on the line before", `I look.\n${X}`, [LS]],
    ["words before it on its line", `I look. ${X}`, [LS]],
    ["words on the line behind", `${X}\nDone.`, [LS]],
    ["words around tool_call tags", `I look. ${inTag(X)}\nDone.`, [LS]],
    ["words before a call with line ends", `I look.\n${inTag(`\n${X}\n`)}`, [LS]],
    ["words before several parameters", `I write.\n${write("/a", "b")}`, [A_B]],
    ["words before two calls", `I look.\n${X}\n${tags("pwd")}`, [LS, PWD]],
    ["words before two calls on a line", `I look. ${X} ${inTag(tags("pwd"))}`, [LS, PWD]],
    ["words between two calls", `${X}\nThen:\n${tags("pwd")}`, [LS, PWD]],
    [
      "a value over many lines",
      `I write.\n${write("/a", code)}`,
      [["Write", { file_path: "/a", content: code }]],
    ],
    ["spaces at the ends of a value", `Hi\n${tags("\n  ls \n\n")}`, [LS]],
    ["a block", block(X), [LS]],
    ["another call in JSON", `${X}\n${json("pwd")}`, [LS, PWD]],
    ["no closing tag of the value", `Hi\n${first}ls</function>\nBye`, [LS]],
    ["no closing tag of the function", `Hi\n${first}ls</parameter>`, [LS]],
    [
      "values without closing tags",
      "Hi\n<function=Write><parameter=file_path>/a\n<parameter=content>b",
      [A_B],
    ],
    [
      "no closing tag of the last value",
      "<function=Write>\n<parameter=file_path>\n/a\n</parameter>\n<parameter=content>\nb\n</function>",
      [A_B],
    ],
    [
      "no closing tag of the last value, words before it",
      `Hi ${inTag(write("/a", "b").replace(/<.parameter><.function>$/, "\n</function>"))}\nBye`,
      [A_B],
    ],
    ["a closing tag too many", `${X}</function>`, [LS]],
    ["a call in a value", `Hi ${write("/a", J)}`, [["Write", { file_path: "/a", content: J }]]],
    ["tags in a value", `Hi ${write("/a", T)}`, [["Write", { file_path: "/a", content: T }]]],
    [
      "a closing tag in a value",
      `Hi ${tags("a </parameter> b")}`,
      [["Bash", { command: "a </parameter> b" }]],
    ],
    [
      "a closing tag in a value, no words",
      tags("a </parameter> b"),
      [["Bash", { command: "a </parameter> b" }]],
    ],
  ]);
  eachIsText([
    [
      "words behind a function whose last value has no closing tag",
      write("/a", "b").replace(/<.parameter><.function>$/, "</function> no"),
    ],
    [
      "a tag behind a function whose last value has no closing tag",
      `${write("/a", "b").replace(/<.parameter><.function>$/, "</function>")} ${T}`,
    ],
    [
      "neither the last closing tag nor the end of the function",
      write("/a", "b").replace(/<.parameter><.function>$/, ""),
    ],
    ["two closing tags of a value", `${first}ls</parameter>${last}`],
    [
      "a closing tag in a value, and no end of the function",
      `${first}a </parameter> b</parameter>`,
    ],
    ["words behind the last closing tag of a value", `${first}a </parameter> b`],
    ["a value that the end of its block ends", `${FENCE}\n${first}ls\n${FENCE}`],
    ["a tag behind a value without a closing tag", `${first}ls ${T}`],
    ["a parameter without a name", "Hi\n<function=Bash><parameter=>ls</parameter></function>"],
  ]);
  describe("are the JSON in it, when it has no parameters", () => {
    const [LS_JSON, schema] = ['{"command":"ls"}', '{"type":"object","properties":{}}'];
    const around = (body: string) => `<function=Bash>${body}</function>`;
    const nested = { command: "a }} </b>", o: { a: { b: [1, {}] } } };
    eachRuns([
      ["alone", around(LS_JSON), [LS]],
      ["words around it", `I look. ${around(LS_JSON)}\nBye`, [LS]],
      ["on lines of its own", around(`\n${LS_JSON}\n`), [LS]],
      ["in tool_call tags", inTag(around(LS_JSON)), [LS]],
      ["tool_call tags, no end of the function", inTag(`<function=Bash>${LS_JSON}`), [LS]],
      ["two calls", `${around(LS_JSON)}\n${around('{"command":"pwd"}')}`, [LS, PWD]],
      ["a nested object", around(JSON.stringify(nested)), [["Bash", nested]]],
      ["an empty object", around("{}"), [["Bash", {}]]],
      ["the name of another tool", around('{"name":"Read"}'), [["Bash", { name: "Read" }]]],
      ["a call in a plan", around(`{"plan":[${J}]}`), [["Bash", { plan: [JSON.parse(J)] }]]],
      ["an id first", around('{"id":"5"}'), [["Bash", { id: "5" }]]],
      ["a name", around('{"name":"a","command":"ls"}'), [["Bash", { name: "a", command: "ls" }]]],
    ]);
    eachIsText([
      ["JSON that cannot be read", around('{"command":ls}')],
      ["JSON with a comma too many", around('{"command":"ls",}')],
      ["JSON without its end", around('{"command":"ls"')],
      ["no JSON", around("{command}")],
      ["words behind it", around(`${LS_JSON} no`)],
      ["no end of the function", `<function=Bash>${LS_JSON}`],
      ["no end of the function, on the next line", `<function=Bash>\n${LS_JSON}`],
      ["the name of another tool, no end", '<function=Bash>{"name":"Read"}'],
      ["a list", around(`[${LS_JSON}]`)],
      ["a schema", around(schema)],
      ["a definition without a name", around(`{"description":"x","parameters":${schema}}`)],
      ["a call to an unknown tool", around(`{"id":"1","function":${J.replace("Bash", "nope")}}`)],
    ]);
  });
  it("have the types of the schema, with words around it too", () => {
    const schemas = [tool("Wait", { seconds: { type: "number" } })];
    const call = "<function=Wait><parameter=seconds>5</parameter></function>";
    for (const text of [call, `I wait.\n${call}`, `I wait. ${inTag(call)}\nBye`])
      expect(extractToolCallsFromText(text, ["Wait"], schemas)).toMatchObject([
        { name: "Wait", arguments: { seconds: 5 } },
      ]);
  });
});

describe("a code block holds nothing but calls, in JSON or in no named language", () => {
  eachIsText([
    ["js", `Example:\n${block(J, "js")}`],
    ["js with tags", block(X, "js")],
    ["xml", block(T, "xml")],
    ["jsonc", block(J, "jsonc")],
    ["a comment in it", block(`// never do this\n${J}`)],
    ["a comma in front", block(`, ${J}`)],
    [
      "an unknown key beside the call",
      block('{"name":"Bash","arguments":{"command":"ls"},"note":"x"}'),
    ],
    ["words behind the call", block(`${J}\nis a call`)],
    ["other JSON in it", block(`{"x":1}\n${J}`)],
    ["words before the fence", `Hi ${block(J)}`],
    ["words behind the fence", `${block(J)} done`],
    ["no end, and a block of another language", `${FENCE}\n${J}\n\n${block(J, "js")}`],
    ["a block in a block", `${FENCE}md\n${block(J)}`],
    ["a longer fence of another language", `\`${block(J, "js")}\``],
    ["a longer fence with a shorter one in it", `\`${block(`${J}\n${FENCE}`)}\``],
    ["waves", `~~~js\n${J}\n~~~`],
    ["waves in a longer fence", `\`${block(`~~~\n${J}\n~~~\nx`)}\``],
    ["behind a list mark", `- ${FENCE}js\n  a()\n\n  ${T}\n  ${FENCE}`],
    ["behind a number", `1. ${FENCE}\n   ${J}\n   ${FENCE}`],
    ["JSON behind a list mark", `* ${block(J)}`],
    ["behind a quote mark", `> ${FENCE}\n> a\n\n${J}\n> ${FENCE}`],
    ["no end", `${FENCE}js\n${J}\n`],
  ]);
  eachRuns([
    ["json", block(J), [LS]],
    ["no language", block(J, ""), [LS]],
    ["a fence behind words, and a block below it", `Hi ${block("x()", "js")}\n${block(J)}`, [LS]],
    ["another call behind the fence", `${block(J)} ${T}`, [LS, LS]],
    ["a space before the language", block(J, " json"), [LS]],
    ["empty lines in it", block(`\n${J}\n`), [LS]],
    ["two calls", block(`${J}\n${json("pwd")}`), [LS, PWD]],
    ["tags", block(T, ""), [LS]],
    ["four marks", `\`${block(J)}\``, [LS]],
    ["waves", `~~~json\n${J}\n~~~`, [LS]],
    [
      "behind a block in a list",
      `- ${FENCE}js\n  a()\n\n  b()\n  ${FENCE}\n\nI run it.\n${T}`,
      [LS],
    ],
    ["on one line", `${FENCE}json ${J} ${FENCE}`, [LS]],
    ["no end", `${FENCE}json\n${J}\n`, [LS]],
    ["between lines of words", `Hi\n  ${block(J)}\nBye`, [LS]],
    ["behind a block of another language", `${block(json("rm"), "js")}\n${block(J)}`, [LS]],
  ]);
});

describe("nothing in inline code is a call", () => {
  eachIsText([
    ["JSON", `Never send \`${json("reboot")}\`, it restarts the machine.`],
    ["JSON alone", `\`${J}\``],
    ["JSON in two marks", `\`\`${J}\`\``],
    ["tags", `Never write \`${T}\``],
    ["function tags", `Never write \`${X}\`.`],
    ["a value without a closing tag", "Never `a\n<function=Bash><parameter=command>ls\nb` please."],
    ["JSON over many lines", `Never send \`a\n${J}\nb\` please.`],
    [
      "tags without their end in a fence behind words",
      `Hi ${FENCE}json\n<tool_call>${J}\n${FENCE} is wrong\n\n${J.replace("Bash", "nope")}`,
    ],
    ["a fence behind words, and words behind its end", `Hi ${block(J, "js")} is wrong`],
    ["a fence behind words, and a full stop behind its end", `Hi ${block(J, "js")}.`],
    ["a fence behind words, and one word behind its end", `Hi ${block(J, "js")} no`],
    ["three marks in a line", `Never send ${FENCE}a\n${J}\nb${FENCE} please.`],
    ["over many lines", `Never write \`\n${T}\n\` please.`],
  ]);
  it("ends at the fence behind tags without their end", () =>
    expect(read(`Hi ${FENCE}json\n<tool_call>${json("rm")}\n${FENCE}\n\n${J}`)).toEqual([LS]));
  it("does not reach over an empty line, and a mark alone begins none", () => {
    expect(read(`Use \` here.\n\n${J}\n\nAnd \` there.`)).toEqual([LS]);
    expect(read(`Use \` here.\n${J}`)).toEqual([LS]);
    expect(read(`Use ${FENCE} here.\n${J}`)).toEqual([LS]);
    expect(read(`Use ${FENCE} here.\n\n${J}\n\nAnd ${FENCE} there.`)).toEqual([LS]);
    expect(read(`Use \` here:\n${block(J)}\nIt\`s done.`)).toEqual([LS]);
    expect(read(`Use \`ls\`:\n${J}\nand \`pwd\`.`)).toEqual([LS]);
  });
});

describe("the definition of a tool is no call", () => {
  const schema = '{"type":"object","properties":{"command":{"type":"string"}}}';
  for (const definition of [
    `{"name":"Bash","parameters":${schema}}`,
    `{"type":"function","function":{"name":"Bash","parameters":${schema}}}`,
    `{"name":"Bash","input_schema":${schema}}`,
    `{"name":"Bash","description":"Runs a command","parameters":${schema}}`,
    `{"name":"Bash","inputSchema":${schema}}`,
    `{"name":"Bash","parameters":${schema.replaceAll("object", "OBJECT")}}`,
    '{"name":"Bash","parameters":{"type":"object","additionalProperties":false}}',
    '{"name":"Bash","parameters":{"type":"object","required":["command"]}}',
    '{"name":"Bash","parameters":{"type":"object"}}',
    '{"name":"Bash","parameters":{"properties":{"command":{"type":"string"}}}}',
  ]) {
    eachIsText([
      [definition, definition],
      [`in a list: ${definition}`, `[${definition}]`],
      [`in a block: ${definition}`, block(definition)],
      [`in tags: ${definition}`, inTag(definition)],
    ]);
  }
  eachRuns([
    ["parameters that are arguments", '{"name":"Bash","parameters":{"command":"ls"}}', [LS]],
    [
      "arguments with the names of a schema",
      inTag('{"name":"Bash","parameters":{"type":"file","properties":["a"]}}'),
      [["Bash", { type: "file", properties: ["a"] }]],
    ],
    [
      "a schema as arguments",
      inTag(`{"name":"Agent","arguments":${schema}}`),
      [["Agent", JSON.parse(schema)]],
    ],
  ]);
});

describe("the words around a call that runs reach the client, in their order", () => {
  type Piece = { content?: string; reasoning_content?: string };
  type Block = [kind: string, value: string];

  /** The blocks of the answer. Each one has an index of its own. */
  async function blocks(pieces: Piece[], finish: string | null = "stop"): Promise<Block[]> {
    const upstream = [
      ...pieces.map((delta) => frame({ choices: [{ delta, finish_reason: null }] })),
      finish ? frame({ choices: [{ delta: {}, finish_reason: finish }] }) : "",
      "data: [DONE]\n\n",
    ].join("");
    const all: Block[] = [];
    for (const event of await eventsOf(upstream)) {
      const { index, content_block: start, delta } = event;
      if (event.type === "content_block_start") {
        expect(index).toBe(all.length);
        all.push([start.name ?? start.type, ""]);
      }
      const value = delta?.text ?? delta?.thinking ?? delta?.partial_json;
      if (value) {
        expect(index).toBe(all.length - 1);
        all[index][1] += value;
      }
    }
    return all;
  }

  const [ls, pwd]: Block[] = [
    ["Bash", '{"command":"ls"}'],
    ["Bash", '{"command":"pwd"}'],
  ];
  const text = (value: string): Block => ["text", value];
  const forms: [form: string, answer: string, blocks: Block[]][] = [
    ["words on both sides", `I look.\n${T}\nDone.`, [text("I look.\n"), ls, text("\nDone.")]],
    ["words before a tag on its line", `I look: ${X}`, [text("I look: "), ls]],
    ["words between two calls", `${T}\nThen:\n${tags("pwd")}`, [ls, text("\nThen:\n"), pwd]],
    ["a second call that does not run", `${T}\n${json("pwd")}.`, [ls, text(`\n${json("pwd")}.`)]],
    [
      "a warning before the call",
      `Never ${json("rm")}!\n${T}`,
      [text(`Never ${json("rm")}!\n`), ls],
    ],
    ["a list of calls", `Hi\n[${J}, ${json("pwd")}]\nBye`, [text("Hi\n"), ls, pwd, text("\nBye")]],
    ["a block", `Hi\n${block(J)}\nBye`, [text("Hi\n"), ls, text("\nBye")]],
    ["spaces and commas between calls", `\n${T},\n ${inTag(json("pwd"))}\n\n`, [ls, pwd]],
    ["control tokens around calls", `<|x|>${T}<|y|>\n${inTag(`${json("pwd")}}`)}</s>`, [ls, pwd]],
    ["closing tags and a bracket too many", `${X}</function>\n${json("pwd")}}`, [ls, pwd]],
  ];
  for (const [form, answer, expected] of forms) {
    it(`in one piece: ${form}`, async () =>
      expect(await blocks([{ content: answer }])).toEqual(expected));
    it(`letter by letter: ${form}`, async () =>
      expect(await blocks(answer.split("").map((content) => ({ content })))).toEqual(expected));
  }

  it("with thinking between them", async () => {
    const [before, after] = ["I look.\n<tool_call>", `${J}</tool_call>\nI wait.`];
    const [one, two, three] = ["First.", "Second.", "Third."];
    expect(
      await blocks([
        { reasoning_content: one },
        { content: before },
        { reasoning_content: two },
        { content: after },
        { reasoning_content: three },
        { content: `\n${tags("pwd")}\nBye` },
      ])
    ).toEqual([
      ["thinking", one],
      text("I look.\n"),
      ["thinking", two],
      ls,
      text("\nI wait."),
      ["thinking", three],
      pwd,
      text("\nBye"),
    ]);
  });

  it("with thinking behind a call, before the next one", async () => {
    expect(
      await blocks([
        { content: T },
        { reasoning_content: "Now the second." },
        { content: `\n${inTag(json("pwd"))}` },
      ])
    ).toEqual([ls, ["thinking", "Now the second."], pwd]);
  });

  it("when a call behind them does not run", async () => {
    const other = '[{"step":1}].';
    expect(await blocks([{ content: `<tool_call>${J}\n\n${other}` }])).toEqual([
      ls,
      text(`\n\n${other}`),
    ]);
    const nope = inTag(json("pwd")).replace("Bash", "nope");
    expect(await blocks([{ content: `${T}${nope}` }])).toEqual([text(`${T}${nope}`)]);
    expect(await blocks([{ content: `${T}<function=nope>` }])).toEqual([
      text(`${T}<function=nope>`),
    ]);
  });

  it("when a long text is before the call", async () => {
    const long = `${"word ".repeat(300)}\n`;
    expect(await blocks([{ content: long }, { content: `${T}\nBye` }])).toEqual([
      text(long),
      ls,
      text("\nBye"),
    ]);
  });

  it("when the stream breaks, without the call", async () => {
    expect(await blocks([{ content: `I look.\n${T}\nDone.` }], null)).toEqual([
      text("I look.\n\nDone."),
    ]);
  });
});

describe("other marks of vendors that say that calls follow", () => {
  const calls = `[${J},${json("pwd")}]`;
  const message = (rest: object) => JSON.stringify({ role: "assistant", content: null, ...rest });
  const listed = {
    id: "1",
    type: "function",
    function: { name: "Bash", arguments: '{"command":"ls"}' },
  };
  eachRuns([
    ["[TOOL_REQUEST]", `[TOOL_REQUEST]${J}[END_TOOL_REQUEST]`, [LS]],
    ["words before it", `I look: [TOOL_REQUEST]\n${J}\n[END_TOOL_REQUEST]\nDone.`, [LS]],
    ["<TOOLCALL>", `<TOOLCALL>${calls}</TOOLCALL>`, [LS, PWD]],
    ["functools", `functools${calls}`, [LS, PWD]],
    ["words before functools", `I look: functools[${J}]`, [LS]],
    ["a name alone in <TOOLCALL>", `<TOOLCALL>[{"name":"Bash"}]</TOOLCALL>`, [["Bash", {}]]],
    ["a name alone in functools", 'functools[{"name":"Bash"}]', [["Bash", {}]]],
    [
      "another key in [TOOL_REQUEST]",
      `[TOOL_REQUEST]${J.replace("{", '{"why":1,')}[END_TOOL_REQUEST]`,
      [LS],
    ],
    ["an object of tool_calls", `{"tool_calls":${calls}}`, [LS, PWD]],
    ["a whole message", message({ tool_calls: [listed, listed] }), [LS, LS]],
    ["a message with empty content", message({ content: "", tool_calls: [listed] }), [LS]],
    ["an object of function_call", `{"function_call":${J}}`, [LS]],
    ["such an object in a block", block(message({ tool_calls: [listed] })), [LS]],
  ]);
  eachIsText([
    ["words in [TOOL_REQUEST]", `[TOOL_REQUEST]\nno\n${J}\n[END_TOOL_REQUEST]`],
    ["words behind [END_TOOL_REQUEST]", `Never [TOOL_REQUEST]${J}[END_TOOL_REQUEST] here.`],
    ["words behind functools", `functools[${J}] is the form.`],
    ["something else in functools", `functools[1,\n${J}\n]`],
    ["another key beside tool_calls", `{"tool_calls":${calls},"note":"x"}`],
    ["words as content", message({ content: "no", tool_calls: [listed] })],
    ["another entry in tool_calls", `{"tool_calls":[{"step":1},${J}]}`],
    ["words before such an object", `The answer was {"tool_calls":${calls}}`],
    ["both keys", `{"tool_calls":${calls},"function_call":${J}}`],
  ]);
});

describe("a call or a block does not end what began before it", () => {
  const edit = (old: string) =>
    inTag(JSON.stringify({ name: "Write", arguments: { file_path: "/a.html", content: old } }));
  const write = (content: string): Call => ["Write", { file_path: "/a.html", content }];
  const item = "two</li>\n<li>three</li>\n</ul>";
  eachRuns([
    ["a closing tag in JSON", `I add one more <li> to the list.\n\n${edit(item)}`, [write(item)]],
    [
      "a component",
      `I render a <Button> here.\n\n${edit("Send</Button>")}`,
      [write("Send</Button>")],
    ],
    [
      "a closing tag in a function",
      `One more <li>.\n\n${tags("echo '</li>'")}`,
      [["Bash", { command: "echo '</li>'" }]],
    ],
    [
      "a bracket in a function",
      `A range [0, 10).\n\n${tags("echo ]]")}`,
      [["Bash", { command: "echo ]]" }]],
    ],
    [
      "a closing tag in a block",
      `The <div> is closed here:\n${block("</div>", "html")}\n\nNow.\n${T}`,
      [LS],
    ],
    [
      "a bracket in a block",
      `It opens with { on line 3.\n\n${block("  foo()\n}", "js")}\n\nNow.\n${T}`,
      [LS],
    ],
    ["an opening tag in a block", `${block("<div>", "html")}\n\n${T}\n\nThen </div>.`, [LS]],
    ["an opening bracket in a block", `${block("if (a) {", "js")}\n\n${T}\n\nThen }.`, [LS]],
    [
      "a word that begins like a tag",
      `A Map<Key here.\n\n${json("a --> b")}`,
      [["Bash", { command: "a --> b" }]],
    ],
    [
      "tags in the JSON of two functions in a block",
      block(
        '<function=Bash>{"command":"<b>"}</function>\n<function=Bash>{"command":"</b>"}</function>'
      ),
      [
        ["Bash", { command: "<b>" }],
        ["Bash", { command: "</b>" }],
      ],
    ],
    ["a bracket in quotes", `See "{" there. ${T}`, [LS]],
    ["one odd quote before tags", `It is 5" wide. ${T}`, [LS]],
    ["an attribute that has no end", `I set width="100. ${T}`, [LS]],
  ]);
  eachIsText([
    ["an example in a block", `I close the <div> here.\n${block(`</div>\n${J}`, "html")}`],
    ["an element around a call with its closing tag", `<li>\n${edit(item)}\n</li>`],
    ["a bracket around a call with a bracket too many", `[1,\n${tags("echo ]]")}\n]`],
    ["a plan that holds a closing tag", `One <li>.\n\n{"plan":["</li>",\n${J}\n]}`],
  ]);
});

describe("tags in any script enclose too", () => {
  const dsml = (name: string, text: string) =>
    `<｜DSML｜${name}>\n${text}\n</｜DSML｜${name.split(" ")[0]}>`;
  eachIsText([
    [
      "DSML",
      dsml('invoke name="Write"', dsml('parameter name="content" string="true"', `Example:\n${T}`)),
    ],
    ["DSML around JSON", dsml('parameter name="content"', `Example:\n${J}`)],
    ["other letters", `<пример>\n${J}\n</пример>`],
  ]);
  eachRuns([["tokens with the wide bar", `<｜tool▁call▁begin｜>${J}<｜tool▁call▁end｜>`, [LS]]]);
});

describe("a function that goes on behind its closing tags is not clear", () => {
  const cut = "cat > doc.md <<EOF\nEnd a call with\n</parameter>\n</function>\nEOF\nls";
  const next = "<parameter=description>\nWrite the doc\n</parameter>\n</function>";
  eachIsText([
    ["one more parameter", `<function=Bash>\n<parameter=command>\n${cut}\n</parameter>\n${next}`],
    [
      "a call in between",
      `<function=Bash>\n<parameter=command>\n${cut}\n${J}\n</parameter>\n${next}`,
    ],
    ["in a wrapper", inTag(`<function=Bash><parameter=command>${cut}</parameter>\n${next}`)],
  ]);
  eachRuns([
    ["the parameters of the next function", `${X}\n${tags("pwd")}`, [LS, PWD]],
    [
      "a parameter in the next call",
      `${X}\n${inTag(json("echo <parameter=x>"))}`,
      [LS, ["Bash", { command: "echo <parameter=x>" }]],
    ],
  ]);
});

describe("a value can hold closing tags of other marks", () => {
  const start = "<function=Write>\n<parameter=file_path>/a.md</parameter>\n<parameter=content>";
  eachRuns(
    ["</tool_call>", "</function>", "a\n</function>\nb", T].map((content) => [
      JSON.stringify(content),
      `${start}\n${content}\n</parameter>\n</function>`,
      [["Write", { file_path: "/a.md", content }]],
    ])
  );
});

describe("a last value without its closing tag ends at the end of its function", () => {
  const call = "<function=Write><parameter=content>Doc\n</function>";
  const doc: Call = ["Write", { content: "Doc" }];
  eachRuns([
    ["and a sentence with a call follows", `${call}\n\nNever send ${X} here.`, [doc]],
    ["and inline code follows", `${call}\n\nNot \`${X}\`.`, [doc]],
    ["and a call with words behind it follows", `${call}\n\n${X} no`, [doc]],
  ]);
});

describe("a value that ends in a code block that is still open is not clear", () => {
  const end = "</parameter>\n</function>";
  const write = (content: string) =>
    `<function=Write>\n<parameter=file_path>/a.md</parameter>\n<parameter=content>\n${content}`;
  const doc = (content: string): Call => ["Write", { file_path: "/a.md", content }];
  const example = `See:\n${block(end, "xml")}`;
  const open = "<function=Write><parameter=content>";
  eachIsText([
    ["when the block ends behind it", `${write(example)}\nEnd\n${end}`],
    ["when the value ends with the block", `${write(example)}\n${end}`],
    ["when no closing tag follows", `${write(example)}\nEnd`],
    ["in a wrapper", inTag(`${write(example)}\nEnd\n${end}`)],
    ["with waves", write(`~~~\n${end}\n~~~\nEnd\n${end}`)],
    ["with a block at the tag", `${open}${block(end, "xml")}\nEnd\n${end}`],
    ["with a call in between", `${write(example)}\n${T}\nEnd\n${end}`],
    ["without closing tags, when a call follows", `${open}\n${FENCE}js\nx()\n${T}`],
    ["when an open block behind it holds the end", `${write(`${end}\n${FENCE}xml\n${end}`)}`],
    ["when it has no </parameter> and holds an example", write(`${FENCE}\n\n${X}\n</function>`)],
    [
      "when an open block holds the end around an example",
      write(`Doc\n\n${X}\n${FENCE}js\nx()\n${end}`),
    ],
    ["and also with the block at the tag", `${open}${FENCE}js\nx()\n${T}\n${FENCE}\nEnd`],
  ]);
  eachRuns([
    ["nothing behind it", write(`${FENCE}js\nx()\n${end}`), [doc(`${FENCE}js\nx()`)]],
    [
      "nothing, and no closing tags",
      `${open}Doc\n${FENCE}js\nx()`,
      [["Write", { content: `Doc\n${FENCE}js\nx()` }]],
    ],
    [
      "nothing, when a value without closing tags has more blocks",
      `${open}${block("x", "js")}\nand\n${FENCE}\ny`,
      [["Write", { content: `${block("x", "js")}\nand\n${FENCE}\ny` }]],
    ],
    [
      "nothing, when the example is only the end of the function",
      write(`${block("</function>", "xml")}\nEnd\n${end}`),
      [doc(`${block("</function>", "xml")}\nEnd`)],
    ],
    ["words behind it", `${write(`${FENCE}js\nx()\n${end}`)}\nDone.`, [doc(`${FENCE}js\nx()`)]],
    ["a call behind it", `${write(`${FENCE}js\nx()\n${end}`)}\n${T}`, [doc(`${FENCE}js\nx()`), LS]],
    [
      "another block behind it",
      `${write(`${FENCE}js\nx()\n${end}`)}\n${block("y", "js")}`,
      [doc(`${FENCE}js\nx()`)],
    ],
    [
      "a closed block, and one behind it",
      `${write(`${block("x", "js")}\n${end}`)}\n${block("y", "")}`,
      [doc(block("x", "js"))],
    ],
    [
      "two without closing tags, with a closed block each",
      `${open}${block("x", "js")}\n${open}${block("y", "js")}`,
      [
        ["Write", { content: block("x", "js") }],
        ["Write", { content: block("y", "js") }],
      ],
    ],
  ]);
});

describe("a </tool_call> in a value without closing tags", () => {
  const bash = "<function=Bash>\n<parameter=command>\n";
  const write = "<function=Write>\n<parameter=file_path>/a.md\n<parameter=content>";
  const doc = "A call ends with\n</tool_call>\nThen the client answers.";
  const script = "cat > t.txt <<E\nhi\n</tool_call>\nE\nls";
  eachRuns([
    [
      "is a part of it when the value is closed behind it",
      `${bash}${script}\n</parameter>\n</function>`,
      [["Bash", { command: script }]],
    ],
    [
      "leaves a whole call behind it alone",
      `<tool_call>\n${bash}${script}\n</tool_call>\n${T}`,
      [LS],
    ],
    [
      "is a part of it when words follow",
      write + doc,
      [["Write", { file_path: "/a.md", content: doc }]],
    ],
    ["is a part of a command", bash + script, [["Bash", { command: script }]]],
    [
      "</function_call> is too",
      bash + script.replace("tool_call", "function_call"),
      [["Bash", { command: script.replace("tool_call", "function_call") }]],
    ],
    [
      "</tool_calls> is too",
      bash + script.replace("_call", "_calls"),
      [["Bash", { command: script.replace("_call", "_calls") }]],
    ],
    [
      "ends it at the end of the answer",
      `${bash}ls\n</tool_call>\n`,
      [["Bash", { command: "ls" }]],
    ],
    [
      "ends it in front of the next call",
      `${bash}ls\n</tool_call>\n${T}`,
      [["Bash", { command: "ls" }], LS],
    ],
    [
      "ends it when its opening tag is there",
      `<tool_call>\n${bash}ls\n</tool_call>\nI wait.`,
      [["Bash", { command: "ls" }]],
    ],
  ]);
  eachIsText([
    ["one more follows", `${write}${doc}\n</tool_call>`],
    ["one more follows a tag that was opened", `<tool_call>\n${bash}${script}\n</tool_call>`],
    ["one more of another kind", `${bash}${script}\n</tool_calls>`],
    ["</function> follows", `${bash}${script}\n</function>`],
  ]);
});

it("reads a row of closing tags once", () => {
  const before = process.cpuUsage();
  for (const text of ["</tool_call>\n".repeat(20_000), T + "\n</tool_call>".repeat(20_000)])
    read(text);
  expect(process.cpuUsage(before).user / 1000).toBeLessThan(700);
}, 30_000);

describe("a value that has no closing tag", () => {
  const open = "<function=Write><parameter=file_path>/a.md\n<parameter=content>Doc";
  const doc: Call = ["Write", { file_path: "/a.md", content: "Doc" }];
  eachRuns([
    ["ends at a tag that begins a line", `${open}\n${T}\nend`, [doc, LS]],
    [
      "ends at a function that is none of the client",
      `${open}\n<function=nope><parameter=x>y`,
      [doc],
    ],
  ]);
});

describe("a description", () => {
  const described = (key: string) =>
    `{"name":"Bash","description":"List","${key}":{"command":"ls"}}`;
  eachRuns([
    ["beside arguments", inTag(described("arguments")), [LS]],
    ["beside input", inTag(described("input")), [LS]],
  ]);
  eachIsText([
    ["beside parameters", inTag(described("parameters"))],
    ["without tags", described("arguments")],
    ["in a block", block(described("arguments"))],
  ]);
});

/** The tag says that a call is meant. In a block, or without a tag, the same JSON is text. */
it("runs a call in tags that has an unknown key", () =>
  expectCalls(inTag('{"note":"x","name":"Bash","arguments":{"command":"ls"}}'), [LS]));

/** A call below a warning cannot be told from one the model means. */
it("runs a call that stands alone below a warning", () =>
  expectCalls(`Never send this:\n${J}`, [LS]));

it("holds without a list of tools too", () => {
  expect(extractToolCallsFromText(`Never send ${J} here.`)).toEqual([]);
  expect(extractToolCallsFromText(`[${J}]`, [])).toHaveLength(1);
  expect(extractToolCallsFromText(X)).toHaveLength(1);
});

it("knows a tool by the name that the model was given", () => {
  const decode = (name: string) => (name === "b_1" ? "Bash" : name);
  const text = `[${J.replace("Bash", "b_1")}]`;
  expect(extractToolCallsFromText(text, NAMES, TOOLS, decode)).toMatchObject([
    { name: "Bash", arguments: { command: "ls" } },
  ]);
});

it("does not fill broken arguments of a structured call from a sentence", () => {
  const bash = {
    name: "Bash",
    input_schema: { ...TOOLS[0].input_schema, required: ["command"] },
  };
  const repaired = (text: string) => validateAndRepairToolCall("Bash", '{"command":', [bash], text);
  expect(repaired(`Never send ${json("reboot")} here.`)).toMatchObject({ valid: false, args: {} });
  expect(repaired(`I look.\n${J}`)).toMatchObject({ valid: true, args: { command: "ls" } });
});

it("costs no more for each character of a long text", () => {
  const pieces = [
    "```\n",
    "```js\n",
    "~~~\n",
    "[1,",
    '"',
    '{"',
    "<function=x> a ",
    "<function=Bash>",
    "<",
    "{",
    "[",
    "`",
    "` ",
    "``` ",
    " ",
    "\n",
    "<function=",
    "<function=x>{",
    "<tool_call>",
  ];
  pieces.push(
    '{"name":',
    '{"name":"Bash","arguments":{',
    "</parameter>",
    "<function=Bash><parameter=p>",
    X,
    T,
    J
  );
  // The time of this process alone, so that other programs do not count.
  const start = process.cpuUsage();
  for (const piece of pieces)
    extractToolCallsFromText(`${J}${piece.repeat(200_000 / piece.length)}`);
  expect(process.cpuUsage(start).user / 1000).toBeLessThan(5000);
}, 60_000);

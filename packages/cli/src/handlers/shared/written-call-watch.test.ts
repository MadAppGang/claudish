/**
 * What has to wait for the rest of the answer, because a call can begin there.
 */
import { describe, expect, it } from "bun:test";

import { CallWatch } from "./written-call-watch.js";

const NAMES = ["Bash", "Write", "ExitPlanMode"];
const toolOf = (name: string) => NAMES.find((known) => known === name);

/** The part of this text that waits, when it comes in pieces of this length. */
function waiting(text: string, length = 1): string {
  const watch = new CallWatch(toolOf);
  let sent = 0;
  for (let end = length; end < text.length + length; end += length) {
    const next = watch.release(text.slice(0, end));
    expect(next).toBeGreaterThanOrEqual(sent);
    sent = next;
  }
  return text.slice(sent);
}

const J = '{"name":"Bash","arguments":{"command":"ls"}}';
const T = `<tool_call>${J}</tool_call>`;
const X = "<function=Bash>\n<parameter=command>\nls\n</parameter>\n</function>";
const FENCE = "```";
const listed = '{"id":"1","type":"function","function":{"name":"Bash","arguments":"{}"}}';

describe("the text of a call waits from its first character", () => {
  const forms: [form: string, call: string][] = [
    ["JSON", J],
    ["a tool without arguments", '{"name":"ExitPlanMode","arguments":{}}'],
    ["the id first", '{"id":"1","name":"Bash","arguments":{"command":"ls"}}'],
    ["the type first", '{"type":"function","name":"Bash","parameters":{"command":"ls"}}'],
    ["the arguments first", '{"arguments":{"command":"a \\"}"},"name":"Bash"}'],
    ["the input first", '{ "input": {"command":"ls"}, "name": "Bash" }'],
    ["an entry of a message", listed],
    ["tool_calls", `{"role":"assistant","content":null,"tool_calls":[${listed}]}`],
    ["function_call", `{"function_call":${J}}`],
    ["a list", `[\n${J},\n${J}\n]`],
    ["a function in tags", X],
    ["a function that goes on", X.replace("ls", "cat <<E\n</function>\nE\nls")],
    ["a function with JSON", '<function=Bash>{"command":"ls"}</function>'],
    ["a function without a closing tag", "<function=Bash><parameter=command>ls\n\nand more"],
    ["a function alone", "<function=ExitPlanMode>"],
    ["<tool_call>", T],
    ["<tool_call> with a key that is not known", T.replace('{"name', '{"why":1,"name')],
    ["<tool_call> around a function", `<tool_call>\n${X}\n</tool_call>`],
    ["<tool_calls>", `<tool_calls>\n[${J}]\n</tool_calls>`],
    ["<TOOLCALL>", `<TOOLCALL>[${J}]</TOOLCALL>`],
    ["[TOOL_REQUEST]", `[TOOL_REQUEST]\n${J}\n[END_TOOL_REQUEST]`],
    ["functools", `functools[${J}]`],
    ["a JSON block", `${FENCE}json\n${J}\n${FENCE}`],
    ["a block without a language", `${FENCE}\n${T}\n${FENCE}`],
    ["a block in <tool_call>", `<tool_call>\n${FENCE}json\n${J}\n${FENCE}\n</tool_call>`],
    ["waves", `~~~\n${J}\n~~~`],
    ["control tokens", `<|tool_call|>${J}<|end|>`],
    ["[TOOL_CALLS]", `[TOOL_CALLS][${J}]`],
    ["calls on one line", `${J}, ${J} ${T}`],
    ["a tag in a tag", `<tool_call>\n<tool_call>\n${X}\n</tool_call>\n</tool_call>`],
    ["closing tags too many", `${J}</parameter></function>`],
  ];
  for (const [form, call] of forms) {
    it(form, () => {
      for (let cut = 1; cut <= call.length; cut++)
        expect(waiting(`I look.\n${call.slice(0, cut)}`)).toBe(call.slice(0, cut));
      for (const length of [7, 1000]) {
        expect(waiting(`I look.\n${call}\n`, length)).toBe(`${call}\n`);
        expect(waiting(`I look.\n${call}\nI wait.`, length)).toBe(`${call}\nI wait.`);
      }
    });
  }
  it("tags behind words on their line", () => {
    for (const call of [T, X, `functools[${J}]`]) expect(waiting(`I look: ${call}`)).toBe(call);
  });
  it("also a long one", () => {
    const long = T.replace("ls", "x".repeat(5000));
    expect(waiting(`${long}\nI wait.`)).toBe(`${long}\nI wait.`);
    expect(waiting(long.slice(0, 4000))).toBe(long.slice(0, 4000));
  });
});

describe("text that can be no call goes out", () => {
  const texts: [form: string, text: string][] = [
    ["prose", "Let us fo"],
    ["a comparison", "a < b and c <d"],
    ["a list in prose", "see [1] and {x"],
    ["JSON with another key", '{"age":'],
    ["JSON with another name", '{"name":"Alice"'],
    ["JSON with another type", '{"type":"object"'],
    ["a list of numbers", "[1"],
    ["a list of other objects", '[{"id":1,"age":'],
    ["a key that is no part of a message", '{"content":"x"'],
    ["a call in JSON", `{"plan":[\n${J}\n`],
    ["JSON behind words", `Never ${J}`],
    ["words behind JSON", `${J} is`],
    ["words behind tags", `Never ${T} h`],
    ["words in tags", "<tool_call> i"],
    ["a function that the client does not have", "<function=nope>"],
    ["a function in a sentence", "<function=Bash> i"],
    ["another tag", "<div"],
    ["a block of another language", `${FENCE}py`],
    ["other JSON in a block", `${FENCE}json\n{"age":`],
    ["inline code", "use `x"],
    ["words in [TOOL_REQUEST]", "[TOOL_REQUEST] n"],
    ["another word", "functions[x"],
    ["another call in a block", `${FENCE}js\n${J}\nx`],
    ["a call in an element", `<li>\n${T}\n</li>${" x".repeat(20)}\n`],
  ];
  for (const [form, text] of texts)
    it(form, () => {
      expect(waiting(text.length > 40 ? text : `Hi\n${text}`)).toBe("");
      expect(waiting(`Hi\n${text}`, 1000)).toBe("");
    });

  it("keeps closing tags before the first word back with the call behind them", () => {
    for (const tag of ["</tool_call>", "</function>", "</parameter>", "[END_TOOL_REQUEST]"]) {
      expect(waiting(`${tag}\n`)).toBe(`${tag}\n`);
      expect(waiting(`${tag}\nI wait.`)).toBe("");
    }
    for (const text of ["</tool", "[END_TOOL"]) expect(waiting(text)).toBe(text);
    expect(waiting("</toolbox>")).toBe("");
  });

  describe("the beginning of a call in code", () => {
    const open = "<function=Bash><parameter=command>ls";
    const P = "The timeout is 5 s, not 50 s. ".repeat(4);
    const codes: [form: string, text: string][] = [
      ["inline code", `The form is \`${open}\`. I`],
      ["inline code, then prose", `The form is \`${open}\`.\n\n${P}`],
      ["inline code with two marks", `The form is \`\`a \` ${open}\`\`. ${P}`],
      ["inline code with JSON", `The form is \`<tool_call>{"name":\`.\n\n${P}`],
      ["a table", `| Qwen | \`${open}\` |\n| x | \`<tool_call>\` |\n`],
      ["inline code behind an odd mark", `A \` alone.\n\nThe form is \`${open}\`. ${P}`],
      ["a block that is open", `${FENCE}ts\nconst re = /${open}`],
      ["a block that has an end", `${FENCE}ts\nconst re = /${open}/;\n${FENCE}\n${P}`],
      ["a call in a block", `${FENCE}ts\n${open}\n${FENCE}\n${P}`],
      ["waves", `~~~py\n${open}\n${FENCE}\n~~~\n${P}`],
      ["two blocks", `${FENCE}ts\n${open}\n${FENCE}\n\n${FENCE}js\n${open}\n`],
    ];
    for (const [form, text] of codes)
      it(`goes out: ${form}`, () => {
        for (const length of [1, 7, 1000]) expect(waiting(`Hi\n${text}`, length)).toBe("");
      });
    it("waits while the code can still be something else", () => {
      const texts: [before: string, waits: string][] = [
        ["The form is `", `${open} and`],
        ["The form is `", `${open}\nand`],
        [`${FENCE}ts\n${open}\n${FENCE}\n`, `${open}\n${P}`],
        [`${FENCE}json\n${J}\n${FENCE}: `, `${T}\n${P}`],
        ["The mark is ` here.\n`", `${open}\`${P}`],
      ];
      for (const [before, waits] of texts)
        for (const length of [1, 7, 1000]) expect(waiting(before + waits, length)).toBe(waits);
    });
  });

  it("a call that turns out to be a part of something else", () => {
    expect(waiting(`<li>\n${T}\n`)).toBe(`${T}\n`);
    expect(waiting(`<li>\n${T}\n</li>${" x\n".repeat(20)}`)).toBe("");
  });
  it("spaces and control tokens wait only before the first word", () => {
    expect(waiting("\n<|x|> \n")).toBe("\n<|x|> \n");
    expect(waiting("\n<|x|> \nHi\n")).toBe("");
  });
});

describe("a long text that is no call costs no more for each character", () => {
  // Words behind the repeated part make the watch look at it again.
  const texts: [form: string, piece: string, last?: string][] = [
    ["<s>", "<s>"],
    ["</s> and spaces", "</s> "],
    ["control tokens", "<|im_end|>"],
    ["[TOOL_CALLS]", "[TOOL_CALLS]"],
    ["tokens on lines", "<s><s>\n"],
    ["tokens before a call that does not run", "<s>", `${J} is\n`],
    ["objects before a broken string", '\n{"input":{', '"abc\n'],
    ["the same in functools", 'functools[{"input":{', '"abc\n'],
    ["the same in a tag", '<tool_call>{"x":{ ', '"abc\n'],
    ["lists before a broken string", '\n{"input":[[', '"abc\n'],
    ["calls in tags on one line", T],
    ["calls behind open tags", `<tool_call>${J}`],
    ["one row of backticks", "`"],
    ["one row of waves", "~"],
    ["inline code", "`<function=Bash><parameter=command>ls` "],
    ["a block of another language", "<function=Bash><parameter=command>ls\n"],
    ["marks without a partner", "``` `` ` <function=Bash><parameter=command>\n\n"],
  ];
  for (const [form, piece, last = ""] of texts)
    it(form, () => {
      const size = piece.length === 1 ? 300_000 : 100_000;
      const start = form.startsWith("a block") ? `${FENCE}ts\n` : "";
      const text = start + piece.repeat(size / piece.length) + last;
      const before = process.cpuUsage();
      waiting(text + "word ".repeat(size / 20), 16);
      expect(process.cpuUsage(before).user / 1000).toBeLessThan(700);
    }, 60_000);
});

it("costs no more for each character of a long text", () => {
  const start = process.cpuUsage();
  const pieces = [
    "{",
    "[",
    '{"name":',
    '[{"function":',
    `${T} `,
    `${T}\n`,
    `${J} x\n`,
    X,
    "<function=Bash>{",
    "<tool_call>",
  ];
  pieces.push(
    `{"a":\n${T}\n}\n`,
    "<function=Bash><parameter=p>",
    `${FENCE}\n`,
    "`",
    "<|x|>",
    '{"id":"'
  );
  for (const piece of pieces) waiting(piece.repeat(200_000 / piece.length), 20);
  expect(process.cpuUsage(start).user / 1000).toBeLessThan(10_000);
}, 60_000);

/**
 * Text that looks like the start of a call waits for the rest of the call. When no
 * call comes of it, the user gets every character of it, once and in the model's order.
 */
import { describe, expect, it } from "bun:test";

import { DefaultAPIFormat } from "../../../adapters/base-api-format.js";
import { createStreamingResponseHandler } from "./openai-sse.js";

const TOOLS = [
  {
    name: "Bash",
    input_schema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

const text = (content: string) => ({ content });
const thought = (reasoning_content: string) => ({ reasoning_content });
const bash = (args: string) => ({
  tool_calls: [
    { index: 0, id: "call_0", type: "function", function: { name: "Bash", arguments: args } },
  ],
});

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;

/** How the provider ends: a `finish_reason`, nothing at all, or an error inside the stream. */
type End = "stop" | "length" | "content_filter" | "tool_calls" | "none" | "error";

/** What the client gets, in its order: each block as `kind:payload`, then how the turn ended. */
async function answer(deltas: object[], end: End = "stop"): Promise<string[]> {
  const last =
    end === "none"
      ? ""
      : end === "error"
        ? frame({ error: { message: "upstream died" }, choices: [] })
        : frame({ choices: [{ delta: {}, finish_reason: end }] });
  const upstream =
    deltas.map((delta) => frame({ choices: [{ delta, finish_reason: null }] })).join("") + last;
  const response = createStreamingResponseHandler(
    { body: (s: ReadableStream, init?: any) => new Response(s, init) } as any,
    new Response(`${upstream}data: [DONE]\n\n`),
    new DefaultAPIFormat("test-model") as any,
    "test-model",
    null,
    undefined,
    TOOLS
  );

  const out: string[] = [];
  let open: number | null = null;
  let lastIndex = -1;
  for (const line of (await response.text()).split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const event = JSON.parse(line.slice("data: ".length));
    if (event.type === "content_block_start") {
      expect(open).toBeNull();
      expect(event.index).toBeGreaterThan(lastIndex);
      open = lastIndex = event.index;
      out.push(`${event.content_block.name ?? event.content_block.type}:`);
    } else if (event.type === "content_block_delta") {
      expect(event.index).toBe(open);
      const { text, thinking, partial_json } = event.delta;
      out[out.length - 1] += text ?? thinking ?? partial_json;
    } else if (event.type === "content_block_stop") {
      expect(event.index).toBe(open);
      open = null;
    } else if (event.type === "message_delta") {
      expect(open).toBeNull();
      out.push(event.delta.stop_reason);
    } else if (event.type === "error") {
      expect(open).toBeNull();
      out.push("error");
    }
  }
  return out;
}

const LS = '{"name":"Bash","arguments":{"command":"ls"}}';
const CALL = `<tool_call>${LS}</tool_call>`;
const LS_BLOCK = 'Bash:{"command":"ls"}';

/** Texts that begin like a call and are none, in the pieces the provider sends. */
const noCalls: [form: string, pieces: string[]][] = [
  ["a JSON call without its end", ["Look.\n", '{"name":"Bash","arguments":{"command":']],
  ["a function tag in a sentence", ["The form is ", "<function=example>", " and so on."]],
  ["a <tool_call> tag in a sentence", ["Models write ", "<tool_call>", " around JSON."]],
  ["text and tag in one piece", ["Models write <tool_call> around JSON."]],
  ["a call to a tool nobody advertised", ["Hi ", CALL.replace("Bash", "Nope"), " ok"]],
];

describe("openai-sse: held text that is no call reaches the client", () => {
  const ends: [end: End, stopReason: string][] = [
    ["stop", "end_turn"],
    ["length", "max_tokens"],
    ["content_filter", "refusal"],
    ["none", "max_tokens"],
    ["error", "max_tokens"],
  ];
  for (const [form, pieces] of noCalls) {
    it(form, async () => {
      for (const [end, stopReason] of ends) {
        expect(await answer(pieces.map(text), end)).toEqual([
          `text:${pieces.join("")}`,
          stopReason,
        ]);
      }
    });
  }

  it("goes out whole when it gets too long to wait", async () => {
    const pieces = ["Start ", "<tool_call> A ", "x".repeat(600), "y".repeat(600), " end"];
    for (const [end, stopReason] of ends) {
      expect(await answer(pieces.map(text), end)).toEqual([`text:${pieces.join("")}`, stopReason]);
    }
  });
});

describe("openai-sse: thinking that arrives while text is held", () => {
  it("stays behind the text it followed", async () => {
    const deltas = [text("A "), text("<tool_call> B"), thought("hm"), thought("m"), text(" C")];
    const blocks = ["text:A <tool_call> B", "thinking:hmm", "text: C"];
    expect(await answer(deltas)).toEqual([...blocks, "end_turn"]);
    expect(await answer(deltas, "error")).toEqual([...blocks, "max_tokens"]);

    const long = "x".repeat(1000);
    expect(await answer([...deltas, text(long), thought("done")])).toEqual([
      ...blocks.slice(0, 2),
      `text: C${long}`,
      "thinking:done",
      "end_turn",
    ]);
  });

  it("closes before held text when it came first", async () => {
    expect(await answer([thought("hm"), text("<tool_call> B")])).toEqual([
      "thinking:hm",
      "text:<tool_call> B",
      "end_turn",
    ]);
  });

  it("goes out before the call, without the held text", async () => {
    const fromText = [text("A "), text("<tool_call>"), thought("hm"), text(`${LS}</tool_call>`)];
    expect(await answer(fromText)).toEqual(["text:A ", "thinking:hm", LS_BLOCK, "tool_use"]);

    const structured = [text("A "), text("<tool_call>"), thought("hm"), bash('{"command":"ls"}')];
    expect(await answer(structured, "tool_calls")).toEqual([
      "text:A <tool_call>",
      "thinking:hm",
      LS_BLOCK,
      "tool_use",
    ]);
  });
});

describe("openai-sse: an answer that ends without a finish_reason", () => {
  const cut =
    "I write.\n<function=Bash>\n<parameter=command>\nls\n</parameter>\n<parameter=o>\nhalf";
  const inTags = "<function=Bash><parameter=command>ls</parameter></function>";
  for (const [form, content] of [
    ["a function that was cut off", cut],
    ["a function in a sentence", `Never send ${inTags} here.`],
    ["JSON in a sentence", `Never send ${LS} here.`],
  ]) {
    it(`is cut off behind ${form}, and keeps the text`, async () => {
      expect(await answer([text(content)], "none")).toEqual([`text:${content}`, "max_tokens"]);
      expect(await answer([text(content)])).toEqual([`text:${content}`, "end_turn"]);
    });
  }
  it("is cut prose when no tool of the client is named", async () => {
    const content = 'Look: <function=nope> and {"name":"Alice","age":3} and';
    expect(await answer([text(content)], "none")).toEqual([`text:${content}`, "max_tokens"]);
  });
});

describe("openai-sse: held text that is a call, or stands beside one", () => {
  it("is not sent as text", async () => {
    expect(await answer([text("A "), text(CALL)])).toEqual(["text:A ", LS_BLOCK, "tool_use"]);
    expect(await answer([text("A "), text(CALL)], "length")).toEqual([
      "text:A ",
      LS_BLOCK,
      "max_tokens",
    ]);
  });

  it("is not sent as text when the turn fails and the call is suppressed", async () => {
    for (const end of ["error", "none"] as const) {
      expect(await answer([text("A "), text(CALL)], end)).toEqual(["text:A ", "max_tokens"]);
      // Nothing visible is left, so the client asks again.
      expect(await answer([text(CALL)], end)).toEqual(["error"]);
    }
  });

  it("is not sent as text when the provider sends a call of its own", async () => {
    const own = bash('{"command":"ls"}');
    const answers: [before: string, after: string, text: string][] = [
      ['<tool_call>{"name":"Bash"', "", 'A <tool_call>{"name":"Bash"'],
      [`${CALL}\nB`, "", "A \nB"],
      ["B", ` C\n${CALL}`, "A B C\n"],
      ["<tool_call> B", " C", "A <tool_call> B C"],
      ["{", " C", "A { C"],
    ];
    for (const [before, after, words] of answers) {
      const deltas = [text("A "), text(before), own, text(after)];
      for (const end of ["tool_calls", "stop"] as const) {
        expect(await answer(deltas, end)).toEqual([`text:${words}`, LS_BLOCK, "tool_use"]);
      }
    }
  });
});

describe("openai-sse: a call of the provider behind an open call in the text", () => {
  const FENCE = "```";
  const OPEN = "<function=Bash><parameter=command>ls";
  const prose = "I found the cause: the timeout is 5 s, not 50 s. ".repeat(50);
  const own = bash('{"command":"ls"}');
  /** Nothing in these is a complete call. */
  const opens: [form: string, text: string][] = [
    ["in inline code", `Qwen writes \`${OPEN}\` in its text.`],
    ["in a block of another language", `${FENCE}ts\nconst re = /${OPEN}/;\n${FENCE}`],
    ["in a table", `| Qwen | \`${OPEN}\` |`],
    ["in a sentence", `It writes ${OPEN} and goes on.`],
    ["at the start of a line", OPEN],
    ["JSON in a sentence", `It stops at <tool_call>${LS.slice(0, 27)} and nothing follows.`],
    ["JSON on a line", LS.slice(0, 27)],
    ["JSON in a block", `${FENCE}json\n${LS.slice(0, 27)}\n${FENCE}`],
  ];
  /** The text in pieces of a random length up to this one. */
  const inPieces = (content: string, most: number, next: () => number) => {
    const pieces: string[] = [];
    for (let at = 0; at < content.length; at += pieces[pieces.length - 1].length)
      pieces.push(content.slice(at, at + 1 + Math.floor(next() * most)));
    return pieces.map(text);
  };

  for (const [form, open] of opens) {
    it(`${form} comes behind all of the text`, async () => {
      for (const content of [open, `Hi. ${open}`, `Hi.\n\n${open}\n\n${prose}`]) {
        const deltas = [...inPieces(content, 12, () => 1), own];
        for (const end of ["tool_calls", "stop"] as const)
          expect(await answer(deltas, end)).toEqual([`text:${content}`, LS_BLOCK, "tool_use"]);
      }
    });
  }

  it("leaves out nothing but the text of complete calls", async () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const oneOf = <T>(all: T[]) => all[Math.floor(next() * all.length)];
    const words = ["Hi.", "a < b and {x", "- one\n- two", "`code` and [1, 2]", prose];
    for (let turn = 0; turn < 1500; turn++) {
      const parts = Array.from({ length: 1 + Math.floor(next() * 5) }, () => {
        const kind = next();
        if (kind < 0.25) return { content: CALL, isCall: true };
        return { content: kind < 0.6 ? oneOf(opens)[1] : oneOf(words), isCall: false };
      });
      // What the client gets: the words between two calls, when there are any.
      const between = [""];
      for (const { content, isCall } of parts) {
        if (isCall) between.push("\n\n");
        else between[between.length - 1] += `${content}\n\n`;
      }
      const shown = between.filter((part) => part.trim() !== "").join("");
      const content = parts.map((part) => `${part.content}\n\n`).join("");
      const after = shown && oneOf(["", "I wait."]);
      const deltas = [...inPieces(content, oneOf([1, 12, 5000]), next), own, text(after)];
      const texts = shown && [`text:${shown}${after}`];
      expect(await answer(deltas, "tool_calls")).toEqual([...texts, LS_BLOCK, "tool_use"]);
    }
  }, 60_000);
});

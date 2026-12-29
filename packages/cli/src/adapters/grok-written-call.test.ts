/**
 * Grok can write a call as <xai:function_call> text. No parser runs such a call, so the client has
 * to get the text: in one piece, letter by letter, and when the answer ends inside of it.
 */
import { describe, expect, it } from "bun:test";

import { createStreamingResponseHandler } from "../handlers/shared/stream-parsers/openai-sse.js";
import { GrokModelDialect } from "./grok-model-dialect.js";

const CALL =
  '<xai:function_call name="Bash"><xai:parameter name="command">ls</xai:parameter></xai:function_call>';
const TOOLS = [
  { name: "Bash", input_schema: { type: "object", properties: { command: { type: "string" } } } },
];

/** The text and the names of the calls that the client gets for an answer in these pieces. */
async function answer(pieces: string[]): Promise<{ text: string; calls: string[] }> {
  const frame = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;
  const upstream = `${pieces.map((content) => frame({ content }, null)).join("")}${frame({}, "stop")}data: [DONE]\n\n`;
  const response = createStreamingResponseHandler(
    { body: (s: ReadableStream, init?: ResponseInit) => new Response(s, init) } as never,
    new Response(upstream),
    new GrokModelDialect("grok-4") as never,
    "grok-4",
    null,
    undefined,
    TOOLS
  );
  const result = { text: "", calls: [] as string[] };
  for (const line of (await response.text()).split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const event = JSON.parse(line.slice("data: ".length));
    if (event.content_block?.type === "tool_use") result.calls.push(event.content_block.name);
    result.text += event.delta?.text ?? "";
  }
  return result;
}

describe("a call that Grok writes as xai:function_call text", () => {
  for (const [form, text] of [
    ["alone", CALL],
    ["in a sentence", `Never send ${CALL}, it restarts the machine.`],
    ["between lines of words", ` I look.\n${CALL}\n\nDone. `],
    ["two of them", `${CALL}\n${CALL}`],
    ["cut off", CALL.slice(0, 60)],
  ]) {
    it(`reaches the client as text: ${form}`, async () => {
      expect(await answer([text])).toEqual({ text, calls: [] });
      expect(await answer(text.split(""))).toEqual({ text, calls: [] });
      expect(await answer([text.slice(0, 30), text.slice(30)])).toEqual({ text, calls: [] });
    });
  }
});

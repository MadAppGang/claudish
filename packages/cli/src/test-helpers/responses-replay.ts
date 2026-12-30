/**
 * Two requests of one conversation on a Responses provider, without a server:
 * a captured response goes through the real stream parser, and the Claude
 * message it produced goes back through the real converter and adapter.
 */

import { readFileSync } from "node:fs";
import type { Context } from "hono";
import { CodexAPIFormat } from "../adapters/codex-api-format.js";
import { collectSseMessage } from "../handlers/shared/collect-sse-message.js";
import { convertMessagesToOpenAI } from "../handlers/shared/format/openai-messages.js";
import { createResponsesStreamHandler } from "../handlers/shared/stream-parsers/openai-responses-sse.js";

// biome-ignore lint/suspicious/noExplicitAny: Responses events and items are untyped JSON
export type ResponsesJson = Record<string, any>;
export type ClaudeBlock = Record<string, unknown>;

const captures = new URL("../test-fixtures/sse-responses/", import.meta.url);

/** The events of a capture; some hosts write `data:` with no space after it. */
export function readCapture(name: string): ResponsesJson[] {
  return readFileSync(new URL(name, captures), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("data:") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(5)));
}

export function sseBody(events: ResponsesJson[]): string {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** Every event of the nth output item of `type`, from its start to its end. */
export function itemEvents(events: ResponsesJson[], type: string, nth = 0): ResponsesJson[] {
  const added = events.filter(
    (e) => e.type === "response.output_item.added" && e.item.type === type
  )[nth];
  if (!added) throw new Error(`the capture has no ${type} item number ${nth}`);
  return events.filter((e) => e.item?.id === added.item.id || e.item_id === added.item.id);
}

/** The event that ends the response. */
export function terminalEvent(events: ResponsesJson[]): ResponsesJson {
  const end = events.find(
    (e) => e.type === "response.completed" || e.type === "response.incomplete"
  );
  if (!end) throw new Error("the capture has no terminal event");
  return end;
}

/** A captured message item saying `text` instead, under its own item id. */
export function withText(message: ResponsesJson[], id: string, text: string): ResponsesJson[] {
  const oneDelta = message.filter(
    (e, i) =>
      e.type !== "response.output_text.delta" ||
      i === message.findIndex((m) => m.type === "response.output_text.delta")
  );
  return structuredClone(oneDelta).map((e) => {
    if (e.item) {
      e.item.id = id;
      for (const part of e.item.content) part.text = text;
    }
    if (e.item_id) e.item_id = id;
    if (e.type === "response.output_text.delta") e.delta = text;
    if (e.type === "response.output_text.done") e.text = text;
    if (e.type === "response.content_part.done") e.part.text = text;
    return e;
  });
}

/** The content blocks Claude Code receives for a response sent by `origin`. */
export async function claudeContentOf(
  events: ResponsesJson[],
  origin: string
): Promise<ClaudeBlock[]> {
  const sse = createResponsesStreamHandler({} as Context, new Response(sseBody(events)), {
    modelName: "capture-model",
    replayOrigin: origin,
  });
  return (await collectSseMessage(sse, "capture-model")).content;
}

/** Claude Code's next messages: the answer it was given, then every tool's result. */
export function nextClaudeMessages(content: ClaudeBlock[]) {
  return [
    { role: "user", content: [{ type: "text", text: "Read the docs" }] },
    { role: "assistant", content },
    {
      role: "user",
      content: content
        .filter((block) => block.type === "tool_use")
        .map((block) => ({ type: "tool_result", tool_use_id: block.id, content: "done" })),
    },
  ];
}

/** The `input` of the next request when it goes to `origin`. */
export function nextInput(content: ClaudeBlock[], origin: string): ResponsesJson[] {
  return inputFor(nextClaudeMessages(content), origin);
}

/** The `input` of a request carrying `messages` when it goes to `origin`. */
export function inputFor(messages: ClaudeBlock[], origin: string): ResponsesJson[] {
  const request = { model: "capture-model", messages };
  const adapter = new CodexAPIFormat("capture-model", undefined, { codexExtras: false });
  adapter.replayOrigin = origin;
  return adapter.buildPayload(request, convertMessagesToOpenAI(request, "capture-model"), []).input;
}

/** What the model itself produced, in the order it is replayed. */
export function modelItems(input: ResponsesJson[]): ResponsesJson[] {
  return input.filter(
    (item) =>
      item.type === "reasoning" ||
      item.type === "function_call" ||
      (item.type === "message" && item.role === "assistant")
  );
}

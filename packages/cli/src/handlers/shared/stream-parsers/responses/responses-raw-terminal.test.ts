/** A raw `providerChunk` hook may change an event; the leg must judge its end by what was committed. */

import { expect, test } from "bun:test";
import type { Context } from "hono";
import { createResponsesStreamHandler } from "../openai-responses-sse.js";

type Event = { type: string; [key: string]: unknown };
const frame = (event: Event) => `data: ${JSON.stringify(event)}\n\n`;
const TEXT = frame({ type: "response.output_text.delta", delta: "answer" });

/** The turn's failures and stop reason, with every event of type `from` committed as `to`. */
async function run(sse: string, from: string, to: string) {
  const failures: string[] = [];
  const body = await createResponsesStreamHandler({} as Context, new Response(sse), {
    modelName: "m",
    onApiError: (code) => failures.push(code),
    raw: {
      chunk: <T>(chunk: T): T => {
        const event = chunk as Event;
        return (event.type === from ? { ...event, type: to } : event) as T;
      },
      streamEnd: async () => {},
    },
  }).text();
  return { failures: failures.length, stopReason: body.match(/"stop_reason":"(\w+)"/)?.[1] };
}

test("a terminal event the hook took away does not finish the response", async () => {
  const sse = TEXT + frame({ type: "response.completed", response: {} });
  expect(await run(sse, "response.completed", "hook.note")).toEqual({
    failures: 1,
    stopReason: "max_tokens",
  });
});

test("a terminal event the hook made finishes it", async () => {
  const sse = TEXT + frame({ type: "vendor.finished", response: {} });
  expect(await run(sse, "vendor.finished", "response.completed")).toEqual({
    failures: 0,
    stopReason: "end_turn",
  });
});

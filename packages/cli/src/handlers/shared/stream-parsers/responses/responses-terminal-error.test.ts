/**
 * An error the provider will repeat on every attempt, inside a 200 Responses stream.
 * Claude Code shows it once and sends no second request when it arrives as an SSE
 * `invalid_request_error` after a finished content block.
 */
import { describe, expect, test } from "bun:test";
import { inBandErrorCodeKey } from "../../../../in-band-api-error.js";
import { createResponsesStreamHandler } from "../openai-responses-sse.js";

type Json = Record<string, any>;

const frame = (event: Json) => `data: ${JSON.stringify(event)}\n\n`;
const CREATED = frame({ type: "response.created", response: { id: "r", status: "in_progress" } });
const text = (delta: string) => frame({ type: "response.output_text.delta", delta });
const toolStart = (id: string) =>
  frame({
    type: "response.output_item.added",
    item: { type: "function_call", id, call_id: id, name: "Bash" },
  });
const toolDone = (id: string, args: string) =>
  frame({
    type: "response.output_item.done",
    item: { type: "function_call", id, call_id: id, name: "Bash", arguments: args },
  });
const refusal = (code: string, message: string) =>
  frame({ type: "error", error: { type: "invalid_request", code, message } });
const POLICY = refusal("cyber_policy", "This content was flagged.");

async function run(sse: string) {
  const failures: Array<[string, string]> = [];
  const wire = await createResponsesStreamHandler({} as any, new Response(sse), {
    modelName: "m",
    onApiError: (code, message) => failures.push([code, message]),
  }).text();
  const events: Json[] = wire
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)))
    .filter((event) => event.type !== "ping");
  return { events, failures };
}

const ofType = (events: Json[], type: string) => events.filter((event) => event.type === type);

describe("a terminal error inside a Responses stream", () => {
  test("nothing written: one empty finished text block, then invalid_request_error", async () => {
    const { events, failures } = await run(CREATED + POLICY);
    expect(events.slice(1)).toEqual([
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_stop", index: 0 },
      {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "cyber_policy: This content was flagged.",
        },
      },
    ]);
    expect(failures).toEqual([["cyber_policy", "This content was flagged."]]);
  });

  test("after text: the text block is closed and no empty block is added", async () => {
    const { events, failures } = await run(CREATED + text("I will look") + POLICY);
    expect(ofType(events, "content_block_start")).toHaveLength(1);
    expect(ofType(events, "content_block_stop")).toHaveLength(1);
    expect(events.at(-1)?.error.type).toBe("invalid_request_error");
    expect(ofType(events, "message_stop")).toEqual([]);
    expect(failures).toHaveLength(1);
  });

  test("beside a tool call that was cut off: the call stays open", async () => {
    const { events } = await run(CREATED + toolStart("cut") + POLICY);
    // Block 0 is the call; the finished block is the empty text after it.
    expect(ofType(events, "content_block_stop").map((event) => event.index)).toEqual([1]);
    expect(events.at(-1)?.error.type).toBe("invalid_request_error");
  });

  test("after a complete tool call: tool_use, recorded as a failure", async () => {
    const { events, failures } = await run(
      CREATED + toolStart("ok") + toolDone("ok", '{"command":"ls"}') + POLICY
    );
    expect(ofType(events, "error")).toEqual([]);
    expect(ofType(events, "message_delta").map((event) => event.delta.stop_reason)).toEqual([
      "tool_use",
    ]);
    expect(failures).toHaveLength(1);
  });

  test("an error with neither code nor type: its message alone", async () => {
    const { events } = await run(
      CREATED + frame({ type: "error", error: { message: "Request refused." } })
    );
    expect(events.at(-1)?.error.message).toBe("Request refused.");
  });

  test("a context overflow with neither code nor type: the advice alone", async () => {
    const { events } = await run(
      CREATED + frame({ type: "error", error: { message: "maximum context length is 1000" } })
    );
    expect(events.at(-1)?.error.message).toStartWith("Context limit reached.");
  });

  test("a transient error with neither code nor type: its message alone", async () => {
    const { events } = await run(
      CREATED + frame({ type: "error", error: { message: "Overloaded. Please try again later." } })
    );
    expect(events.at(-1)?.error).toEqual({
      type: expect.stringMatching(/^(api|overloaded)_error$/),
      message: "Overloaded. Please try again later.",
    });
  });

  test("the reported code keys the token file's record", async () => {
    const { failures } = await run(CREATED + refusal("credit_balance_exhausted", "Top up."));
    expect(inBandErrorCodeKey(failures[0][0])).toBe("credit_balance_exhausted");
  });
});

/** What the collector answers for a stream that broke before its message_stop. */

import { describe, expect, test } from "bun:test";
import {
  collectSseMessage,
  sseResponseToJson,
  statusForStreamErrorType,
} from "./collect-sse-message.js";

const sse = (...events: unknown[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
const text = (index: number, value: string) => [
  { type: "content_block_start", index, content_block: { type: "text", text: value } },
  { type: "content_block_stop", index },
];
const tool = (index: number, partial_json: string, closed: boolean) => [
  {
    type: "content_block_start",
    index,
    content_block: { type: "tool_use", id: `t${index}`, name: "Bash", input: {} },
  },
  { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } },
  ...(closed ? [{ type: "content_block_stop", index }] : []),
];
const end = (stop_reason: string) => [
  { type: "message_delta", delta: { stop_reason } },
  { type: "message_stop" },
];
const CALL = { type: "tool_use", id: "t0", name: "Bash", input: { a: 1 } };

test("a permission error is a 403 and a rate limit a 429", () => {
  expect(statusForStreamErrorType("permission_error")).toBe(403);
  expect(statusForStreamErrorType("rate_limit_error")).toBe(429);
});

describe("a tool block that never closed", () => {
  test("is dropped beside a complete call", async () => {
    const m = await collectSseMessage(
      sse(...tool(0, '{"a":1}', true), ...tool(1, '{"b":2}', false), ...end("tool_use")),
      "m"
    );
    expect(m.content).toEqual([CALL]);
    expect(m.stop_reason).toBe("tool_use");
  });

  test("is dropped behind text, and tool_use with no call left becomes max_tokens", async () => {
    for (const reason of ["max_tokens", "tool_use"]) {
      const m = await collectSseMessage(
        sse(...text(0, "ok"), ...tool(1, "{", false), ...end(reason)),
        "m"
      );
      expect(m.content).toEqual([{ type: "text", text: "ok" }]);
      expect(m.stop_reason).toBe("max_tokens");
    }
  });

  test("alone under max_tokens leaves an answer without a call", async () => {
    const m = await collectSseMessage(sse(...tool(0, '{"a":', false), ...end("max_tokens")), "m");
    expect(m.content.filter((block) => block.type === "tool_use")).toEqual([]);
    expect(m.stop_reason).toBe("max_tokens");
  });

  test("alone under tool_use leaves nothing: an api_error", async () => {
    const r = await sseResponseToJson(sse(...tool(0, "{", false), ...end("tool_use")), "m");
    expect(r.status).toBe(500);
  });
});

describe("no stop reason and no message_stop", () => {
  test("text is a cut-off answer", async () => {
    const m = await collectSseMessage(sse(...text(0, "half an ans")), "m");
    expect(m.content).toEqual([{ type: "text", text: "half an ans" }]);
    expect(m.stop_reason).toBe("max_tokens");
  });

  test("a complete call is tool_use", async () => {
    const m = await collectSseMessage(sse(...tool(0, '{"a":1}', true)), "m");
    expect(m.content).toEqual([CALL]);
    expect(m.stop_reason).toBe("tool_use");
  });

  test("nothing, an empty body and no body are an api_error", async () => {
    for (const response of [sse({ type: "message_start" }), sse(), new Response(null)]) {
      const r = await sseResponseToJson(response, "m");
      expect(r.status).toBe(500);
      expect(((await r.json()) as any).error.type).toBe("api_error");
    }
  });
});

test("message_stop without a stop reason is still a complete turn", async () => {
  const m = await collectSseMessage(sse(...text(0, "done"), { type: "message_stop" }), "m");
  expect(m.stop_reason).toBe("end_turn");
});

/**
 * `is_free_model` of a turn whose cost is 0 because nobody measured it: a chat stream with
 * only a tool call and no usage has no priced input and no counted output.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import type { ProviderTransport } from "../providers/transport/types.js";
import { isolatedFile } from "../test-helpers/claude-behaviour.js";

await isolatedFile(import.meta, async () => {
  const { Hono } = await import("hono");
  const { DefaultAPIFormat } = await import("../adapters/base-api-format.js");
  const { ComposedHandler } = await import("./composed-handler.js");
  const stats = await import("../stats.js");

  const MODEL = "test-model";
  const TOOL_CALL = [
    {
      index: 0,
      id: "call_1",
      type: "function",
      function: { name: "Read", arguments: '{"file_path":"/a"}' },
    },
  ];
  const chunk = (delta: unknown, finish_reason: string | null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const BODY = `${chunk({ tool_calls: TOOL_CALL }, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`;

  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  let tokenFiles = 0;

  /** The stats record of one tool-only turn without usage on `provider`. */
  async function statsOf(provider: string, requestRole?: "advisor") {
    process.env.CLAUDISH_TOKEN_FILE = join(process.env.HOME!, `tokens-${tokenFiles++}.json`);
    globalThis.fetch = (async () =>
      new Response(BODY, {
        headers: { "content-type": "text/event-stream" },
      })) as unknown as typeof fetch;
    const events: Array<Parameters<typeof stats.recordStats>[0]> = [];
    const observer = spyOn(stats, "recordStats").mockImplementation((event) => {
      events.push(event);
    });
    const transport = {
      name: provider,
      displayName: provider,
      streamFormat: "openai-sse",
      getEndpoint: () => "https://unpriced.invalid/v1/chat/completions",
      getHeaders: async () => ({}),
    } as unknown as ProviderTransport;
    const handler = new ComposedHandler(transport, MODEL, MODEL, 0, {
      adapter: new DefaultAPIFormat(MODEL),
      ...(requestRole ? { requestRole } : {}),
    });
    try {
      const app = new Hono();
      app.post("/", (c) =>
        handler.handle(c, {
          model: MODEL,
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
          tools: [
            {
              name: "Read",
              input_schema: { type: "object", properties: { file_path: { type: "string" } } },
            },
          ],
        })
      );
      const response = await app.request("/", {
        method: "POST",
        headers: { "x-claudish-no-recovery": "1" },
      });
      expect(await response.text()).toContain('"type":"tool_use"');
    } finally {
      await handler.shutdown();
      observer.mockRestore();
    }
    expect(events).toHaveLength(1);
    return events[0];
  }

  test("a metered model is not reported as free", async () => {
    expect(await statsOf("openai")).toMatchObject({ estimated_cost: 0, is_free_model: false });
  });

  test("nor is one whose handler writes no token file", async () => {
    expect(await statsOf("openai", "advisor")).toMatchObject({
      estimated_cost: 0,
      is_free_model: false,
    });
  });

  test("a subscription still is", async () => {
    expect(await statsOf("kimi-coding")).toMatchObject({ estimated_cost: 0, is_free_model: true });
  });
});

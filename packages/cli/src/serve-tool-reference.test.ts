/**
 * `claudish serve` with a slot on the Claude API: a `ToolSearch` result's
 * `tool_reference` and the deferred tool it names reach api.anthropic.com as the
 * client sent them. The API then gives the model the tool's definition.
 */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KEY, isolatedFile } from "./test-helpers/claude-behaviour.js";

/** A model the catalog test data publishes on the Claude API. */
const MODEL = "claude-opus-5-5";

await isolatedFile(import.meta, async () => {
  process.env.ANTHROPIC_API_KEY = KEY;
  const { createProxyServer } = await import("./proxy-server.js");
  const { serveProxyOptions } = await import("./serve-command.js");
  const catalog = JSON.parse(
    readFileSync(
      new URL("./test-fixtures/catalog-v3/wire-g-20261012101007285-7770c36e.json", import.meta.url),
      "utf8"
    )
  );
  const dir = join(process.env.HOME as string, ".claudish");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "cloud-models-catalog-v3.json"),
    JSON.stringify({ ...catalog, lastUpdated: new Date().toISOString() })
  );

  test("a slot on the Claude API sends the tool reference unchanged", async () => {
    const realFetch = globalThis.fetch;
    const sent: { url: string; body: any }[] = [];
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://api.anthropic.com/")) throw new Error("unexpected request");
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return Response.json(
        { type: "error", error: { type: "invalid_request_error", message: "stop here" } },
        { status: 400 }
      );
    }) as typeof fetch;

    const slot = "desktop-slot";
    const messages = [
      { role: "user", content: [{ type: "text", text: "load it" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_1", name: "ToolSearch", input: { query: "WebFetch" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [{ type: "tool_reference", tool_name: "WebFetch" }],
          },
        ],
      },
    ];
    const tools = [
      { name: "ToolSearch", description: "Finds tools.", input_schema: { type: "object" } },
      {
        name: "WebFetch",
        description: "Reads a page.",
        input_schema: { type: "object" },
        defer_loading: true,
      },
    ];

    const proxy = await createProxyServer(0, undefined, undefined, false, KEY, undefined, {
      ...serveProxyOptions(
        new Map([[slot, { provider: "anthropic", model: MODEL }]]),
        [slot],
        false
      ),
      quiet: true,
    });
    try {
      await realFetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: slot, max_tokens: 64, stream: true, tools, messages }),
      }).then((response) => response.text());
    } finally {
      globalThis.fetch = realFetch;
      await proxy.shutdown();
    }

    expect(sent.map(({ url }) => url)).toEqual(["https://api.anthropic.com/v1/messages"]);
    expect(sent[0].body.model).toBe(MODEL);
    expect(sent[0].body.messages).toEqual(messages);
    expect(sent[0].body.tools).toEqual(tools);
  }, 30_000);
});

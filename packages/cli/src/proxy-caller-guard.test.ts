import { expect, test } from "bun:test";
import { join } from "node:path";
import { KEY, isolatedFile, put } from "./test-helpers/claude-behaviour.js";

await isolatedFile(import.meta, async () => {
  const { createProxyServer } = await import("./proxy-server.js");
  const { redactSecrets } = await import("./redact.js");
  const { serveCommand } = await import("./serve-command.js");

  /** A token `redactSecrets` knows by value only: it has none of the known shapes. */
  const TOKEN = "chosen_by_the_client_and_long_enough_to_use";

  test("shutdown releases the caller token's redaction lease", async () => {
    const proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      callerToken: TOKEN,
    });
    const text = `a line with ${TOKEN} in it`;
    try {
      expect(redactSecrets(text)).not.toContain(TOKEN);
    } finally {
      await proxy.shutdown();
    }
    expect(redactSecrets(text)).toBe(text);
  }, 30_000);

  test("a credential header sent twice with the token is not forwarded", async () => {
    const received: Headers[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        received.push(req.headers);
        await req.text();
        return Response.json({
          id: "msg_fake",
          type: "message",
          role: "assistant",
          model: "claude-opus-5",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: "end_turn",
        });
      },
    });
    process.env.CLAUDISH_TEST_UPSTREAM = upstream.url.origin;
    const proxy = await createProxyServer(0, undefined, undefined, false, KEY, undefined, {
      callerToken: TOKEN,
      apiBillingOptIn: true,
    });
    const send = async (...credentials: Array<[string, string]>) => {
      const headers = new Headers({ "content-type": "application/json" });
      for (const [name, value] of credentials) headers.append(name, value);
      const response = await fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "claude-opus-5",
          max_tokens: 1,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      await response.text();
      return { status: response.status, sent: received.pop() };
    };
    try {
      const bearer = await send(
        ["authorization", `Bearer ${TOKEN}`],
        ["authorization", `Bearer ${TOKEN}`]
      );
      const apiKey = await send(["x-api-key", TOKEN], ["x-api-key", TOKEN]);
      for (const { status, sent } of [bearer, apiKey]) {
        expect(status).toBe(200);
        expect(JSON.stringify(sent)).not.toContain(TOKEN);
        expect(sent?.get("x-api-key")).toBe(KEY);
      }
      // Control: a credential that is not the token still goes upstream as sent.
      const other = await send(["x-api-key", "sk-ant-test-fake-client-key"]);
      expect(other.sent?.get("x-api-key")).toBe("sk-ant-test-fake-client-key");
    } finally {
      await proxy.shutdown();
      upstream.stop(true);
      delete process.env.CLAUDISH_TEST_UPSTREAM;
    }
  }, 30_000);

  test("serve takes CLAUDISH_SERVE_TOKEN out of its environment and accepts it", async () => {
    const home = process.env.HOME ?? "";
    const models = join(home, "models.json");
    put(models, [{ slot: "claude-sonnet-4-6", model: "fake-model", provider: "openrouter" }]);
    const spare = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = spare.port;
    await spare.stop(true);

    process.env.CLAUDISH_SERVE_TOKEN = TOKEN;
    // Never resolves: `serve` parks until its process ends, which this one does.
    void serveCommand(["--port", String(port), "--models", models]);

    const origin = `http://127.0.0.1:${port}`;
    const isUp = () =>
      fetch(`${origin}/health`).then(
        (r) => r.ok,
        () => false
      );
    const deadline = Date.now() + 15_000;
    while (!(await isUp()) && Date.now() < deadline) await Bun.sleep(50);

    const listing = (token: string) =>
      fetch(`${origin}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
    expect((await listing(TOKEN)).status).toBe(200);
    expect((await listing(`${TOKEN}x`)).status).toBe(403);
    expect("CLAUDISH_SERVE_TOKEN" in process.env).toBe(false);
  }, 30_000);
});

/**
 * A session that starts on a native Claude model can send some requests to another model
 * through a role mapping. Those requests must carry the level the session was started with,
 * not the one in the request. A real proxy, a server on 127.0.0.1 and a disposable home:
 * every other host is refused.
 */
import { expect, test } from "bun:test";
import { isolatedFile } from "./test-helpers/claude-behaviour.js";
import { runProgram, useSandbox } from "./test-helpers/model-lineup-blind.js";

await isolatedFile(import.meta, async () => {
  const sandbox = useSandbox();
  const proxyUrl = new URL("./proxy-server.js", import.meta.url).href;

  /** The effort the mapped endpoint receives for a request that asks for `high`. */
  async function effortReceived(effortOverride?: string): Promise<unknown> {
    const program = `
      const bodies = [];
      const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        if (req.method !== "POST") return Response.json({ data: [] });
        const body = await req.json();
        bodies.push(body);
        const chunk = (choices) => "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", model: body.model, choices }) + "\\n\\n";
        return new Response(
          chunk([{ index: 0, delta: { role: "assistant", content: "mapped answer" }, finish_reason: null }]) +
          chunk([{ index: 0, delta: {}, finish_reason: "stop" }]) + "data: [DONE]\\n\\n",
          { headers: { "content-type": "text/event-stream" } });
      } });
      await Bun.write(process.env.HOME + "/.claudish/config.json", JSON.stringify({ customEndpoints: { mapped: {
        kind: "simple", url: "http://127.0.0.1:" + upstream.port + "/v1", format: "openai", authScheme: "none",
        wire: { reasoning: { effort: { path: "/reasoning_effort" } } },
      } } }));
      const { createProxyServer } = await import(${JSON.stringify(proxyUrl)});
      const proxy = await createProxyServer(0, undefined, "claude-opus-5-5", false, undefined,
        { haiku: "mapped@local-model" },
        { quiet: true, hooks: false, effortOverride: ${JSON.stringify(effortOverride)} });
      const res = await fetch(proxy.url + "/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 16, stream: true,
          output_config: { effort: "high" }, messages: [{ role: "user", content: "hello" }] }),
      });
      await Bun.write(Bun.stdout, "@@result=" + JSON.stringify({ text: await res.text(), bodies }) + "\\n");
      process.exit(0);
    `;
    const result = await runProgram(sandbox().home, ["--eval", program], {}, 25_000);
    const line = result.stdout.split("\n").find((value) => value.startsWith("@@result="));
    if (!line) throw new Error(`no result: ${result.stdout}${result.stderr}`);
    const { text, bodies } = JSON.parse(line.slice("@@result=".length));
    expect(text).toContain("mapped answer");
    expect(bodies).toHaveLength(1);
    expect(bodies[0].model).toBe("local-model");
    return bodies[0].reasoning_effort;
  }

  test("a mapped request is sent at the level the session was started with", async () => {
    expect(await effortReceived("low")).toBe("low");
  }, 30_000);

  test("with no level for the session, a mapped request keeps its own", async () => {
    expect(await effortReceived()).toBe("high");
  }, 30_000);
});

/**
 * A model named by its web address (`http://host:port/<model>`), through a real
 * proxy to a server on 127.0.0.1: what the server receives (path, body, headers)
 * and what the caller is answered.
 *
 * The address belongs to whoever runs that server, so no key of the user and no
 * inbound credential may reach it, and a spec claudish cannot serve is refused,
 * never sent to another provider.
 *
 * Run: bun test packages/cli/src/providers/raw-url-model.blackbox.test.ts
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isolatedFile } from "../test-helpers/claude-behaviour.js";
import { fakeClaude, json, runProgram, useSandbox } from "../test-helpers/model-lineup-blind.js";

interface Arrived {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

interface Exchange {
  status: number;
  text: string;
  arrived: Arrived[];
}

interface Report {
  origin: string;
  exchanges: Exchange[];
}

const USER_KEYS = {
  OPENAI_API_KEY: "sk-user-openai-key-000000000000",
  OPENROUTER_API_KEY: "sk-or-v1-user-openrouter-key-0000",
  ANTHROPIC_API_KEY: "sk-ant-user-anthropic-key-0000000",
  OLLAMA_API_KEY: "user-ollama-key-0000000000",
};
const INBOUND_BEARER = "inbound-claude-code-bearer-000000";

await isolatedFile(import.meta, async () => {
  const sandbox = useSandbox();
  const proxyUrl = new URL("../proxy-server.js", import.meta.url).href;
  const loggerUrl = new URL("../logger.js", import.meta.url).href;

  /**
   * Posts one message per spec through one proxy. `$ORIGIN` in a spec is the fake
   * server's origin, `$HOST` its host and port, `$OFF` a host and port nothing
   * listens on. `kind` picks what the fake server answers beside Chat Completions.
   */
  async function exchange(
    specs: string[],
    kind: "models" | "ollama" | "chat-only" = "models"
  ): Promise<Report & { stderr: string }> {
    const program = `
      const arrived = [];
      const kind = ${JSON.stringify(kind)};
      const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
        const url = new URL(req.url);
        const text = req.method === "POST" ? await req.text() : "";
        const body = text ? JSON.parse(text) : null;
        arrived.push({ method: req.method, path: url.pathname + url.search, headers: Object.fromEntries(req.headers), body });
        if (kind === "ollama" && url.pathname === "/api/tags") return Response.json({ models: [{ name: "m" }] });
        if (kind === "ollama" && url.pathname === "/api/show") return Response.json({ model_info: { "llama.context_length": 65536 } });
        if (kind === "models" && /^(\\/gw)?\\/v1\\/models$/.test(url.pathname)) return Response.json({ data: [] });
        if (!/^(\\/gw)?\\/v1\\/chat\\/completions$/.test(url.pathname)) return new Response("not found", { status: 404 });
        const chunk = (choices, usage) => "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", model: body.model, choices, ...(usage ? { usage } : {}) }) + "\\n\\n";
        return new Response(
          chunk([{ index: 0, delta: { role: "assistant", content: "answer for " + body.model }, finish_reason: null }]) +
          chunk([{ index: 0, delta: {}, finish_reason: "stop" }]) +
          chunk([], { prompt_tokens: 1000000, completion_tokens: 1000000 }) + "data: [DONE]\\n\\n",
          { headers: { "content-type": "text/event-stream" } });
      } });
      const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const off = "127.0.0.1:" + closed.port;
      await closed.stop(true);
      const { initLogger } = await import(${JSON.stringify(loggerUrl)});
      initLogger(true, "debug");
      const { createProxyServer } = await import(${JSON.stringify(proxyUrl)});
      const proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, { quiet: true, hooks: false, requestNamesModel: true });
      const host = "127.0.0.1:" + upstream.port;
      const exchanges = [];
      for (const raw of ${JSON.stringify(specs)}) {
        const model = raw.replaceAll("$ORIGIN", "http://" + host).replaceAll("$HOST", host).replaceAll("$OFF", off);
        arrived.length = 0;
        const res = await fetch(proxy.url + "/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer ${INBOUND_BEARER}", "x-api-key": "${INBOUND_BEARER}" },
          body: JSON.stringify({ model, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hello" }] }),
        });
        exchanges.push({ status: res.status, text: await res.text(), arrived: [...arrived] });
      }
      await Bun.write(Bun.stdout, "@@result=" + JSON.stringify({ origin: "http://" + host, exchanges }) + "\\n");
      process.exit(0);
    `;
    const result = await runProgram(
      sandbox().home,
      ["--eval", program],
      { ...USER_KEYS, API_TIMEOUT_MS: "1000" },
      25_000
    );
    const line = result.stdout.split("\n").find((value) => value.startsWith("@@result="));
    expect(line, result.stdout + result.stderr).toBeDefined();
    return { ...JSON.parse(line!.slice("@@result=".length)), stderr: result.stderr };
  }

  const FORMS: Array<[spec: string, path: string, model: string]> = [
    ["$ORIGIN/llama3.2", "/v1/chat/completions", "llama3.2"],
    ["$ORIGIN/llama3.2/", "/v1/chat/completions", "llama3.2"],
    ["$ORIGIN/v1/llama3.2", "/v1/chat/completions", "llama3.2"],
    ["HTTP://$HOST/llama3.2", "/v1/chat/completions", "llama3.2"],
    ["custom-url@$ORIGIN/llama3.2", "/v1/chat/completions", "llama3.2"],
    ["custom-url@$ORIGIN/llama3.2:3", "/v1/chat/completions", "llama3.2:3"],
    ["$ORIGIN/llama3.2:3b", "/v1/chat/completions", "llama3.2:3b"],
    ["$ORIGIN/Qwen/Qwen3-8B", "/v1/chat/completions", "Qwen/Qwen3-8B"],
    ["$ORIGIN/v1/Qwen/Qwen3-8B", "/v1/chat/completions", "Qwen/Qwen3-8B"],
    ["$ORIGIN/gw/v1/llama3.2", "/gw/v1/chat/completions", "llama3.2"],
  ];

  test("every form of the address is answered by the server at that address", async () => {
    const { exchanges } = await exchange(FORMS.map(([spec]) => spec));
    for (const [i, [spec, path, model]] of FORMS.entries()) {
      const { status, text, arrived } = exchanges[i]!;
      expect(text, spec).toContain(`answer for ${model}`);
      expect(status, spec).toBe(200);
      const chats = arrived.filter((r) => r.method === "POST");
      expect(
        chats.map((r) => r.path),
        spec
      ).toEqual([path]);
      expect(chats[0]!.body, spec).toMatchObject({
        model,
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      });
    }
  }, 30_000);

  test("no request to the address carries a key", async () => {
    const { exchanges } = await exchange(["$ORIGIN/m", "custom-url@$ORIGIN/m"], "ollama");
    for (const { status, arrived } of exchanges) {
      expect(status).toBe(200);
      expect(arrived.length).toBeGreaterThan(1);
      for (const { headers } of arrived) {
        expect(Object.keys(headers)).not.toContain("authorization");
        expect(Object.keys(headers)).not.toContain("x-api-key");
        const sent = JSON.stringify(headers);
        for (const key of [...Object.values(USER_KEYS), INBOUND_BEARER]) {
          expect(sent).not.toContain(key);
        }
      }
    }
  }, 30_000);

  test("an Ollama server named with /v1 still gets num_ctx", async () => {
    // The window read from the server on the first request applies from the second.
    const { exchanges } = await exchange(["$ORIGIN/v1/llama3.2", "$ORIGIN/v1/llama3.2"], "ollama");
    const chat = exchanges[1]!.arrived.find((r) => r.path === "/v1/chat/completions");
    expect(chat?.body?.options).toEqual({ num_ctx: 65536 });
  }, 30_000);

  test("a server that lists no models is still called", async () => {
    const { exchanges } = await exchange(["$ORIGIN/m"], "chat-only");
    expect(exchanges[0]!.text).toContain("answer for m");
  }, 30_000);

  test("the token file shows no price", async () => {
    const { exchanges } = await exchange(["$ORIGIN/llama3.2"]);
    expect(exchanges[0]!.status).toBe(200);
    expect(json(sandbox().tokenFile)).toMatchObject({
      provider_name: "Custom URL",
      model_name: "llama3.2",
      is_free: true,
      total_cost: 0,
      input_per_m: 0,
      output_per_m: 0,
    });
  }, 30_000);

  test("an address with no model is refused and sent nowhere", async () => {
    const { origin, exchanges } = await exchange(["$ORIGIN", "$ORIGIN/", "$ORIGIN/v1"]);
    for (const { status, text, arrived } of exchanges) {
      expect(status).toBe(400);
      expect(text).toContain("names no model");
      expect(text).toContain(origin);
      expect(text).not.toMatch(/openrouter/i);
      expect(arrived).toEqual([]);
    }
  }, 30_000);

  test("an address with a user name, password or query is refused without repeating them", async () => {
    const { origin, exchanges, stderr } = await exchange([
      "http://user:PASSWORD-SECRET@$HOST/m",
      "$ORIGIN/m?key=QUERY-SECRET",
      "custom-url@http://user:PASSWORD-SECRET@$HOST/m?key=QUERY-SECRET",
      "http://user:PASSWORD-SECRET@$HOST/",
    ]);
    for (const { status, text, arrived } of exchanges) {
      expect(status).toBe(400);
      expect(text).toContain(origin);
      expect(text).not.toContain("SECRET");
      expect(arrived).toEqual([]);
    }
    expect(stderr).not.toContain("SECRET");
    for (const file of new Bun.Glob("**/*.{log,jsonl,json}").scanSync(sandbox().home)) {
      expect(readFileSync(`${sandbox().home}/${file}`, "utf8"), file).not.toContain("SECRET");
    }
  }, 30_000);

  test("--probe and a launch refuse a secret in the address without repeating it", async () => {
    const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
    const spec = "http://user:PASSWORD-SECRET@127.0.0.1:9/m?key=QUERY-SECRET";
    for (const args of [
      ["--probe", spec],
      ["--model", spec, "-p", "hello"],
    ]) {
      const result = await runProgram(sandbox().home, [entry, ...args], {
        ...fakeClaude(sandbox().home),
        ...USER_KEYS,
      });
      expect(result.code, args[0]).toBe(1);
      expect(result.stderr, args[0]).toContain("<a raw URL at http://127.0.0.1:9>");
      expect(result.stdout + result.stderr, args[0]).not.toContain("SECRET");
    }
  }, 60_000);

  test("a server that is off is reported with its address", async () => {
    const { exchanges } = await exchange(["http://$OFF/v1/llama3.2"]);
    const [{ status, text }] = exchanges as [Exchange];
    expect(status).toBe(400);
    expect(text).toMatch(/Cannot connect to Custom URL at http:\/\/127\.0\.0\.1:\d+\b/);
  }, 30_000);
});

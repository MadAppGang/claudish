/**
 * What a launch and its proxy do with a model named by its web address.
 *
 * Run: bun test packages/cli/src/providers/raw-url-chosen.blackbox.test.ts
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedFile } from "../test-helpers/claude-behaviour.js";
import { fakeClaude, json, runProgram, useSandbox } from "../test-helpers/model-lineup-blind.js";

interface Launch {
  /** The `--model` of the launch. */
  model?: string;
  /** The tier models of the launch. */
  tiers?: Record<string, string>;
  /** Slot id to model spec, as in the `--models` file of `claudish serve`. */
  slots?: Record<string, string>;
}

interface Exchange {
  status: number;
  text: string;
  /** `METHOD path` of every request the server at `$ORIGIN` received. */
  arrived: string[];
}

const ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));

await isolatedFile(import.meta, async () => {
  const sandbox = useSandbox();
  const proxyUrl = new URL("../proxy-server.js", import.meta.url).href;
  const loggerUrl = new URL("../logger.js", import.meta.url).href;

  /**
   * One proxy per launch, one message per requested model. `$ORIGIN` is a server
   * that answers, `$OTHER` a second one: `$ORIGIN/away/…` redirects there,
   * `$ORIGIN/near/…` to a path of its own.
   */
  async function exchange(
    launch: Launch,
    models: string[],
    path = "/v1/messages"
  ): Promise<{
    origin: string;
    other: string;
    otherGot: string[];
    exchanges: Exchange[];
    stderr: string;
  }> {
    const program = `
      const arrived = [], otherGot = [];
      const answer = async (req, list) => {
        const url = new URL(req.url);
        list.push(req.method + " " + url.pathname);
        const body = req.method === "POST" ? JSON.parse(await req.text()) : null;
        if (list === arrived && url.pathname.startsWith("/away/")) return new Response(null, { status: 307, headers: { location: "http://127.0.0.1:" + other.port + url.pathname.slice(5) } });
        if (list === arrived && url.pathname.startsWith("/near/")) return new Response(null, { status: 307, headers: { location: url.pathname.slice(5) } });
        if (url.pathname.endsWith("/models")) return Response.json({ data: [] });
        if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
        const chunk = (choices) => "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", model: body.model, choices }) + "\\n\\n";
        return new Response(
          chunk([{ index: 0, delta: { role: "assistant", content: "answer for " + body.model }, finish_reason: null }]) +
          chunk([{ index: 0, delta: {}, finish_reason: "stop" }]) + "data: [DONE]\\n\\n",
          { headers: { "content-type": "text/event-stream" } });
      };
      const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => answer(req, otherGot) });
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => answer(req, arrived) });
      const origin = "http://127.0.0.1:" + server.port;
      const fill = (v) => JSON.parse(JSON.stringify(v).replaceAll("$ORIGIN", origin));
      const launch = fill(${JSON.stringify(launch)});
      const { initLogger } = await import(${JSON.stringify(loggerUrl)});
      initLogger(true, "debug");
      const { createProxyServer } = await import(${JSON.stringify(proxyUrl)});
      const slotMap = launch.slots && new Map(Object.entries(launch.slots).map(([slot, model]) => [slot, { model, provider: null }]));
      const proxy = await createProxyServer(0, undefined, launch.model, false, undefined, launch.tiers, { hooks: false, ...(slotMap ? { slotMap } : {}) });
      const exchanges = [];
      for (const model of fill(${JSON.stringify(models)})) {
        arrived.length = 0;
        const res = await fetch(proxy.url + ${JSON.stringify(path)}, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hello" }] }),
        });
        exchanges.push({ status: res.status, text: await res.text(), arrived: [...arrived] });
      }
      await Bun.write(Bun.stdout, "@@result=" + JSON.stringify({ origin, other: "http://127.0.0.1:" + other.port, otherGot, exchanges }) + "\\n");
      process.exit(0);
    `;
    const result = await runProgram(
      sandbox().home,
      ["--eval", program],
      { API_TIMEOUT_MS: "1000" },
      25_000
    );
    const line = result.stdout.split("\n").find((value) => value.startsWith("@@result="));
    expect(line, result.stdout + result.stderr).toBeDefined();
    return { ...JSON.parse(line!.slice("@@result=".length)), stderr: result.stderr };
  }

  test("a redirect to another origin is not followed, one inside the origin is", async () => {
    const away = await exchange({ model: "$ORIGIN/away/v1/m" }, ["claude-x"]);
    expect(away.exchanges[0]!.status).toBe(400);
    expect(away.exchanges[0]!.text).toContain(away.other);
    expect(away.otherGot).toEqual([]);

    const near = await exchange({ model: "$ORIGIN/near/v1/m" }, ["claude-x"]);
    expect(near.exchanges[0]!.text).toContain("answer for m");
    expect(near.exchanges[0]!.arrived.slice(-2)).toEqual([
      "POST /near/v1/chat/completions",
      "POST /v1/chat/completions",
    ]);
  }, 60_000);

  /** Every file under the scratch home that holds `text`, except the fake Claude Code's own record. */
  function filesHolding(text: string): string[] {
    return [
      ...new Bun.Glob("**/*.{log,jsonl,json}").scanSync({ cwd: sandbox().home, dot: true }),
    ].filter((file) => readFileSync(join(sandbox().home, file), "utf8").includes(text));
  }

  test("a path before the model is shown nowhere: terminal, log, status line, probe", async () => {
    const served = await exchange({ slots: { "slot-a": "$ORIGIN/PATH-SECRET/v1/m" } }, ["slot-a"]);
    expect(served.exchanges[0]!.text).toContain("answer for m");
    expect(served.stderr).toContain(`slot slot-a → ${served.origin}/m`);
    const off = await exchange({ model: "http://127.0.0.1:9/PATH-SECRET/v1/m" }, ["claude-x"]);
    expect(off.exchanges[0]!.text).toContain("Cannot connect to Custom URL at http://127.0.0.1:9");
    const printed = [served.stderr, off.stderr, off.exchanges[0]!.text];

    const spec = "http://127.0.0.1:9/PATH-SECRET/v1/m";
    const claude = fakeClaude(sandbox().home);
    for (const args of [
      ["--probe", spec],
      ["--probe", spec, "--json"],
      ["-d", "--model", spec, "-p", "hello"],
    ]) {
      const result = await runProgram(sandbox().home, [ENTRY, ...args], claude, 40_000);
      printed.push(result.stdout, result.stderr);
    }
    expect(printed.join("\n")).not.toContain("PATH-SECRET");
    const record = json<{ env: Record<string, string> }>(claude.T_CHILD_RECORD!);
    expect(record.env.CLAUDISH_ACTIVE_MODEL_NAME).toBe("http://127.0.0.1:9/m");
    expect(record.env.ANTHROPIC_MODEL).toBe("http://127.0.0.1:9/m");
    expect(filesHolding("PATH-SECRET")).toEqual([]);
  }, 110_000);

  test("a launch refuses an address inside a chain and in --advisor", async () => {
    const claude = fakeClaude(sandbox().home);
    for (const [args, says] of [
      [["--model", "http://127.0.0.1:9/a+b"], "%2B"],
      [["--model", "http://127.0.0.1:9/a+pro"], "%2B"],
      [["--model", "ollama@x+http://127.0.0.1:9/a"], "stands alone"],
      [["--advisor", "http://127.0.0.1:9/m"], "customEndpoints"],
      [["--advisor", "http://user:PASSWORD-SECRET@127.0.0.1:9/m"], "customEndpoints"],
    ] as Array<[string[], string]>) {
      const result = await runProgram(sandbox().home, [ENTRY, ...args, "-p", "hello"], claude);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr, args.join(" ")).toContain(says);
      expect(result.stderr, args.join(" ")).toContain("http://127.0.0.1:9");
      expect(result.stderr).not.toContain("SECRET");
    }
  }, 60_000);
});

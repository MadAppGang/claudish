/**
 * What the MCP tools do with a model named by its web address. A calling agent can
 * be misled by text it read, so an address runs only when the call says that the
 * user named it; otherwise nothing is sent there.
 *
 * Run: bun test packages/cli/src/mcp-raw-url.blackbox.test.ts
 */

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedFile } from "./test-helpers/claude-behaviour.js";
import { childEnv, useSandbox } from "./test-helpers/model-lineup-blind.js";

const ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));

await isolatedFile(import.meta, async () => {
  const sandbox = useSandbox();

  test("an address the user is not said to have named gets no request", async () => {
    const arrived: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        arrived.push(path);
        if (!path.endsWith("/chat/completions")) return Response.json({ data: [] });
        const chunk = {
          id: "x",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { content: "pong" }, finish_reason: "stop" }],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const work = join(sandbox().home, "work");
    mkdirSync(work);
    const bin = join(sandbox().home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "magmux"), "#!/bin/sh\necho 'magmux 0.99.0'\n", { mode: 0o755 });
    const env = childEnv(sandbox().home);
    const child = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--mcp"], {
      cwd: work,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    const answerTo = async (id: number): Promise<{ result: Record<string, unknown> }> => {
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) {
          const { value, done } = await lines.read();
          if (done) throw new Error("the MCP server ended");
          buffer += value;
          continue;
        }
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (message.id === id) return message;
      }
    };
    let nextId = 1;
    const send = (message: object) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      child.stdin.flush();
    };
    const request = (method: string, params: object) => {
      const id = nextId++;
      send({ id, method, params });
      return answerTo(id);
    };
    const call = async (name: string, args: object) =>
      JSON.stringify((await request("tools/call", { name, arguments: args })).result);

    try {
      await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      });
      send({ method: "notifications/initialized" });

      const origin = `http://127.0.0.1:${server.port}`;
      const model = `${origin}/PATH-SECRET/v1/m`;
      const calls: Array<[string, object]> = [
        ["run_prompt", { model, prompt: "ping" }],
        ["run_prompt", { model, prompt: "ping", user_required_provider: true }],
        ["team", { mode: "run", path: join(work, "run"), models: [model], input: "ping" }],
        ["team", { mode: "judge", path: join(work, "run"), models: ["internal"], judges: [model] }],
        ["compare_models", { models: [model], prompt: "ping" }],
        ["preflight", { models: [model] }],
      ];
      // The same address in the flags for the child, in each form.
      for (const claude_flags of [
        `--model-opus ${model}`,
        `--verbose --model-haiku custom-url@${model}`,
        `--model-subagent=${model}`,
      ]) {
        const own = { claude_flags, effort: "medium" };
        calls.push(
          ["create_session", { model: "ollama@legit", prompt: "ping", ...own }],
          [
            "team",
            {
              mode: "run",
              path: join(work, "run"),
              models: ["ollama@legit"],
              input: "ping",
              ...own,
            },
          ]
        );
      }
      for (const [name, args] of calls) {
        const answer = await call(name, args);
        expect(answer, name).toContain('"isError":true');
        expect(answer, name).toContain("unknown_model");
        expect(answer, name).toContain("user_required_model");
        expect(answer, name).toContain(origin);
        expect(answer, name).not.toContain("SECRET");
      }
      expect(arrived).toEqual([]);

      const allowed = await call("run_prompt", {
        model,
        prompt: "ping",
        user_required_model: true,
      });
      expect(allowed).toContain("pong");
      expect(arrived).toContain("/PATH-SECRET/v1/chat/completions");
    } finally {
      child.kill();
      await child.exited;
      server.stop(true);
    }
  }, 60_000);
});

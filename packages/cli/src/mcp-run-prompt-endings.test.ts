/**
 * What `run_prompt` answers for each way a model's stream can end, at the in-process
 * proxy's own URL. The proxy cannot be shut down from outside its module, so it runs in a
 * child process with every other fetch refused.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const sse = (...events: object[]) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
const START = {
  type: "message_start",
  message: { usage: { input_tokens: 12, output_tokens: 0 } },
};
const TEXT = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half" } };
const THINKING = {
  type: "content_block_delta",
  index: 0,
  delta: { type: "thinking_delta", thinking: "pondering" },
};
const stop = (reason: string) => ({
  type: "message_delta",
  delta: { stop_reason: reason },
  usage: { output_tokens: 99 },
});
const STOP = { type: "message_stop" };
const FAILED = { type: "error", error: { type: "api_error", message: "upstream is on fire" } };

const STREAMS = {
  finished: sse(START, TEXT, stop("end_turn"), STOP),
  limitWithText: sse(START, TEXT, stop("max_tokens"), STOP),
  limitWithoutText: sse(START, THINKING, stop("max_tokens"), STOP),
  errorAfterText: sse(START, TEXT, FAILED),
  errorAlone: sse(START, FAILED),
  noEnding: sse(START, TEXT),
  empty: sse(START, stop("end_turn"), STOP),
};

type Outcome = { answer?: string; error?: string };
let root: string;
let outcomes: Record<keyof typeof STREAMS, Outcome>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "mcp-run-prompt-endings-"));
  const home = join(root, "home");
  const claudeConfig = join(root, "claude-config");
  for (const dir of [home, claudeConfig]) mkdirSync(dir, { recursive: true });
  const server = pathToFileURL(join(import.meta.dir, "mcp-server.ts")).href;
  const source = `
    const streams = ${JSON.stringify(STREAMS)};
    const realFetch = globalThis.fetch;
    let body = "";
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("data:")) return realFetch(input, init);
      if (!/^http:\\/\\/127\\.0\\.0\\.1:.*\\/v1\\/messages$/.test(url)) throw new Error("no network: " + url);
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    };
    const { runPromptViaProxy, formatRunPromptResult } = await import(${JSON.stringify(server)});
    const outcomes = {};
    for (const [name, raw] of Object.entries(streams)) {
      body = raw;
      try {
        const result = await runPromptViaProxy("some-model", "hi");
        outcomes[name] = { answer: formatRunPromptResult?.(result) ?? result.content };
      } catch (error) {
        outcomes[name] = { error: error.message };
      }
    }
    console.log("OUTCOMES=" + JSON.stringify(outcomes));
    process.exit(0);
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", source], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      CLAUDE_CONFIG_DIR: claudeConfig,
      TMPDIR: tmpdir(),
      CLAUDISH_DISABLE_KEYCHAIN: "1",
      CLAUDISH_DISABLE_OP: "1",
      CLAUDISH_DISABLE_CATALOG_WARM: "1",
      CLAUDISH_NO_PREDEFINED_ENDPOINTS: "1",
      NO_COLOR: "1",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  const line = stdout.split("\n").find((l) => l.startsWith("OUTCOMES="));
  if (!line) throw new Error(`the child printed no outcomes: ${stderr}`);
  outcomes = JSON.parse(line.slice("OUTCOMES=".length));
}, 30_000);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

const FOOTER = "Tokens: 12 input, 99 output";

describe("run_prompt, by how the model's stream ended", () => {
  test("a finished answer has no note", () => {
    expect(outcomes.finished).toEqual({ answer: `half\n\n---\n${FOOTER}` });
  });

  test("text that hit the output limit is answered with a cut-off note", () => {
    expect(outcomes.limitWithText.answer).toStartWith("half\n\n---\nCut off:");
    expect(outcomes.limitWithText.answer).toEndWith(FOOTER);
  });

  test("text with no message_stop is answered with a cut-off note", () => {
    expect(outcomes.noEnding.answer).toStartWith("half\n\n---\nCut off:");
  });

  test("a limit used up by reasoning is an error that names it", () => {
    expect(outcomes.limitWithoutText).toEqual({
      error:
        "the model used its whole output limit (99 tokens) on reasoning and wrote no answer; " +
        "try a lower effort",
    });
  });

  test("a stream error is an error with the provider's message, and keeps the partial text", () => {
    expect(outcomes.errorAlone).toEqual({ error: "upstream is on fire" });
    expect(outcomes.errorAfterText.error).toStartWith("upstream is on fire");
    expect(outcomes.errorAfterText.error).toEndWith("half");
  });

  test("a finished turn with no text is still an empty response", () => {
    expect(outcomes.empty).toEqual({ error: "Model returned empty response" });
  });
});

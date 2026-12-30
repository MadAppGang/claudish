import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI, catalog, cleanEnv, put } from "../test-helpers/claude-behaviour.js";

/** Not shaped like any vendor's key, so only redaction by exact value can hide it. */
const API_KEY = "plain-test-value-0000";
const MODEL = "fake@good";
/** No route is contacted, and the results are one JSON document on stdout. */
const OFFLINE = ["--json", "--no-probe"];
const CHILD_LIMIT_MS = 15_000;
const TEST_LIMIT_MS = 20_000;

interface ProbeRun {
  code: number;
  stdout: string;
  stderr: string;
  /** The content of each `logs/claudish_*.log` in the child's working directory. */
  debugLogs: string[];
  /** Every file the child left in its working directory. */
  files: string[];
  /** Whether `~/.claudish/logs` exists after the run. */
  alwaysOnLog: boolean;
}

interface ProbeSetup {
  env?: Record<string, string>;
  /** Fields added to the child's `~/.claudish/config.json`. */
  config?: Record<string, unknown>;
  /** Port of the fake endpoint `fake@` names. The default accepts no connection. */
  port?: number;
  readOnlyCwd?: boolean;
}

/** Run the CLI with its own scratch HOME and its own scratch working directory. */
async function runCli(args: string[], setup: ProbeSetup = {}): Promise<ProbeRun> {
  // realpath: the child prints its working directory with symlinks resolved
  const root = realpathSync(mkdtempSync(join(tmpdir(), "claudish-probe-log-")));
  const home = join(root, "home");
  const cwd = join(root, "cwd");
  mkdirSync(cwd);
  put(join(home, ".claudish", "cloud-models-catalog-v3.json"), catalog());
  put(join(home, ".claudish", "config.json"), {
    version: "1.0.0",
    defaultProfile: "default",
    profiles: {},
    customEndpoints: {
      fake: {
        kind: "simple",
        url: `http://127.0.0.1:${setup.port ?? 9}/v1`,
        format: "openai",
        apiKey: API_KEY,
      },
    },
    ...setup.config,
  });
  if (setup.readOnlyCwd) chmodSync(cwd, 0o555);
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", CLI, ...args], {
      cwd,
      env: {
        ...cleanEnv(home),
        // Every remote host is https: a proxy that refuses connections keeps the child offline.
        HTTPS_PROXY: "http://127.0.0.1:9",
        ...setup.env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_LIMIT_MS);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const files = readdirSync(cwd, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name).slice(cwd.length + 1))
        .sort();
      return {
        code,
        stdout: stdout.replaceAll(cwd, "<cwd>"),
        stderr,
        files,
        debugLogs: files
          .filter((name) => /^logs\/claudish_.*\.log$/.test(name))
          .map((name) => readFileSync(join(cwd, name), "utf8")),
        alwaysOnLog: existsSync(join(home, ".claudish", "logs")),
      };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    chmodSync(cwd, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
}

/** The model names of a probe's JSON output. Throws when stdout holds anything else. */
function probedModels(run: ProbeRun): string[] {
  try {
    return (JSON.parse(run.stdout) as Array<{ model: string }>).map((entry) => entry.model);
  } catch {
    throw new Error(`stdout is not JSON: ${run.stdout}\nstderr: ${run.stderr}`);
  }
}

function linesWith(text: string, needle: string): string[] {
  return text.split("\n").filter((line) => line.includes(needle));
}

describe("the debug log of --probe", () => {
  /*
   * A probe used to run, and end the process, while the arguments were still being read. The
   * debug log is opened after that point, so a probe wrote no log however it was asked for: by
   * flag, environment or config. Flags after the model list were not read either, and a short
   * one such as -d was probed as if it were a model.
   */
  test(
    "a probe writes one debug log wherever debug is switched on, and none where it is off",
    async () => {
      const setups: Record<string, [args: string[], setup?: ProbeSetup]> = {
        "-d after the model": [["--probe", MODEL, "-d", ...OFFLINE]],
        "--debug-claudish before --probe": [["--debug-claudish", "--probe", MODEL, ...OFFLINE]],
        "CLAUDISH_DEBUG=1": [["--probe", MODEL, ...OFFLINE], { env: { CLAUDISH_DEBUG: "1" } }],
        'config "debug": true': [["--probe", MODEL, ...OFFLINE], { config: { debug: true } }],
        "--no-debug-claudish over CLAUDISH_DEBUG=1": [
          ["--probe", MODEL, "--no-debug-claudish", ...OFFLINE],
          { env: { CLAUDISH_DEBUG: "1" } },
        ],
      };
      const seen = await Promise.all(
        Object.entries(setups).map(async ([name, [args, setup]]) => {
          const run = await runCli(args, setup);
          return [
            name,
            {
              code: run.code,
              models: probedModels(run),
              logHeaders: run.debugLogs.map((text) => text.split("\n")[1]),
              alwaysOnLog: run.alwaysOnLog,
            },
          ] as const;
        })
      );
      const logged = {
        code: 0,
        models: [MODEL],
        logHeaders: ["Log Level: debug"],
        alwaysOnLog: false,
      };
      expect(Object.fromEntries(seen)).toEqual({
        "-d after the model": logged,
        "--debug-claudish before --probe": logged,
        "CLAUDISH_DEBUG=1": logged,
        'config "debug": true': logged,
        "--no-debug-claudish over CLAUDISH_DEBUG=1": { ...logged, logHeaders: [] },
      });
    },
    TEST_LIMIT_MS
  );

  test(
    "--debug prints one notice naming --debug-claudish, and none after a -- separator",
    async () => {
      const runs = await Promise.all([
        runCli(["--probe", MODEL, "--debug", ...OFFLINE]),
        runCli(["--debug", "--probe", MODEL, ...OFFLINE]),
        runCli(["--probe", MODEL, ...OFFLINE, "--", "--debug"]),
      ]);
      expect(
        runs.map((run) => ({
          code: run.code,
          models: probedModels(run),
          notices: linesWith(run.stderr, "--debug-claudish").length,
          files: run.files,
        }))
      ).toEqual([1, 1, 0].map((notices) => ({ code: 0, models: [MODEL], notices, files: [] })));
    },
    TEST_LIMIT_MS
  );

  // root writes into a read-only directory, so there is no failure to observe
  test.skipIf(process.getuid?.() === 0)(
    "an unwritable working directory costs the log and one warning, not the probe",
    async () => {
      const run = await runCli(["--probe", MODEL, "-d", ...OFFLINE], { readOnlyCwd: true });
      expect(run.code, run.stderr).toBe(0);
      expect(probedModels(run)).toEqual([MODEL]);
      expect(linesWith(run.stderr, "[claudish] Warning: no debug log")).toHaveLength(1);
      expect(run.files).toEqual([]);
    },
    TEST_LIMIT_MS
  );

  test(
    "logs what the endpoint answered with the API key redacted",
    async () => {
      const chunk = (choice: Record<string, unknown>) =>
        `data: ${JSON.stringify({ id: "1", choices: [{ index: 0, ...choice }] })}\n\n`;
      const endpoint = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          // the probe also asks for the endpoint's model list
          if (request.method !== "POST") return Response.json({ data: [] });
          const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "no key";
          const { model } = (await request.json()) as { model: string };
          if (model === "bad") {
            return Response.json({ error: { message: `rejected key ${key}` } }, { status: 403 });
          }
          const body = [
            chunk({ delta: { content: `echo ${key}` } }),
            chunk({ delta: {}, finish_reason: "stop" }),
            "data: [DONE]\n\n",
          ].join("");
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        },
      });
      try {
        const run = await runCli(["--probe", "fake@good", "fake@bad", "-d", "--json"], {
          port: endpoint.port,
        });
        expect(run.code, run.stderr).toBe(0);
        expect(probedModels(run)).toEqual(["fake@good", "fake@bad"]);
        expect(run.debugLogs).toHaveLength(1);
        const [text] = run.debugLogs as [string];
        expect(text).toContain("echo [redacted]");
        expect(text).toContain("rejected key [redacted]");
        expect(text + run.stdout + run.stderr).not.toContain(API_KEY);
      } finally {
        await endpoint.stop(true);
      }
    },
    TEST_LIMIT_MS
  );
});

describe("a claudish flag after the --probe model list", () => {
  test(
    "only the first list is probed, and one notice names every model left out",
    async () => {
      const [leftOut, nothingLeftOut] = await Promise.all([
        runCli(["--probe", "fake@a", "-d", "fake@b", "--probe", "fake@a,fake@c", ...OFFLINE]),
        runCli(["--probe", "fake@a", "--probe-timeout", "5", ...OFFLINE, "--", "fake@b"]),
      ]);
      expect(
        [leftOut, nothingLeftOut].map((run) => ({
          code: run.code,
          models: probedModels(run),
          notices: linesWith(run.stderr, "Not probed"),
        }))
      ).toEqual([
        {
          code: 0,
          models: ["fake@a"],
          notices: [
            "[claudish] Not probed: fake@b, fake@a, fake@c. Put every model directly after --probe.",
          ],
        },
        { code: 0, models: ["fake@a"], notices: [] },
      ]);
    },
    TEST_LIMIT_MS
  );

  test(
    "the notice shows no password of a web address and no key",
    async () => {
      const key = `sk-${"a1".repeat(12)}`;
      const run = await runCli([
        ...["--probe", "fake@a", "-d", "https://bob:not/a,real@pw@host.test/v1/m", key],
        ...OFFLINE,
      ]);
      expect({ code: run.code, notices: linesWith(run.stderr, "Not probed") }).toEqual({
        code: 0,
        notices: [
          "[claudish] Not probed: https://***REDACTED***@host.test/v1/m, ***REDACTED***. Put every model directly after --probe.",
        ],
      });
    },
    TEST_LIMIT_MS
  );

  test(
    "acts as it does before --probe: a rejected value ends the run, --init installs the skill",
    async () => {
      const [badPort, initAfter, initBefore] = await Promise.all([
        runCli(["--probe", MODEL, "--port", "bad", ...OFFLINE]),
        runCli(["--probe", MODEL, "--init", ...OFFLINE]),
        runCli(["--init", "--probe", MODEL, ...OFFLINE]),
      ]);
      expect({ code: badPort.code, stdout: badPort.stdout }).toEqual({ code: 1, stdout: "" });
      expect(badPort.stderr).toContain("Invalid port: bad");

      expect(initBefore.files).toEqual([".claude/skills/claudish-usage/SKILL.md"]);
      expect(initAfter).toEqual(initBefore);
    },
    TEST_LIMIT_MS
  );
});

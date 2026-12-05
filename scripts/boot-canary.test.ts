import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "boot-canary.ts");

/**
 * The environment every canary run here gets: PATH and a home of the test's own under `dir`,
 * never this process's environment.
 */
function explicitEnv(dir: string): Record<string, string> {
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home };
}

/** Runs the canary with a binary that does not exist: a usage error must leave before it is read. */
function canary(...args: string[]): { status: number | null; stderr: string; outMade: boolean } {
  const dir = mkdtempSync(join(tmpdir(), "canary-usage-"));
  const out = join(dir, "out");
  try {
    const run = spawnSync(
      process.execPath,
      [SCRIPT, "--bin", join(dir, "no-such-claude"), "--out", out, ...args],
      { encoding: "utf8", env: explicitEnv(dir) }
    );
    return { status: run.status, stderr: run.stderr, outMade: existsSync(out) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a run that fails leaves no report and no screen of an earlier run", () => {
  const dir = mkdtempSync(join(tmpdir(), "canary-stale-"));
  const out = join(dir, "out");
  const report = join(out, "results.json");
  // a scenario this run does not name: its screen is of an earlier run too
  const screen = join(out, "agent.screen.txt");
  const other = join(out, "notes.txt");
  try {
    mkdirSync(out);
    writeFileSync(report, '{"version":"0.0.0","results":{}}\n');
    writeFileSync(screen, "an earlier screen\n");
    writeFileSync(other, "not a file of the canary\n");
    const run = spawnSync(
      process.execPath,
      [SCRIPT, "--bin", join(dir, "no-such-claude"), "--out", out, "--scenarios", "boot"],
      { encoding: "utf8", env: explicitEnv(dir) }
    );
    expect(run.status).not.toBe(0);
    expect(existsSync(report)).toBe(false);
    expect(existsSync(screen)).toBe(false);
    expect(existsSync(other)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a usage error keeps the report and the screens of an earlier run", () => {
  const dir = mkdtempSync(join(tmpdir(), "canary-kept-"));
  const out = join(dir, "out");
  const report = join(out, "results.json");
  const screen = join(out, "boot.screen.txt");
  try {
    mkdirSync(out);
    writeFileSync(report, '{"version":"0.0.0","results":{}}\n');
    writeFileSync(screen, "an earlier screen\n");
    // `--bin` is the last flag read, and it has no value
    const run = spawnSync(
      process.execPath,
      [SCRIPT, "--out", out, "--scenarios", "boot", "--bin"],
      {
        encoding: "utf8",
        env: explicitEnv(dir),
      }
    );
    expect(run.stderr).toContain("--bin needs a value");
    expect(run.status).toBe(2);
    expect(existsSync(report)).toBe(true);
    expect(existsSync(screen)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A stand-in `claude` for the `pluginresolve` scenario, never Claude Code. It answers
 * `--version`, and otherwise prints an init event whose `plugins` list a canned table picks by
 * the launch folder's name (`repo`, `sub`, `repo-wt`, `outside`), each copy found by its version
 * in `CLAUDE_CONFIG_DIR`'s `installed_plugins.json`, then a successful result, and exits 0.
 * `ok` is the table Claude Code 2.1.332 gives that world; `userrow` loads alpha's user row
 * everywhere, as a Claude Code that ignored a project row keyed by a linked worktree would;
 * `noinit` prints no init event; `model` posts to `/v1/messages` first; `depload` also loads eps,
 * whose dependency is not enabled, as a Claude Code that ignored dependencies would.
 */
type ResolveMode = "ok" | "userrow" | "noinit" | "model" | "depload";

function fakeResolveClaude(dir: string, mode: ResolveMode): string {
  const script = join(dir, `fake-claude-${mode}.js`);
  writeFileSync(
    script,
    `const fs = require("fs"), path = require("path");
const args = process.argv.slice(2);
if (args.includes("--version")) { fs.writeFileSync(path.join(__dirname, "version-env.json"), JSON.stringify({ HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, keys: Object.keys(process.env).sort() })); process.stdout.write("9.9.9 (Claude Code)\\n"); process.exit(0); }
const mode = ${JSON.stringify(mode)};
const file = path.join(process.env.CLAUDE_CONFIG_DIR, "plugins", "installed_plugins.json");
const installed = JSON.parse(fs.readFileSync(file, "utf8")).plugins;
const inRepo = { "alpha@canarymkt": mode === "userrow" ? "1.0.0" : "2.0.0", "beta@canarymkt": "1.0.0" };
const table = { repo: inRepo, sub: inRepo, "repo-wt": inRepo, outside: { "alpha@canarymkt": "1.0.0" } };
if (mode === "depload") for (const k of Object.keys(table)) table[k] = { ...table[k], "eps@canarymkt": "1.0.0" };
const pick = table[path.basename(process.cwd())] ?? {};
const plugins = Object.entries(pick).map(([id, version]) => ({
  name: id.split("@")[0],
  source: id,
  path: installed[id].find((row) => row.version === version).installPath,
}));
plugins.push({ name: "builtin-thing", source: "builtin-thing@builtin", path: "builtin" });
const print = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
(async () => {
  if (mode === "model") {
    try { await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body: "{}" }); } catch {}
  }
  if (mode !== "noinit") print({ type: "system", subtype: "init", plugins });
  print({ type: "result", subtype: "success", is_error: false, num_turns: 0 });
  process.stdout.write("", () => process.exit(0));
})();
`
  );
  const bin = join(dir, `fake-claude-${mode}`);
  writeFileSync(
    bin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
    { mode: 0o755 }
  );
  return bin;
}

describe("the pluginresolve scenario, on a stand-in claude", () => {
  function runResolve(mode: ResolveMode) {
    const dir = mkdtempSync(join(tmpdir(), "canary-resolve-"));
    const out = join(dir, "out");
    try {
      const run = spawnSync(
        process.execPath,
        [
          SCRIPT,
          "--bin",
          fakeResolveClaude(dir, mode),
          "--out",
          out,
          "--scenarios",
          "pluginresolve",
        ],
        { encoding: "utf8", env: explicitEnv(dir), timeout: 60_000 }
      );
      const report = JSON.parse(readFileSync(join(out, "results.json"), "utf8")) as {
        results: { pluginresolve: Record<string, unknown> };
      };
      const summary = readFileSync(join(out, "pluginresolve.screen.txt"), "utf8");
      const versionEnv = JSON.parse(readFileSync(join(dir, "version-env.json"), "utf8")) as {
        HOME?: string;
        CLAUDE_CONFIG_DIR?: string;
        keys: string[];
      };
      return {
        status: run.status,
        reading: report.results.pluginresolve,
        summary,
        versionEnv,
        dir,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("the --version call gets a temp HOME and CLAUDE_CONFIG_DIR and no other key but PATH", () => {
    const { versionEnv, dir } = runResolve("ok");
    // PWD and SHLVL are set by the stand-in's own /bin/sh wrapper, not by the canary
    const fromCanary = versionEnv.keys.filter((k) => k !== "PWD" && k !== "SHLVL");
    expect(fromCanary).toEqual(["CLAUDE_CONFIG_DIR", "HOME", "PATH"]);
    for (const path of [versionEnv.HOME, versionEnv.CLAUDE_CONFIG_DIR]) {
      expect(path).toBeDefined();
      expect(path?.startsWith(join(dir, "home"))).toBe(false);
      expect(path).toContain("canary-version-");
    }
  }, 60_000);

  test("a Claude Code whose loads equal claudish's answer in every folder reads matches", () => {
    const { status, reading, summary } = runResolve("ok");
    expect(reading).toEqual({
      boot: "init",
      resolver: "matches",
      rows: "exercised",
      dependency: "demoted",
      modelRequests: 0,
      exit: "0",
      ok: true,
    });
    expect(status).toBe(0);
    expect(summary).toContain("worktree: claude alpha@canarymkt=2.0.0 beta@canarymkt=1.0.0");
    expect(summary).toContain(
      "outside: claude alpha@canarymkt=1.0.0 | claudish alpha@canarymkt=1.0.0"
    );
  }, 60_000);

  test("a Claude Code that loads a plugin whose dependency is not enabled reads loaded and turns red", () => {
    const { status, reading } = runResolve("depload");
    expect(reading.dependency).toBe("loaded");
    expect(reading.resolver).toBe("differs:outside");
    expect(status).toBe(1);
  }, 60_000);

  test("a Claude Code that loads another row than claudish names reads differs and turns red", () => {
    const { status, reading } = runResolve("userrow");
    expect(reading.resolver).toBe("differs:main");
    expect(reading.rows).toBe("unexercised");
    expect(status).toBe(1);
  }, 60_000);

  test("no init event, or a model request, turns the scenario red", () => {
    const noinit = runResolve("noinit");
    expect(noinit.reading.boot).toBe("no-init");
    expect(noinit.reading.resolver).toBe("unread");
    expect(noinit.status).toBe(1);
    const model = runResolve("model");
    expect(model.reading.modelRequests).toBe(4);
    expect(model.status).toBe(1);
  }, 120_000);
});

describe("boot-canary usage errors exit 2 before anything boots", () => {
  test("a scenario named twice", () => {
    const run = canary("--scenarios", "boot,agent,boot", "--jobs", "2");
    expect(run.stderr).toContain("scenario boot is named twice");
    expect(run.status).toBe(2);
    expect(run.outMade).toBe(false);
  });

  test("an unknown scenario", () => {
    const run = canary("--scenarios", "boot,nope");
    expect(run.stderr).toContain("unknown scenario nope");
    expect(run.status).toBe(2);
  });

  test("--jobs with no value", () => {
    const run = canary("--scenarios", "boot", "--jobs");
    expect(run.stderr).toContain("--jobs needs a value");
    expect(run.status).toBe(2);
    expect(run.outMade).toBe(false);
  });

  test("a flag followed by another flag", () => {
    const run = canary("--scenarios", "--jobs", "2");
    expect(run.stderr).toContain("--scenarios needs a value");
    expect(run.status).toBe(2);
  });

  for (const bad of ["0", "1.5"]) {
    test(`--jobs ${bad}`, () => {
      const run = canary("--scenarios", "boot", "--jobs", bad);
      expect(run.stderr).toContain("--jobs takes a whole number, 1 or more");
      expect(run.status).toBe(2);
    });
  }
});

describe("the boot canary on npm's latest", () => {
  test("an unsupported arch is refused before an earlier run's output is removed", async () => {
    const { prepareLatestCanaryOut } = await import("./boot-canary-latest.ts");
    const out = mkdtempSync(join(tmpdir(), "boot-canary-latest-test-"));
    try {
      writeFileSync(join(out, "results.json"), "{}");
      expect(() =>
        prepareLatestCanaryOut(out, "ia32", (message) => {
          throw new Error(message);
        })
      ).toThrow("arch ia32");
      expect(existsSync(join(out, "results.json"))).toBe(true);
      prepareLatestCanaryOut(out, "arm64", (message) => {
        throw new Error(message);
      });
      expect(existsSync(join(out, "results.json"))).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

/**
 * Launch-shape conformance canary: boot one Claude Code binary in a headless magmux pane once per
 * spawn shape claudish uses (and once per boot dialog it must recognise), and assert what claudish's
 * own screen classifier and session-registry reader read. No credentials, no model call, no prompt,
 * no dialog ever answered.
 *
 * Why (ai-docs/reports/pane-ui-independent-signals.md): the `--agent` label in the input box's top
 * rule broke every agent slot, though every Claude Code from 2.1.288 drew it. The fixtures never
 * booted a valid agent. This boots each shape on macOS in `bun run test:macos` (the pinned
 * release).
 *
 * The `trustwrite` scenario is `trust` after claudish's folder trust write
 * (`ensureWorkDirTrust`): the pane must reach the REPL with no trust dialog.
 *
 * The `pluginresolve` scenario boots no pane: it checks that claudish's plugin resolver names
 * the plugin copies this Claude Code loads in a main checkout, a subfolder, a linked worktree
 * and a folder outside Git (`boot-canary.plugin-resolve.ts`).
 *
 * Usage:
 *   bun scripts/boot-canary.ts [--bin <claude binary>] [--scenarios a,b] [--expect <json>] [--out <dir>]
 *                              [--jobs <n>]
 * `--jobs` is how many scenarios boot at once (default: all of them, so the wait for the screens
 * is one boot deadline at most; setup and teardown are outside it); 1 boots them one after another.
 * `--out` (default `canary-out`) is the canary's own directory: every run replaces `results.json`
 * and each `<scenario>.screen.txt` in it, and leaves any other file there.
 * Exit 0 when every scenario reads as expected, 1 on any mismatch, 2 on a usage error.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CLAUDISH_PLACEHOLDER_API_KEY,
  CLAUDISH_PLACEHOLDER_AUTH_TOKEN,
  buildClaudishSettingsOverlay,
} from "../packages/cli/src/claude-runner.js";
import { ensureWorkDirTrust } from "../packages/cli/src/mcp-session/work-dir-trust.js";
import { MagmuxClient } from "../packages/cli/src/pane/magmux-client.js";
import {
  agentRejectedLine,
  readBoot,
  screenText,
} from "../packages/cli/src/pane/screen-classifier.js";
import {
  type ScreenState,
  applyFrame,
  emptyScreen,
} from "../packages/cli/src/pane/screen-model.js";
import { SessionRegistry } from "../packages/cli/src/pane/session-registry.js";
import { SCENARIOS, type Scenario, removeCanaryOutput } from "./boot-canary.output.js";
import { type PluginResolveReading, runPluginResolveCheck } from "./boot-canary.plugin-resolve.js";
import {
  BOOT_CLOCK_START,
  type BootClock,
  MAX_MS,
  bootLabel,
  bootSettled,
  noteFrame,
} from "./boot-canary.quiet.js";
import { runPool } from "./run-pool.js";

/**
 * What one boot read as. `boot` is `repl`, `booting`, `dialog:<name>`, `choice`, `exited`, or
 * `no-paint` when the pane drew nothing before MAX_MS. The `pluginresolve` check boots no pane
 * and has its own fields (`PluginResolveReading`); `trustwrite` adds the trust write's outcome.
 */
type Reading =
  | {
      boot: string;
      agentRejected: boolean;
      /** the registry record's status, `absent` when no live record matched the session id */
      registry: string;
      trustWrite?: string;
    }
  | PluginResolveReading;

function usage(msg: string): never {
  console.error(`boot-canary: ${msg}`);
  process.exit(2);
}

/** The value after `name`, `undefined` when the flag is not given. A flag with no value is a usage error. */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const value = process.argv[i + 1];
  if (value === undefined || value.startsWith("--")) usage(`${name} needs a value`);
  return value;
}

function claudeBinary(): string {
  const given = arg("--bin");
  if (given) return resolve(given);
  try {
    return execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
  } catch {
    usage("no --bin and no `claude` on PATH");
  }
}

/**
 * `<bin> --version`, run with an environment of its own: PATH and a temp HOME and
 * CLAUDE_CONFIG_DIR, removed after, so the call reads and writes no config of this machine.
 */
function claudeVersion(bin: string): string {
  const home = mkdtempSync(join(tmpdir(), "canary-version-"));
  try {
    const cfg = join(home, ".claude");
    mkdirSync(cfg);
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: cfg };
    const out = execFileSync(bin, ["--version"], { encoding: "utf8", env });
    return out.trim().split(/\s/)[0] || "unknown";
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** One reading as the canary prints it. */
function readingText(r: Reading): string {
  if ("resolver" in r) {
    return `boot=${r.boot} resolver=${r.resolver} rows=${r.rows} dependency=${r.dependency} modelRequests=${r.modelRequests} exit=${r.exit}`;
  }
  const trust = r.trustWrite ? ` trustWrite=${r.trustWrite}` : "";
  return `boot=${r.boot} registry=${r.registry}${trust}${r.agentRejected ? " agent-rejected" : ""}`;
}

/** This process's environment without Claude Code's, magmux's and Anthropic's variables. */
function canaryEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(CLAUDE|MAGMUX_|ANTHROPIC_)/.test(k)) continue;
    if (k === "TERM_PROGRAM" || k === "ENABLE_IDE_INTEGRATION") continue;
    env[k] = v;
  }
  return env;
}

function shapeFor(
  scenario: Scenario,
  version: string,
  cwd: string
): {
  args: string[];
  env: Record<string, string>;
  claudeJson: Record<string, unknown>;
  overlay: Record<string, unknown>;
} {
  const statusLine = { type: "command", command: "printf 'canary'", padding: 0 };
  // claudish's own overlay for a proxied pane child, so the canary tracks it
  const overlay = buildClaudishSettingsOverlay(statusLine, true, true);
  const claudeJson: Record<string, unknown> = {
    hasCompletedOnboarding: true,
    lastOnboardingVersion: version,
    numStartups: 5,
    projects: {
      [cwd]: {
        hasTrustDialogAccepted: true,
        hasCompletedProjectOnboarding: true,
        allowedTools: [],
      },
    },
    customApiKeyResponses: { approved: [CLAUDISH_PLACEHOLDER_API_KEY.slice(-20)], rejected: [] },
  };
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    ANTHROPIC_API_KEY: CLAUDISH_PLACEHOLDER_API_KEY,
    ANTHROPIC_AUTH_TOKEN: CLAUDISH_PLACEHOLDER_AUTH_TOKEN,
  };
  const args = [
    "--model",
    "haiku",
    "--dangerously-skip-permissions",
    "--session-id",
    crypto.randomUUID(),
  ];
  const mcpJson = JSON.stringify({
    mcpServers: { canary: { command: "/usr/bin/true", args: [] } },
  });
  switch (scenario) {
    case "boot":
      break;
    case "agent":
      args.push("--agent", "Explore");
      break;
    case "badagent":
      args.push("--agent", "zzz-not-a-real-agent");
      break;
    case "onboarding":
      delete claudeJson.hasCompletedOnboarding;
      delete claudeJson.lastOnboardingVersion;
      break;
    case "trust":
    case "trustwrite":
      claudeJson.projects = {};
      break;
    case "apikey":
      delete claudeJson.customApiKeyResponses;
      break;
    case "bypass":
      delete overlay.skipDangerousModePermissionPrompt;
      break;
    case "mcp":
      writeFileSync(join(cwd, ".mcp.json"), mcpJson);
      break;
    case "settingserr":
      mkdirSync(join(cwd, ".claude"), { recursive: true });
      writeFileSync(
        join(cwd, ".claude", "settings.json"),
        '{"permissions": {"allow": "not-an-array"}, "hooks": 7}'
      );
      break;
    case "nokey":
      for (const k of Object.keys(env)) delete env[k];
      delete overlay.forceLoginMethod;
      break;
    case "pluginresolve":
      // boots no pane: see runScenario
      break;
  }
  return { args, env, claudeJson, overlay };
}

async function runScenario(
  scenario: Scenario,
  bin: string,
  version: string,
  sockDir: string,
  outDir: string
): Promise<Reading> {
  const world = join(sockDir, `w-${scenario}`);
  rmSync(world, { recursive: true, force: true });
  if (scenario === "pluginresolve") {
    mkdirSync(world, { recursive: true });
    try {
      const { reading, summary } = await runPluginResolveCheck(
        bin,
        realpathSync(world),
        canaryEnv()
      );
      writeFileSync(join(outDir, `${scenario}.screen.txt`), `${summary}\n`);
      return reading;
    } finally {
      rmSync(world, { recursive: true, force: true });
    }
  }
  const cfg = join(world, "cfg");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(join(world, "cwd"), { recursive: true });
  const cwd = realpathSync(join(world, "cwd"));
  const shape = shapeFor(scenario, version, cwd);
  writeFileSync(join(cfg, ".claude.json"), JSON.stringify(shape.claudeJson, null, 2));
  // claudish's own write, with the world's config dir and a home that is not the cwd
  const trustWrite =
    scenario === "trustwrite"
      ? await ensureWorkDirTrust({ workDir: cwd, env: { CLAUDE_CONFIG_DIR: cfg, HOME: world } })
      : undefined;
  const overlayPath = join(world, "overlay.json");
  writeFileSync(overlayPath, JSON.stringify(shape.overlay));
  // magmux treats a `-e` string that names claude specially: go through a wrapper
  const wrapper = join(world, "pane.sh");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec "$CANARY_BIN" --settings "$CANARY_SETTINGS" ${shape.args.map((a) => `'${a}'`).join(" ")}\n`
  );
  chmodSync(wrapper, 0o755);

  const env = canaryEnv();
  Object.assign(env, shape.env, {
    COLUMNS: "160",
    LINES: "50",
    CLAUDE_CONFIG_DIR: cfg,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    CANARY_BIN: bin,
    CANARY_SETTINGS: overlayPath,
  });

  const id = `canary-${scenario}`;
  const sessionId = shape.args[shape.args.indexOf("--session-id") + 1] as string;
  const registry = new SessionRegistry({ configDir: cfg, sessionUuid: sessionId });
  let mm: ChildProcess | null = null;
  let client: MagmuxClient | null = null;
  let screen: ScreenState = emptyScreen(160, 50);
  let exited = false;
  let registryStatus = "absent";
  let scrollback = "";
  let clock: BootClock = BOOT_CLOCK_START;
  const t0 = Date.now();
  try {
    mm = spawn(
      "magmux",
      ["--headless", "--no-status", "--id", id, "--sock-dir", sockDir, "-e", wrapper],
      {
        cwd,
        env,
        stdio: "ignore",
        detached: true,
      }
    );
    client = await MagmuxClient.connect(join(sockDir, `magmux-${id}.sock`), { timeoutMs: 10_000 });
    client.on("frame", (f) => {
      const prev = screen.seq;
      screen = applyFrame(screen, f);
      clock = noteFrame(clock, { changed: screen.seq !== prev, lines: screen.lines }, Date.now());
    });
    client.on("exit", () => {
      exited = true;
    });
    await client.request({ type: "watch", pane: 0, mode: "frames", fps: 10 });
    while (Date.now() - t0 < MAX_MS) {
      await Bun.sleep(100);
      const rec = registry.read();
      if (rec) registryStatus = rec.status ?? "no-status";
      if (exited) break;
      if (bootSettled(clock, Date.now())) break;
    }
    // a child that exits in ~0.3 s (a rejected --agent) is gone before its first frame;
    // its last words are in the dead pane's scrollback
    if (exited) {
      await Bun.sleep(300);
      const cap = await client.request<{ text?: string }>(
        { type: "capture", pane: 0, offset: 200 },
        2000
      );
      if (cap.ok) scrollback = cap.result.text ?? "";
    }
  } finally {
    try {
      await client?.request({ type: "close_pane", pane: 0, force: true }, 2000);
    } catch {
      /* the pane may already be gone */
    }
    client?.close();
    try {
      if (mm?.pid) process.kill(-mm.pid, "SIGTERM");
    } catch {
      /* already exited */
    }
  }
  const text = `${screenText(screen)}\n${scrollback}`;
  const b = readBoot(screen);
  const reading: Reading = {
    boot: bootLabel(b, exited, clock),
    agentRejected: agentRejectedLine(text) !== null,
    registry: registryStatus,
    ...(trustWrite ? { trustWrite } : {}),
  };
  writeFileSync(join(outDir, `${scenario}.screen.txt`), `${screen.lines.join("\n")}\n`);
  rmSync(world, { recursive: true, force: true });
  return reading;
}

async function main(): Promise<void> {
  // every flag is read before the binary runs or a directory is made
  const wanted = (arg("--scenarios") ?? SCENARIOS.join(",")).split(",").map((s) => s.trim());
  for (const [i, s] of wanted.entries()) {
    if (!SCENARIOS.includes(s as Scenario)) usage(`unknown scenario ${s}`);
    // a scenario's world directory, socket and reading are keyed by its name
    if (wanted.indexOf(s) !== i) usage(`scenario ${s} is named twice`);
  }
  // a boot is mostly a wait for a quiet screen, so every scenario boots at once by default
  const jobs = Number(arg("--jobs") ?? wanted.length);
  if (!Number.isInteger(jobs) || jobs < 1) usage("--jobs takes a whole number, 1 or more");
  const expectPath = arg("--expect") ?? join(import.meta.dir, "boot-canary.expect.json");
  const outDir = resolve(arg("--out") ?? "canary-out");
  const bin = claudeBinary();
  // a run that throws before the report is written leaves no report, so the report of an earlier
  // run must not stay in its place; the same holds for the screen of every scenario, named in
  // this run or not. A usage error exits above this line and removes nothing.
  removeCanaryOutput(outDir);
  const version = claudeVersion(bin);
  const expected = JSON.parse(readFileSync(expectPath, "utf8")) as Record<
    string,
    Record<string, unknown>
  >;
  mkdirSync(outDir, { recursive: true });
  // macOS caps a socket path at 104 bytes: a short directory under /tmp, never $TMPDIR
  const sockDir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "ccanary-"));

  console.log(`boot-canary: Claude Code ${version} (${bin})`);
  const results: Record<string, Reading & { ok: boolean }> = {};
  let failed = 0;
  try {
    // every scenario has its own world, magmux and socket, so `jobs` of them boot side by side
    const scenarios = wanted as Scenario[];
    // the pool waits for every worker before a throw leaves: each scenario closes its own magmux
    const readings = await runPool(scenarios, jobs, (s) =>
      runScenario(s, bin, version, sockDir, outDir)
    );
    for (const [i, s] of scenarios.entries()) {
      const r = readings[i] as Reading;
      const want = expected[s] ?? {};
      const read = r as Record<string, unknown>;
      const ok = Object.entries(want).every(([k, v]) => v === read[k]);
      if (!ok) failed++;
      results[s] = { ...r, ok };
      console.log(
        `${ok ? "ok  " : "FAIL"} ${s.padEnd(12)} ${readingText(r)}` +
          `${ok ? "" : `  expected ${JSON.stringify(want)}`}`
      );
    }
  } finally {
    rmSync(sockDir, { recursive: true, force: true });
  }
  writeFileSync(join(outDir, "results.json"), `${JSON.stringify({ version, results }, null, 2)}\n`);
  if (failed) {
    console.log(`boot-canary: ${failed} scenario(s) read differently from ${expectPath}`);
    process.exit(1);
  }
}

await main();

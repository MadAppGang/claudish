/**
 * The boot canary's `pluginresolve` check: claudish's plugin resolver (`pluginsLoadedAt`,
 * `packages/cli/src/mcp-session/plugin-handover.ts`) must name the plugin copies the Claude Code
 * under test loads, folder for folder, in every kind of launch folder a `create_session` child
 * meets.
 *
 * The world is isolated: its own `HOME` and `CLAUDE_CONFIG_DIR`, a directory marketplace, three
 * plugin copies that carry only a manifest (no hook, no MCP server, no agent), a Git main
 * checkout with a linked worktree made by `git` under an explicit environment, and a folder
 * outside Git. `installed_plugins.json` lists, as Claude Code writes them:
 *
 * - `alpha@canarymkt`: a project row keyed by the LINKED WORKTREE at 2.0.0, listed before a user
 *   row at 1.0.0 (a project row keyed by a worktree applies in the main checkout too)
 * - `beta@canarymkt`: a project row keyed by the main checkout at 1.0.0, and no user row
 * - `eps@canarymkt`: a user row, enabled, whose manifest requires `zeta`; `zeta@canarymkt` has a
 *   user row marked `auto` (pulled in as a dependency) and is not enabled, so Claude Code demotes
 *   eps in every folder (`dependency-unsatisfied`, `not-enabled`)
 *
 * Each launch folder (first the outside folder, then the main checkout, a subfolder of it and
 * the linked worktree) gets one quiet `claude -p /effort` boot (`--output-format stream-json`, no
 * session written), whose `system`/`init` event lists the plugins that loaded. A loopback
 * listener stands in for the API, so a model request is counted, never answered. claudish's
 * answer for a folder is read just before that folder's boot: a boot can rewrite
 * `installed_plugins.json` (2.1.332 booted outside adds a user row for beta, which its
 * settings enable, and still loads no beta on that boot), and the next folder reads the
 * rewritten file, as the next launch would.
 *
 * Readings: `boot` (`init` when every boot printed an init event with a `plugins` list),
 * `resolver` (`matches`, or `differs:<folder>` naming the first folder where claudish's answer
 * and Claude Code's differ), `rows` (`exercised` when Claude Code itself loaded alpha 2.0.0 in
 * the main checkout, and alpha 1.0.0 and no beta outside: the world tested the row choice it
 * was built for), `dependency` (`demoted` when Claude Code loaded eps in no folder, `loaded`
 * otherwise), `modelRequests` and `exit` (the exit codes, `0` when all were 0).
 */

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pluginsLoadedAt } from "../packages/cli/src/mcp-session/plugin-handover.js";

export interface PluginResolveReading {
  boot: string;
  resolver: string;
  rows: string;
  dependency: string;
  modelRequests: number;
  exit: string;
}

/** The marketplace the world's plugins come from. */
const MARKET = "canarymkt";

/** A key no endpoint accepts; it only lets a request reach the loopback listener. */
const PLACEHOLDER_KEY = "sk-ant-boot-canary-placeholder-not-a-key";

/** How long one boot may run before its process group is killed. */
const BOOT_MS = 30_000;

function put(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

/** One plugin's loaded copy per launch folder: plugin id → real folder. */
export type LoadedByFolder = Record<string, Record<string, string>>;

export interface PluginResolveWorld {
  cfg: string;
  home: string;
  /** Launch folder label → real path. */
  folders: Record<"main" | "sub" | "worktree" | "outside", string>;
  copies: { alpha1: string; alpha2: string; beta1: string };
}

/** Builds the world under `world` (a real path). Git runs with an environment of its own. */
export function buildPluginResolveWorld(world: string): PluginResolveWorld {
  const cfg = join(world, "cfg");
  const home = join(world, "home");
  const market = join(world, "market");
  const main = join(world, "repo");
  const worktree = join(world, "repo-wt");
  const outside = join(world, "outside");
  for (const dir of [cfg, home, main, outside]) mkdirSync(dir, { recursive: true });
  const gitEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "canary",
    GIT_AUTHOR_EMAIL: "canary@example.invalid",
    GIT_COMMITTER_NAME: "canary",
    GIT_COMMITTER_EMAIL: "canary@example.invalid",
  };
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: main, env: gitEnv, stdio: "ignore" });
  git(["init", "-q", "-b", "main"]);
  git(["commit", "-q", "--allow-empty", "-m", "canary"]);
  git(["worktree", "add", "-q", worktree]);
  const sub = join(main, "sub");
  mkdirSync(sub);

  put(join(market, ".claude-plugin", "marketplace.json"), {
    name: MARKET,
    owner: { name: "canary" },
    plugins: ["alpha", "beta", "eps", "zeta"].map((name) => ({
      name,
      source: { source: "github", repo: `example-invalid/${name}` },
    })),
  });
  put(join(cfg, "plugins", "known_marketplaces.json"), {
    [MARKET]: {
      source: { source: "directory", path: market },
      installLocation: market,
      lastUpdated: "2026-11-01T00:00:00.000Z",
    },
  });
  const copy = (name: string, version: string, extra: Record<string, unknown> = {}) => {
    const dir = join(cfg, "plugins", "cache", MARKET, name, version);
    put(join(dir, ".claude-plugin", "plugin.json"), {
      name,
      version,
      description: "canary",
      ...extra,
    });
    return dir;
  };
  const alpha2 = copy("alpha", "2.0.0");
  const alpha1 = copy("alpha", "1.0.0");
  const beta1 = copy("beta", "1.0.0");
  const eps1 = copy("eps", "1.0.0", { dependencies: ["zeta"] });
  const zeta1 = copy("zeta", "1.0.0");
  const stamp = "2026-11-01T00:00:00.000Z";
  const row = (
    scope: string,
    installPath: string,
    version: string,
    projectPath?: string,
    auto?: boolean
  ) => ({
    scope,
    ...(projectPath ? { projectPath } : {}),
    installPath,
    version,
    installedAt: stamp,
    lastUpdated: stamp,
    ...(auto ? { auto: true } : {}),
  });
  const realWorktree = realpathSync(worktree);
  const realMain = realpathSync(main);
  put(join(cfg, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      [`alpha@${MARKET}`]: [
        row("project", alpha2, "2.0.0", realWorktree),
        row("user", alpha1, "1.0.0"),
      ],
      [`beta@${MARKET}`]: [row("project", beta1, "1.0.0", realMain)],
      [`eps@${MARKET}`]: [row("user", eps1, "1.0.0")],
      [`zeta@${MARKET}`]: [row("user", zeta1, "1.0.0", undefined, true)],
    },
  });
  put(join(cfg, "settings.json"), {
    enabledPlugins: {
      [`alpha@${MARKET}`]: true,
      [`beta@${MARKET}`]: true,
      [`eps@${MARKET}`]: true,
    },
  });
  put(join(cfg, ".claude.json"), { hasCompletedOnboarding: true, numStartups: 5, projects: {} });
  return {
    cfg,
    home,
    // the outside folder boots first: a later boot adds rows that would hide what it tests
    folders: {
      outside: realpathSync(outside),
      main: realMain,
      sub: realpathSync(sub),
      worktree: realWorktree,
    },
    copies: { alpha1, alpha2, beta1 },
  };
}

/** Runs one quiet boot to its exit, its group killed at {@link BOOT_MS}. */
function boot(
  bin: string,
  cwd: string,
  env: Record<string, string>
): Promise<{ events: unknown[]; exit: string }> {
  return new Promise((settle) => {
    const child = spawn(
      bin,
      ["--output-format", "stream-json", "--verbose", "--no-session-persistence", "-p", "/effort"],
      { cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: true }
    );
    let out = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      out += chunk;
    });
    let killed = false;
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      killed = true;
      killGroup();
    }, BOOT_MS);
    let code: number | null = null;
    child.on("exit", (c) => {
      code = c;
      killGroup();
    });
    const done = () => {
      clearTimeout(timer);
      const events: unknown[] = [];
      for (const line of out.split("\n")) {
        try {
          events.push(JSON.parse(line));
        } catch {
          // not an event
        }
      }
      settle({ events, exit: killed ? "killed" : String(code) });
    };
    child.on("error", done);
    child.on("close", done);
  });
}

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The marketplace plugins an init event lists, id → real folder, or null without one. */
export function initPluginsOf(events: unknown[]): Record<string, string> | null {
  const init = events.find(
    (e): e is { plugins?: unknown } =>
      typeof e === "object" &&
      e !== null &&
      (e as { type?: unknown }).type === "system" &&
      (e as { subtype?: unknown }).subtype === "init"
  );
  if (!init || !Array.isArray(init.plugins)) return null;
  const loaded: Record<string, string> = {};
  for (const entry of init.plugins as Array<{ source?: unknown; path?: unknown }>) {
    if (typeof entry?.source !== "string" || typeof entry.path !== "string") continue;
    if (!entry.source.endsWith(`@${MARKET}`)) continue;
    loaded[entry.source] = realOr(entry.path);
  }
  return loaded;
}

/** claudish's answer for each folder, id → real folder. */
export function resolverAnswer(
  folders: Record<string, string>,
  env: Record<string, string>
): LoadedByFolder {
  const answer: LoadedByFolder = {};
  for (const [label, cwd] of Object.entries(folders)) {
    const at = pluginsLoadedAt({ cwd, env, flags: [], layer: null, managed: [] });
    answer[label] = at.ok
      ? Object.fromEntries([...at.loaded].map(([id, copy]) => [id, realOr(copy.path)]))
      : { [`<${at.outcome}>`]: at.file };
  }
  return answer;
}

const sameMap = (a: Record<string, string>, b: Record<string, string>) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** The reading of the boots' results against claudish's answer. */
export function pluginResolveReadingOf(
  world: Pick<PluginResolveWorld, "copies">,
  loaded: Record<string, Record<string, string> | null>,
  answer: LoadedByFolder,
  exits: string[],
  modelRequests: number
): PluginResolveReading {
  const labels = Object.keys(answer);
  const allInit = labels.every((label) => loaded[label] != null);
  const differs = labels.find((label) => !sameMap(loaded[label] ?? {}, answer[label] ?? {}));
  const alpha = `alpha@${MARKET}`;
  const beta = `beta@${MARKET}`;
  const exercised =
    loaded.main?.[alpha] === realOr(world.copies.alpha2) &&
    loaded.outside?.[alpha] === realOr(world.copies.alpha1) &&
    loaded.outside?.[beta] === undefined;
  const eps = `eps@${MARKET}`;
  const demoted = allInit && labels.every((label) => loaded[label]?.[eps] === undefined);
  return {
    boot: allInit ? "init" : "no-init",
    resolver: !allInit ? "unread" : differs === undefined ? "matches" : `differs:${differs}`,
    rows: exercised ? "exercised" : "unexercised",
    dependency: !allInit ? "unread" : demoted ? "demoted" : "loaded",
    modelRequests,
    exit: exits.every((e) => e === "0") ? "0" : exits.join(","),
  };
}

/**
 * Runs the check in `world` (an empty real directory) with `bin`. `baseEnv` is the canary's
 * environment, already without Claude Code's and Anthropic's variables.
 */
export async function runPluginResolveCheck(
  bin: string,
  world: string,
  baseEnv: Record<string, string>
): Promise<{ reading: PluginResolveReading; summary: string }> {
  let modelRequests = 0;
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname.includes("/messages")) modelRequests++;
      return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
    },
  });
  try {
    const built = buildPluginResolveWorld(world);
    const env: Record<string, string> = {
      ...baseEnv,
      HOME: built.home,
      CLAUDE_CONFIG_DIR: built.cfg,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${listener.port}`,
      ANTHROPIC_API_KEY: PLACEHOLDER_KEY,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      HTTPS_PROXY: "http://127.0.0.1:9",
    };
    const loaded: Record<string, Record<string, string> | null> = {};
    const answer: LoadedByFolder = {};
    const exits: string[] = [];
    const installFile = join(built.cfg, "plugins", "installed_plugins.json");
    const before = readFileSync(installFile, "utf8");
    for (const [label, cwd] of Object.entries(built.folders)) {
      Object.assign(answer, resolverAnswer({ [label]: cwd }, env));
      const run = await boot(bin, cwd, env);
      loaded[label] = initPluginsOf(run.events);
      exits.push(run.exit);
    }
    const rewritten = readFileSync(installFile, "utf8") !== before;
    const reading = pluginResolveReadingOf(built, loaded, answer, exits, modelRequests);
    const short = (m: Record<string, string> | null | undefined) =>
      m == null
        ? "no init"
        : Object.entries(m)
            .sort()
            .map(([id, path]) => `${id}=${path.split("/").slice(-1)[0]}`)
            .join(" ") || "none";
    const summary = [
      ...Object.keys(built.folders).map(
        (label) => `${label}: claude ${short(loaded[label])} | claudish ${short(answer[label])}`
      ),
      `installed_plugins.json ${rewritten ? "rewritten" : "kept"} by the boots`,
    ].join("\n");
    return { reading, summary };
  } finally {
    listener.stop(true);
  }
}

/** Process-level coverage for caller setup inheritance in a real headless magmux pane. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, sep } from "node:path";

import { sockRootFor } from "../pane/pane-launch.js";
import {
  MAX_LIVE_PANES,
  livePaneCount,
  releasePaneReservations,
  reservePanes,
} from "../pane/pane-registry.js";
import {
  MAGMUX,
  NO_MAGMUX_MESSAGE,
  type PaneTestEnv,
  killLeftovers,
  makePaneTestEnv,
  waitNoOrphans,
} from "../pane/test-helpers/hermetic-env.js";
import { FINISH_PANE_TEST_HOOK_MS, FINISH_PANE_TEST_MS } from "../test-helpers/team-pane.js";
import { SessionManager } from "./session-manager.js";

const T_PANE = 30_000;

type ChildProbe = {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  claudeJson: string | null;
};
type InheritedSettings = { enabledPlugins: Record<string, boolean>; model?: string };
type McpConfigFile = { mcpServers: Record<string, unknown> };

/** The inherited MCP server file's name in the session dir. */
const INHERITED_MCP = "inherited-mcp.json";

/** A caller `.mcp.json` server whose argument names a variable the child must expand itself. */
const KEEP_SERVER = { command: "/bin/sh", args: ["-c", "echo ${SOME_VAR} > /dev/null"] };
const DROPPED_SERVER = { command: "/usr/bin/true", args: [] };
const LOCAL_SERVER = { type: "stdio", command: "/usr/bin/true", args: ["local"] };

function put(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}

/** `.mcp.json` with `keep` and `dropped`, and a local settings file that disables `dropped`. */
function writeCallerMcp(caller: string): void {
  put(join(caller, ".mcp.json"), { mcpServers: { keep: KEEP_SERVER, dropped: DROPPED_SERVER } });
  put(join(caller, ".claude", "settings.local.json"), { disabledMcpjsonServers: ["dropped"] });
}

/** A main checkout: a `.git` directory, as Git lays it out. */
function mainCheckout(dir: string): void {
  mkdirSync(join(dir, ".git"), { recursive: true });
}

/** A linked worktree `worktree` of the main checkout `main`, written as Git lays it out. */
function linkedWorktree(main: string, worktree: string): void {
  const gitDir = join(main, ".git", "worktrees", "wt");
  mkdirSync(gitDir, { recursive: true });
  put(join(gitDir, "commondir"), "../..\n");
  put(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
}

/** Claude Code's global config holding local-scope servers keyed by `projectKey`. */
function writeLocalScope(file: string, projectKey: string, servers: Record<string, unknown>): void {
  put(file, { projects: { [projectKey]: { mcpServers: servers } } });
}

/** Every `--mcp-config` token in an argv, in both spellings. */
function mcpConfigTokens(argv: string[]): string[] {
  return argv.filter((arg) => arg === "--mcp-config" || arg.startsWith("--mcp-config="));
}

function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error("waitUntil timed out"));
      setTimeout(check, 20);
    };
    check();
  });
}

describe.skipIf(!MAGMUX)(
  `SessionCreateOptions setup inheritance (${MAGMUX ? "magmux" : NO_MAGMUX_MESSAGE})`,
  () => {
    let t: PaneTestEnv;
    let sessionsDir: string;
    let probe: string;
    let managers: SessionManager[];

    beforeEach(() => {
      t = makePaneTestEnv();
      sessionsDir = join(t.tmp, "sessions");
      probe = join(t.tmp, "probe-{session}.json");
      managers = [];
    });

    afterEach(async () => {
      for (const m of managers) await m.shutdownAll();
      const report = await waitNoOrphans({ sockRoot: t.sockRoot }, FINISH_PANE_TEST_MS);
      killLeftovers({ sockRoot: t.sockRoot });
      t.cleanup();
      expect(report).toEqual({ processes: [], files: [] });
    }, FINISH_PANE_TEST_HOOK_MS);

    function makeManager(env: Record<string, string> = t.env): SessionManager {
      // An empty managed dir: the machine's own managed files never decide a result here.
      const managed = join(t.tmp, "managed");
      const manager = new SessionManager({
        sessionsDir,
        hostPid: 1,
        parentEnv: { ...env, FAKE_PROBE_FILE: probe },
        paneTimings: { replStableMs: 200 },
        managedPaths: {
          managedSettingsFile: join(managed, "managed-settings.json"),
          managedSettingsDropInDir: join(managed, "managed-settings.d"),
          managedMcpFile: join(managed, "managed-mcp.json"),
          managedPreferencePlists: [
            join(managed, "prefs", "user", "com.anthropic.claudecode.plist"),
            join(managed, "prefs", "com.anthropic.claudecode.plist"),
          ],
          remoteSettingsFile: join(managed, "remote-settings.json"),
          registryPolicyKeys: [],
          // the plists are JSON text here: no plutil, and nothing under /Library
          readPlist: (path) => readFileSync(path, "utf-8"),
        },
      });
      managers.push(manager);
      return manager;
    }

    async function childProbe(manager: SessionManager, sessionId: string): Promise<ChildProbe> {
      const path = probe.replace("{session}", manager.getSession(sessionId).claudeSessionId);
      // the child writes the file in more than one write: wait until it parses, not until it exists
      let parsed: ChildProbe | null = null;
      await waitUntil(() => {
        try {
          parsed = JSON.parse(readFileSync(path, "utf-8")) as ChildProbe;
          return true;
        } catch {
          return false;
        }
      });
      return parsed as unknown as ChildProbe;
    }

    async function expectInheritedSession(claudishFlags: string[]): Promise<InheritedSettings> {
      const caller = join(t.tmp, "caller");
      const work = join(t.tmp, "work");
      mkdirSync(join(caller, ".claude"), { recursive: true });
      mkdirSync(work);
      const callerSettings = join(caller, ".claude", "settings.json");
      writeFileSync(callerSettings, '{"enabledPlugins":{"dev@magus":true}}\n');
      const before = readFileSync(callerSettings);
      const manager = makeManager();

      const sessionId = await manager.createSession({
        model: "fake-env_probe",
        cwd: work,
        setupFrom: caller,
        claudishFlags,
      });
      const child = await childProbe(manager, sessionId);
      const sessionDir = join(sessionsDir, sessionId);
      expect(manager.getDiagnostics(sessionId).sessionDir).toBe(sessionDir);
      expect(child.argv.filter((arg) => arg === "--settings")).toHaveLength(1);
      expect(child.argv.some((arg) => arg.startsWith("--settings="))).toBe(false);
      const settingsPath = child.argv[child.argv.indexOf("--settings") + 1];
      expect(isAbsolute(settingsPath)).toBe(true);
      expect(settingsPath).toBe(join(sessionDir, "inherited-settings.json"));
      expect(settingsPath.startsWith(`${sessionsDir}${sep}`)).toBe(true);
      expect(settingsPath.startsWith(`${work}${sep}`)).toBe(false);
      expect(settingsPath.startsWith(`${caller}${sep}`)).toBe(false);

      const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as InheritedSettings;
      expect(settings.enabledPlugins["dev@magus"]).toBe(true);
      expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
      expect(child.cwd).toBe(realpathSync(work));
      const spawn = JSON.parse(readFileSync(join(sessionDir, "spawn.json"), "utf-8")) as Record<
        string,
        unknown
      >;
      expect(spawn.setupFrom).toBe(caller);

      await manager.shutdownAll();
      expect(readdirSync(work)).toEqual([]);
      expect(readFileSync(callerSettings)).toEqual(before);
      return settings;
    }

    test(
      "inherits caller plugins through one private settings file outside the work directory",
      async () => {
        // REGRESSION: MTL-204/MTL-185 sandbox child lost the caller's plugins — /dev:fix session dev-fix-20261022-023522-f75563b5
        await expectInheritedSession([]);
      },
      T_PANE
    );

    test(
      "merges a caller settings flag into the inherited file without adding another settings flag",
      async () => {
        // REGRESSION: MTL-204/MTL-185 sandbox child lost the caller's plugins — /dev:fix session dev-fix-20261022-023522-f75563b5
        const settings = await expectInheritedSession(["--settings", '{"model":"c"}']);
        expect(settings.model).toBe("c");
      },
      T_PANE
    );

    test(
      "omitting setupFrom adds no settings flag, inherited file, or spawn metadata",
      async () => {
        // REGRESSION: MTL-204/MTL-185 sandbox child lost the caller's plugins — /dev:fix session dev-fix-20261022-023522-f75563b5
        const work = join(t.tmp, "work");
        mkdirSync(work);
        const manager = makeManager();
        const sessionId = await manager.createSession({
          model: "fake-env_probe",
          cwd: work,
          claudishFlags: [],
        });
        const child = await childProbe(manager, sessionId);
        const sessionDir = join(sessionsDir, sessionId);

        expect(manager.getDiagnostics(sessionId).sessionDir).toBe(sessionDir);
        expect(
          child.argv.filter((arg) => arg === "--settings" || arg.startsWith("--settings="))
        ).toEqual([]);
        expect(existsSync(join(sessionDir, "inherited-settings.json"))).toBe(false);
        const spawn = JSON.parse(readFileSync(join(sessionDir, "spawn.json"), "utf-8")) as Record<
          string,
          unknown
        >;
        expect(spawn).not.toHaveProperty("setupFrom");
        expect(child.cwd).toBe(realpathSync(work));

        await manager.shutdownAll();
        expect(readdirSync(work)).toEqual([]);
      },
      T_PANE
    );

    /** Start an env_probe child and return its argv probe and session dir. */
    async function startChild(
      manager: SessionManager,
      opts: { cwd: string; setupFrom?: string; claudishFlags: string[] }
    ): Promise<{ child: ChildProbe; sessionDir: string }> {
      const sessionId = await manager.createSession({ model: "fake-env_probe", ...opts });
      const child = await childProbe(manager, sessionId);
      return { child, sessionDir: join(sessionsDir, sessionId) };
    }

    function readInheritedMcp(child: ChildProbe, sessionDir: string): McpConfigFile {
      const mcpPath = join(sessionDir, INHERITED_MCP);
      expect(mcpConfigTokens(child.argv)).toEqual(["--mcp-config"]);
      expect(child.argv[child.argv.indexOf("--mcp-config") + 1]).toBe(mcpPath);
      expect(statSync(mcpPath).mode & 0o777).toBe(0o600);
      return JSON.parse(readFileSync(mcpPath, "utf-8")) as McpConfigFile;
    }

    function expectNoInheritedMcp(child: ChildProbe, sessionDir: string): void {
      expect(mcpConfigTokens(child.argv)).toEqual([]);
      expect(existsSync(join(sessionDir, INHERITED_MCP))).toBe(false);
    }

    test(
      "hands a work_dir child outside the caller's tree the caller's .mcp.json servers in one private --mcp-config file",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(t.tmp, "work");
        writeCallerMcp(caller);
        mkdirSync(work);
        const manager = makeManager({ ...t.env, SOME_VAR: "expanded-secret" });

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: ["--effort", "high"],
        });

        expect(child.argv).toContain("--effort");
        const config = readInheritedMcp(child, sessionDir);
        expect(child.argv.indexOf("--mcp-config")).toBeLessThan(child.argv.indexOf("--effort"));
        expect(Object.keys(config)).toEqual(["mcpServers"]);
        expect(config.mcpServers).toEqual({ keep: KEEP_SERVER });
        const text = readFileSync(join(sessionDir, INHERITED_MCP), "utf-8");
        expect(text).toContain("${SOME_VAR}");
        expect(text).not.toContain("expanded-secret");

        await manager.shutdownAll();
        expect(readdirSync(work)).toEqual([]);
      },
      T_PANE
    );

    test(
      "adds no --mcp-config for a work_dir inside the caller's tree, which reads .mcp.json itself",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(caller, "sub");
        writeCallerMcp(caller);
        mkdirSync(work);
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: [],
        });

        expectNoInheritedMcp(child, sessionDir);
        await manager.shutdownAll();
      },
      T_PANE
    );

    test(
      "adds no --mcp-config when the caller's flags carry --strict-mcp-config",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(t.tmp, "work");
        writeCallerMcp(caller);
        mkdirSync(work);
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: ["--strict-mcp-config"],
        });

        expect(child.argv).toContain("--strict-mcp-config");
        expectNoInheritedMcp(child, sessionDir);
        await manager.shutdownAll();
        expect(readdirSync(work)).toEqual([]);
      },
      T_PANE
    );

    test(
      "adds no --mcp-config when setup inheritance is off",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(t.tmp, "work");
        writeCallerMcp(caller);
        mkdirSync(work);
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, { cwd: work, claudishFlags: [] });

        expectNoInheritedMcp(child, sessionDir);
        await manager.shutdownAll();
        expect(readdirSync(work)).toEqual([]);
      },
      T_PANE
    );

    test(
      "hands a separate repository inside the caller's tree the caller's local-scope servers from HOME's .claude.json",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(caller, "nested-repo");
        mainCheckout(caller);
        mainCheckout(work);
        writeLocalScope(join(t.home, ".claude.json"), caller, { localsrv: LOCAL_SERVER });
        const { CLAUDE_CONFIG_DIR: _configDir, ...homeOnly } = t.env;
        const manager = makeManager(homeOnly);

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: [],
        });

        expect(readInheritedMcp(child, sessionDir).mcpServers).toEqual({ localsrv: LOCAL_SERVER });
        await manager.shutdownAll();
        expect(readdirSync(work)).toEqual([".git"]);
      },
      T_PANE
    );

    test(
      "reads local-scope servers from CLAUDE_CONFIG_DIR's .claude.json when it is set",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(caller, "nested-repo");
        mainCheckout(caller);
        mainCheckout(work);
        writeLocalScope(join(t.configDir, ".claude.json"), caller, { localsrv: LOCAL_SERVER });
        writeLocalScope(join(t.home, ".claude.json"), caller, { homesrv: LOCAL_SERVER });
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: [],
        });

        expect(readInheritedMcp(child, sessionDir).mcpServers).toEqual({ localsrv: LOCAL_SERVER });
        await manager.shutdownAll();
        expect(readdirSync(work)).toEqual([".git"]);
      },
      T_PANE
    );

    test(
      "puts the inherited --mcp-config before the caller's own --mcp-config, so the caller's file wins a name clash",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(t.tmp, "work");
        writeCallerMcp(caller);
        mkdirSync(work);
        const own = join(t.tmp, "own-mcp.json");
        put(own, { mcpServers: { keep: DROPPED_SERVER } });
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: ["--mcp-config", own],
        });

        const inheritedPath = join(sessionDir, INHERITED_MCP);
        const configs = child.argv.flatMap((arg, i) =>
          arg === "--mcp-config" ? [child.argv[i + 1]] : []
        );
        expect(configs).toEqual([inheritedPath, own]);
        expect(statSync(inheritedPath).mode & 0o777).toBe(0o600);
        await manager.shutdownAll();
        expect(readdirSync(work)).toEqual([]);
      },
      T_PANE
    );

    test(
      "adds no --mcp-config for a linked worktree of the caller's repository inside its tree",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(caller, "wt");
        mainCheckout(caller);
        linkedWorktree(caller, work);
        writeLocalScope(join(t.configDir, ".claude.json"), caller, { localsrv: LOCAL_SERVER });
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: [],
        });

        expectNoInheritedMcp(child, sessionDir);
        await manager.shutdownAll();
      },
      T_PANE
    );

    /* ───────────── the caller's plugin copies, from Claude Code's config files ───────────── */

    /** A plugin copy in the test's plugin cache whose manifest names it `name`. */
    function pluginCopy(name: string, version: string): string {
      const dir = join(t.env.CLAUDE_CONFIG_DIR as string, "plugins", "cache", "m", name, version);
      put(join(dir, ".claude-plugin", "plugin.json"), { name, version });
      return dir;
    }

    /** Every `--plugin-dir` value in an argv, in order; fails on the `=` spelling. */
    function pluginDirs(argv: string[]): string[] {
      expect(argv.some((arg) => arg.startsWith("--plugin-dir="))).toBe(false);
      return argv.flatMap((arg, i) => (arg === "--plugin-dir" ? [argv[i + 1] as string] : []));
    }

    function spawnRecord(sessionDir: string): Record<string, unknown> {
      return JSON.parse(readFileSync(join(sessionDir, "spawn.json"), "utf-8")) as Record<
        string,
        unknown
      >;
    }

    function expectNoInheritedPlugins(child: ChildProbe, sessionDir: string): void {
      expect(pluginDirs(child.argv)).toEqual([]);
      expect(spawnRecord(sessionDir)).not.toHaveProperty("inheritedPlugins");
    }

    /**
     * Claude Code's config for a caller at `caller` (created, a main checkout) and a `work`
     * (created): alpha is installed for the caller's project at 2.0.0, listed before its user
     * row at 1.0.0; beta is installed for the caller's project only; gamma for the user only.
     * The user settings enable all three.
     */
    function installPlugins(caller: string, work: string): { alpha2: string; beta1: string } {
      mainCheckout(caller);
      mkdirSync(work, { recursive: true });
      const callerReal = realpathSync(caller);
      const alpha2 = pluginCopy("alpha", "2.0.0");
      const alpha1 = pluginCopy("alpha", "1.0.0");
      const beta1 = pluginCopy("beta", "1.0.0");
      const gamma1 = pluginCopy("gamma", "1.0.0");
      const cfg = t.env.CLAUDE_CONFIG_DIR as string;
      const row = (scope: string, installPath: string, version: string) => ({
        scope,
        ...(scope === "project" ? { projectPath: callerReal } : {}),
        installPath,
        version,
        installedAt: "2026-01-01T00:00:00.000Z",
        lastUpdated: "2026-01-01T00:00:00.000Z",
      });
      put(join(cfg, "plugins", "installed_plugins.json"), {
        version: 2,
        plugins: {
          "alpha@m": [row("project", alpha2, "2.0.0"), row("user", alpha1, "1.0.0")],
          "beta@m": [row("project", beta1, "1.0.0")],
          "gamma@m": [row("user", gamma1, "1.0.0")],
        },
      });
      put(join(cfg, "settings.json"), {
        enabledPlugins: { "alpha@m": true, "beta@m": true, "gamma@m": true },
      });
      return { alpha2, beta1 };
    }

    test(
      "hands an outside work_dir child the caller's copies it would load at another version or not at all, after the inherited --mcp-config and before the caller's flags",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(t.tmp, "work");
        const { alpha2, beta1 } = installPlugins(caller, work);
        writeCallerMcp(caller);
        // a managed source that sets no plugin key does not stop the hand-over
        put(join(t.tmp, "managed", "managed-settings.json"), {
          permissions: { deny: ["Bash(rm:*)"] },
        });
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: ["--effort", "high"],
        });

        expect(pluginDirs(child.argv)).toEqual([alpha2, beta1]);
        const at = (token: string) => child.argv.indexOf(token);
        const firstPluginDir = at("--plugin-dir");
        expect(at("--mcp-config")).toBeLessThan(firstPluginDir);
        expect(child.argv[firstPluginDir - 1]).toBe(join(sessionDir, INHERITED_MCP));
        expect(child.argv.slice(firstPluginDir, firstPluginDir + 5)).toEqual([
          "--plugin-dir",
          alpha2,
          "--plugin-dir",
          beta1,
          "--effort",
        ]);
        const spawn = spawnRecord(sessionDir);
        expect(spawn.inheritedPlugins).toEqual([
          { id: "alpha@m", version: "2.0.0" },
          { id: "beta@m", version: "1.0.0" },
        ]);
        expect(spawn.pluginHandover).toBe("ok");
        expect(readFileSync(join(sessionDir, "spawn.json"), "utf-8")).not.toContain(
          join(t.env.CLAUDE_CONFIG_DIR as string, "plugins")
        );
        await manager.shutdownAll();
        expect(readdirSync(work)).toEqual([]);
      },
      T_PANE
    );

    test(
      "hands no --plugin-dir to a child in the same repository",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(caller, "sub");
        installPlugins(caller, work);
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: [],
        });

        expectNoInheritedPlugins(child, sessionDir);
        expect(spawnRecord(sessionDir)).not.toHaveProperty("pluginHandover");
        await manager.shutdownAll();
      },
      T_PANE
    );

    test(
      "hands no --plugin-dir when setup inheritance is off",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(t.tmp, "work");
        installPlugins(caller, work);
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, { cwd: work, claudishFlags: [] });

        expectNoInheritedPlugins(child, sessionDir);
        expect(spawnRecord(sessionDir)).not.toHaveProperty("pluginHandover");
        await manager.shutdownAll();
      },
      T_PANE
    );

    test(
      "hands no --plugin-dir and no --mcp-config under a managed disableSideloadFlags, in the settings file or a preference plist",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(t.tmp, "work");
        installPlugins(caller, work);
        writeCallerMcp(caller);
        for (const source of [
          join(t.tmp, "managed", "managed-settings.json"),
          join(t.tmp, "managed", "prefs", "com.anthropic.claudecode.plist"),
        ]) {
          rmSync(join(t.tmp, "managed"), { recursive: true, force: true });
          put(source, { disableSideloadFlags: true });
          const manager = makeManager();

          const { child, sessionDir } = await startChild(manager, {
            cwd: work,
            setupFrom: caller,
            claudishFlags: [],
          });

          expectNoInheritedPlugins(child, sessionDir);
          expectNoInheritedMcp(child, sessionDir);
          expect(spawnRecord(sessionDir).pluginHandover).toBe("sideload_flags_disabled");
          await manager.shutdownAll();
        }
      },
      T_PANE * 2
    );

    test(
      "does not hand over a plugin the caller's --settings turn off for the child",
      async () => {
        const caller = join(t.tmp, "caller");
        const work = join(t.tmp, "work");
        const { beta1 } = installPlugins(caller, work);
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, {
          cwd: work,
          setupFrom: caller,
          claudishFlags: ["--settings", '{"enabledPlugins":{"alpha@m":false}}'],
        });

        expect(pluginDirs(child.argv)).toEqual([beta1]);
        expect(spawnRecord(sessionDir).inheritedPlugins).toEqual([
          { id: "beta@m", version: "1.0.0" },
        ]);
        await manager.shutdownAll();
      },
      T_PANE
    );

    /* ───────────── the work_dir's folder trust ───────────── */

    test(
      "records folder trust for an untrusted work_dir in the child's .claude.json before the child starts, and leaves every other key",
      async () => {
        const work = join(t.tmp, "work");
        mkdirSync(work);
        const config = join(t.env.CLAUDE_CONFIG_DIR as string, ".claude.json");
        put(config, { numStartups: 7, projects: { "/elsewhere": { allowedTools: ["Read"] } } });
        const manager = makeManager();

        const { sessionDir } = await startChild(manager, { cwd: work, claudishFlags: [] });

        expect(spawnRecord(sessionDir).workDirTrust).toBe("written");
        const after = JSON.parse(readFileSync(config, "utf-8")) as {
          numStartups: number;
          projects: Record<string, Record<string, unknown>>;
        };
        expect(after.numStartups).toBe(7);
        expect(after.projects["/elsewhere"]).toEqual({ allowedTools: ["Read"] });
        expect(after.projects[realpathSync(work)]?.hasTrustDialogAccepted).toBe(true);
        await manager.shutdownAll();
      },
      T_PANE
    );

    test(
      "records folder trust for the pane root before the child starts, keyed by its real path",
      async () => {
        const work = join(t.tmp, "work");
        mkdirSync(work);
        const config = join(t.env.CLAUDE_CONFIG_DIR as string, ".claude.json");
        put(config, { projects: {} });
        const manager = makeManager();

        const { child, sessionDir } = await startChild(manager, { cwd: work, claudishFlags: [] });

        expect(spawnRecord(sessionDir).paneRootTrust).toBe("written");
        const root = realpathSync(t.sockRoot);
        const seen = JSON.parse(child.claudeJson ?? "{}") as {
          projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
        };
        expect(seen.projects?.[root]?.hasTrustDialogAccepted).toBe(true);
        // the turn directory passed as --add-dir lies under that root and gets no key of its own
        const addDir = child.argv[child.argv.indexOf("--add-dir") + 1] as string;
        expect(realpathSync(addDir).startsWith(`${root}/`)).toBe(true);
        expect(Object.keys(seen.projects ?? {}).sort()).toEqual([root, realpathSync(work)].sort());
        await manager.shutdownAll();
      },
      T_PANE
    );

    test(
      "a session refused at the pane limit writes no folder trust",
      async () => {
        const work = join(t.tmp, "work");
        mkdirSync(work);
        const config = join(t.env.CLAUDE_CONFIG_DIR as string, ".claude.json");
        put(config, { projects: {} });
        const before = readFileSync(config, "utf-8");
        const manager = makeManager();
        const root = sockRootFor({ ...t.env, FAKE_PROBE_FILE: probe });
        const fill = MAX_LIVE_PANES - livePaneCount(root);
        reservePanes(fill, root);
        try {
          await expect(
            manager.createSession({ model: "fake-env_probe", cwd: work, claudishFlags: [] })
          ).rejects.toThrow("pane_limit");
        } finally {
          releasePaneReservations(fill);
        }
        expect(readFileSync(config, "utf-8")).toBe(before);
        await manager.shutdownAll();
      },
      T_PANE
    );

    test(
      "a child passed --ignore-persisted-trust gets no folder trust record",
      async () => {
        const work = join(t.tmp, "work");
        mkdirSync(work);
        const config = join(t.env.CLAUDE_CONFIG_DIR as string, ".claude.json");
        put(config, { projects: {} });
        const before = readFileSync(config, "utf-8");
        const manager = makeManager();
        const { sessionDir } = await startChild(manager, {
          cwd: work,
          claudishFlags: ["--ignore-persisted-trust"],
        });
        expect(spawnRecord(sessionDir).workDirTrust).toBe("ignored_trust");
        expect(readFileSync(config, "utf-8")).toBe(before);
        await manager.shutdownAll();
      },
      T_PANE
    );

    test(
      "leaves a work_dir already trusted as it is, and starts the session when the config cannot be read",
      async () => {
        const work = join(t.tmp, "work");
        mkdirSync(work);
        const config = join(t.env.CLAUDE_CONFIG_DIR as string, ".claude.json");
        put(config, { projects: { [realpathSync(work)]: { hasTrustDialogAccepted: true } } });
        const manager = makeManager();
        const trusted = await startChild(manager, { cwd: work, claudishFlags: [] });
        expect(spawnRecord(trusted.sessionDir).workDirTrust).toBe("already_trusted");

        put(config, "{not json");
        const unreadable = await startChild(manager, { cwd: work, claudishFlags: [] });
        expect(spawnRecord(unreadable.sessionDir).workDirTrust).toBe("config_unreadable");
        expect(readFileSync(config, "utf-8")).toBe("{not json");
        await manager.shutdownAll();
      },
      T_PANE
    );
  }
);

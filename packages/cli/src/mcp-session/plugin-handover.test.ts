/**
 * The caller's plugin copies for a `setup_from` child outside setup_from's repository, read
 * from Claude Code's own config files. Every world is a temp dir: its own config dir and home,
 * passed explicitly, so no test reads the machine's `~/.claude` or managed files.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as logger from "../logger.js";
import type { ManagedPaths } from "./inherited-settings.js";
import {
  type InstallRow,
  applicableInstall,
  inheritedPluginsFor,
  pluginsLoadedAt,
} from "./plugin-handover.js";

let root: string;
let cfg: string;
let env: Record<string, string>;
let managed: Partial<ManagedPaths>;

function put(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}

/** A main checkout: a `.git` directory, as Git lays it out. */
function mainCheckout(dir: string): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  return realpathSync(dir);
}

/** A linked worktree `worktree` of the main checkout `main`, written as Git lays it out. */
function linkedWorktree(main: string, worktree: string, name = "wt"): string {
  const gitDir = join(main, ".git", "worktrees", name);
  mkdirSync(gitDir, { recursive: true });
  put(join(gitDir, "commondir"), "../..\n");
  put(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  return realpathSync(worktree);
}

/** A plugin copy in the world's cache whose manifest names it `name`. */
function copy(name: string, version: string, opts: { manifestName?: string | null } = {}): string {
  const dir = join(cfg, "plugins", "cache", "m", name, version);
  mkdirSync(dir, { recursive: true });
  if (opts.manifestName !== null) {
    put(join(dir, ".claude-plugin", "plugin.json"), { name: opts.manifestName ?? name, version });
  }
  return realpathSync(dir);
}

const userRow = (installPath: string, version: string): InstallRow => ({
  scope: "user",
  installPath,
  version,
});
const projectRow = (projectPath: string, installPath: string, version: string): InstallRow => ({
  scope: "project",
  projectPath,
  installPath,
  version,
});

function installed(plugins: Record<string, InstallRow[]>, dir = join(cfg, "plugins")): void {
  put(join(dir, "installed_plugins.json"), { version: 2, plugins });
}

function userSettings(value: unknown, file = "settings.json"): void {
  put(join(cfg, file), value);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-handover-")));
  cfg = join(root, "cfg");
  mkdirSync(cfg, { recursive: true });
  env = { HOME: join(root, "home"), CLAUDE_CONFIG_DIR: cfg, PATH: "/usr/bin:/bin" };
  const m = join(root, "managed");
  managed = {
    managedSettingsFile: join(m, "managed-settings.json"),
    managedSettingsDropInDir: join(m, "managed-settings.d"),
    managedMcpFile: join(m, "managed-mcp.json"),
    managedPreferencePlists: [join(m, "prefs", "com.anthropic.claudecode.plist")],
    remoteSettingsFile: join(m, "remote-settings.json"),
    registryPolicyKeys: [],
    readPlist: () => null,
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("applicableInstall: the install row Claude Code loads for a cwd", () => {
  test("a project row keyed by the cwd, listed first, wins there; elsewhere the user row applies", () => {
    const proj = mainCheckout(join(root, "proj"));
    const outside = realpathSync(mkdtempSync(join(root, "out-")));
    const two = copy("alpha", "2.0.0");
    const one = copy("alpha", "1.0.0");
    const rows = [projectRow(proj, two, "2.0.0"), userRow(one, "1.0.0")];
    expect(applicableInstall(rows, proj)?.installPath).toBe(two);
    expect(applicableInstall(rows, outside)?.installPath).toBe(one);
  });

  test("rows are taken in file order: a user row listed before a project row wins in the project", () => {
    const proj = mainCheckout(join(root, "proj"));
    const two = copy("alpha", "2.0.0");
    const one = copy("alpha", "1.0.0");
    const rows = [userRow(one, "1.0.0"), projectRow(proj, two, "2.0.0")];
    expect(applicableInstall(rows, proj)?.installPath).toBe(one);
  });

  test("a row keyed by the main checkout applies in a subfolder and in a linked worktree of it", () => {
    const proj = mainCheckout(join(root, "proj"));
    const sub = join(proj, "sub");
    mkdirSync(sub);
    const wt = linkedWorktree(proj, join(root, "proj-wt"));
    const two = copy("alpha", "2.0.0");
    const rows = [projectRow(proj, two, "2.0.0")];
    expect(applicableInstall(rows, realpathSync(sub))?.installPath).toBe(two);
    expect(applicableInstall(rows, wt)?.installPath).toBe(two);
  });

  test("a row keyed by a linked worktree applies in the main checkout and in a sibling worktree", () => {
    const proj = mainCheckout(join(root, "proj"));
    const wt1 = linkedWorktree(proj, join(root, "wt1"), "wt1");
    const wt2 = linkedWorktree(proj, join(root, "wt2"), "wt2");
    const two = copy("alpha", "2.0.0");
    const rows = [projectRow(wt1, two, "2.0.0")];
    expect(applicableInstall(rows, proj)?.installPath).toBe(two);
    expect(applicableInstall(rows, wt2)?.installPath).toBe(two);
  });

  test("outside Git a project row applies only to its own folder, not to a subfolder", () => {
    const plain = realpathSync(mkdtempSync(join(root, "plain-")));
    const sub = join(plain, "sub");
    mkdirSync(sub);
    const two = copy("alpha", "2.0.0");
    const rows = [projectRow(plain, two, "2.0.0")];
    expect(applicableInstall(rows, plain)?.installPath).toBe(two);
    expect(applicableInstall(rows, realpathSync(sub))).toBeUndefined();
  });

  test("an applicable row whose folder is gone is passed over for the next applicable one", () => {
    const proj = mainCheckout(join(root, "proj"));
    const one = copy("alpha", "1.0.0");
    const gone = join(cfg, "plugins", "cache", "m", "alpha", "9.9.9");
    const rows = [projectRow(proj, gone, "9.9.9"), userRow(one, "1.0.0")];
    expect(applicableInstall(rows, proj)?.installPath).toBe(one);
  });
});

describe("pluginsLoadedAt", () => {
  test("loads a plugin enabled with true that has an applicable row; a list of versions leaves it off", () => {
    const proj = mainCheckout(join(root, "proj"));
    const a = copy("alpha", "1.0.0");
    const b = copy("beta", "1.0.0");
    installed({ "alpha@m": [userRow(a, "1.0.0")], "beta@m": [userRow(b, "1.0.0")] });
    userSettings({ enabledPlugins: { "alpha@m": true, "beta@m": ["1.0.0"] } });
    const at = pluginsLoadedAt({ cwd: proj, env, flags: [], layer: null, managed: [] });
    expect(at.ok).toBe(true);
    if (!at.ok) return;
    expect([...at.loaded.keys()]).toEqual(["alpha@m"]);
  });

  test("user < project < local < --settings layer < managed, later winning per plugin", () => {
    const proj = mainCheckout(join(root, "proj"));
    const ids = ["p1@m", "p2@m", "p3@m", "p4@m"];
    installed(Object.fromEntries(ids.map((id) => [id, [userRow(copy(id.slice(0, 2), "1"), "1")]])));
    userSettings({ enabledPlugins: { "p1@m": true, "p2@m": true, "p3@m": true, "p4@m": true } });
    put(join(proj, ".claude", "settings.json"), { enabledPlugins: { "p1@m": false } });
    put(join(proj, ".claude", "settings.local.json"), { enabledPlugins: { "p2@m": false } });
    const at = pluginsLoadedAt({
      cwd: proj,
      env,
      flags: [],
      layer: { enabledPlugins: { "p3@m": false, "p1@m": true } },
      managed: [{ enabledPlugins: { "p4@m": false } }],
    });
    expect(at.ok && [...at.loaded.keys()].sort()).toEqual(["p1@m"]);
  });

  test("--setting-sources without user drops the user settings' plugins", () => {
    const proj = mainCheckout(join(root, "proj"));
    installed({ "alpha@m": [userRow(copy("alpha", "1"), "1")] });
    userSettings({ enabledPlugins: { "alpha@m": true } });
    const at = pluginsLoadedAt({
      cwd: proj,
      env,
      flags: ["--setting-sources", "project,local"],
      layer: null,
      managed: [],
    });
    expect(at.ok && at.loaded.size).toBe(0);
  });

  test("cowork plugins mode reads cowork_settings.json and cowork_plugins/installed_plugins.json", () => {
    const proj = mainCheckout(join(root, "proj"));
    const a = copy("alpha", "1");
    installed({ "alpha@m": [userRow(a, "1")] }, join(cfg, "cowork_plugins"));
    userSettings({ enabledPlugins: { "alpha@m": true } }, "cowork_settings.json");
    const at = pluginsLoadedAt({
      cwd: proj,
      env: { ...env, CLAUDE_CODE_USE_COWORK_PLUGINS: "1" },
      flags: [],
      layer: null,
      managed: [],
    });
    expect(at.ok && at.loaded.get("alpha@m")?.path).toBe(a);
  });

  test("an unparseable user settings file reads as unreadable, naming the file", () => {
    const proj = mainCheckout(join(root, "proj"));
    installed({});
    userSettings("{not json");
    const at = pluginsLoadedAt({ cwd: proj, env, flags: [], layer: null, managed: [] });
    expect(at).toEqual({
      ok: false,
      outcome: "settings_unreadable",
      file: join(cfg, "settings.json"),
    });
  });
});

describe("inheritedPluginsFor", () => {
  /**
   * A caller main checkout `proj` and an outside `work`: alpha is project-installed in proj at
   * 2.0.0 and user-installed at 1.0.0; beta is project-installed in proj only; gamma is
   * user-installed only. All three are enabled in user settings.
   */
  function world(): { proj: string; work: string; alpha2: string; beta1: string } {
    const proj = mainCheckout(join(root, "proj"));
    const work = realpathSync(mkdtempSync(join(root, "work-")));
    const alpha2 = copy("alpha", "2.0.0");
    const alpha1 = copy("alpha", "1.0.0");
    const beta1 = copy("beta", "1.0.0");
    const gamma1 = copy("gamma", "1.0.0");
    installed({
      "alpha@m": [projectRow(proj, alpha2, "2.0.0"), userRow(alpha1, "1.0.0")],
      "beta@m": [projectRow(proj, beta1, "1.0.0")],
      "gamma@m": [userRow(gamma1, "1.0.0")],
    });
    userSettings({ enabledPlugins: { "alpha@m": true, "beta@m": true, "gamma@m": true } });
    return { proj, work, alpha2, beta1 };
  }

  const run = (
    proj: string,
    work: string,
    extra: { childFlags?: string[]; layer?: Record<string, unknown> | null; env?: object } = {}
  ) =>
    inheritedPluginsFor({
      setupReal: proj,
      childCwd: work,
      layer: extra.layer ?? null,
      childFlags: extra.childFlags ?? [],
      env: { ...env, ...extra.env },
      managed,
    });

  test("hands an outside child the caller's copies it would load elsewhere or not at all", () => {
    const { proj, work, alpha2, beta1 } = world();
    expect(run(proj, work)).toEqual({
      outcome: "ok",
      plugins: [
        { id: "alpha@m", version: "2.0.0", path: alpha2 },
        { id: "beta@m", version: "1.0.0", path: beta1 },
      ],
    });
  });

  test("hands nothing to a child in the same repository, and nothing without setup_from", () => {
    const { proj } = world();
    const sub = join(proj, "sub");
    mkdirSync(sub);
    const wt = linkedWorktree(proj, join(root, "proj-wt"));
    expect(run(proj, sub)).toBeNull();
    expect(run(proj, wt)).toBeNull();
    expect(
      inheritedPluginsFor({
        setupReal: undefined,
        childCwd: wt,
        layer: null,
        childFlags: [],
        env,
        managed,
      })
    ).toBeNull();
  });

  test("a plugin the inherited layer turns off is not handed over", () => {
    const { proj, work, beta1 } = world();
    const got = run(proj, work, { layer: { enabledPlugins: { "alpha@m": false } } });
    expect(got?.plugins.map((p) => p.path)).toEqual([beta1]);
  });

  test("a plugin the work_dir's own settings turn off is not handed over, with a log line", () => {
    const { proj, work, alpha2 } = world();
    put(join(work, ".claude", "settings.json"), { enabledPlugins: { "beta@m": false } });
    const logged = spyOn(logger, "log").mockImplementation(() => {});
    let got: ReturnType<typeof run>;
    let lines: string[] = [];
    try {
      got = run(proj, work);
    } finally {
      lines = logged.mock.calls.map((c) => String(c[0]));
      logged.mockRestore();
    }
    expect(got?.plugins.map((p) => p.path)).toEqual([alpha2]);
    expect(lines.some((l) => l.includes("beta@m") && l.includes("work_dir's own settings"))).toBe(
      true
    );
  });

  test("the child's own --plugin-dir copy of the same name wins", () => {
    const { proj, work, beta1 } = world();
    const own = join(root, "own-alpha");
    put(join(own, ".claude-plugin", "plugin.json"), { name: "alpha" });
    expect(
      run(proj, work, { childFlags: ["--plugin-dir", own] })?.plugins.map((p) => p.path)
    ).toEqual([beta1]);
    // a manifest-less folder is named by its folder name
    const bare = join(root, "beta");
    mkdirSync(bare);
    expect(
      run(proj, work, { childFlags: [`--plugin-dir=${bare}`] })?.plugins.map((p) => p.id)
    ).toEqual(["alpha@m"]);
  });

  test("a copy whose folder is gone, or whose manifest names another plugin, is skipped with a log line", () => {
    const proj = mainCheckout(join(root, "proj"));
    const work = realpathSync(mkdtempSync(join(root, "work-")));
    const odd = copy("odd", "1.0.0", { manifestName: "other" });
    installed({
      "gone@m": [projectRow(proj, join(cfg, "plugins", "cache", "m", "gone", "1"), "1")],
      "odd@m": [projectRow(proj, odd, "1.0.0")],
    });
    userSettings({ enabledPlugins: { "gone@m": true, "odd@m": true } });
    const logged = spyOn(logger, "log").mockImplementation(() => {});
    let got: ReturnType<typeof run>;
    let lines: string[] = [];
    try {
      got = run(proj, work);
    } finally {
      lines = logged.mock.calls.map((c) => String(c[0]));
      logged.mockRestore();
    }
    expect(got).toEqual({ outcome: "ok", plugins: [] });
    expect(lines.some((l) => l.includes("gone@m") && l.includes("does not exist"))).toBe(true);
    expect(lines.some((l) => l.includes("odd@m") && l.includes("plugin.json"))).toBe(true);
  });

  test("a managed policy source with no plugin keys still hands over", () => {
    const { proj, work } = world();
    put(managed.remoteSettingsFile as string, { permissions: { deny: ["Bash(rm:*)"] } });
    put(managed.managedSettingsFile as string, { model: "x" });
    expect(run(proj, work)?.outcome).toBe("ok");
    expect(run(proj, work)?.plugins).toHaveLength(2);
  });

  test("a managed enabledPlugins false keeps that plugin from being handed over", () => {
    const { proj, work, beta1 } = world();
    put(managed.managedSettingsFile as string, { enabledPlugins: { "alpha@m": false } });
    expect(run(proj, work)?.plugins.map((p) => p.path)).toEqual([beta1]);
  });

  test("a managed disableSideloadFlags hands over nothing: Claude Code exits on --plugin-dir", () => {
    const { proj, work } = world();
    put(managed.managedSettingsFile as string, { disableSideloadFlags: true });
    expect(run(proj, work)).toEqual({ outcome: "sideload_flags_disabled", plugins: [] });
  });

  test("a managed marketplace allowlist or blocklist hands over nothing", () => {
    const { proj, work } = world();
    put(managed.managedSettingsFile as string, { strictKnownMarketplaces: [] });
    expect(run(proj, work)).toEqual({ outcome: "marketplace_policy", plugins: [] });
    put(managed.managedSettingsFile as string, {
      blockedMarketplaces: [{ source: "github", repo: "x/y" }],
    });
    expect(run(proj, work)).toEqual({ outcome: "marketplace_policy", plugins: [] });
  });

  test("a Windows policy key whose Settings value claudish does not read hands over nothing; an absent key hands over", () => {
    const { proj, work } = world();
    const key = "HKLM\\SOFTWARE\\Policies\\ClaudeCode";
    const answers = {
      present: { status: 0, stdout: `\r\n${key}\r\n    Settings    REG_SZ    {}\r\n`, stderr: "" },
      absent: { status: 1, stdout: "", stderr: "" },
    };
    const under = (answer: { status: number; stdout: string; stderr: string } | null) =>
      inheritedPluginsFor({
        setupReal: proj,
        childCwd: work,
        layer: null,
        childFlags: [],
        env,
        managed: { ...managed, registryPolicyKeys: [key], readRegistry: () => answer },
      });
    expect(under(answers.present)).toEqual({ outcome: "registry_policy_unread", plugins: [] });
    expect(under(null)).toEqual({ outcome: "registry_policy_unread", plugins: [] });
    expect(under(answers.absent)?.outcome).toBe("ok");
  });

  test("an unreadable installed_plugins.json hands over nothing", () => {
    const { proj, work } = world();
    put(join(cfg, "plugins", "installed_plugins.json"), { version: 1, plugins: {} });
    expect(run(proj, work)).toEqual({ outcome: "installed_plugins_unreadable", plugins: [] });
    put(join(cfg, "plugins", "installed_plugins.json"), "{oops");
    expect(run(proj, work)).toEqual({ outcome: "installed_plugins_unreadable", plugins: [] });
  });

  test("--plugin-url, the initialize flags and --project-config-root in the child's flags hand over nothing", () => {
    const { proj, work } = world();
    expect(run(proj, work, { childFlags: ["--plugin-url", "https://x/p.zip"] })?.outcome).toBe(
      "plugin_url"
    );
    expect(run(proj, work, { childFlags: ["--await-initialize"] })?.outcome).toBe(
      "initialize_flags"
    );
    expect(run(proj, work, { childFlags: ["--project-config-root", proj] })?.outcome).toBe(
      "project_config_root"
    );
  });

  test("a child in safe or bare mode is handed nothing", () => {
    const { proj, work } = world();
    expect(run(proj, work, { childFlags: ["--safe-mode"] })).toEqual({
      outcome: "plugins_off",
      plugins: [],
    });
    expect(run(proj, work, { env: { CLAUDE_CODE_SIMPLE: "true" } })?.outcome).toBe("plugins_off");
  });

  test("CLAUDE_CONFIG_DIR decides where the user settings and the install rows are read", () => {
    const { proj, work } = world();
    const other = join(root, "other-cfg");
    mkdirSync(other);
    expect(run(proj, work, { env: { CLAUDE_CONFIG_DIR: other } })).toEqual({
      outcome: "ok",
      plugins: [],
    });
  });
});

describe("policy aliases, dependencies, path spellings and settings env", () => {
  const handover = (
    proj: string,
    work: string,
    extra: { childFlags?: string[]; layer?: Record<string, unknown> | null; env?: object } = {}
  ) =>
    inheritedPluginsFor({
      setupReal: proj,
      childCwd: work,
      layer: extra.layer ?? null,
      childFlags: extra.childFlags ?? [],
      env: { ...env, ...extra.env },
      managed,
    });

  function twoFolders(): { proj: string; work: string; a2: string } {
    const proj = mainCheckout(join(root, "proj"));
    const work = realpathSync(mkdtempSync(join(root, "work-")));
    const a2 = copy("alpha", "2.0.0");
    installed({ "alpha@m": [projectRow(proj, a2, "2.0.0")] });
    userSettings({ enabledPlugins: { "alpha@m": true } });
    return { proj, work, a2 };
  }

  test("a managed allowedMarketplaces refuses like strictKnownMarketplaces", () => {
    const { proj, work } = twoFolders();
    put(managed.managedSettingsFile as string, { allowedMarketplaces: [] });
    expect(handover(proj, work)).toEqual({ outcome: "marketplace_policy", plugins: [] });
  });

  test("a child --managed-settings with disableSideloadFlags: true refuses sideload_flags_disabled", () => {
    const { proj, work } = twoFolders();
    expect(
      handover(proj, work, { childFlags: ["--managed-settings", '{"disableSideloadFlags":true}'] })
    ).toEqual({ outcome: "sideload_flags_disabled", plugins: [] });
  });

  test("CLAUDE_CODE_USE_COWORK_PLUGINS=0 is off, as Claude Code parses it", () => {
    const proj = mainCheckout(join(root, "proj"));
    installed({ "alpha@m": [userRow(copy("alpha", "1"), "1")] });
    userSettings({ enabledPlugins: { "alpha@m": true } });
    const at = pluginsLoadedAt({
      cwd: proj,
      env: { ...env, CLAUDE_CODE_USE_COWORK_PLUGINS: "0" },
      flags: [],
      layer: null,
      managed: [],
    });
    expect(at.ok && [...at.loaded.keys()]).toEqual(["alpha@m"]);
  });

  test("a plugin whose required dependency is not loaded is demoted, as Claude Code demotes it", () => {
    const proj = mainCheckout(join(root, "proj"));
    const eps = copy("eps", "1.0.0");
    put(join(eps, ".claude-plugin", "plugin.json"), {
      name: "eps",
      version: "1.0.0",
      dependencies: [{ name: "zeta", version: "^1" }],
    });
    const zeta = copy("zeta", "1.0.0");
    installed({
      "eps@m": [userRow(eps, "1.0.0")],
      "zeta@m": [{ ...userRow(zeta, "1.0.0"), auto: true } as InstallRow],
    });
    userSettings({ enabledPlugins: { "eps@m": true } });
    const off = pluginsLoadedAt({ cwd: proj, env, flags: [], layer: null, managed: [] });
    expect(off.ok && [...off.loaded.keys()]).toEqual([]);
    // enabled, the dependency loads from its auto row and the dependant with it
    userSettings({ enabledPlugins: { "eps@m": true, "zeta@m": true } });
    const on = pluginsLoadedAt({ cwd: proj, env, flags: [], layer: null, managed: [] });
    expect(on.ok && [...on.loaded.keys()].sort()).toEqual(["eps@m", "zeta@m"]);
  });

  test("a dependency only the caller's repository installs is handed over, the dependant's own row kept", () => {
    const proj = mainCheckout(join(root, "proj"));
    const work = realpathSync(mkdtempSync(join(root, "work-")));
    const eps = copy("eps", "1.0.0");
    put(join(eps, ".claude-plugin", "plugin.json"), { name: "eps", dependencies: ["zeta"] });
    const zeta = copy("zeta", "1.0.0");
    installed({
      "eps@m": [userRow(eps, "1.0.0")],
      "zeta@m": [{ ...projectRow(proj, zeta, "1.0.0"), auto: true } as InstallRow],
    });
    userSettings({ enabledPlugins: { "eps@m": true, "zeta@m": true } });
    // eps has a row in work_dir too (the same user row); zeta, which work_dir lacks, is handed
    // over, and with it eps's dependency is met there
    expect(handover(proj, work)).toEqual({
      outcome: "ok",
      plugins: [{ id: "zeta@m", version: "1.0.0", path: zeta }],
    });
  });

  test("a caller plugin demoted for a dependency it lacks is not handed over", () => {
    const proj = mainCheckout(join(root, "proj"));
    const work = realpathSync(mkdtempSync(join(root, "work-")));
    const eps = copy("eps", "1.0.0");
    put(join(eps, ".claude-plugin", "plugin.json"), { name: "eps", dependencies: ["zeta"] });
    const zeta = copy("zeta", "1.0.0");
    installed({
      "eps@m": [projectRow(proj, eps, "1.0.0")],
      "zeta@m": [{ ...projectRow(proj, zeta, "1.0.0"), auto: true } as InstallRow],
    });
    userSettings({ enabledPlugins: { "eps@m": true } });
    expect(handover(proj, work)).toEqual({ outcome: "ok", plugins: [] });
  });

  test("outside Git a project row keyed by a symlinked spelling of the folder applies", () => {
    const plain = realpathSync(mkdtempSync(join(root, "plain-")));
    const link = join(root, "plain-link");
    symlinkSync(plain, link);
    const two = copy("alpha", "2.0.0");
    expect(applicableInstall([projectRow(link, two, "2.0.0")], plain)?.installPath).toBe(two);
  });

  test("a child --plugin-dir under ~ is named by its manifest", () => {
    const { proj, work } = twoFolders();
    const own = join(env.HOME as string, "mine", "folder-name");
    put(join(own, ".claude-plugin", "plugin.json"), { name: "alpha" });
    expect(
      handover(proj, work, { childFlags: ["--plugin-dir", "~/mine/folder-name"] })?.plugins
    ).toEqual([]);
  });

  test("a CLAUDE_CODE_PLUGIN_CACHE_DIR in the user or --settings env moves the install file; project and local env do not", () => {
    const proj = mainCheckout(join(root, "proj"));
    const alt = join(root, "alt-cache");
    const altCopy = join(alt, "cache", "m", "alpha", "9.0.0");
    put(join(altCopy, ".claude-plugin", "plugin.json"), { name: "alpha", version: "9.0.0" });
    installed({ "alpha@m": [userRow(altCopy, "9.0.0")] }, alt);
    const one = copy("alpha", "1.0.0");
    installed({ "alpha@m": [userRow(one, "1.0.0")] });
    const envBlock = { env: { CLAUDE_CODE_PLUGIN_CACHE_DIR: alt } };
    const path = (layer: Record<string, unknown> | null) => {
      const at = pluginsLoadedAt({ cwd: proj, env, flags: [], layer, managed: [] });
      return at.ok ? at.loaded.get("alpha@m")?.path : at.outcome;
    };
    userSettings({ enabledPlugins: { "alpha@m": true }, ...envBlock });
    expect(path(null)).toBe(altCopy);
    userSettings({ enabledPlugins: { "alpha@m": true } });
    expect(path(envBlock)).toBe(altCopy);
    put(join(proj, ".claude", "settings.json"), envBlock);
    put(join(proj, ".claude", "settings.local.json"), envBlock);
    expect(path(null)).toBe(one);
    // a later layer wins: --settings over the user env
    userSettings({
      enabledPlugins: { "alpha@m": true },
      env: { CLAUDE_CODE_PLUGIN_CACHE_DIR: join(root, "nope") },
    });
    expect(path(envBlock)).toBe(altCopy);
  });
});

describe("the child's final set: dependencies, versions, inline names and bounded reads", () => {
  const handover = (
    proj: string,
    work: string,
    extra: { childFlags?: string[]; layer?: Record<string, unknown> | null } = {}
  ) =>
    inheritedPluginsFor({
      setupReal: proj,
      childCwd: work,
      layer: extra.layer ?? null,
      childFlags: extra.childFlags ?? [],
      env,
      managed,
    });

  function withManifest(path: string, manifest: Record<string, unknown>): string {
    put(join(path, ".claude-plugin", "plugin.json"), manifest);
    return path;
  }

  const loadedIdsAt = (cwd: string) => {
    const at = pluginsLoadedAt({ cwd, env, flags: [], layer: null, managed: [] });
    return at.ok ? [...at.loaded.keys()].sort() : at.outcome;
  };

  test("a work_dir that turns the dependency off gets neither it nor its dependant", () => {
    const proj = mainCheckout(join(root, "proj"));
    const work = realpathSync(mkdtempSync(join(root, "work-")));
    const eps = withManifest(copy("eps", "1.0.0"), { name: "eps", dependencies: ["zeta"] });
    const zeta = copy("zeta", "1.0.0");
    installed({
      "eps@m": [projectRow(proj, eps, "1.0.0")],
      "zeta@m": [projectRow(proj, zeta, "1.0.0")],
    });
    userSettings({ enabledPlugins: { "eps@m": true, "zeta@m": true } });
    put(join(work, ".claude", "settings.json"), { enabledPlugins: { "zeta@m": false } });
    expect(handover(proj, work)).toEqual({ outcome: "ok", plugins: [] });
  });

  test("a dependency's version constraint demotes when the loaded version misses it, and keeps it when met", () => {
    const proj = mainCheckout(join(root, "proj"));
    const eps = copy("eps", "1.0.0");
    const zeta = copy("zeta", "1.4.0");
    installed({ "eps@m": [userRow(eps, "1.0.0")], "zeta@m": [userRow(zeta, "1.4.0")] });
    userSettings({ enabledPlugins: { "eps@m": true, "zeta@m": true } });
    withManifest(eps, { name: "eps", dependencies: [{ name: "zeta", version: "^2.0.0" }] });
    expect(loadedIdsAt(proj)).toEqual(["zeta@m"]);
    withManifest(eps, { name: "eps", dependencies: [{ name: "zeta", version: "^1.2.0" }] });
    expect(loadedIdsAt(proj)).toEqual(["eps@m", "zeta@m"]);
  });

  test("a constraint on a dependency whose version cannot be read demotes; the manifest version counts when the row has none", () => {
    const proj = mainCheckout(join(root, "proj"));
    const eps = withManifest(copy("eps", "1.0.0"), {
      name: "eps",
      dependencies: [{ name: "zeta", version: "^1.0.0" }],
    });
    const zeta = withManifest(copy("zeta", "x"), { name: "zeta" });
    installed({
      "eps@m": [userRow(eps, "1.0.0")],
      "zeta@m": [{ scope: "user", installPath: zeta }],
    });
    userSettings({ enabledPlugins: { "eps@m": true, "zeta@m": true } });
    expect(loadedIdsAt(proj)).toEqual(["zeta@m"]);
    withManifest(zeta, { name: "zeta", version: "1.3.0" });
    expect(loadedIdsAt(proj)).toEqual(["eps@m", "zeta@m"]);
  });

  test("CLAUDE_CODE_PLUGIN_DIRS from the user settings env or the --settings env names the child's own copy", () => {
    const proj = mainCheckout(join(root, "proj"));
    const work = realpathSync(mkdtempSync(join(root, "work-")));
    const a2 = copy("alpha", "2.0.0");
    installed({ "alpha@m": [projectRow(proj, a2, "2.0.0")] });
    const own = withManifest(join(root, "own-copy"), { name: "alpha" });
    const dirsEnv = { env: { CLAUDE_CODE_PLUGIN_DIRS: own } };
    userSettings({ enabledPlugins: { "alpha@m": true }, ...dirsEnv });
    expect(handover(proj, work)?.plugins).toEqual([]);
    userSettings({ enabledPlugins: { "alpha@m": true } });
    expect(handover(proj, work)?.plugins.map((p) => p.id)).toEqual(["alpha@m"]);
    expect(handover(proj, work, { layer: dirsEnv })?.plugins).toEqual([]);
  });

  test("a FIFO in place of a plugin manifest answers at once", () => {
    const proj = mainCheckout(join(root, "proj"));
    const work = realpathSync(mkdtempSync(join(root, "work-")));
    const a2 = copy("alpha", "2.0.0", { manifestName: null });
    mkdirSync(join(a2, ".claude-plugin"), { recursive: true });
    const made = spawnSync("/usr/bin/mkfifo", [join(a2, ".claude-plugin", "plugin.json")], {
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(made.status).toBe(0);
    installed({ "alpha@m": [projectRow(proj, a2, "2.0.0")] });
    userSettings({ enabledPlugins: { "alpha@m": true } });
    const started = Date.now();
    expect(handover(proj, work)).toEqual({ outcome: "ok", plugins: [] });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

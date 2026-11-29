/**
 * The caller's plugin copies for a `create_session` child started outside setup_from's
 * repository, read from Claude Code's own config files.
 *
 * Claude Code picks a plugin's copy from its launch directory: of the plugin's install rows in
 * `installed_plugins.json`, the first that applies to its cwd (a user or managed row anywhere, a
 * project or local row only in the repository it was installed for). So a child in another
 * repository loads another version of a plugin the caller loads, or none. {@link pluginsLoadedAt}
 * answers, for one cwd, which copy of each enabled plugin a Claude Code launched there loads; it
 * runs once for setup_from and once for work_dir, and every copy the caller loads that the child
 * would not load from the same folder is handed over as `--plugin-dir <installPath>`.
 *
 * See ai-docs/architecture/mcp-sessions.md § The caller's plugin copies: `--plugin-dir`.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";

import { claudeCodeConfigDir } from "../auth/claude-code-facts.js";
import {
  type SettingSource,
  enabledSettingSources,
  mainCheckoutRoot,
  statPathKind,
} from "../claude-runner.js";
import { log } from "../logger.js";
import { readBoundedJson } from "./bounded-read.js";
import {
  type ManagedPaths,
  launchSettingsFilesByTier,
  mergeSettingsLayers,
  readManagedPolicy,
  realOrResolved,
  sharesMainCheckout,
  sideloadFlagsDisabledBy,
  unreadRegistryPolicy,
} from "./inherited-settings.js";

type SettingsLayer = Record<string, unknown>;

function isPlainObject(value: unknown): value is SettingsLayer {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One row of `installed_plugins.json` (version 2): one install of a plugin. */
export interface InstallRow {
  /** `user`, `project`, `local` or `managed`. */
  scope: string;
  /** The folder a `project` or `local` install belongs to. */
  projectPath?: string;
  installPath: string;
  version?: string;
}

/** A plugin copy a launch loads. */
export interface LoadedCopy {
  /** The copy's absolute folder. */
  path: string;
  version: string | undefined;
}

/** A caller plugin copy a child is handed with `--plugin-dir`. */
export interface InheritedPlugin {
  /** `<name>@<marketplace>`. */
  id: string;
  version: string | undefined;
  /** The caller's copy, absolute. Never written to `spawn.json`. */
  path: string;
}

/**
 * `spawn.json`'s `pluginHandover`: `ok`, or why nothing was handed over.
 * - `plugin_url`: the child's flags pass `--plugin-url`, whose plugin's name is known only
 *   once Claude Code downloads it, so a copy of the same name cannot be left out
 * - `initialize_flags`: the child's flags make Claude Code read plugins and settings from its
 *   first stdin line (`--await-initialize`, `--initialize-fields`,
 *   `--managed-settings-in-initialize`), which no config file shows
 * - `project_config_root`: the child's flags pass `--project-config-root`, under which Claude
 *   Code reads project settings from another folder; which folder its install rows are matched
 *   against is not known
 * - `managed_settings_unreadable`: the child's `--managed-settings` value is not a JSON object
 * - `plugins_off`: the child runs in safe or bare mode, which loads no installed plugin; a
 *   `--plugin-dir` would load one
 * - `sideload_flags_disabled`: a managed source, or the child's `--managed-settings`, sets
 *   `disableSideloadFlags`, and Claude Code
 *   exits at startup on a `--plugin-dir`
 * - `managed_settings_oversize`: a managed settings file is larger than claudish reads, so
 *   whether it sets `disableSideloadFlags` or `enabledPlugins` is not known
 * - `registry_policy_unread`: a Windows policy key holds a `Settings` value, or its query cannot
 *   say; claudish does not read that value, so whether it sets `disableSideloadFlags` or
 *   `enabledPlugins` is not known
 * - `marketplace_policy`: a managed source sets `strictKnownMarketplaces`, its managed spelling
 *   `allowedMarketplaces`, or `blockedMarketplaces`, whose source patterns claudish does not
 *   match; a `--plugin-dir` copy
 *   is not held to them
 * - `installed_plugins_unreadable`: `installed_plugins.json` is not a readable version 2 file
 * - `settings_unreadable`: a user, project or local settings file cannot be read or parsed
 */
export type PluginHandoverOutcome =
  | "ok"
  | "plugin_url"
  | "initialize_flags"
  | "project_config_root"
  | "managed_settings_unreadable"
  | "plugins_off"
  | "sideload_flags_disabled"
  | "managed_settings_oversize"
  | "registry_policy_unread"
  | "marketplace_policy"
  | "installed_plugins_unreadable"
  | "settings_unreadable";

export interface PluginHandover {
  plugins: InheritedPlugin[];
  outcome: PluginHandoverOutcome;
}

/** Flags that take a value, in either spelling (`--flag v`, `--flag=v`). */
function flagValues(flags: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const token = flags[i] as string;
    if (token === flag) {
      const value = flags[i + 1];
      if (value !== undefined) values.push(value);
      i++;
    } else if (token.startsWith(`${flag}=`)) {
      values.push(token.slice(flag.length + 1));
    }
  }
  return values;
}

function passes(flags: readonly string[], flag: string): boolean {
  return flags.some((token) => token === flag || token.startsWith(`${flag}=`));
}

/**
 * Whether Claude Code reads `value` as on:
 * `He(e){if(!e)return!1;…let n=String(e).toLowerCase().trim();return["1","true","yes","on"].includes(n)}`.
 */
export function claudeEnvTrue(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase().trim());
}

/** `value` with a leading `~` read as the home folder, then resolved against `cwd`. */
function expandHome(value: string, env: Record<string, string | undefined>, cwd: string): string {
  const home = env.HOME || homedir();
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return resolve(cwd, value);
}

/**
 * Cowork plugins mode: `B(){…if(s.CLAUDE_CODE_USE_COWORK_PLUGINS)return H;return re}`, the
 * variable a parsed boolean (`CLAUDE_CODE_USE_COWORK_PLUGINS:()=>uD`, `uD=L.bool()`).
 */
function coworkMode(env: Record<string, string | undefined>): boolean {
  return claudeEnvTrue(env.CLAUDE_CODE_USE_COWORK_PLUGINS);
}

/** The string values of a settings layer's `env` block. */
function envBlockOf(layer: SettingsLayer | null): Record<string, string> {
  if (!layer || !isPlainObject(layer.env)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(layer.env)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/**
 * The folder `installed_plugins.json` is in:
 * `Xd(){let e=s.CLAUDE_CODE_PLUGIN_CACHE_DIR;if(e)return $p(e);return k(nt(),B())}`, `B()` being
 * `plugins`, or `cowork_plugins` in cowork plugins mode.
 */
export function pluginsDirFor(env: Record<string, string | undefined>, cwd: string): string {
  const cache = env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  if (cache) return expandHome(cache, env, cwd);
  return join(claudeCodeConfigDir(env, cwd), coworkMode(env) ? "cowork_plugins" : "plugins");
}

/** The user settings file: `settings.json`, or `cowork_settings.json` in cowork plugins mode. */
function userSettingsPath(env: Record<string, string | undefined>, cwd: string): string {
  const name = coworkMode(env) ? "cowork_settings.json" : "settings.json";
  return join(claudeCodeConfigDir(env, cwd), name);
}

/**
 * A settings file's JSON object: `{}` when it is missing or not a regular file (Claude Code
 * skips both), `unreadable` when it cannot be read or is not one JSON object.
 */
function readSettingsFile(path: string): SettingsLayer | "unreadable" {
  const read = readBoundedJson(path, MAX_CONFIG_READ_BYTES);
  if (read === "missing" || read === "not_file") return {};
  if (typeof read === "string") return "unreadable";
  return isPlainObject(read.value) ? read.value : "unreadable";
}

/**
 * The largest settings file, `installed_plugins.json` or plugin manifest read (16 MiB), every
 * one through {@link readBoundedJson}: opened non-blocking, checked as a regular file by its
 * descriptor, and read only up to the cap, so a FIFO or a growing file answers at once.
 */
const MAX_CONFIG_READ_BYTES = 16 * 1024 * 1024;

/**
 * The install rows of `installed_plugins.json` in `dir`, keyed by `<name>@<marketplace>`: `{}`
 * when the file is missing, `unreadable` when it is not a regular file holding a version 2
 * document (`{version: 2, plugins: {id: [row, ...]}}`). A row without a string `scope` and
 * `installPath` is left out.
 */
export function readInstalledPlugins(dir: string): Record<string, InstallRow[]> | "unreadable" {
  const read = readBoundedJson(join(dir, "installed_plugins.json"), MAX_CONFIG_READ_BYTES);
  if (read === "missing") return {};
  if (typeof read === "string") return "unreadable";
  const parsed = read.value;
  if (!isPlainObject(parsed) || parsed.version !== 2 || !isPlainObject(parsed.plugins)) {
    return "unreadable";
  }
  const plugins: Record<string, InstallRow[]> = {};
  for (const [id, rows] of Object.entries(parsed.plugins)) {
    if (!Array.isArray(rows)) continue;
    plugins[id] = rows.flatMap((row): InstallRow[] => {
      if (!isPlainObject(row)) return [];
      const { scope, projectPath, installPath, version } = row;
      if (typeof scope !== "string" || typeof installPath !== "string") return [];
      return [
        {
          scope,
          installPath,
          ...(typeof projectPath === "string" ? { projectPath } : {}),
          ...(typeof version === "string" ? { version } : {}),
        },
      ];
    });
  }
  return plugins;
}

/**
 * The real main checkout of the repository holding `dir`, or null outside Git: Claude Code's
 * `HD(e)`, through which a project row applies in every checkout of its repository.
 */
function mainCheckoutOf(dir: string): string | null {
  const root = mainCheckoutRoot(dir, (path) => readFileSync(path, "utf-8"), statPathKind);
  return root === undefined ? null : realOrResolved(root).normalize("NFC");
}

/**
 * The install row a Claude Code launched in `cwd` (a real path) loads, as 2.1.332 picks it. A
 * row applies when it is a user or managed row, or its `projectPath` is `cwd` itself, or both
 * lie in one repository's checkouts:
 *
 * ```js
 * function O2(e){if(e.scope==="user"||e.scope==="managed")return!0;let n=Ee();if(e.projectPath===n)return!0;
 *   if(!e.projectPath)return!1;let r=HD(n);return r!==null&&HD(e.projectPath)===r}
 * ```
 *
 * `projectPath` is also compared by its real path, so a row recorded under a symlinked spelling
 * of the folder applies outside Git as well.
 *
 * Of the rows that apply, in file order, the first whose folder exists is loaded, else the
 * first (`z$i`: `g=mEe(e)`, a single row as it is, else the first `y.installPath` whose copy is
 * present). Undefined when no row applies.
 */
export function applicableInstall(
  rows: readonly InstallRow[],
  cwd: string
): InstallRow | undefined {
  const here = cwd.normalize("NFC");
  let ownCheckout: string | null | undefined;
  const checkoutOfCwd = () => {
    if (ownCheckout === undefined) ownCheckout = mainCheckoutOf(here);
    return ownCheckout;
  };
  const applies = rows.filter((row) => {
    if (row.scope === "user" || row.scope === "managed") return true;
    if (!row.projectPath) return false;
    if (row.projectPath === here) return true;
    if (realOrResolved(row.projectPath).normalize("NFC") === here) return true;
    const checkout = checkoutOfCwd();
    return checkout !== null && mainCheckoutOf(row.projectPath) === checkout;
  });
  if (applies.length <= 1) return applies[0];
  return (
    applies.find((row) => statPathKind(resolve(here, row.installPath)) === "dir") ?? applies[0]
  );
}

/** What {@link pluginsLoadedAt} needs for one launch directory. */
export interface PluginLaunch {
  /** The launch directory's real path. */
  cwd: string;
  env: Record<string, string | undefined>;
  /** The launch's flags: `--setting-sources` and `--restricted` choose the settings read. */
  flags: readonly string[];
  /** The `--settings` layer the launch gets (the inherited layer), or null. */
  layer: SettingsLayer | null;
  /** The managed policy objects, in Claude Code's priority order. */
  managed: readonly SettingsLayer[];
}

export type PluginsAt =
  | {
      ok: true;
      /** Each plugin's merged `enabledPlugins` value, for every id any layer names. */
      enabled: Map<string, unknown>;
      /** The copy of each plugin enabled with `true` that has an install row applying here. */
      found: Map<string, LoadedCopy>;
      /** `found` less every plugin Claude Code demotes for a dependency it does not load. */
      loaded: Map<string, LoadedCopy>;
      /**
       * The names this launch loads from `--plugin-dir`, `--plugin-dir-no-mcp` and
       * `CLAUDE_CODE_PLUGIN_DIRS` (the environment the settings `env` blocks give it).
       */
      inline: Set<string>;
    }
  | { ok: false; outcome: "settings_unreadable"; file: string }
  | { ok: false; outcome: "installed_plugins_unreadable"; file: string };

/** The `enabledPlugins` object of a settings layer, or `{}`. */
function enabledOf(layer: SettingsLayer | null): SettingsLayer {
  return layer && isPlainObject(layer.enabledPlugins) ? layer.enabledPlugins : {};
}

/**
 * The managed policy's word on each plugin: off when any managed object sets it to anything
 * but `true`, on when one sets it to `true` and none turns it off. Claude Code applies only the
 * first managed source by default and merges them on request; off in any of them is off here,
 * so a hand-over never brings back a plugin a managed source turns off.
 */
function managedEnabled(managed: readonly SettingsLayer[]): Map<string, boolean> {
  const word = new Map<string, boolean>();
  for (const object of managed) {
    for (const [id, value] of Object.entries(enabledOf(object))) {
      if (value !== true) word.set(id, false);
      else if (!word.has(id)) word.set(id, true);
    }
  }
  return word;
}

/**
 * Which copy of each enabled plugin a Claude Code launched in `launch.cwd` loads, read from
 * its config files alone. The enabled set is `enabledPlugins` merged in Claude Code's order,
 * "user < project < local < flag < policy" (its schema text), a later layer winning per plugin;
 * only `true` turns a plugin on ("Only true turns on a marketplace plugin: a list of versions
 * is accepted but leaves it off"). `--setting-sources` and restricted mode (`--restricted`,
 * `CLAUDE_CODE_RESTRICTED`) leave tiers out as they do for the launch. Each enabled plugin's
 * copy is its {@link applicableInstall} row's `installPath`, resolved against the cwd.
 */
export function pluginsLoadedAt(launch: PluginLaunch): PluginsAt {
  const { cwd, env, flags } = launch;
  const restricted = passes(flags, "--restricted") || claudeEnvTrue(env.CLAUDE_CODE_RESTRICTED);
  const sources = restricted ? new Set<SettingSource>() : enabledSettingSources(flags);
  const loads = (tier: "user" | "project" | "local") => sources === null || sources.has(tier);

  const files = [
    ...(loads("user") ? [userSettingsPath(env, cwd)] : []),
    ...Object.values(launchSettingsFilesByTier(cwd, sources)).flat(),
  ];
  let merged: SettingsLayer = {};
  let settingsEnv: Record<string, string> = {};
  const userFile = loads("user") ? userSettingsPath(env, cwd) : undefined;
  for (const file of files) {
    const layer = readSettingsFile(file);
    if (layer === "unreadable") return { ok: false, outcome: "settings_unreadable", file };
    merged = mergeSettingsLayers(merged, { enabledPlugins: enabledOf(layer) });
    if (file === userFile) settingsEnv = { ...settingsEnv, ...envBlockOf(layer) };
  }
  merged = mergeSettingsLayers(merged, { enabledPlugins: enabledOf(launch.layer) });
  settingsEnv = { ...settingsEnv, ...envBlockOf(launch.layer) };
  const enabled = new Map<string, unknown>(Object.entries(enabledOf(merged)));
  for (const [id, on] of managedEnabled(launch.managed)) enabled.set(id, on);

  // The user and flag layers' env reaches process.env before plugins load; the project and
  // local layers' does not move the install file (measured on 2.1.296 and 2.1.332).
  const pluginEnv = { ...env, ...settingsEnv };
  const dir = pluginsDirFor(pluginEnv, cwd);
  const installed = readInstalledPlugins(dir);
  if (installed === "unreadable") {
    return {
      ok: false,
      outcome: "installed_plugins_unreadable",
      file: join(dir, "installed_plugins.json"),
    };
  }
  const found = new Map<string, LoadedCopy>();
  for (const [id, value] of enabled) {
    if (value !== true || !Object.hasOwn(installed, id)) continue;
    const row = applicableInstall(installed[id] ?? [], cwd);
    if (row) found.set(id, { path: resolve(cwd, row.installPath), version: row.version });
  }
  const inline = childInlineNames(flags, pluginEnv, cwd);
  const loaded = withoutUnmetDependencies(found, inline);
  return { ok: true, enabled, found, loaded, inline };
}

/** The marketplace part of `<name>@<marketplace>`, or undefined. */
function marketplaceOf(id: string): string | undefined {
  const at = id.lastIndexOf("@");
  return at > 0 ? id.slice(at + 1) : undefined;
}

/**
 * A dependency's id, qualified by its dependant's marketplace when it names none:
 * `XM(e,n){if(Xn(e).marketplace)return e;let o=Xn(n).marketplace;if(!o||n_(o))return e;return`${e}@${o}`}`.
 */
function dependencyId(dependency: string, dependant: string): string {
  if (marketplaceOf(dependency)) return dependency;
  const market = marketplaceOf(dependant);
  if (!market || market === "inline") return dependency;
  return `${dependency}@${market}`;
}

/**
 * A copy's `.claude-plugin/plugin.json` object, read by {@link readBoundedJson}; undefined when
 * it is missing, not a regular file (a FIFO included), too large, or not one JSON object.
 */
function readManifest(path: string): SettingsLayer | undefined {
  const read = readBoundedJson(join(path, ".claude-plugin", "plugin.json"), MAX_CONFIG_READ_BYTES);
  if (typeof read === "string") return undefined;
  return isPlainObject(read.value) ? read.value : undefined;
}

/** One `dependencies` entry of a manifest: a name, and the version range it requires, if any. */
interface Dependency {
  name: string;
  version?: string;
}

/** The entries a copy's manifest lists under `dependencies` (a string or `{name, version}`). */
function manifestDependencies(path: string): Dependency[] {
  const manifest = readManifest(path);
  if (!manifest || !Array.isArray(manifest.dependencies)) return [];
  return manifest.dependencies.flatMap((entry): Dependency[] => {
    if (typeof entry === "string") return [{ name: entry }];
    if (isPlainObject(entry) && typeof entry.name === "string") {
      return [
        typeof entry.version === "string"
          ? { name: entry.name, version: entry.version }
          : { name: entry.name },
      ];
    }
    return [];
  });
}

/**
 * Whether a loaded dependency's version meets `range` (Claude Code's
 * `X5n(e,n){let o=DO(e)??mj(e)?.version;return o!==void 0&&CDe(o,n)}`): the install row's
 * version, else its manifest's; a version that cannot be read meets no range.
 */
function versionMeets(copy: LoadedCopy, range: string): boolean {
  const version = copy.version ?? readManifest(copy.path)?.version;
  if (typeof version !== "string") return false;
  try {
    return Bun.semver.satisfies(version, range);
  } catch {
    return false;
  }
}

/**
 * `found` less each plugin a dependency of which is not met, repeated until nothing changes, as
 * Claude Code demotes them. A required dependency is met when it is enabled and loaded, in a
 * version that meets the entry's range when one is given; or, when the marketplace copy is not
 * loaded, by a `--plugin-dir` copy of its name (`${Xn(p).name}@inline`), whose version is not
 * checked (`else if(!h&&!w){let y=i.depConstraints?.get(m)?.version;…if(!(I&&D===void 0)&&!X5n(D,y))
 * M={type:"dependency-version-unsatisfied",…}}`). An unmet one gives `dependency-unsatisfied` or
 * `dependency-version-unsatisfied`, and the plugin leaves the enabled set (`s.delete(i.source)`).
 * An `auto` install row does not meet it: a dependency that is installed but not enabled demotes
 * its dependant (measured on 2.1.296 and 2.1.332). `optionalDependencies` never demote, so they
 * are not read.
 */
function withoutUnmetDependencies(
  found: ReadonlyMap<string, LoadedCopy>,
  inline: ReadonlySet<string>
): Map<string, LoadedCopy> {
  const loaded = new Map(found);
  const needs = new Map<string, Array<{ id: string; version?: string }>>();
  for (const [id, copy] of found) {
    needs.set(
      id,
      manifestDependencies(copy.path).map((dep) => ({ ...dep, id: dependencyId(dep.name, id) }))
    );
  }
  const met = (dep: { id: string; version?: string }) => {
    const copy = loaded.get(dep.id);
    if (copy) return dep.version === undefined || versionMeets(copy, dep.version);
    return inline.has(pluginName(dep.id));
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of [...loaded.keys()]) {
      if ((needs.get(id) ?? []).every(met)) continue;
      loaded.delete(id);
      changed = true;
    }
  }
  return loaded;
}

/**
 * The name a `--plugin-dir` folder loads under: its manifest's `name`, else the folder name
 * without `.zip` (Claude Code's `Vdt`: `Qy(e).replace(/\.zip$/i,"")`).
 */
function inlinePluginName(dir: string): string {
  const name = readManifest(dir)?.name;
  return typeof name === "string" ? name : basename(dir).replace(/\.zip$/i, "");
}

/** The plugin part of `<name>@<marketplace>`. */
function pluginName(id: string): string {
  const at = id.lastIndexOf("@");
  return at > 0 ? id.slice(0, at) : id;
}

/**
 * Whether `<path>/.claude-plugin/plugin.json` is a regular file whose `name` is `name`. A
 * `--plugin-dir` copy is named by that manifest, else by its folder name, so a cache folder such
 * as `.../alpha/2.0.0` with no manifest would load as `2.0.0@inline` beside the child's own
 * `alpha`.
 */
function manifestNames(path: string, name: string): boolean {
  return readManifest(path)?.name === name;
}

/** The names of the plugins the child loads from its own launch: `--plugin-dir` folders. */
function childInlineNames(
  flags: readonly string[],
  env: Record<string, string | undefined>,
  cwd: string
): Set<string> {
  const dirs = [
    ...flagValues(flags, "--plugin-dir"),
    ...flagValues(flags, "--plugin-dir-no-mcp"),
  ].map((dir) => expandHome(dir, env, cwd));
  const fromEnv = env.CLAUDE_CODE_PLUGIN_DIRS?.trim();
  if (fromEnv) {
    for (const dir of fromEnv.split(delimiter)) {
      if (dir.trim()) dirs.push(expandHome(dir.trim(), env, cwd));
    }
  }
  return new Set(dirs.map(inlinePluginName));
}

/** The initialize-mode flags (2.1.332 `ye()`). */
const INITIALIZE_FLAGS = [
  "--await-initialize",
  "--initialize-fields",
  "--managed-settings-in-initialize",
];

/**
 * The managed marketplace rules a `--plugin-dir` copy is not held to; `allowedMarketplaces` is
 * the managed spelling of `strictKnownMarketplaces`.
 */
const MARKETPLACE_RULE_KEYS = [
  "strictKnownMarketplaces",
  "allowedMarketplaces",
  "blockedMarketplaces",
] as const;

/** The managed objects the child sees, or why the hand-over cannot go ahead. */
function managedObjectsOf(
  input: PluginHandoverInput,
  cwds: readonly string[]
): SettingsLayer[] | Exclude<PluginHandoverOutcome, "ok"> {
  const unread = unreadRegistryPolicy(input.managed);
  if (unread !== undefined) {
    log(
      `[mcp-session] no plugin handed over: the policy key ${unread.key} ${unread.state === "present" ? "holds a Settings value, which claudish does not read" : "could not be queried"}`
    );
    return "registry_policy_unread";
  }
  const objects: SettingsLayer[] = [];
  const seen = new Set<string>();
  for (const cwd of cwds) {
    const policy = readManagedPolicy(input.managed, input.env, cwd);
    const oversize = policy.oversize[0];
    if (oversize !== undefined) {
      log(`[mcp-session] no plugin handed over: ${oversize} is larger than claudish reads`);
      return "managed_settings_oversize";
    }
    const sideload = sideloadFlagsDisabledBy(policy);
    if (sideload !== undefined) {
      log(
        `[mcp-session] no plugin handed over: ${sideload} sets disableSideloadFlags, and Claude Code exits on --plugin-dir while it does`
      );
      return "sideload_flags_disabled";
    }
    for (const { path, value } of policy.objects) {
      if (seen.has(path)) continue;
      seen.add(path);
      objects.push(value);
    }
  }
  for (const value of flagValues(input.childFlags, "--managed-settings")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = undefined;
    }
    if (!isPlainObject(parsed)) {
      log(
        "[mcp-session] no plugin handed over: the child's --managed-settings is not a JSON object"
      );
      return "managed_settings_unreadable";
    }
    if (parsed.disableSideloadFlags === true) {
      log(
        "[mcp-session] no plugin handed over: the child's --managed-settings sets disableSideloadFlags, and Claude Code exits on --plugin-dir while it does"
      );
      return "sideload_flags_disabled";
    }
    objects.push(parsed);
  }
  const marketplaceKey = MARKETPLACE_RULE_KEYS.find((key) =>
    objects.some((o) => o[key] !== undefined)
  );
  if (marketplaceKey) {
    log(
      `[mcp-session] no plugin handed over: a managed ${marketplaceKey} applies, and a --plugin-dir copy is not held to it`
    );
    return "marketplace_policy";
  }
  return objects;
}

/** The refusal a child's own flags or launch mode answer, before any file is read. */
function childLaunchRefusal(
  input: PluginHandoverInput
): Exclude<PluginHandoverOutcome, "ok"> | undefined {
  const flags = input.childFlags;
  if (passes(flags, "--plugin-url")) {
    log("[mcp-session] no plugin handed over: the child's flags pass --plugin-url");
    return "plugin_url";
  }
  const initialize = INITIALIZE_FLAGS.find((flag) => passes(flags, flag));
  if (initialize) {
    log(`[mcp-session] no plugin handed over: the child's flags pass ${initialize}`);
    return "initialize_flags";
  }
  if (passes(flags, "--project-config-root")) {
    log("[mcp-session] no plugin handed over: the child's flags pass --project-config-root");
    return "project_config_root";
  }
  const safe = passes(flags, "--safe-mode") || claudeEnvTrue(input.env.CLAUDE_CODE_SAFE_MODE);
  const bare = passes(flags, "--bare") || claudeEnvTrue(input.env.CLAUDE_CODE_SIMPLE);
  if (safe || bare) {
    log(
      `[mcp-session] no plugin handed over: the child runs in ${safe ? "safe" : "bare"} mode, which loads no installed plugin`
    );
    return "plugins_off";
  }
  return undefined;
}

/** What {@link inheritedPluginsFor} needs. */
export interface PluginHandoverInput {
  /** setup_from's real path; undefined without setup inheritance. */
  setupReal: string | undefined;
  childCwd: string;
  /** The inherited settings layer the child gets as `--settings`. */
  layer: SettingsLayer | null;
  /** The child's `claude_flags`. */
  childFlags: readonly string[];
  /** The server's environment, from which the child's is built. */
  env: Record<string, string | undefined>;
  managed: Partial<ManagedPaths>;
}

function refused(outcome: Exclude<PluginHandoverOutcome, "ok">): PluginHandover {
  return { plugins: [], outcome };
}

/**
 * The caller plugin copies a `setup_from` child is handed; null when there is nothing to
 * decide: without setup_from, or when work_dir shares setup_from's main checkout (a subfolder
 * or a linked worktree, where the same install rows apply).
 *
 * {@link pluginsLoadedAt} runs for setup_from (the caller's project) and for work_dir, with the
 * child's flags, the server's environment, the inherited layer and the managed policy. Every
 * copy setup_from loads is handed over, in id order, unless the child loads the same folder
 * itself, the child's own settings turn the plugin off (a `false` the layer does not override),
 * the child loads a plugin of that name from its own `--plugin-dir`, the copy's folder is gone,
 * or its manifest does not name it; each skip gets a log line naming the id. Nothing is handed
 * over for any {@link PluginHandoverOutcome} but `ok`. Never writes.
 */
export function inheritedPluginsFor(input: PluginHandoverInput): PluginHandover | null {
  const { setupReal } = input;
  if (!setupReal) return null;
  const childReal = realOrResolved(input.childCwd);
  if (sharesMainCheckout(setupReal, childReal)) return null;
  const early = childLaunchRefusal(input);
  if (early) return refused(early);
  const managed = managedObjectsOf(input, [setupReal, childReal]);
  if (typeof managed === "string") return refused(managed);

  const at = (cwd: string) =>
    pluginsLoadedAt({ cwd, env: input.env, flags: input.childFlags, layer: input.layer, managed });
  const caller = at(setupReal);
  const child = caller.ok ? at(childReal) : caller;
  for (const side of [caller, child]) {
    if (!side.ok) {
      log(`[mcp-session] no plugin handed over: ${side.file} cannot be read`);
      return refused(side.outcome);
    }
  }
  if (!caller.ok || !child.ok) return refused("settings_unreadable");

  const { inline } = child;
  const seen = new Set<string>();
  const plugins: InheritedPlugin[] = [];
  for (const id of [...caller.loaded.keys()].sort()) {
    const copy = caller.loaded.get(id) as LoadedCopy;
    const name = pluginName(id);
    // Compared with what the child finds before demotion: a copy it holds but demotes for a
    // missing dependency loads once that dependency is handed over, so it is not handed again.
    if (child.found.get(id)?.path === copy.path || seen.has(copy.path)) continue;
    if (child.enabled.has(id) && child.enabled.get(id) !== true) {
      log(`[mcp-session] plugin ${id} not handed over: the work_dir's own settings turn it off`);
      continue;
    }
    if (inline.has(name)) {
      log(
        `[mcp-session] plugin ${id} not handed over: the child loads ${name} from its own --plugin-dir`
      );
      continue;
    }
    if (statPathKind(copy.path) !== "dir") {
      log(`[mcp-session] plugin ${id} not handed over: its copy ${copy.path} does not exist`);
      continue;
    }
    if (!manifestNames(copy.path, name)) {
      log(
        `[mcp-session] plugin ${id} not handed over: its copy has no .claude-plugin/plugin.json naming it ${name}`
      );
      continue;
    }
    seen.add(copy.path);
    plugins.push({ id, version: copy.version, path: copy.path });
  }
  return { plugins: survivingInTheChild(plugins, child.found, inline), outcome: "ok" };
}

/**
 * The candidates the child still loads once its dependencies are weighed on its own final set:
 * what it finds at work_dir, with every candidate in place of its id, and its own inline names.
 * A candidate whose dependency the child does not load (work_dir turns it off, or it was skipped
 * above) would be demoted there, so it is not handed over; each gets a log line.
 */
function survivingInTheChild(
  candidates: InheritedPlugin[],
  childFound: ReadonlyMap<string, LoadedCopy>,
  inline: ReadonlySet<string>
): InheritedPlugin[] {
  const effective = new Map(childFound);
  for (const { id, path, version } of candidates) effective.set(id, { path, version });
  const loads = withoutUnmetDependencies(effective, inline);
  return candidates.filter(({ id }) => {
    if (loads.has(id)) return true;
    log(
      `[mcp-session] plugin ${id} not handed over: a dependency it requires does not load in the child`
    );
    return false;
  });
}

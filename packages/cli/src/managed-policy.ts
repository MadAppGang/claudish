/**
 * Claude Code's managed policy sources, read as Claude Code reads them. The one reader: the
 * launcher's credential checks and the MCP server's hand-over both ask it. It imports neither
 * of them, so either can import it.
 */

import { spawnSync } from "node:child_process";
import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { claudeCodeConfigDir } from "./auth/claude-code-facts.js";
import { readSettingsText, statPathKind } from "./claude-settings-files.js";
import { log } from "./logger.js";

export type SettingsLayer = Record<string, unknown>;

export function isRegularFile(path: string): boolean {
  return statPathKind(path) === "file";
}

export function isPlainObject(value: unknown): value is SettingsLayer {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One managed policy source's JSON object, with its path. */
export interface ManagedSettingsObject {
  path: string;
  value: SettingsLayer;
}

/**
 * The managed policy sources Claude Code builds `policySettings` from, read once: `objects`
 * holds each readable source's JSON object, in Claude Code's priority order (the server-managed
 * `remote-settings.json`, the first managed preference plist Claude Code takes (per-user, else
 * device: {@link PlistReader}), `managed-settings.json`, then its drop-ins). A source Claude Code
 * skips is skipped here too, as absent: one that cannot be read or parsed or is not a JSON
 * object (2.1.332: "none of its settings are in effect"), a plist that lints but plutil cannot
 * convert, a device plist behind a per-user one that answered, a `remote-settings.json` over its
 * size limit ("ignoring it as if absent"), a named pipe. `oversize` names a managed settings
 * file or drop-in larger than claudish reads: Claude Code may still apply it, so a gate that
 * finds one withholds.
 *
 * Claude Code applies only the highest present source by default (`managedSourcesBehavior`
 * `"first-wins"`) and deep-merges them under `"merge"`; every gate here reads ALL sources, so
 * it refuses under either.
 */
export interface ManagedPolicy {
  objects: ManagedSettingsObject[];
  oversize: string[];
}

/**
 * A managed preference plist read as Claude Code 2.1.332 reads it (`o6r`): the JSON text of
 * `/usr/bin/plutil -convert json -o - -- <path>` (at most {@link PLUTIL_TIMEOUT_MS}, then
 * SIGKILL, and {@link PLUTIL_MAX_BYTES} of output); when the conversion fails,
 * `plutil -lint -s -- <path>` decides: a plist that lints (a date or data value plutil cannot
 * turn into JSON) answers null, and a damaged one that can be opened answers `""`, as Claude
 * Code's own `{stdout:""}`. Null too when plutil could not be run or finish, or the file cannot
 * be opened. Any answer but null makes that plist the one Claude Code takes.
 */
export type PlistReader = (path: string) => string | null;

const PLUTIL = "/usr/bin/plutil";
/** Claude Code's own plutil timeout and output cap (2.1.332: `EGo=5000`, `Gqs=2097152`). */
const PLUTIL_TIMEOUT_MS = 5_000;
const PLUTIL_MAX_BYTES = 2 * 1024 * 1024;

/** The largest `remote-settings.json` Claude Code reads (2.1.332: `St=8388608`). */
const REMOTE_SETTINGS_MAX_BYTES = 8 * 1024 * 1024;

/** The largest managed settings file or drop-in claudish reads; a larger one is `oversize`. */
const MANAGED_FILE_MAX_BYTES = 8 * 1024 * 1024;

export const plutilJson: PlistReader = (path) => {
  const plutil = (args: string[]) =>
    spawnSync(PLUTIL, [...args, "--", path], {
      encoding: "utf-8",
      timeout: PLUTIL_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: PLUTIL_MAX_BYTES,
      stdio: ["ignore", "pipe", "ignore"],
    });
  const run = plutil(["-convert", "json", "-o", "-"]);
  if (run.error || run.signal !== null) return null;
  if (run.status === 0 && typeof run.stdout === "string") return run.stdout;
  const lint = plutil(["-lint", "-s"]);
  if (lint.error || lint.signal !== null || lint.status === 0) return null;
  // Claude Code's damaged-plist answer needs a file it can open and read one byte of
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    readSync(fd, Buffer.alloc(1), 0, 1, 0);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return "";
};

/**
 * A JSON policy source's object: `null` when it is missing or cannot be read or parsed (not a
 * regular file, so a named pipe is never opened; unreadable; not JSON; not a JSON object), and
 * `oversize` when it is larger than `maxBytes`.
 */
function readJsonPolicy(path: string, maxBytes: number): SettingsLayer | null | "oversize" {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    if (stat.size > maxBytes) return "oversize";
    const parsed: unknown = JSON.parse(readSettingsText(path));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A plist as Claude Code takes it: `skipped` when it is missing, not a regular file, or
 * `readPlist` answers null (Claude Code moves on to the next plist); else `taken`, with its JSON
 * object, or null when its text is not one (a damaged plist's `""` included), which sets
 * nothing but still ends the walk.
 */
function readPlistPolicy(
  path: string,
  readPlist: PlistReader
): "skipped" | { taken: SettingsLayer | null } {
  // a named pipe or a folder is never handed to plutil: a pipe with no writer stalls it
  if (!isRegularFile(path)) return "skipped";
  const text = readPlist(path);
  if (text === null) return "skipped";
  try {
    const parsed: unknown = JSON.parse(text);
    return { taken: isPlainObject(parsed) ? parsed : null };
  } catch {
    return { taken: null };
  }
}

/**
 * The managed settings files: the base file, then every drop-in in `dropInDir` whose name
 * ends in `.json` and does not start with `.`, in sorted name order, as Claude Code reads them.
 * A drop-in folder that cannot be listed adds none: Claude Code applies none of it either.
 */
function managedSettingsFiles(file: string | undefined, dropInDir: string | undefined): string[] {
  const files = file ? [file] : [];
  if (dropInDir && statPathKind(dropInDir) === "dir") {
    let names: string[] = [];
    try {
      names = readdirSync(dropInDir);
    } catch {
      log(`[mcp-session] managed drop-ins not read: ${dropInDir} cannot be listed`);
    }
    const dropIns = names.filter((name) => name.endsWith(".json") && !name.startsWith("."));
    files.push(...dropIns.sort().map((name) => join(dropInDir, name)));
  }
  return files;
}

/** The `remote-settings.json` path `managed` names for a child with `env` in `cwd`. */
function remoteSettingsPath(
  managed: Partial<ManagedPaths>,
  env: Record<string, string | undefined>,
  cwd: string
): string | undefined {
  if (managed.remoteSettingsFile === null) {
    return join(claudeCodeConfigDir(env, cwd), REMOTE_SETTINGS_FILE);
  }
  return managed.remoteSettingsFile;
}

/**
 * The readable managed policy sources in `managed` ({@link ManagedPolicy}). A field absent
 * from `managed` is a source not read. `remoteSettingsFile: null` reads
 * `<config dir>/remote-settings.json` of the child's `env`, resolved against `cwd`.
 * Never writes; a plist costs one plutil run ({@link plutilJson}) when it is a regular file.
 */
export function readManagedPolicy(
  managed: Partial<ManagedPaths>,
  env: Record<string, string | undefined>,
  cwd: string
): ManagedPolicy {
  const objects: ManagedSettingsObject[] = [];
  const oversize: string[] = [];
  const remote = remoteSettingsPath(managed, env, cwd);
  if (remote !== undefined) {
    const value = readJsonPolicy(remote, REMOTE_SETTINGS_MAX_BYTES);
    if (value !== null && value !== "oversize") objects.push({ path: remote, value });
  }
  // Claude Code 2.1.332 takes only the first plist whose read answers (`o6r`: `u=o.findIndex((s)=>
  // s.stdout!==null);return{plistStdouts:u===-1?o:o.slice(0,u+1),...}`); one that converts
  // without policy content still hides the device plist after it
  const readPlist = managed.readPlist ?? plutilJson;
  for (const plist of managed.managedPreferencePlists ?? []) {
    const read = readPlistPolicy(plist, readPlist);
    if (read === "skipped") continue;
    if (read.taken !== null) objects.push({ path: plist, value: read.taken });
    break;
  }
  for (const path of managedSettingsFiles(
    managed.managedSettingsFile,
    managed.managedSettingsDropInDir
  )) {
    const value = readJsonPolicy(path, MANAGED_FILE_MAX_BYTES);
    if (value === "oversize") oversize.push(path);
    else if (value !== null) objects.push({ path, value });
  }
  return { objects, oversize };
}

/** One `reg query <key> /v Settings` run: exit status (null when killed) and its output. */
export interface RegistryAnswer {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Queries a policy key's `Settings` value; null when `reg` cannot be run or times out. */
export type RegistryReader = (key: string) => RegistryAnswer | null;

/**
 * OS-specific path to Claude Code's *managed* settings file — the highest-precedence
 * tier, which "cannot be overridden by anything" (not even our --settings overlay).
 * https://code.claude.com/docs/en/settings
 */
export function managedSettingsPath(): string {
  if (process.platform === "win32") {
    return join(
      process.env.PROGRAMDATA || "C:\\ProgramData",
      "ClaudeCode",
      "managed-settings.json"
    );
  }
  if (process.platform === "darwin") {
    return "/Library/Application Support/ClaudeCode/managed-settings.json";
  }
  return "/etc/claude-code/managed-settings.json";
}

/** Claude Code's managed (enterprise) policy sources, read only. */
export interface ManagedPaths {
  /** `managed-settings.json`, whose `disabledMcpjsonServers` always applies. */
  managedSettingsFile: string;
  /** `managed-settings.d`, the drop-ins merged after the base file. */
  managedSettingsDropInDir: string;
  /**
   * `managed-mcp.json`. While it exists Claude Code refuses any `--mcp-config` server
   * ("You cannot dynamically configure MCP servers when an enterprise MCP config is
   * present"), so nothing is handed over.
   */
  managedMcpFile: string;
  /**
   * The macOS managed preference plists, in Claude Code's order: the per-user
   * `/Library/Managed Preferences/<user>/com.anthropic.claudecode.plist`, then the device
   * `/Library/Managed Preferences/com.anthropic.claudecode.plist`. Empty elsewhere.
   */
  managedPreferencePlists: string[];
  /**
   * The server-managed settings Claude Code caches. `null`: `remote-settings.json` in the
   * child's config dir (`CLAUDE_CONFIG_DIR`, else `~/.claude`).
   */
  remoteSettingsFile: string | null;
  /**
   * The Windows policy keys Claude Code reads (win32 only; empty elsewhere). Each is queried
   * for a `Settings` value (`regQuery` in `mcp-session/inherited-settings.ts`).
   */
  registryPolicyKeys: string[];
  /** @internal test seam: converts a plist to JSON text. Default {@link plutilJson}. */
  readPlist?: PlistReader;
  /** @internal test seam: queries one registry policy key. Default `regQuery` in `mcp-session/inherited-settings.ts`. */
  readRegistry?: RegistryReader;
}

/** The cached server-managed settings' file name in the config dir. */
const REMOTE_SETTINGS_FILE = "remote-settings.json";

/** Claude Code's managed preference domain (2.1.332: `r="com.anthropic.claudecode"`). */
const MANAGED_PREFERENCE_DOMAIN = "com.anthropic.claudecode";

/** The Windows policy keys Claude Code reads (2.1.332: `HKLM`/`HKCU\SOFTWARE\Policies\ClaudeCode`). */
const WINDOWS_POLICY_KEYS = [
  "HKLM\\SOFTWARE\\Policies\\ClaudeCode",
  "HKCU\\SOFTWARE\\Policies\\ClaudeCode",
];

/**
 * The managed preference plists Claude Code 2.1.332 reads on macOS for `username`: the
 * per-user plist only for a name that is not empty, `.` or `..` and holds no `/` or control
 * character, then the device plist.
 */
export function managedPreferencePlistsFor(username: string): string[] {
  const root = "/Library/Managed Preferences";
  const plists: string[] = [];
  // Claude Code's test is `/[/\x00-\x1f\x7f]/`: a slash, a C0 control character or DEL
  const unsafe = [...username].some((ch) => {
    const code = ch.charCodeAt(0);
    return ch === "/" || code <= 0x1f || code === 0x7f;
  });
  if (!["", ".", ".."].includes(username) && !unsafe) {
    plists.push(join(root, username, `${MANAGED_PREFERENCE_DOMAIN}.plist`));
  }
  plists.push(join(root, `${MANAGED_PREFERENCE_DOMAIN}.plist`));
  return plists;
}

function currentUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

/**
 * The managed policy sources on this machine: the three files in the directory of
 * `managedSettingsPath()` (macOS `/Library/Application Support/ClaudeCode`, Linux
 * `/etc/claude-code`), the managed preference plists on macOS, the child's own
 * `remote-settings.json`, and on win32 the registry policy keys.
 */
export function realManagedPaths(platform: NodeJS.Platform = process.platform): ManagedPaths {
  const managedSettingsFile = managedSettingsPath();
  const dir = dirname(managedSettingsFile);
  return {
    managedSettingsFile,
    managedSettingsDropInDir: join(dir, "managed-settings.d"),
    managedMcpFile: join(dir, "managed-mcp.json"),
    managedPreferencePlists:
      platform === "darwin" ? managedPreferencePlistsFor(currentUsername()) : [],
    remoteSettingsFile: null,
    registryPolicyKeys: platform === "win32" ? [...WINDOWS_POLICY_KEYS] : [],
  };
}

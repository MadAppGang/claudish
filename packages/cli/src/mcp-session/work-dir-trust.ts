/**
 * Folder trust for a `create_session` child's work_dir, written into Claude Code's global
 * config before the child starts.
 *
 * A pane child in a folder Claude Code has not trusted stops at the trust dialog, which
 * claudish never answers, and the session ends `first_run_dialog`. The MCP caller named that
 * work_dir, so claudish records the trust Claude Code would record when its dialog is accepted:
 * `projects[<work_dir's real path>].hasTrustDialogAccepted = true` in `.claude.json`. The file is
 * shared with every running Claude Code, so the write takes Claude Code's own lock
 * (`<file>.lock`), changes that one key, and replaces the file by an atomic rename. The same
 * write records the pane root, which holds every pane child's `--add-dir` turn directory
 * ({@link ensurePaneRootTrust}).
 *
 * See ai-docs/architecture/mcp-sessions.md § A work_dir child's folder trust.
 */

import * as fs from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { claudeCodeConfigDir, claudeCodeGlobalConfigPath } from "../auth/claude-code-facts.js";
import { mainCheckoutRoot, statPathKind } from "../claude-runner.js";
import { log } from "../logger.js";
import { ensureSockRoot, sockRootFor } from "../pane/pane-launch.js";
import { readBoundedText } from "./bounded-read.js";
import { realOrResolved } from "./inherited-settings.js";
import { claudeEnvTrue } from "./plugin-handover.js";

const {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  utimesSync,
} = fs;

type Json = Record<string, unknown>;

function isPlainObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What {@link ensureWorkDirTrust} did. Only `written` changed the file.
 * - `already_trusted`: the folder, a folder Claude Code reads its trust from, or its main
 *   checkout is trusted already
 * - `home_dir`, `filesystem_root`: never written; Claude Code keeps the home folder's trust for
 *   one session only, and a record for `/` would trust every folder outside Git
 * - `not_a_directory`: work_dir is empty, missing or not a folder; no record is written for a
 *   path a folder could later be created at
 * - `sandboxed`: `CLAUDE_CODE_SANDBOXED` is on, under which Claude Code trusts every folder
 * - `ignored_trust`: `CLAUDE_CODE_IGNORE_PERSISTED_TRUST` is on or the child's flags pass
 *   `--ignore-persisted-trust`, under which Claude Code reads no trust record, so one would not
 *   help
 * - `legacy_config`: the config dir holds a `.config.json`, which Claude Code may read in place
 *   of `.claude.json`
 * - `config_missing`, `config_unreadable`, `config_not_object`: the file or its folder is absent,
 *   the file cannot be read or parsed or is larger than {@link MAX_CONFIG_BYTES}, or it is not a
 *   JSON object whose `projects` (when present) is one
 * - `lock_busy`: a lock of any age stayed in place for longer than the wait (claudish never takes
 *   one over)
 * - `cancelled`: the caller asked to stop (the server is shutting down) before the write
 * - `write_failed`: the temp file, the write or the rename failed, or anything else threw; the
 *   file is as it was
 */
export type WorkDirTrustOutcome =
  | "written"
  | "already_trusted"
  | "not_a_directory"
  | "home_dir"
  | "filesystem_root"
  | "sandboxed"
  | "ignored_trust"
  | "legacy_config"
  | "config_missing"
  | "config_unreadable"
  | "config_not_object"
  | "lock_busy"
  | "cancelled"
  | "write_failed";

/**
 * The project entry Claude Code writes when it records trust for a folder with no entry yet
 * (2.1.332: `{...n.projects?.[e]??WBe,hasTrustDialogAccepted:!0}`, with `WBe` these defaults).
 */
const NEW_PROJECT_ENTRY: Json = {
  allowedTools: [],
  mcpContextUris: [],
  mcpServers: {},
  enabledMcpjsonServers: [],
  disabledMcpjsonServers: [],
  hasTrustDialogAccepted: true,
  hasClaudeMdExternalIncludesApproved: false,
  hasClaudeMdExternalIncludesWarningShown: false,
};

/** How long {@link ensureWorkDirTrust} waits for a held lock by default. */
const LOCK_WAIT_MS = 3_000;

/** The largest `.claude.json` read (64 MiB); a larger one is `config_unreadable`. */
const MAX_CONFIG_BYTES = 64 * 1024 * 1024;

/** The nearest folder at or above `dir` holding a `.git` entry (Claude Code's `Ti`), or null. */
function gitRootOf(dir: string): string | null {
  let current = dir;
  for (;;) {
    if (statPathKind(join(current, ".git")) !== undefined) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function recordTrusts(config: Json, key: string): boolean {
  const projects = config.projects;
  if (!isPlainObject(projects)) return false;
  const entry = projects[key];
  return isPlainObject(entry) && Boolean(entry.hasTrustDialogAccepted);
}

/**
 * The record that makes Claude Code trust `real` (a real path) already, or null. 2.1.332 trusts
 * a launch folder when the project key of its main checkout is trusted, or any folder from the
 * launch folder up to its repository's root is (outside Git, up to `/`):
 *
 * ```js
 * function nD(){…let e=la(),n=RSe();if(e.projects?.[n]?.hasTrustDialogAccepted)return!0;return Th(e,Ee())!==null}
 * function Oh(e,n,r){let g=kle(n);while(!0){if(!(r===null||g===r||g.startsWith(r.endsWith("/")?r:r+"/")))return null;
 *   if(e.projects?.[g]?.hasTrustDialogAccepted)return g;if(g===r)return null;let y=kle(mt(g,".."));if(y===g)return null;g=y}}
 * ```
 */
export function trustedBy(config: Json, real: string): string | null {
  const here = real.normalize("NFC");
  const checkout = mainCheckoutRoot(here, (path) => readFileSync(path, "utf-8"), statPathKind);
  if (checkout !== undefined) {
    const key = realOrResolved(checkout).normalize("NFC");
    if (recordTrusts(config, key)) return key;
  }
  const stop = gitRootOf(here);
  let current = here;
  for (;;) {
    if (recordTrusts(config, current)) return current;
    if (current === stop) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** The global config file: `.claude.json`, `.claude-custom-oauth.json` under a custom OAuth URL. */
function globalConfigFile(env: Record<string, string | undefined>, cwd: string): string {
  const file = claudeCodeGlobalConfigPath(env, cwd);
  if (!env.CLAUDE_CODE_CUSTOM_OAUTH_URL) return file;
  return join(dirname(file), ".claude-custom-oauth.json");
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** A unique sibling name of `path`, for a temp file. */
function siblingName(path: string, tag: string): string {
  const unique = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  return join(dirname(path), `.${basename(path)}.claudish-${tag}-${unique}`);
}

/** What identifies one lock folder: a folder made again at the same path differs. */
interface LockIdentity {
  dev: number;
  ino: number;
  mtimeMs: number;
}

function identityOf(path: string): LockIdentity | undefined {
  try {
    const { dev, ino, mtimeMs } = lstatSync(path);
    return { dev, ino, mtimeMs };
  } catch {
    return undefined;
  }
}

function sameLock(a: LockIdentity | undefined, b: LockIdentity | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeMs === b.mtimeMs
  );
}

/**
 * A held config lock.
 * - `lease` sets the lock folder's mtime to now, as `proper-lockfile` refreshes its own, so a
 *   holder that waited on the file is not judged stale (10 s) by Claude Code while it writes.
 * - `release` removes the folder only while it is still the one this took and last leased
 *   (device, inode and mtime): a lock another process made at the path after this one lost it
 *   is left alone.
 */
export interface ConfigLock {
  lease(): void;
  release(): void;
}

/**
 * Takes Claude Code's config lock: the folder `<file>.lock`, created with `mkdir` (atomic), as
 * its `proper-lockfile` lock is. An existing lock of any age is waited for up to `waitMs`, the
 * deadline checked and a short sleep taken on every pass, then `lock_busy`: claudish never takes
 * a lock over. Claude Code clears a stale one itself (`proper-lockfile`, 10 s by mtime), and a
 * takeover by claudish would have to win races that removing or renaming by path cannot
 * (a folder made again can reuse an inode; moving a lock back can replace another's empty
 * folder). A `mkdir` that fails for want of the config folder is `config_missing`, any other
 * failure `config_unreadable`.
 */
export async function takeConfigLock(
  lockPath: string,
  waitMs: number
): Promise<ConfigLock | "lock_busy" | "config_missing" | "config_unreadable"> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lockPath);
      let mine = identityOf(lockPath);
      return {
        lease: () => {
          if (!sameLock(identityOf(lockPath), mine)) return;
          const now = new Date();
          utimesSync(lockPath, now, now);
          mine = identityOf(lockPath);
        },
        release: () => {
          if (!sameLock(identityOf(lockPath), mine)) return;
          try {
            rmdirSync(lockPath);
          } catch {
            // removed or changed by another process
          }
        },
      };
    } catch (err) {
      const code = errorCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") return "config_missing";
      if (code !== "EEXIST") return "config_unreadable";
    }
    if (Date.now() >= deadline) return "lock_busy";
    await Bun.sleep(25 + Math.floor(Math.random() * 50));
  }
}

/**
 * Writes `text` to `target` through a temp file in its folder, with `mode`, then renames. Every
 * byte is written before the rename: `writeSync` may take fewer than it is given.
 */
function replaceFile(target: string, text: string, mode: number): boolean {
  const temp = siblingName(target, "write");
  const bytes = Buffer.from(text, "utf-8");
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", mode);
    for (let written = 0; written < bytes.length; ) {
      const n = fs.writeSync(fd, bytes, written, bytes.length - written);
      if (n <= 0) throw new Error("short write");
      written += n;
    }
    fsyncSync(fd);
    const open = fd;
    fd = undefined;
    closeSync(open);
    // `mode` at create is narrowed by the umask: set the old bits exactly
    chmodSync(temp, mode);
    renameSync(temp, target);
    return true;
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // closed already
      }
    }
    try {
      fs.unlinkSync(temp);
    } catch {
      // not created
    }
    return false;
  }
}

/** What {@link ensureWorkDirTrust} needs. */
export interface WorkDirTrustInput {
  /** The work_dir the MCP caller named. */
  workDir: string;
  /** The environment the child is started with: it names the config file. */
  env: Record<string, string | undefined>;
  /** The child's `claude_flags`: `--ignore-persisted-trust` makes a record useless. */
  childFlags?: readonly string[];
  /** How long a held lock is waited for. Default {@link LOCK_WAIT_MS}. */
  lockWaitMs?: number;
  /** The largest config file read. Default {@link MAX_CONFIG_BYTES}. */
  maxConfigBytes?: number;
  /** True once the write must not happen (the server is shutting down); asked last before it. */
  shouldStop?: () => boolean;
  /** What the folder is, for the log line. Default `work_dir`. */
  label?: string;
}

/**
 * Whether the child reads no trust record (2.1.332):
 * `pqs(){return Cme(()=>s.CLAUDE_CODE_IGNORE_PERSISTED_TRUST)||process.argv.includes(GSa)}`,
 * `GSa="--ignore-persisted-trust"`.
 */
function ignoresPersistedTrust(input: WorkDirTrustInput): boolean {
  return (
    claudeEnvTrue(input.env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST) ||
    (input.childFlags ?? []).includes("--ignore-persisted-trust")
  );
}

/**
 * Records Claude Code folder trust for `input.workDir` unless the child would not hit the trust
 * dialog anyway ({@link WorkDirTrustOutcome}). Under the config lock it reads the global config
 * file (through a symlink to its target), checks the trust again, sets only
 * `projects[<real path>].hasTrustDialogAccepted` (an entry that exists keeps its other keys),
 * and replaces the file in its own folder with the old mode, every other key kept. A file that
 * cannot be read, parsed or written is left as it is. One log line names the outcome and the
 * paths, never the file's content. Never throws: anything unexpected is `write_failed`.
 */
export async function ensureWorkDirTrust(input: WorkDirTrustInput): Promise<WorkDirTrustOutcome> {
  let real = input.workDir;
  const done = (outcome: WorkDirTrustOutcome, detail: string): WorkDirTrustOutcome => {
    try {
      log(`[mcp-session] ${input.label ?? "work_dir"} trust ${outcome}: ${real} (${detail})`);
    } catch {
      // the outcome stands without its log line
    }
    return outcome;
  };
  try {
    if (input.workDir.trim() === "") return done("not_a_directory", "work_dir is empty");
    real = realOrResolved(input.workDir).normalize("NFC");
    return await writeTrust(input, real, done);
  } catch {
    return done("write_failed", "an unexpected error; the file is as it was");
  }
}

async function writeTrust(
  input: WorkDirTrustInput,
  real: string,
  done: (outcome: WorkDirTrustOutcome, detail: string) => WorkDirTrustOutcome
): Promise<WorkDirTrustOutcome> {
  const { env } = input;
  const stopped = () => input.shouldStop?.() === true;
  if (stopped()) return done("cancelled", "asked to stop before the write");
  // `CLAUDE_CODE_SANDBOXED:()=>yi`, `yi=L.bool()`: a parsed boolean, not any value
  if (claudeEnvTrue(env.CLAUDE_CODE_SANDBOXED)) {
    return done("sandboxed", "CLAUDE_CODE_SANDBOXED is on");
  }
  if (ignoresPersistedTrust(input)) {
    return done("ignored_trust", "the child reads no trust record");
  }
  if (statPathKind(real) !== "dir") return done("not_a_directory", "not an existing folder");
  if (real === dirname(real)) return done("filesystem_root", "never recorded");
  if (real === realOrResolved(env.HOME || homedir()).normalize("NFC")) {
    return done("home_dir", "Claude Code keeps the home folder's trust for one session only");
  }
  const legacy = join(claudeCodeConfigDir(env, real), ".config.json");
  if (statPathKind(legacy) !== undefined) {
    return done("legacy_config", `${legacy} exists, which Claude Code may read instead`);
  }
  const file = globalConfigFile(env, real);
  const lock = await takeConfigLock(`${file}.lock`, input.lockWaitMs ?? LOCK_WAIT_MS);
  if (lock === "lock_busy") return done("lock_busy", `${file}.lock is held or cannot be taken`);
  if (lock === "config_missing") return done("config_missing", `${dirname(file)} does not exist`);
  if (lock === "config_unreadable") {
    return done("config_unreadable", `${file}.lock cannot be created`);
  }
  try {
    // checked again under the lock: the folder may have gone while the lock was waited for
    if (statPathKind(real) !== "dir") {
      return done("not_a_directory", "no longer an existing folder");
    }
    let target: string;
    try {
      target = realpathSync(file);
    } catch (err) {
      if (errorCode(err) === "ENOENT") return done("config_missing", `${file} does not exist`);
      return done("config_unreadable", `${file} cannot be read`);
    }
    const read = readBoundedText(target, input.maxConfigBytes ?? MAX_CONFIG_BYTES);
    if (read === "missing") return done("config_missing", `${file} does not exist`);
    if (read === "not_file") return done("config_unreadable", `${file} is not a regular file`);
    if (read === "oversize")
      return done("config_unreadable", `${file} is larger than claudish reads`);
    if (read === "unreadable") return done("config_unreadable", `${file} cannot be read`);
    const { text, mode } = read;
    let config: unknown;
    try {
      config = JSON.parse(text);
    } catch {
      return done("config_unreadable", `${file} is not valid JSON`);
    }
    if (!isPlainObject(config)) return done("config_not_object", `${file} is not a JSON object`);
    const projects = config.projects ?? {};
    if (!isPlainObject(projects)) {
      return done("config_not_object", `${file} has a projects value that is not an object`);
    }
    const by = trustedBy(config, real);
    if (by !== null) return done("already_trusted", `by the record for ${by}`);
    const entry = projects[real];
    projects[real] = isPlainObject(entry)
      ? { ...entry, hasTrustDialogAccepted: true }
      : { ...NEW_PROJECT_ENTRY };
    config.projects = projects;
    const next = `${JSON.stringify(config, null, 2)}\n`;
    if (stopped()) return done("cancelled", "asked to stop before the write");
    lock.lease();
    if (!replaceFile(target, next, mode)) {
      return done("write_failed", `${file} could not be replaced`);
    }
    return done("written", `projects[${real}].hasTrustDialogAccepted in ${file}`);
  } finally {
    lock.release();
  }
}

/** What {@link ensurePaneRootTrust} needs. */
export interface PaneRootTrustInput {
  /** The environment the child is started with: it names the pane root and the config file. */
  env: Record<string, string | undefined>;
  /** The child's flags: `--ignore-persisted-trust` makes a record useless. */
  childFlags?: readonly string[];
  /** How long a held lock is waited for. Default {@link LOCK_WAIT_MS}. */
  lockWaitMs?: number;
  /** True once the write must not happen (the server is shutting down). */
  shouldStop?: () => boolean;
}

/** Outcomes that hold for the life of the process: the pane root is trusted. */
const PANE_ROOT_SETTLED: ReadonlySet<WorkDirTrustOutcome> = new Set(["written", "already_trusted"]);

/** Per config file, pane root and trust-ignoring flag: the first call's outcome. */
const paneRootTrust = new Map<string, Promise<WorkDirTrustOutcome>>();

/**
 * Records Claude Code folder trust for the pane root (`sockRootFor(env)`), once per root per
 * process. Every pane child gets a fresh `launch-XXXXXX` folder under that root as its
 * `--add-dir` turn directory, and Claude Code stops at its "Adding a new directory" trust
 * dialog for a folder it does not trust, which claudish never answers. A record for the root
 * covers every folder below it, so one key serves every pane; a key per turn directory would
 * add one to `.claude.json` for every pane ever started. The root is created and checked first
 * (`ensureSockRoot`: a real folder, owned by this uid, mode 0700), so a record is never written
 * for a shared folder such as `/tmp`, and never for any folder above the root.
 *
 * `written` and `already_trusted` are kept for the process: a later call is `already_trusted`
 * with no read of the file. Any other outcome is not kept, so the next pane tries again. A
 * concurrent call shares the one in flight. Never throws.
 */
export async function ensurePaneRootTrust(input: PaneRootTrustInput): Promise<WorkDirTrustOutcome> {
  let root: string;
  try {
    root = ensureSockRoot(sockRootFor(input.env));
  } catch {
    try {
      log(
        `[mcp-session] pane root trust not_a_directory: ${sockRootFor(input.env)} (not a private folder)`
      );
    } catch {
      // the outcome stands without its log line
    }
    return "not_a_directory";
  }
  const ignores = ignoresPersistedTrust({
    workDir: root,
    env: input.env,
    childFlags: input.childFlags,
  });
  let key: string;
  try {
    const real = realOrResolved(root).normalize("NFC");
    key = `${globalConfigFile(input.env, real)}\0${real}\0${ignores ? 1 : 0}`;
  } catch {
    key = `\0${root}\0${ignores ? 1 : 0}`;
  }
  const held = paneRootTrust.get(key);
  if (held) {
    const outcome = await held;
    if (PANE_ROOT_SETTLED.has(outcome)) return "already_trusted";
  }
  const pending = ensureWorkDirTrust({
    workDir: root,
    env: input.env,
    childFlags: input.childFlags,
    lockWaitMs: input.lockWaitMs,
    shouldStop: input.shouldStop,
    label: "pane root",
  });
  paneRootTrust.set(key, pending);
  const outcome = await pending;
  if (!PANE_ROOT_SETTLED.has(outcome) && paneRootTrust.get(key) === pending) {
    paneRootTrust.delete(key);
  }
  return outcome;
}

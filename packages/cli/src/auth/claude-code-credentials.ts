/**
 * The only reader of Claude Code's login item, and the only place that takes
 * Claude Code's locks.
 *
 * Every function here takes a {@link ClaudeCodeItemGrant}, which only
 * {@link grantClaudeCodeItemAccess} makes. The grant decides which of three
 * backends the item is reached through, from positive evidence only:
 *
 * 1. `CLAUDISH_KEYCHAIN_FILE` defined, even empty: a keychain file inside a
 *    scratch `CLAUDE_CONFIG_DIR`. The login keychain is then out of reach for the
 *    process: every `security` call names the file, and the file's conditions
 *    are checked again, on the file as it is then, before each call.
 * 2. The login file, `<config directory>/.credentials.json`, with no `security`
 *    call at all. `CLAUDISH_DISABLE_KEYCHAIN=1` selects it on every platform, only
 *    in a scratch `CLAUDE_CONFIG_DIR`. Linux uses it without that variable too,
 *    only when `HOME` is the account database's home and no test marker is set,
 *    checked again before every read and write.
 * 3. The login keychain, on macOS, under the same `HOME` and test marker
 *    conditions, checked again before every `security` call.
 *
 * A read is never killed: `security` may be showing the access dialog, and a
 * `security` killed mid-transaction once restarted `securityd` for the whole
 * machine (`ai-docs/architecture/keychain.md`). A caller stops waiting instead.
 *
 * The locks are plain directories, as Claude Code makes them. claudish waits
 * for one that exists, and replaces it only as Claude Code does: once nobody
 * renewed it for its stale time (`CLAUDE_CODE_LOCK_STALE_MS`). It removes a
 * directory it made only while that directory is still the one it made (device,
 * inode, birth time), at any age: one Claude Code replaced at the same path is
 * left in place.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { log } from "../logger.js";
import { MAX_STDIN_LINE, quoteForStdin, valueArgs } from "../providers/keychain.js";
import { atomicWriteFileSync } from "./accounts/atomic-write.js";
import { type ClaudeAccountKey, claudeKeyOf } from "./accounts/claude-identity.js";
import type { OwnershipSnapshot } from "./accounts/claude-ownership.js";
import { fingerprintOf } from "./accounts/token-store.js";
import {
  CLAUDE_CODE_LOCK_STALE_MS,
  CLAUDE_CODE_OAUTH_ITEM_KEY,
  type ItemBinding,
  claudeCodeConfigDir,
  claudeCodeItemBackend,
  claudeCodeItemBinding,
  claudeCodeLockPaths,
  claudeCodeSecureStorageServices,
} from "./claude-code-facts.js";
import { claudeFileLogin } from "./claude-code-file-login.js";
import { type ClaudeProfile, ClaudeProfileError, fetchClaudeProfile } from "./claude-oauth.js";

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/** One `security` run: its exit, or still running when the caller stopped waiting. */
export type SecurityRun = { kind: "exited"; code: number; stdout: string } | { kind: "waiting" };

/** What the item functions do to the world. The real set is {@link realClaudeCodeItemDeps}. */
export interface ClaudeCodeItemDeps {
  platform: NodeJS.Platform;
  /** The home directory the account database names for this user, or null. */
  realHome: () => string | null;
  /**
   * Run `/usr/bin/security` with `args`, wait at most `timeoutMs`, never kill it.
   * `recheck` throws when the target is no longer allowed; it runs right before
   * the spawn.
   */
  runSecurity: (
    args: readonly string[],
    timeoutMs: number,
    recheck: () => void
  ) => Promise<SecurityRun>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /**
   * Start `/usr/bin/security -i`, detached, with stdin, stdout and stderr all
   * pipes and nothing written. It is never killed. `recheck` throws when the
   * target is no longer allowed; it runs right before the spawn.
   */
  startSecurityWriter: (recheck: () => void) => SecurityWriterProcess;
  /**
   * Start `/usr/bin/security <args>` with the item's value in `args`, as
   * Claude Code does above the `security -i` line limit: detached, stdin,
   * stdout and stderr ignored, never killed, `args` never logged. `recheck`
   * throws when the target is no longer allowed; it runs right before the spawn.
   */
  startArgvWriter: (args: readonly string[], recheck: () => void) => ArgvWriterProcess;
  /** `kill(pid, 0)`: false only when no such process exists (ESRCH). */
  processAlive: (pid: number) => boolean;
  /** `/bin/ps -p <pid> -o lstart=` under `{ LC_ALL: "C", TZ: "UTC" }`; null when it fails. */
  processStart: (pid: number) => string | null;
}

/** A started `security -i` that has been given nothing yet. */
export interface SecurityWriterProcess {
  pid: number;
  /** One `write()` of `line`; resolves with the bytes the pipe took. */
  write(line: Uint8Array): Promise<number>;
  /** Close stdin. Sent nothing before it, the process exits without a write. */
  closeStdin(): void;
  /** The exit code; -1 for a signal or a spawn error. */
  exited: Promise<number>;
  /** Let this process end while the writer still runs. */
  detach(): void;
}

/** A started `security` that was given the item in its argv. */
export interface ArgvWriterProcess {
  pid: number;
  /** The exit code; -1 for a signal or a spawn error. */
  exited: Promise<number>;
  /** Let this process end while the writer still runs. */
  detach(): void;
}

const SECURITY_BIN = "/usr/bin/security";

/** The real argv writer: `detached`, so no terminal signal reaches it; nothing of it is read. */
function spawnArgvWriter(
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  recheck: () => void
): ArgvWriterProcess {
  recheck();
  const child = spawn(SECURITY_BIN, [...args], { env, detached: true, stdio: "ignore" });
  if (child.pid === undefined) {
    throw new ClaudeCodeItemReadError(
      "security could not be started to write Claude Code's login."
    );
  }
  const exited = new Promise<number>((resolve) => {
    child.once("exit", (code) => resolve(code ?? -1));
    child.once("error", () => resolve(-1));
  });
  return { pid: child.pid, exited, detach: () => child.unref() };
}

/** The real `security -i` writer: `detached`, so no terminal signal reaches it. */
function spawnSecurityWriter(env: NodeJS.ProcessEnv, recheck: () => void): SecurityWriterProcess {
  return spawnItemWriterProcess([SECURITY_BIN, "-i"], env, recheck);
}

/**
 * Start `argv` as a writer process: detached, all three streams pipes, given
 * nothing. Exported for tests, which start a harmless program in its place.
 */
export function spawnItemWriterProcess(
  argv: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
  recheck: () => void
): SecurityWriterProcess {
  recheck();
  const [bin, ...args] = argv;
  const child = spawn(bin, args, {
    env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (child.pid === undefined) {
    throw new ClaudeCodeItemReadError(
      "security could not be started to write Claude Code's login."
    );
  }
  // Its output is never read into a message: `security -i` can echo part of a line.
  child.stdout?.resume();
  child.stderr?.resume();
  const exited = new Promise<number>((resolve) => {
    child.once("exit", (code) => resolve(code ?? -1));
    child.once("error", () => resolve(-1));
  });
  const stdin = child.stdin;
  // A writer that closes its stdin or exits makes the pipe answer EPIPE. The
  // write callback reports it to the caller; without a listener the stream's
  // 'error' event would also end this process before the switch records it.
  stdin?.on("error", () => {});
  return {
    pid: child.pid,
    write: (line) =>
      new Promise<number>((resolve, reject) => {
        if (!stdin) {
          reject(new Error("the writer has no stdin"));
          return;
        }
        stdin.write(line, (err) => {
          if (err) reject(err);
          else resolve(line.byteLength - stdin.writableLength);
        });
      }),
    closeStdin: () => {
      stdin?.end();
    },
    exited,
    detach: () => {
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        (stream as unknown as { unref?: () => void } | null)?.unref?.();
      }
    },
  };
}

function processAliveReal(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function processStartReal(pid: number): string | null {
  try {
    const res = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "lstart="], {
      env: { LC_ALL: "C", TZ: "UTC" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    if (res.exitCode !== 0) return null;
    const started = res.stdout.toString("utf8").trim();
    return started === "" ? null : started;
  } catch {
    return null;
  }
}

/** The account database's home: `/usr/bin/id -P` on macOS, `getent passwd` elsewhere. */
export function accountDatabaseHome(platform: NodeJS.Platform = process.platform): string | null {
  try {
    const argv =
      platform === "darwin"
        ? ["/usr/bin/id", "-P"]
        : ["getent", "passwd", String(process.getuid?.() ?? "")];
    const res = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    if (res.exitCode !== 0) return null;
    const fields = res.stdout.toString("utf8").trim().split(":");
    // `id -P` prints the master.passwd form (home is field 9); getent the passwd form (field 6).
    const home = fields[platform === "darwin" ? 8 : 5];
    return home && isAbsolute(home) ? home : null;
  } catch {
    return null;
  }
}

/** The deps that reach the real Keychain. Made only by {@link grantClaudeCodeItemAccess}. */
function realClaudeCodeItemDeps(env: NodeJS.ProcessEnv): ClaudeCodeItemDeps {
  const platform = process.platform;
  return {
    platform,
    realHome: () => accountDatabaseHome(platform),
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
    startSecurityWriter: (recheck) => spawnSecurityWriter(env, recheck),
    startArgvWriter: (args, recheck) => spawnArgvWriter(env, args, recheck),
    processAlive: processAliveReal,
    processStart: processStartReal,
    runSecurity: async (args, timeoutMs, recheck) => {
      recheck();
      const child = Bun.spawn([SECURITY_BIN, ...args], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const done = (async (): Promise<SecurityRun> => {
        const [stdout] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { kind: "exited", code: await child.exited, stdout };
      })();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<SecurityRun>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "waiting" }), timeoutMs);
      });
      try {
        return await Promise.race([done, waited]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The target of an item call is not one claudish may touch. Nothing was run. */
export class ClaudeCodeItemTargetRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeCodeItemTargetRefusedError";
  }
}

/** The item could not be read or understood. Never carries any of its text. */
export class ClaudeCodeItemReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeCodeItemReadError";
  }
}

/** A lock of Claude Code's stayed taken for the whole wait. */
export class ClaudeCodeLockHeldError extends Error {
  readonly path: string;
  readonly ageMs: number | null;
  constructor(path: string, ageMs: number | null) {
    // The path and age stay on the error for the debug log; the message is the user's.
    super("Claude Code is saving its login right now. Try again in a few seconds.");
    this.name = "ClaudeCodeLockHeldError";
    this.path = path;
    this.ageMs = ageMs;
  }
}

/** The item check could not name the account in the item. */
export class ClaudeCodeItemCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeCodeItemCheckError";
  }
}

// ---------------------------------------------------------------------------
// The grant
// ---------------------------------------------------------------------------

/** Permission to reach one item, through one backend. Made only by {@link grantClaudeCodeItemAccess}. */
export interface ClaudeCodeItemGrant {
  readonly mode: "read" | "write";
  readonly binding: ItemBinding;
  readonly deps: ClaudeCodeItemDeps;
}

interface GrantState {
  env: NodeJS.ProcessEnv;
  realHome: string;
}

/** Every grant this process made, with what its checks rest on. */
const issued = new WeakMap<ClaudeCodeItemGrant, GrantState>();

/** Set (even empty) means a test drives this process; it never reaches the user's own login. */
const TEST_MARKERS = [
  "NODE_ENV",
  "CLAUDISH_GUARD_RUN_HOME",
  "CLAUDISH_TEST_UPSTREAM",
  "CLAUDISH_ACCOUNTS_FAULT",
] as const;

/** Holds a character below 0x20, or DEL. */
const CONTROL = {
  test: (value: string): boolean =>
    [...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f),
};

const ITEM_UNAVAILABLE =
  "claudish does not touch the Keychain with CLAUDISH_DISABLE_KEYCHAIN=1, and Claude Code keeps " +
  "its login there, so `import` and `use` are unavailable.";

/** The same refusal where Claude Code keeps its login in a file. */
const DEFAULT_LOGIN_FILE_REFUSED =
  "With CLAUDISH_DISABLE_KEYCHAIN=1 claudish does not touch the login in ~/.claude. Unset " +
  "CLAUDISH_DISABLE_KEYCHAIN, or set CLAUDE_CONFIG_DIR to a directory other than ~/.claude.";

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function refuse(message: string): never {
  throw new ClaudeCodeItemTargetRefusedError(message);
}

function markerOf(env: NodeJS.ProcessEnv): string | undefined {
  return TEST_MARKERS.find((name) =>
    name === "NODE_ENV" ? env.NODE_ENV === "test" : env[name] !== undefined
  );
}

/** Why `claudeCodeItemBinding` answered null, in the order it decides. */
function bindingProblem(env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform): string {
  if (env.CLAUDE_CONFIG_DIR === "") return "CLAUDE_CONFIG_DIR is set but empty";
  if (claudeCodeSecureStorageServices("-credentials", env, cwd).length !== 1) {
    const used = platform === "darwin" ? "Keychain service" : "login";
    return `the ${used} Claude Code uses for this CLAUDE_CONFIG_DIR is not certain`;
  }
  if (env.USER === undefined || !/^[a-zA-Z0-9._-]+$/.test(env.USER)) {
    return "$USER is unset or holds characters Claude Code replaces";
  }
  const configDir = claudeCodeConfigDir(env, cwd);
  if (realOrNull(configDir) === null) return `the config directory ${configDir} does not exist`;
  if (env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined) {
    return "CLAUDE_SECURESTORAGE_CONFIG_DIR does not name the config directory";
  }
  return "CLAUDISH_KEYCHAIN_FILE is not an absolute path to an existing file";
}

/** `CLAUDE_CONFIG_DIR` set, and not the default directory of the real home. */
function scratchConfigDir(env: NodeJS.ProcessEnv, binding: ItemBinding, realHome: string): boolean {
  if (env.CLAUDE_CONFIG_DIR === undefined) return false;
  const defaultDir = join(realHome, ".claude");
  return binding.configDir !== (realOrNull(defaultDir) ?? defaultDir);
}

function inside(dir: string, path: string): boolean {
  return path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

/**
 * The keychain-file backend's conditions, checked on the file as it is now. Run
 * at the grant and again before every `security` call. The file's identity is
 * never pinned: `security` replaces the file, with a new inode, on every write.
 */
function keychainFileTarget(env: NodeJS.ProcessEnv, binding: ItemBinding, realHome: string): void {
  const file = env.CLAUDISH_KEYCHAIN_FILE ?? "";
  const named = "CLAUDISH_KEYCHAIN_FILE";
  if (!isAbsolute(file)) refuse(`${named} must be an absolute path to an existing keychain file.`);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch {
    refuse(`${named} (${file}) does not exist.`);
  }
  if (!stat.isFile()) refuse(`${named} (${file}) is not a regular file.`);
  if (stat.nlink !== 1) refuse(`${named} (${file}) has more than one name (a hard link).`);
  if (!scratchConfigDir(env, binding, realHome)) {
    refuse(
      `${named} needs CLAUDE_CONFIG_DIR set to a directory other than ${join(realHome, ".claude")}.`
    );
  }
  const real = realOrNull(file);
  if (real === null || real !== binding.keychainFile || !inside(binding.configDir, real)) {
    refuse(`${named} (${file}) must be inside CLAUDE_CONFIG_DIR (${binding.configDir}).`);
  }
  if (
    real.split(sep).some((part, i, parts) => part === "Keychains" && parts[i - 1] === "Library")
  ) {
    refuse(`${named} (${file}) is under a Library/Keychains directory.`);
  }
  try {
    const login = statSync(join(realHome, "Library", "Keychains", "login.keychain-db"));
    if (login.dev === stat.dev && login.ino === stat.ino) refuse(`${named} is the login keychain.`);
  } catch (err) {
    if (err instanceof ClaudeCodeItemTargetRefusedError) throw err;
  }
  if (binding.service === claudeCodeSecureStorageServices("-credentials", {}, "/")[0]) {
    refuse(`${named} needs the config directory's own Keychain service; set CLAUDE_CONFIG_DIR.`);
  }
  // `security` falls back to the user's search list when it cannot open the
  // named file. Under a scratch HOME that list is empty, so a failed open can
  // reach no other item; under the real home it holds the login keychain.
  const home = env.HOME ? realOrNull(env.HOME) : null;
  if (home === null || home === (realOrNull(realHome) ?? realHome)) {
    refuse(
      `${named} is used only with HOME set to a scratch directory, not this user's home (${realHome}).`
    );
  }
}

/** The conditions of the user's own login, `target`: the real home and no test marker. */
function ownLoginAllowed(env: NodeJS.ProcessEnv, realHome: string, target: string): void {
  if (!env.HOME) refuse(`HOME is not set, so ${target} is not touched.`);
  const home = realOrNull(env.HOME);
  if (home === null || home !== (realOrNull(realHome) ?? realHome)) {
    refuse(
      `HOME (${env.HOME}) is not this user's home directory (${realHome}), so ${target} is not touched.`
    );
  }
  const marker = markerOf(env);
  if (marker) refuse(`${marker} is set: a test never touches ${target}.`);
}

/**
 * The login file's conditions that can change after the grant. With
 * `CLAUDISH_DISABLE_KEYCHAIN=1` there are none here: the grant allowed only a
 * scratch directory.
 */
function loginFileAllowed(env: NodeJS.ProcessEnv, realHome: string): void {
  if (env.CLAUDISH_DISABLE_KEYCHAIN === "1") return;
  ownLoginAllowed(env, realHome, "Claude Code's login file");
}

/** The login keychain's conditions: the real home, no test marker, no file login beside it. */
function loginKeychainAllowed(
  env: NodeJS.ProcessEnv,
  binding: ItemBinding,
  realHome: string
): void {
  ownLoginAllowed(env, realHome, "the login keychain");
  const file = join(binding.configDir, ".credentials.json");
  const held = claudeFileLogin(file);
  if (held === "login") {
    refuse(
      `${file} holds a Claude login: Claude Code may be using that file, and the Keychain copy may be stale.`
    );
  }
  if (held === "unreadable") {
    refuse(`${file} could not be checked for a Claude login, so the Keychain copy may be stale.`);
  }
}

/**
 * Permission to reach the Claude Code login item `env` names, or a refusal that
 * says why. `cwd` resolves a relative `CLAUDE_CONFIG_DIR`, as Claude Code does.
 * Without `deps` the grant reaches the real `security`; that is the only place
 * such deps are made.
 */
export function grantClaudeCodeItemAccess(
  env: NodeJS.ProcessEnv,
  mode: "read" | "write",
  given?: ClaudeCodeItemDeps,
  cwd: string = process.cwd()
): ClaudeCodeItemGrant {
  // One copy of the environment: what the checks read is what `security` runs with.
  const grantEnv: NodeJS.ProcessEnv = { ...env };
  const deps = given ?? realClaudeCodeItemDeps(grantEnv);
  const backend = claudeCodeItemBackend(env, deps.platform);
  if (backend === null) {
    if (env.CLAUDISH_KEYCHAIN_FILE !== undefined) {
      refuse("CLAUDISH_KEYCHAIN_FILE works only on macOS. Unset it to reach Claude Code's login.");
    }
    refuse(
      "Claude Code's login is reached here only with CLAUDISH_DISABLE_KEYCHAIN=1 and CLAUDE_CONFIG_DIR set."
    );
  }
  const realHome = deps.realHome();
  if (realHome === null) refuse("The account database names no home directory for this user.");
  for (const value of [env.HOME, env.CLAUDE_CONFIG_DIR, env.CLAUDISH_KEYCHAIN_FILE, env.USER]) {
    if (value !== undefined && CONTROL.test(value)) {
      refuse("A path or name of Claude Code's login holds a control character.");
    }
  }
  const binding = claudeCodeItemBinding(env, cwd, { platform: deps.platform });
  if (binding === null)
    refuse(
      `Claude Code's login item is not one certain item: ${bindingProblem(env, cwd, deps.platform)}.`
    );
  if (
    [binding.service, binding.keychainAccount, binding.configDir, binding.keychainFile ?? ""].some(
      (value) => CONTROL.test(value)
    )
  ) {
    refuse("A path or name of Claude Code's login holds a control character.");
  }
  const state: GrantState = { env: grantEnv, realHome };
  if (backend === "keychain-file") {
    keychainFileTarget(env, binding, realHome);
  } else if (backend === "credentials-file") {
    if (env.CLAUDISH_DISABLE_KEYCHAIN === "1" && !scratchConfigDir(env, binding, realHome)) {
      refuse(deps.platform === "darwin" ? ITEM_UNAVAILABLE : DEFAULT_LOGIN_FILE_REFUSED);
    }
    loginFileAllowed(env, realHome);
  } else {
    loginKeychainAllowed(env, binding, realHome);
  }
  const grant: ClaudeCodeItemGrant = Object.freeze({ mode, binding, deps });
  issued.set(grant, state);
  return grant;
}

/** The grant's checks, and that `binding` is the item it was made for. */
function checked(grant: ClaudeCodeItemGrant, binding: ItemBinding): GrantState {
  const state = issued.get(grant);
  if (!state) refuse("Claude Code's login item is reached only through a grant.");
  const own = grant.binding;
  if (
    own.backend !== binding.backend ||
    own.service !== binding.service ||
    own.keychainAccount !== binding.keychainAccount ||
    own.configDir !== binding.configDir ||
    own.keychainFile !== binding.keychainFile
  ) {
    refuse("The grant was made for another Claude Code login item.");
  }
  return state;
}

/**
 * The two reads of the binding's item: its value (`-w`), or its attributes
 * (no `-w`), which carry no part of the value.
 */
function readArgs(binding: ItemBinding, what: "value" | "attributes"): string[] {
  const args = ["find-generic-password", "-a", binding.keychainAccount];
  if (what === "value") args.push("-w");
  args.push("-s", binding.service);
  if (binding.backend === "keychain-file") args.push(binding.keychainFile ?? "");
  return args;
}

/** The user's Keychain search list, as `security` sees it under the grant's environment. */
const SEARCH_LIST_ARGS: readonly string[] = ["list-keychains", "-d", "user"];

/** `security list-keychains` opens no dialog; it is waited for at most this long. */
const SEARCH_LIST_TIMEOUT_MS = 2_000;

/** Run before every `security` call: the target is still the one the grant allowed. */
function recheckTarget(
  grant: ClaudeCodeItemGrant,
  state: GrantState,
  args: readonly string[]
): void {
  const { binding } = grant;
  const allowed = [
    readArgs(binding, "value"),
    readArgs(binding, "attributes"),
    ...(binding.backend === "keychain-file" ? [SEARCH_LIST_ARGS] : []),
  ];
  if (
    !allowed.some(
      (expected) => args.length === expected.length && args.every((arg, i) => arg === expected[i])
    )
  ) {
    refuse("Only a read of Claude Code's own login item is allowed here.");
  }
  if (binding.backend === "keychain-file") {
    keychainFileTarget(state.env, binding, state.realHome);
    return;
  }
  if (binding.backend === "login-keychain")
    loginKeychainAllowed(state.env, binding, state.realHome);
}

/**
 * The keychain-file backend's search-list condition, checked before every
 * `security` call and before the writer's line: `security` falls back to the
 * user's search list when it cannot open the named file, so the list, read
 * under the grant's environment, must name no keychain. Other backends pass.
 */
async function requireEmptySearchList(
  grant: ClaudeCodeItemGrant,
  state: GrantState,
  timeoutMs: number
): Promise<void> {
  if (grant.binding.backend !== "keychain-file") return;
  const args = [...SEARCH_LIST_ARGS];
  const run = await grant.deps.runSecurity(args, Math.min(timeoutMs, SEARCH_LIST_TIMEOUT_MS), () =>
    recheckTarget(grant, state, args)
  );
  if (run.kind === "waiting") refuse("The Keychain search list did not answer in time.");
  if (run.code !== 0) refuse(`security exited ${run.code} listing the Keychain search list.`);
  if (run.stdout.trim() !== "") {
    refuse(
      "CLAUDISH_KEYCHAIN_FILE is used only while the Keychain search list under HOME " +
        `(${state.env.HOME}) is empty; it names a keychain.`
    );
  }
}

// ---------------------------------------------------------------------------
// Reading the item
// ---------------------------------------------------------------------------

export interface ClaudeCodeItem {
  /** The item's JSON text as read. */
  raw: string;
  item: Record<string, unknown>;
  /** The `claudeAiOauth` object, or null when the item has none. */
  oauth: Record<string, unknown> | null;
  /** The credentials-file backend's file this read reached, and its directory. */
  file?: LoginFileIdentity;
}

/** A read outside Claude Code's locks waits this long for an access dialog. */
export const ITEM_READ_TIMEOUT_MS = 60_000;

const HEX = /^(?:[0-9a-fA-F]{2})+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `security -w` prints a value with non-ASCII bytes as hex, with nothing saying
 * so. JSON starts with `{`, so text that does not and is all hex is decoded.
 */
function itemOf(output: string): ClaudeCodeItem {
  let text = output.endsWith("\n") ? output.slice(0, -1) : output;
  if (!text.startsWith("{") && HEX.test(text)) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(text, "hex"));
    } catch {
      throw new ClaudeCodeItemReadError("Claude Code's login item is not UTF-8 text.");
    }
  }
  let item: unknown;
  try {
    item = JSON.parse(text);
  } catch {
    throw new ClaudeCodeItemReadError("Claude Code's login item is not JSON.");
  }
  if (!isRecord(item))
    throw new ClaudeCodeItemReadError("Claude Code's login item is not a JSON object.");
  const oauth = item[CLAUDE_CODE_OAUTH_ITEM_KEY];
  return { raw: text, item, oauth: isRecord(oauth) ? oauth : null };
}

/**
 * Claude Code's login item, or null when there is none. Waits at most
 * `timeoutMs`; a `security` still running then is left running.
 */
export async function readClaudeCodeItem(
  grant: ClaudeCodeItemGrant,
  binding: ItemBinding,
  timeoutMs: number
): Promise<ClaudeCodeItem | null> {
  const state = checked(grant, binding);
  if (binding.backend === "credentials-file") {
    loginFileAllowed(state.env, state.realHome);
    const file = join(binding.configDir, ".credentials.json");
    if (!existsSync(file) && !isSymlink(file)) return null;
    const identity = loginFileIdentity(binding);
    let text: string;
    let fd: number | undefined;
    try {
      // Never follow a link swapped in after the check above.
      fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const opened = fstatSync(fd);
      if (opened.dev !== identity.dev || opened.ino !== identity.ino) {
        refuse(`Claude Code's login file ${file} changed while it was opened.`);
      }
      text = readFileSync(fd, "utf8");
      if (!sameLoginFile(loginFileIdentity(binding), identity)) {
        refuse(`Claude Code's login file ${file} changed while it was read.`);
      }
    } catch (err) {
      if (err instanceof ClaudeCodeItemTargetRefusedError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new ClaudeCodeItemReadError(
        `Claude Code's login file could not be read (${(err as NodeJS.ErrnoException).code ?? "error"}).`
      );
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return text.trim() === "" ? null : { ...itemOf(text), file: identity };
  }
  await requireEmptySearchList(grant, state, timeoutMs);
  const args = readArgs(binding, "value");
  const run = await grant.deps.runSecurity(args, timeoutMs, () =>
    recheckTarget(grant, state, args)
  );
  if (run.kind === "waiting") {
    throw new ClaudeCodeItemReadError(
      `The Keychain did not answer within ${Math.round(timeoutMs / 100) / 10} s; an access dialog may be open.`
    );
  }
  // 44: the item is not there.
  if (run.code === 44) return null;
  if (run.code !== 0)
    throw new ClaudeCodeItemReadError(`security exited ${run.code} reading Claude Code's login.`);
  return itemOf(run.stdout);
}

/** Does the binding's item carry a creation date? Only a Keychain item does. */
export function itemHasCreationDate(binding: ItemBinding): boolean {
  return binding.backend !== "credentials-file";
}

/**
 * The Keychain item's creation date (`cdat`), as `security` prints it, or null
 * when there is no item. An update (`add-generic-password -U` over the item)
 * keeps it; an item deleted and created again has another. Read from the
 * item's attributes, never its value, so no access dialog is needed.
 */
export async function readClaudeCodeItemCreated(
  grant: ClaudeCodeItemGrant,
  binding: ItemBinding,
  timeoutMs: number
): Promise<string | null> {
  const state = checked(grant, binding);
  if (!itemHasCreationDate(binding)) {
    refuse("Claude Code's login file has no Keychain creation date.");
  }
  await requireEmptySearchList(grant, state, timeoutMs);
  const args = readArgs(binding, "attributes");
  const run = await grant.deps.runSecurity(args, timeoutMs, () =>
    recheckTarget(grant, state, args)
  );
  if (run.kind === "waiting") {
    throw new ClaudeCodeItemReadError(
      `The Keychain did not answer within ${Math.round(timeoutMs / 100) / 10} s.`
    );
  }
  if (run.code === 44) return null;
  if (run.code !== 0) {
    throw new ClaudeCodeItemReadError(
      `security exited ${run.code} reading the attributes of Claude Code's login item.`
    );
  }
  const dates = run.stdout
    .split("\n")
    .map((line) => /^\s*"cdat"<timedate>=(.*)$/.exec(line)?.[1]?.trim())
    .filter((value): value is string => value !== undefined && value !== "");
  if (dates.length !== 1) {
    throw new ClaudeCodeItemReadError(
      "The creation date of Claude Code's login item was not found."
    );
  }
  return dates[0];
}

/** The tokens of an item's `claudeAiOauth`, when both are non-empty strings. */
export function itemTokens(
  item: ClaudeCodeItem | null
): { access: string; refresh: string } | null {
  const access = item?.oauth?.accessToken;
  const refresh = item?.oauth?.refreshToken;
  return typeof access === "string" && access && typeof refresh === "string" && refresh
    ? { access, refresh }
    : null;
}

/**
 * The first field of `claudeAiOauth` claudish needs that the item lacks, as its path
 * (`claudeAiOauth.refreshToken`), or null when every one is there: the two tokens as non-empty
 * strings and `expiresAt` as a finite number. A check of the data, never of Claude Code's code.
 */
export function missingLoginField(item: ClaudeCodeItem | null): string | null {
  const oauth = item?.oauth;
  if (!oauth) return CLAUDE_CODE_OAUTH_ITEM_KEY;
  for (const name of ["accessToken", "refreshToken"] as const) {
    const value = oauth[name];
    if (typeof value !== "string" || value === "") return `${CLAUDE_CODE_OAUTH_ITEM_KEY}.${name}`;
  }
  if (typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt)) {
    return `${CLAUDE_CODE_OAUTH_ITEM_KEY}.expiresAt`;
  }
  return null;
}

/** The fingerprints of an item's tokens; never the tokens. */
export function itemFingerprints(
  item: ClaudeCodeItem | null
): { access: string; refresh: string } | null {
  const tokens = itemTokens(item);
  return tokens
    ? { access: fingerprintOf(tokens.access), refresh: fingerprintOf(tokens.refresh) }
    : null;
}

// ---------------------------------------------------------------------------
// The size of a write
// ---------------------------------------------------------------------------

/** The longest line `security -i` is given. */
export const ITEM_LINE_LIMIT = MAX_STDIN_LINE;

/** The bytes of the `security -i` line that would store `item` in the binding's item. */
export function itemLineBytes(binding: ItemBinding, item: Record<string, unknown>): number {
  return Buffer.byteLength(writeLine(binding, item), "utf8");
}

/** Written to the debug log before an item is written as an argument. Names no value. */
export const ARGV_WRITE_NOTE =
  "Claude Code's login item exceeds the security -i line limit; writing it as an argument, " +
  "as Claude Code does";

// ---------------------------------------------------------------------------
// Writing the item
// ---------------------------------------------------------------------------

/** The process that can write the item, named before it is given anything. */
export interface ItemWriterIdentity {
  pid: number;
  /** Its start time as `ps -o lstart=` prints it under `LC_ALL=C`, `TZ=UTC`. */
  started: string;
}

export interface ItemWriter {
  writer: ItemWriterIdentity;
  /** Write the item: one `write()` of the whole line, stdin closed only when every byte was taken. */
  send(): Promise<void>;
  /** Close stdin with nothing sent; the writer exits without a write. */
  abandon(): Promise<void>;
  /** The writer's exit code; never killed. */
  exited: Promise<number>;
  /** Let this process end while the writer still runs. */
  detach(): void;
}

/** Run before the writer starts and again right before the line is written. */
function recheckWriteTarget(grant: ClaudeCodeItemGrant, state: GrantState): void {
  const { binding } = grant;
  if (grant.mode !== "write") refuse("This grant may only read Claude Code's login.");
  if (binding.backend === "keychain-file") {
    keychainFileTarget(state.env, binding, state.realHome);
  } else if (binding.backend === "login-keychain") {
    loginKeychainAllowed(state.env, binding, state.realHome);
  } else {
    loginFileAllowed(state.env, state.realHome);
    loginFileIdentity(binding);
  }
}

/**
 * Give `.credentials.json` a new date, so running Claude Code sessions read the
 * Keychain item again. Claude Code keeps MCP logins in that file on macOS, and
 * while the file exists with an unchanged date, a running session keeps signing
 * with the login it holds; without the file it reads the item again after 30 s.
 * Call it after the item changed: a session that looks before the write would
 * remember the new date with the old login.
 *
 * Changes the date only: never creates the file, writes to it or follows a link.
 * A failure is one debug line, because the login itself is already written.
 */
export function announceItemChange(grant: ClaudeCodeItemGrant, binding: ItemBinding): void {
  if (binding.backend === "credentials-file") return;
  let fd: number | undefined;
  try {
    recheckWriteTarget(grant, checked(grant, binding));
    fd = openSync(
      join(binding.configDir, ".credentials.json"),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return;
    futimesSync(fd, stat.atime, new Date());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    log(
      `[claude item] .credentials.json kept its date: ${err instanceof Error ? err.message : err}`
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** One login file, by its own identity and its directory's. */
export interface LoginFileIdentity {
  dev: number;
  ino: number;
  dirDev: number;
  dirIno: number;
}

function sameLoginFile(a: LoginFileIdentity, b: LoginFileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.dirDev === b.dirDev && a.dirIno === b.dirIno;
}

/**
 * The credentials-file backend's login file, as it is now: a regular file with
 * one name, never a symbolic link, and the directory it is in. A link would let
 * a read reach one file while the rename replaces another; a directory replaced
 * since would put another file at the same path.
 */
function loginFileIdentity(binding: ItemBinding): LoginFileIdentity {
  const file = join(binding.configDir, ".credentials.json");
  let stat: ReturnType<typeof lstatSync>;
  let dir: ReturnType<typeof statSync>;
  try {
    dir = statSync(binding.configDir);
    stat = lstatSync(file);
  } catch {
    refuse("Claude Code's login file is gone; claudish only replaces a login that exists.");
  }
  if (!stat.isFile()) refuse(`Claude Code's login file ${file} is not a regular file.`);
  if (stat.nlink !== 1) refuse(`Claude Code's login file ${file} has more than one name.`);
  return { dev: stat.dev, ino: stat.ino, dirDev: dir.dev, dirIno: dir.ino };
}

/** `add-generic-password -U` of `item` into the binding's own item, every argument quoted. */
function writeLine(binding: ItemBinding, item: Record<string, unknown>): string {
  const parts = [
    "add-generic-password",
    "-U",
    "-a",
    quoteForStdin(binding.keychainAccount),
    "-s",
    quoteForStdin(binding.service),
    ...valueArgs(JSON.stringify(item)),
    ...(binding.keychainFile ? [quoteForStdin(binding.keychainFile)] : []),
  ];
  return `${parts.join(" ")}\n`;
}

/**
 * The same `add-generic-password -U` as argv, the value hex-encoded with `-X`:
 * the command Claude Code runs when its line would exceed the stdin limit.
 */
function writeArgv(binding: ItemBinding, item: Record<string, unknown>): string[] {
  return [
    "add-generic-password",
    "-U",
    "-a",
    binding.keychainAccount,
    "-s",
    binding.service,
    "-X",
    Buffer.from(JSON.stringify(item), "utf8").toString("hex"),
    ...(binding.keychainFile ? [binding.keychainFile] : []),
  ];
}

/**
 * Start the process that will write `nextItem` into the binding's item, and
 * give it nothing yet. The caller records {@link ItemWriter.writer} before it
 * calls `send()`, so recovery can always tell whether a write may still land.
 *
 * Keychain backends: `security -i`, the line on stdin, `-U` over the item that
 * exists. A line over {@link ITEM_LINE_LIMIT} is the same `add-generic-password
 * -U` in argv, as Claude Code writes it then: its writer is named as this
 * process, which starts `security` only in `send()`, so the value is in a
 * process table only while `security` runs. The credentials-file backend's
 * writer is this process too: `send()` writes a temporary file and renames it
 * over the login file that `read`, the locked read, reached, and refuses when
 * another file or directory is at its path now.
 */
export async function startItemWriter(
  grant: ClaudeCodeItemGrant,
  binding: ItemBinding,
  nextItem: Record<string, unknown>,
  read?: ClaudeCodeItem,
  opts: { note?: (line: string) => void } = {}
): Promise<ItemWriter> {
  const state = checked(grant, binding);
  // The one line the writer is given, measured as it will be sent.
  const line = Buffer.from(writeLine(binding, nextItem), "utf8");
  recheckWriteTarget(grant, state);
  const { deps } = grant;

  if (binding.backend !== "credentials-file" && line.byteLength > ITEM_LINE_LIMIT) {
    return argvItemWriter(grant, state, binding, nextItem, opts.note ?? log);
  }

  if (binding.backend === "credentials-file") {
    const started = deps.processStart(process.pid);
    if (started === null) {
      throw new ClaudeCodeItemReadError(
        "This process's start time could not be read; nothing was written."
      );
    }
    let finish: (code: number) => void = () => {};
    const exited = new Promise<number>((resolve) => {
      finish = resolve;
    });
    const file = join(binding.configDir, ".credentials.json");
    // The file the locked read reached; the rename replaces only that file.
    const identity = read?.file;
    if (!identity) refuse("Claude Code's login file is written only after a read of it.");
    const unchanged = () => {
      if (!sameLoginFile(loginFileIdentity(binding), identity)) {
        refuse("Claude Code's login file was replaced since it was read; nothing was written.");
      }
    };
    unchanged();
    return {
      writer: { pid: process.pid, started },
      send: async () => {
        recheckWriteTarget(grant, state);
        unchanged();
        atomicWriteFileSync(file, JSON.stringify(nextItem), { mode: 0o600, mkdir: false });
        finish(0);
      },
      abandon: async () => finish(1),
      exited,
      detach: () => {},
    };
  }

  await requireEmptySearchList(grant, state, SEARCH_LIST_TIMEOUT_MS);
  const child = deps.startSecurityWriter(() => recheckWriteTarget(grant, state));
  const started = deps.processStart(child.pid);
  if (started === null) {
    child.closeStdin();
    throw new ClaudeCodeItemReadError(
      "The writer's start time could not be read; it was given nothing and told to exit."
    );
  }
  return {
    writer: { pid: child.pid, started },
    send: async () => {
      try {
        await requireEmptySearchList(grant, state, SEARCH_LIST_TIMEOUT_MS);
        recheckWriteTarget(grant, state);
      } catch (err) {
        child.closeStdin();
        throw err;
      }
      const taken = await child.write(line);
      // A partial line followed by an end of input may still run; leave stdin open.
      if (taken !== line.byteLength) {
        throw new ClaudeCodeItemReadError(
          `The writer took ${taken} of ${line.byteLength} bytes; its stdin was left open.`
        );
      }
      child.closeStdin();
    },
    abandon: async () => child.closeStdin(),
    exited: child.exited.then((code) => {
      announceItemChange(grant, binding);
      return code;
    }),
    detach: () => child.detach(),
  };
}

/** {@link startItemWriter} above the line limit: `security` with the item in argv, started by `send()`. */
async function argvItemWriter(
  grant: ClaudeCodeItemGrant,
  state: GrantState,
  binding: ItemBinding,
  nextItem: Record<string, unknown>,
  note: (line: string) => void
): Promise<ItemWriter> {
  const { deps } = grant;
  await requireEmptySearchList(grant, state, SEARCH_LIST_TIMEOUT_MS);
  const started = deps.processStart(process.pid);
  if (started === null) {
    throw new ClaudeCodeItemReadError(
      "This process's start time could not be read; nothing was written."
    );
  }
  let finish: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let child: ArgvWriterProcess | undefined;
  return {
    writer: { pid: process.pid, started },
    send: async () => {
      try {
        await requireEmptySearchList(grant, state, SEARCH_LIST_TIMEOUT_MS);
        note(ARGV_WRITE_NOTE);
        child = deps.startArgvWriter(writeArgv(binding, nextItem), () =>
          recheckWriteTarget(grant, state)
        );
      } catch (err) {
        finish(1);
        throw err;
      }
      void child.exited.then((code) => {
        announceItemChange(grant, binding);
        finish(code);
      });
    },
    abandon: async () => finish(1),
    exited,
    detach: () => child?.detach(),
  };
}

/**
 * May the writer a journal names still change the item? Stopped when no such
 * process exists, or when the pid now belongs to a process started at another
 * time. A `ps` that fails while the pid exists counts as running.
 */
export function writerRunning(grant: ClaudeCodeItemGrant, writer: ItemWriterIdentity): boolean {
  if (!issued.has(grant)) refuse("Claude Code's login item is reached only through a grant.");
  const { deps } = grant;
  if (!deps.processAlive(writer.pid)) return false;
  const started = deps.processStart(writer.pid);
  if (started === null) return deps.processAlive(writer.pid);
  return started === writer.started;
}

// ---------------------------------------------------------------------------
// Claude Code's locks
// ---------------------------------------------------------------------------

/**
 * How long a switch waits for Claude Code's refresh lock, the first of the three. A session that
 * refreshes its login holds it for about a second; ten seconds covers several sessions in turn.
 */
export const CLAUDE_CODE_FIRST_LOCK_WAIT_MS = 10_000;
/**
 * How long a switch waits for each of the two later locks once it holds the first. Every Claude
 * Code session that sees a new login in the item takes them to save it, one after another, so
 * many sessions open at once keep them busy for seconds. Five seconds each still bounds the waits
 * at 20 s in all, and the first lock, taken before them, stays held well under its 60 s stale
 * time (two later waits and the switch's 7 s hold).
 */
export const CLAUDE_CODE_LATER_LOCK_WAIT_MS = 5_000;

const LOCK_POLL_MS = 50;

export interface ClaudeCodeLockHold {
  /** Ms since all three locks were held: every step under them is timed from there. */
  elapsed(): number;
  /** Leave every lock directory in place on release. */
  leaveLocks(): void;
}

/**
 * Removes the lock directory at `path` when nobody renewed it for `staleMs`, as Claude Code
 * replaces it: its modification time (the file system's wall clock) is older than that. A
 * younger directory, or one that changed since it was judged, is never removed.
 */
function removeStaleLock(path: string, staleMs: number): void {
  let judged: { ino: number; dev: number; mtimeMs: number };
  try {
    judged = lstatSync(path);
  } catch {
    return;
  }
  if (Date.now() - judged.mtimeMs <= staleMs) return;
  try {
    const now = lstatSync(path);
    if (now.ino !== judged.ino || now.dev !== judged.dev || now.mtimeMs !== judged.mtimeMs) return;
    rmdirSync(path);
  } catch {
    // Gone, renewed or not empty: the wait goes on.
  }
}

/**
 * Make `path`, waiting up to `waitMs` while it exists. A directory nobody renewed for `staleMs` is
 * replaced; when another process makes it first, the wait goes on.
 */
async function takeLock(
  deps: ClaudeCodeItemDeps,
  path: string,
  waitMs: number,
  staleMs: number
): Promise<void> {
  const start = deps.now();
  for (;;) {
    try {
      mkdirSync(path);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new ClaudeCodeItemReadError(
          `Claude Code's lock ${path} could not be made (${(err as NodeJS.ErrnoException).code ?? "error"}).`
        );
      }
    }
    removeStaleLock(path, staleMs);
    try {
      mkdirSync(path);
      return;
    } catch {
      // Still there, or another process made it first: wait.
    }
    const left = waitMs - (deps.now() - start);
    if (left <= 0) {
      let age: number | null = null;
      try {
        age = deps.now() - statSync(path).mtimeMs;
      } catch {
        age = null;
      }
      throw new ClaudeCodeLockHeldError(path, age);
    }
    await deps.sleep(Math.min(LOCK_POLL_MS, left));
  }
}

/** One lock directory claudish made, by the identity it had when made. */
export interface LockDirIdentity {
  path: string;
  dev: number;
  ino: number;
  birthtimeMs: number;
}

/** The lock directories one claudish process made, kept until it removed them. */
export interface ClaudeCodeLockRecord {
  pid: number;
  /** The process's start time, as {@link ItemWriterIdentity.started}. */
  started: string;
  configDir: string;
  dirs: LockDirIdentity[];
}

/**
 * Where {@link withClaudeCodeLocks} records the directories it made: one entry
 * per hold, named by its config directory, pid and start time, so a hold for
 * another config directory, or another hold of the same one, never overwrites
 * or clears it.
 */
export interface ClaudeCodeLockLedger {
  /** Every readable record of `configDir`. */
  read(configDir: string): ClaudeCodeLockRecord[];
  /** Write `record`'s own entry. */
  write(record: ClaudeCodeLockRecord): void;
  /** Remove `record`'s own entry, and no other. */
  clear(record: ClaudeCodeLockRecord): void;
}

function isLockRecord(value: unknown): value is ClaudeCodeLockRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.pid === "number" &&
    typeof r.started === "string" &&
    typeof r.configDir === "string" &&
    Array.isArray(r.dirs) &&
    r.dirs.every(
      (d) =>
        typeof d === "object" &&
        d !== null &&
        typeof (d as LockDirIdentity).path === "string" &&
        typeof (d as LockDirIdentity).dev === "number" &&
        typeof (d as LockDirIdentity).ino === "number" &&
        typeof (d as LockDirIdentity).birthtimeMs === "number"
    )
  );
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * A ledger of 0600 files in claudish's directory `dir` (never in Claude Code's
 * directory), one per hold.
 */
export function fileLockLedger(dir: string): ClaudeCodeLockLedger {
  const prefixOf = (configDir: string) => `${shortHash(configDir)}-`;
  const pathOf = (record: ClaudeCodeLockRecord) =>
    join(dir, `${prefixOf(record.configDir)}${record.pid}-${shortHash(record.started)}.json`);
  return {
    read: (configDir) => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return [];
      }
      const records: ClaudeCodeLockRecord[] = [];
      for (const name of names) {
        if (!name.startsWith(prefixOf(configDir)) || !name.endsWith(".json")) continue;
        try {
          const value: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
          if (isLockRecord(value) && value.configDir === configDir) records.push(value);
        } catch {
          // Unreadable or partial: it names no directory that may be removed.
        }
      }
      return records;
    },
    write: (record) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(pathOf(record), JSON.stringify(record), { mode: 0o600 });
    },
    clear: (record) => {
      try {
        unlinkSync(pathOf(record));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    },
  };
}

function identityOf(path: string): LockDirIdentity {
  const stat = lstatSync(path);
  return { path, dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs };
}

/**
 * Remove the lock directories a claudish process that has ended left behind:
 * only a directory that still has the identity recorded when it was made, so a
 * directory Claude Code made since, at the same path, is never touched. Nothing
 * is removed while the recording process runs. A caller first makes sure no
 * writer of the item it recorded can still write.
 */
export function removeLeftLockDirs(
  grant: ClaudeCodeItemGrant,
  binding: ItemBinding,
  ledger: ClaudeCodeLockLedger
): number {
  checked(grant, binding);
  const { deps } = grant;
  const lockPaths = new Set(claudeCodeLockPaths(binding.configDir));
  let removed = 0;
  for (const record of ledger.read(binding.configDir)) {
    if (deps.processAlive(record.pid)) {
      const started = deps.processStart(record.pid);
      if (started === null || started === record.started) continue;
    }
    for (const dir of [...record.dirs].reverse()) {
      if (!lockPaths.has(dir.path)) continue;
      let now: LockDirIdentity;
      try {
        now = identityOf(dir.path);
      } catch {
        continue;
      }
      if (now.dev !== dir.dev || now.ino !== dir.ino || now.birthtimeMs !== dir.birthtimeMs) {
        continue;
      }
      try {
        rmdirSync(dir.path);
        removed += 1;
      } catch {
        // Not empty, or gone: not ours to change.
      }
    }
    ledger.clear(record);
  }
  return removed;
}

function startOfThisProcess(deps: ClaudeCodeItemDeps): string {
  const started = deps.processStart(process.pid);
  if (started === null) {
    throw new ClaudeCodeItemReadError(
      "This process's start time could not be read; Claude Code's locks were not taken."
    );
  }
  return started;
}

/**
 * Run `run` holding Claude Code's three locks, taken in its order: the refresh
 * lock (waiting up to `firstWaitMs`), then the older refresh lock and the write
 * lock (`laterWaitMs` each). A lock nobody renewed for its stale time is
 * replaced. A failed wait releases what was taken, in reverse, and throws
 * {@link ClaudeCodeLockHeldError} naming the lock and its age. On release each
 * directory is removed only while it is still the one this hold made.
 */
export async function withClaudeCodeLocks<T>(
  grant: ClaudeCodeItemGrant,
  binding: ItemBinding,
  opts: { firstWaitMs: number; laterWaitMs: number; ledger?: ClaudeCodeLockLedger },
  run: (hold: ClaudeCodeLockHold) => Promise<T>
): Promise<T> {
  checked(grant, binding);
  const { deps } = grant;
  const { ledger } = opts;
  const paths = claudeCodeLockPaths(binding.configDir);
  const taken: LockDirIdentity[] = [];
  let heldAt = 0;
  let leave = false;
  // This hold's own record, written once its first directory exists and
  // rewritten as each one is taken. A hold that takes nothing writes none, so
  // it cannot replace the record of a hold that left its directories.
  const record: ClaudeCodeLockRecord | null = ledger
    ? {
        pid: process.pid,
        started: startOfThisProcess(deps),
        configDir: binding.configDir,
        dirs: [],
      }
    : null;
  const release = () => {
    if (leave) return;
    for (const made of [...taken].reverse()) {
      try {
        const now = identityOf(made.path);
        // Another writer replaced it at the same path: theirs now.
        if (now.dev !== made.dev || now.ino !== made.ino || now.birthtimeMs !== made.birthtimeMs) {
          continue;
        }
        rmdirSync(made.path);
      } catch {
        // Gone or not empty: it is not ours to change.
      }
    }
    if (ledger && record) ledger.clear(record);
  };
  try {
    for (const [i, path] of paths.entries()) {
      await takeLock(
        deps,
        path,
        i === 0 ? opts.firstWaitMs : opts.laterWaitMs,
        CLAUDE_CODE_LOCK_STALE_MS[i] ?? CLAUDE_CODE_LOCK_STALE_MS[2]
      );
      const made = identityOf(path);
      taken.push(made);
      if (ledger && record) {
        record.dirs.push(made);
        ledger.write(record);
      }
    }
    heldAt = deps.now();
  } catch (err) {
    release();
    throw err;
  }
  try {
    return await run({
      elapsed: () => deps.now() - heldAt,
      leaveLocks: () => {
        leave = true;
      },
    });
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// The item check
// ---------------------------------------------------------------------------

/** Re-read before an account is added or logged in: which login Claude Code is signed in to. */
export async function itemAccount(
  grant: ClaudeCodeItemGrant,
  binding: ItemBinding,
  snapshot: OwnershipSnapshot,
  opts: {
    rows: readonly { id: string; identity: ClaudeAccountKey }[];
    profile?: (accessToken: string) => Promise<ClaudeProfile>;
    timeoutMs?: number;
  }
): Promise<ClaudeAccountKey | null> {
  const item = await readClaudeCodeItem(grant, binding, opts.timeoutMs ?? ITEM_READ_TIMEOUT_MS);
  return accountOfItem(item, snapshot, opts);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The organization the item's `claudeAiOauth` names, when it is a uuid. */
export function itemOrganizationUuid(item: ClaudeCodeItem | null): string | undefined {
  const value = item?.oauth?.organizationUuid;
  return typeof value === "string" && UUID.test(value) ? value : undefined;
}

/**
 * The login the item's own ids name, only when account and organization are both uuids: an
 * account alone would match a row of any of its organizations.
 */
export function itemLoginKey(item: ClaudeCodeItem | null): Required<ClaudeAccountKey> | null {
  const accountUuid = item?.oauth?.accountUuid;
  const organizationUuid = itemOrganizationUuid(item);
  return typeof accountUuid === "string" && UUID.test(accountUuid) && organizationUuid
    ? { accountUuid, organizationUuid }
    : null;
}

/**
 * The login of an item already read (account and organization), so a caller
 * that goes on to use that read's bytes names the login from the same read:
 * the row its access token is bound to, else a profile read with that token,
 * whose organization falls back to the one the item names.
 */
export async function accountOfItem(
  item: ClaudeCodeItem | null,
  snapshot: OwnershipSnapshot,
  opts: {
    rows: readonly { id: string; identity: ClaudeAccountKey }[];
    profile?: (accessToken: string) => Promise<ClaudeProfile>;
    /** Called with the profile when one was read, so the caller can save its display fields. */
    onProfile?: (profile: ClaudeProfile) => void;
    /**
     * Lets a failed profile read fall back to the item's own ids; called when they named the
     * login. Without it a failed read throws: ids are no proof that the login still works.
     */
    itemIds?: () => void;
  }
): Promise<ClaudeAccountKey | null> {
  const tokens = itemTokens(item);
  if (!tokens) return null;
  const access = fingerprintOf(tokens.access);
  for (const row of opts.rows) {
    if (snapshot.accounts[row.id]?.boundAccess === access && row.identity.accountUuid) {
      return claudeKeyOf(row.identity);
    }
  }
  try {
    const profile = await (opts.profile ?? fetchClaudeProfile)(tokens.access);
    opts.onProfile?.(profile);
    const organizationUuid = profile.organizationUuid ?? itemOrganizationUuid(item);
    return {
      accountUuid: profile.accountUuid,
      ...(organizationUuid ? { organizationUuid } : {}),
    };
  } catch (err) {
    const named = opts.itemIds && err instanceof ClaudeProfileError ? itemLoginKey(item) : null;
    if (named) {
      opts.itemIds?.();
      return named;
    }
    if (err instanceof ClaudeProfileError && err.status === 401) {
      throw new ClaudeCodeItemCheckError(
        "Claude Code's login was not accepted: open Claude Code once so it refreshes its login, then retry."
      );
    }
    throw err;
  }
}

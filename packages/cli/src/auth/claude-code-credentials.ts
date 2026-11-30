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
 *    process: every `security` call names the file, and its `(dev, ino)` is
 *    checked again before each call.
 * 2. `CLAUDISH_DISABLE_KEYCHAIN=1`: `<CLAUDE_CONFIG_DIR>/.credentials.json`. No
 *    `security` call at all.
 * 3. The login keychain, only when `HOME` is the account database's home and no
 *    test marker is set, checked again before every `security` call.
 *
 * A read is never killed: `security` may be showing the access dialog, and a
 * `security` killed mid-transaction once restarted `securityd` for the whole
 * machine (`ai-docs/architecture/keychain.md`). A caller stops waiting instead.
 *
 * The locks are plain directories, as Claude Code makes them. claudish waits
 * for one that exists and never takes it over; it removes only a directory it
 * has just made, and only within {@link LOCK_RELEASE_WINDOW_MS} of the first,
 * because Claude Code replaces a lock nobody renews (15 s for the write lock).
 */

import { lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { MAX_STDIN_LINE, quoteForStdin, valueArgs } from "../providers/keychain.js";
import type { OwnershipSnapshot } from "./accounts/claude-ownership.js";
import { fingerprintOf } from "./accounts/token-store.js";
import {
  CLAUDE_CODE_OAUTH_ITEM_KEY,
  type ItemBinding,
  claudeCodeConfigDir,
  claudeCodeItemBackend,
  claudeCodeItemBinding,
  claudeCodeLockPaths,
  claudeCodeSecureStorageServices,
} from "./claude-code-facts.js";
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
}

const SECURITY_BIN = "/usr/bin/security";

/** The account database's home: `/usr/bin/id -P` on macOS, `getent passwd` elsewhere. */
function accountDatabaseHome(platform: NodeJS.Platform): string | null {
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
    super(
      `Claude Code's lock ${path} is taken` +
        (ageMs === null ? "" : ` (made ${Math.max(0, Math.round(ageMs / 1000))} s ago)`) +
        "; Claude Code is changing its login. Run the command again in a minute."
    );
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
  keychainFile?: { dev: number; ino: number };
}

/** Every grant this process made, with what its checks rest on. */
const issued = new WeakMap<ClaudeCodeItemGrant, GrantState>();

/** Set (even empty) means a test drives this process; it never reaches the login keychain. */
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
function bindingProblem(env: NodeJS.ProcessEnv, cwd: string): string {
  if (env.CLAUDE_CONFIG_DIR === "") return "CLAUDE_CONFIG_DIR is set but empty";
  if (claudeCodeSecureStorageServices("-credentials", env, cwd).length !== 1) {
    return "the Keychain service Claude Code uses for this CLAUDE_CONFIG_DIR is not certain";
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

/** The keychain-file backend's conditions; the file's `(dev, ino)` when they hold. */
function keychainFileTarget(
  env: NodeJS.ProcessEnv,
  binding: ItemBinding,
  realHome: string
): { dev: number; ino: number } {
  const file = env.CLAUDISH_KEYCHAIN_FILE ?? "";
  const named = "CLAUDISH_KEYCHAIN_FILE";
  if (!isAbsolute(file)) refuse(`${named} must be an absolute path to an existing keychain file.`);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch {
    return refuse(`${named} (${file}) does not exist.`);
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
  return { dev: stat.dev, ino: stat.ino };
}

/** The login keychain's conditions: the real home, no test marker, no file login beside it. */
function loginKeychainAllowed(
  env: NodeJS.ProcessEnv,
  binding: ItemBinding,
  realHome: string
): void {
  if (!env.HOME) refuse("HOME is not set, so the login keychain is not touched.");
  const home = realOrNull(env.HOME);
  if (home === null || home !== (realOrNull(realHome) ?? realHome)) {
    refuse(
      `HOME (${env.HOME}) is not this user's home directory (${realHome}), so the login keychain is not touched.`
    );
  }
  const marker = markerOf(env);
  if (marker) refuse(`${marker} is set: a test never touches the login keychain.`);
  const file = join(binding.configDir, ".credentials.json");
  let present = false;
  try {
    lstatSync(file);
    present = true;
  } catch {
    present = false;
  }
  if (present) {
    refuse(
      `${file} exists: Claude Code may be keeping its login in that file, and the Keychain copy may be stale.`
    );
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
  const deps = given ?? realClaudeCodeItemDeps(env);
  const backend = claudeCodeItemBackend(env, deps.platform);
  if (backend === null) {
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
    refuse(`Claude Code's login item is not one certain item: ${bindingProblem(env, cwd)}.`);
  if (
    [binding.service, binding.keychainAccount, binding.configDir, binding.keychainFile ?? ""].some(
      (value) => CONTROL.test(value)
    )
  ) {
    refuse("A path or name of Claude Code's login holds a control character.");
  }
  const state: GrantState = { env: { ...env }, realHome };
  if (backend === "keychain-file") {
    state.keychainFile = keychainFileTarget(env, binding, realHome);
  } else if (backend === "credentials-file") {
    if (!scratchConfigDir(env, binding, realHome)) refuse(ITEM_UNAVAILABLE);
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

/** Run before every `security` call: the target is still the one the grant allowed. */
function recheckTarget(
  grant: ClaudeCodeItemGrant,
  state: GrantState,
  args: readonly string[]
): void {
  const { binding } = grant;
  const expected = [
    "find-generic-password",
    "-a",
    binding.keychainAccount,
    "-w",
    "-s",
    binding.service,
  ];
  if (binding.backend === "keychain-file") expected.push(binding.keychainFile ?? "");
  if (args.length !== expected.length || args.some((arg, i) => arg !== expected[i])) {
    refuse("Only a read of Claude Code's own login item is allowed here.");
  }
  if (binding.backend === "keychain-file") {
    let stat: ReturnType<typeof statSync> | undefined;
    try {
      stat = statSync(binding.keychainFile ?? "");
    } catch {
      stat = undefined;
    }
    if (stat === undefined) refuse("CLAUDISH_KEYCHAIN_FILE is gone.");
    if (stat.dev !== state.keychainFile?.dev || stat.ino !== state.keychainFile?.ino) {
      refuse("CLAUDISH_KEYCHAIN_FILE is no longer the file the grant was made for.");
    }
    return;
  }
  if (binding.backend === "login-keychain")
    loginKeychainAllowed(state.env, binding, state.realHome);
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
    let text: string;
    try {
      text = readFileSync(join(binding.configDir, ".credentials.json"), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new ClaudeCodeItemReadError(
        `Claude Code's login file could not be read (${(err as NodeJS.ErrnoException).code ?? "error"}).`
      );
    }
    return text.trim() === "" ? null : itemOf(text);
  }
  const args = [
    "find-generic-password",
    "-a",
    binding.keychainAccount,
    "-w",
    "-s",
    binding.service,
  ];
  if (binding.backend === "keychain-file") args.push(binding.keychainFile ?? "");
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
  return Buffer.byteLength(`${parts.join(" ")}\n`, "utf8");
}

// ---------------------------------------------------------------------------
// Claude Code's locks
// ---------------------------------------------------------------------------

/** A lock directory is removed only this soon after the first was taken; later it may be another's. */
export const LOCK_RELEASE_WINDOW_MS = 10_000;

const LOCK_POLL_MS = 50;

export interface ClaudeCodeLockHold {
  /** Ms since the first lock was taken. */
  elapsed(): number;
  /** Leave every lock directory in place on release. */
  leaveLocks(): void;
}

/** Make `path`, waiting up to `waitMs` while it exists; never take an existing one over. */
async function takeLock(deps: ClaudeCodeItemDeps, path: string, waitMs: number): Promise<void> {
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
    const left = waitMs - (deps.now() - start);
    if (left <= 0) {
      let age: number | null = null;
      try {
        age = Date.now() - statSync(path).mtimeMs;
      } catch {
        age = null;
      }
      throw new ClaudeCodeLockHeldError(path, age);
    }
    await deps.sleep(Math.min(LOCK_POLL_MS, left));
  }
}

/**
 * Run `run` holding Claude Code's three locks, taken in its order: the refresh
 * lock (waiting up to `firstWaitMs`), then the older refresh lock and the write
 * lock (`laterWaitMs` each). A failed wait releases what was taken, in reverse,
 * and throws {@link ClaudeCodeLockHeldError} naming the lock and its age.
 */
export async function withClaudeCodeLocks<T>(
  grant: ClaudeCodeItemGrant,
  binding: ItemBinding,
  opts: { firstWaitMs: number; laterWaitMs: number },
  run: (hold: ClaudeCodeLockHold) => Promise<T>
): Promise<T> {
  checked(grant, binding);
  const { deps } = grant;
  const paths = claudeCodeLockPaths(binding.configDir);
  const taken: string[] = [];
  let firstAt = 0;
  let leave = false;
  const release = () => {
    if (leave || deps.now() - firstAt > LOCK_RELEASE_WINDOW_MS) return;
    for (const path of [...taken].reverse()) {
      try {
        rmdirSync(path);
      } catch {
        // Gone or not empty: it is not ours to change.
      }
    }
  };
  try {
    for (const [i, path] of paths.entries()) {
      await takeLock(deps, path, i === 0 ? opts.firstWaitMs : opts.laterWaitMs);
      taken.push(path);
      if (i === 0) firstAt = deps.now();
    }
  } catch (err) {
    release();
    throw err;
  }
  try {
    return await run({
      elapsed: () => deps.now() - firstAt,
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

/** Re-read before an account is added or logged in: which account Claude Code is signed in to. */
export async function itemAccount(
  grant: ClaudeCodeItemGrant,
  binding: ItemBinding,
  snapshot: OwnershipSnapshot,
  opts: {
    rows: readonly { id: string; identity: { accountUuid?: string } }[];
    profile?: (accessToken: string) => Promise<ClaudeProfile>;
    timeoutMs?: number;
  }
): Promise<string | null> {
  const item = await readClaudeCodeItem(grant, binding, opts.timeoutMs ?? ITEM_READ_TIMEOUT_MS);
  const tokens = itemTokens(item);
  if (!tokens) return null;
  const access = fingerprintOf(tokens.access);
  for (const row of opts.rows) {
    if (snapshot.accounts[row.id]?.boundAccess === access && row.identity.accountUuid) {
      return row.identity.accountUuid;
    }
  }
  try {
    return (await (opts.profile ?? fetchClaudeProfile)(tokens.access)).accountUuid;
  } catch (err) {
    if (err instanceof ClaudeProfileError && err.status === 401) {
      throw new ClaudeCodeItemCheckError(
        "Claude Code's login was not accepted: open Claude Code once so it refreshes its login, then retry."
      );
    }
    throw err;
  }
}

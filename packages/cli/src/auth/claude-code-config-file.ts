/**
 * Claude Code's global config file (`claudeCodeGlobalConfigPath`): reading the
 * account it names (`oauthAccount`), and replacing that one key the way Claude
 * Code's own config writer does.
 *
 * Claude Code shows the account of `oauthAccount` (`claude auth status`'s
 * `email`, `orgId`, `orgName`, and `/status`), and sends its
 * `organizationUuid` with cloud-session requests. A switch that changes only
 * the login item leaves the old account there.
 *
 * The write follows Claude Code 2.1.333's `saveGlobalConfig`: under the lock
 * directory `<file>.lock` (proper-lockfile, abandoned after 10 s without an
 * mtime change), the file is read again and rewritten whole through a temp
 * file and a rename, mode 0600. Only the byte span of the top-level
 * `oauthAccount` value changes; every other byte stays as it was. A file that
 * does not parse is copied aside, never overwritten unread.
 *
 * A second writer, `addClaudeCodeApprovedAccountMoves`, adds keys to the
 * top-level `approvedAccountMoves` object under the same lock and the same
 * rules, and touches nothing else.
 */

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteFileSync } from "./accounts/atomic-write.js";

/** proper-lockfile's default: a lock directory not touched for this long is abandoned. */
export const CLAUDE_CODE_CONFIG_LOCK_STALE_MS = 10_000;

export type ConfigAccountBlock = Record<string, unknown>;

export type ClaudeCodeConfigRead =
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "ok"; raw: string; account: ConfigAccountBlock | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The file as Claude Code would find it: its account, or why there is none. */
export function readClaudeCodeConfig(path: string): ClaudeCodeConfigRead {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "unreadable" };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { kind: "unreadable" };
  }
  if (!isRecord(doc)) return { kind: "unreadable" };
  return { kind: "ok", raw, account: isRecord(doc.oauthAccount) ? doc.oauthAccount : null };
}

/** The account a block names, by the three ids `claude auth status` reports. */
export function configAccountIds(block: ConfigAccountBlock | null | undefined): {
  accountUuid?: string;
  emailAddress?: string;
  organizationUuid?: string;
} {
  if (!block) return {};
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const accountUuid = text(block.accountUuid);
  const emailAddress = text(block.emailAddress);
  const organizationUuid = text(block.organizationUuid);
  return {
    ...(accountUuid ? { accountUuid } : {}),
    ...(emailAddress ? { emailAddress } : {}),
    ...(organizationUuid ? { organizationUuid } : {}),
  };
}

// ---------------------------------------------------------------------------
// Splicing one key: pure
// ---------------------------------------------------------------------------

/** The index just past the JSON string that starts at `i` (a `"`). */
function stringEnd(raw: string, i: number): number {
  let j = i + 1;
  while (j < raw.length) {
    const c = raw[j];
    if (c === "\\") j += 2;
    else if (c === '"') return j + 1;
    else j++;
  }
  throw new Error("unterminated string");
}

function skipSpace(raw: string, i: number): number {
  let j = i;
  while (j < raw.length && /\s/.test(raw[j])) j++;
  return j;
}

/** The index just past the JSON value that starts at `i`. */
function valueEnd(raw: string, i: number): number {
  const c = raw[i];
  if (c === '"') return stringEnd(raw, i);
  if (c === "{" || c === "[") {
    let depth = 0;
    let j = i;
    while (j < raw.length) {
      const d = raw[j];
      if (d === '"') {
        j = stringEnd(raw, j);
        continue;
      }
      if (d === "{" || d === "[") depth++;
      else if (d === "}" || d === "]") {
        depth--;
        if (depth === 0) return j + 1;
      }
      j++;
    }
    throw new Error("unterminated value");
  }
  let j = i;
  while (j < raw.length && !/[\s,}\]]/.test(raw[j])) j++;
  return j;
}

/**
 * `raw` with its top-level `oauthAccount` value replaced by `block`, every
 * other byte unchanged; the key is added last when the object has none. The
 * value is written at the object's own indent. Throws when `raw` is not a JSON
 * object.
 */
export function spliceOauthAccount(raw: string, block: ConfigAccountBlock): string {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("the config is not a JSON object");
  const start = skipSpace(raw, 0);
  let i = skipSpace(raw, start + 1);
  let keyIndent = "  ";
  let lastValueEnd = -1;
  let span: { from: number; to: number } | null = null;
  while (i < raw.length && raw[i] !== "}") {
    const keyEnd = stringEnd(raw, i);
    const lineStart = raw.lastIndexOf("\n", i) + 1;
    const lead = raw.slice(lineStart, i);
    if (/^[ \t]*$/.test(lead)) keyIndent = lead;
    const key = JSON.parse(raw.slice(i, keyEnd)) as string;
    const colon = skipSpace(raw, keyEnd);
    const from = skipSpace(raw, colon + 1);
    const to = valueEnd(raw, from);
    if (key === "oauthAccount") span = { from, to };
    lastValueEnd = to;
    i = skipSpace(raw, to);
    if (raw[i] === ",") i = skipSpace(raw, i + 1);
  }
  const multiline = raw.slice(start, i).includes("\n");
  const value = multiline
    ? JSON.stringify(block, null, 2).replace(/\n/g, `\n${keyIndent}`)
    : JSON.stringify(block);
  if (span) return raw.slice(0, span.from) + value + raw.slice(span.to);
  const entry = `"oauthAccount": ${value}`;
  if (lastValueEnd === -1) {
    return multiline || raw.trim() === "{}"
      ? `${raw.slice(0, start + 1)}\n${keyIndent}${entry}\n${raw.slice(i)}`
      : `${raw.slice(0, start + 1)}${entry}${raw.slice(i)}`;
  }
  const sep = multiline ? `,\n${keyIndent}` : ", ";
  return raw.slice(0, lastValueEnd) + sep + entry + raw.slice(lastValueEnd);
}

// ---------------------------------------------------------------------------
// The lock and the write
// ---------------------------------------------------------------------------

/** Claude Code's config lock stayed taken past the wait. */
export class ClaudeCodeConfigLockHeldError extends Error {
  constructor() {
    super("Claude Code is saving its settings file right now.");
    this.name = "ClaudeCodeConfigLockHeldError";
  }
}

/** `<file>.lock` exists and is not a directory: not a lock any writer of this file takes. */
export class ClaudeCodeConfigLockInvalidError extends Error {
  constructor(readonly lockPath: string) {
    super(`${lockPath} is not a lock directory; nothing was written.`);
    this.name = "ClaudeCodeConfigLockInvalidError";
  }
}

/**
 * The file changed after it was read under the lock (Claude Code's save without the lock, after
 * "Failed to save config with lock"): nothing is renamed over it.
 */
export class ClaudeCodeConfigChangedError extends Error {
  constructor() {
    super("Claude Code's settings file changed while it was being written; nothing was written.");
    this.name = "ClaudeCodeConfigChangedError";
  }
}

/** The file exists but could not be read: nothing is written over it. */
export class ClaudeCodeConfigReadError extends Error {
  constructor(readonly code: string) {
    super(`Claude Code's settings file could not be read (${code}); nothing was written.`);
    this.name = "ClaudeCodeConfigReadError";
  }
}

/**
 * The approvals were withdrawn under the lock or before the rename (automatic switching turned
 * off, the accounts changed): nothing is written.
 */
export class ClaudeCodeApprovalsWithdrawnError extends Error {
  constructor() {
    super("the accounts or the follow setting changed; nothing was written.");
    this.name = "ClaudeCodeApprovalsWithdrawnError";
  }
}

/** The caller's deadline passed: no lock is taken and nothing is written after it. */
export class ClaudeCodeConfigWriteAbortedError extends Error {
  constructor() {
    super("the write was abandoned at its deadline; nothing was written.");
    this.name = "ClaudeCodeConfigWriteAbortedError";
  }
}

/** What the lock loop reads of `<file>.lock`; device, inode and mtime identify one lock folder. */
export interface LockStat {
  isDirectory(): boolean;
  mtimeMs: number;
  ino?: number;
  dev?: number;
}

export interface ConfigWriteDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Test seam: the lock path's stat (`lstatSync` by default). */
  statLock?: (path: string) => LockStat;
  /** Test seam: runs right after the one read of the file under the lock. */
  afterRead?: () => void;
  /** Test seam: runs right before the bytes are compared with the read under the lock. */
  beforeCompare?: () => void;
  /** Test seam: runs right after the file is read again for that compare. */
  afterReread?: () => void;
  /** Once aborted, no lock is taken, the wait ends, and nothing is written. */
  signal?: AbortSignal;
  /**
   * The caller's deadline (by `now`): checked like the abort, the last time right before the
   * rename. Synchronous work can outlast a timer, so the clock is read, not only the signal.
   */
  deadlineAt?: number;
}

function throwIfAborted(deps: ConfigWriteDeps): void {
  if (deps.signal?.aborted) throw new ClaudeCodeConfigWriteAbortedError();
  if (deps.deadlineAt !== undefined && (deps.now ?? Date.now)() >= deps.deadlineAt) {
    throw new ClaudeCodeConfigWriteAbortedError();
  }
}

/** One lock folder: a folder made again at the same path differs in inode or mtime. */
function sameLock(a: LockStat | undefined, b: LockStat | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeMs === b.mtimeMs
  );
}

function statOrUndefined(statLock: (path: string) => LockStat, path: string): LockStat | undefined {
  try {
    return statLock(path);
  } catch {
    return undefined;
  }
}

/** A taken lock: released only while `<file>.lock` is still the folder this took. */
interface HeldLock {
  release(): void;
}

/**
 * Take `<file>.lock` as proper-lockfile does: `mkdir`. A lock abandoned past the stale time is
 * removed only while it is still the folder judged stale (device, inode, mtime looked at again
 * right before the `rmdir`), so a live lock another writer made meanwhile is left alone. Every
 * round checks the deadline and the caller's abort, and sleeps when it took nothing (a failed
 * removal included); a lock path that is not a directory is refused at once.
 */
async function takeConfigLock(
  lockPath: string,
  waitMs: number,
  deps: ConfigWriteDeps
): Promise<HeldLock> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const statLock = deps.statLock ?? lstatSync;
  const until = now() + waitMs;
  for (;;) {
    throwIfAborted(deps);
    try {
      mkdirSync(lockPath);
      // Looked at twice. A lock whose identity stays unknown is never removed by path: it is left
      // for stale recovery, by Claude Code or the next writer.
      const mine = statOrUndefined(statLock, lockPath) ?? statOrUndefined(statLock, lockPath);
      return {
        release: () => {
          if (!sameLock(statOrUndefined(statLock, lockPath), mine)) return;
          try {
            rmdirSync(lockPath);
          } catch {
            // Removed or changed by another writer.
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const judged = statOrUndefined(statLock, lockPath);
    if (judged && !judged.isDirectory()) throw new ClaudeCodeConfigLockInvalidError(lockPath);
    if (judged && Date.now() - judged.mtimeMs > CLAUDE_CODE_CONFIG_LOCK_STALE_MS) {
      // Removed only while it is the folder judged: one made again since is another writer's.
      if (sameLock(statOrUndefined(statLock, lockPath), judged)) {
        try {
          rmdirSync(lockPath);
          continue;
        } catch {
          // Not empty, or removed or retaken by another writer: wait a round.
        }
      }
    }
    if (now() >= until) throw new ClaudeCodeConfigLockHeldError();
    await sleep(Math.max(1, Math.min(25, until - now())));
  }
}

/** The one read of the file under the lock: its bytes, missing, or a read that failed. */
type RawRead =
  | { kind: "missing" }
  | { kind: "error"; code: string }
  | { kind: "bytes"; raw: Buffer };

function readRaw(target: string): RawRead {
  try {
    return { kind: "bytes", raw: readFileSync(target) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "unknown";
    return code === "ENOENT" ? { kind: "missing" } : { kind: "error", code };
  }
}

/** The document the bytes hold, or null when they are not a JSON object. */
function parseObject(raw: Buffer): { text: string; doc: Record<string, unknown> } | null {
  const text = raw.toString("utf8");
  try {
    const doc: unknown = JSON.parse(text);
    return isRecord(doc) ? { text, doc } : null;
  } catch {
    return null;
  }
}

/**
 * Before the rename: the file still holds exactly the bytes of the one read under the lock (`null`:
 * it did not exist). Claude Code's save without the lock re-reads and writes outside our lock, so
 * a change here means our rename would erase it.
 */
function requireUnchanged(target: string, read: Buffer | null, deps: ConfigWriteDeps): void {
  deps.beforeCompare?.();
  const now = readRaw(target);
  deps.afterReread?.();
  if (now.kind === "error") throw new ClaudeCodeConfigChangedError();
  if (read === null ? now.kind !== "missing" : now.kind !== "bytes" || !now.raw.equals(read)) {
    throw new ClaudeCodeConfigChangedError();
  }
  // After the last read: a read that crossed the deadline publishes nothing.
  throwIfAborted(deps);
}

/** The bytes read, copied aside at mode 0600 (from the read, not the file read again). */
function copyAside(target: string, raw: Buffer, deps: ConfigWriteDeps): string {
  const copy = `${target}.unreadable-${(deps.now ?? Date.now)()}`;
  writeFileSync(copy, raw, { mode: 0o600, flag: "wx" });
  chmodSync(copy, 0o600);
  return copy;
}

/** The file a write lands in: a symbolic link's target, as Claude Code writes through it. */
function writeTarget(path: string): string {
  try {
    return lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
  } catch {
    return path;
  }
}

export interface ConfigWriteResult {
  /** Where an unreadable file was copied before it was replaced. */
  salvagedTo?: string;
}

/**
 * Replace the file's `oauthAccount` with `block`, under Claude Code's config
 * lock, waited for at most `waitMs`. A missing file is created holding only
 * the block; an unreadable one is copied aside (mode 0600) and replaced the
 * same way. Throws {@link ClaudeCodeConfigLockHeldError} when the lock stays
 * taken.
 */
export async function writeClaudeCodeOauthAccount(
  path: string,
  block: ConfigAccountBlock,
  waitMs: number,
  deps: ConfigWriteDeps = {}
): Promise<ConfigWriteResult> {
  const lock = await takeConfigLock(`${path}.lock`, waitMs, deps);
  try {
    const target = writeTarget(path);
    // One read: the parse, the copy aside and the compare before the rename all use these bytes.
    const read = readRaw(target);
    deps.afterRead?.();
    if (read.kind === "error") throw new ClaudeCodeConfigReadError(read.code);
    const result: ConfigWriteResult = {};
    let next: string;
    const parsed = read.kind === "bytes" ? parseObject(read.raw) : null;
    if (parsed) {
      next = spliceOauthAccount(parsed.text, block);
    } else {
      if (read.kind === "bytes") result.salvagedTo = copyAside(target, read.raw, deps);
      next = `${JSON.stringify({ oauthAccount: block }, null, 2)}\n`;
    }
    atomicWriteFileSync(target, next, {
      mode: 0o600,
      beforePublish: () => requireUnchanged(target, read.kind === "bytes" ? read.raw : null, deps),
    });
    return result;
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// Approved account moves: the second writer, adding keys only
// ---------------------------------------------------------------------------

/** The file does not parse; it was copied aside and left as it was. */
export class ClaudeCodeConfigUnreadableError extends Error {
  constructor(readonly copiedTo: string) {
    super(
      `Claude Code's settings file does not parse; nothing was written (a copy is at ${copiedTo}).`
    );
    this.name = "ClaudeCodeConfigUnreadableError";
  }
}

/** The file is missing: Claude Code has not written its settings yet. */
export class ClaudeCodeConfigMissingError extends Error {
  constructor() {
    super("Claude Code's settings file does not exist yet; start Claude Code once, then approve.");
    this.name = "ClaudeCodeConfigMissingError";
  }
}

/** The approved moves the file holds (`approvedAccountMoves`), {} when it holds none or cannot be read. */
export function readApprovedAccountMoves(path: string): Record<string, unknown> {
  try {
    const doc: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(doc) || !isRecord(doc.approvedAccountMoves)) return {};
    return doc.approvedAccountMoves;
  } catch {
    return {};
  }
}

/** A JSON object's entries as spans, from its `{` at `open`, and the index of its `}`. */
function objectEntries(
  raw: string,
  open: number
): {
  entries: { key: string; keyAt: number; lead: string; from: number; to: number }[];
  close: number;
} {
  const entries: { key: string; keyAt: number; lead: string; from: number; to: number }[] = [];
  let i = skipSpace(raw, open + 1);
  while (i < raw.length && raw[i] !== "}") {
    const keyEnd = stringEnd(raw, i);
    const lineStart = raw.lastIndexOf("\n", i) + 1;
    const lead = raw.slice(lineStart, i);
    const key = JSON.parse(raw.slice(i, keyEnd)) as string;
    const colon = skipSpace(raw, keyEnd);
    const from = skipSpace(raw, colon + 1);
    const to = valueEnd(raw, from);
    entries.push({ key, keyAt: i, lead, from, to });
    i = skipSpace(raw, to);
    if (raw[i] === ",") i = skipSpace(raw, i + 1);
  }
  return { entries, close: i };
}

/**
 * `raw` with `keys` added to its top-level `approvedAccountMoves` object as `"<key>": true`, every
 * other byte unchanged: inserted after the object's last entry at that entry's indent, or the
 * object added last when the file has none. No existing key is touched. Throws when `raw` is not
 * a JSON object or `approvedAccountMoves` is not an object.
 */
export function spliceApprovedAccountMoves(raw: string, keys: readonly string[]): string {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("the config is not a JSON object");
  if (keys.length === 0) return raw;
  const start = skipSpace(raw, 0);
  const top = objectEntries(raw, start);
  const multiline = raw.slice(start, top.close).includes("\n");
  const keyIndent = top.entries.find((e) => /^[ \t]*$/.test(e.lead))?.lead ?? "  ";
  const existing = top.entries.find((e) => e.key === "approvedAccountMoves");
  if (existing) {
    if (raw[existing.from] !== "{") throw new Error("approvedAccountMoves is not an object");
    const inner = objectEntries(raw, existing.from);
    const innerMultiline = raw.slice(existing.from, inner.close).includes("\n");
    const last = inner.entries[inner.entries.length - 1];
    if (last) {
      const indent = /^[ \t]*$/.test(last.lead) ? last.lead : `${keyIndent}  `;
      const add = keys
        .map((k) => (innerMultiline ? `,\n${indent}` : ", ") + `${JSON.stringify(k)}: true`)
        .join("");
      return raw.slice(0, last.to) + add + raw.slice(last.to);
    }
    // An empty object: the entries go right after its `{`, and the whitespace already inside it
    // stays as it was, before the `}`.
    const add = innerMultiline
      ? keys.map((k) => `\n${keyIndent}  ${JSON.stringify(k)}: true`).join(",")
      : keys.map((k) => `${JSON.stringify(k)}: true`).join(", ");
    return raw.slice(0, existing.from + 1) + add + raw.slice(existing.from + 1);
  }
  const value = multiline
    ? `{\n${keys.map((k) => `${keyIndent}  ${JSON.stringify(k)}: true`).join(",\n")}\n${keyIndent}}`
    : `{${keys.map((k) => `${JSON.stringify(k)}: true`).join(", ")}}`;
  const entry = `"approvedAccountMoves": ${value}`;
  const lastTop = top.entries[top.entries.length - 1];
  if (!lastTop) {
    // An empty object: the entry right after its `{`, the whitespace already inside it kept.
    return multiline
      ? `${raw.slice(0, start + 1)}\n${keyIndent}${entry}${raw.slice(start + 1)}`
      : `${raw.slice(0, start + 1)}${entry}${raw.slice(start + 1)}`;
  }
  const sep = multiline ? `,\n${keyIndent}` : ", ";
  return raw.slice(0, lastTop.to) + sep + entry + raw.slice(lastTop.to);
}

/**
 * What to add, decided from the approvals the file holds: the keys themselves, or a proposer run
 * under the lock (and again right before the rename) that answers null once the approvals no
 * longer hold (automatic switching off, the accounts changed).
 */
export type ApprovalProposal =
  | readonly string[]
  | ((held: Readonly<Record<string, unknown>>) => readonly string[] | null);

/**
 * Add the proposed keys to the file's `approvedAccountMoves` (each `true`), under Claude Code's
 * config lock (`<file>.lock`, waited for at most `waitMs`), the file read once under it and
 * rewritten whole through a temp file and a rename, every other byte kept. The keys are decided
 * under the lock from what the file holds, and decided again right before the rename: a different
 * answer is {@link ClaudeCodeApprovalsWithdrawnError} and nothing is written. Only keys the object
 * does not hold are added; none is ever removed or changed. A missing file is refused
 * ({@link ClaudeCodeConfigMissingError}); one that does not parse is copied aside and refused
 * ({@link ClaudeCodeConfigUnreadableError}), never replaced. Throws
 * {@link ClaudeCodeConfigLockHeldError} when the lock stays taken. Holds no credential lock, so
 * it takes only this one. Returns the keys it added.
 */
export async function addClaudeCodeApprovedAccountMoves(
  path: string,
  proposal: ApprovalProposal,
  waitMs: number,
  deps: ConfigWriteDeps = {}
): Promise<{ added: string[] }> {
  throwIfAborted(deps);
  const propose = typeof proposal === "function" ? proposal : () => proposal;
  const lock = await takeConfigLock(`${path}.lock`, waitMs, deps);
  try {
    const target = writeTarget(path);
    const read = readRaw(target);
    deps.afterRead?.();
    if (read.kind === "missing") throw new ClaudeCodeConfigMissingError();
    if (read.kind === "error") throw new ClaudeCodeConfigReadError(read.code);
    const parsed = parseObject(read.raw);
    if (!parsed) throw new ClaudeCodeConfigUnreadableError(copyAside(target, read.raw, deps));
    const { text, doc } = parsed;
    const held = isRecord(doc.approvedAccountMoves) ? doc.approvedAccountMoves : {};
    const decide = (): string[] | null => {
      const keys = propose(held);
      return keys === null ? null : [...new Set(keys)].filter((k) => !(k in held));
    };
    const added = decide();
    if (added === null) throw new ClaudeCodeApprovalsWithdrawnError();
    if (added.length === 0) return { added };
    const next = spliceApprovedAccountMoves(text, added);
    if (!spliceAddsOnly(doc, held, added, next)) {
      throw new Error("the approved moves could not be added without changing other settings");
    }
    throwIfAborted(deps);
    atomicWriteFileSync(target, next, {
      mode: 0o600,
      beforePublish: () => {
        // The approvals decided again first; the config file's compare is the last read before
        // the rename, so a save made while the account list was read is never renamed over.
        const again = decide();
        if (again === null || again.join("\n") !== added.join("\n")) {
          throw new ClaudeCodeApprovalsWithdrawnError();
        }
        requireUnchanged(target, read.raw, deps);
      },
    });
    return { added };
  } finally {
    lock.release();
  }
}

/**
 * `next` parses to `doc` with exactly `added` set to `true` in `approvedAccountMoves` and every
 * other value equal: the check that the byte splice changed nothing else (a duplicate key, say).
 */
function spliceAddsOnly(
  doc: Record<string, unknown>,
  held: Record<string, unknown>,
  added: readonly string[],
  next: string
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(next);
  } catch {
    return false;
  }
  const expected: Record<string, unknown> = {
    ...doc,
    approvedAccountMoves: { ...held, ...Object.fromEntries(added.map((k) => [k, true])) },
  };
  return isDeepStrictEqual(parsed, expected);
}

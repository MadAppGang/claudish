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
 */

import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
} from "node:fs";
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

export interface ConfigWriteDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Take `<file>.lock` as proper-lockfile does: `mkdir`, an abandoned one removed. */
async function takeConfigLock(lockPath: string, waitMs: number, deps: ConfigWriteDeps) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const until = now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lockPath);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > CLAUDE_CODE_CONFIG_LOCK_STALE_MS) {
        rmdirSync(lockPath);
        continue;
      }
    } catch {
      continue;
    }
    if (now() >= until) throw new ClaudeCodeConfigLockHeldError();
    await sleep(Math.max(1, Math.min(25, until - now())));
  }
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
  const lockPath = `${path}.lock`;
  await takeConfigLock(lockPath, waitMs, deps);
  try {
    const target = writeTarget(path);
    const read = readClaudeCodeConfig(target);
    let next: string;
    const result: ConfigWriteResult = {};
    if (read.kind === "ok") {
      next = spliceOauthAccount(read.raw, block);
    } else {
      if (read.kind === "unreadable") {
        const copy = `${target}.unreadable-${(deps.now ?? Date.now)()}`;
        copyFileSync(target, copy);
        chmodSync(copy, 0o600);
        result.salvagedTo = copy;
      }
      next = `${JSON.stringify({ oauthAccount: block }, null, 2)}\n`;
    }
    atomicWriteFileSync(target, next, { mode: 0o600 });
    return result;
  } finally {
    try {
      rmdirSync(lockPath);
    } catch {
      // Already gone: nothing else to release.
    }
  }
}

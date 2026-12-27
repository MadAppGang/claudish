/**
 * The transcript feeder: Claude Code's own usage, read from its transcripts,
 * as `harness-usage` ledger rows attributed to the Claude account that held
 * Claude Code's login at that moment, or to no account when it was one of the
 * pool's and which one is not known. It gives the allowance model demand for
 * the Claude pool when Claude Code runs on its own login, which writes no
 * `response` row.
 *
 * ## What it reads, and what it never does
 *
 * - Only `*.jsonl` under each root (`<configDir>/projects`), recursively,
 *   `subagents/` included and `tool-results/` excluded, never a symlink.
 * - Only bytes after its cursor, and only complete lines. A line is parsed
 *   only when it holds both `"type":"assistant"` and `"usage":{`, and only the
 *   ten fields `transcriptUsageOf` names reach a row.
 * - It writes the ledger, `harness-cursor.json` (keys are hashes of paths, no
 *   path text) and `harness-feed.lock`, nothing else. It logs counts only.
 *
 * ## The cursor
 *
 * One entry per transcript (`cursor.ts`). A new inode, or a size below the
 * offset, restarts the file at 0; the row-id dedup absorbs the replay. A
 * changed device number restarts nothing: it is not the file's identity. A
 * file that would start at 0 and was last modified more than
 * {@link HARNESS_BACKFILL_MS} ago starts at its end. Files go newest first.
 *
 * ## The read interval
 *
 * A run that read everything there was sets, per login item, the time in which
 * every record was read (`nextInterval`). Calibration trusts no time outside it,
 * and a day is compacted only once it is inside it. A run a budget, the lock or
 * an error ended changes no interval.
 *
 * ## Limits per run
 *
 * {@link HARNESS_BUDGET_BYTES} read, or {@link HARNESS_BUDGET_MS}, yielding to
 * the event loop every 4 MB; the next run resumes at the cursors. A line over
 * `HARNESS_LINE_MAX` is skipped and counted.
 *
 * ## Dedup
 *
 * One row per `requestId` (the record with the most output tokens). A request
 * id already written (`h:<id>`), or carried by a native `response` row as
 * `upstreamRequestId`, is skipped, and so is a session that a native
 * `response` row names within a day: those requests went through claudish's
 * proxy, which recorded them itself.
 */

import { type Dirent, type Stats, existsSync, readdirSync } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../../../logger.js";
import { fnvHex } from "../allowance/prng.js";
import { atomicWriteFileSync } from "../atomic-write.js";
import { FileLockUnavailableError, type LockHandle, acquireFileLock } from "../file-lock.js";
import { readLedger } from "../ledger/ledger-reader.js";
import { buildHarnessUsageRow, dayStart, utcDay } from "../ledger/ledger-row.js";
import { appendUsageRow, flushUsageLedger } from "../ledger/ledger-writer.js";
import { harnessCursorPath, harnessFeedLockPath, usageHourlyPath } from "../paths.js";
import { type FeederFacts, usageStore } from "../usage-store/usage-store.js";
import {
  ATTRIBUTION_MAX_GAP_MS,
  type ItemObservation,
  attributeAt,
  dropIsPoolUse,
} from "./attribution.js";
import {
  type CursorEntry,
  type CursorFile,
  type ReadInterval,
  cursorText,
  parseCursor,
} from "./cursor.js";
import { HARNESS_LINE_MAX, type TranscriptUsage, transcriptUsageOf } from "./transcript-record.js";

export { HARNESS_LINE_MAX } from "./transcript-record.js";
export { ATTRIBUTION_MAX_GAP_MS } from "./attribution.js";
export { readIntervals } from "./cursor.js";

export const HARNESS_BUDGET_BYTES = 268_435_456;
export const HARNESS_BUDGET_MS = 2_000;
export const HARNESS_BACKFILL_MS = 172_800_000;

const DAY_MS = 86_400_000;
const YIELD_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
const LOCK_WAIT_MS = 200;
const LOCK_STALE_MS = 60_000;
/** The writer's queue holds 1024 rows; the feeder flushes before it could overflow. */
const FLUSH_EVERY_ROWS = 512;
const NEWLINE = 0x0a;
const MARK_ASSISTANT = '"type":"assistant"';
const MARK_USAGE = '"usage":{';

export interface HarnessRoot {
  /** `<configDir>/projects`. */
  dir: string;
  /** The ledger key of the login item this directory's Claude Code uses (`itemKeyOf`). */
  item: string;
}

export interface FeedResult {
  rows: number;
  bytesRead: number;
  /** Lines over the line limit, and records of a day the ledger already compacted. */
  skipped: number;
  /** Records no two observations of their item bracket, those written with no account included. */
  unattributed: number;
  /** False when a budget stopped the run, or another process held the lock. */
  done: boolean;
  /** Set when a budget stopped the run: another run at once reads on. */
  budget?: true;
}

interface Transcript {
  path: string;
  key: string;
  item: string;
  stat: Stats;
}

interface Pending {
  record: TranscriptUsage;
  /** null: an account of the pool, not known which. */
  account: string | null;
  item: string;
}

/** The cursor key of a path: two FNV hashes, so the file holds no path text. */
function cursorKey(path: string): string {
  return `${fnvHex(path)}${fnvHex(`\u0000${path}`)}`;
}

async function readCursor(path: string): Promise<CursorFile> {
  try {
    return parseCursor(await readFile(path, "utf8"));
  } catch {
    // Absent or unreadable: every file is new, and the backfill window bounds the reread.
    return parseCursor("");
  }
}

/** Is `err` a file or directory that is not there? It holds no record to read. */
function isGone(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Every transcript under `root`, `tool-results/` and symlinks left out.
 * `unreadable` is called for a directory that is there and cannot be listed.
 */
function transcriptsOf(
  root: HarnessRoot,
  unreadable: () => void
): { path: string; item: string }[] {
  const out: { path: string; item: string }[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (!isGone(err)) unreadable();
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "tool-results" && depth < 8) walk(path, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        out.push({ path, item: root.item });
      }
    }
  };
  walk(root.dir, 0);
  return out;
}

/**
 * One item's read interval after a finished run at `now`. `to` is the run itself,
 * or just before the oldest record left `waiting`; it never moves back, and does not
 * move at all when a transcript of the item could not be read (its records' times are
 * unknown). `from` stays while the last interval ended within the backfill window, so
 * no record between the two was left unread; else it is the window's start. It is never
 * before `skippedTo`, the end of the newest compacted day whose records were skipped.
 * Null: nothing is known to be read.
 */
function nextInterval(o: {
  prior: ReadInterval | undefined;
  now: number;
  waiting: number | undefined;
  unreadable: boolean;
  skippedTo: number | undefined;
}): ReadInterval | null {
  const { prior, now } = o;
  if (!prior && o.unreadable) return null;
  const read = o.unreadable ? Number.NEGATIVE_INFINITY : Math.min(now, (o.waiting ?? now + 1) - 1);
  const to = Math.max(prior?.to ?? Number.NEGATIVE_INFINITY, read);
  const windowStart = now - HARNESS_BACKFILL_MS;
  const from = prior && prior.to >= windowStart ? prior.from : windowStart;
  return { from: Math.max(from, o.skippedTo ?? from), to };
}

const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Read new transcript records, attribute them, and append one `harness-usage`
 * row per request. Never throws; a failure is logged as a count and ends the run.
 */
export async function feedHarnessUsage(o: {
  roots: { dir: string; item: string }[];
  now: number;
  env: { home: string; accountsDir?: string };
  budgetBytes?: number;
  budgetMs?: number;
}): Promise<FeedResult> {
  const env: NodeJS.ProcessEnv = {
    HOME: o.env.home,
    ...(o.env.accountsDir ? { CLAUDISH_ACCOUNTS_DIR: o.env.accountsDir } : {}),
  };
  const result: FeedResult = { rows: 0, bytesRead: 0, skipped: 0, unattributed: 0, done: false };
  let handle: LockHandle;
  try {
    handle = await acquireFileLock(harnessFeedLockPath(env), {
      timeoutMs: LOCK_WAIT_MS,
      pollMs: 25,
      staleMs: LOCK_STALE_MS,
      heartbeatMs: 0,
    });
  } catch (err) {
    if (!(err instanceof FileLockUnavailableError)) {
      log("[harness-usage] the feed lock could not be taken");
    }
    return result;
  }
  try {
    await runFeed(o, env, result);
  } catch {
    result.done = false;
    log("[harness-usage] the feed stopped on an error");
  } finally {
    try {
      handle.release();
    } catch {
      // A lock left behind goes stale and is taken over.
    }
  }
  log(
    `[harness-usage] rows=${result.rows} bytesRead=${result.bytesRead} skipped=${result.skipped} ` +
      `unattributed=${result.unattributed} done=${result.done}`
  );
  return result;
}

/**
 * The item logins, written ids and proxied sessions from `sinceMs` on: from the usage
 * store, synced first, so a refresh reads only the ledger lines appended since the last
 * one; from the raw ledger when no store can be used.
 */
async function ledgerFacts(
  env: NodeJS.ProcessEnv,
  sinceMs: number,
  now: number
): Promise<FeederFacts> {
  const store = usageStore(env, { now });
  if (store) {
    try {
      return store.feederFacts(sinceMs);
    } catch {
      /* read the ledger */
    }
  }
  const ledger = await readLedger({ sinceMs, source: "raw", env });
  const observations: ItemObservation[] = [];
  const written = new Set<string>();
  const proxiedSessions = new Map<string, number[]>();
  for (const row of ledger.rows) {
    if (row.kind === "item-login") {
      observations.push({
        at: row.at,
        item: row.item,
        accountId: row.accountId,
        cause: row.cause,
      });
    } else if (row.kind === "harness-usage") {
      written.add(row.id);
    } else if (row.kind === "response" && row.provider === "native-anthropic") {
      if (row.upstreamRequestId) written.add(`h:${row.upstreamRequestId}`);
      if (row.session) {
        const times = proxiedSessions.get(row.session) ?? [];
        times.push(row.at);
        proxiedSessions.set(row.session, times);
      }
    }
  }
  return { observations, written, proxiedSessions };
}

async function runFeed(
  o: Parameters<typeof feedHarnessUsage>[0],
  env: NodeJS.ProcessEnv,
  result: FeedResult
): Promise<void> {
  const started = performance.now();
  const budgetBytes = o.budgetBytes ?? HARNESS_BUDGET_BYTES;
  const budgetMs = o.budgetMs ?? HARNESS_BUDGET_MS;
  const now = o.now;
  const overBudget = () =>
    result.bytesRead >= budgetBytes || performance.now() - started >= budgetMs;

  const cursorPath = harnessCursorPath(env);
  const cursor = await readCursor(cursorPath);

  // What the ledger already says: the observations, and what to skip.
  const { observations, written, proxiedSessions } = await ledgerFacts(
    env,
    now - HARNESS_BACKFILL_MS - ATTRIBUTION_MAX_GAP_MS - DAY_MS,
    now
  );
  const proxied = (r: TranscriptUsage): boolean =>
    r.sessionId !== null &&
    (proxiedSessions.get(r.sessionId) ?? []).some((at) => Math.abs(at - r.at) <= DAY_MS);

  /** The items with a transcript or a directory this run could not read. */
  const unreadable = new Set<string>();
  const files: Transcript[] = [];
  for (const root of o.roots) {
    for (const t of transcriptsOf(root, () => unreadable.add(root.item))) {
      try {
        const stat = await lstat(t.path);
        if (stat.isFile()) files.push({ ...t, key: cursorKey(t.path), stat });
      } catch (err) {
        // Gone between the listing and the stat, or not readable.
        if (!isGone(err)) unreadable.add(t.item);
      }
    }
  }
  files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

  const pending = new Map<string, Pending>();
  const roots = new Set(o.roots.map((root) => root.item));
  // The entries of other roots stay. One of this run's own roots stays only when its transcript
  // is listed below, or when a part of the root could not be listed.
  const nextFiles: Record<string, CursorEntry> = {};
  for (const [key, entry] of Object.entries(cursor.files)) {
    if (entry.item === undefined || !roots.has(entry.item) || unreadable.has(entry.item)) {
      nextFiles[key] = entry;
    }
  }
  /** Per item, the time of the oldest record left for a later run. */
  const waiting = new Map<string, number>();
  let sinceYield = 0;
  let stopped = false;
  for (const file of files) {
    const { stat } = file;
    const prior = cursor.files[file.key];
    const same = prior !== undefined && prior.ino === stat.ino && stat.size >= prior.offset;
    let offset = same ? prior.offset : 0;
    if (offset === 0 && now - stat.mtimeMs > HARNESS_BACKFILL_MS) offset = stat.size;
    const entryAt = (at: number): CursorEntry => ({
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      offset: at,
      item: file.item,
    });
    if (stopped || offset >= stat.size) {
      nextFiles[file.key] = entryAt(offset);
      continue;
    }
    const end = await readLines(file.path, offset, stat.size, {
      budgetLeft: () => budgetBytes - result.bytesRead,
      onBytes: async (n) => {
        result.bytesRead += n;
        sinceYield += n;
        if (sinceYield >= YIELD_BYTES) {
          sinceYield = 0;
          await yieldTick();
        }
      },
      onLine: (line) => {
        if (!line.includes(MARK_ASSISTANT) || !line.includes(MARK_USAGE)) return "next";
        const record = transcriptUsageOf(line);
        if (record === null) return "next";
        if (written.has(`h:${record.requestId}`) || proxied(record)) return "next";
        const attributed = attributeAt(observations, file.item, record.at, now);
        if (attributed === "wait") {
          waiting.set(file.item, Math.min(record.at, waiting.get(file.item) ?? record.at));
          return "stop";
        }
        let account: string | null = null;
        if (attributed === "drop") {
          result.unattributed++;
          if (!dropIsPoolUse(observations, file.item, record.at)) return "next";
        } else {
          account = attributed.account;
        }
        const kept = pending.get(record.requestId);
        if (!kept || record.tokens.output > kept.record.tokens.output) {
          pending.set(record.requestId, {
            record,
            account: account ?? kept?.account ?? null,
            item: file.item,
          });
        }
        return "next";
      },
      overLong: () => {
        result.skipped++;
      },
      overBudget,
    });
    nextFiles[file.key] = entryAt(end.offset);
    if (end.failed) unreadable.add(file.item);
    if (end.budget) stopped = true;
  }

  const skipped = { ...cursor.skipped };
  let enqueued = 0;
  for (const { record, account, item } of pending.values()) {
    const day = utcDay(record.at);
    if (existsSync(usageHourlyPath(day, env))) {
      // A compacted day's raw segment is no longer read by the model.
      result.skipped++;
      skipped[item] = Math.max(skipped[item] ?? 0, dayStart(day) + DAY_MS);
      continue;
    }
    const row = buildHarnessUsageRow({
      at: record.at,
      requestId: record.requestId,
      accountId: account,
      item,
      session: record.sessionId,
      model: record.model,
      tokens: record.tokens,
    });
    if (!row) continue;
    appendUsageRow(row, env);
    result.rows++;
    if (++enqueued % FLUSH_EVERY_ROWS === 0) await flushUsageLedger();
  }
  await flushUsageLedger();
  const read = { ...cursor.read };
  if (!stopped) {
    for (const item of roots) {
      const next = nextInterval({
        prior: read[item],
        now,
        waiting: waiting.get(item),
        unreadable: unreadable.has(item),
        skippedTo: skipped[item],
      });
      if (next === null) continue;
      read[item] = next;
      delete skipped[item];
    }
  }
  if (unreadable.size > 0) log("[harness-usage] a transcript or its folder could not be read");
  // Rows first, then the cursor: a crash between the two rereads, and the id dedup absorbs it.
  atomicWriteFileSync(cursorPath, cursorText({ version: 1, files: nextFiles, read, skipped }));
  result.done = !stopped;
  if (stopped) result.budget = true;
}

/**
 * Read `path` from `start` towards `size`, complete lines only, handing each to
 * `onLine`; `"stop"` leaves the offset before that line. A line longer than
 * `HARNESS_LINE_MAX` bytes is counted with `overLong` and skipped to its
 * newline. A last line with no newline yet is left for the next run. No read
 * asks for more than the budget left; a line the budget cuts is left whole for
 * the next run, which starts at that line. Returns
 * where the next run starts, and whether a budget stopped the read or the file
 * could not be read.
 */
async function readLines(
  path: string,
  start: number,
  size: number,
  h: {
    /** Bytes the run may still read; a read never asks for more. */
    budgetLeft: () => number;
    onBytes: (n: number) => Promise<void>;
    onLine: (line: string) => "next" | "stop";
    overLong: () => void;
    overBudget: () => boolean;
  }
): Promise<{ offset: number; budget: boolean; failed: boolean }> {
  let fd: Awaited<ReturnType<typeof open>> | undefined;
  let offset = start;
  let skipping = false;
  try {
    fd = await open(path, "r");
    while (offset < size) {
      const left = h.budgetLeft();
      if (left <= 0 || h.overBudget()) return { offset, budget: true, failed: false };
      const unbounded = Math.min(CHUNK_BYTES, size - offset);
      const want = Math.min(unbounded, left);
      /** The budget, not the chunk size or the file's end, cut this read short. */
      const cut = want < unbounded;
      const buf = Buffer.alloc(want);
      const { bytesRead } = await fd.read(buf, 0, want, offset);
      if (bytesRead <= 0) return { offset, budget: false, failed: true };
      await h.onBytes(bytesRead);
      const chunk = buf.subarray(0, bytesRead);
      let pos = 0;
      for (let nl = chunk.indexOf(NEWLINE, pos); nl >= 0; nl = chunk.indexOf(NEWLINE, pos)) {
        if (skipping) skipping = false;
        else if (nl - pos > HARNESS_LINE_MAX) h.overLong();
        else if (h.onLine(chunk.toString("utf8", pos, nl)) === "stop") {
          return { offset: offset + pos, budget: false, failed: false };
        }
        pos = nl + 1;
      }
      const rest = bytesRead - pos;
      if (rest === 0) {
        offset += pos;
        continue;
      }
      if (cut && !skipping && rest <= HARNESS_LINE_MAX) {
        // A line the budget cut: the next run reads it whole from its start.
        return { offset: offset + pos, budget: true, failed: false };
      }
      if (skipping || rest > HARNESS_LINE_MAX) {
        // An over-long line: its bytes so far are dropped, the rest up to its newline next.
        if (!skipping) h.overLong();
        skipping = true;
        offset += bytesRead;
        continue;
      }
      offset += pos;
      // The file's last line, still being written: read it whole on a later run.
      if (offset + rest >= size) break;
    }
  } catch {
    // Unreadable or vanished: keep what was consumed.
    return { offset, budget: false, failed: true };
  } finally {
    await fd?.close().catch(() => {});
  }
  return { offset, budget: false, failed: false };
}

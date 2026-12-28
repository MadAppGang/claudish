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
 * ## Several runs over one listing
 *
 * Listing 10,000 folders can take longer than reading what is new in them, so
 * the runs of one {@link harnessFeed} share one listing, made by the first of
 * them. The interval the last one sets ends when that listing began: a
 * transcript that appeared or grew since holds only later records, and the next
 * feed reads those. A transcript is settled once it was read to its end, waits
 * for an observation or cannot be read; no later run of the feed opens it again.
 * So each run reads on or settles something, and the runs come to an end.
 *
 * ## Limits per run
 *
 * {@link HARNESS_BUDGET_BYTES} read, or {@link HARNESS_BUDGET_MS} from the first
 * read on, yielding to the event loop every 4 MB; the next run resumes at the
 * cursors. The first read is always made. The listing is outside both limits and
 * outside the lock, which goes stale after a minute: it is asynchronous, with
 * a few calls at a time (`transcript-files.ts`). A line over `HARNESS_LINE_MAX` is
 * skipped and counted.
 *
 * ## Dedup
 *
 * One row per `requestId` (the record with the most output tokens). A request
 * id already written (`h:<id>`), or carried by a native `response` row as
 * `upstreamRequestId`, is skipped, and so is a session that a native
 * `response` row names within a day: those requests went through claudish's
 * proxy, which recorded them itself.
 */

import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { log } from "../../../logger.js";
import { atomicWriteFileSync } from "../atomic-write.js";
import { readLedger } from "../ledger/ledger-reader.js";
import { buildHarnessUsageRow, dayStart, utcDay } from "../ledger/ledger-row.js";
import { appendUsageRow, flushUsageLedger, rawDayFull } from "../ledger/ledger-writer.js";
import { harnessCursorPath, usageHourlyPath } from "../paths.js";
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
import {
  HARNESS_BUDGET_BYTES,
  HARNESS_BUDGET_MS,
  HARNESS_YIELD_BYTES,
  releaseFeedLock,
  takeFeedLock,
} from "./feed-lock.js";
import {
  type FileFacts,
  type HarnessRoot,
  type Transcript,
  addGoneRoots,
  factsOf,
  isGone,
  listTranscripts,
  mayHoldUsage,
  readLines,
  yieldTick,
} from "./transcript-files.js";
import { type TranscriptUsage, transcriptUsageOf } from "./transcript-record.js";

export { HARNESS_LINE_MAX } from "./transcript-record.js";
export type { HarnessRoot } from "./transcript-files.js";
export { ATTRIBUTION_MAX_GAP_MS } from "./attribution.js";
export { readIntervals } from "./cursor.js";
export { HARNESS_BUDGET_BYTES, HARNESS_BUDGET_MS } from "./feed-lock.js";

export const HARNESS_BACKFILL_MS = 172_800_000;

const DAY_MS = 86_400_000;
/** The writer's queue holds 1024 rows; the feeder flushes before it could overflow. */
const FLUSH_EVERY_ROWS = 512;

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
  /** Set when another process held the lock, which it does for one run at a time. */
  busy?: true;
}

/** The transcripts under a feed's roots, and what its runs found out about them. */
interface Listing {
  /** When the listing began. Every record of an earlier time was in its transcripts. */
  at: number;
  /** The transcripts no run has settled yet, newest first. */
  files: Transcript[];
  /** The cursor keys of every transcript listed. */
  keys: Set<string>;
  /** The items with a transcript or a folder that could not be read. */
  unreadable: Set<string>;
  /** The items whose root folder is not there. */
  gone: Set<string>;
  /** Per item, the time of the oldest record left for a later feed. */
  waiting: Map<string, number>;
  /** A run has removed the cursor entries of the transcripts that are gone. */
  pruned: boolean;
}

interface Pending {
  record: TranscriptUsage;
  /** null: an account of the pool, not known which. */
  account: string | null;
  item: string;
}

async function readCursor(path: string): Promise<CursorFile> {
  try {
    return parseCursor(await readFile(path, "utf8"));
  } catch {
    // Absent or unreadable: every file is new, and the backfill window bounds the reread.
    return parseCursor("");
  }
}

/** What a feed starting at `at` has to read. */
async function listingOf(roots: HarnessRoot[], at: number): Promise<Listing> {
  const { files, unreadable, gone } = await listTranscripts(roots);
  const keys = new Set(files.map((file) => file.key));
  return { at, files, keys, unreadable, gone, waiting: new Map(), pruned: false };
}

/**
 * Where to read `file` on from. A cursor past its size, or of another inode,
 * starts it again at 0; one first seen past the backfill window starts at its end.
 */
function startOf(file: FileFacts, prior: CursorEntry | undefined, listedAt: number): number {
  if (prior && prior.ino === file.ino && file.size >= prior.offset && prior.offset > 0) {
    return prior.offset;
  }
  return listedAt - file.mtimeMs > HARNESS_BACKFILL_MS ? file.size : 0;
}

/**
 * One item's read interval once the listing made at `now` is read. `to` is that
 * time, or just before the oldest record left `waiting`; it never moves back, and does not
 * move at all when a transcript of the item could not be read (its records' times are
 * unknown). `from` stays while the last interval ended within the backfill window, so
 * no record between the two was left unread; else it is the window's start. It is never
 * before `skippedTo`, the end of the newest day whose records the ledger did not take.
 * Null: the interval stays as it was, or absent. Nothing is known to be read, or it would end
 * before it starts: an item that cannot be read any more last ended before the window, or the
 * day whose records were not taken still runs.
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
  const start = prior && prior.to >= windowStart ? prior.from : windowStart;
  const from = Math.max(start, o.skippedTo ?? start);
  return from <= to ? { from, to } : null;
}

interface FeedOptions {
  roots: HarnessRoot[];
  env: { home: string; accountsDir?: string };
  budgetBytes?: number;
  budgetMs?: number;
}

/**
 * Read new transcript records, attribute them, and append one `harness-usage`
 * row per request. Never throws; a failure is logged as a count and ends the run.
 */
export function feedHarnessUsage(o: FeedOptions & { now: number }): Promise<FeedResult> {
  return harnessFeed(o)(o.now);
}

/**
 * A feed over one listing of the transcripts, as a function that makes one run at
 * `now`: the first call lists them, and while a call answers `budget`, the next
 * one reads on. Calls must not overlap. Never throws.
 */
export function harnessFeed(o: FeedOptions): (now: number) => Promise<FeedResult> {
  let listing: Listing | undefined;
  return async (now) => {
    listing ??= await listingOf(o.roots, now);
    return feedOnce(o, now, listing);
  };
}

/** One run: one hold of the feed lock. */
async function feedOnce(o: FeedOptions, now: number, listing: Listing): Promise<FeedResult> {
  const env: NodeJS.ProcessEnv = {
    HOME: o.env.home,
    ...(o.env.accountsDir ? { CLAUDISH_ACCOUNTS_DIR: o.env.accountsDir } : {}),
  };
  const result: FeedResult = { rows: 0, bytesRead: 0, skipped: 0, unattributed: 0, done: false };
  const handle = await takeFeedLock(env);
  if (handle === "busy") result.busy = true;
  if (handle === "busy" || handle === null) return result;
  try {
    await runFeed(o, now, listing, env, result, () => handle.holdsLock());
  } catch {
    result.done = false;
    log("[harness-usage] the feed stopped on an error");
  } finally {
    releaseFeedLock(handle);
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
  o: FeedOptions,
  now: number,
  listing: Listing,
  env: NodeJS.ProcessEnv,
  result: FeedResult,
  /** Is the feed's lock still this run's? */
  holdsLock: () => boolean
): Promise<void> {
  const budgetBytes = Math.max(1, o.budgetBytes ?? HARNESS_BUDGET_BYTES);
  const budgetMs = o.budgetMs ?? HARNESS_BUDGET_MS;

  const cursorPath = harnessCursorPath(env);
  const cursor = await readCursor(cursorPath);

  // What the ledger already says: the observations, and what to skip.
  const { observations, written, proxiedSessions } = await ledgerFacts(
    env,
    listing.at - HARNESS_BACKFILL_MS - ATTRIBUTION_MAX_GAP_MS - DAY_MS,
    now
  );
  const proxied = (r: TranscriptUsage): boolean =>
    r.sessionId !== null &&
    (proxiedSessions.get(r.sessionId) ?? []).some((at) => Math.abs(at - r.at) <= DAY_MS);

  const { unreadable, waiting } = listing;
  addGoneRoots(unreadable, listing.gone, cursor);
  const pending = new Map<string, Pending>();
  const roots = new Set(o.roots.map((root) => root.item));
  const nextFiles: Record<string, CursorEntry> = { ...cursor.files };
  if (!listing.pruned) {
    // The entries of other roots stay, and those of a root a part of which could not be listed.
    // Later runs remove none: another process may have added one for a transcript that is newer
    // than this listing.
    for (const [key, { item }] of Object.entries(cursor.files)) {
      if (item === undefined || !roots.has(item) || unreadable.has(item)) continue;
      if (!listing.keys.has(key)) delete nextFiles[key];
    }
  }

  // The clock starts at the reading: the time before it, whatever it was, takes nothing from it.
  const started = performance.now();
  /** This run read something or settled a transcript, so a budget may end it. */
  let progress = false;
  const overBudget = () =>
    progress && (result.bytesRead >= budgetBytes || performance.now() - started >= budgetMs);
  let sinceYield = 0;
  let stopped = false;
  const unsettled: Transcript[] = [];
  for (const file of listing.files) {
    const prior = cursor.files[file.key];
    const entryAt = (facts: FileFacts, offset: number): CursorEntry => ({
      dev: facts.dev,
      ino: facts.ino,
      size: facts.size,
      offset,
      item: file.item,
    });
    let facts: FileFacts = file;
    let offset = startOf(facts, prior, listing.at);
    // A cursor past the listed size: cut short since, or grown and read by another process.
    const moved = prior !== undefined && prior.offset > facts.size;
    if (offset >= facts.size && !moved) {
      nextFiles[file.key] = entryAt(facts, offset);
      continue;
    }
    if (overBudget()) stopped = true;
    if (stopped) {
      nextFiles[file.key] = prior ?? entryAt(facts, offset);
      unsettled.push(file);
      continue;
    }
    // The listing may be old by now, and another process may have read on since.
    try {
      facts = factsOf(await lstat(file.path));
    } catch (err) {
      const rootGone = o.roots.some(({ dir, item }) => item === file.item && !existsSync(dir));
      if (isGone(err) && !rootGone) {
        delete nextFiles[file.key];
      } else {
        // The whole folder went away after the listing: what it holds was not read, and it stays known.
        if (rootGone) nextFiles[file.key] = prior ?? entryAt(facts, offset);
        unreadable.add(file.item);
      }
      progress = true;
      continue;
    }
    offset = startOf(facts, prior, listing.at);
    const end = await readLines(file.path, offset, facts.size, {
      budgetLeft: () => budgetBytes - result.bytesRead,
      onBytes: async (n) => {
        progress = true;
        result.bytesRead += n;
        sinceYield += n;
        if (sinceYield >= HARNESS_YIELD_BYTES) {
          sinceYield = 0;
          await yieldTick();
        }
      },
      onLine: (line) => {
        if (!mayHoldUsage(line)) return "next";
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
    nextFiles[file.key] = entryAt(facts, end.offset);
    if (end.failed) unreadable.add(file.item);
    if (end.budget) {
      stopped = true;
      unsettled.push(file);
    } else {
      progress = true;
    }
  }

  // A run paused for longer than the lock lasts: another process has read the same records by now,
  // or reads them. The next run looks at them again.
  const lost = () => {
    if (holdsLock()) return false;
    result.busy = true;
    log("[harness-usage] another process took the feed over; nothing more is written");
    return true;
  };
  if (lost()) return;
  const skipped = { ...cursor.skipped };
  const skipDay = (item: string, day: string) => {
    skipped[item] = Math.max(skipped[item] ?? 0, dayStart(day) + DAY_MS);
  };
  /** The days a row was handed to the ledger for, by item. */
  const handed = new Set<string>();
  let enqueued = 0;
  for (const { record, account, item } of pending.values()) {
    const day = utcDay(record.at);
    if (existsSync(usageHourlyPath(day, env))) {
      // A compacted day's raw segment is no longer read by the model.
      result.skipped++;
      skipDay(item, day);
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
    handed.add(`${item} ${day}`);
    result.rows++;
    if (++enqueued % FLUSH_EVERY_ROWS === 0) {
      await flushUsageLedger();
      if (lost()) return;
    }
  }
  await flushUsageLedger();
  for (const key of handed) {
    const [item, day] = key.split(" ") as [string, string];
    // The row may be one the ledger had no room for.
    if (rawDayFull(day, env)) skipDay(item, day);
  }
  const read = { ...cursor.read };
  if (!stopped) {
    for (const item of roots) {
      const next = nextInterval({
        prior: read[item],
        now: listing.at,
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
  if (lost()) return;
  // Rows first, then the cursor: a crash between the two rereads, and the id dedup absorbs it.
  atomicWriteFileSync(cursorPath, cursorText({ version: 1, files: nextFiles, read, skipped }));
  listing.files = unsettled;
  listing.pruned = true;
  result.done = !stopped;
  if (stopped) result.budget = true;
}

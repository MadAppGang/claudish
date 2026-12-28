/**
 * A compacted day whose transcripts were not all read is read again from them, and its use in the
 * day's summary replaced as a whole (`replaceHarnessDay`), which marks the day as read in full.
 *
 * ## Which days
 *
 * The compacted days of the last {@link REREAD_DAYS} that have no mark (`hourlyMark`) and are not
 * inside the read interval of every login item that counts for them (`countedItems`). A day is
 * left as it is, and tried again after an hour, when something of it may be out of reach:
 *
 * - no login item counts for it, or one does whose transcripts are not among the roots;
 * - a folder of an item that counts for it, or a transcript of one written since the day began,
 *   cannot be read or is gone;
 * - Claude Code keeps the transcripts of an item that counts for it for less time than that;
 * - a request its raw segment names is in no transcript, or, with no raw segment, there would be
 *   fewer requests than its summary has, or no observation says which account was used;
 * - no observation after one of its requests says yet whose it is, nor does the raw segment;
 * - it has no raw segment, and its summary has requests claudish proxied without their session:
 *   nothing then says which of the transcripts' requests those are.
 *
 * ## Whose use
 *
 * The feeder's rules (`attribution.ts`), over the item logins of that time, from the usage store or
 * the raw segments. A request claudish proxied is left out, by its request id or by its session,
 * as the feeder leaves it out; one the raw segments have as Claude Code's own, by its request id
 * only. A request the raw segments name stays on the day they have it, and on the account they give
 * it when the item logins do not say whose it is; its tokens are theirs when they hold more than the
 * transcripts still say, so no use once counted is lost.
 *
 * ## Runs
 *
 * One listing, then runs like the feeder's: one hold of its lock and one budget each, reading on
 * where the last one stopped. What was read is held in memory until the last run, so a process that
 * ends before leaves no trace, and the next one starts over. Nothing of the cursor file changes.
 */

import { lstat, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { log } from "../../../logger.js";
import { claudeCodeTranscriptDays } from "../../claude-code-facts.js";
import { hourlyMark } from "../ledger/hourly-mark.js";
import {
  type HarnessUsageRow,
  type LedgerRow,
  buildHarnessUsageRow,
  dayStart,
  parseLedgerRow,
  utcDay,
} from "../ledger/ledger-row.js";
import {
  COMPACT_FAILED_RETRY_MS,
  COMPACT_SLICE_ROWS,
  replaceHarnessDay,
} from "../ledger/ledger-writer.js";
import { usageHourlyPath, usageRawPath } from "../paths.js";
import { usageStore } from "../usage-store/usage-store.js";
import { type ItemObservation, attributeAt, dropIsPoolUse } from "./attribution.js";
import { readCursorFile } from "./cursor.js";
import { READ_WAIT_DAYS, countedItems, cursorItems, readIn, readThrough } from "./day-read.js";
import {
  HARNESS_BUDGET_BYTES,
  HARNESS_BUDGET_MS,
  HARNESS_YIELD_BYTES,
  releaseFeedLock,
  takeFeedLock,
} from "./feed-lock.js";
import {
  type HarnessRoot,
  addGoneRoots,
  isGone,
  listTranscripts,
  mayHoldUsage,
  readLines,
  yieldTick,
} from "./transcript-files.js";
import { type TranscriptUsage, transcriptUsageOf } from "./transcript-record.js";

/** A compacted day is read again up to this many days after it. */
export const REREAD_DAYS = 14;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface RereadResult {
  /** The days whose summary now holds all of their use. */
  days: string[];
  bytesRead: number;
  /** Another run would go on: a budget ended this one, or a lock was held. */
  more: boolean;
}

export interface RereadOptions {
  roots: HarnessRoot[];
  env: { home: string; accountsDir?: string };
  budgetBytes?: number;
  budgetMs?: number;
}

interface Day {
  day: string;
  start: number;
  end: number;
  /** Requests in the summary's `harness-rollup` rows. */
  requests: number;
  /** The raw segment is there: it names the requests the feeder wrote. */
  raw: boolean;
  /** The summary has requests claudish proxied without their session: only `raw` names them. */
  unnamedProxied: boolean;
}

/** A file to read, and how far it is read. */
interface Source {
  path: string;
  offset: number;
  /** The transcript's login item; null for a raw segment of the ledger. */
  item: string | null;
  mtimeMs: number;
}

interface Request {
  record: TranscriptUsage;
  item: string;
  /** null: an account of the pool, not known which. */
  account: string | null;
}

/** When each summary last could not be read again, by path. */
const failedAt = new Map<string, number>();

/** Tests: forget the days that failed. */
export function _forgetFailedRereadsForTests(): void {
  failedAt.clear();
}

/** The compacted days of the last {@link REREAD_DAYS} without the mark of a full read. */
export function unmarkedDays(now: number, env: NodeJS.ProcessEnv): string[] {
  const today = dayStart(utcDay(now));
  return Array.from({ length: REREAD_DAYS }, (_, i) => utcDay(today - (i + 1) * DAY_MS)).filter(
    (day) => hourlyMark(day, env)?.complete === false
  );
}

/** Each login item's observations in time order, to find the two around a time. */
class Logins {
  private readonly byItem = new Map<string, ItemObservation[]>();

  constructor(observations: readonly ItemObservation[]) {
    for (const o of [...observations].sort((a, b) => a.at - b.at)) {
      const own = this.byItem.get(o.item);
      if (own) own.push(o);
      else this.byItem.set(o.item, [o]);
    }
  }

  /** The item's last observation at or before `at` and its first one after it. */
  around(item: string, at: number): ItemObservation[] {
    const own = this.byItem.get(item) ?? [];
    let lo = 0;
    let hi = own.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((own[mid] as ItemObservation).at <= at) lo = mid + 1;
      else hi = mid;
    }
    return own.slice(Math.max(0, lo - 1), lo + 1);
  }

  /** The items observed in `[from, to)`. */
  itemsIn(from: number, to: number): string[] {
    return [...this.byItem].flatMap(([item, own]) =>
      own.some((o) => o.at >= from && o.at < to) ? [item] : []
    );
  }
}

/** Is `a` the record that stands for its request, rather than `b`? The same answer in any order. */
function outranks(a: Request, b: Request): boolean {
  const byOutput = a.record.tokens.output - b.record.tokens.output;
  if (byOutput !== 0) return byOutput > 0;
  if (a.record.at !== b.record.at) return a.record.at < b.record.at;
  return `${a.record.sessionId}:${a.item}` < `${b.record.sessionId}:${b.item}`;
}

type Tokens = HarnessUsageRow["tokens"];

/** Did the raw row of a request hold more than its transcripts still say? */
function holdsMore(raw: Tokens, said: Tokens): boolean {
  const input = (t: Tokens) => t.input + t.cacheRead + t.cacheWrite;
  return raw.output === said.output ? input(raw) > input(said) : raw.output > said.output;
}

/** The rows of a summary, unreadable lines left out; null when the file cannot be read. */
async function summaryRows(day: string, env: NodeJS.ProcessEnv): Promise<LedgerRow[] | null> {
  let text: string;
  try {
    text = await readFile(usageHourlyPath(day, env), "utf8");
  } catch {
    return null;
  }
  return text.split("\n").flatMap((line) => {
    const row = line.length > 0 ? parseLedgerRow(line) : null;
    return row ? [row] : [];
  });
}

/** The work of one `harnessReread`: its days, the files to read, and what was read so far. */
class Reread {
  private readonly days = new Map<string, Day>();
  private readonly sources: Source[] = [];
  private readonly requests = new Map<string, Request>();
  /** Ids of requests claudish proxied, and the times of its sessions. */
  private readonly proxiedIds = new Set<string>();
  private readonly proxiedSessions = new Map<string, number[]>();
  /** The requests the raw segments name, their use as counted, and whether a transcript has them. */
  private readonly written = new Map<
    string,
    { at: number; account: string | null; tokens: Tokens; seen: boolean }
  >();
  private readonly observed: ItemObservation[] = [];
  /** Per login item with a transcript or folder out of reach, when the newest one was written. */
  private readonly unread = new Map<string, number>();
  /** The usage store gave the item logins up to now; the raw segments read have only some. */
  private hasStoredLogins = false;
  private logins: Logins | null = null;

  private constructor(
    private readonly o: RereadOptions,
    private readonly env: NodeJS.ProcessEnv,
    private readonly now: number
  ) {}

  /** The work there is to do now; null with none. Lists the transcripts, so it is slow. */
  static async plan(o: RereadOptions, env: NodeJS.ProcessEnv, now: number): Promise<Reread | null> {
    const work = new Reread(o, env, now);
    for (const day of unmarkedDays(now, env)) {
      if (now - (failedAt.get(usageHourlyPath(day, env)) ?? 0) < COMPACT_FAILED_RETRY_MS) continue;
      const start = dayStart(day);
      work.days.set(day, {
        day,
        start,
        end: start + DAY_MS,
        requests: 0,
        raw: false,
        unnamedProxied: false,
      });
    }
    if (work.days.size === 0) return null;
    work.readStoredLogins();
    work.dropUnfit();
    if (work.days.size === 0) return null;
    await work.readSummaries();
    await work.listSources();
    return work.days.size > 0 ? work : null;
  }

  get open(): boolean {
    return this.days.size > 0;
  }

  private fail(day: Day): void {
    failedAt.set(usageHourlyPath(day.day, this.env), this.now);
    this.days.delete(day.day);
    log("[harness-usage] a compacted day could not be read again in full; it stays as it is");
  }

  /** Leave every day as it is, to be tried again after an hour. */
  abandon(): void {
    for (const day of [...this.days.values()]) this.fail(day);
  }

  /**
   * A file or a folder last written at `mtimeMs` could not be read: the days it may hold records
   * of fail, for a login item's transcripts those the item counts for.
   */
  private missed(item: string | null, mtimeMs: number): void {
    if (item === null) {
      for (const day of [...this.days.values()]) if (mtimeMs >= day.start) this.fail(day);
    } else if (mtimeMs > (this.unread.get(item) ?? Number.NEGATIVE_INFINITY)) {
      this.unread.set(item, mtimeMs);
      this.dropUnfit();
    }
  }

  /** The item logins the usage store has, from before the oldest day on. */
  private readStoredLogins(): void {
    const oldest = Math.min(...[...this.days.values()].map((d) => d.start));
    try {
      const store = usageStore(this.env, { now: this.now });
      if (store === null) return;
      this.observed.push(...store.itemLogins(oldest - READ_WAIT_DAYS * DAY_MS));
      this.hasStoredLogins = true;
    } catch {
      /* the raw segments have them */
    }
  }

  /** Leave out the days that are complete, and fail those with something out of reach. */
  private dropUnfit(): void {
    const cursor = readCursorFile(this.env);
    const roots = new Map(this.o.roots.map(({ item, dir }) => [item, dir]));
    const logins = this.logins ?? new Logins(this.observed);
    const itemsOn =
      cursor &&
      countedItems(cursor, {
        on: (start) => logins.itemsIn(start, start + DAY_MS),
        since: (at) =>
          this.hasStoredLogins ? logins.itemsIn(at, Number.POSITIVE_INFINITY) : cursorItems(cursor),
      });
    const keptDays = new Map(
      [...roots].map(([item, dir]) => [item, claudeCodeTranscriptDays(dirname(dir))])
    );
    for (const day of [...this.days.values()]) {
      // Another process may have read it meanwhile, or with no cursor nothing says it was not read.
      if (
        cursor === null ||
        itemsOn === null ||
        hourlyMark(day.day, this.env)?.complete !== false
      ) {
        this.days.delete(day.day);
        continue;
      }
      const items = itemsOn(day.start);
      const outOfReach = (item: string) =>
        !roots.has(item) || (this.unread.get(item) ?? Number.NEGATIVE_INFINITY) >= day.start;
      if (readThrough(readIn(cursor), items, day.start, day.end)) this.days.delete(day.day);
      else if (items.size === 0 || [...items].some(outOfReach)) this.fail(day);
      else if ([...items].some((i) => this.now - day.start > (keptDays.get(i) ?? 0) * DAY_MS)) {
        this.fail(day);
      }
    }
  }

  /** The requests each day's summary has, and the proxied sessions of the days around it. */
  private async readSummaries(): Promise<void> {
    for (const day of this.daysAround()) {
      const own = this.days.get(day);
      for (const row of (await summaryRows(day, this.env)) ?? []) {
        if (row.kind === "harness-rollup" && own) own.requests += row.n;
        else if (row.kind === "item-login") this.observed.push({ ...row });
        else if (row.kind === "rollup" && row.provider === "native-anthropic") {
          if (row.session) this.addProxied(row.session, row.hour);
          else if (own) own.unnamedProxied = true;
        }
      }
      await yieldTick();
    }
  }

  /** The days to read and the day on either side of each: a request may span midnight. */
  private daysAround(): string[] {
    const days = new Set<string>();
    for (const { start } of this.days.values()) {
      for (const at of [start - DAY_MS, start, start + DAY_MS]) days.add(utcDay(at));
    }
    return [...days].sort();
  }

  private addProxied(session: string, at: number): void {
    const times = this.proxiedSessions.get(session);
    if (times) times.push(at);
    else this.proxiedSessions.set(session, [at]);
  }

  /** The raw segments first: they say what the transcripts' records are. Then those, newest first. */
  private async listSources(): Promise<void> {
    for (const day of this.daysAround()) {
      const path = usageRawPath(day, this.env);
      const own = this.days.get(day);
      try {
        const { mtimeMs } = await lstat(path);
        this.sources.push({ path, offset: 0, item: null, mtimeMs });
        if (own) own.raw = true;
      } catch (err) {
        if (own && (!isGone(err) || own.unnamedProxied)) this.fail(own);
      }
    }
    const { files, unreadable, gone } = await listTranscripts(this.o.roots);
    addGoneRoots(unreadable, gone, readCursorFile(this.env));
    for (const item of unreadable) this.missed(item, Number.POSITIVE_INFINITY);
    for (const { path, item, mtimeMs } of files) {
      this.sources.push({ path, offset: 0, item, mtimeMs });
    }
  }

  /** One line of a raw segment. */
  private readRawLine(line: string): void {
    if (!line.includes('"native-anthropic"')) return;
    const row = parseLedgerRow(line);
    if (row?.kind === "item-login") {
      this.observed.push({
        at: row.at,
        item: row.item,
        accountId: row.accountId,
        cause: row.cause,
      });
    } else if (row?.kind === "harness-usage") {
      const { at, accountId: account, tokens } = row;
      this.written.set(row.id, { at, account, tokens, seen: false });
    } else if (row?.kind === "response" && row.provider === "native-anthropic") {
      if (row.upstreamRequestId) this.proxiedIds.add(`h:${row.upstreamRequestId}`);
      if (row.session) this.addProxied(row.session, row.at);
    }
  }

  private proxied(id: string, r: TranscriptUsage): boolean {
    if (this.proxiedIds.has(id)) return true;
    const times = r.sessionId === null ? undefined : this.proxiedSessions.get(r.sessionId);
    return times?.some((at) => Math.abs(at - r.at) <= DAY_MS) === true;
  }

  /** One line of a transcript of `item`. */
  private readRecord(line: string, item: string, logins: Logins): void {
    const record = mayHoldUsage(line) ? transcriptUsageOf(line) : null;
    if (record === null) return;
    const id = `h:${record.requestId}`;
    const written = this.written.get(id);
    if (written) written.seen = true;
    const at = written?.at ?? record.at;
    // The records of one response span midnight at most by its length.
    if (![...this.days.values()].some((d) => at >= d.start - HOUR_MS && at < d.end + HOUR_MS)) {
      return;
    }
    // A request the raw segments have as Claude Code's own was judged when it was read. Its session
    // may have gone through the proxy since, so only the request's own id says otherwise.
    if (written ? this.proxiedIds.has(id) : this.proxied(id, record)) return;
    const around = logins.around(item, record.at);
    const attributed = attributeAt(around, item, record.at, this.now);
    if (attributed === "wait" && !written) {
      // Whose it is shows with the login's next observation.
      const day = [...this.days.values()].find((d) => at >= d.start && at < d.end);
      if (day) this.fail(day);
      return;
    }
    const known = typeof attributed === "object";
    // A request already counted stays, on the account it was counted on, when the logins seen since
    // do not say whose it is.
    if (!known && !written && !dropIsPoolUse(around, item, record.at)) return;
    const account = known ? attributed.account : (written?.account ?? null);
    const found: Request = { record, item, account };
    const kept = this.requests.get(id);
    if (!kept) this.requests.set(id, found);
    else if (outranks(found, kept)) {
      this.requests.set(id, { ...found, account: found.account ?? kept.account });
    } else kept.account ??= found.account;
  }

  /** Read on, up to one budget. */
  async run(result: RereadResult, holdsLock: () => boolean): Promise<void> {
    const budgetBytes = Math.max(1, this.o.budgetBytes ?? HARNESS_BUDGET_BYTES);
    const budgetMs = this.o.budgetMs ?? HARNESS_BUDGET_MS;
    const started = performance.now();
    const overBudget = () =>
      result.bytesRead > 0 &&
      (result.bytesRead >= budgetBytes || performance.now() - started >= budgetMs);
    let sinceYield = 0;
    for (const day of [...this.days.values()]) {
      if (hourlyMark(day.day, this.env)?.complete !== false) this.days.delete(day.day);
    }
    while (this.open) {
      const source = this.sources[0];
      if (!source) break;
      const { item } = source;
      const oldest = Math.min(...[...this.days.values()].map((d) => d.start));
      if (item !== null && source.mtimeMs < oldest) {
        this.sources.shift();
        continue;
      }
      if (overBudget()) {
        result.more = true;
        return;
      }
      if (item !== null) this.logins ??= new Logins(this.uniqueLogins());
      let size: number;
      try {
        ({ size } = await lstat(source.path));
      } catch {
        // It was there when the files were listed.
        this.missed(item, source.mtimeMs);
        this.sources.shift();
        continue;
      }
      const end = await readLines(source.path, source.offset, size, {
        budgetLeft: () => budgetBytes - result.bytesRead,
        onBytes: async (n) => {
          result.bytesRead += n;
          sinceYield += n;
          if (sinceYield >= HARNESS_YIELD_BYTES) {
            sinceYield = 0;
            await yieldTick();
          }
        },
        onLine: (line) => {
          if (item === null) this.readRawLine(line);
          else this.readRecord(line, item, this.logins as Logins);
          return "next";
        },
        overLong: () => {},
        overBudget,
      });
      if (end.budget) {
        source.offset = end.offset;
        result.more = true;
        return;
      }
      if (end.failed) this.missed(item, source.mtimeMs);
      this.sources.shift();
    }
    await this.finish(result, holdsLock);
  }

  /** The observations, each once: the usage store and the raw segments have the same ones. */
  private uniqueLogins(): ItemObservation[] {
    const byKey = new Map(
      this.observed.map((o) => [`${o.at}:${o.item}:${o.accountId}:${o.cause}`, o])
    );
    return [...byKey.values()];
  }

  /** Everything is read: publish each day that nothing is missing from. */
  private async finish(result: RereadResult, holdsLock: () => boolean): Promise<void> {
    // The raw segments may have named items the store did not.
    this.logins ??= new Logins(this.uniqueLogins());
    this.dropUnfit();
    const byDay = await this.rowsByDay();
    for (const day of [...this.days.values()]) {
      await yieldTick();
      const rows = byDay.get(day.start);
      if (!rows || !this.holdsAll(day, rows)) {
        this.fail(day);
        continue;
      }
      rows.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
      try {
        const replaced = await replaceHarnessDay(day.day, rows, this.env, holdsLock);
        if (replaced === "lost") {
          // A run paused for longer than its lock lasts: another process reads now.
          result.more = true;
          return;
        }
        if (replaced === "locked") {
          result.more = true;
          continue;
        }
        if (replaced === "done") result.days.push(day.day);
        this.days.delete(day.day);
      } catch {
        this.fail(day);
      }
    }
  }

  /**
   * The use of each day by its start, one row per request, in slices. A day with a request the raw
   * segments name and no transcript has is left out.
   */
  private async rowsByDay(): Promise<Map<number, HarnessUsageRow[]>> {
    const byDay = new Map<number, HarnessUsageRow[]>(
      [...this.days.values()].map((day) => [day.start, []])
    );
    const startOf = (at: number) => Math.floor(at / DAY_MS) * DAY_MS;
    let n = 0;
    for (const { at, seen } of this.written.values()) {
      if (++n % COMPACT_SLICE_ROWS === 0) await yieldTick();
      if (!seen) byDay.delete(startOf(at));
    }
    for (const [id, { record, item, account }] of this.requests) {
      if (++n % COMPACT_SLICE_ROWS === 0) await yieldTick();
      const written = this.written.get(id);
      const at = written?.at ?? record.at;
      const rows = byDay.get(startOf(at));
      if (!rows) continue;
      const row = buildHarnessUsageRow({
        at,
        requestId: record.requestId,
        accountId: account,
        item,
        session: record.sessionId,
        model: record.model,
        tokens:
          written && holdsMore(written.tokens, record.tokens) ? written.tokens : record.tokens,
      });
      if (row) rows.push(row);
    }
    return byDay;
  }

  /** With no raw segment to compare them with, do `rows` hold as much as the day's summary? */
  private holdsAll(day: Day, rows: readonly HarnessUsageRow[]): boolean {
    if (day.raw) return true;
    const observed = (this.logins?.itemsIn(day.start, day.end).length ?? 0) > 0;
    return observed && rows.length >= day.requests;
  }
}

/**
 * Reads again the compacted days that were not fully read, as a function that makes one run at
 * `now`: the first call lists the transcripts, and while a call answers `more`, the next one reads
 * on. Calls must not overlap. Never throws.
 */
export function harnessReread(o: RereadOptions): (now: number) => Promise<RereadResult> {
  const env: NodeJS.ProcessEnv = {
    HOME: o.env.home,
    ...(o.env.accountsDir ? { CLAUDISH_ACCOUNTS_DIR: o.env.accountsDir } : {}),
  };
  let work: Reread | null = null;
  return async (now) => {
    const result: RereadResult = { days: [], bytesRead: 0, more: false };
    try {
      work ??= await Reread.plan(o, env, now);
      if (work === null) return result;
      const handle = await takeFeedLock(env);
      if (handle === "busy") result.more = true;
      if (handle === "busy" || handle === null) return result;
      try {
        await work.run(result, () => handle.holdsLock());
      } finally {
        releaseFeedLock(handle);
      }
    } catch {
      result.more = false;
      // Else every report would list and read the transcripts up to the same error.
      work?.abandon();
      log("[harness-usage] reading a compacted day again stopped on an error");
    }
    if (result.days.length > 0) {
      log(`[harness-usage] ${result.days.length} compacted day(s) read again in full`);
    }
    return result;
  };
}

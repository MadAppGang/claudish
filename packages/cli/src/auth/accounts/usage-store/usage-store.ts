/**
 * The usage store: one SQLite file (`usage/usage.db`, bun:sqlite, WAL) derived
 * from the usage ledger. See `ai-docs/architecture/allowance.md` § The usage store.
 *
 * - **The ledger stays the source of truth.** Every table here is rebuilt from
 *   the raw and hourly segments ({@link rebuildUsageStore}); a missing, corrupt
 *   or unreadable file is moved aside and rebuilt, never fatal. A file whose
 *   schema is NEWER than this build knows is left alone and the caller reads
 *   the ledger instead: a newer claudish beside an older one must not lose its
 *   tables to the older one's rebuild.
 * - **Incremental and idempotent.** `ledger_files` stores, per raw day, the
 *   byte offset just after the last complete line consumed. A sync takes the
 *   write lock (`BEGIN IMMEDIATE`), re-reads that offset, consumes the complete
 *   lines after it and moves the offset in the same transaction, so any number
 *   of processes (proxy, screen, background switcher, team panes) may sync at
 *   once: each line is counted exactly once. A partial trailing line (a writer
 *   mid-append) is consumed by a later sync.
 * - **One origin per day for the aggregates.** A day's hourly usage comes from
 *   its raw segment whenever this store has ever seen that segment; from the
 *   day's hourly rollup file only when the raw segment was already gone (the
 *   first build after retention unlinked it). Rows carry their file's day, so a
 *   day is reset as one unit. One exception: a day whose transcripts were read a
 *   second time (`hourlyMark`) takes its `harness` usage from its hourly file, and
 *   none of it from the raw segment. `ledger_files` then has the day under both kinds.
 * - **Numbers, enums and pattern-checked ids only.** Every value comes from a
 *   ledger row that passed its schema; forecast and outcome rows are stored as
 *   that validated row and validated again on read.
 */

import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { log } from "../../../logger.js";
import { FileLockUnavailableError, acquireFileLockSync } from "../file-lock.js";
import { hourlyMark } from "../ledger/hourly-mark.js";
import { type LedgerRow, parseLedgerRow } from "../ledger/ledger-row.js";
import {
  usageDir,
  usageHourlyDir,
  usageHourlyPath,
  usageRawDir,
  usageRawPath,
  usageStorePath,
} from "../paths.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** Hourly usage, forecasts and outcomes older than this are pruned (the hourly files' retention). */
export const STORE_HISTORY_DAYS = 180;
/** The transcript feeder's facts (ids, proxied sessions) are kept this long. */
export const FEEDER_FACTS_DAYS = 8;
/** Item logins are kept this long: the 42 days of history the allowance model loads, and a day. */
export const ITEM_LOGIN_DAYS = 43;
/** Bytes one sync consumes at most; a longer backlog is consumed over several syncs. */
export const SYNC_MAX_BYTES = 32 * 1024 * 1024;
/** How long a writer waits for another process's write transaction. */
const BUSY_TIMEOUT_MS = 5_000;

/**
 * The schema, one entry per version. A version is never edited once shipped:
 * a change is a new entry.
 */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE ledger_files (
    kind TEXT NOT NULL CHECK (kind IN ('raw', 'hourly')),
    day TEXT NOT NULL,
    offset INTEGER NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (kind, day)
  ) WITHOUT ROWID;
  CREATE TABLE usage_hourly (
    day TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('raw', 'hourly')),
    provider TEXT NOT NULL,
    account TEXT NOT NULL,
    hour INTEGER NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('proxy', 'harness')),
    requests INTEGER NOT NULL,
    input INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    cache_write_1h INTEGER NOT NULL,
    output INTEGER NOT NULL,
    PRIMARY KEY (day, origin, provider, account, hour, source)
  ) WITHOUT ROWID;
  CREATE INDEX usage_hourly_hour ON usage_hourly (hour);
  CREATE TABLE forecasts (day TEXT NOT NULL, at INTEGER NOT NULL, row TEXT NOT NULL);
  CREATE INDEX forecasts_at ON forecasts (at);
  CREATE TABLE outcomes (day TEXT NOT NULL, at INTEGER NOT NULL, row TEXT NOT NULL);
  CREATE INDEX outcomes_at ON outcomes (at);
  CREATE TABLE switch_refusals (day TEXT NOT NULL, at INTEGER NOT NULL, row TEXT NOT NULL);
  CREATE INDEX switch_refusals_at ON switch_refusals (at);
  CREATE TABLE written_ids (day TEXT NOT NULL, id TEXT NOT NULL PRIMARY KEY, at INTEGER NOT NULL);
  CREATE INDEX written_ids_at ON written_ids (at);
  CREATE TABLE item_logins (
    day TEXT NOT NULL,
    at INTEGER NOT NULL,
    item TEXT NOT NULL,
    account TEXT,
    cause TEXT NOT NULL CHECK (cause IN ('read', 'switch', 'inbound'))
  );
  CREATE INDEX item_logins_at ON item_logins (at);
  CREATE TABLE proxied_sessions (day TEXT NOT NULL, session TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX proxied_sessions_at ON proxied_sessions (at);
  `,
];

/** The schema version this build writes. */
export const USAGE_STORE_VERSION = MIGRATIONS.length;

/** `usage_hourly.account` of use whose account is not known: the column takes no NULL. */
const UNKNOWN_ACCOUNT = "";

/** One account's usage in one hour from one source, summed. */
export interface HourlyUsage {
  provider: string;
  /** null: use of an account of the pool, not known which. */
  accountId: string | null;
  /** The hour's start, epoch ms. */
  hour: number;
  /** `proxy`: requests claudish served; `harness`: Claude Code's own, from its transcripts. */
  source: "proxy" | "harness";
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  output: number;
}

/** What the transcript feeder needs from the ledger: the same facts its raw read gave. */
export interface FeederFacts {
  observations: Array<{
    at: number;
    item: string;
    accountId: string | null;
    cause: "read" | "switch" | "inbound";
  }>;
  /** Harness row ids, and `h:<upstreamRequestId>` of each proxied Claude response. */
  written: Set<string>;
  /** Each proxied Claude session's response times. */
  proxiedSessions: Map<string, number[]>;
}

export interface SyncResult {
  /** Complete lines consumed. */
  lines: number;
  /** Complete lines that were not valid rows. */
  skipped: number;
  /** false: the byte budget ran out; the next sync continues. */
  done: boolean;
}

/** A schema newer than this build: the file is left alone. */
export class NewerUsageStoreError extends Error {
  constructor(version: number) {
    super(`usage store schema ${version} is newer than ${USAGE_STORE_VERSION}`);
    this.name = "NewerUsageStoreError";
  }
}

/** Is `err` SQLite saying the file is not a usable database? */
export function isCorruption(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  const text = `${String(e?.code ?? "")} ${String(e?.message ?? err)}`;
  return /SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed|quick_check/i.test(text);
}

function listDays(dir: string): string[] {
  try {
    return readdirSync(dir)
      .map((name) => DAY_FILE.exec(name)?.[1])
      .filter((day): day is string => day !== undefined)
      .sort();
  } catch {
    return [];
  }
}

/** Read `[from, from + max)` of `path`; null when the file is gone. */
function readRange(
  path: string,
  from: number,
  max: number
): { size: number; bytes: Buffer } | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const length = Math.max(0, Math.min(size - from, max));
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, bytes, read, length - read, from + read);
      if (n <= 0) break;
      read += n;
    }
    return { size, bytes: bytes.subarray(0, read) };
  } finally {
    closeSync(fd);
  }
}

type Bucket = HourlyUsage;

interface Batch {
  buckets: Map<string, Bucket>;
  forecasts: Array<{ at: number; row: string }>;
  outcomes: Array<{ at: number; row: string }>;
  refusals: Array<{ at: number; row: string }>;
  written: Map<string, number>;
  /** Has an earlier sync counted this request already? */
  isWritten: (id: string) => boolean;
  logins: Array<{ at: number; item: string; account: string | null; cause: string }>;
  proxied: Array<{ session: string; at: number }>;
  lines: number;
  skipped: number;
}

function emptyBatch(isWritten: Batch["isWritten"] = () => false): Batch {
  return {
    buckets: new Map(),
    forecasts: [],
    outcomes: [],
    refusals: [],
    written: new Map(),
    isWritten,
    logins: [],
    proxied: [],
    lines: 0,
    skipped: 0,
  };
}

function addUsage(batch: Batch, u: Omit<HourlyUsage, "hour"> & { at: number }): void {
  const hour = Math.floor(u.at / HOUR_MS) * HOUR_MS;
  const key = `${u.provider}\u0000${u.accountId ?? UNKNOWN_ACCOUNT}\u0000${hour}\u0000${u.source}`;
  const b = batch.buckets.get(key);
  if (!b) {
    batch.buckets.set(key, {
      provider: u.provider,
      accountId: u.accountId,
      hour,
      source: u.source,
      requests: u.requests,
      input: u.input,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
      cacheWrite1h: u.cacheWrite1h,
      output: u.output,
    });
    return;
  }
  b.requests += u.requests;
  b.input += u.input;
  b.cacheRead += u.cacheRead;
  b.cacheWrite += u.cacheWrite;
  b.cacheWrite1h += u.cacheWrite1h;
  b.output += u.output;
}

/** One validated row into the batch. Raw rows feed everything; hourly rows only the usage. */
function addRow(batch: Batch, row: LedgerRow, origin: "raw" | "hourly"): void {
  switch (row.kind) {
    case "response":
      if (origin !== "raw") return;
      addUsage(batch, {
        provider: row.provider,
        accountId: row.accountId,
        at: row.at,
        source: "proxy",
        requests: 1,
        input: row.inTok,
        cacheRead: row.cacheReadTok,
        cacheWrite: row.cacheWriteTok,
        cacheWrite1h: row.cacheWrite1hTok ?? 0,
        output: row.outTok,
      });
      if (row.provider === "native-anthropic") {
        if (row.upstreamRequestId) {
          batch.written.set(`h:${row.upstreamRequestId}`, row.at);
        }
        if (row.session) batch.proxied.push({ session: row.session, at: row.at });
      }
      return;
    case "harness-usage":
      if (origin !== "raw") return;
      // A run that lost the feed's lock may have written a request another run wrote too.
      if (batch.written.has(row.id) || batch.isWritten(row.id)) return;
      addUsage(batch, {
        provider: row.provider,
        accountId: row.accountId,
        at: row.at,
        source: "harness",
        requests: 1,
        input: row.tokens.input,
        cacheRead: row.tokens.cacheRead,
        cacheWrite: row.tokens.cacheWrite,
        cacheWrite1h: row.tokens.cacheWrite1h ?? 0,
        output: row.tokens.output,
      });
      batch.written.set(row.id, row.at);
      return;
    case "rollup":
    case "harness-rollup":
      if (origin !== "hourly") return;
      addUsage(batch, {
        provider: row.provider,
        accountId: row.accountId,
        at: row.hour,
        source: row.kind === "rollup" ? "proxy" : "harness",
        requests: row.n,
        input: row.tokens.input,
        cacheRead: row.tokens.cacheRead,
        cacheWrite: row.tokens.cacheWrite,
        cacheWrite1h: row.tokens.cacheWrite1h ?? 0,
        output: row.tokens.output,
      });
      return;
    case "item-login":
      if (origin !== "raw") return;
      batch.logins.push({ at: row.at, item: row.item, account: row.accountId, cause: row.cause });
      return;
    case "forecast":
      if (origin === "raw") batch.forecasts.push({ at: row.at, row: JSON.stringify(row) });
      return;
    case "outcome":
      if (origin === "raw") batch.outcomes.push({ at: row.at, row: JSON.stringify(row) });
      return;
    case "switch-refused":
      if (origin === "raw") batch.refusals.push({ at: row.at, row: JSON.stringify(row) });
      return;
    // Read from the file itself (`hourlyMark`), where it stands for the whole day.
    case "harness-read":
      return;
    default:
      return;
  }
}

/** Leave out of a batch the use Claude Code made on its own login. */
function dropHarness(batch: Batch): void {
  for (const [key, bucket] of batch.buckets) {
    if (bucket.source === "harness") batch.buckets.delete(key);
  }
}

function parseInto(batch: Batch, text: string, origin: "raw" | "hourly"): void {
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    batch.lines++;
    const row = parseLedgerRow(line);
    if (row) addRow(batch, row, origin);
    else batch.skipped++;
  }
}

/** One open store. Every method but {@link close} may throw; callers fall back to the ledger. */
export class UsageStore {
  private constructor(
    private readonly db: Database,
    private readonly env: NodeJS.ProcessEnv,
    readonly path: string
  ) {}

  /**
   * Open (creating and migrating) the file at `path`, waiting up to `busyMs` for another writer.
   * Throws on corruption or a newer schema.
   */
  static openAt(path: string, env: NodeJS.ProcessEnv, busyMs = BUSY_TIMEOUT_MS): UsageStore {
    if (!existsSync(path)) {
      mkdirSync(usageDir(env), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "a", 0o600));
    }
    const db = new Database(path, { create: true, readwrite: true });
    try {
      db.run(`PRAGMA busy_timeout = ${busyMs}`);
      // Changing the journal mode and the first migration can answer SQLITE_BUSY at once while
      // another process opens the same new file: SQLite skips the busy handler there.
      whileBusy(() => {
        const check = db.query("PRAGMA quick_check").get() as Record<string, unknown> | null;
        const verdict = check ? Object.values(check)[0] : null;
        if (verdict !== "ok") throw new Error(`quick_check: ${String(verdict)}`);
        const mode = db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
        if (mode?.journal_mode !== "wal") db.run("PRAGMA journal_mode = WAL");
        db.run("PRAGMA synchronous = NORMAL");
        migrate(db);
      }, busyMs);
      for (const suffix of ["-wal", "-shm"]) {
        try {
          chmodSync(`${path}${suffix}`, 0o600);
        } catch {
          /* not created yet */
        }
      }
      return new UsageStore(db, env, path);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  /** How long a write of this connection waits for another writer. */
  setBusyTimeout(ms: number): void {
    this.db.run(`PRAGMA busy_timeout = ${ms}`);
  }

  /** The schema version recorded in the file. */
  version(): number {
    return schemaVersion(this.db);
  }

  /** Consume the ledger lines this store has not seen yet, up to `maxBytes`. */
  sync(o: { now?: number; maxBytes?: number } = {}): SyncResult {
    const now = o.now ?? Date.now();
    let budget = o.maxBytes ?? SYNC_MAX_BYTES;
    const result: SyncResult = { lines: 0, skipped: 0, done: true };
    const raw = listDays(usageRawDir(this.env));
    const rawSet = new Set(raw);
    for (const day of listDays(usageHourlyDir(this.env))) {
      if (rawSet.has(day)) continue;
      this.syncHourlyDay(day, result);
    }
    for (const day of raw) {
      if (budget <= 0) {
        result.done = false;
        break;
      }
      const used = this.syncRawDay(day, budget, result);
      budget -= used.bytes;
      if (!used.complete) result.done = false;
    }
    for (const day of listDays(usageHourlyDir(this.env))) this.syncRereadDay(day);
    this.prune(now);
    return result;
  }

  /** A raw day's new complete lines, in one write transaction. */
  private syncRawDay(
    day: string,
    budget: number,
    result: SyncResult
  ): { bytes: number; complete: boolean } {
    const path = usageRawPath(day, this.env);
    let bytes = 0;
    let complete = true;
    this.db
      .transaction(() => {
        const rec = this.fileOf("raw", day);
        let offset = rec?.offset ?? 0;
        const read = readRange(path, offset, budget);
        if (read === null) return;
        if (read.size < offset) {
          // Replaced or truncated: the day is counted again from its first byte.
          this.resetDay(day, "raw");
          offset = 0;
          const again = readRange(path, 0, budget);
          if (again === null) return;
          read.size = again.size;
          read.bytes = again.bytes;
        }
        // The day may have been counted from its hourly file before its raw segment was seen.
        if (rec === null) this.resetDay(day, "hourly");
        const nl = read.bytes.lastIndexOf(0x0a);
        complete = offset + read.bytes.length >= read.size;
        if (nl < 0) {
          bytes = read.bytes.length;
          if (rec === null) this.setFile("raw", day, offset, read.size);
          return;
        }
        const known = this.db.query("SELECT 1 FROM written_ids WHERE id = ?");
        const batch = emptyBatch((id) => known.get(id) !== null);
        parseInto(batch, read.bytes.subarray(0, nl + 1).toString("utf8"), "raw");
        if (this.fileOf("hourly", day)) dropHarness(batch);
        this.write(day, "raw", batch);
        this.setFile("raw", day, offset + nl + 1, read.size);
        bytes = nl + 1;
        result.lines += batch.lines;
        result.skipped += batch.skipped;
      })
      .immediate();
    return { bytes: Math.max(bytes, 1), complete };
  }

  /** A day known only from its hourly rollup file; counted again when the file changed. */
  private syncHourlyDay(day: string, result: SyncResult): void {
    this.db
      .transaction(() => {
        if (this.fileOf("raw", day)) return;
        const read = this.newHourly(day);
        if (read === null) return;
        this.resetDay(day, "hourly");
        const batch = emptyBatch();
        parseInto(batch, read.bytes.toString("utf8"), "hourly");
        this.write(day, "hourly", batch);
        this.setFile("hourly", day, read.size, read.size);
        result.lines += batch.lines;
        result.skipped += batch.skipped;
      })
      .immediate();
  }

  /**
   * A raw day whose transcripts were read a second time: its `harness` usage is replaced as a
   * whole by that of its hourly file, in one write transaction, once per version of the file.
   */
  private syncRereadDay(day: string): void {
    const mark = hourlyMark(day, this.env);
    if (!mark?.reread) return;
    this.db
      .transaction(() => {
        if (!this.fileOf("raw", day)) return;
        const read = this.newHourly(day);
        if (read === null) return;
        const batch = emptyBatch();
        parseInto(batch, read.bytes.toString("utf8"), "hourly");
        for (const [key, bucket] of batch.buckets) {
          if (bucket.source !== "harness") batch.buckets.delete(key);
        }
        this.db.query("DELETE FROM usage_hourly WHERE day = ? AND source = 'harness'").run(day);
        this.write(day, "hourly", batch);
        this.setFile("hourly", day, read.size, read.size);
      })
      .immediate();
  }

  /**
   * A day's hourly file; null when it is gone, or was counted at this size already. Asked for every
   * such day at each sync, so an unchanged file is not read.
   */
  private newHourly(day: string): { size: number; bytes: Buffer } | null {
    const path = usageHourlyPath(day, this.env);
    let size: number;
    try {
      ({ size } = statSync(path));
    } catch {
      return null;
    }
    if (this.fileOf("hourly", day)?.size === size) return null;
    return readRange(path, 0, Number.MAX_SAFE_INTEGER);
  }

  /** What was consumed of one day's file; null when nothing was. */
  private fileOf(kind: "raw" | "hourly", day: string): { offset: number; size: number } | null {
    return this.db
      .query("SELECT offset, size FROM ledger_files WHERE kind = ? AND day = ?")
      .get(kind, day) as { offset: number; size: number } | null;
  }

  private setFile(kind: "raw" | "hourly", day: string, offset: number, size: number): void {
    this.db
      .query(
        "INSERT INTO ledger_files (kind, day, offset, size) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT (kind, day) DO UPDATE SET offset = excluded.offset, size = excluded.size"
      )
      .run(kind, day, offset, size);
  }

  /** Forget what one day's file of `origin` contributed. */
  private resetDay(day: string, origin: "raw" | "hourly"): void {
    this.db.query("DELETE FROM usage_hourly WHERE day = ? AND origin = ?").run(day, origin);
    this.db.query("DELETE FROM ledger_files WHERE kind = ? AND day = ?").run(origin, day);
    if (origin === "raw") {
      for (const table of [
        "forecasts",
        "outcomes",
        "switch_refusals",
        "written_ids",
        "item_logins",
        "proxied_sessions",
      ]) {
        this.db.query(`DELETE FROM ${table} WHERE day = ?`).run(day);
      }
    }
  }

  private write(day: string, origin: "raw" | "hourly", batch: Batch): void {
    const usage = this.db.query(
      `INSERT INTO usage_hourly
         (day, origin, provider, account, hour, source, requests, input, cache_read, cache_write, cache_write_1h, output)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (day, origin, provider, account, hour, source) DO UPDATE SET
         requests = requests + excluded.requests,
         input = input + excluded.input,
         cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write,
         cache_write_1h = cache_write_1h + excluded.cache_write_1h,
         output = output + excluded.output`
    );
    for (const b of batch.buckets.values()) {
      usage.run(
        day,
        origin,
        b.provider,
        b.accountId ?? UNKNOWN_ACCOUNT,
        b.hour,
        b.source,
        b.requests,
        b.input,
        b.cacheRead,
        b.cacheWrite,
        b.cacheWrite1h,
        b.output
      );
    }
    const forecast = this.db.query("INSERT INTO forecasts (day, at, row) VALUES (?, ?, ?)");
    for (const f of batch.forecasts) forecast.run(day, f.at, f.row);
    const outcome = this.db.query("INSERT INTO outcomes (day, at, row) VALUES (?, ?, ?)");
    for (const f of batch.outcomes) outcome.run(day, f.at, f.row);
    const refusal = this.db.query("INSERT INTO switch_refusals (day, at, row) VALUES (?, ?, ?)");
    for (const f of batch.refusals) refusal.run(day, f.at, f.row);
    const id = this.db.query("INSERT OR IGNORE INTO written_ids (day, id, at) VALUES (?, ?, ?)");
    for (const [written, at] of batch.written) id.run(day, written, at);
    const login = this.db.query(
      "INSERT INTO item_logins (day, at, item, account, cause) VALUES (?, ?, ?, ?, ?)"
    );
    for (const l of batch.logins) login.run(day, l.at, l.item, l.account, l.cause);
    const proxied = this.db.query(
      "INSERT INTO proxied_sessions (day, session, at) VALUES (?, ?, ?)"
    );
    for (const p of batch.proxied) proxied.run(day, p.session, p.at);
  }

  private prune(now: number): void {
    const history = now - STORE_HISTORY_DAYS * DAY_MS;
    const facts = now - FEEDER_FACTS_DAYS * DAY_MS;
    this.db
      .transaction(() => {
        this.db.query("DELETE FROM usage_hourly WHERE hour < ?").run(history);
        this.db.query("DELETE FROM forecasts WHERE at < ?").run(history);
        this.db.query("DELETE FROM outcomes WHERE at < ?").run(history);
        this.db.query("DELETE FROM switch_refusals WHERE at < ?").run(history);
        this.db.query("DELETE FROM written_ids WHERE at < ?").run(facts);
        this.db.query("DELETE FROM item_logins WHERE at < ?").run(now - ITEM_LOGIN_DAYS * DAY_MS);
        this.db.query("DELETE FROM proxied_sessions WHERE at < ?").run(facts);
      })
      .immediate();
  }

  /** Hourly usage in `[sinceMs, untilMs)`, per provider, account, hour and source. */
  hourly(q: { provider?: string; sinceMs: number; untilMs?: number }): HourlyUsage[] {
    const rows = this.db
      .query(
        `SELECT provider, account, hour, source,
                SUM(requests) AS requests, SUM(input) AS input, SUM(cache_read) AS cache_read,
                SUM(cache_write) AS cache_write, SUM(cache_write_1h) AS cache_write_1h,
                SUM(output) AS output
           FROM usage_hourly
          WHERE hour >= ? AND hour < ? AND (? IS NULL OR provider = ?)
          GROUP BY provider, account, hour, source
          ORDER BY hour, provider, account, source`
      )
      .all(
        q.sinceMs,
        q.untilMs ?? Number.MAX_SAFE_INTEGER,
        q.provider ?? null,
        q.provider ?? null
      ) as Array<Record<string, number | string>>;
    return rows.map((r) => ({
      provider: String(r.provider),
      accountId: r.account === UNKNOWN_ACCOUNT ? null : String(r.account),
      hour: Number(r.hour),
      source: r.source === "harness" ? "harness" : "proxy",
      requests: Number(r.requests),
      input: Number(r.input),
      cacheRead: Number(r.cache_read),
      cacheWrite: Number(r.cache_write),
      cacheWrite1h: Number(r.cache_write_1h),
      output: Number(r.output),
    }));
  }

  /** The first hour with usage of `provider`; null with none. */
  firstHour(provider: string): number | null {
    const row = this.db
      .query("SELECT MIN(hour) AS hour FROM usage_hourly WHERE provider = ?")
      .get(provider) as { hour: number | null } | null;
    return row?.hour ?? null;
  }

  /** The `forecast` rows in `[sinceMs, untilMs)`, oldest first, each validated again. */
  forecasts(q: { sinceMs: number; untilMs?: number }): Array<
    Extract<LedgerRow, { kind: "forecast" }>
  > {
    return this.rowsOf("forecasts", q).filter(
      (r): r is Extract<LedgerRow, { kind: "forecast" }> => r.kind === "forecast"
    );
  }

  /** The `outcome` rows in `[sinceMs, untilMs)`, oldest first, each validated again. */
  outcomes(q: { sinceMs: number; untilMs?: number }): Array<
    Extract<LedgerRow, { kind: "outcome" }>
  > {
    return this.rowsOf("outcomes", q).filter(
      (r): r is Extract<LedgerRow, { kind: "outcome" }> => r.kind === "outcome"
    );
  }

  /** The `switch-refused` rows in `[sinceMs, untilMs)`, oldest first, each validated again. */
  switchRefusals(q: {
    sinceMs: number;
    untilMs?: number;
  }): Array<Extract<LedgerRow, { kind: "switch-refused" }>> {
    return this.rowsOf("switch_refusals", q).filter(
      (r): r is Extract<LedgerRow, { kind: "switch-refused" }> => r.kind === "switch-refused"
    );
  }

  /** Every item login from `sinceMs` on, oldest first. */
  itemLogins(sinceMs: number): FeederFacts["observations"] {
    return this.feederFacts(sinceMs).observations;
  }

  private rowsOf(
    table: "forecasts" | "outcomes" | "switch_refusals",
    q: { sinceMs: number; untilMs?: number }
  ): LedgerRow[] {
    const rows = this.db
      .query(`SELECT row FROM ${table} WHERE at >= ? AND at < ? ORDER BY at, rowid`)
      .all(q.sinceMs, q.untilMs ?? Number.MAX_SAFE_INTEGER) as Array<{ row: string }>;
    return rows.map((r) => parseLedgerRow(r.row)).filter((r): r is LedgerRow => r !== null);
  }

  /** The transcript feeder's facts from `sinceMs` on, as its raw ledger read gave them. */
  feederFacts(sinceMs: number): FeederFacts {
    const observations = (
      this.db
        .query("SELECT at, item, account, cause FROM item_logins WHERE at >= ? ORDER BY day, rowid")
        .all(sinceMs) as Array<{ at: number; item: string; account: string | null; cause: string }>
    ).map((r) => ({
      at: r.at,
      item: r.item,
      accountId: r.account,
      cause: (r.cause === "switch" || r.cause === "inbound" ? r.cause : "read") as
        | "read"
        | "switch"
        | "inbound",
    }));
    const written = new Set(
      (
        this.db.query("SELECT id FROM written_ids WHERE at >= ?").all(sinceMs) as Array<{
          id: string;
        }>
      ).map((r) => r.id)
    );
    const proxiedSessions = new Map<string, number[]>();
    for (const r of this.db
      .query("SELECT session, at FROM proxied_sessions WHERE at >= ? ORDER BY day, rowid")
      .all(sinceMs) as Array<{ session: string; at: number }>) {
      const times = proxiedSessions.get(r.session) ?? [];
      times.push(r.at);
      proxiedSessions.set(r.session, times);
    }
    return { observations, written, proxiedSessions };
  }
}

/** Is `err` SQLite's busy answer? */
function isBusy(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return /SQLITE_BUSY|database is locked/.test(
    `${String(e?.code ?? "")} ${String(e?.message ?? "")}`
  );
}

/** Run `work` again while SQLite answers busy, for up to `busyMs`. */
function whileBusy(work: () => void, busyMs: number): void {
  const deadline = Date.now() + busyMs;
  for (;;) {
    try {
      work();
      return;
    } catch (err) {
      if (!isBusy(err) || Date.now() >= deadline) throw err;
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        10 + Math.floor(Math.random() * 20)
      );
    }
  }
}

function schemaVersion(db: Database): number {
  const row = db.query("SELECT MAX(version) AS v FROM schema_migrations").get() as {
    v: number | null;
  } | null;
  return row?.v ?? 0;
}

/** Apply every migration this file lacks, each in its own write transaction. */
function migrate(db: Database): void {
  db.run(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)"
  );
  const found = schemaVersion(db);
  if (found > USAGE_STORE_VERSION) throw new NewerUsageStoreError(found);
  for (let v = found + 1; v <= USAGE_STORE_VERSION; v++) {
    db.transaction(() => {
      // Another process may have applied it while this one waited for the lock.
      if (schemaVersion(db) >= v) return;
      db.run(MIGRATIONS[v - 1] as string);
      db.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        v,
        Date.now()
      );
    }).immediate();
  }
}

const open = new Map<string, UsageStore>();

/** Syncs this many budgets at most per call: a first build of a large ledger completes in one. */
const SYNC_PASSES_MAX = 8;

/** Sync until nothing is left, up to {@link SYNC_PASSES_MAX} byte budgets. */
function syncFully(store: UsageStore, o: { now?: number; maxBytes?: number }): void {
  for (let i = 0; i < SYNC_PASSES_MAX; i++) if (store.sync(o).done) return;
}

/** A test with no pinned accounts directory would open the user's real store: never. */
function realStoreInTest(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "test" && !env.CLAUDISH_ACCOUNTS_DIR;
}

/** Move a corrupt store (and its WAL) aside; one aside copy is kept for diagnosis. */
function moveAside(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      renameSync(`${path}${suffix}`, `${path}.corrupt${suffix}`);
    } catch {
      /* absent */
    }
  }
}

/**
 * This process's store for `env`, opened once and synced on each call. Null
 * when no store can be used now (a newer schema, the rebuild lock held by
 * another process, a disk error): the caller reads the ledger instead. A
 * corrupt file is moved aside and rebuilt from the ledger. With `wait: false` another process that is
 * writing or recovering the file is not waited for: null at once. Never throws.
 */
export function usageStore(
  env: NodeJS.ProcessEnv = process.env,
  o: { now?: number; maxBytes?: number; wait?: boolean } = {}
): UsageStore | null {
  if (realStoreInTest(env)) return null;
  const busyMs = o.wait === false ? 0 : BUSY_TIMEOUT_MS;
  const path = usageStorePath(env);
  let store = open.get(path) ?? null;
  try {
    if (store === null) {
      store = openOrRecover(path, env, busyMs);
      if (store === null) return null;
      open.set(path, store);
    }
    store.setBusyTimeout(busyMs);
    syncFully(store, o);
    store.setBusyTimeout(BUSY_TIMEOUT_MS);
    return store;
  } catch (err) {
    store?.close();
    open.delete(path);
    if (isCorruption(err)) {
      let recovered: UsageStore | null = null;
      try {
        recovered = recover(path, env, busyMs);
        if (recovered === null) return null;
        syncFully(recovered, o);
        open.set(path, recovered);
        return recovered;
      } catch {
        recovered?.close();
        return null;
      }
    }
    log(`[usage-store] not used: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
    return null;
  }
}

function openOrRecover(path: string, env: NodeJS.ProcessEnv, busyMs: number): UsageStore | null {
  try {
    return UsageStore.openAt(path, env, busyMs);
  } catch (err) {
    if (err instanceof NewerUsageStoreError) {
      log(`[usage-store] not used: ${err.message}`);
      return null;
    }
    if (isCorruption(err)) return recover(path, env, busyMs);
    throw err;
  }
}

/**
 * Under the store's lock: open again (another process may have recovered it
 * already), else move the file aside and start an empty one the next sync
 * fills from the ledger. Null when the lock is held elsewhere, at once with `busyMs` 0.
 */
function recover(path: string, env: NodeJS.ProcessEnv, busyMs: number): UsageStore | null {
  let lock: ReturnType<typeof acquireFileLockSync>;
  try {
    lock = acquireFileLockSync(`${path}.lock`, {
      staleMs: 30_000,
      waitMs: Math.min(busyMs, 2_000),
    });
  } catch (err) {
    if (!(err instanceof FileLockUnavailableError)) throw err;
    return null;
  }
  try {
    try {
      return UsageStore.openAt(path, env, busyMs);
    } catch (err) {
      if (!isCorruption(err)) throw err;
    }
    log("[usage-store] the store was corrupt; moved aside and rebuilt from the ledger");
    moveAside(path);
    return UsageStore.openAt(path, env, busyMs);
  } finally {
    lock.release();
  }
}

/**
 * Delete the store and build it again from the ledger, to completion. Returns
 * the fresh store, or null when it could not be built.
 */
export function rebuildUsageStore(
  env: NodeJS.ProcessEnv = process.env,
  o: { now?: number } = {}
): UsageStore | null {
  if (realStoreInTest(env)) return null;
  const path = usageStorePath(env);
  open.get(path)?.close();
  open.delete(path);
  let lock: ReturnType<typeof acquireFileLockSync>;
  try {
    lock = acquireFileLockSync(`${path}.lock`, { staleMs: 30_000, waitMs: 5_000 });
  } catch {
    return null;
  }
  try {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    const store = UsageStore.openAt(path, env);
    for (let i = 0; i < 1_000; i++) if (store.sync({ now: o.now ?? Date.now() }).done) break;
    open.set(path, store);
    return store;
  } catch (err) {
    log(
      `[usage-store] the rebuild failed: ${String((err as Error)?.message ?? err).slice(0, 160)}`
    );
    return null;
  } finally {
    lock.release();
  }
}

/** Tests: close every store this process opened. */
export function _closeUsageStoresForTests(): void {
  for (const store of open.values()) store.close();
  open.clear();
}

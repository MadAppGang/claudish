import { expect, onTestFinished, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LedgerRow } from "../ledger/ledger-row.js";
import type { ReadInterval } from "./cursor.js";
import type { ReadCursor } from "./day-read.js";

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.UTC(2026, 11, 26);
const CLOSED = NOW - 3 * D;
const recordAt = CLOSED + 12 * H;
const item = "aabbccdd";
const other = "eeff0011";
const accountId = "aaaaaaaaaaaa";
const provider = "native-anthropic";
const model = "claude-sonnet-4-6";
const session = "7b120401-8277-4b12-b5ca-19fa8bd6fe22";
const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const line = (row: object) => JSON.stringify(row) + "\n";
const tokens = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });
const observation = (at: number, key = item): LedgerRow => ({
  v: 1,
  kind: "item-login",
  provider,
  item: key,
  accountId,
  cause: "read",
  at,
});
const harnessRow = (
  at: number,
  requestId: string,
  input: number
): Extract<LedgerRow, { kind: "harness-usage" }> => ({
  v: 1,
  kind: "harness-usage",
  provider,
  item,
  accountId,
  session,
  model,
  id: "h:" + requestId,
  tokens: tokens(input),
  at,
});
const transcriptLine = (at: number, requestId: string, input: number) =>
  line({
    type: "assistant",
    requestId,
    timestamp: new Date(at).toISOString(),
    sessionId: session,
    message: { model, usage: { input_tokens: input, output_tokens: 0 } },
  });
/** A cursor names a transcript by 16 hex digits; it drops any other name. */
const fileKey = "0123456789abcdef";
const knownFile = (key: string) => ({ dev: 1, ino: 1, size: 100, offset: 100, item: key });

async function scratch() {
  const home = mkdtempSync(join(tmpdir(), "claudish-corrections-home-"));
  const accountsDir = mkdtempSync(join(home, "accounts-"));
  const configDir = join(home, ".claude");
  const overrides = {
    HOME: home,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDISH_ACCOUNTS_DIR: accountsDir,
    CLAUDISH_ALLOWANCE_LEDGER: "on",
    CLAUDISH_DISABLE_KEYCHAIN: "1",
    CLAUDISH_DISABLE_OP: "1",
    CLAUDISH_DISABLE_CATALOG_WARM: "1",
    CLAUDISH_DISABLE_BUNDLED_LIST: "1",
  };
  const previous = Object.entries(overrides).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, overrides);
  const store = await import("../usage-store/usage-store.js");
  onTestFinished(() => {
    store._closeUsageStoresForTests();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  const feeder = await import("./feeder.js");
  const rereader = await import("./reread.js");
  const writer = await import("../ledger/ledger-writer.js");
  const { buildResponseRow, parseLedgerRow } = await import("../ledger/ledger-row.js");
  const { hourlyMark } = await import("../ledger/hourly-mark.js");
  writer._resetLedgerWriterForTests();
  // A service that another file started in this process can still count a request as running.
  writer.setLedgerIdleProbe(null);
  rereader._forgetFailedRereadsForTests();

  const env = { ...process.env };
  const usage = join(accountsDir, "usage");
  const root = { item, dir: join(configDir, "projects") };
  const otherRoot = { item: other, dir: join(home, "other", "projects") };
  const transcript = join(root.dir, "session.jsonl");
  const cursorPath = join(usage, "harness-cursor.json");
  for (const path of [root.dir, otherRoot.dir, join(usage, "raw"), join(usage, "hourly")]) {
    mkdirSync(path, { recursive: true });
  }
  const raw = (at: number) => join(usage, "raw", isoDay(at) + ".jsonl");
  const hourly = (at: number) => join(usage, "hourly", isoDay(at) + ".jsonl");
  const summary = (at = CLOSED) => readFileSync(hourly(at), "utf8");
  const seed = (at: number, rows: LedgerRow[], compacted = false) => {
    for (const row of rows) expect(parseLedgerRow(JSON.stringify(row))).not.toBeNull();
    writeFileSync(raw(at), rows.map(line).join(""));
    if (compacted) writeFileSync(hourly(at), writer.rollupDay(isoDay(at), rows));
  };
  const saveCursor = (read: ReadCursor["read"] = {}, files: ReadCursor["files"] = {}) =>
    writeFileSync(cursorPath, line({ version: 1, files, read }));
  const writeTranscript = (text: string) => {
    writeFileSync(transcript, text);
    // Use the test clock for modification time so the feeder cannot skip an old file.
    utimesSync(transcript, new Date(NOW), new Date(NOW));
  };
  const feed = (now = NOW, roots = [root]) =>
    feeder.feedHarnessUsage({ roots, env: { home, accountsDir }, now, budgetMs: 5_000 });
  const reread = (roots = [root], now = NOW) =>
    rereader.harnessReread({ roots, env: { home, accountsDir }, budgetMs: 5_000 })(now);
  const totals = (at = CLOSED) =>
    summary(at)
      .split("\n")
      .map(parseLedgerRow)
      .flatMap((row) => (row?.kind === "harness-rollup" ? [[row.n, row.tokens.input]] : []));
  return {
    env,
    usage,
    root,
    otherRoot,
    raw,
    hourly,
    summary,
    totals,
    seed,
    saveCursor,
    cursorPath,
    writeTranscript,
    feed,
    reread,
    writer,
    buildResponseRow,
    parseLedgerRow,
    intervals: () => feeder.readIntervals(env),
    mark: (at = CLOSED) => hourlyMark(isoDay(at), env)?.complete,
    resetReread: rereader._forgetFailedRereadsForTests,
  };
}

const covers = { from: CLOSED, to: CLOSED + D };
const pastInterval = (days: number) => ({ from: CLOSED - (days + 1) * D, to: CLOSED - days * D });

test.each([
  {
    name: "transcripts last read 30 days before the target",
    otherRead: pastInterval(30),
    hasTranscript: true,
    otherLoginAt: CLOSED - 30 * D,
    baselineItem: true,
    unknown: false,
  },
  {
    name: "transcripts last read 3 days before the target",
    otherRead: pastInterval(3),
    hasTranscript: true,
    otherLoginAt: CLOSED - 3 * D,
    baselineItem: true,
    unknown: true,
  },
  {
    name: "transcripts last read exactly 7 days before the target",
    otherRead: pastInterval(7),
    hasTranscript: true,
    baselineItem: true,
    unknown: true,
  },
  {
    name: "an old read but a login row 3 days before the target",
    otherRead: pastInterval(30),
    hasTranscript: true,
    otherLoginAt: CLOSED - 3 * D,
    baselineItem: true,
    unknown: true,
  },
  {
    name: "empty folder with a login on the previous day",
    otherRead: pastInterval(1),
    hasTranscript: false,
    otherLoginAt: CLOSED - D,
    baselineItem: true,
    unknown: false,
  },
  {
    name: "the day's own login row for an item never read",
    hasTranscript: false,
    otherLoginAt: CLOSED + H,
    baselineItem: true,
    unknown: true,
  },
  {
    name: "no counted item",
    hasTranscript: false,
    baselineItem: false,
    unknown: true,
  },
] satisfies Array<{
  name: string;
  otherRead?: ReadInterval;
  hasTranscript: boolean;
  otherLoginAt?: number;
  baselineItem: boolean;
  unknown: boolean;
}>)("R1 unknown UTC hours: $name", async (example) => {
  const { unknownSpans } = await import("./day-read.js");
  const read = {
    ...(example.baselineItem ? { [item]: covers } : {}),
    ...(example.otherRead ? { [other]: example.otherRead } : {}),
  };
  const files = {
    ...(example.baselineItem ? { base: knownFile(item) } : {}),
    ...(example.hasTranscript ? { secondary: knownFile(other) } : {}),
  };
  const logins = [
    ...(example.baselineItem ? [{ at: CLOSED + H, key: item }] : []),
    ...(example.otherLoginAt !== undefined ? [{ at: example.otherLoginAt, key: other }] : []),
  ];
  // All 24 hours of the closed day are unknown together, or none are.
  const spans = unknownSpans({
    now: CLOSED + D,
    firstAt: CLOSED,
    cursor: { files, read },
    itemsOf: (from, to) => logins.filter(({ at }) => from <= at && at < to).map(({ key }) => key),
    marked: () => false,
  });
  const targetHours = Array.from({ length: 24 }, (_, i) => CLOSED + i * H);
  expect(
    targetHours.filter((at) => spans.some(({ from, to }) => from <= at && at < to)),
    example.name
  ).toEqual(example.unknown ? targetHours : []);
});

test.each([
  [30, true],
  [3, false],
] as const)(
  "R1 compaction waits as before and marks by the same coverage, a secondary read %i days old",
  async (days, whole) => {
    const s = await scratch();
    s.seed(CLOSED, [observation(recordAt)]);
    s.saveCursor({ [item]: covers, [other]: pastInterval(days) }, { [fileKey]: knownFile(other) });
    // The day ended 2 days ago: the secondary folder still holds it back, however old its read.
    expect(s.writer.compactUsageLedger({ now: NOW, env: s.env }).rolledUp).toEqual([]);
    // Seven days after its end it waits no longer; the mark says whether all of it was read.
    const later = CLOSED + 8 * D;
    expect(s.writer.compactUsageLedger({ now: later, env: s.env }).rolledUp).toEqual([
      isoDay(CLOSED),
    ]);
    expect(s.mark()).toBe(whole);
  }
);

test.each([
  [30, true],
  [3, false],
] as const)(
  "R1 repeated read requires only counted roots, secondary read %i days old",
  async (days, recovers) => {
    const s = await scratch();
    s.seed(CLOSED, [observation(recordAt - H / 2), observation(recordAt + H / 2)], true);
    s.saveCursor(
      { [item]: { from: CLOSED + D, to: NOW }, [other]: pastInterval(days) },
      { [fileKey]: knownFile(other) }
    );
    s.writeTranscript(transcriptLine(recordAt, "req_CorrectionRoot", 40));
    // This day's lone request contributes 40 input tokens; the recent missing root blocks all of it.
    expect((await s.reread()).days).toEqual(recovers ? [isoDay(CLOSED)] : []);
    expect(s.mark()).toBe(recovers);
    expect(s.totals()).toEqual(recovers ? [[1, 40]] : []);
  }
);

test("R2 a same-session proxy response only removes its own request id from the day's raw usage", async () => {
  const s = await scratch();
  const request = "req_CorrectionSameId";
  const proxied = s.buildResponseRow({
    provider,
    accountId,
    at: recordAt + 1,
    requestId: "correction-proxy",
    attempt: 0,
    label: null,
    planClass: null,
    session,
    model,
    reason: undefined,
    outcome: "ok",
    tokens: tokens(120),
    finalInput: 120,
    upstreamRequestId: request,
  });
  if (!proxied || proxied.upstreamRequestId !== request || proxied.session !== session) {
    throw new Error("Test data must retain both the proxied request id and its session");
  }
  s.seed(
    CLOSED,
    [
      observation(recordAt - H / 2),
      harnessRow(recordAt, "req_CorrectionOwn", 40),
      harnessRow(recordAt + 1, request, 120),
      proxied,
      observation(recordAt + H / 2),
    ],
    true
  );
  s.saveCursor();
  s.writeTranscript(
    transcriptLine(recordAt, "req_CorrectionOwn", 40) + transcriptLine(recordAt + 1, request, 120)
  );

  // Keep the distinct 40-token request; exclude the 120 already recorded by the proxy.
  const result = await s.reread();
  const proxyInputs = s
    .summary()
    .split("\n")
    .map(s.parseLedgerRow)
    .flatMap((row) => (row?.kind === "rollup" ? [row.tokens.input] : []));
  expect({ days: result.days, total: s.totals(), proxyInputs }).toEqual({
    days: [isoDay(CLOSED)],
    total: [[1, 40]],
    proxyInputs: [120],
  });
});

test("R3 a disappeared known root cannot extend coverage, unlike a missing unused root", async () => {
  const s = await scratch();
  const recent = { from: NOW - D, to: NOW - H };
  s.saveCursor({ [item]: recent }, { [fileKey]: knownFile(item) });
  for (const root of [s.root, s.otherRoot]) renameSync(root.dir, root.dir + "-away");

  await s.feed(NOW, [s.root]);
  const remained = s.intervals()[item];
  await s.feed(NOW, [s.otherRoot]);

  // The known root stops at its last read, one hour ago; the empty root covers the 48-hour backfill.
  expect({ remained, empty: s.intervals()[other] }).toEqual({
    remained: recent,
    empty: { from: NOW - 2 * D, to: NOW },
  });
});

test("R3 a disappeared known root cannot publish a full-read mark", async () => {
  const s = await scratch();
  s.seed(CLOSED, [observation(recordAt)], true);
  s.saveCursor({}, { [fileKey]: knownFile(item) });
  renameSync(s.root.dir, s.root.dir + "-away");
  const before = s.summary();

  // Zero complete days and no changed summary bytes while its transcript folder is absent.
  expect((await s.reread()).days).toEqual([]);
  expect(s.summary()).toBe(before);
  expect(s.mark()).toBe(false);
});

test.each([false, true])(
  "R4 a raw day that rejected a usage row cannot be read in full (full=%s)",
  async (full) => {
    const s = await scratch();
    // The transcript is 43 hours before the run, inside the 48-hour backfill, on a closed UTC day.
    const at = NOW - 43 * H;
    const end = NOW - D;
    const path = s.raw(at);
    s.seed(at, [observation(at - H / 2), observation(at + H / 2)]);
    const retainedBytes = statSync(path).size;
    if (full) truncateSync(path, s.writer.RAW_DAY_MAX_BYTES + 1);
    const before = statSync(path).size;
    s.writeTranscript(transcriptLine(at, "req_CorrectionCapacity", 40));
    await s.feed();
    await s.writer.flushUsageLedger();
    // With room, the 40-token request is appended and the whole 48-hour interval is known.
    const interval = s.intervals()[item];
    expect(statSync(path).size > before).toBe(!full);
    if (!full) {
      expect(interval).toEqual({ from: NOW - 2 * D, to: NOW });
      return;
    }
    const { readThrough } = await import("./day-read.js");
    const wasRead = readThrough(s.intervals(), [item], end - D, end);
    // Simulate wait-limit compaction on an incomplete day, retaining its raw observations.
    truncateSync(path, retainedBytes);
    writeFileSync(s.hourly(at), s.writer.rollupDay(isoDay(at), []));
    const result = await s.reread();
    // None of the 24 hours can count as complete before the reread recovers the one lost request.
    expect({ wasRead, recovered: result.days, mark: s.mark(at), totals: s.totals(at) }).toEqual({
      wasRead: false,
      recovered: [isoDay(at)],
      mark: true,
      totals: [[1, 40]],
    });
  }
);

test.each([
  { operation: "feed", takeover: true },
  { operation: "reread", takeover: true },
  { operation: "feed", takeover: false },
  { operation: "reread", takeover: false },
])(
  "R5 $operation publishes only while it holds the lock (takeover=$takeover)",
  async ({ operation, takeover }) => {
    const s = await scratch();
    const { takeFeedLock, releaseFeedLock } = await import("./feed-lock.js");
    const { acquireFileLockSync, readHolder } = await import("../file-lock.js");
    const probe = await takeFeedLock(s.env);
    if (probe === null || probe === "busy") throw new Error("Cannot take the test feed lock");
    const path = probe.path;
    releaseFeedLock(probe);

    const at = operation === "feed" ? NOW - H : recordAt;
    const closed = operation === "reread";
    const dayStart = closed ? CLOSED : NOW - D;
    s.seed(dayStart, [observation(at - H / 2), observation(at + H / 2)], closed);
    s.saveCursor();
    // The reader yields during this prefix, before it reaches the single 40-token request.
    const prefix = line({ type: "user", padding: "x".repeat(4_000) }).repeat(2_200);
    s.writeTranscript(prefix + transcriptLine(at, "req_CorrectionOwnership", 40));
    const before = {
      raw: readFileSync(s.raw(dayStart), "utf8"),
      cursor: readFileSync(s.cursorPath, "utf8"),
      summary: closed ? s.summary() : null,
    };
    const snapshot = () => ({
      raw: readFileSync(s.raw(dayStart), "utf8"),
      cursor: readFileSync(s.cursorPath, "utf8"),
      summary: closed ? s.summary() : null,
    });
    const run = () => (closed ? s.reread() : s.feed());
    if (!takeover) {
      await run();
      await s.writer.flushUsageLedger();
      // With the lock left in place, the single request contributes 40 input tokens.
      if (closed) {
        expect(s.totals()).toEqual([[1, 40]]);
        expect(s.mark()).toBe(true);
      } else {
        const rows = snapshot().raw.split("\n").map(s.parseLedgerRow);
        expect(
          rows.flatMap((row) => (row?.kind === "harness-usage" ? [row.tokens.input] : []))
        ).toEqual([40]);
        expect(snapshot().cursor).not.toBe(before.cursor);
      }
      return;
    }

    const pending = run();
    let finished = false;
    void pending.then(() => {
      finished = true;
    });
    let next: ReturnType<typeof acquireFileLockSync> | undefined;
    try {
      while (!finished && !readHolder(path))
        await new Promise<void>((resolve) => setImmediate(resolve));
      const previous = readHolder(path);
      if (!previous) throw new Error("Did not observe a lock during the read");
      // Reproduce the two visible effects of takeover: remove the old inode and take its path.
      renameSync(path, path + ".previous");
      next = acquireFileLockSync(path, { staleMs: 60_000 });
      expect(next.nonce).not.toBe(previous.nonce);
      await pending;
      await s.writer.flushUsageLedger();
      expect(next.holdsLock()).toBe(true);
      expect(snapshot(), "the former holder must publish no row, cursor, or summary").toEqual(
        before
      );
    } finally {
      await pending;
      next?.release();
    }
  }
);

test("R9 an unreadable root keeps its old interval before the 48-hour backfill", async () => {
  const s = await scratch();
  const old = { from: NOW - 4 * D, to: NOW - 3 * D };
  s.saveCursor({ [item]: old, [other]: old });
  chmodSync(s.root.dir, 0o000);
  try {
    expect(() => readdirSync(s.root.dir)).toThrow(/EACCES|EPERM/u);
    await s.feed(NOW, [s.root]);
  } finally {
    chmodSync(s.root.dir, 0o700);
  }
  await s.feed(NOW, [s.otherRoot]);

  // The unreadable interval stays day -4 through day -3. The empty readable root starts at day -2.
  expect(s.intervals()[item]).toEqual(old);
  expect(s.intervals()[other]).toEqual({ from: NOW - 2 * D, to: NOW });
});

test("R10 a repeated read leaves an undecided day untouched until a later observation resolves it", async () => {
  const s = await scratch();
  const midnight = CLOSED + D;
  const undecided = midnight - H / 2;
  s.seed(
    CLOSED,
    [observation(recordAt - H / 2), observation(recordAt + H / 2), observation(undecided - H / 2)],
    true
  );
  s.saveCursor();
  s.writeTranscript(
    transcriptLine(recordAt, "req_CorrectionDecided", 60) +
      transcriptLine(undecided, "req_CorrectionUndecided", 40)
  );

  // At 00:30 the 23:30 request has an observation at 23:00 and none after it yet.
  const before = s.summary();
  const first = await s.reread([s.root], midnight + H / 2);
  const firstSummary = s.summary();
  const firstMark = s.mark();
  // The next observation comes at 00:40, 1 h 40 min after the one before: inside the 2 h limit.
  s.seed(midnight, [observation(midnight + (2 * H) / 3)]);
  s.resetReread();
  const second = await s.reread([s.root], midnight + H);
  // The two requests land in separate UTC hours: 60 at 12:00 and 40 at 23:00.
  expect({
    firstDays: first.days,
    firstUnchanged: firstSummary === before,
    firstMark,
    secondDays: second.days,
    secondMark: s.mark(),
    totals: s.totals(),
  }).toEqual({
    firstDays: [],
    firstUnchanged: true,
    firstMark: false,
    secondDays: [isoDay(CLOSED)],
    secondMark: true,
    totals: [
      [1, 60],
      [1, 40],
    ],
  });
});

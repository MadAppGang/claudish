/**
 * What a feed does with an item whose folder is gone, a day whose raw file is full, an interval
 * that ended long ago, and a lock another process took over: it claims no time it did not read,
 * and writes nothing once the lock is not its own.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hourlyMark } from "../ledger/hourly-mark.js";
import { buildItemLoginRow } from "../ledger/ledger-row.js";
import {
  RAW_DAY_MAX_BYTES,
  compactUsageLedgerAsync,
  setLedgerIdleProbe,
} from "../ledger/ledger-writer.js";
import { harnessCursorPath, harnessFeedLockPath, usageRawDir, usageRawPath } from "../paths.js";
import { _closeUsageStoresForTests } from "../usage-store/usage-store.js";
import { feedHarnessUsage, harnessFeed, readIntervals } from "./feeder.js";

const ITEM = "0a1b2c3d";
const H = 3_600_000;
const DAY = 24 * H;
const TODAY = Date.UTC(2026, 11, 26);
const NOW = TODAY + 12 * H;

let scratch: string;
let projects: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  // A service that another file started in this process can still count a request as running.
  setLedgerIdleProbe(null);
  scratch = mkdtempSync(join(tmpdir(), "harness-incomplete-"));
  projects = join(scratch, "claude", "projects");
  env = { HOME: scratch, CLAUDISH_ACCOUNTS_DIR: join(scratch, "accounts") };
  mkdirSync(projects, { recursive: true });
  mkdirSync(usageRawDir(env), { recursive: true });
});
afterEach(() => {
  _closeUsageStoresForTests();
  rmSync(scratch, { recursive: true, force: true });
});

const feed = (now = NOW, budgetBytes?: number) =>
  feedHarnessUsage({
    roots: [{ dir: projects, item: ITEM }],
    env: { home: scratch, accountsDir: join(scratch, "accounts") },
    now,
    ...(budgetBytes === undefined ? {} : { budgetBytes }),
  });
const interval = () => readIntervals(env)[ITEM];
const cursorKeys = () =>
  Object.keys(JSON.parse(readFileSync(harnessCursorPath(env), "utf8")).files).sort();
const rawText = (at: number) => readFileSync(usageRawPath(dateOf(at), env), "utf8");
const dateOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The item held one account over the UTC day that starts at `start`. */
function loggedIn(start: number): void {
  const rows = Array.from({ length: 24 }, (_, i) =>
    buildItemLoginRow({ at: start + i * H, item: ITEM, accountId: "aaaaaaaaaaaa", cause: "read" })
  );
  appendFileSync(
    usageRawPath(dateOf(start), env),
    rows.map((row) => `${JSON.stringify(row)}\n`).join("")
  );
}

function transcript(name: string, usedAt: number[], modified = NOW): string {
  const path = join(projects, name);
  const lines = usedAt.map((at, i) =>
    JSON.stringify({
      type: "assistant",
      requestId: `req_${name.replace(/\W/g, "")}${i}`,
      timestamp: new Date(at).toISOString(),
      message: { model: "claude-opus-5", usage: { input_tokens: 1, output_tokens: 1 } },
    })
  );
  writeFileSync(path, lines.map((line) => `${line}\n`).join(""));
  utimesSync(path, modified / 1000, modified / 1000);
  return path;
}

describe("a transcript folder that is gone", () => {
  test("is not read while the cursor names its transcripts", async () => {
    transcript("a.jsonl", [], NOW - H);
    await feed();
    const read = interval();
    expect(read).toEqual({ from: NOW - 2 * DAY, to: NOW });
    renameSync(projects, `${projects}-away`);
    await feed(NOW + H);
    expect(interval()).toEqual(read);
    // The transcripts are still known: the folder is still not an empty one at the next feed.
    await feed(NOW + 2 * H);
    expect(interval()).toEqual(read);
    renameSync(`${projects}-away`, projects);
    await feed(NOW + 3 * H);
    expect(interval()).toEqual({ from: NOW - 2 * DAY, to: NOW + 3 * H });
  });

  describe("while a feed is part way through its transcripts", () => {
    /** One feed over the folder's listing; its first run stops before the older transcript. */
    const partWay = async () => {
      loggedIn(TODAY);
      transcript("a.jsonl", [], NOW - H);
      await feed();
      const newer = transcript("newer.jsonl", [TODAY + 5.5 * H], NOW + 2);
      const older = transcript("older.jsonl", [TODAY + 6.5 * H], NOW + 1);
      const run = harnessFeed({
        roots: [{ dir: projects, item: ITEM }],
        env: { home: scratch, accountsDir: join(scratch, "accounts") },
        budgetBytes: statSync(newer).size,
      });
      expect(await run(NOW + H)).toMatchObject({ rows: 1, budget: true });
      return { run, older };
    };

    test("is not read, and its transcripts stay known", async () => {
      const { run } = await partWay();
      renameSync(projects, `${projects}-away`);
      const known = cursorKeys();
      await run(NOW + H);
      expect(interval()).toEqual({ from: NOW - 2 * DAY, to: NOW });
      expect(cursorKeys()).toEqual(known);
      // Back again, the transcript that was not read is.
      renameSync(`${projects}-away`, projects);
      expect(await feed(NOW + 2 * H)).toMatchObject({ rows: 1 });
      expect(interval()).toEqual({ from: NOW - 2 * DAY, to: NOW + 2 * H });
    });

    test("is read when only one transcript of it was deleted", async () => {
      const { run, older } = await partWay();
      rmSync(older);
      const known = cursorKeys();
      await run(NOW + H);
      expect(interval()).toEqual({ from: NOW - 2 * DAY, to: NOW + H });
      expect(cursorKeys()).toHaveLength(known.length - 1);
    });
  });

  test("is an empty folder when no transcript of it was ever seen", async () => {
    rmSync(projects, { recursive: true });
    await feed();
    expect(interval()).toEqual({ from: NOW - 2 * DAY, to: NOW });
  });
});

test("an interval in the cursor that ends before it starts is ignored", async () => {
  transcript("a.jsonl", [], NOW - H);
  await feed();
  const path = harnessCursorPath(env);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  const write = (from: number, to: number) =>
    writeFileSync(path, JSON.stringify({ ...saved, read: { [ITEM]: { from, to } } }));
  write(NOW + 1, NOW);
  expect(readIntervals(env)).toEqual({});
  write(NOW, NOW);
  expect(interval()).toEqual({ from: NOW, to: NOW });
  // Kept, it would hold the next interval's start after the time that was read.
  write(NOW + 2 * DAY, NOW);
  await feed(NOW + H);
  expect(interval()).toEqual({ from: NOW + H - 2 * DAY, to: NOW + H });
});

test("an item that cannot be read keeps an interval that ended before the backfill window", async () => {
  transcript("a.jsonl", [], NOW - H);
  await feed();
  const read = interval();
  chmodSync(projects, 0);
  await feed(NOW + 5 * DAY);
  chmodSync(projects, 0o700);
  expect(interval()).toEqual(read);
});

describe("a day whose raw file is full", () => {
  /** Whole lines no reader knows, up to the size at which nothing more is appended. */
  function fill(start: number): void {
    const line = `${"x".repeat(1024 * 1024 - 1)}\n`;
    appendFileSync(usageRawPath(dateOf(start), env), line.repeat(RAW_DAY_MAX_BYTES / line.length));
  }

  test("is outside the interval when a request of it could not be written", async () => {
    const yesterday = TODAY - DAY;
    loggedIn(yesterday);
    loggedIn(TODAY);
    fill(yesterday);
    transcript("a.jsonl", [yesterday + 5.5 * H, TODAY + 5.5 * H]);
    await feed();
    expect(rawText(TODAY)).toContain("harness-usage");
    expect(interval()).toEqual({ from: TODAY, to: NOW });
  }, 20_000);

  test("is not marked as read when it is compacted before a stopped run goes on", async () => {
    const yesterday = TODAY - DAY;
    loggedIn(yesterday);
    loggedIn(TODAY);
    transcript("a.jsonl", [], NOW - H);
    await feed();
    fill(yesterday);
    // A transcript that turns up late, and one more the budget leaves for the next run.
    const late = transcript("late.jsonl", [yesterday + 5.5 * H], NOW + 2);
    transcript("rest.jsonl", [TODAY + 5.5 * H], NOW + 1);
    expect(await feed(NOW + H, statSync(late).size)).toMatchObject({ budget: true });
    expect(interval()).toEqual({ from: NOW - 2 * DAY, to: NOW });
    const day = dateOf(yesterday);
    expect((await compactUsageLedgerAsync({ now: TODAY + DAY, env })).rolledUp).toEqual([day]);
    expect(hourlyMark(day, env)?.complete).toBe(false);
  }, 20_000);

  test("stops the interval while that day still runs, and is behind it afterwards", async () => {
    loggedIn(TODAY);
    transcript("a.jsonl", [], TODAY + H);
    await feed(TODAY + 2 * H);
    const read = { from: TODAY + 2 * H - 2 * DAY, to: TODAY + 2 * H };
    expect(interval()).toEqual(read);
    fill(TODAY);
    transcript("b.jsonl", [TODAY + 5.5 * H]);
    await feed(NOW);
    expect(interval()).toEqual(read);
    await feed(NOW + H);
    expect(interval()).toEqual(read);
    await feed(TODAY + DAY + H);
    expect(interval()).toEqual({ from: TODAY + DAY, to: TODAY + DAY + H });
  }, 20_000);
});

test("a feed whose lock another process took over writes no row and no cursor", async () => {
  loggedIn(TODAY);
  transcript("a.jsonl", [TODAY + 5.5 * H]);
  const before = rawText(TODAY);
  const lock = harnessFeedLockPath(env);
  let taken = false;
  const takeOver = () => {
    if (!existsSync(lock)) return void setImmediate(takeOver);
    const holder = JSON.parse(readFileSync(lock, "utf8"));
    writeFileSync(lock, JSON.stringify({ ...holder, nonce: "another-process" }));
    taken = true;
  };
  takeOver();
  expect(await feed()).toMatchObject({ done: false, busy: true, rows: 0 });
  expect(taken).toBe(true);
  expect(rawText(TODAY)).toBe(before);
  expect(existsSync(harnessCursorPath(env))).toBe(false);
  expect(readdirSync(usageRawDir(env))).toEqual([`${dateOf(TODAY)}.jsonl`]);

  rmSync(lock);
  expect(await feed()).toMatchObject({ done: true, rows: 1 });
});

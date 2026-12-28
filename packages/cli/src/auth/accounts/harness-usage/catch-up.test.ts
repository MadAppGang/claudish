/**
 * Reading many transcripts over several feeder runs: a run reads however long the listing took,
 * the service's background runs go on to the end, and the event loop keeps its turns.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLock } from "../file-lock.js";
import { buildItemLoginRow } from "../ledger/ledger-row.js";
import { appendUsageRow, flushUsageLedger } from "../ledger/ledger-writer.js";
import { harnessFeedLockPath } from "../paths.js";
import { type FeedResult, feedHarnessUsage, harnessFeed, readIntervals } from "./feeder.js";

const ITEM = "0a1b2c3d";
const H = 3_600_000;
const NOW = Date.now();
/** More listing than one millisecond allows. */
const FOLDERS = 300;

let scratch: string;
let projects: string;
let env: { home: string; accountsDir: string };

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "harness-catch-up-"));
  projects = join(scratch, "claude", "projects");
  env = { home: scratch, accountsDir: join(scratch, "accounts") };
  mkdirSync(projects, { recursive: true });
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

const processEnv = () => ({ HOME: scratch, CLAUDISH_ACCOUNTS_DIR: env.accountsDir });
const intervals = () => readIntervals(processEnv());
const roots = () => [{ dir: projects, item: ITEM }];

/** `n` folders under `root`, every `step`th with one transcript of one line. Returns the transcripts. */
function folders(root: string, n: number, step: number): string[] {
  const files: string[] = [];
  for (let i = 0; i < n; i++) {
    const dir = join(root, `p${i}`);
    mkdirSync(dir, { recursive: true });
    if (i % step !== 0) continue;
    files.push(join(dir, "s.jsonl"));
    writeFileSync(files.at(-1) as string, "{}\n");
  }
  return files;
}

describe("a run whose listing outlasts its time budget", () => {
  test("reads, and the runs after it reach the end", async () => {
    const files = folders(projects, FOLDERS, 30);
    const runs: FeedResult[] = [];
    do {
      runs.push(
        await feedHarnessUsage({
          roots: roots(),
          now: NOW,
          env,
          budgetMs: 1,
        })
      );
    } while (runs.at(-1)?.budget && runs.length <= files.length);
    expect(runs.filter((run) => run.budget && run.bytesRead === 0)).toEqual([]);
    expect(runs.at(-1)?.done).toBe(true);
    expect(runs.reduce((sum, run) => sum + run.bytesRead, 0)).toBe(files.length * 3);
    expect(intervals()).toEqual({ [ITEM]: { from: NOW - 48 * H, to: NOW } });
  });
});

test("the event loop keeps its turns while the folders are listed", async () => {
  folders(projects, 2_000, 2_001);
  /** The longest time without a turn during one feed, as a share of the feed. */
  const longestShare = async () => {
    let last = performance.now();
    let longest = 0;
    let ticking = true;
    const tick = () => {
      const at = performance.now();
      longest = Math.max(longest, at - last);
      last = at;
      if (ticking) setImmediate(tick);
    };
    const started = performance.now();
    tick();
    await feedHarnessUsage({ roots: roots(), now: NOW, env });
    tick();
    ticking = false;
    return longest / (performance.now() - started);
  };
  // A busy machine can stop the process during any one feed; a listing that holds the event loop
  // holds it during every one.
  const shares = [await longestShare(), await longestShare(), await longestShare()];
  expect(Math.min(...shares)).toBeLessThan(0.4);
}, 20_000);

describe("the runs of one feed", () => {
  /** `text` at `name`, last modified `ageMs` before the listing. */
  function transcript(name: string, ageMs: number, text = "{}\n"): string {
    const path = join(projects, name);
    writeFileSync(path, text);
    utimesSync(path, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
    return path;
  }

  test("leave what appears or grows since their listing to the next feed", async () => {
    const newest = transcript("newest.jsonl", 0);
    transcript("older.jsonl", H);
    const run = harnessFeed({ roots: roots(), env, budgetMs: 0 });
    expect(await run(NOW)).toMatchObject({ bytesRead: 3, done: false, budget: true });
    expect(intervals()).toEqual({});
    appendFileSync(newest, "{}\n");
    transcript("later.jsonl", 0);
    expect(await run(NOW + H)).toMatchObject({ bytesRead: 3, done: true });
    // Everything up to the listing is read, and nothing after it is claimed.
    expect(intervals()).toEqual({ [ITEM]: { from: NOW - 48 * H, to: NOW } });

    expect(await feedHarnessUsage({ roots: roots(), now: NOW + 2 * H, env })).toMatchObject({
      bytesRead: 6,
      done: true,
    });
    expect(intervals()).toEqual({ [ITEM]: { from: NOW - 48 * H, to: NOW + 2 * H } });
  });

  test("keep what another process read since their listing", async () => {
    transcript("first.jsonl", 0);
    const grown = transcript("grown.jsonl", H);
    const old = transcript("old.jsonl", 72 * H);
    const run = harnessFeed({ roots: roots(), env, budgetMs: 0 });
    expect(await run(NOW)).toMatchObject({ bytesRead: 3, budget: true });
    for (const path of [grown, old]) appendFileSync(path, "{}\n");
    transcript("later.jsonl", 0);
    const other = () => feedHarnessUsage({ roots: roots(), now: NOW + H, env });
    expect((await other()).done).toBe(true);

    let last = await run(NOW + H);
    while (last.budget) last = await run(NOW + H);
    expect(last).toMatchObject({ bytesRead: 0, done: true });
    expect(intervals()[ITEM]?.to).toBe(NOW + H);
    expect(await other()).toMatchObject({ bytesRead: 0, done: true });
  });

  test("keep what another process read between their listing and the lock", async () => {
    const old = transcript("old.jsonl", 72 * H);
    const lock = harnessFeedLockPath(processEnv());
    const held = await acquireFileLock(lock, { timeoutMs: 0, pollMs: 5, staleMs: 60_000 });
    const run = harnessFeed({ roots: roots(), env });
    expect(await run(NOW)).toMatchObject({ done: false, busy: true });
    held.release();
    appendFileSync(old, "{}\n");
    const other = () => feedHarnessUsage({ roots: roots(), now: NOW + H, env });
    expect((await other()).done).toBe(true);
    expect((await run(NOW + H)).done).toBe(true);
    expect(await other()).toMatchObject({ bytesRead: 0, done: true });
  });

  test("open a transcript that waits, or cannot be read, only once", async () => {
    const observed = buildItemLoginRow({
      at: NOW - H,
      item: ITEM,
      accountId: "aaaaaaaaaaaa",
      cause: "read",
    });
    if (!observed) throw new Error("item-login row refused");
    appendUsageRow(observed, processEnv());
    await flushUsageLedger();
    const usedAt = NOW - 60_000;
    const waiting = `${JSON.stringify({
      type: "assistant",
      requestId: "req_waits1",
      timestamp: new Date(usedAt).toISOString(),
      message: { model: "claude-opus-5", usage: { input_tokens: 1, output_tokens: 1 } },
    })}\n`;
    transcript("waits.jsonl", 0, waiting);
    const locked = transcript("locked.jsonl", 1_000);
    chmodSync(locked, 0o000);
    transcript("gone.jsonl", 2_000);
    transcript("last.jsonl", 3_000);
    const run = harnessFeed({ roots: roots(), env, budgetMs: 0 });
    const runs = [await run(NOW)];
    rmSync(join(projects, "gone.jsonl"));
    while (runs.at(-1)?.budget && runs.length < 10) runs.push(await run(NOW));
    expect(runs.map((r) => r.bytesRead)).toEqual([waiting.length, 0, 0, 3]);
    expect(runs.at(-1)?.done).toBe(true);
    // The transcript that cannot be read keeps the item without an interval.
    expect(intervals()).toEqual({});

    chmodSync(locked, 0o600);
    await feedHarnessUsage({ roots: roots(), now: NOW, env });
    expect(intervals()[ITEM]?.to).toBe(usedAt - 1);
  });
});

describe("the service's background runs", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

  /** The intervals after one report and `then`, in a child process on the scratch home. */
  function intervalsAfterReport(then = ""): unknown {
    folders(join(scratch, ".claude", "projects"), FOLDERS, 30);
    mkdirSync(env.accountsDir);
    // The process's stopwatch runs 1000 times fast: a listing of a few ms takes seconds on it.
    const body = `
      globalThis.fetch = () => { throw new Error("no network in this test"); };
      const real = performance.now.bind(performance);
      performance.now = () => real() * 1000;
      const { AllowanceService } = await import(${url("../allowance-service.ts")});
      const { readIntervals } = await import(${url("./feeder.ts")});
      const { acquireFileLock } = await import(${url("../file-lock.ts")});
      const { harnessFeedLockPath } = await import(${url("../paths.ts")});
      const s = new AllowanceService(process.env, () => ${NOW});
      await s.report("native-anthropic", 3_600_000);
      ${then}
      for (let i = 0; i < 100 && Object.keys(readIntervals(process.env)).length === 0; i++)
        await Bun.sleep(50);
      console.log(JSON.stringify(Object.values(readIntervals(process.env))));
    `;
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", body], {
      cwd: scratch,
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        USER: "tester",
        CLAUDE_CONFIG_DIR: join(scratch, ".claude"),
        CLAUDISH_ACCOUNTS_DIR: env.accountsDir,
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        CLAUDISH_DISABLE_CATALOG_WARM: "1",
      },
      timeout: 20_000,
    });
    expect(child.stderr.toString()).toBe("");
    return JSON.parse(child.stdout.toString());
  }

  test("read every transcript when the listing is slow", () => {
    expect(intervalsAfterReport()).toEqual([{ from: NOW - 48 * H, to: NOW }]);
  }, 30_000);

  test("go on after another process held the lock", () => {
    const hold = `
      const held = await acquireFileLock(harnessFeedLockPath(process.env), {
        timeoutMs: 5_000, pollMs: 5, staleMs: 60_000, heartbeatMs: 0,
      });
      await Bun.sleep(600);
      held.release();
    `;
    expect(intervalsAfterReport(hold)).toEqual([{ from: NOW - 48 * H, to: NOW }]);
  }, 30_000);
});

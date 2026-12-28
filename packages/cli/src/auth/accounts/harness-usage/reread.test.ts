import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLock } from "../file-lock.js";
import { hourlyMark } from "../ledger/hourly-mark.js";
import {
  harnessCursorPath,
  harnessFeedLockPath,
  usageCompactLockPath,
  usageHourlyDir,
  usageHourlyPath,
  usageRawDir,
  usageRawPath,
} from "../paths.js";
import { _closeUsageStoresForTests, usageStore } from "../usage-store/usage-store.js";
import { type RereadResult, _forgetFailedRereadsForTests, harnessReread } from "./reread.js";

const H = 3_600_000;
const DAY_MS = 24 * H;
const NOW = Date.UTC(2026, 11, 26, 12);
const DAY = "2026-12-22";
const START = Date.parse(`${DAY}T00:00:00Z`);
const ITEM = "0a1b2c3d";
const OTHER = "eeff0011";
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const provider = "native-anthropic";

let scratch: string;
let projects: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "claudish-reread-"));
  projects = join(scratch, "claude", "projects");
  env = { HOME: scratch, CLAUDISH_ACCOUNTS_DIR: join(scratch, "accounts") };
  mkdirSync(join(projects, "p"), { recursive: true });
  mkdirSync(usageRawDir(env), { recursive: true });
  mkdirSync(usageHourlyDir(env), { recursive: true });
  _forgetFailedRereadsForTests();
});
afterEach(() => {
  _closeUsageStoresForTests();
  rmSync(scratch, { recursive: true, force: true });
});

const lines = (rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const tokens = (input: number) => ({ input, cacheRead: 0, cacheWrite: 0, output: 1 });

const login = (at: number, accountId: string | null, cause = "read", item = ITEM) => ({
  v: 1,
  kind: "item-login",
  at,
  provider,
  item,
  accountId,
  cause,
});
const response = (at: number, session: string, upstreamRequestId?: string) => ({
  v: 1,
  kind: "response",
  at,
  id: `req-${at}:1:x`,
  provider,
  accountId: A,
  label: null,
  planClass: null,
  session,
  model: "m",
  reason: null,
  outcome: "ok",
  inTok: 1,
  cacheReadTok: 0,
  cacheWriteTok: 0,
  outTok: 0,
  finalInTok: 1,
  windows: null,
  ...(upstreamRequestId ? { upstreamRequestId } : {}),
});
const filed = (id: string, at: number) => ({
  v: 1,
  kind: "harness-usage",
  at,
  provider,
  id: `h:req_${id}`,
  accountId: A,
  item: ITEM,
  session: "s",
  model: "m",
  tokens: tokens(1),
});

/** One response in a transcript. */
const record = (id: string, at: number, input: number, sessionId = "s", output = 1) => ({
  type: "assistant",
  requestId: `req_${id}`,
  timestamp: new Date(at).toISOString(),
  sessionId,
  message: { model: "m", usage: { input_tokens: input, output_tokens: output } },
});

function transcript(name: string, records: object[], mtime = START + 23 * H): string {
  const path = join(projects, "p", name);
  writeFileSync(path, lines(records));
  utimesSync(path, mtime / 1000, mtime / 1000);
  return path;
}

/** Every line of the summary that no reread may touch, one of a kind this build does not know. */
const KEPT = [
  `{"v":1,"kind":"rollup","id":"r","hour":${START + H},"provider":"${provider}","accountId":"${A}","session":"sess-old","model":"m","n":1,"tokens":{"input":1,"cacheRead":0,"cacheWrite":0,"output":0},"first":null,"last":null,"censoredMinutes":0}`,
  `{"v":1,"kind":"from-a-newer-claudish","at":${START},  "x":1}`,
  `{"v":1,"kind":"no-eligible","at":${START + 2 * H},"provider":"${provider}","until":${START + 3 * H}}`,
];
const oldRollup = {
  v: 1,
  kind: "harness-rollup",
  id: "harness:old",
  hour: START + 5 * H,
  provider,
  accountId: A,
  session: "s",
  model: "m",
  n: 1,
  tokens: tokens(1),
};
const OLD = `${KEPT[0]}\n${JSON.stringify(oldRollup)}\n${KEPT[1]}\n${KEPT[2]}\n`;

/** A day read in part: one of its requests reached the ledger, and it was compacted unread. */
function partlyRead(o: { raw?: object[] } = {}): void {
  writeFileSync(usageHourlyPath(DAY, env), OLD);
  const hourlyLogins = Array.from({ length: 25 }, (_, i) =>
    login(START + i * H, i < 12 ? A : B, i === 12 ? "switch" : "read")
  );
  writeFileSync(
    usageRawPath(DAY, env),
    lines([...hourlyLogins.slice(0, 24), filed("one", START + 5 * H), ...(o.raw ?? [])])
  );
  writeFileSync(usageRawPath("2026-12-23", env), lines([hourlyLogins[24] as object]));
  cursor({ [ITEM]: { from: START + DAY_MS, to: NOW } });
}

const cursor = (
  read: Record<string, { from: number; to: number }>,
  transcriptsOf: string[] = [ITEM]
) => {
  const files = Object.fromEntries(
    transcriptsOf.map((item) => [`${item}${item}`, { dev: 1, ino: 1, size: 1, offset: 1, item }])
  );
  writeFileSync(harnessCursorPath(env), JSON.stringify({ version: 1, files, read }));
};

const reread = (o: { budgetMs?: number; budgetBytes?: number } = {}) =>
  harnessReread({
    roots: [{ dir: projects, item: ITEM }],
    env: { home: scratch, accountsDir: join(scratch, "accounts") },
    ...o,
  });

const summary = () => readFileSync(usageHourlyPath(DAY, env), "utf8");
const complete = () => hourlyMark(DAY, env)?.complete;
const figures = () =>
  summary()
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((r) => r.kind === "harness-rollup")
    .map((r) => [(r.hour - START) / H, r.accountId, r.n, r.tokens.input]);

/** The whole day's transcripts: the request already in the ledger, and four that are not. */
function wholeDay(): void {
  transcript("a.jsonl", [
    record("one", START + 5 * H, 10),
    record("two", START + 5 * H + 60_000, 20),
    // One response as two records: the one with the most output counts.
    record("three", START + 13 * H, 1, "s", 1),
    record("three", START + 13 * H, 30, "s", 9),
  ]);
  transcript("b.jsonl", [
    record("four", START + 14 * H, 40, "s2"),
    record("next-day", START + DAY_MS + H, 1_000),
  ]);
}

const WHOLE = [
  [5, A, 2, 30],
  [13, B, 1, 30],
  [14, B, 1, 40],
];

describe("a compacted day that was not fully read is read again", () => {
  test("its harness rows are replaced as a whole, every other line kept byte for byte", async () => {
    partlyRead();
    wholeDay();
    const result = await reread()(NOW);
    expect(result).toMatchObject({ days: [DAY], more: false });
    expect(figures()).toEqual(WHOLE);
    const kept = summary()
      .split("\n")
      .filter((l) => l && !/"kind":"harness-/.test(l));
    expect(kept).toEqual(KEPT);
    expect(hourlyMark(DAY, env)).toMatchObject({ complete: true, reread: true });
  });

  test("the usage store then holds the new figures of the day, not the old ones too", async () => {
    partlyRead();
    wholeDay();
    const of = () =>
      usageStore(env, { now: NOW })!
        .hourly({ provider, sinceMs: START, untilMs: START + DAY_MS })
        .filter((u) => u.source === "harness")
        .map((u) => [(u.hour - START) / H, u.accountId, u.requests, u.input]);
    expect(of()).toEqual([[5, A, 1, 1]]);
    await reread()(NOW);
    expect(of()).toEqual(WHOLE);
  });

  test("a second time gives the same file", async () => {
    partlyRead();
    wholeDay();
    await reread()(NOW);
    const once = summary();
    expect(await reread()(NOW)).toMatchObject({ days: [], bytesRead: 0, more: false });
    expect(summary()).toBe(once);
    // Even with the mark lost, the same transcripts give the same lines.
    writeFileSync(
      usageHourlyPath(DAY, env),
      `${once.trimEnd().split("\n").slice(0, -1).join("\n")}\n`
    );
    await reread()(NOW);
    expect(summary()).toBe(once);
  });

  test("a request claudish proxied is not counted, by its id or its session", async () => {
    partlyRead({
      raw: [response(START + 14 * H, "s2"), response(START + 5 * H + 60_000, "x", "req_two")],
    });
    wholeDay();
    await reread()(NOW);
    expect(figures()).toEqual([
      [5, A, 1, 10],
      [13, B, 1, 30],
    ]);
  });

  test("a request the ledger counted stays when its session later went through the proxy", async () => {
    partlyRead({ raw: [response(START + 7 * H, "s", "req_other")] });
    transcript("a.jsonl", [
      record("one", START + 5 * H, 10),
      record("other", START + 7 * H, 20),
      record("unknown", START + 8 * H, 40),
    ]);
    await reread()(NOW);
    expect(figures()).toEqual([[5, A, 1, 10]]);
  });

  test("a request the ledger counted goes when the proxy recorded that same request", async () => {
    partlyRead({ raw: [response(START + 5 * H, "x", "req_one")] });
    transcript("a.jsonl", [record("one", START + 5 * H, 10), record("two", START + 6 * H, 20)]);
    await reread()(NOW);
    expect(figures()).toEqual([[6, A, 1, 20]]);
  });

  describe("a request the ledger counted from a fuller record", () => {
    const again = async (raw: object, output: number) => {
      partlyRead();
      const path = usageRawPath(DAY, env);
      const rows = readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => !l.includes('"h:req_one"'));
      writeFileSync(
        path,
        rows.join("\n") + lines([{ ...filed("one", START + 5 * H), tokens: raw }])
      );
      transcript("a.jsonl", [
        record("one", START + 5 * H, 10, "s", output),
        record("two", START + 6 * H, 20),
      ]);
      expect(await reread()(NOW)).toMatchObject({ days: [DAY] });
      return summary()
        .split("\n")
        .filter((l) => l.includes('"harness-rollup"'))
        .map((l) => JSON.parse(l).tokens);
    };
    const two = { input: 20, cacheRead: 0, cacheWrite: 0, output: 1 };

    test("keeps its tokens when the transcripts have only a part of them", async () => {
      const raw = { input: 40, cacheRead: 3, cacheWrite: 9, cacheWrite1h: 5, output: 1_000 };
      expect(await again(raw, 1)).toEqual([raw, two]);
    });

    test("keeps its tokens when the transcripts have less input with the same output", async () => {
      const raw = { input: 40, cacheRead: 0, cacheWrite: 0, output: 7 };
      expect(await again(raw, 7)).toEqual([raw, two]);
    });

    test("takes the transcripts' tokens when they have more", async () => {
      const raw = { input: 40, cacheRead: 0, cacheWrite: 0, output: 6 };
      expect(await again(raw, 7)).toEqual([{ ...raw, input: 10, output: 7 }, two]);
    });
  });

  describe("a request the ledger counted, whose account no observation tells any more", () => {
    /** Read again with these logins alone, the ledger having `accountId` for the request. */
    const kept = async (accountId: string | null, logins: object[], now = NOW) => {
      partlyRead();
      writeFileSync(
        usageRawPath(DAY, env),
        lines([...logins, { ...filed("one", START + 5 * H), accountId }])
      );
      unlinkSync(usageRawPath("2026-12-23", env));
      transcript("a.jsonl", [record("one", START + 5 * H, 500)]);
      expect(await reread()(now)).toMatchObject({ days: [DAY] });
      return figures();
    };

    test("keeps none when a login claudish does not know follows it", async () => {
      const logins = [login(START + 5 * H - 60_000, A), login(START + 6 * H, null)];
      expect(await kept(null, logins)).toEqual([[5, null, 1, 500]]);
    });

    test("keeps its account when an unknown login was seen just before it", async () => {
      const logins = [
        login(START + 4 * H, A),
        login(START + 5 * H - 60_000, null),
        login(START + 6 * H, A),
      ];
      expect(await kept(A, logins)).toEqual([[5, A, 1, 500]]);
    });

    test("keeps its account while the next observation is still to come", async () => {
      const logins = [login(START + 23 * H, A)];
      const at = START + 23 * H + 60_000;
      partlyRead();
      writeFileSync(
        usageRawPath(DAY, env),
        lines([...logins, { ...filed("one", at), accountId: B }])
      );
      unlinkSync(usageRawPath("2026-12-23", env));
      transcript("a.jsonl", [record("one", at, 500)]);
      cursor({ [ITEM]: { from: START + H, to: START + 2 * H } });
      expect(await reread()(START + DAY_MS + H / 2)).toMatchObject({ days: [DAY] });
      expect(figures()).toEqual([[23, B, 1, 500]]);
    });
  });

  test("a session only the summary knows as proxied is not counted either", async () => {
    partlyRead();
    transcript("a.jsonl", [
      record("one", START + 5 * H, 10),
      record("two", START + 6 * H, 20, "sess-old"),
    ]);
    await reread()(NOW);
    expect(figures()).toEqual([[5, A, 1, 10]]);
  });

  test("use between two observations that disagree is the pool's, of no known account", async () => {
    partlyRead({ raw: [login(START + 3 * H + 60_000, B), login(START + 4 * H - 60_000, B)] });
    transcript("a.jsonl", [
      record("one", START + 5 * H, 10),
      record("lost", START + 3 * H + 30_000, 7),
    ]);
    await reread()(NOW);
    expect(figures()).toEqual([
      [3, null, 1, 7],
      [5, A, 1, 10],
    ]);
  });

  test("with the raw segment gone, the usage store's item logins serve", async () => {
    partlyRead();
    wholeDay();
    usageStore(env, { now: NOW });
    unlinkSync(usageRawPath(DAY, env));
    expect(await reread()(NOW)).toMatchObject({ days: [DAY] });
    expect(figures()).toEqual(WHOLE);
  });
});

test("a login item last read over seven days before the day keeps no day from being read", async () => {
  partlyRead();
  wholeDay();
  const read = { [ITEM]: { from: START + DAY_MS, to: NOW } };
  const lastRead = (to: number) =>
    cursor({ ...read, [OTHER]: { from: to - DAY_MS, to } }, [ITEM, OTHER]);
  lastRead(START - 7 * DAY_MS);
  expect(await reread()(NOW)).toMatchObject({ days: [] });
  _forgetFailedRereadsForTests();
  lastRead(START - 7 * DAY_MS - 1);
  expect(await reread()(NOW)).toMatchObject({ days: [DAY] });
});

describe("a login item whose transcripts are out of reach", () => {
  const AWAY = "claude-away";
  /** `OTHER`'s interval ended at `to`; the cursor names a transcript of it. */
  const withOther = (to: number) => {
    partlyRead();
    wholeDay();
    cursor({ [ITEM]: { from: START + DAY_MS, to: NOW }, [OTHER]: { from: to - DAY_MS, to } }, [
      ITEM,
      OTHER,
    ]);
    return harnessReread({
      roots: [
        { dir: projects, item: ITEM },
        { dir: join(scratch, AWAY, "projects"), item: OTHER },
      ],
      env: { home: scratch, accountsDir: join(scratch, "accounts") },
    });
  };

  test("stops no day it does not count for when its folder is gone", async () => {
    expect(await withOther(START - 30 * DAY_MS)(NOW)).toMatchObject({ days: [DAY] });
    expect(figures()).toEqual(WHOLE);
  });

  test("stops no day it does not count for when its folder cannot be read", async () => {
    const run = withOther(START - 30 * DAY_MS);
    const folder = join(scratch, AWAY, "projects");
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0);
    const result = await run(NOW);
    chmodSync(folder, 0o700);
    expect(result).toMatchObject({ days: [DAY] });
  });

  test("stops no day it does not count for when a transcript of it cannot be read", async () => {
    const run = withOther(START - 30 * DAY_MS);
    const folder = join(scratch, AWAY, "projects");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "locked.jsonl"), "x\n", { mode: 0 });
    expect(await run(NOW)).toMatchObject({ days: [DAY] });
  });

  test("stops no day it does not count for when its transcripts are kept a shorter time", async () => {
    const run = withOther(START - 30 * DAY_MS);
    mkdirSync(join(scratch, AWAY, "projects"), { recursive: true });
    writeFileSync(join(scratch, AWAY, "settings.json"), '{"cleanupPeriodDays":1}');
    expect(await run(NOW)).toMatchObject({ days: [DAY] });
    expect(figures()).toEqual(WHOLE);
  });

  test("stops a day it counts for", async () => {
    expect(await withOther(START - 7 * DAY_MS)(NOW)).toMatchObject({ days: [], more: false });
    expect(complete()).toBe(false);
  });
});

describe("over several runs", () => {
  test("a run stops at its budget and the next reads on", async () => {
    partlyRead();
    wholeDay();
    const run = reread({ budgetMs: 0 });
    const results: RereadResult[] = [];
    do results.push(await run(NOW));
    while (results.at(-1)?.more && results.length < 20);
    expect(results.length).toBeGreaterThan(2);
    expect(results.slice(0, -1).every((r) => r.days.length === 0 && r.bytesRead > 0)).toBe(true);
    expect(results.at(-1)).toMatchObject({ days: [DAY], more: false });
    expect(figures()).toEqual(WHOLE);
  });

  /** Read again, looking at the disk at every turn of the event loop. */
  async function watched<T>(look: () => T): Promise<T[]> {
    const seen: T[] = [];
    let running = true;
    const turn = () => {
      seen.push(look());
      if (running) setImmediate(turn);
    };
    setImmediate(turn);
    await reread()(NOW);
    running = false;
    return seen;
  }

  test("the event loop gets turns between the days it writes", async () => {
    partlyRead();
    wholeDay();
    const before = "2026-12-21";
    writeFileSync(usageHourlyPath(before, env), OLD);
    writeFileSync(
      usageRawPath(before, env),
      lines(Array.from({ length: 24 }, (_, i) => login(START - DAY_MS + i * H, A)))
    );
    transcript("c.jsonl", [record("zero", START - DAY_MS + H, 5)]);
    const done = await watched(
      () => [DAY, before].filter((day) => hourlyMark(day, env)?.complete).length
    );
    expect(done).toContain(1);
    expect([DAY, before].map((day) => hourlyMark(day, env)?.complete)).toEqual([true, true]);
  });

  test("the event loop gets turns while one large day is written", async () => {
    partlyRead();
    transcript("a.jsonl", [
      record("one", START + 5 * H, 10),
      ...Array.from({ length: 5_000 }, (_, i) => record(`n${i}`, START + 6 * H + i, 1, `s${i}`)),
    ]);
    const locked = await watched(() => existsSync(usageCompactLockPath(env)));
    expect(locked).toContain(true);
    expect(figures()).toHaveLength(5_001);
  });

  test("a run that finds the feed lock held reads nothing and is tried again", async () => {
    partlyRead();
    wholeDay();
    const held = await acquireFileLock(harnessFeedLockPath(env), {
      timeoutMs: 1_000,
      pollMs: 10,
      staleMs: 60_000,
      heartbeatMs: 0,
    });
    const run = reread();
    expect(await run(NOW)).toEqual({ days: [], bytesRead: 0, more: true });
    held.release();
    expect(await run(NOW)).toMatchObject({ days: [DAY], more: false });
  });
});

describe("the day stays as it was", () => {
  const unchanged = async (now = NOW) => {
    expect(await reread()(now)).toMatchObject({ days: [], more: false });
    expect(summary()).toBe(OLD);
    expect(complete()).toBe(false);
  };

  test("when a transcript that may hold records of it cannot be read", async () => {
    partlyRead();
    wholeDay();
    chmodSync(transcript("locked.jsonl", []), 0);
    await unchanged();
  });

  test("when a folder of transcripts cannot be read", async () => {
    partlyRead();
    wholeDay();
    const folder = join(projects, "closed");
    mkdirSync(folder);
    chmodSync(folder, 0);
    await unchanged();
    chmodSync(folder, 0o700);
  });

  test("when a folder whose transcripts the cursor names is gone", async () => {
    partlyRead();
    writeFileSync(usageRawPath(DAY, env), lines([login(START + 5 * H, A)]));
    rmSync(projects, { recursive: true });
    await unchanged();
  });

  test("but not while a run that did not finish left out a record of it", async () => {
    partlyRead();
    wholeDay();
    cursor({ [ITEM]: { from: START, to: NOW } });
    const path = harnessCursorPath(env);
    const read = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...read, skipped: { [ITEM]: START + DAY_MS } }));
    expect(await reread()(NOW)).toMatchObject({ days: [DAY] });
    expect(figures()).toEqual(WHOLE);
  });

  test("while no observation yet says whose a request of it is", async () => {
    partlyRead();
    wholeDay();
    // The day has just ended, and its last hour follows the login's last observation.
    const now = START + DAY_MS + H / 2;
    unlinkSync(usageRawPath("2026-12-23", env));
    transcript("late.jsonl", [record("late", START + 23 * H + 60_000, 5)], now);
    cursor({ [ITEM]: { from: START + H, to: START + 2 * H } });
    await unchanged(now);
    writeFileSync(usageRawPath("2026-12-23", env), lines([login(now, B)]));
    expect(await reread()(now + H + 1)).toMatchObject({ days: [DAY] });
    expect(figures().at(-1)).toEqual([23, B, 1, 5]);
  });

  test("when another process took the feed lock over before it is written", async () => {
    partlyRead();
    wholeDay();
    const run = reread();
    const lock = harnessFeedLockPath(env);
    const takeOver = () => {
      if (!existsSync(lock)) return void setImmediate(takeOver);
      const holder = JSON.parse(readFileSync(lock, "utf8"));
      writeFileSync(lock, JSON.stringify({ ...holder, nonce: "another-process" }));
    };
    takeOver();
    expect(await run(NOW)).toMatchObject({ days: [], more: true });
    expect(summary()).toBe(OLD);
    rmSync(lock);
    expect(await run(NOW)).toMatchObject({ days: [DAY], more: false });
  });

  test("when it names a login item whose transcripts are not among these", async () => {
    partlyRead({ raw: [login(START + H, A, "read", OTHER)] });
    wholeDay();
    await unchanged();
  });

  test("when Claude Code keeps its transcripts for less time than that", async () => {
    partlyRead();
    wholeDay();
    writeFileSync(join(scratch, "claude", "settings.json"), '{"cleanupPeriodDays":3}');
    await unchanged();
  });

  test("when a request the ledger has is in no transcript any more", async () => {
    partlyRead();
    transcript("b.jsonl", [record("four", START + 14 * H, 40)]);
    await unchanged();
  });

  test("when, with no raw segment, it would hold fewer requests than before", async () => {
    partlyRead();
    transcript("a.jsonl", []);
    usageStore(env, { now: NOW });
    unlinkSync(usageRawPath(DAY, env));
    await unchanged();
  });

  test("when, with no raw segment, its summary has proxied requests of no known session", async () => {
    const unnamed = `${KEPT[0]?.replace('"session":"sess-old"', '"session":null')}\n`;
    partlyRead();
    wholeDay();
    writeFileSync(usageHourlyPath(DAY, env), OLD + unnamed);
    usageStore(env, { now: NOW });
    unlinkSync(usageRawPath(DAY, env));
    expect(await reread()(NOW)).toMatchObject({ days: [], more: false });
    expect(summary()).toBe(OLD + unnamed);
    expect(complete()).toBe(false);
  });

  test("but not while the raw segment names those requests", async () => {
    const unnamed = `${KEPT[0]?.replace('"session":"sess-old"', '"session":null')}\n`;
    partlyRead({ raw: [{ ...response(START + 14 * H, "x", "req_four"), session: null }] });
    wholeDay();
    writeFileSync(usageHourlyPath(DAY, env), OLD + unnamed);
    expect(await reread()(NOW)).toMatchObject({ days: [DAY] });
    expect(figures()).toEqual(WHOLE.slice(0, 2));
  });

  test("when it is over 14 days old", async () => {
    partlyRead();
    wholeDay();
    const later = START + 15 * DAY_MS;
    cursor({ [ITEM]: { from: START + DAY_MS, to: later } });
    await unchanged(later);
  });

  test("when it lies inside the read interval of every login item: it is complete", async () => {
    partlyRead();
    wholeDay();
    cursor({ [ITEM]: { from: START, to: NOW } });
    await unchanged();
  });

  test("when the new summary cannot be written", async () => {
    partlyRead();
    wholeDay();
    chmodSync(usageHourlyDir(env), 0o500);
    await unchanged();
    chmodSync(usageHourlyDir(env), 0o700);
    expect(await reread()(NOW)).toMatchObject({ days: [], bytesRead: 0 });
  });

  test("a day that failed is tried again after an hour, not at every report", async () => {
    partlyRead();
    wholeDay();
    const locked = transcript("locked.jsonl", []);
    chmodSync(locked, 0);
    await unchanged();
    chmodSync(locked, 0o600);
    await unchanged(NOW + H / 2);
    expect(await reread()(NOW + H + 1)).toMatchObject({ days: [DAY] });
  });
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLedgerRow } from "../ledger/ledger-row.js";
import { rollupDay } from "../ledger/ledger-writer.js";
import { usageHourlyPath, usageRawPath, usageStorePath } from "../paths.js";
import {
  USAGE_STORE_VERSION,
  UsageStore,
  _closeUsageStoresForTests,
  rebuildUsageStore,
  usageStore,
} from "./usage-store.js";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const DAY1 = "2026-12-01";
const DAY2 = "2026-12-02";
const T1 = Date.parse(`${DAY1}T10:15:00.000Z`);
const T2 = Date.parse(`${DAY2}T03:40:00.000Z`);
const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const HOUR = 3_600_000;

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "usage-store-"));
  env = {
    HOME: join(root, "home"),
    CLAUDE_CONFIG_DIR: join(root, "home", ".claude"),
    CLAUDISH_ACCOUNTS_DIR: join(root, "accounts"),
  };
  mkdirSync(join(root, "accounts", "usage", "raw"), { recursive: true });
  mkdirSync(join(root, "accounts", "usage", "hourly"), { recursive: true });
});

afterEach(() => {
  _closeUsageStoresForTests();
  rmSync(root, { recursive: true, force: true });
});

let seq = 0;
function response(o: {
  at: number;
  account?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  session?: string | null;
  upstream?: string;
}): string {
  seq++;
  return JSON.stringify({
    v: 1,
    kind: "response",
    at: o.at,
    id: `req-${seq}:1:native-anthropic`,
    provider: "native-anthropic",
    accountId: o.account ?? A,
    label: null,
    planClass: null,
    session: o.session === undefined ? "sess-1" : o.session,
    model: "claude-opus-5",
    reason: null,
    outcome: "ok",
    inTok: o.input ?? 10,
    cacheReadTok: o.cacheRead ?? 100,
    cacheWriteTok: o.cacheWrite ?? 20,
    ...(o.cacheWrite1h ? { cacheWrite1hTok: o.cacheWrite1h } : {}),
    outTok: o.output ?? 5,
    finalInTok: 130,
    windows: null,
    ...(o.upstream ? { upstreamRequestId: o.upstream } : {}),
  });
}

function harness(o: { at: number; account?: string | null; id: string }): string {
  return JSON.stringify({
    v: 1,
    kind: "harness-usage",
    at: o.at,
    provider: "native-anthropic",
    id: o.id,
    accountId: o.account === undefined ? A : o.account,
    item: "0123abcd",
    session: "sess-h",
    model: "claude-opus-5",
    tokens: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 },
  });
}

function itemLogin(at: number, cause: "read" | "switch" | "inbound" = "read"): string {
  return JSON.stringify({
    v: 1,
    kind: "item-login",
    at,
    provider: "native-anthropic",
    item: "0123abcd",
    accountId: A,
    cause,
  });
}

function forecast(at: number, next: string | null): string {
  return JSON.stringify({
    v: 1,
    kind: "forecast",
    at,
    provider: "native-anthropic",
    horizonStart: at,
    next,
    usual: at + HOUR,
    soonest: null,
    latest: null,
    gapStart: null,
    gapMinutes: null,
    lostShare: null,
    strategy: "sticky",
    paths: 200,
  });
}

function appendRaw(day: string, ...lines: string[]): void {
  appendFileSync(usageRawPath(day, env), lines.map((l) => `${l}\n`).join(""));
}

function open(): UsageStore {
  const store = usageStore(env, { now: NOW });
  if (store === null) throw new Error("no store");
  return store;
}

function totals(store: UsageStore, provider = "native-anthropic") {
  return store.hourly({ provider, sinceMs: 0 });
}

describe("the usage store", () => {
  test("is created 0600, in WAL mode, at the current schema version", () => {
    const store = open();
    expect(store.version()).toBe(USAGE_STORE_VERSION);
    expect(statSync(usageStorePath(env)).mode & 0o777).toBe(0o600);
    const db = new Database(usageStorePath(env), { readonly: true });
    expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe(
      "wal"
    );
    db.close();
  });

  test("keeps use of an unknown account apart, its account null, its id written", () => {
    appendRaw(
      DAY1,
      harness({ at: T1, id: "h:req_known1" }),
      harness({ at: T1, id: "h:req_lost1", account: null }),
      harness({ at: T1 + 60_000, id: "h:req_lost2", account: null })
    );
    const store = open();
    expect(totals(store).map((r) => [r.accountId, r.requests])).toEqual([
      [null, 2],
      [A, 1],
    ]);
    expect([...store.feederFacts(0).written].sort()).toEqual([
      "h:req_known1",
      "h:req_lost1",
      "h:req_lost2",
    ]);
  });

  test("sums each account's hour per token type and source, requests counted", () => {
    appendRaw(
      DAY1,
      response({ at: T1, input: 10, output: 5, cacheWrite1h: 7 }),
      response({ at: T1 + 60_000, input: 30, output: 1 }),
      response({ at: T1, account: B, input: 2 }),
      harness({ at: T1, id: "h:req_abc1" })
    );
    const rows = totals(open());
    const hour = Math.floor(T1 / HOUR) * HOUR;
    expect(rows).toEqual([
      {
        provider: "native-anthropic",
        accountId: A,
        hour,
        source: "harness",
        requests: 1,
        input: 1,
        cacheRead: 2,
        cacheWrite: 3,
        cacheWrite1h: 0,
        output: 4,
      },
      {
        provider: "native-anthropic",
        accountId: A,
        hour,
        source: "proxy",
        requests: 2,
        input: 40,
        cacheRead: 200,
        cacheWrite: 40,
        cacheWrite1h: 7,
        output: 6,
      },
      {
        provider: "native-anthropic",
        accountId: B,
        hour,
        source: "proxy",
        requests: 1,
        input: 2,
        cacheRead: 100,
        cacheWrite: 20,
        cacheWrite1h: 0,
        output: 5,
      },
    ]);
  });

  test("consumes only new complete lines: a partial trailing line waits, nothing counts twice", () => {
    appendRaw(DAY1, response({ at: T1, input: 1 }));
    expect(totals(open())[0]?.input).toBe(1);
    const line = response({ at: T1, input: 2 });
    appendFileSync(usageRawPath(DAY1, env), line.slice(0, 40));
    expect(totals(open())[0]?.input).toBe(1);
    appendFileSync(usageRawPath(DAY1, env), `${line.slice(40)}\n`);
    expect(totals(open())[0]?.input).toBe(3);
    expect(totals(open())[0]?.input).toBe(3);
    expect(totals(open())[0]?.requests).toBe(2);
  });

  test("a request the ledger holds twice counts once, in one sync, in two and in the summary", () => {
    const line = harness({ at: T1, id: "h:req_twice" });
    const once = { requests: 1, input: 1, cacheRead: 2, cacheWrite: 3, output: 4 };
    appendRaw(DAY1, line, line);
    expect(totals(open())).toMatchObject([once]);
    appendRaw(DAY1, line);
    expect(totals(open())).toMatchObject([once]);
    expect(rebuildUsageStore(env, { now: NOW })!.hourly({ sinceMs: 0 })).toMatchObject([once]);
    const row = parseLedgerRow(line)!;
    expect(JSON.parse(rollupDay(DAY1, [row, row]))).toMatchObject({
      n: 1,
      tokens: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 },
    });
  });

  test("an invalid line is skipped and counted, the rest of the segment still read", () => {
    appendRaw(DAY1, "{not json", JSON.stringify({ v: 1, kind: "response", at: T1 }));
    appendRaw(DAY1, response({ at: T1, input: 4 }));
    const store = UsageStore.openAt(usageStorePath(env), env);
    const result = store.sync({ now: NOW });
    expect(result).toMatchObject({ lines: 3, skipped: 2, done: true });
    expect(totals(store)[0]?.input).toBe(4);
    store.close();
  });

  test("a day known only from its hourly file is counted from its rollups, once", () => {
    const lines = [
      response({ at: T1, input: 10 }),
      response({ at: T1 + 1000, input: 5 }),
      harness({ at: T1, id: "h:req_abc2" }),
    ];
    // What the raw segment would have given...
    appendRaw(DAY1, ...lines);
    const fromRaw = totals(rebuildUsageStore(env, { now: NOW }) as UsageStore);
    // ...equals what its rollup file gives once the raw segment is gone.
    const rows = lines.map((l) => parseLedgerRow(l)).filter((r) => r !== null);
    writeFileSync(usageHourlyPath(DAY1, env), rollupDay(DAY1, rows as never));
    rmSync(usageRawPath(DAY1, env));
    const fromHourly = totals(rebuildUsageStore(env, { now: NOW }) as UsageStore);
    expect(fromHourly).toEqual(fromRaw);
    // Syncing again changes nothing.
    expect(totals(open())).toEqual(fromRaw);
  });

  test("a day with both files is counted from the raw segment only", () => {
    const line = response({ at: T1, input: 10 });
    appendRaw(DAY1, line);
    writeFileSync(usageHourlyPath(DAY1, env), rollupDay(DAY1, [parseLedgerRow(line)] as never));
    expect(totals(open()).map((r) => r.input)).toEqual([10]);
    // The raw segment unlinked by retention: the day keeps its raw count, not the rollup's again.
    rmSync(usageRawPath(DAY1, env));
    expect(totals(open()).map((r) => r.input)).toEqual([10]);
  });

  test("a segment that shrank is counted again from its first byte", () => {
    appendRaw(DAY1, response({ at: T1, input: 10 }), response({ at: T1, input: 20 }));
    expect(totals(open())[0]?.input).toBe(30);
    writeFileSync(usageRawPath(DAY1, env), `${response({ at: T1, input: 7 })}\n`);
    expect(totals(open())[0]?.input).toBe(7);
  });

  test("forecast and outcome rows are mirrored, read back validated, and outlive the segment", () => {
    appendRaw(DAY1, forecast(T1, A), forecast(T1 + HOUR, B));
    appendRaw(DAY2, forecast(T2, null));
    const store = open();
    expect(store.forecasts({ sinceMs: T1 + 1 }).map((r) => [r.at, r.next])).toEqual([
      [T1 + HOUR, B],
      [T2, null],
    ]);
    rmSync(usageRawPath(DAY1, env));
    expect(open().forecasts({ sinceMs: 0 })).toHaveLength(3);
  });

  test("a row rewritten inside the file is dropped on read, never passed on", () => {
    appendRaw(DAY1, forecast(T1, A));
    open();
    _closeUsageStoresForTests();
    const db = new Database(usageStorePath(env));
    db.run(`UPDATE forecasts SET row = '{"kind":"forecast","at":1,"next":"../x"}'`);
    db.close();
    expect(open().forecasts({ sinceMs: 0 })).toEqual([]);
  });

  test("the feeder's facts match what its raw read gives", () => {
    appendRaw(
      DAY1,
      itemLogin(T1 - 1000),
      response({ at: T1, session: "sess-p", upstream: "req_up1" }),
      harness({ at: T1 + 5, id: "h:req_abc3" }),
      itemLogin(T1 + 2000, "switch")
    );
    const facts = open().feederFacts(0);
    expect(facts.observations).toEqual([
      { at: T1 - 1000, item: "0123abcd", accountId: A, cause: "read" },
      { at: T1 + 2000, item: "0123abcd", accountId: A, cause: "switch" },
    ]);
    expect([...facts.written].sort()).toEqual(["h:req_abc3", "h:req_up1"]);
    expect([...facts.proxiedSessions]).toEqual([["sess-p", [T1]]]);
    expect(open().feederFacts(T1 + 1).observations).toHaveLength(1);
  });

  test("a corrupt file is moved aside and rebuilt from the ledger, never fatal", () => {
    appendRaw(DAY1, response({ at: T1, input: 9 }));
    writeFileSync(usageStorePath(env), Buffer.alloc(8192, 0x5a));
    const store = open();
    expect(totals(store)[0]?.input).toBe(9);
    expect(existsSync(`${usageStorePath(env)}.corrupt`)).toBe(true);
  });

  test("a missing file is rebuilt from the ledger", () => {
    appendRaw(DAY1, response({ at: T1, input: 9 }));
    open();
    _closeUsageStoresForTests();
    for (const s of ["", "-wal", "-shm"]) rmSync(`${usageStorePath(env)}${s}`, { force: true });
    expect(totals(open())[0]?.input).toBe(9);
  });

  test("a test with no pinned accounts directory never opens the user's store", () => {
    const bare = { NODE_ENV: "test", HOME: join(root, "home") };
    expect(usageStore(bare)).toBeNull();
    expect(rebuildUsageStore(bare)).toBeNull();
    expect(existsSync(join(root, "home", ".claudish"))).toBe(false);
  });

  test("a newer schema is left alone and no store is used", () => {
    open();
    _closeUsageStoresForTests();
    const db = new Database(usageStorePath(env));
    db.run(
      `INSERT INTO schema_migrations (version, applied_at) VALUES (${USAGE_STORE_VERSION + 1}, 0)`
    );
    db.close();
    expect(usageStore(env, { now: NOW })).toBeNull();
    const again = new Database(usageStorePath(env), { readonly: true });
    expect(
      (again.query("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v
    ).toBe(USAGE_STORE_VERSION + 1);
    again.close();
  });

  test("a byte budget stops a sync early; the next sync continues where it stopped", () => {
    const lines = Array.from({ length: 50 }, (_, i) => response({ at: T1, input: i + 1 }));
    appendRaw(DAY1, ...lines);
    const store = UsageStore.openAt(usageStorePath(env), env);
    const first = store.sync({ now: NOW, maxBytes: 2_000 });
    expect(first.done).toBe(false);
    let guard = 0;
    while (!store.sync({ now: NOW, maxBytes: 2_000 }).done && guard++ < 100) {}
    expect(totals(store)[0]?.input).toBe((50 * 51) / 2);
    store.close();
  });

  test("hours past the store's history are pruned", () => {
    appendRaw(DAY1, response({ at: T1, input: 1 }));
    const store = UsageStore.openAt(usageStorePath(env), env);
    store.sync({ now: T1 + 181 * 86_400_000 });
    expect(totals(store)).toEqual([]);
    store.close();
  });

  test("three processes appending and syncing at once count every row exactly once", async () => {
    const helper = join(import.meta.dir, "usage-store-worker.test-helper.ts");
    const workers = [
      ["40", "1", "w1"],
      ["40", "10", "w2"],
      ["40", "100", "w3"],
    ].map(([count, input, tag]) =>
      Bun.spawn([process.execPath, helper, DAY1, count as string, input as string, tag as string], {
        stdout: "ignore",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: env.HOME as string,
          CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR as string,
          CLAUDISH_ACCOUNTS_DIR: env.CLAUDISH_ACCOUNTS_DIR as string,
        },
      })
    );
    const codes = await Promise.all(workers.map((w) => w.exited));
    expect(codes).toEqual([0, 0, 0]);
    const [row] = totals(open());
    expect(row?.requests).toBe(120);
    expect(row?.input).toBe(40 * 111);
  });

  test("an incremental build equals a rebuild", () => {
    appendRaw(DAY1, response({ at: T1, input: 3 }), harness({ at: T1, id: "h:req_x1" }));
    open();
    appendRaw(DAY2, response({ at: T2, input: 4 }), forecast(T2, A));
    appendRaw(DAY1, response({ at: T1 + HOUR, input: 5 }));
    const incremental = open();
    const inc = { rows: totals(incremental), f: incremental.forecasts({ sinceMs: 0 }) };
    const rebuilt = rebuildUsageStore(env, { now: NOW }) as UsageStore;
    expect({ rows: totals(rebuilt), f: rebuilt.forecasts({ sinceMs: 0 }) }).toEqual(inc);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ALLOWANCE_CONFIG } from "../allowance/constants.js";
import { observe as fold, initialState } from "../allowance/state.js";
import { readLedger } from "../ledger/ledger-reader.js";
import { buildItemLoginRow, parseLedgerRow, toEvent } from "../ledger/ledger-row.js";
import { appendUsageRow, flushUsageLedger, rollupDay } from "../ledger/ledger-writer.js";
import { harnessCursorPath, usageHourlyDir, usageHourlyPath } from "../paths.js";
import { ATTRIBUTION_MAX_GAP_MS, type ItemObservation, attributeAt } from "./attribution.js";
import {
  HARNESS_BACKFILL_MS,
  HARNESS_BUDGET_BYTES,
  HARNESS_BUDGET_MS,
  HARNESS_LINE_MAX,
  feedHarnessUsage,
  readIntervals,
} from "./feeder.js";
import { transcriptUsageOf } from "./transcript-record.js";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const ITEM = "0a1b2c3d";
const H = 3_600_000;

function record(o: {
  requestId?: string;
  at: number;
  output?: number;
  session?: string;
  extra?: Record<string, unknown>;
}): string {
  return JSON.stringify({
    parentUuid: "p",
    isSidechain: false,
    type: "assistant",
    requestId: o.requestId ?? "req_abc123",
    timestamp: new Date(o.at).toISOString(),
    sessionId: o.session ?? "3f2a9c1e-0000-4000-8000-000000000001",
    cwd: "/secret/project",
    message: {
      id: "msg_1",
      model: "claude-opus-5",
      content: [{ type: "text", text: "a secret answer" }],
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
        output_tokens: o.output ?? 5,
      },
    },
    ...o.extra,
  });
}

test("the limits are the contract's", () => {
  expect(HARNESS_BUDGET_BYTES).toBe(268_435_456);
  expect(HARNESS_BUDGET_MS).toBe(2_000);
  expect(HARNESS_LINE_MAX).toBe(65_536);
  expect(HARNESS_BACKFILL_MS).toBe(172_800_000);
  expect(ATTRIBUTION_MAX_GAP_MS).toBe(7_200_000);
});

describe("transcriptUsageOf", () => {
  const at = Date.parse("2026-12-02T10:00:00Z");

  test("reads the counts, the model, the session and the time, and nothing else", () => {
    const usage = transcriptUsageOf(record({ at }));
    expect(usage).toEqual({
      requestId: "req_abc123",
      at,
      sessionId: "3f2a9c1e-0000-4000-8000-000000000001",
      model: "claude-opus-5",
      tokens: { input: 10, cacheRead: 100, cacheWrite: 20, output: 5 },
    });
    expect(JSON.stringify(usage)).not.toContain("secret");
  });

  test("another record type, a bad request id, no counts, or not JSON: null", () => {
    expect(transcriptUsageOf(record({ at, extra: { type: "user" } }))).toBeNull();
    expect(transcriptUsageOf(record({ at, requestId: "nope" }))).toBeNull();
    expect(transcriptUsageOf('{"type":"assistant","usage":{')).toBeNull();
    const zero = JSON.parse(record({ at }));
    zero.message.usage = { input_tokens: 0, output_tokens: 0 };
    expect(transcriptUsageOf(JSON.stringify(zero))).toBeNull();
  });

  test("a model outside the pattern is other; a line over the limit is null", () => {
    const odd = JSON.parse(record({ at }));
    odd.message.model = "has spaces in it";
    expect(transcriptUsageOf(JSON.stringify(odd))?.model).toBe("other");
    const big = record({ at, extra: { pad: "x".repeat(HARNESS_LINE_MAX) } });
    expect(transcriptUsageOf(big)).toBeNull();
  });
});

describe("attributeAt", () => {
  const T = Date.parse("2026-12-02T10:00:00Z");
  const obs = (at: number, accountId: string | null, cause: ItemObservation["cause"] = "read") => ({
    at,
    item: ITEM,
    accountId,
    cause,
  });

  test("bracketed by two agreeing observations: that account", () => {
    expect(attributeAt([obs(T - H, A), obs(T + H, A)], ITEM, T, T + 2 * H)).toEqual({ account: A });
  });

  test("closed by a switch row: the account before it", () => {
    expect(attributeAt([obs(T - H, A), obs(T + 60_000, B, "switch")], ITEM, T, T + H)).toEqual({
      account: A,
    });
  });

  test("ends that disagree, a gap over 2 h, nothing before, or an unknown login: drop", () => {
    expect(attributeAt([obs(T - H, A), obs(T + H, B)], ITEM, T, T + 2 * H)).toBe("drop");
    expect(attributeAt([obs(T - 2 * H, A), obs(T + 1, A)], ITEM, T, T + H)).toBe("drop");
    expect(attributeAt([obs(T + 1, A)], ITEM, T, T + H)).toBe("drop");
    expect(attributeAt([obs(T - 1, null), obs(T + 1, null)], ITEM, T, T + H)).toBe("drop");
    expect(attributeAt([obs(T - H, A), obs(T + H, A)], "ffffffff", T, T + 2 * H)).toBe("drop");
  });

  test("nothing after yet: wait while the last observation is under 2 h old", () => {
    expect(attributeAt([obs(T - H, A)], ITEM, T, T + 30 * 60_000)).toBe("wait");
    expect(attributeAt([obs(T - H, A)], ITEM, T, T - H + ATTRIBUTION_MAX_GAP_MS + 1)).toBe("drop");
  });
});

describe("feedHarnessUsage", () => {
  let scratch: string;
  let accountsDir: string;
  let projects: string;
  let file: string;
  const env = () => ({ HOME: scratch, CLAUDISH_ACCOUNTS_DIR: accountsDir });
  const NOW = Date.parse("2026-12-02T12:00:00Z");

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "harness-feed-"));
    accountsDir = join(scratch, "accounts");
    projects = join(scratch, "claude", "projects");
    mkdirSync(join(projects, "proj", "tool-results"), { recursive: true });
    file = join(projects, "proj", "s.jsonl");
  });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  async function observe(at: number, accountId: string | null, cause: "read" | "switch" = "read") {
    const row = buildItemLoginRow({ at, item: ITEM, accountId, cause });
    if (!row) throw new Error("item-login row refused");
    appendUsageRow(row, env());
    await flushUsageLedger();
  }

  const feed = (now = NOW) =>
    feedHarnessUsage({
      roots: [{ dir: projects, item: ITEM }],
      now,
      env: { home: scratch, accountsDir },
    });

  async function harnessRows() {
    const read = await readLedger({ sinceMs: 0, source: "raw", env: env() });
    return read.rows.filter((r) => r.kind === "harness-usage");
  }

  test("one row per request, the record with the most output, attributed by the bracket", async () => {
    await observe(NOW - 2 * H + 60_000, A);
    await observe(NOW - 60_000, A);
    writeFileSync(
      file,
      [
        record({ at: NOW - H, output: 3 }),
        record({ at: NOW - H, output: 9 }),
        record({ at: NOW - H + 1, requestId: "req_other1", output: 1 }),
        "",
      ].join("\n")
    );
    // Never read: a tool result directory.
    writeFileSync(
      join(projects, "proj", "tool-results", "t.jsonl"),
      `${record({ at: NOW - H, requestId: "req_tool1" })}\n`
    );

    const result = await feed();
    expect(result).toMatchObject({ rows: 2, unattributed: 0, skipped: 0, done: true });
    const rows = await harnessRows();
    expect(rows.map((r) => r.id).sort()).toEqual(["h:req_abc123", "h:req_other1"]);
    const main = rows.find((r) => r.id === "h:req_abc123");
    expect(main).toMatchObject({ accountId: A, item: ITEM, model: "claude-opus-5" });
    expect(main?.kind === "harness-usage" && main.tokens.output).toBe(9);

    // The cursor holds no path text.
    const cursor = readFileSync(harnessCursorPath(env()), "utf8");
    expect(cursor).not.toContain("proj");

    // A second run reads nothing new and writes nothing twice.
    const again = await feed();
    expect(again.rows).toBe(0);
    expect((await harnessRows()).length).toBe(2);
  });

  test("a record with no observation after it waits, and is read on a later run", async () => {
    await observe(NOW - 30 * 60_000, A);
    writeFileSync(file, `${record({ at: NOW - 20 * 60_000 })}\n`);
    expect((await feed()).rows).toBe(0);
    await observe(NOW - 5 * 60_000, A);
    expect((await feed()).rows).toBe(1);
  });

  test("a record between two different accounts is the pool's use, of no account", async () => {
    await observe(NOW - H - 60_000, A);
    await observe(NOW - 60_000, B);
    writeFileSync(file, `${record({ at: NOW - H })}\n`);
    expect(await feed()).toMatchObject({ rows: 1, unattributed: 1 });
    const { rows } = await readLedger({ sinceMs: 0, env: env() });
    const row = rows.find((r) => r.kind === "harness-usage");
    expect(row).toMatchObject({ id: "h:req_abc123", accountId: null });

    // The model: the pool's demand, and no account.
    const event = row && toEvent(row);
    if (!event) throw new Error("no event");
    const cfg = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" as const };
    const state = fold(initialState(), event, cfg);
    expect(state.demand.map((b) => b.cu > 0)).toEqual([true]);
    expect(state.accounts).toEqual({});
    expect(state.sessions).toEqual({});

    // Compaction keeps it, and the rollup folds the same way.
    const [line = ""] = rollupDay("2026-12-02", rows).trim().split("\n");
    const rollup = parseLedgerRow(line);
    expect(rollup).toMatchObject({ kind: "harness-rollup", accountId: null, n: 1 });
    expect(line).not.toContain("null:");
    const summed = rollup && toEvent(rollup);
    if (!summed) throw new Error("no rollup event");
    expect(fold(initialState(), summed, cfg).accounts).toEqual({});
    expect(fold(initialState(), summed, cfg).demand).toEqual(state.demand);
  });

  test("a record next to a login claudish does not know writes no row", async () => {
    await observe(NOW - H - 60_000, A);
    await observe(NOW - 60_000, null);
    writeFileSync(file, `${record({ at: NOW - H })}\n`);
    expect(await feed()).toMatchObject({ rows: 0, unattributed: 1 });
  });

  test("a partial last line is left for the next run; an over-long line is skipped", async () => {
    await observe(NOW - H - 60_000, A);
    await observe(NOW - 60_000, A);
    const line = record({ at: NOW - H });
    writeFileSync(file, `${"x".repeat(HARNESS_LINE_MAX + 10)}\n${line.slice(0, 40)}`);
    const first = await feed();
    expect(first).toMatchObject({ rows: 0, skipped: 1 });
    appendFileSync(file, `${line.slice(40)}\n`);
    expect((await feed()).rows).toBe(1);
  });

  test("the byte budget: no read past it, the cursor at the last whole line, then a resume", async () => {
    await observe(NOW - H - 60_000, A);
    await observe(NOW - 60_000, A);
    const first = `${record({ at: NOW - H, requestId: "req_budget1" })}\n`;
    const second = `${record({ at: NOW - H + 1_000, requestId: "req_budget2" })}\n`;
    writeFileSync(file, first + second);
    const run = (budgetBytes: number) =>
      feedHarnessUsage({
        roots: [{ dir: projects, item: ITEM }],
        now: NOW,
        env: { home: scratch, accountsDir },
        budgetBytes,
      });

    // The budget ends 10 bytes into the second line: that line is left whole for the next run.
    const budget = Buffer.byteLength(first) + 10;
    const limited = await run(budget);
    expect(limited).toMatchObject({ rows: 1, done: false });
    expect(limited.bytesRead).toBeLessThanOrEqual(budget);

    // The next run starts at the second line: it rereads nothing of the first.
    const resumed = await run(HARNESS_BUDGET_BYTES);
    expect(resumed).toMatchObject({ rows: 1, done: true, bytesRead: Buffer.byteLength(second) });
    expect((await harnessRows()).map((r) => r.id).sort()).toEqual([
      "h:req_budget1",
      "h:req_budget2",
    ]);
  });

  test("a budget of exactly one line stops after it, not done", async () => {
    await observe(NOW - H - 60_000, A);
    await observe(NOW - 60_000, A);
    const first = `${record({ at: NOW - H, requestId: "req_exact1" })}\n`;
    writeFileSync(file, first + first.replace("req_exact1", "req_exact2"));
    const limited = await feedHarnessUsage({
      roots: [{ dir: projects, item: ITEM }],
      now: NOW,
      env: { home: scratch, accountsDir },
      budgetBytes: Buffer.byteLength(first),
    });
    expect(limited).toMatchObject({ rows: 1, done: false, bytesRead: Buffer.byteLength(first) });
  });

  test("a finished run records what it read; a record left waiting bounds it", async () => {
    await observe(NOW - 30 * 60_000, A);
    writeFileSync(file, `${record({ at: NOW - 20 * 60_000 })}\n`);
    await feed();
    expect(readIntervals(env())).toEqual({
      [ITEM]: { from: NOW - HARNESS_BACKFILL_MS, to: NOW - 20 * 60_000 - 1 },
    });
    await observe(NOW - 5 * 60_000, A);
    await feed(NOW + 1_000);
    expect(readIntervals(env())[ITEM]).toEqual({
      from: NOW - HARNESS_BACKFILL_MS,
      to: NOW + 1_000,
    });
  });

  test("an unfinished run that skips a compacted day moves the interval at the next finished one", async () => {
    const day = NOW - 30 * H;
    await observe(day - 60_000, A);
    await observe(day + 60_000, A);
    mkdirSync(usageHourlyDir(env()), { recursive: true });
    writeFileSync(usageHourlyPath("2026-12-01", env()), "");
    const first = `${record({ at: day, requestId: "req_skip1" })}\n`;
    writeFileSync(file, first + "x".repeat(200));
    const limited = await feedHarnessUsage({
      roots: [{ dir: projects, item: ITEM }],
      now: NOW,
      env: { home: scratch, accountsDir },
      budgetBytes: Buffer.byteLength(first),
    });
    expect(limited).toMatchObject({ rows: 0, skipped: 1, done: false, budget: true });
    expect(readIntervals(env())).toEqual({});
    expect((await feed()).done).toBe(true);
    expect(readIntervals(env())[ITEM]).toEqual({
      from: Date.parse("2026-12-02T00:00:00Z"),
      to: NOW,
    });
  });

  test("a transcript that cannot be read holds its item's interval, not another item's", async () => {
    await feed();
    writeFileSync(file, `${record({ at: NOW })}\n`);
    chmodSync(file, 0o000);
    const other = join(scratch, "other", "projects");
    mkdirSync(other, { recursive: true });
    const run = (now: number) =>
      feedHarnessUsage({
        roots: [
          { dir: projects, item: ITEM },
          { dir: other, item: "ffffffff" },
        ],
        now,
        env: { home: scratch, accountsDir },
      });
    expect((await run(NOW + H)).done).toBe(true);
    expect(readIntervals(env())[ITEM]?.to).toBe(NOW);
    expect(readIntervals(env()).ffffffff?.to).toBe(NOW + H);
    chmodSync(file, 0o600);
    await run(NOW + 2 * H);
    expect(readIntervals(env())[ITEM]?.to).toBe(NOW + 2 * H);
  });

  test("a file first seen older than the backfill window starts at its end", async () => {
    await observe(NOW - H - 60_000, A);
    await observe(NOW - 60_000, A);
    writeFileSync(file, `${record({ at: NOW - H })}\n`);
    // Seen 49 h after it was written.
    const later = Date.now() + HARNESS_BACKFILL_MS + H;
    expect((await feed(later)).rows).toBe(0);
  });
});

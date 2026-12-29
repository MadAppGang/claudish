import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLockSync } from "../file-lock.js";
import { harnessCursorPath, usageHourlyPath, usageRawPath, usageStorePath } from "../paths.js";
import { _closeUsageStoresForTests, usageStore } from "../usage-store/usage-store.js";
import { hourlyMark } from "./hourly-mark.js";
import { modelEventOf, parseLedgerRow, toEvent } from "./ledger-row.js";
import {
  compactUsageLedger,
  compactUsageLedgerAsync,
  setLedgerIdleProbe,
} from "./ledger-writer.js";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 26, 12);
const RECENT = Date.UTC(2026, 11, 23);
const FORCED = Date.UTC(2026, 11, 18);
const ITEM = "aabbccdd";
const OTHER = "eeff0011";

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  // A service that another file started in this process can still count a request as running.
  setLedgerIdleProbe(null);
  root = mkdtempSync(join(tmpdir(), "claudish-harness-read-"));
  env = {
    HOME: join(root, "home"),
    CLAUDE_CONFIG_DIR: join(root, "home", ".claude"),
    CLAUDISH_ACCOUNTS_DIR: join(root, "accounts"),
  };
  mkdirSync(join(root, "accounts", "usage", "raw"), { recursive: true });
});

afterEach(() => {
  _closeUsageStoresForTests();
  rmSync(root, { recursive: true, force: true });
});

const dateOf = (at: number) => new Date(at).toISOString().slice(0, 10);

function rawDay(start: number, items = [ITEM]): string {
  const rows = items.map((item) => ({
    v: 1,
    kind: "item-login",
    at: start + DAY_MS / 2,
    provider: "native-anthropic",
    item,
    accountId: "aaaaaaaaaaaa",
    cause: "read",
  }));
  writeFileSync(
    usageRawPath(dateOf(start), env),
    rows.map((r) => `${JSON.stringify(r)}\n`).join("")
  );
  return dateOf(start);
}

function cursor(
  read: Record<string, { from: number; to: number }>,
  transcriptsOf: string[] = []
): void {
  const files = Object.fromEntries(
    transcriptsOf.map((item) => [`${item}${item}`, { dev: 1, ino: 1, size: 1, offset: 1, item }])
  );
  writeFileSync(harnessCursorPath(env), JSON.stringify({ version: 1, files, read }));
}

const markOf = (day: string) => hourlyMark(day, env);

describe("compaction marks a day whose transcripts were all read", () => {
  test("a day inside every known item's read interval gets the mark, as its last line", () => {
    const day = rawDay(RECENT);
    cursor({ [ITEM]: { from: RECENT - DAY_MS, to: NOW } });
    expect(compactUsageLedger({ now: NOW, env }).rolledUp).toEqual([day]);
    expect(markOf(day)).toMatchObject({ complete: true, reread: false });
    const lines = readFileSync(usageHourlyPath(day, env), "utf8").trimEnd().split("\n");
    const row = parseLedgerRow(lines[lines.length - 1]!)!;
    expect(row.kind).toBe("harness-read");
    expect(toEvent(row)).toBeNull();
    expect(modelEventOf(row)).toBeNull();
  });

  test("the async compaction writes the same mark", async () => {
    const day = rawDay(RECENT);
    cursor({ [ITEM]: { from: RECENT, to: RECENT + DAY_MS } });
    expect((await compactUsageLedgerAsync({ now: NOW, env })).rolledUp).toEqual([day]);
    expect(markOf(day)).toMatchObject({ complete: true });
  });

  test("no mark when an item was read only from the middle of the day", () => {
    const day = rawDay(RECENT, [ITEM, OTHER]);
    cursor({
      [ITEM]: { from: RECENT, to: NOW },
      [OTHER]: { from: RECENT + 1, to: NOW },
    });
    expect(compactUsageLedger({ now: NOW, env }).rolledUp).toEqual([day]);
    expect(markOf(day)).toMatchObject({ complete: false });
  });

  describe("beside a login item last read long ago", () => {
    const read = {
      [ITEM]: { from: FORCED, to: NOW },
      [OTHER]: { from: FORCED - 32 * DAY_MS, to: FORCED - 30 * DAY_MS },
    };

    test("the mark, when nothing was seen of that item since", () => {
      const day = rawDay(FORCED);
      cursor(read, [ITEM, OTHER]);
      expect(compactUsageLedger({ now: NOW, env }).rolledUp).toEqual([day]);
      expect(markOf(day)).toMatchObject({ complete: true });
    });

    test("no mark, when that item has transcripts and a login of the days after", () => {
      const day = rawDay(FORCED);
      rawDay(NOW - (NOW % DAY_MS), [OTHER]);
      cursor(read, [ITEM, OTHER]);
      expect(compactUsageLedger({ now: NOW, env }).rolledUp).toEqual([day]);
      expect(markOf(day)).toMatchObject({ complete: false });
    });

    test("the mark, when that item has a later login and no transcripts", () => {
      const day = rawDay(FORCED);
      rawDay(NOW - (NOW % DAY_MS), [OTHER]);
      cursor(read, [ITEM]);
      expect(compactUsageLedger({ now: NOW, env }).rolledUp).toEqual([day]);
      expect(markOf(day)).toMatchObject({ complete: true });
    });
  });

  describe("while another process holds the usage database", () => {
    /** A day whose mark waits for the store's word on an item last read long ago. */
    const compactLocked = async (opened: boolean) => {
      const day = rawDay(FORCED);
      cursor(
        {
          [ITEM]: { from: FORCED, to: NOW },
          [OTHER]: { from: FORCED - 32 * DAY_MS, to: FORCED - 30 * DAY_MS },
        },
        [ITEM, OTHER]
      );
      usageStore(env, { now: NOW });
      if (!opened) _closeUsageStoresForTests();
      // A row the store has not taken yet, so a sync has something to write.
      rawDay(NOW - (NOW % DAY_MS), [ITEM]);
      const other = new Database(usageStorePath(env));
      other.run("BEGIN IMMEDIATE");
      try {
        const started = performance.now();
        const result = await compactUsageLedgerAsync({ now: NOW, env });
        const waited = performance.now() - started;
        expect(result.rolledUp).toEqual([day]);
        return { waited, complete: markOf(day)?.complete };
      } finally {
        other.run("ROLLBACK");
        other.close();
      }
    };

    test("compaction does not wait for it, and leaves the day without the mark", async () => {
      for (const opened of [true, false]) {
        const { waited, complete } = await compactLocked(opened);
        expect(waited).toBeLessThan(2_000);
        expect(complete).toBe(false);
        rmSync(usageHourlyPath(dateOf(FORCED), env));
      }
      // The store waits for a writer again when anything else asks it.
      expect(usageStore(env, { now: NOW })?.itemLogins(0)).toHaveLength(2);
    }, 30_000);
  });

  test("compaction does not wait while another process recovers a corrupt usage database", async () => {
    const day = rawDay(FORCED);
    cursor(
      {
        [ITEM]: { from: FORCED, to: NOW },
        [OTHER]: { from: FORCED - 32 * DAY_MS, to: FORCED - 30 * DAY_MS },
      },
      [ITEM, OTHER]
    );
    const path = usageStorePath(env);
    writeFileSync(path, "not a database".repeat(1_000));
    const lock = acquireFileLockSync(`${path}.lock`, { staleMs: 30_000 });
    try {
      const started = performance.now();
      expect((await compactUsageLedgerAsync({ now: NOW, env })).rolledUp).toEqual([day]);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(markOf(day)).toMatchObject({ complete: false });
    } finally {
      lock.release();
    }
    // With the lock free the same call recovers it, and later ones have a store.
    expect(usageStore(env, { now: NOW, wait: false })?.itemLogins(0)).toHaveLength(1);
  });

  test("no mark when the day is compacted unread after the wait", () => {
    const day = rawDay(FORCED);
    cursor({});
    expect(compactUsageLedger({ now: NOW, env }).rolledUp).toEqual([day]);
    expect(markOf(day)).toMatchObject({ complete: false });
  });

  test("no mark without a cursor: nothing says the day was read", () => {
    const day = rawDay(RECENT);
    expect(compactUsageLedger({ now: NOW, env }).rolledUp).toEqual([day]);
    expect(markOf(day)).toMatchObject({ complete: false });
  });

  test("a day with no hourly file has no mark to read", () => {
    expect(markOf("2026-12-20")).toBeNull();
  });
});

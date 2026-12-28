import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessCursorPath, usageHourlyPath, usageRawPath } from "./paths.js";
import { historyStart, readSwitchHistory } from "./switch-history.js";
import { _closeUsageStoresForTests } from "./usage-store/usage-store.js";

const H = 3_600_000;
const DAY = 24 * H;
const NOW = Date.UTC(2026, 11, 26, 12, 30);
const provider = "native-anthropic";
const ITEM = "0123abcd";
const midnight = (date: string) => Date.parse(`${date}T00:00:00Z`);

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "claudish-history-unknown-"));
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

function hourly(date: string, marked: boolean): void {
  const rows: object[] = [
    {
      v: 1,
      kind: "harness-rollup",
      id: `harness:${date}`,
      hour: midnight(date) + 3 * H,
      provider,
      accountId: "aaaaaaaaaaaa",
      session: null,
      model: "m",
      n: 1,
      tokens: { input: 5, cacheRead: 0, cacheWrite: 0, output: 0 },
    },
  ];
  if (marked) rows.push({ v: 1, kind: "harness-read", at: midnight(date), provider });
  writeFileSync(usageHourlyPath(date, env), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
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

function login(at: number, item: string): void {
  const row = { v: 1, kind: "item-login", at, provider, item, accountId: "aaaaaaaaaaaa" };
  const date = new Date(at).toISOString().slice(0, 10);
  writeFileSync(usageRawPath(date, env), `${JSON.stringify({ ...row, cause: "read" })}\n`);
}

const history = (days: 7 | 14 = 7) => readSwitchHistory(env, { now: NOW, days, weights: null })!;

describe("the switch history names the hours whose use is not known", () => {
  test("as time spans: a day summary with no mark, outside the read interval", () => {
    hourly("2026-12-21", true);
    hourly("2026-12-22", false);
    hourly("2026-12-23", true);
    cursor({ [ITEM]: { from: midnight("2026-12-24"), to: NOW } });
    expect(history().unknown).toEqual([
      { from: midnight("2026-12-22"), to: midnight("2026-12-23") },
    ]);
  });

  test("an item only the day's logins name counts for that day", () => {
    hourly("2026-12-23", true);
    login(midnight("2026-12-25") + 5 * H, "eeff0011");
    cursor({ [ITEM]: { from: midnight("2026-12-24"), to: NOW } });
    expect(history().unknown).toEqual([
      { from: midnight("2026-12-25"), to: midnight("2026-12-26") },
    ]);
  });

  test("an unread item with transcripts counts up to seven days after its last login", () => {
    for (const date of ["2026-12-19", "2026-12-20", "2026-12-21"]) hourly(date, false);
    login(midnight("2026-12-13") + 5 * H, "eeff0011");
    cursor({ [ITEM]: { from: midnight("2026-12-13"), to: NOW } }, [ITEM, "eeff0011"]);
    expect(history().unknown).toEqual([{ from: historyStart(NOW, 7), to: midnight("2026-12-21") }]);
  });

  test("spans are cut to the history's own and to now", () => {
    hourly("2026-12-10", false);
    cursor({ [ITEM]: { from: NOW + DAY, to: NOW + DAY } });
    expect(history().unknown).toEqual([{ from: historyStart(NOW, 7), to: NOW }]);
  });

  test("absent when every hour is known, and without a cursor file", () => {
    hourly("2026-12-24", true);
    expect("unknown" in history()).toBe(false);
    cursor({ [ITEM]: { from: midnight("2026-12-24"), to: NOW } });
    expect("unknown" in history(14)).toBe(false);
  });
});

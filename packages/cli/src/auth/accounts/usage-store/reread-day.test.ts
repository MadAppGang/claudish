import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { usageHourlyPath, usageRawPath } from "../paths.js";
import { type UsageStore, _closeUsageStoresForTests, usageStore } from "./usage-store.js";

const DAY = "2026-12-22";
const HOUR = 3_600_000;
const START = Date.parse(`${DAY}T00:00:00Z`);
const NOW = Date.parse("2026-12-26T12:00:00Z");
const provider = "native-anthropic";
const A = "aaaaaaaaaaaa";

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "claudish-reread-store-"));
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

const text = (rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const tokens = (input: number) => ({ input, cacheRead: 0, cacheWrite: 0, output: 0 });
const response = {
  v: 1,
  kind: "response",
  at: START + HOUR,
  id: "req-1:1:x",
  provider,
  accountId: A,
  label: null,
  planClass: null,
  session: "sess-p",
  model: "m",
  reason: null,
  outcome: "ok",
  inTok: 7,
  cacheReadTok: 0,
  cacheWriteTok: 0,
  outTok: 0,
  finalInTok: 7,
  windows: null,
};
const harness = (id: string, input: number, hour = 2) => ({
  v: 1,
  kind: "harness-usage",
  at: START + hour * HOUR,
  provider,
  id: `h:req_${id}`,
  accountId: A,
  item: "0123abcd",
  session: null,
  model: "m",
  tokens: tokens(input),
});
const rollup = (kind: "rollup" | "harness-rollup", hour: number, input: number) => ({
  v: 1,
  kind,
  id: `${kind}:${hour}`,
  hour: START + hour * HOUR,
  provider,
  accountId: A,
  session: null,
  model: "m",
  n: 1,
  tokens: tokens(input),
  ...(kind === "rollup" ? { first: null, last: null, censoredMinutes: 0 } : {}),
});
const mark = (reread: boolean) => ({
  v: 1,
  kind: "harness-read",
  at: START,
  provider,
  ...(reread ? { reread: true } : {}),
});

/** Replace the hourly file, as a second read of the transcripts does. */
function putHourly(rows: object[]): void {
  const path = usageHourlyPath(DAY, env);
  writeFileSync(`${path}.tmp`, text(rows));
  renameSync(`${path}.tmp`, path);
}

function open(): UsageStore {
  const store = usageStore(env, { now: NOW });
  if (store === null) throw new Error("no store");
  return store;
}

const figures = (): [string, number, number][] =>
  open()
    .hourly({ provider, sinceMs: 0 })
    .map((r) => [r.source, (r.hour - START) / HOUR, r.input]);

const first = [rollup("rollup", 1, 7), rollup("harness-rollup", 2, 10)];
const reread = [
  rollup("rollup", 1, 7),
  rollup("harness-rollup", 2, 90),
  rollup("harness-rollup", 5, 40),
  mark(true),
];
const full: [string, number, number][] = [
  ["proxy", 1, 7],
  ["harness", 2, 90],
  ["harness", 5, 40],
];

describe("a day whose transcripts were read again", () => {
  test("holds the new figures and not the old ones, where the raw segment was counted", () => {
    writeFileSync(usageRawPath(DAY, env), text([response, harness("a", 10)]));
    putHourly(first);
    expect(figures()).toEqual([
      ["proxy", 1, 7],
      ["harness", 2, 10],
    ]);
    putHourly(reread);
    expect(figures()).toEqual(full);
    expect(figures()).toEqual(full);
  });

  test("a store built after the second read has the same figures", () => {
    writeFileSync(usageRawPath(DAY, env), text([response, harness("a", 10)]));
    putHourly(reread);
    expect(figures()).toEqual(full);
  });

  test("a late raw line of the day adds its own traffic and no transcript row", () => {
    writeFileSync(usageRawPath(DAY, env), text([response, harness("a", 10)]));
    putHourly(reread);
    figures();
    writeFileSync(
      usageRawPath(DAY, env),
      text([response, harness("a", 10), harness("b", 5), { ...response, id: "req-2:1:x" }])
    );
    expect(figures()).toEqual([["proxy", 1, 14], ...full.slice(1)]);
  });

  test("a raw segment replaced by a shorter one is counted again, the second read kept", () => {
    writeFileSync(usageRawPath(DAY, env), text([response, harness("a", 10), harness("b", 5)]));
    putHourly(reread);
    figures();
    writeFileSync(usageRawPath(DAY, env), text([response, harness("a", 10)]));
    expect(figures()).toEqual(full);
  });

  test("a day known only from its hourly file takes the new one", () => {
    putHourly(first);
    figures();
    putHourly(reread);
    expect(figures()).toEqual(full);
  });

  test("an unchanged summary is counted once and not read again", () => {
    const readBySync = () => {
      const spy = spyOn(fs, "readSync");
      try {
        open();
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    putHourly(reread);
    expect(readBySync()).toBeGreaterThan(0);
    expect(readBySync()).toBe(0);
    writeFileSync(usageRawPath(DAY, env), text([response, harness("a", 10)]));
    expect(readBySync()).toBeGreaterThan(0);
    expect(readBySync()).toBe(0);
    expect(figures()).toEqual(full);
  });

  test("the mark of a first full read changes no figure", () => {
    writeFileSync(usageRawPath(DAY, env), text([response, harness("a", 10)]));
    putHourly([...first, mark(false)]);
    expect(figures()).toEqual([
      ["proxy", 1, 7],
      ["harness", 2, 10],
    ]);
  });
});

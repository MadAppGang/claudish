/**
 * The ledger rows the switch history reads: an outcome row carries an automatic switch's cause,
 * and a refused switch has its own row. Scratch accounts directory.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordSwitchRefused } from "./forecast-history-record.js";
import { outcomeRowOf } from "./forecast-history.js";
import { parseLedgerRow, utcDay } from "./ledger/ledger-row.js";
import { _resetLedgerWriterForTests, flushUsageLedger } from "./ledger/ledger-writer.js";
import { usageRawPath } from "./paths.js";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const T = Date.parse("2026-12-06T10:00:00Z");
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "switch-rows-"));
  env = {
    HOME: join(root, "home"),
    CLAUDE_CONFIG_DIR: join(root, "home", ".claude"),
    CLAUDISH_ACCOUNTS_DIR: join(root, "accounts"),
  };
  _resetLedgerWriterForTests();
});
afterEach(() => {
  _resetLedgerWriterForTests();
  rmSync(root, { recursive: true, force: true });
});

test("an automatic switch's outcome row carries its cause; a manual one none", () => {
  const auto = outcomeRowOf({
    at: T,
    from: A,
    to: B,
    kind: "auto",
    expected: null,
    history: [],
    why: "threshold",
  });
  expect(auto.why).toBe("threshold");
  expect(
    parseLedgerRow(JSON.stringify({ v: 1, provider: "native-anthropic", ...auto }))
  ).not.toBeNull();
  const manual = outcomeRowOf({
    at: T,
    from: A,
    to: B,
    kind: "manual",
    expected: null,
    history: [],
  });
  expect("why" in manual).toBe(false);
});

test("a refused switch row: closed kinds and pattern-checked ids only", () => {
  const row = {
    v: 1,
    kind: "switch-refused",
    at: T,
    provider: "native-anthropic",
    from: A,
    to: B,
    refusal: "locked",
    why: "limit",
  };
  expect(parseLedgerRow(JSON.stringify(row))).toEqual(row as never);
  expect(parseLedgerRow(JSON.stringify({ ...row, refusal: "because" }))).toBeNull();
  expect(parseLedgerRow(JSON.stringify({ ...row, to: "../x" }))).toBeNull();
  expect(parseLedgerRow(JSON.stringify({ ...row, reason: "free text" }))).toBeNull();
});

test("recordSwitchRefused appends the row to the raw ledger", async () => {
  recordSwitchRefused({ at: T, from: A, to: B, refusal: undefined, why: null, env });
  await flushUsageLedger();
  const line = readFileSync(usageRawPath(utcDay(T), env), "utf8").trim();
  expect(parseLedgerRow(line)).toMatchObject({
    kind: "switch-refused",
    from: A,
    to: B,
    refusal: "other",
    why: null,
  });
});

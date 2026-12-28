import { expect, test } from "bun:test";
import { parseLedgerRow, toEvent } from "../ledger/ledger-row.js";
import { calibration } from "./calibrate.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { rateSpans } from "./profile.js";
import { initialState, observeAll } from "./state.js";
import type { AllowanceConfig, AllowanceEvent, AllowanceState } from "./types.js";
import { usageByHour } from "./usage.js";

const hour = 3_600_000;
const minute = 60_000;
const start = Date.UTC(2026, 11, 26, 12);
const account = "aaaaaaaaaaaa";
const item = "aabbccdd";
const week = "len:10080";
const claude: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" };
const codex: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "openai-codex" };

type ReadState = AllowanceState & {
  readIntervals?: Record<string, { from: number; to: number }>;
};

const snapshot = (at: number, usedFraction: number): AllowanceEvent => ({
  kind: "snapshot",
  at,
  account,
  windows: [
    {
      key: week,
      slot: "7d",
      lengthMinutes: 10080,
      usedFraction,
      resetAt: start + 72 * hour,
      rejected: false,
      quantum: 0.01,
    },
  ],
});

const response = (at: number, input: number): AllowanceEvent => ({
  kind: "response",
  id: `read-coverage-${at}:0:${account}`,
  at,
  account,
  session: null,
  model: "model",
  tokens: { input, cacheRead: 0, cacheWrite: 0, output: 0 },
  finalInput: input,
  windows: null,
  outcome: "ok",
});

const login = (at: number): AllowanceEvent => ({
  kind: "item-login",
  at,
  item,
  account,
  cause: "read",
});

const observed = [login(start - minute), login(start + 50 * minute), login(start + 2 * hour)];
const span = [
  snapshot(start, 0.25),
  response(start + 30 * minute, 128),
  snapshot(start + hour, 0.375),
];

function size(
  events: AllowanceEvent[],
  config: AllowanceConfig,
  readIntervals?: ReadState["readIntervals"]
) {
  const folded = observeAll(initialState(), events, config);
  const state: ReadState = readIntervals === undefined ? folded : { ...folded, readIntervals };
  const beta = calibration(state, account, config).beta[week];
  return beta === undefined ? null : Math.round(1 / beta.value);
}

test("a percentage rise with few tokens sizes nothing before the transcript is read", () => {
  expect(size([...span, ...observed], claude)).toBeNull();
});

test("an interval that ends before the calibration span sizes nothing", () => {
  expect(
    size([...span, ...observed], claude, {
      [item]: { from: start - hour, to: start - 1 },
    })
  ).toBeNull();
});

test("the login item's interval over the span sizes it; another item's interval does not", () => {
  const events = [...span, ...observed];
  const covering = { from: start, to: start + hour };

  expect({
    loginItem: size(events, claude, { [item]: covering }),
    otherItem: size(events, claude, { eeff0011: covering }),
  }).toEqual({ loginItem: 1024, otherItem: null });
});

test("calibration cuts a span at the read end before the later usage and reading", () => {
  const events = [
    ...observed,
    ...span,
    response(start + 90 * minute, 1024),
    snapshot(start + 2 * hour, 0.875),
  ];

  expect(
    size(events, claude, {
      [item]: { from: start, to: start + hour + minute },
    })
  ).toBe(1024);
});

test("Codex still sizes its window without a login observation or read interval", () => {
  expect(size(span, codex)).toBe(1024);
});

test("usage without an account raises the pool rate without adding to any account", () => {
  const now = start + 30 * hour;
  const baseline = observeAll(
    initialState(),
    [response(start + minute, 0), response(now - hour + minute, 240), snapshot(now - hour, 0.25)],
    claude
  );
  const row = parseLedgerRow(
    JSON.stringify({
      v: 1,
      kind: "harness-usage",
      provider: "native-anthropic",
      id: "h:req_PoolUsage",
      at: now - hour + 2 * minute,
      item,
      accountId: null,
      session: null,
      model: "model",
      tokens: { input: 480, cacheRead: 0, cacheWrite: 0, output: 0 },
    })
  );
  const event = row && toEvent(row);
  const before = {
    rate: rateSpans(baseline, now).short,
    accounts: structuredClone(baseline.accounts),
    hourGrid: usageByHour(baseline, now, 3).accounts,
  };
  const withPoolUsage = observeAll(baseline, event ? [event] : [], claude);

  expect({
    before: before.rate,
    after: rateSpans(withPoolUsage, now).short,
    accounts: withPoolUsage.accounts,
    hourGrid: usageByHour(withPoolUsage, now, 3).accounts,
  }).toEqual({
    before: 120,
    after: 360,
    accounts: before.accounts,
    hourGrid: before.hourGrid,
  });
});

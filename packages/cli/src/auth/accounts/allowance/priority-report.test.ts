import { expect, test } from "bun:test";
import { buildReport } from "../allowance-service.js";
import * as M from "./index.js";
import type { AllowanceConfig, AllowanceEvent, AllowanceState } from "./types.js";

// The report's priority-fill fields: each account's measured weekly allowance, its place in the
// order the rule fills, whether that order is the user's pin, how long it has gone unused, and
// how many accounts this week needs.

const H = 3_600_000;
const D = 24 * H;
const T = Date.parse("2026-10-26T00:00:00Z");
const ONE = "111111111111";
const TWO = "222222222222";
const THREE = "333333333333";
const IDS = [ONE, TWO, THREE];
const cfg: AllowanceConfig = {
  ...M.DEFAULT_ALLOWANCE_CONFIG,
  // The default provider: every request is claudish's, so each account calibrates from its spans.
  seed: 7,
  FORECAST_PATHS: 50,
  TRAJ_PATHS: 20,
};

function response(at: number, account: string, tokens: number, used?: number): AllowanceEvent {
  return {
    kind: "response",
    id: `${account}-${at}`,
    at,
    account,
    session: null,
    model: "contract-model",
    tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
    finalInput: tokens,
    outcome: "ok",
    windows:
      used === undefined
        ? []
        : [
            {
              key: "len:10080",
              slot: "secondary",
              lengthMinutes: 10080,
              usedFraction: used,
              resetAt: T + 150 * H,
              quantum: 0.01,
              rejected: false,
            },
          ],
  };
}

function state(): AllowanceState {
  const events: AllowanceEvent[] = [
    {
      kind: "accounts",
      at: T - 20 * D,
      accounts: IDS.map((id, order) => ({ id, order, enabled: true, planClass: null })),
    },
  ];
  // ONE and TWO: 12M tokens move the week 12 points (100M a week); THREE: 6 points (200M a week).
  for (const id of IDS) {
    const step = id === THREE ? 0.06 : 0.12;
    const start = T - 18 * D;
    for (const [hours, k, tokens] of [
      [0, 0, 0],
      [1, 1, 12e6],
      [3, 2, 12e6],
      [6, 3, 12e6],
    ] as const)
      events.push(response(start + hours * H, id, tokens, 0.1 + k * step));
  }
  // ONE serves the last week; TWO served once 16 days ago; THREE not since the calibration.
  for (let i = 7 * 24; i > 0; i--) events.push(response(T - i * H + H / 2, ONE, 1e6));
  events.push(response(T - 16 * D, TWO, 1e6));
  for (const id of IDS) events.push(response(T - H / 4, id, 0, 0.3));
  return M.observeAll(M.initialState(), events, cfg);
}

function report(priority?: string[], priorityPinned?: boolean) {
  return buildReport({
    s: state(),
    now: T,
    horizonMs: 168 * H,
    cfg: { ...cfg, ...(priority ? { priority } : {}) },
    cal: { offsets: [] },
    fc: null,
    labels: new Map(IDS.map((id, i) => [id, `account ${i + 1}`])),
    alerts: { active: [], blockedNow: false, status: "ok" },
    poolActive: ONE,
    ...(priorityPinned ? { priorityPinned } : {}),
  });
}

test("each account's weekly allowance, measured from its own readings", () => {
  const r = report();
  const weekly = (id: string) => r.accounts.find((a) => a.id === id)?.weeklyTokens ?? 0;
  expect(weekly(ONE)).toBeGreaterThan(0.8e8);
  expect(weekly(ONE)).toBeLessThan(1.2e8);
  expect(weekly(THREE) / weekly(ONE)).toBeGreaterThan(1.6);
});

test("the place in the order the rule fills, and whether the order is pinned", () => {
  const measured = report([THREE, ONE, TWO]);
  expect(Object.fromEntries(measured.accounts.map((a) => [a.id, a.priority]))).toEqual({
    [THREE]: 1,
    [ONE]: 2,
    [TWO]: 3,
  });
  expect(measured.accounts.every((a) => a.priorityPinned === undefined)).toBe(true);
  const pinned = report([TWO, THREE, ONE], true);
  expect(pinned.accounts.find((a) => a.id === TWO)?.priority).toBe(1);
  expect(pinned.accounts.every((a) => a.priorityPinned === true)).toBe(true);
  // No order: config order.
  expect(report().accounts.map((a) => a.priority)).toEqual([1, 2, 3]);
});

test("whole days since the account last served: a cancel candidate after 14", () => {
  const r = report();
  const unused = (id: string) => r.accounts.find((a) => a.id === id)?.unusedDays;
  expect(unused(ONE)).toBe(0);
  expect(unused(TWO)).toBe(16);
  expect(unused(THREE)).toBe(17);
});

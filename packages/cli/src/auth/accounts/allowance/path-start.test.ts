import { expect, test } from "bun:test";
import { buildReport } from "../allowance-service.js";
import * as M from "./index.js";
import type { AllowanceConfig, AllowanceEvent, AllowanceState } from "./types.js";

// The forecast's paths start where the proxy's switching rule is sticky (state.json `active`),
// not on the account Claude Code holds, when the two differ and both are under their switch-at.

const H = 3_600_000;
const T = Date.parse("2026-10-26T00:00:00Z");
const ONE = "111111111111";
const TWO = "222222222222";
const THREE = "333333333333";
const FOUR = "444444444444";
const IDS = [ONE, TWO, THREE, FOUR];
const utc = { offsets: [] };
const cfg: AllowanceConfig = {
  ...M.DEFAULT_ALLOWANCE_CONFIG,
  provider: "anthropic",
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
      at: T - 9 * 24 * H,
      accounts: IDS.map((id, order) => ({ id, order, enabled: true, planClass: null })),
    },
  ];
  // Each account's size: 12M tokens move its week by 12 points.
  for (const id of IDS) {
    const start = T - 8 * 24 * H;
    for (const [hours, fraction, tokens] of [
      [0, 0.1, 0],
      [1, 0.22, 12e6],
      [3, 0.34, 12e6],
      [6, 0.46, 12e6],
    ] as const)
      events.push(response(start + hours * H, id, tokens, fraction));
  }
  // A steady demand of 4M tokens an hour for the last week.
  for (let i = 7 * 24; i > 0; i--) events.push(response(T - i * H + H / 2, ONE, 4e6));
  // Every account at 30% now: all are under the 99% switch-at.
  for (const id of IDS) events.push(response(T - H / 4, id, 0, 0.3));
  return M.observeAll(M.initialState(), events, cfg);
}

function report(pathStart: string | undefined) {
  return buildReport({
    s: state(),
    now: T,
    horizonMs: 168 * H,
    cfg,
    cal: utc,
    fc: null,
    labels: new Map(IDS.map((id, i) => [id, `account ${i + 1}`])),
    alerts: { active: [], blockedNow: false, status: "ok" },
    poolActive: FOUR,
    ...(pathStart !== undefined ? { pathStart } : {}),
  });
}

test("held 4, active 1, both under threshold: the paths start on account 1, as the proxy would", () => {
  const proxy = report(ONE);
  // The panel still marks the account Claude Code holds.
  expect(proxy.accounts.find((a) => a.active)?.id).toBe(FOUR);
  // Account 1 serves first, so the first takeover is account 2 (next in config order).
  const takeovers = proxy.trajectory.takeovers ?? [];
  expect(takeovers.length).toBeGreaterThan(0);
  expect(takeovers[0]?.accountId).toBe(TWO);

  // Control: started from the held account, account 4 serves first and hands over to account 1.
  const held = report(undefined);
  expect(held.trajectory.takeovers?.[0]?.accountId).toBe(ONE);
});

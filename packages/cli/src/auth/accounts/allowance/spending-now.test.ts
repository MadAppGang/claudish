import { describe, expect, test } from "bun:test";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import * as M from "./index.js";
import { spendingNow } from "./state.js";
import type { AllowanceConfig, AllowanceEvent } from "./types.js";

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T09:34:00Z");
const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" };
const THREE = "333333333333";
const EIGHT = "888888888888";

function response(at: number, account: string, tokens: number): AllowanceEvent {
  return {
    kind: "response",
    id: `${account}-${at}`,
    at,
    account,
    session: null,
    model: "m",
    tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
    finalInput: tokens,
    outcome: "ok",
    windows: [],
  };
}

describe("the account being spent now, by evidence", () => {
  test("the account that served most in the last hour, not state.json's stale active", () => {
    // Measured shape: Claude Code's own login (8) spent 223M in the last hour, the active account
    // (3) a trickle of 6M.
    const events: AllowanceEvent[] = [
      {
        kind: "accounts",
        at: NOW - 10 * H,
        active: THREE,
        accounts: [THREE, EIGHT].map((id, order) => ({
          id,
          order,
          enabled: true,
          planClass: null,
        })),
      },
      response(NOW - 50 * 60_000, EIGHT, 120e6),
      response(NOW - 20 * 60_000, THREE, 6e6),
      response(NOW - 60_000, EIGHT, 103e6),
    ];
    const s = M.observeAll(M.initialState(), events, cfg);
    expect(s.poolActive).toBe(THREE);
    expect(spendingNow(s, NOW)).toBe(EIGHT);
  });

  test("nothing served in the last hour: no evidence", () => {
    const s = M.observeAll(M.initialState(), [response(NOW - 3 * H, EIGHT, 5e6)], cfg);
    expect(spendingNow(s, NOW)).toBeNull();
  });
});

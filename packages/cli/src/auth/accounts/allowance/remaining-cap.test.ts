/**
 * The predictor never has an account serve more than it has left: an account with 3 % of its week
 * left serves at most that share (its remaining over its plan sizing β, in cu) before the next
 * account takes over, however long the trajectory runs. The panel's active band and next line are
 * drawn from these decisions, so they cannot show it in use longer either.
 */
import { describe, expect, test } from "bun:test";
import * as api from "./index.js";
import type { AccountView, AllowanceConfig, WindowReading } from "./types.js";

const H = 3_600_000;
const T = Date.parse("2026-10-26T00:00:00Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const W = "len:10080";
const BETA = 1e-8;
const cfg: AllowanceConfig = { ...api.DEFAULT_ALLOWANCE_CONFIG, seed: 7, REQ_OUTPUT_EST: 0 };

function reading(used: number, reset: number): WindowReading {
  return {
    key: W,
    slot: "primary",
    lengthMinutes: 10080,
    usedFraction: used,
    resetAt: reset,
    quantum: 0.01,
    rejected: false,
  };
}

function view(id: string, remaining: number, order: number): AccountView {
  return api.finishView(
    {
      account: id,
      order,
      windows: [
        {
          ...reading(1 - remaining, T + 100 * H),
          remaining,
          provenance: "observed",
          semantics: "fixed-start",
        },
      ],
      beta: { [W]: { value: BETA, quality: "calibrated", relSd: 0 } },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: T,
    },
    T
  );
}

describe("an account serves no more than it has left", () => {
  // A has 3 % of its week left: 0.03 / β = 3e6 cu; demand 1e6 cu an hour, so three hours.
  const share = 0.03 / BETA;
  const demand = Array(48).fill(1e6);
  for (const strategy of [api.sticky, api.ebr] as const) {
    test(`3 % left holds at most its share, then the next account serves (${strategy === api.sticky ? "sticky" : "ebr"})`, () => {
      const r = api.simulate([view(A, 0.03, 2), view(B, 1, 1)], demand, cfg, {
        now: T,
        strategy,
        thread: { account: A, lastSwitchAt: null, contextTokens: 0 },
        poolActive: A,
      });
      const servedByA = r.decisions
        .filter((d) => d.account === A)
        .reduce((sum, d) => sum + d.cu, 0);
      expect(servedByA).toBeLessThanOrEqual(share * 1.0001);
      // B takes over no later than A's share runs out (the fourth hour), and serves from then on.
      const firstB = r.decisions.find((d) => d.account === B);
      expect(firstB).toBeDefined();
      expect(firstB!.k).toBeLessThanOrEqual(Math.ceil(share / 1e6));
      expect(
        r.decisions.filter((d) => d.k > Math.ceil(share / 1e6)).every((d) => d.account !== A)
      ).toBe(true);
    });
  }
});

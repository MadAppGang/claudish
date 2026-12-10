import { expect, test } from "bun:test";
import { finishView } from "./capacity.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { simulate } from "./simulate.js";
import { sticky } from "./strategies/sticky.js";
import type { AccountView } from "./types.js";

const H = 3_600_000;
const T = Date.parse("2026-12-05T10:00:00Z");
const [A, B] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"];

function view(id: string, order: number, used: number, resetH: number): AccountView {
  return finishView(
    {
      account: id,
      order,
      windows: [
        {
          key: "7d",
          slot: "7d",
          lengthMinutes: 10080,
          remaining: 1 - used,
          resetAt: T + resetH * H,
          provenance: "observed",
          semantics: "fixed-start",
          quantum: 0.01,
          rejected: false,
        },
      ],
      beta: { "7d": { value: 1e-8, relSd: 0, quality: "calibrated" } },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: T,
    },
    T
  );
}

test("the next hour starts on the account that served last in this one, not the first", () => {
  // A has 4M tokens to its 99 % mark and hands over to B inside hour 0 (30M demanded).
  const views = [view(A, 0, 0.95, 100), view(B, 1, 0.1, 120)];
  const r = simulate(
    views,
    [30e6, 1e6],
    { ...DEFAULT_ALLOWANCE_CONFIG, thresholds: { switchAt: 0.99 } },
    {
      now: T,
      strategy: sticky,
      thread: { account: A, lastSwitchAt: null, contextTokens: null },
      poolActive: A,
    }
  );
  const hour1 = r.decisions.filter((d) => d.k === 1);
  expect(hour1[0]).toMatchObject({ account: B, reason: "sticky" });
});

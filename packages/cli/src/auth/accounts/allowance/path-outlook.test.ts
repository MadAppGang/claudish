import { describe, expect, test } from "bun:test";
import { finishView } from "./capacity.js";
import type { SimResult } from "./simulate.js";
import { pathOutlook } from "./trajectory.js";
import type { AccountView } from "./types.js";

// What the panel shows besides the switches derives from the drawn path of the one run.

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T10:00:00Z");
const END = NOW + 48 * H;
const [A, B, C] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"];
const SIZE = 1e9; // tokens in one account's week

function view(id: string, order: number): AccountView {
  return finishView(
    {
      account: id,
      order,
      windows: [
        {
          key: "7d",
          slot: "7d",
          lengthMinutes: 10080,
          remaining: 0.5,
          resetAt: NOW + 100 * H,
          provenance: "observed",
          semantics: "fixed-start",
          quantum: 0.01,
          rejected: false,
        },
      ],
      beta: { "7d": { value: 1 / SIZE, relSd: 0, quality: "calibrated" } },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: NOW,
    },
    NOW
  );
}
const views = [view(A, 0), view(B, 1), view(C, 2)];

/** A path: A serves to hour 10, B to hour 20, then blocked from 20 to 30 by both 7d windows. */
function path(blockedFrom: number | null, leftAtEnd: Record<string, number>): SimResult {
  const blocked = Array.from({ length: 48 }, (_, k) => ({
    blocked: blockedFrom !== null && k >= blockedFrom && k < blockedFrom + 10,
    kind: "7d" as const,
  }));
  const decisions = Array.from({ length: 48 }, (_, k) => ({
    k,
    account: k < 10 ? A : k < 20 ? B : null,
    reason: "sticky" as const,
    usedPlan: false,
    cu: k < 20 ? 1e6 : 0,
  }));
  return {
    start: NOW,
    buckets: 48,
    served: Array.from({ length: 48 }, (_, k) => (k < 20 ? 1e6 : 0)),
    unserved: Array.from({ length: 48 }, (_, k) => (blocked[k]?.blocked ? 5e7 : 0)),
    blocked,
    leftoverAtReset: { [A]: null, [B]: null, [C]: null },
    waste: 0,
    gaps:
      blockedFrom === null
        ? []
        : [
            {
              kind: "7d",
              start: NOW + blockedFrom * H,
              end: NOW + (blockedFrom + 10) * H,
              lengthMs: 10 * H,
              binding: [
                { account: A, window: "7d" },
                { account: B, window: "7d" },
              ],
            },
          ],
    remainingCombined: [],
    remainingAt: Array.from({ length: 48 }, () => ({
      [A]: { "7d": leftAtEnd[A] ?? 0 },
      [B]: { "7d": leftAtEnd[B] ?? 0 },
      [C]: { "7d": leftAtEnd[C] ?? 0 },
    })),
    decisions,
    replans: 0,
  } as unknown as SimResult;
}

describe("the panel's gaps, week line and accounts needed come from the drawn path", () => {
  const rep = path(20, { [A]: 0, [B]: 0.005, [C]: 1 });
  const results = [rep, path(20, {}), path(null, {}), path(null, {})];
  const out = pathOutlook(rep, results, views, { thresholds: { switchAt: 0.99 } }, NOW, END, "cu");

  test("its gaps are the drawn path's own, with the share of paths blocked over each", () => {
    expect(out.gaps).toEqual([
      {
        kind: "7d",
        start: NOW + 20 * H,
        end: NOW + 30 * H,
        hours: 10,
        probability: 0.5,
        level: "warn",
        accounts: [A, B],
      },
    ]);
  });

  test("the week line: accounts the path uses, and what is left below each switch-at at the refill", () => {
    expect(out.weekUnused.accountsInUse).toBe(2);
    expect(out.weekUnused.accounts).toBe(3);
    // C idle and full: 0.99 of its week unused; B at 0.5 % left: 0 below its 99 % mark.
    expect(out.weekUnused.unusedTokens).toBeCloseTo(0.99 * SIZE, -3);
    expect(out.weekUnused.unusedShare).toBeCloseTo(1 / 3, 6);
  });

  test("accounts needed: the drawn path's unserved demand over a typical account", () => {
    // 10 blocked hours × 50M = 500M against 0.99G per account: 1 more.
    expect(out.accountsNeeded).toEqual({ add: 1, at: "week", pace: "long" });
  });

  test("hourly: each hour's served tokens by the account serving them, and demand across all paths", () => {
    const h = out.hourly;
    expect(h.start).toBe(NOW);
    expect(h.served.length).toBe(48);
    expect(h.served[0]).toEqual([{ account: A, tokens: 1e6 }]);
    expect(h.served[15]).toEqual([{ account: B, tokens: 1e6 }]);
    expect(h.served[25]).toEqual([]);
    // Hour 25: two of four paths blocked with 50M unserved, two idle.
    expect(h.demand.p10[25]).toBe(0);
    expect(h.demand.p90[25]).toBe(5e7);
    expect(h.demand.p50[0]).toBe(1e6);
  });

  test("an unread account's assumed window counts in neither the week line nor its allowance", () => {
    const unread = { ...view(C, 2), unread: true as const };
    const withUnread = pathOutlook(
      rep,
      results,
      [view(A, 0), view(B, 1), unread],
      { thresholds: { switchAt: 0.99 } },
      NOW,
      END,
      "cu"
    );
    expect(withUnread.weekUnused.accounts).toBe(2);
    expect(withUnread.weekUnused.unusedTokens).toBe(0);
  });
});

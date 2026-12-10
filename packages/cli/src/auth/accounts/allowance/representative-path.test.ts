import { describe, expect, test } from "bun:test";
import type { SimResult } from "./simulate.js";
import { representativeResult } from "./trajectory.js";
import type { AccountView } from "./types.js";

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T10:00:00Z");
const END = NOW + 50 * H;
const [A, B, C, D] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"];

/** A path whose decisions serve `legs` in turn, each from its bucket on. */
function path(legs: [string, number][]): SimResult {
  const decisions = [];
  for (let k = 0; k < 50; k++) {
    const current = [...legs].reverse().find(([, from]) => from <= k)?.[0] ?? A;
    decisions.push({ k, account: current, reason: "sticky" as const, usedPlan: false, cu: 1 });
  }
  return {
    start: NOW,
    buckets: 50,
    served: [],
    unserved: [],
    blocked: [],
    leftoverAtReset: {},
    waste: 0,
    gaps: [],
    remainingCombined: [],
    remainingAt: [],
    decisions,
    replans: 0,
  } as unknown as SimResult;
}

const views = [A, B, C, D].map((account, order) => ({ account, order }) as unknown as AccountView);

describe("the representative path is a typical path, not a heavy one", () => {
  test("when most paths never leave A, the one drawn never leaves A", () => {
    // 7 typical paths stay on A; 3 heavy ones drain A, B and C in turn.
    const typical = Array.from({ length: 7 }, () => path([[A, 0]]));
    const heavy = Array.from({ length: 3 }, (_, i) =>
      path([
        [A, 0],
        [B, 10 + i],
        [C, 20 + i],
        [D, 30 + i],
      ])
    );
    const results = [...heavy, ...typical];
    const rep = representativeResult(results, views, A, NOW, END);
    expect(rep).not.toBeNull();
    expect(typical).toContain(rep!.result);
  });

  test("when most paths do move on, the path drawn is the one nearest the usual takeover", () => {
    const results = [12, 14, 15, 16, 30].map((k) =>
      path([
        [A, 0],
        [B, k],
      ])
    );
    const rep = representativeResult(results, views, A, NOW, END);
    expect(rep!.result).toBe(results[2]);
  });
});

import { describe, expect, test } from "bun:test";
import type { SimResult } from "./simulate.js";
import { allTakeovers, exhaustedOn } from "./trajectory.js";

const H = 3_600_000;
const T = Date.parse("2026-12-05T10:00:00Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const W = "len:10080";

/**
 * A serves hours 0–2 and is spent at hour 3 (remaining 0.005); B serves hours 3–5;
 * A's week refills at hour 6 and A takes over again.
 */
function path(): SimResult {
  const decisions = [
    { k: 0, account: A, cu: 1 },
    { k: 1, account: A, cu: 1 },
    { k: 2, account: A, cu: 1 },
    { k: 3, account: B, cu: 1 },
    { k: 4, account: B, cu: 1 },
    { k: 5, account: B, cu: 1 },
    { k: 6, account: A, cu: 1 },
  ].map((d) => ({ ...d, reason: "sticky", usedPlan: false }));
  const remainingAt = Array.from({ length: 8 }, (_, k) => ({
    [A]: { [W]: k <= 2 ? 0.3 - 0.1 * k : k < 6 ? 0.005 : 1 },
    [B]: { [W]: 0.8 },
  }));
  return { start: T, decisions, remainingAt } as unknown as SimResult;
}

describe("the representative path's takeovers and out-of-service spans", () => {
  test("every takeover, returns included, in order", () => {
    expect(allTakeovers(path(), A, T, T + 24 * H)).toEqual([
      [B, T + 3 * H],
      [A, T + 6 * H],
    ]);
  });

  test("A is out of service from B's takeover to its week's refill, at its used share then", () => {
    // Spent at a 99 % switch-at; B stopped healthy (A came back) and has no span.
    const spent = (_a: string, _k: string, used: number) => used >= 0.99;
    expect(exhaustedOn(path(), A, T, T + 24 * H, spent)).toEqual([
      { account: A, from: T + 3 * H, to: T + 6 * H, usedFraction: 0.995 },
    ]);
  });
});

import { expect, test } from "bun:test";
import type { SimResult } from "./simulate.js";
import { exhaustedOn } from "./trajectory.js";

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T10:00:00Z");
const [A, B] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"];

test("the out-of-service span follows the window that stopped the account, not the least full one", () => {
  // A serves hours 0–2 and stops when its 5-hour window reaches its own 0.7 maximum; its week
  // has less left (0.2) but is under the 99 % switch-at. The 5 hours refill at hour 6.
  const decisions = Array.from({ length: 10 }, (_, k) => ({
    k,
    account: k < 3 ? A : B,
    reason: "sticky" as const,
    usedPlan: false,
    cu: 1,
  }));
  const remainingAt = Array.from({ length: 10 }, (_, k) => ({
    [A]: { "5h": k >= 6 ? 1 : k >= 3 ? 0.25 : 0.5, "7d": k >= 3 ? 0.2 : 0.3 },
    [B]: { "5h": 1, "7d": 1 },
  }));
  const r = { start: NOW, buckets: 10, decisions, remainingAt } as unknown as SimResult;
  const spent = (_account: string, key: string, used: number) =>
    key === "5h" ? used >= 0.7 - 1e-9 : used >= 0.99 - 1e-9;
  const out = exhaustedOn(r, A, NOW, NOW + 10 * H, spent);
  expect(out).toEqual([{ account: A, from: NOW + 3 * H, to: NOW + 6 * H, usedFraction: 0.75 }]);
});

/**
 * The by-hour index `contributions` reads instead of scanning: an account's served cu in (t0, t1]
 * by prefix sums, and each session's cu on an account in (t0, t1] from the session cells of that
 * account, sorted by hour. Both must equal the direct scans they replace.
 */

import { describe, expect, test } from "bun:test";
import { servedIndexOf } from "./served-index.js";
import type { AllowanceState } from "./types.js";

const H = 3_600_000;
const T = Date.parse("2026-12-01T00:00:00Z");

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A state with served lists and session cells only: what the index reads. */
function state(seed: number): AllowanceState {
  const r = rng(seed);
  const accounts: Record<string, { served: { at: number; cu: number }[] }> = {};
  const sessions: Record<string, { hours: { hour: number; account: string; cu: number }[] }> = {};
  for (const id of ["a", "b"]) {
    const served: { at: number; cu: number }[] = [];
    for (let i = 0; i < 300; i++)
      served.push({ at: T + Math.floor(r() * 48 * H), cu: Math.floor(r() * 1e6) });
    served.sort((x, y) => x.at - y.at);
    accounts[id] = { served };
  }
  for (let k = 0; k < 20; k++) {
    const hours: { hour: number; account: string; cu: number }[] = [];
    for (let i = 0; i < 10; i++) {
      hours.push({
        hour: T + Math.floor(r() * 48) * H,
        account: r() < 0.5 ? "a" : "b",
        cu: Math.floor(r() * 1e6),
      });
    }
    sessions[`s${k}`] = { hours };
  }
  return { accounts, sessions } as unknown as AllowanceState;
}

/** The scans `contributions` ran before the index. */
function servedInScan(s: AllowanceState, account: string, t0: number, t1: number): number {
  let cu = 0;
  for (const x of s.accounts[account]?.served ?? []) if (x.at > t0 && x.at <= t1) cu += x.cu;
  return cu;
}
function sessionsInScan(s: AllowanceState, account: string, t0: number, t1: number) {
  const out = new Map<string, number>();
  const totals = new Map<number, number>();
  for (const [key, track] of Object.entries(s.sessions)) {
    for (const cell of track.hours) {
      if (cell.account !== account || cell.hour + H <= t0 || cell.hour > t1) continue;
      let total = totals.get(cell.hour);
      if (total === undefined) {
        total = servedInScan(s, account, cell.hour - 1, cell.hour + H - 1);
        totals.set(cell.hour, total);
      }
      if (!(total > 0)) continue;
      const inside = servedInScan(
        s,
        account,
        Math.max(t0, cell.hour - 1),
        Math.min(t1, cell.hour + H - 1)
      );
      const cu = (cell.cu / total) * inside;
      if (cu > 1e-12) out.set(key, (out.get(key) ?? 0) + cu);
    }
  }
  return out;
}

describe("the served index", () => {
  test("served cu in (t0, t1] equals the scan, at random spans and at the edges", () => {
    for (const seed of [1, 2, 3]) {
      const s = state(seed);
      const index = servedIndexOf(s);
      const r = rng(seed + 100);
      for (let i = 0; i < 200; i++) {
        const t0 = T + Math.floor(r() * 50 * H) - H;
        const t1 = t0 + Math.floor(r() * 10 * H);
        for (const account of ["a", "b", "missing"]) {
          expect(index.servedIn(account, t0, t1)).toBeCloseTo(servedInScan(s, account, t0, t1), 3);
        }
      }
      const first = s.accounts.a!.served[0]!.at;
      expect(index.servedIn("a", first - 1, first)).toBe(servedInScan(s, "a", first - 1, first));
      expect(index.servedIn("a", first, first)).toBe(0);
    }
  });

  test("each session's cu on an account in (t0, t1] equals the scan", () => {
    for (const seed of [4, 5, 6]) {
      const s = state(seed);
      const index = servedIndexOf(s);
      const r = rng(seed + 200);
      for (let i = 0; i < 100; i++) {
        const t0 = T + Math.floor(r() * 50 * H) - H;
        const t1 = t0 + Math.floor(r() * 12 * H);
        for (const account of ["a", "b"]) {
          const got = index.sessionsIn(account, t0, t1);
          const want = sessionsInScan(s, account, t0, t1);
          expect([...got.keys()].sort()).toEqual([...want.keys()].sort());
          for (const [k, v] of want) expect(got.get(k)).toBeCloseTo(v, 3);
        }
      }
    }
  });
});

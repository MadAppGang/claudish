/** The Claude pool's report: its pace in reported percentages, this machine's tokens beside it. */

import { describe, expect, test } from "bun:test";
import { buildReport } from "./allowance-service.js";
import { DAY, HOUR, MINUTE, T0, UTC, WEEK, cfg, pool } from "./allowance/percent-pool.test-data.js";
import { poolPace } from "./allowance/pool-pace.js";
import type { AllowanceConfig, AllowanceState } from "./allowance/types.js";

const now = T0 + 20 * DAY + 10 * MINUTE;

const report = (
  s: AllowanceState,
  o: { at?: number; cfg?: AllowanceConfig; provider?: "native-anthropic" | "openai-codex" } = {}
) =>
  buildReport({
    provider: o.provider ?? "native-anthropic",
    s,
    now: o.at ?? now,
    horizonMs: WEEK,
    cfg: o.cfg ?? cfg,
    cal: UTC,
    fc: null,
    alerts: { active: [], blockedNow: false, status: "ok" },
    labels: new Map(),
  });

const TWO_PLANS = {
  big: { perDay: 0.08, resetH: 40, group: "max", tokensPerWeek: 2e9 },
  small: { perDay: 0.08, resetH: 100, group: "pro", tokensPerWeek: 1e9 },
};

describe("burn.pool", () => {
  test("is the share of all accounts' weekly allowance used per week, 1 when all are emptied", () => {
    const s = pool({ a: { perDay: 0.1, resetH: 40 }, b: { perDay: 0.05, resetH: 100 } }, 15, now);
    const { burn } = report(s);
    // 0.15 of one account a day over two accounts, for 7 days.
    expect(Math.abs((burn.pool?.week ?? 0) / 0.525 - 1)).toBeLessThan(0.02);
    expect(Math.abs((burn.pool?.day ?? 0) / 0.525 - 1)).toBeLessThan(0.05);
    expect(burn.pool?.safe).toBeGreaterThan(0.9);
    // Each account's last reading is at most 2 hours before its refill.
    expect(burn.pool?.hiddenUpTo).toBeLessThan(1);
  });

  test("counts an account of a smaller plan at its size", () => {
    const s = pool(TWO_PLANS, 15, now);
    const { burn, combined, assumption } = report(s);
    // Both use 0.08 of their own week a day, so the pool uses 0.56 of its own whatever the sizes.
    expect(Math.abs((burn.pool?.week ?? 0) / 0.56 - 1)).toBeLessThan(0.02);
    // What an account can serve ends at its switch-at, 99 % unless it is set.
    expect(combined.capacity).toBeCloseTo(0.99 * poolPace(s, now, cfg).total, 6);
    expect(assumption).toBeNull();
  });

  test("the tokens stay this machine's, with no safe pace in them", () => {
    const { burn, unit, accounts, trajectory } = report(pool(TWO_PLANS, 15, now));
    expect(unit).toBe("account-fraction");
    expect(burn.sustainable).toBeNull();
    expect(burn.week).toBeGreaterThan(0);
    expect(burn.sized).toBe(true);
    expect(accounts.every((a) => (a.weeklyTokens ?? 0) > 0)).toBe(true);
    // The hours ahead are in the tokens of the hours behind: this machine's week, more or less.
    const ahead = (trajectory.hourly?.served ?? []).flat().reduce((n, p) => n + p.tokens, 0);
    expect(Math.abs(ahead / (168 * (burn.week ?? 0)) - 1)).toBeLessThan(0.1);
  });

  test("carries the same rates in plain tokens, for a Claude pool only", () => {
    const s = pool(TWO_PLANS, 15, now);
    for (const b of s.demand) b.tokens = 4 * b.cu;
    const { burn } = report(s);
    expect(burn.tokens?.week).toBeCloseTo(4 * (burn.week ?? 0), 0);
    expect(burn.tokens?.long).toBeCloseTo(4 * (burn.long ?? 0), 0);
    expect(burn.tokens?.short).toBeCloseTo(4 * (burn.short ?? 0), 0);
    const codex = { ...cfg, provider: "openai-codex" as const };
    expect(report(s, { provider: "openai-codex", cfg: codex }).burn.tokens).toBeUndefined();
  });

  test("says when the percentages were last read", () => {
    const s = pool({ a: { perDay: 0.1, resetH: 40 } }, 15, now);
    expect(report(s, { at: now + 3 * HOUR }).burn.reportedTo).toBe(new Date(now).toISOString());
  });

  test("one prediction: over the safe pace exactly with a weekly gap, in every field", () => {
    for (const perDay of [0.05, 0.2, 0.35, 0.5]) {
      const s = pool(
        {
          a: { perDay, resetH: 40 },
          b: { perDay: perDay / 2, resetH: 100 },
          off: { perDay, resetH: 70, disabled: true },
        },
        15,
        now
      );
      const r = report(s);
      const over = (r.burn.pool?.week ?? 0) > (r.burn.pool?.safe ?? 0);
      const needs = r.accountsNeeded?.at === "week" && r.accountsNeeded.add > 0;
      expect([perDay, needs]).toEqual([perDay, over]);
      expect(r.accountsNeeded).toEqual(r.trajectory.accountsNeeded ?? null);
      expect(r.paceForecast?.gaps.length ?? 0).toBe(r.trajectory.gaps?.length ?? 0);
    }
  });

  test("no reading at all, and Codex: absent", () => {
    const empty = pool({}, 15, now);
    expect(report(empty).burn.pool).toBeUndefined();
    const codex = { ...cfg, provider: "openai-codex" as const };
    const s = pool({ a: { perDay: 0.1, resetH: 40, tokensPerWeek: 1e9 } }, 15, now);
    const { burn } = report(s, { cfg: codex, provider: "openai-codex" });
    expect(burn.pool).toBeUndefined();
    expect(burn.reportedTo).toBeUndefined();
  });
});

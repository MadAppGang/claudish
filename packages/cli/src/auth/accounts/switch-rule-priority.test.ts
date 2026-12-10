/**
 * The one switching rule for every provider: always the first usable account in the switching
 * order, the soonest weekly refill first, the priority order breaking ties. When its short or
 * period window reaches the switch-at, the next usable one in that order; when an account ahead
 * in it can serve again (its short window refilled), back to it (the one preemption). With nothing
 * usable, stay while the account in use can still serve. The priority order is the pinned one,
 * else the measured one, else config order; an id it does not name goes after it.
 */

import { describe, expect, test } from "bun:test";
import { type AccountCandidate, type SelectOptions, selectAccount } from "./policy.js";
import type { UsageSnapshot } from "./types.js";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const H = 3_600_000;
const [A, B, C, D] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"];

interface Shape {
  short?: [number, number];
  week?: [number, number];
}

function usage(s: Shape): UsageSnapshot {
  return {
    observedAt: NOW - 60_000,
    windows: [
      ...(s.short
        ? [{ slot: "5h", displayId: "5h", usedFraction: s.short[0], resetAt: NOW + s.short[1] * H }]
        : []),
      ...(s.week
        ? [{ slot: "7d", displayId: "7d", usedFraction: s.week[0], resetAt: NOW + s.week[1] * H }]
        : []),
    ],
  };
}

function pool(shapes: Record<string, Shape>, active: string | null): AccountCandidate[] {
  return Object.entries(shapes).map(([id, s], order) => ({
    ref: { provider: "native-anthropic", id, label: id },
    order,
    enabled: true,
    usage: usage(s),
    usageFailed: false,
    isActive: id === active,
  }));
}

const pick = (candidates: AccountCandidate[], opts: Partial<SelectOptions> = {}) => {
  const r = selectAccount(candidates, { now: NOW, stayWhenAllOver: true, ...opts });
  return r.kind === "selected" ? r.candidate.ref.id : null;
};

describe("the switching order", () => {
  test("the soonest weekly refill among usable accounts, whichever is in use", () => {
    const shapes = {
      [A]: { week: [0.2, 90] },
      [B]: { week: [0.1, 10] },
      [C]: { week: [0.5, 20] },
    } as Record<string, Shape>;
    expect(pick(pool(shapes, null), { priority: [C, A, B] })).toBe(B);
    // In use on A or C, but B refills soonest and is usable: B.
    expect(pick(pool(shapes, A), { priority: [C, A, B] })).toBe(B);
    expect(pick(pool(shapes, C), { priority: [C, A, B] })).toBe(B);
    // Refilling in the same hour: the priority order decides.
    const together = {
      [A]: { week: [0.2, 20] },
      [B]: { week: [0.1, 20] },
      [C]: { week: [0.5, 20] },
    } as Record<string, Shape>;
    expect(pick(pool(together, A), { priority: [C, A, B] })).toBe(C);
  });

  test("a short or period window at its switch-at hands over to the next in the order", () => {
    const order = { priority: [A, C, B] };
    // A spent on its short window; B refills before A; C has no reading, so it goes last.
    const short = {
      [A]: { short: [0.99, 2], week: [0.3, 90] },
      [B]: { week: [0.1, 10] },
      [C]: {},
    } as Record<string, Shape>;
    expect(pick(pool(short, A), order)).toBe(B);
    const week = {
      [A]: { week: [0.99, 90] },
      [B]: { week: [0.1, 10] },
      [C]: { week: [0.98, 5] },
    } as Record<string, Shape>;
    expect(pick(pool(week, A), order)).toBe(C);
    const both = {
      [A]: { week: [0.99, 90] },
      [B]: { week: [0.1, 10] },
      [C]: { week: [0.99, 5] },
    } as Record<string, Shape>;
    expect(pick(pool(both, A), order)).toBe(B);
  });

  test("back to the account ahead in the order once its short window refilled", () => {
    const refilled = pool(
      { [A]: { short: [0.99, -1], week: [0.4, 5] }, [B]: { week: [0.1, 90] } },
      B
    );
    expect(pick(refilled, { priority: [B, A] })).toBe(A);
    const notYet = pool({ [A]: { short: [0.99, 1], week: [0.4, 5] }, [B]: { week: [0.1, 90] } }, B);
    expect(pick(notYet, { priority: [B, A] })).toBe(B);
    // Never back to an account that refills later than the one in use.
    const later = pool(
      { [A]: { short: [0.99, -1], week: [0.4, 90] }, [B]: { week: [0.1, 10] } },
      B
    );
    expect(pick(later, { priority: [A, B] })).toBe(B);
  });

  test("no order: config order; an id the order does not name goes after it", () => {
    const p = pool(
      { [A]: { week: [0.1, 9] }, [B]: { week: [0.1, 9] }, [C]: { week: [0.1, 9] } },
      null
    );
    expect(pick(p)).toBe(A);
    expect(pick(p, { priority: [C] })).toBe(C);
    expect(pick(p, { priority: [D, B] })).toBe(B);
    // C named first but spent: B next, then the unnamed A.
    const spent = pool(
      { [A]: { week: [0.1, 9] }, [B]: { week: [0.99, 9] }, [C]: { week: [0.99, 9] } },
      C
    );
    expect(pick(spent, { priority: [C, B] })).toBe(A);
  });

  test("nothing usable: stay while the account in use can serve, never the least full", () => {
    const over = pool({ [A]: { week: [0.995, 9] }, [B]: { week: [0.991, 9] } }, A);
    expect(pick(over, { priority: [B, A] })).toBe(A);
    const full = pool({ [A]: { week: [1, 9] }, [B]: { week: [0.991, 9] } }, A);
    expect(pick(full, { priority: [B, A] })).toBeNull();
  });

  test("the simulator's comparison rules stay selectable: the priority order, byExpiry, config", () => {
    const p = pool({ [A]: { week: [0.1, 90] }, [B]: { week: [0.1, 10] } }, null);
    expect(pick(p, { priority: [A, B] })).toBe(B);
    expect(pick(p, { priority: [A, B], order: "priority" })).toBe(A);
    expect(pick(p, { priority: [A, B], order: "expiry" })).toBe(B);
    expect(
      pick(pool({ [A]: { week: [0.1, 90] }, [B]: { week: [0.1, 10] } }, B), { order: "config" })
    ).toBe(B);
  });
});

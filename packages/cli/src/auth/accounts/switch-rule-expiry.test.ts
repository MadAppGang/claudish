/**
 * The `expiry` rule (`order: "expiry"`, the simulator's comparison): stay on the account in use
 * until its short or its period window reaches the switch-at; then move to the usable account
 * whose period window resets first; an account whose short window refilled is usable again; with
 * nothing usable, stay while the account in use can still serve, never the least full.
 */

import { describe, expect, test } from "bun:test";
import {
  type AccountCandidate,
  type SelectOptions,
  selectAccount,
  thresholdFor,
} from "./policy.js";
import { DEFAULT_SWITCH_AT, type UsageSnapshot } from "./types.js";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const H = 3_600_000;
const [A, B, C] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"];

interface Shape {
  /** Used share of the 5-hour window, and when it resets (hours from now). */
  short?: [number, number];
  /** Used share of the week, and when it resets (hours from now). */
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

function pool(
  shapes: Record<string, Shape>,
  active: string | null,
  extra: Partial<Record<string, Partial<AccountCandidate>>> = {}
): AccountCandidate[] {
  return Object.entries(shapes).map(([id, s], order) => ({
    ref: { provider: "openai-codex", id, label: id },
    order,
    enabled: true,
    usage: usage(s),
    usageFailed: false,
    isActive: id === active,
    ...extra[id],
  }));
}

// The `expiry` rule is the simulator's comparison; production runs priority fill.
const pick = (candidates: AccountCandidate[], opts: Partial<SelectOptions> = {}) => {
  const r = selectAccount(candidates, { now: NOW, order: "expiry", ...opts });
  return r.kind === "selected" ? r.candidate.ref.id : null;
};

describe("stay on the account in use until a window reaches its switch-at", () => {
  test("A at 98 % of its 5 hours stays, though B's week resets first", () => {
    const c = pool({ [A]: { short: [0.98, 1], week: [0.3, 100] }, [B]: { week: [0.1, 10] } }, A);
    expect(pick(c)).toBe(A);
  });

  test("A's 5 hours at the switch-at: the account whose week resets first, not config order", () => {
    const c = pool(
      {
        [A]: { short: [0.99, 2], week: [0.3, 100] },
        [B]: { week: [0.1, 80] },
        [C]: { week: [0.5, 20] },
      },
      A
    );
    expect(pick(c)).toBe(C);
  });

  test("A's week at the switch-at moves on the same way", () => {
    const c = pool(
      { [A]: { week: [0.99, 30] }, [B]: { week: [0.2, 60] }, [C]: { week: [0.2, 50] } },
      A
    );
    expect(pick(c)).toBe(C);
  });
});

describe("an account whose 5 hours refilled is usable again", () => {
  test("A's 5-hour window reset has passed: A is chosen again when its week resets first", () => {
    // A's 5h reading says 100 % but its reset is an hour ago: refilled, so A is usable again.
    const c = pool(
      { [A]: { short: [1, -1], week: [0.4, 30] }, [B]: { short: [0.99, 3], week: [0.2, 90] } },
      B
    );
    expect(pick(c)).toBe(A);
  });

  test("no A→B→A in one step: B, just taken over and usable, keeps serving though A ranks first", () => {
    const c = pool(
      { [A]: { short: [1, -1], week: [0.4, 30] }, [B]: { short: [0.5, 3], week: [0.2, 90] } },
      B
    );
    expect(pick(c)).toBe(B);
  });
});

describe("tie-breaks and preferred", () => {
  test("equal week resets: more left below the switch-at first, then preferred, then config order", () => {
    const more = pool(
      { [A]: { week: [0.99, 1] }, [B]: { week: [0.6, 50] }, [C]: { week: [0.2, 50] } },
      A
    );
    expect(pick(more)).toBe(C);
    const equal = pool(
      { [A]: { week: [0.99, 1] }, [B]: { week: [0.2, 50] }, [C]: { week: [0.2, 50] } },
      A
    );
    expect(pick(equal)).toBe(B);
  });
});

describe("nothing usable: stay while the account in use can serve, never the least full", () => {
  test("every account over its switch-at, A not at its limit: A stays", () => {
    const c = pool({ [A]: { week: [0.995, 10] }, [B]: { week: [0.991, 20] } }, A);
    expect(pick(c)).toBe(A);
  });

  test("A at its limit: the account the harness's own login serves", () => {
    const c = pool({ [A]: { week: [1, 10] }, [B]: { week: [0.995, 20] } }, A, {
      [B]: { servableByInbound: true },
    });
    expect(pick(c)).toBe(B);
  });

  test("a window whose reset has passed is refilled, not at its limit: A over its week still stays", () => {
    // A's 5 hours read 100 % but reset an hour ago; its week is over the switch-at, not full.
    const c = pool({ [A]: { short: [1, -1], week: [0.995, 10] }, [B]: { week: [0.991, 20] } }, A);
    expect(pick(c)).toBe(A);
  });

  test("A at its limit and nothing served by the harness: none, not the least full", () => {
    const c = pool({ [A]: { week: [1, 10] }, [B]: { week: [0.991, 20] } }, A);
    expect(selectAccount(c, { now: NOW }).kind).toBe("none");
  });
});

describe("one default for every provider", () => {
  test("the default switch-at is 99 %, for Codex as for Claude", () => {
    expect(DEFAULT_SWITCH_AT).toBe(0.99);
    expect(thresholdFor("primary", {})).toBe(0.99);
  });

  test("the earlier rule stays selectable for the simulator's comparison only", () => {
    const c = pool(
      { [A]: { week: [0.99, 1] }, [B]: { week: [0.2, 90] }, [C]: { week: [0.2, 10] } },
      A
    );
    expect(pick(c, { order: "config" })).toBe(B);
    expect(pick(c)).toBe(C);
  });
});

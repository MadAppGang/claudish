/**
 * An account's use as its own weekly percentages report it, the pool's rates over it, and the plans'
 * relative sizes. Pure: every time is a parameter.
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { relativeSizes, reportedRates, reportedUse } from "./reported-use.js";
import { initialState, observeAll } from "./state.js";
import type { AccountView, AllowanceEvent, Estimate, ReadingPoint } from "./types.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const T0 = Date.UTC(2026, 11, 1);

const read = (at: number, usedFraction: number, resetAt: number | null): ReadingPoint => ({
  at,
  usedFraction,
  resetAt,
  rejected: false,
});

describe("reportedUse", () => {
  const reset = T0 + WEEK;

  test("no reading is no use, and nothing hidden", () => {
    expect(reportedUse([], WEEK, T0, T0 + DAY, T0 + DAY)).toEqual({ used: 0, hiddenUpTo: 0 });
  });

  test("the first reading's rise is spread from the window's start", () => {
    const r = [read(T0 + 2 * DAY, 0.4, reset)];
    const now = T0 + 2 * DAY;
    expect(reportedUse(r, WEEK, T0, now, now).used).toBeCloseTo(0.4, 9);
    expect(reportedUse(r, WEEK, T0 + DAY, now, now).used).toBeCloseTo(0.2, 9);
  });

  test("only the part of a rise inside the span counts", () => {
    const r = [read(T0, 0, reset), read(T0 + DAY, 0.1, reset), read(T0 + 2 * DAY, 0.5, reset)];
    const now = T0 + 2 * DAY;
    expect(reportedUse(r, WEEK, T0 + DAY + 6 * HOUR, T0 + DAY + 12 * HOUR, now).used).toBeCloseTo(
      0.1,
      9
    );
  });

  test("a lower later reading is an old answer: no refund, and the rise back counts once", () => {
    const r = [
      read(T0 + DAY, 0.5, reset),
      read(T0 + DAY + HOUR, 0.3, reset),
      read(T0 + DAY + 2 * HOUR, 0.55, reset),
    ];
    const now = T0 + 2 * DAY;
    expect(reportedUse(r, WEEK, T0, now, now).used).toBeCloseTo(0.55, 9);
    // The old answer says nothing of when the last 0.05 was used: it is spread from the 0.5 on.
    expect(reportedUse(r, WEEK, T0 + DAY, T0 + DAY + HOUR, now).used).toBeCloseTo(0.025, 9);
  });

  test("an unchanged reading says nothing was used before it", () => {
    const r = [
      read(T0 + DAY, 0.2, reset),
      read(T0 + 3 * DAY, 0.2, reset),
      read(T0 + 3 * DAY + HOUR, 0.3, reset),
    ];
    const now = T0 + 4 * DAY;
    expect(reportedUse(r, WEEK, T0 + DAY, T0 + 3 * DAY, now).used).toBeCloseTo(0, 9);
  });

  test("reset times within 2 hours are one window, further apart are two", () => {
    const now = T0 + 2 * DAY;
    const near = [read(T0 + DAY, 0.4, reset), read(now, 0.5, reset + 2 * HOUR)];
    expect(reportedUse(near, WEEK, T0 - DAY, now, now).used).toBeCloseTo(0.5, 9);
    const far = [read(T0 + DAY, 0.4, reset), read(now, 0.5, reset + DAY)];
    expect(reportedUse(far, WEEK, T0 - DAY, now, now).used).toBeCloseTo(0.9, 9);
  });

  test("use on both sides of a refill adds up, past 1", () => {
    const r = [read(T0 + 6.9 * DAY, 0.9, reset), read(T0 + 9 * DAY, 0.4, reset + WEEK)];
    const now = T0 + 9 * DAY;
    expect(reportedUse(r, WEEK, T0, now, now).used).toBeCloseTo(1.3, 9);
  });

  test("the unseen end of a window that is over is hidden, never used", () => {
    // Read to 0.7 at day 5; the 2 days before the refill were not seen.
    const r = [read(T0 + 5 * DAY, 0.7, reset), read(T0 + 8 * DAY, 0.1, reset + WEEK)];
    const now = T0 + 8 * DAY;
    const all = reportedUse(r, WEEK, T0, now, now);
    expect(all.used).toBeCloseTo(0.8, 9);
    expect(all.hiddenUpTo).toBeCloseTo(0.3, 9);
    // Half of the unseen time is inside this span.
    expect(reportedUse(r, WEEK, T0 + 6 * DAY, now, now).hiddenUpTo).toBeCloseTo(0.15, 9);
  });

  test("the current window hides nothing, and a reading after now is ignored", () => {
    const r = [read(T0 + 2 * DAY, 0.3, reset), read(T0 + 4 * DAY, 0.9, reset)];
    expect(reportedUse(r, WEEK, T0, T0 + 3 * DAY, T0 + 3 * DAY)).toEqual({
      used: expect.closeTo(0.3, 9),
      hiddenUpTo: 0,
    });
  });
});

const WINDOW = (usedFraction: number, resetAt: number) => ({
  key: "7d",
  slot: "7d",
  lengthMinutes: 10_080,
  usedFraction,
  quantum: 0.01,
  resetAt,
  rejected: false,
});

const cfg = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" as const };

type Seen = { account: string; at: number; used: number; resetAt: number; session?: number };

/** A window of `minutes` beside the weekly one, as an account's answer gives it. */
const SHORT = (minutes: number, at: number) => ({
  ...WINDOW(0.1, at + (minutes * HOUR) / 60),
  key: `len:${minutes}`,
  slot: `len:${minutes}`,
  lengthMinutes: minutes,
});

function stateOf(readings: Seen[], disabled: string[] = []) {
  const ids = [...new Set(readings.map((r) => r.account))];
  const events: AllowanceEvent[] = [
    ...readings.map(
      (r): AllowanceEvent => ({
        kind: "snapshot",
        at: r.at,
        account: r.account,
        windows: [WINDOW(r.used, r.resetAt), ...(r.session ? [SHORT(r.session, r.at)] : [])],
      })
    ),
    {
      kind: "accounts",
      at: Math.max(...readings.map((r) => r.at)),
      accounts: ids.map((id, order) => ({
        id,
        order,
        enabled: !disabled.includes(id),
        planClass: null,
      })),
    },
  ];
  events.sort((a, b) => ("at" in a ? a.at : 0) - ("at" in b ? b.at : 0));
  return observeAll(initialState(), events, cfg);
}

describe("reportedRates", () => {
  test("the accounts' use times their sizes, per covered hour", () => {
    const now = T0 + 7 * DAY;
    const s = stateOf([
      { account: "a", at: T0, used: 0, resetAt: T0 + WEEK },
      { account: "b", at: T0, used: 0, resetAt: T0 + WEEK },
      { account: "a", at: now, used: 0.84, resetAt: T0 + WEEK },
      { account: "b", at: now, used: 0.42, resetAt: T0 + WEEK },
    ]);
    const r = reportedRates(s, now, { a: 1, b: 0.5 });
    expect(r.weekHours).toBe(168);
    expect(r.dayHours).toBe(24);
    expect(r.week).toBeCloseTo((0.84 + 0.21) / 168, 9);
    expect(r.day).toBeCloseTo((0.84 + 0.21) / 168, 9);
    expect(r.hiddenUpTo).toBe(0);
  });

  test("covered hours start at the first weekly reading, and use before it does not count", () => {
    const now = T0 + 4 * DAY;
    const s = stateOf([
      { account: "a", at: T0 + 2 * DAY, used: 0.4, resetAt: T0 + WEEK },
      { account: "a", at: now, used: 0.6, resetAt: T0 + WEEK },
    ]);
    const r = reportedRates(s, now, { a: 1 });
    expect(r.weekHours).toBe(48);
    expect(r.week).toBeCloseTo(0.2 / 48, 9);
  });

  test("too few covered hours give no rate: 24 for the week, 6 for the day", () => {
    const at = (h: number) => {
      const s = stateOf([
        { account: "a", at: T0, used: 0.1, resetAt: T0 + WEEK },
        { account: "a", at: T0 + h * HOUR, used: 0.2, resetAt: T0 + WEEK },
      ]);
      const r = reportedRates(s, T0 + h * HOUR, { a: 1 });
      return [r.week !== null, r.day !== null];
    };
    expect(at(5.9)).toEqual([false, false]);
    expect(at(6)).toEqual([false, true]);
    expect(at(23.9)).toEqual([false, true]);
    expect(at(24)).toEqual([true, true]);
  });

  describe("an account not read lately", () => {
    const now = T0 + 6 * DAY;
    const MINUTE = HOUR / 60;
    /** `a` read at `now`; `b`, of half its size, last read at `at` in the window reset at `resetAt`. */
    const hidden = (at: number, resetAt: number, disabled: string[] = [], later: Seen[] = []) =>
      reportedRates(
        stateOf(
          [
            { account: "a", at: T0, used: 0, resetAt: T0 + WEEK },
            { account: "a", at: now, used: 0.5, resetAt: T0 + WEEK },
            { account: "b", at, used: 0.4, resetAt },
            ...later,
          ],
          disabled
        ),
        now,
        { a: 1, b: 0.5 }
      ).hiddenUpTo;

    test("may have used what it had left at its last reading", () => {
      expect(hidden(T0 + 4 * DAY, T0 + WEEK)).toBeCloseTo(0.6 * 0.5, 9);
    });

    test("with a weekly window only, hides nothing until 5 hours after its last reading", () => {
      expect(hidden(now - 57 * MINUTE, T0 + WEEK)).toBe(0);
      expect(hidden(now - 300 * MINUTE, T0 + WEEK)).toBe(0);
      expect(hidden(now - 301 * MINUTE, T0 + WEEK)).toBeCloseTo(0.6 * 0.5, 9);
    });

    describe("with a shorter window beside the weekly one", () => {
      /** `b` last read `minutes` ago, with a second window `session` minutes long. */
      const hiddenAfter = (minutes: number, session: number) => {
        const at = now - minutes * MINUTE;
        const again = { account: "b", at, used: 0.4, resetAt: T0 + WEEK, session };
        return hidden(at - HOUR, T0 + WEEK, [], [again]);
      };

      test("hides nothing until that window's length has passed", () => {
        expect(hiddenAfter(12, 300)).toBe(0);
        expect(hiddenAfter(300, 300)).toBe(0);
      });

      test("may have used all it had left once it has", () => {
        expect(hiddenAfter(301, 300)).toBeCloseTo(0.6 * 0.5, 9);
      });

      test("takes the length from the account, and no less than 10 minutes", () => {
        expect(hiddenAfter(61, 60)).toBeCloseTo(0.6 * 0.5, 9);
        expect(hiddenAfter(10, 5)).toBe(0);
        expect(hiddenAfter(11, 5)).toBeCloseTo(0.6 * 0.5, 9);
      });

      test("a second window as long as the weekly one changes nothing", () => {
        expect(hiddenAfter(300, 10_080)).toBe(0);
        expect(hiddenAfter(301, 10_080)).toBeCloseTo(0.6 * 0.5, 9);
      });
    });

    test("may have used a whole allowance more once its window reset", () => {
      expect(hidden(T0 + 4 * DAY, T0 + 5 * DAY)).toBeCloseTo((0.6 + 1) * 0.5, 9);
    });

    test("each unseen window counts for its part inside the week", () => {
      // Last read 16 days ago; its windows then end at T0 - 9, T0 - 2 and T0 + 5 days.
      const old = hidden(T0 - 10 * DAY, T0 - 9 * DAY);
      // The week is the last 7 days, from T0 - 1: 6 of the 7 days of one window, then a day of the next.
      expect(old).toBeCloseTo((6 / 7 + 1) * 0.5, 9);
    });

    test("read again, its open window hides nothing", () => {
      const again = { account: "b", at: now, used: 0.1, resetAt: T0 + 12 * DAY };
      // Only the end of the window before stays unseen.
      expect(hidden(T0 + 4 * DAY, T0 + 5 * DAY, [], [again])).toBeCloseTo(0.6 * 0.5, 9);
    });

    describe("whose last answer is of an earlier window", () => {
      const late = (at: number, resetAt: number) => ({ account: "b", at, used: 0.9, resetAt });

      test("may have used what it had left in its open window", () => {
        // Read 5 hours and a minute ago; an answer of 2 minutes ago names the reset before.
        const answers = [late(now - 2 * MINUTE, T0 + 5 * DAY)];
        const open = T0 + 5 * DAY + WEEK;
        expect(hidden(now - 301 * MINUTE, open, [], answers)).toBeCloseTo(0.6 * 0.5, 9);
        expect(hidden(now - 300 * MINUTE, open, [], answers)).toBe(0);
      });

      test("may have used a whole allowance since that window reset", () => {
        const reset = now - 301 * MINUTE;
        const answers = [late(now - 2 * MINUTE, reset)];
        expect(hidden(reset - MINUTE, reset, [], answers)).toBeCloseTo(0.5, 9);
      });
    });

    describe("read until shortly before its window ended", () => {
      const reset = T0 + 5 * DAY;
      /** `b` last read `minutes` before the reset, and again `now` in the window after it. */
      const ended = (minutes: number, session?: number, disabled: string[] = []) => {
        const at = reset - minutes * MINUTE;
        const answer = (when: number, used: number, resetAt: number) => ({
          account: "b",
          at: when,
          used,
          resetAt,
          ...(session ? { session } : {}),
        });
        const next = answer(now, 0.1, reset + WEEK);
        return hidden(at - HOUR, reset, disabled, [answer(at, 0.4, reset), next]);
      };

      test("hides nothing of that window's end", () => {
        expect(ended(1)).toBe(0);
        expect(ended(200, 300)).toBe(0);
        expect(ended(300, 300)).toBe(0);
      });

      test("hides it in full once it is longer than the account's shorter window", () => {
        expect(ended(61, 60)).toBeCloseTo(0.6 * 0.5, 9);
        expect(ended(301, 300)).toBeCloseTo(0.6 * 0.5, 9);
      });

      test("with a weekly window only, hides it in full once it is longer than 5 hours", () => {
        expect(ended(57)).toBe(0);
        expect(ended(300)).toBe(0);
        expect(ended(301)).toBeCloseTo(0.6 * 0.5, 9);
      });

      test("the same holds for an account turned off", () => {
        expect(ended(1, undefined, ["b"])).toBe(0);
        expect(ended(200, 300, ["b"])).toBe(0);
        expect(ended(301, 300, ["b"])).toBeCloseTo(0.6 * 0.5, 9);
      });
    });

    test("turned off, it hides nothing", () => {
      expect(hidden(T0 + 4 * DAY, T0 + WEEK, ["b"])).toBe(0);
    });
  });

  test("hours without transcripts change nothing, and a disabled account's use counts", () => {
    const now = T0 + 3 * DAY;
    const readings = [
      { account: "a", at: T0, used: 0, resetAt: T0 + WEEK },
      { account: "a", at: now, used: 0.3, resetAt: T0 + WEEK },
      { account: "b", at: T0, used: 0, resetAt: T0 + WEEK },
      { account: "b", at: now, used: 0.3, resetAt: T0 + WEEK },
    ];
    const plain = reportedRates(stateOf(readings), now, { a: 1, b: 1 });
    const s = stateOf(readings, ["b"]);
    s.unknown = [{ from: T0 + DAY, to: T0 + 2 * DAY }];
    expect(reportedRates(s, now, { a: 1, b: 1 })).toEqual(plain);
    expect(plain.week).toBeCloseTo(0.6 / 72, 9);
  });

  test("no weekly reading: nothing", () => {
    expect(reportedRates(initialState(), T0, {})).toEqual({
      week: null,
      day: null,
      weekHours: 0,
      dayHours: 0,
      hiddenUpTo: 0,
    });
  });
});

describe("relativeSizes", () => {
  const est = (value: number, quality: Estimate["quality"]): Estimate => ({
    value,
    relSd: 0.1,
    quality,
  });
  const view = (
    account: string,
    weeklyTokens: number,
    quality: Estimate["quality"]
  ): AccountView => ({
    account,
    order: 0,
    windows: [
      {
        key: "7d",
        slot: "7d",
        remaining: 0.5,
        resetAt: T0 + WEEK,
        lengthMinutes: 10_080,
        provenance: "observed",
        semantics: "fixed-start",
        quantum: 0.01,
        rejected: false,
      },
    ],
    binding: "7d",
    governing: "7d",
    deliverable: 0.5,
    beta: { "7d": est(1 / weeklyTokens, quality) },
    kappa: {},
    externalPerHour: est(0, "prior"),
    observedAt: T0,
  });

  test("the largest measured group is 1, another its share, and a group shares one size", () => {
    const views = [
      view("a", 1_000_000, "calibrated"),
      view("b", 1_200_000, "coarse"),
      view("c", 550_000, "calibrated"),
      view("d", 9_000_000, "peer"),
    ];
    const sizes = relativeSizes(views, { a: "max", b: "max", c: "pro", d: "pro" });
    expect(sizes.a).toBe(1);
    expect(sizes.b).toBe(1);
    expect(sizes.c).toBeCloseTo(0.5, 9);
    expect(sizes.d).toBeCloseTo(0.5, 9);
  });

  test("a borrowed, assumed or prior size measures no group", () => {
    for (const quality of ["peer", "assumed", "prior"] as const) {
      expect(
        relativeSizes([view("a", 1_000_000, "calibrated"), view("b", 100_000, quality)], {
          a: "max",
          b: "pro",
        })
      ).toEqual({ a: 1, b: 1 });
    }
  });

  test("one measured group, or a plan not known, is 1", () => {
    expect(relativeSizes([view("a", 1_000_000, "calibrated")], { a: "pro" })).toEqual({ a: 1 });
    expect(
      relativeSizes([view("a", 1_000_000, "calibrated"), view("b", 100_000, "calibrated")], {
        a: "max",
        b: null,
      })
    ).toEqual({ a: 1, b: 1 });
  });
});

import { describe, expect, test } from "bun:test";
import { formatResetShort, formatWindowReset, windowDetail } from "./account-view.js";

// Local time is the user's; the tests name the zone instead of changing `TZ`,
// which would leak into every later test of the process.
const TZ = "Australia/Sydney";

// Fri 27 Nov 2026 20:00 in Sydney (UTC+11).
const NOW = Date.parse("2026-11-27T09:00:00.000Z");
const MIN = 60_000;

describe("formatWindowReset", () => {
  test("days and hours, with the local weekday, day, month and clock", () => {
    // Sat 5 Dec 11:02 Sydney.
    const resetAt = Date.parse("2026-12-05T00:02:00.000Z");
    expect(formatWindowReset(resetAt, NOW, TZ)).toBe("resets in 7d 15h (Sat 5 Dec 11:02)");
  });

  test("hours and minutes under a day", () => {
    expect(formatWindowReset(NOW + (3 * 60 + 12) * MIN, NOW, TZ)).toBe(
      "resets in 3h 12m (Fri 27 Nov 23:12)"
    );
  });

  test("minutes under an hour, rounded up so a reset never reads as 0m", () => {
    expect(formatWindowReset(NOW + 7 * MIN, NOW, TZ)).toBe("resets in 7m (Fri 27 Nov 20:07)");
    expect(formatWindowReset(NOW + 10_000, NOW, TZ)).toBe("resets in 1m (Fri 27 Nov 20:00)");
  });

  test("a reset already passed says so, with its time", () => {
    expect(formatWindowReset(NOW - 5 * MIN, NOW, TZ)).toBe("resets any moment (Fri 27 Nov 19:55)");
  });

  test("the clock follows the zone; the relative part does not", () => {
    expect(formatWindowReset(NOW + 7 * MIN, NOW, "UTC")).toBe("resets in 7m (Fri 27 Nov 09:07)");
  });
});

describe("windowDetail", () => {
  test("used, left and the reset", () => {
    expect(
      windowDetail({ displayId: "7d", usedFraction: 0.43, resetAt: NOW + 90 * MIN }, NOW, TZ)
    ).toBe("7d  43% used · 57% left · resets in 1h 30m (Fri 27 Nov 21:30)");
  });

  test("a spent window drops the left part", () => {
    expect(
      windowDetail({ displayId: "7d", usedFraction: 1, resetAt: NOW + 30 * MIN }, NOW, TZ)
    ).toBe("7d  100% used · resets in 30m (Fri 27 Nov 20:30)");
  });

  test("an unknown reset is left out, never invented", () => {
    expect(windowDetail({ displayId: "5h", usedFraction: 0.2 }, NOW, TZ)).toBe(
      "5h  20% used · 80% left"
    );
  });
});

describe("formatResetShort", () => {
  test("today: the local clock", () => {
    expect(formatResetShort(NOW + (2 * 60 + 5) * MIN, NOW, TZ)).toBe("↻22:05");
  });

  test("tomorrow and within 7 days: the local weekday and clock", () => {
    // Sun 29 Nov 09:00 Sydney.
    expect(formatResetShort(Date.parse("2026-11-28T22:00:00.000Z"), NOW, TZ)).toBe("↻Sun 09:00");
    // Thu 3 Dec 09:00 Sydney: six days on, still within the week.
    expect(formatResetShort(Date.parse("2026-12-02T22:00:00.000Z"), NOW, TZ)).toBe("↻Thu 09:00");
  });

  test("a week or more away: the day and month, not a weekday that repeats", () => {
    expect(formatResetShort(Date.parse("2026-12-05T00:02:00.000Z"), NOW, TZ)).toBe("↻5 Dec");
  });

  test("a reset already passed reads now", () => {
    expect(formatResetShort(NOW - MIN, NOW, TZ)).toBe("↻now");
  });
});

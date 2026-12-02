import { describe, expect, test } from "bun:test";
import { formatResetClock, formatResetsIn, windowDetail, windowName } from "./account-view.js";

// Local time is the user's; the tests name the zone instead of changing `TZ`,
// which would leak into every later test of the process.
const TZ = "Australia/Sydney";

// Fri 27 Nov 2026 20:00 in Sydney (UTC+11).
const NOW = Date.parse("2026-11-27T09:00:00.000Z");
const MIN = 60_000;

describe("formatResetsIn", () => {
  test("the two largest units", () => {
    expect(formatResetsIn(NOW + ((4 * 24 + 3) * 60 + 20) * MIN, NOW)).toBe("4d 3h");
    expect(formatResetsIn(NOW + (2 * 60 + 10) * MIN, NOW)).toBe("2h 10m");
    expect(formatResetsIn(NOW + 25 * MIN, NOW)).toBe("25m");
  });

  test("a zero second unit is left out", () => {
    expect(formatResetsIn(NOW + 4 * 24 * 60 * MIN, NOW)).toBe("4d");
    expect(formatResetsIn(NOW + 2 * 60 * MIN, NOW)).toBe("2h");
  });

  test("minutes round up, so a reset never reads as 0m", () => {
    expect(formatResetsIn(NOW + 10_000, NOW)).toBe("1m");
  });

  test("a reset already passed reads now", () => {
    expect(formatResetsIn(NOW - MIN, NOW)).toBe("now");
  });
});

describe("formatResetClock", () => {
  test("today: the local clock", () => {
    expect(formatResetClock(NOW + (2 * 60 + 5) * MIN, NOW, TZ)).toBe("22:05");
  });

  test("within 7 days: the local weekday and clock", () => {
    // Sun 29 Nov 09:00 Sydney.
    expect(formatResetClock(Date.parse("2026-11-28T22:00:00.000Z"), NOW, TZ)).toBe("Sun 09:00");
  });

  test("a week or more away: the day and month", () => {
    expect(formatResetClock(Date.parse("2026-12-05T00:02:00.000Z"), NOW, TZ)).toBe("5 Dec");
  });

  test("the clock follows the zone", () => {
    expect(formatResetClock(NOW + 7 * MIN, NOW, "UTC")).toBe("09:07");
  });
});

describe("windowName", () => {
  test("the words Claude Code's usage screen uses", () => {
    expect(windowName("5h")).toBe("session");
    expect(windowName("7d")).toBe("week");
    expect(windowName("1m")).toBe("1m");
  });
});

describe("windowDetail", () => {
  test("used and time left", () => {
    expect(
      windowDetail({ displayId: "7d", usedFraction: 0.43, resetAt: NOW + 90 * MIN }, NOW)
    ).toBe("week 43% used, resets in 1h 30m");
  });

  test("detailed adds the local reset time", () => {
    expect(
      windowDetail({ displayId: "7d", usedFraction: 0.43, resetAt: NOW + 90 * MIN }, NOW, {
        detailed: true,
        timeZone: TZ,
      })
    ).toBe("week 43% used, resets in 1h 30m (21:30)");
  });

  test("a passed reset reads now, with no time", () => {
    expect(
      windowDetail({ displayId: "5h", usedFraction: 1, resetAt: NOW - MIN }, NOW, {
        detailed: true,
        timeZone: TZ,
      })
    ).toBe("session 100% used, resets now");
  });

  test("an unknown reset is left out, never invented", () => {
    expect(windowDetail({ displayId: "5h", usedFraction: 0.2 }, NOW)).toBe("session 20% used");
  });
});

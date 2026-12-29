/**
 * The Claude pool's pace on the panel: this machine's tokens per hour against a safe pace in the
 * same tokens, worked out from the percentages, which every device adds to.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeychainTestDeps } from "../providers/keychain.js";

const scratch = mkdtempSync(join(tmpdir(), "claudish-login-ends-"));
const keys = ["HOME", "CLAUDE_CONFIG_DIR", "CLAUDISH_ACCOUNTS_DIR"] as const;
const previous = keys.map((key) => process.env[key]);
for (const key of keys) {
  const dir = join(scratch, key);
  mkdirSync(dir);
  process.env[key] = dir;
}
function forbidden(): never {
  throw new Error("unexpected Keychain access");
}
setKeychainTestDeps({
  platform: () => "darwin",
  run: forbidden,
  runAsync: forbidden,
  spawnAsync: forbidden,
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [index, key] of keys.entries()) {
    const value = previous[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

import { ALLOWANCE_DARK as c } from "./colors.js";
import {
  FORECAST_TEXT,
  SPEED_LABELS,
  bigSpeedometer,
  forecastLines,
  forecastPages,
  speedLines,
  speedometer,
} from "./forecast.js";
import { NO_DATA_MARK } from "./lines.js";
import { allowanceRow } from "./row.js";
import {
  eightAccountView,
  GOLDEN_NOW as now,
  textOf,
  textOfAll,
  warnReport,
  widthOf,
} from "./test-views.js";
import { USAGE_READ_FRESH_MS, drawnView, forecastHeld } from "./usage-read.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

const H = 3_600_000;
const SHARE = { week: 0.67, day: 0.58, safe: 0.84, hiddenUpTo: 0 };
/** view()'s rates and SHARE: 6M tok/h in a week of 67 %, so a safe 84 % is 6M / 0.67 × 0.84 = 7.5M. */
const LEGEND = "This Mac's tokens. Safe leaves your other devices their usual share.";

function view(o: Partial<AllowanceView> = {}): AllowanceView {
  return {
    ...eightAccountView(),
    vendor: "Claude",
    rate: { short: 8.2e6, long: 7e6, week: 6e6, weekHours: 168, safe: null },
    usageReadTo: now,
    percentReadAt: now,
    paceShare: SHARE,
    accountsNeeded: null,
    ...o,
  };
}
const share = (o: Partial<typeof SHARE> | Record<string, number | null>) => ({ ...SHARE, ...o });
const speed = (v: AllowanceView, columns = 160) => speedLines(v, now, columns, c).map(textOf);
const row = (lines: string[], head: string) => lines.find((l) => l.startsWith(head)) ?? "";

describe("SPEED", () => {
  test("the day and the week in this Mac's tokens against a safe pace in them", () => {
    const lines = speed(view());
    expect(lines[0]).toMatch(/^SPEED +slow +safe│ +fast$/u);
    expect(lines[1]).toMatch(/^last day {7}█+░+ {2}7\.0M tok\/h +safe 7\.5M tok\/h {2}fine$/u);
    expect(lines[2]).toMatch(/^last 7 days {4}█+░+ {2}6\.0M tok\/h +safe 7\.5M tok\/h {2}fine$/u);
    expect(lines[3]).toBe("last 2 hours   8.2M tok/h");
    expect(lines.join("\n")).not.toContain(LEGEND);
    expect(lines).toHaveLength(4);
    expect(lines.join("\n")).not.toContain("%");
  });

  describe("a safe pace of 0: the pool has nothing left at any pace", () => {
    const rate = { ...view().rate, long: 0 };
    const empty = (o: Partial<AllowanceView> = {}) =>
      view({ rate, paceShare: share({ day: 0, week: 0.41, safe: 0 }), ...o });

    test("the week's row has its bar, the safe pace and its verdict", () => {
      const lines = speed(empty());
      expect(lines[0]).toMatch(/^SPEED +slow +safe│ +fast$/u);
      expect(row(lines, SPEED_LABELS.long)).toMatch(
        /^last day {7}░+ +0 tok\/h +safe 0 tok\/h {2}fine$/u
      );
      expect(row(lines, SPEED_LABELS.week)).toMatch(
        /^last 7 days {4}█{36} {2}6\.0M tok\/h +safe 0 tok\/h {2}too fast$/u
      );
    });

    test("the gauge shows its fastest step, and the accounts to add are named", () => {
      const v = empty({
        rate: view().rate,
        paceShare: share({ day: 0.2, week: 0.41, safe: 0 }),
        accountsNeeded: { add: 2, at: "week", pace: "long" },
      });
      const fastest = speedometer(view({ rate: { ...view().rate, long: 900e6 } }), c, now);
      expect(speedometer(v, c, now).slice(0, 9)).toEqual(fastest.slice(0, 9));
      expect(textOf(speedometer(v, c, now))).toEndWith("7.0M/h  safe 0");
      expect(row(speed(v), SPEED_LABELS.week)).toContain("pace needs 2 more accounts");
    });

    test("with no use at all there is nothing to judge", () => {
      const v = empty({
        rate: { ...rate, week: 0 },
        paceShare: share({ day: 0, week: 0, safe: 0 }),
      });
      expect(speed(v).join("\n")).not.toContain("safe");
      expect(speedometer(v, c, now)).toEqual([]);
    });

    test("a safe pace that is missing stays missing", () => {
      const v = empty({ paceShare: share({ safe: null }) });
      expect(speed(v).join("\n")).not.toContain("safe");
      expect(speedometer(v, c, now)).toEqual([]);
    });

    test("a pool counted in tokens shows its rates alone", () => {
      const v = empty({ paceShare: undefined, rate: { ...view().rate, safe: 0 } });
      expect(speed(v).join("\n")).not.toContain("safe");
      expect(speedometer(v, c, now)).toEqual([]);
    });
  });

  test("the last 2 hours are dim, not judged, and left out where their rate is not known", () => {
    const line = speedLines(view({ rate: { ...view().rate, short: 900e6 } }), now, 160, c)[3] ?? [];
    expect(textOf(line)).toBe("last 2 hours   900M tok/h");
    expect(line.every((p) => typeof p === "string" || p.color === c.dim)).toBe(true);
    const none = speed(view({ rate: { ...view().rate, short: null } }));
    expect(row(none, SPEED_LABELS.short)).toBe("");
    expect(row(none, SPEED_LABELS.long)).toContain("7.0M");
  });

  test("the week is over the safe pace exactly when the pool's week is", () => {
    const week = (share_: number, tokens = 6e6) =>
      row(
        speed(view({ rate: { ...view().rate, week: tokens }, paceShare: share({ week: share_ }) })),
        SPEED_LABELS.week
      );
    for (const tokens of [2e3, 6e6, 900e6]) {
      expect(week(0.83, tokens)).toEndWith("fine");
      expect(week(0.9, tokens)).toEndWith("a bit fast");
      expect(week(1.2, tokens)).toEndWith("too fast");
      expect(week(0.2, tokens)).toEndWith("slow");
    }
  });

  test("the day's verdict fits its own two numbers, and a note says where the accounts differ", () => {
    const day = (tokens: number, pool: number) =>
      speed(view({ rate: { ...view().rate, long: tokens }, paceShare: share({ day: pool }) }));
    const more = day(7e6, 0.95);
    expect(row(more, SPEED_LABELS.long)).toEndWith("fine");
    expect(more).toContain(FORECAST_TEXT.othersMore);
    const less = day(8e6, 0.5);
    expect(row(less, SPEED_LABELS.long)).toEndWith("a bit fast");
    expect(less).toContain(FORECAST_TEXT.othersLess);
    for (const agreed of [day(7e6, 0.7), day(9e6, 0.95)])
      expect(agreed.join("\n")).not.toContain("the accounts emptied");
  });

  test("no safe pace without this Mac's tokens or the pool's use in the week", () => {
    for (const v of [
      view({ rate: { ...view().rate, week: null } }),
      view({ rate: { ...view().rate, week: 0 } }),
      view({ paceShare: share({ week: null }) }),
      view({ paceShare: share({ week: 0 }) }),
    ]) {
      expect(speed(v).join("\n")).not.toMatch(/safe \d/u);
      expect(speedometer(v, c, now)).toEqual([]);
    }
  });

  test("the accounts to add stand on the week row, only over the safe pace", () => {
    const accountsNeeded = { add: 2, at: "week", pace: "long" } as const;
    const tag = "(this week's pace needs 2 more accounts)";
    const over = speed(view({ accountsNeeded, paceShare: share({ week: 1.2 }) }));
    expect(row(over, SPEED_LABELS.week)).toEndWith(`too fast  ${tag}`);
    expect(over.filter((l) => l.includes("pace needs"))).toHaveLength(1);
    expect(speed(view({ accountsNeeded })).join("\n")).not.toContain("pace needs");
  });

  test("with no safe pace: the values alone under a bare heading", () => {
    expect(speed(view({ paceShare: share({ safe: null }) }))).toEqual([
      "SPEED",
      "last day       7.0M tok/h",
      "last 7 days    6.0M tok/h",
      "last 2 hours   8.2M tok/h",
    ]);
  });

  test("a rate not known yet has no row; with none, no unit is explained", () => {
    const young = speed(view({ rate: { ...view().rate, week: null } }));
    expect(row(young, SPEED_LABELS.week)).toBe("");
    const none = speed(view({ rate: { ...view().rate, long: null, week: null } }));
    expect(none).toEqual(["SPEED", "last 2 hours   8.2M tok/h"]);
  });

  test("what claudish did not see is said from 5 % on, dim", () => {
    const said = (hiddenUpTo: number) => speed(view({ paceShare: share({ hiddenUpTo }) }));
    const lines = speedLines(view({ paceShare: share({ hiddenUpTo: 0.09 }) }), now, 160, c);
    const text =
      "The last 7 days may be up to 806k tok/h higher: claudish did not see all the use.";
    expect(lines.at(-1)).toEqual([{ text, color: c.dim }]);
    expect(said(0.05).at(-1)).toContain("up to 448k tok/h higher");
    expect(said(0.049).join("\n")).not.toContain("up to");
  });

  test("a day with no data is this Mac's", () => {
    const at = new Date(2026, 11, 28, 12).getTime();
    const day = (d: number) => ({
      from: new Date(2026, 11, d).getTime(),
      to: new Date(2026, 11, d + 1).getTime(),
    });
    const said = (days: number[]) =>
      speedLines(
        view({ usageReadTo: at, percentReadAt: at, unknownUse: days.map(day) }),
        at,
        160,
        c
      )
        .map(textOf)
        .filter((l) => l.startsWith("No data"));
    expect(said([23])).toEqual([
      "No data from this Mac for 23 Dec; the 7-day figure leaves it out.",
    ]);
    expect(said([23, 26])).toEqual([
      "No data from this Mac for 23 Dec and 26 Dec; the 7-day figure leaves them out.",
    ]);
    expect(said([22, 23, 24, 25])).toEqual([
      "No data from this Mac for 4 of the last 7 days; the 7-day figure leaves them out.",
    ]);
  });

  test("every line fits every width the panel draws SPEED at", () => {
    const v = view({
      accountsNeeded: { add: 2, at: "week", pace: "long" },
      paceShare: share({ week: 1.2, hiddenUpTo: 0.2 }),
      unknownUse: [{ from: now - 60 * H, to: now - 40 * H }],
    });
    for (let columns = 43; columns <= 160; columns++) {
      const over = speedLines(v, now, columns, c).filter((l) => widthOf(l) > columns);
      expect([columns, over.map(textOf)]).toEqual([columns, []]);
    }
  });
});

describe("the gauges", () => {
  test("the band's row and the card's read the last day against the safe pace, in tokens", () => {
    expect(textOf(speedometer(view(), c, now))).toEndWith(" 7.0M/h  safe 7.5M");
    expect(textOf(allowanceRow(view(), now, 160, c)?.segments ?? [])).toContain("7.0M/h");
    const dial = bigSpeedometer(view(), c, now).map(textOf);
    expect(dial.at(-1)).toBe("7.0M tok/h · fine · safe 7.5M · last day");
  });

  test("the last 7 days where the day is not known", () => {
    const v = view({ rate: { ...view().rate, long: null } });
    expect(textOf(bigSpeedometer(v, c, now).at(-1) ?? [])).toEndWith("· last 7 days");
    expect(textOf(speedometer(v, c, now))).toContain("6.0M/h");
  });
});

describe("the light over the account in use", () => {
  const lit = (v: AllowanceView) =>
    JSON.stringify(forecastLines({ view: v, now, columns: 160, c, spend: { frame: 20 } })) !==
    JSON.stringify(forecastLines({ view: v, now, columns: 160, c }));

  test("moves while this Mac spends, and stands still while it does not", () => {
    expect(lit(view())).toBe(true);
    expect(lit(view({ rate: { ...view().rate, short: 0 } }))).toBe(false);
    expect(lit(view({ usageReadTo: null }))).toBe(false);
  });
});

describe("the forecast is held by the percentages alone", () => {
  const drawn = (v: AllowanceView) => textOfAll(forecastLines({ view: v, now, columns: 160, c }));

  test("unread transcripts and unmeasured token sizes hold nothing back", () => {
    for (const o of [{ usageReadTo: null }, { usageReadTo: now - 3 * H }, { usageSized: false }]) {
      const read = "usageSized" in o;
      expect(forecastHeld(view(o), now)).toBe(false);
      const out = drawn(view(o));
      expect(out).toContain("switch in");
      expect(out).not.toContain("forecast returns");
      expect(out).toMatch(read ? /last 7 days .*6\.0M/u : /SPEED +this Mac's use is not read yet/u);
    }
  });

  test("unread transcripts: no rate of this Mac, and its hours since are no data", () => {
    const v = view({
      usageReadTo: now - 3 * H,
      pastUse: { start: Math.floor(now / H) * H - 47 * H, used: Array(48).fill(1e6) },
    });
    const d = drawnView(v, now);
    expect(d.rate).toEqual({ short: null, long: null, week: null, weekHours: null, safe: null });
    const from = Math.floor((now - 3 * H) / H) * H;
    expect(d.unknownUse).toEqual([{ from, to: now }]);
    expect(drawn(v)).not.toContain("tok/h");
    expect(drawn(v)).toContain(NO_DATA_MARK);
    expect(drawnView(view(), now)).toEqual(view());
  });

  test("percentages not read, or over ten minutes old: no forecast, and why", () => {
    const late = view({ percentReadAt: now - USAGE_READ_FRESH_MS - 1 });
    expect(forecastHeld(view({ percentReadAt: now - USAGE_READ_FRESH_MS }), now)).toBe(false);
    for (const [v, why] of [
      [late, /The accounts' percentages were last read \d+ \w+ \d\d:\d\d; the forecast returns/u],
      [
        view({ percentReadAt: null }),
        /The accounts' percentages are not read yet; the forecast returns when they are\./u,
      ],
    ] as const) {
      expect(forecastHeld(v, now)).toBe(true);
      const out = drawn(v);
      expect(out).toMatch(why);
      expect(out).not.toMatch(/switch in|\bfine\b|safe \d/u);
      // This Mac's own rate was read.
      expect(out).toContain("last 2 hours   8.2M tok/h");
    }
  });

  test("held by old percentages, no account's share lost at its refill is projected either", () => {
    const lost = /\bLOST\b|−\d+%/u;
    expect(drawn(view())).toMatch(lost);
    const late = view({ percentReadAt: now - USAGE_READ_FRESH_MS - 1 });
    expect(drawn(late)).not.toMatch(lost);
    const badge = (v: AllowanceView) =>
      textOf(allowanceRow(v, now, 200, c)?.segments.map((s) => s) ?? []);
    expect(badge(view())).toMatch(/12%/u);
    expect(badge(late)).not.toMatch(/12%/u);
    // What was read of each account stays.
    expect(drawn(late)).toMatch(/7D LEFT/u);
    expect(drawnView(late, now).accounts.map((a) => a.windows)).toEqual(
      late.accounts.map((a) => a.windows)
    );
  });

  test("the overview counts the accounts to add by the pool's week", () => {
    const v = view({
      accountsNeeded: { add: 2, at: "week", pace: "long" },
      paceShare: share({ week: 1.2 }),
    });
    const page = forecastPages({ view: v, now, columns: 160, c }).pages[0];
    expect(textOfAll(page?.lines ?? [])).toContain("pace needs 2 more accounts");
  });
});

describe("tokens say once whose they are", () => {
  test("the chart's axis and the token column", () => {
    const v = view({
      pastUse: { start: Math.floor(now / H) * H - 47 * H, used: Array(48).fill(1e6) },
      accounts: view().accounts.map((a) => ({ ...a, usedTokensWeek: 2e9 })),
    });
    const lines = forecastLines({ view: v, now, columns: 160, c }).map(textOf);
    const axis = lines.filter((l) => /─ ?now─/u.test(l) || /now─{3}/u.test(l));
    expect(axis).toHaveLength(1);
    expect(axis[0]?.match(/this Mac/gu)).toHaveLength(1);
    const head = lines.find((l) => l.includes(FORECAST_TEXT.left5h)) ?? "";
    expect(head).toContain(FORECAST_TEXT.usedWeekHere);
    expect(head).not.toContain(FORECAST_TEXT.usedWeek);
    const plain = forecastLines({ view: { ...v, paceShare: undefined }, now, columns: 160, c });
    expect(textOfAll(plain)).not.toContain("this Mac");
    expect(textOfAll(plain)).toContain(FORECAST_TEXT.usedWeek);
  });
});

describe("the report's pool fields in the view", () => {
  const at = new Date(now).toISOString();

  test("the speeds are the plain tokens the report sends, and the safe pace is in them", () => {
    const report = warnReport();
    const tokens = { short: 80e6, long: 70e6, week: 67e6 };
    const burn = { ...report.burn, week: 6e6, pool: SHARE, reportedTo: at };
    const v = viewOfReport({ ...report, burn: { ...burn, tokens } }, { vendor: "Claude" });
    expect(v.rate).toMatchObject(tokens);
    // 67M in a week of 67 %: a safe 84 % is 84M.
    expect(textOf(speedometer(v, c, now))).toEndWith("70M/h  safe 84M");
    const older = viewOfReport({ ...report, burn }, { vendor: "Claude" });
    expect(older.rate.week).toBe(6e6);
  });

  test("are decoded; without them the view has neither", () => {
    const report = warnReport();
    const v = viewOfReport(
      { ...report, burn: { ...report.burn, pool: SHARE, reportedTo: at } },
      { vendor: "Claude" }
    );
    expect([v.paceShare, v.percentReadAt]).toEqual([SHARE, now]);
    const old = viewOfReport(report, { vendor: "Codex" });
    expect([old.paceShare, old.percentReadAt]).toEqual([undefined, undefined]);
  });

  test("a forecast in shares keeps this Mac's past in tokens, each side on its own scale", () => {
    const report = warnReport();
    const [one] = report.accounts.map((a) => a.id) as [string];
    const hour = Math.floor(now / H) * H;
    report.burn = { ...report.burn, pool: SHARE, reportedTo: at };
    delete (report.trajectory as { hourly?: unknown }).hourly;
    report.trajectory.hourlyFraction = {
      start: new Date(hour).toISOString(),
      stepHours: 1,
      served: Array.from({ length: 144 }, () => [{ accountId: one, accountFraction: 0.01 }]),
    } as NonNullable<typeof report.trajectory.hourlyFraction>;
    report.usage = {
      ...report.usage!,
      start: new Date(hour - 47 * H).toISOString(),
      accounts: [{ accountId: one, cu: Array(48).fill(5e6) }],
    };
    const v = viewOfReport(report, { vendor: "Claude" });
    expect(v.pastUse?.used).toHaveLength(48);
    expect(v.hourly?.inShares).toBe(true);
    const lines = forecastLines({ view: v, now, columns: 120, c }).map(textOf);
    const axisAt = lines.findIndex((l) => /now─{3}/u.test(l));
    const nowAt = (lines[axisAt] ?? "").indexOf("now");
    const top = (lines[axisAt - 2] ?? "").slice(0, -1);
    // Both sides are full height: neither flattens the other.
    expect(top.slice(0, nowAt)).toContain("█");
    expect(top.slice(nowAt)).toContain("█");
  });
});

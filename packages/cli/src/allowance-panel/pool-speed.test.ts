/**
 * The Claude pool's pace on the panel: in percent of all accounts' weekly allowance, which every
 * device spends, with this machine's tokens beside it and never judged against it.
 */
import { describe, expect, test } from "bun:test";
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
const LEGEND = "% of all accounts' weekly allowance, on every device";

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
  test("the day and the week in percent against the safe pace, then this Mac's tokens", () => {
    const lines = speed(view());
    expect(lines[0]).toMatch(/^SPEED +slow +safe│ +fast$/u);
    expect(lines[1]).toMatch(/^last day {7}█+░+ {2}58% {3}safe 84% {2}fine$/u);
    expect(lines[2]).toMatch(/^last 7 days {4}█+░+ {2}67% {3}safe 84% {2}fine$/u);
    expect(lines[3]).toBe("this Mac       8.2M tok/h in the last 2 hours");
    expect(lines[4]).toBe(LEGEND);
    expect(lines).toHaveLength(5);
  });

  describe("a safe pace of 0: the pool has nothing left at any pace", () => {
    const empty = (o: Partial<AllowanceView> = {}) =>
      view({ paceShare: share({ day: 0, week: 0.41, safe: 0 }), ...o });

    test("the week's row has its bar, the safe pace and its verdict", () => {
      const lines = speed(empty());
      expect(lines[0]).toMatch(/^SPEED +slow +safe│ +fast$/u);
      expect(row(lines, SPEED_LABELS.long)).toMatch(/^last day {7}░+ +0% +safe 0% {2}fine$/u);
      expect(row(lines, SPEED_LABELS.week)).toMatch(
        /^last 7 days {4}█{36} {2}41% +safe 0% {2}too fast$/u
      );
    });

    test("the gauge shows its fastest step, and the accounts to add are named", () => {
      const v = empty({
        paceShare: share({ day: 0.2, week: 0.41, safe: 0 }),
        accountsNeeded: { add: 2, at: "week", pace: "long" },
      });
      const fastest = speedometer(view({ paceShare: share({ day: 9, week: 9 }) }), c, now);
      expect(speedometer(v, c, now).slice(0, 9)).toEqual(fastest.slice(0, 9));
      expect(textOf(speedometer(v, c, now))).toEndWith("20%/wk  safe 0%");
      expect(row(speed(v), SPEED_LABELS.week)).toContain("pace needs 2 more accounts");
    });

    test("with no use at all there is nothing to judge", () => {
      const v = empty({ paceShare: share({ day: 0, week: 0, safe: 0 }) });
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

  test("this Mac's row is dim, and left out where its rate is not known", () => {
    const line = speedLines(view(), now, 160, c)[3] ?? [];
    expect(line.every((p) => typeof p === "string" || p.color === c.dim)).toBe(true);
    const none = speed(view({ rate: { ...view().rate, short: null } }));
    expect(row(none, "this Mac")).toBe("");
    expect(row(none, SPEED_LABELS.long)).toContain("58%");
  });

  test("the verdicts come from the pool alone, whatever the tokens say", () => {
    const tokens = { short: 900e6, long: 900e6, week: 900e6, weekHours: 168, safe: 1e6 };
    const lines = speed(view({ rate: tokens }));
    expect(row(lines, SPEED_LABELS.week)).toEndWith("fine");
    expect(lines.join("\n")).not.toContain("fast  ");
    expect(row(speed(view({ paceShare: share({ week: 0.9 }) })), SPEED_LABELS.week)).toEndWith(
      "a bit fast"
    );
    expect(row(speed(view({ paceShare: share({ day: 0.2 }) })), SPEED_LABELS.long)).toEndWith(
      "slow"
    );
  });

  test("the accounts to add stand on the week row, only over the safe pace", () => {
    const accountsNeeded = { add: 2, at: "week", pace: "long" } as const;
    const tag = "(this week's pace needs 2 more accounts)";
    const over = speed(view({ accountsNeeded, paceShare: share({ week: 1.2 }) }));
    expect(row(over, SPEED_LABELS.week)).toEndWith(`too fast  ${tag}`);
    expect(over.filter((l) => l.includes("pace needs"))).toHaveLength(1);
    expect(speed(view({ accountsNeeded })).join("\n")).not.toContain("pace needs");
  });

  test("with no safe pace: the values alone, and the unit beside the heading", () => {
    expect(speed(view({ paceShare: share({ safe: null }) }))).toEqual([
      `SPEED          ${LEGEND}`,
      "last day       58%",
      "last 7 days    67%",
      "this Mac       8.2M tok/h in the last 2 hours",
    ]);
  });

  test("a rate not known yet has no row; with none, no unit is explained", () => {
    const young = speed(view({ paceShare: share({ week: null }) }));
    expect(row(young, SPEED_LABELS.week)).toBe("");
    const none = speed(
      view({ paceShare: { week: null, day: null, safe: null, hiddenUpTo: null } })
    );
    expect(none).toEqual(["SPEED", "this Mac       8.2M tok/h in the last 2 hours"]);
  });

  test("what claudish did not see is said from 5 % on, dim", () => {
    const said = "Up to 9% more may have been used that claudish did not see.";
    const lines = speedLines(view({ paceShare: share({ hiddenUpTo: 0.09 }) }), now, 160, c);
    expect(lines.at(-1)).toEqual([{ text: said, color: c.dim }]);
    expect(speed(view({ paceShare: share({ hiddenUpTo: 0.05 }) })).at(-1)).toStartWith("Up to 5%");
    expect(speed(view({ paceShare: share({ hiddenUpTo: 0.049 }) })).join("\n")).not.toContain(
      "Up to"
    );
  });

  test("a day with no data is this Mac's, and its chart's", () => {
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
    expect(said([23])).toEqual(["No data from this Mac for 23 Dec; its chart leaves it out."]);
    expect(said([23, 26])).toEqual([
      "No data from this Mac for 23 Dec and 26 Dec; its chart leaves them out.",
    ]);
    expect(said([22, 23, 24, 25])).toEqual([
      "No data from this Mac for 4 of the last 7 days; its chart leaves them out.",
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
  test("the band's row and the card's read the last day against the safe pace, in percent", () => {
    expect(textOf(speedometer(view(), c, now))).toEndWith(" 58%/wk  safe 84%");
    expect(textOf(allowanceRow(view(), now, 160, c)?.segments ?? [])).toContain("58%/wk");
    const dial = bigSpeedometer(view(), c, now).map(textOf);
    expect(dial.at(-1)).toBe("58% a week · fine · safe 84% · last day");
  });

  test("the last 7 days where the day is not known", () => {
    const v = view({ paceShare: share({ day: null }) });
    expect(textOf(bigSpeedometer(v, c, now).at(-1) ?? [])).toEndWith("· last 7 days");
    expect(textOf(speedometer(v, c, now))).toContain("67%/wk");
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
      expect(forecastHeld(view(o), now)).toBe(false);
      const out = drawn(view(o));
      expect(out).toContain("switch in");
      expect(out).not.toContain("forecast returns");
      expect(out).toMatch(/last 7 days .*67%/u);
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
    expect(drawn(v)).not.toContain("this Mac       ");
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
      expect(out).not.toMatch(/switch in|\bfine\b|safe \d|58%|67%/u);
      // This Mac's own rate was read.
      expect(out).toContain("8.2M tok/h in the last 2 hours");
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

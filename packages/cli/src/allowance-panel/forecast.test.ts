import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT } from "./colors.js";
import {
  COMPACT_COLUMNS,
  FORECAST_TEXT,
  USAGE_READ_FRESH_MS,
  bigSpeedometer,
  blockedNowText,
  forecastLines,
  forecastPages,
  gapLines,
  leftNowLines,
  nextSwitch,
  relayLines,
  sequenceAhead,
  speedometer,
  switchCardLines,
  untilText,
} from "./forecast.js";
import type { PaneLine, PaneSegment } from "./lines.js";
import { allowanceRow, profileColor } from "./row.js";
import {
  GOLDEN_NOW,
  eightAccountView,
  noEvidenceReport,
  switchChartRows,
  textOf,
  textOfAll,
  warnReport,
  warnView,
  widthOf,
} from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

const H = 3_600_000;
const c = ALLOWANCE_DARK;

function segments(lines: readonly PaneLine[]): PaneSegment[] {
  return lines.flatMap((l) => l.filter((p): p is PaneSegment => typeof p !== "string"));
}

function noForecast(view: AllowanceView): AllowanceView {
  return {
    ...view,
    switches: null,
    gaps: [],
    rate: { short: null, long: null, safe: null },
  };
}

describe("NEXT SWITCH with no switch ahead", () => {
  const view = (): AllowanceView => {
    const base = eightAccountView();
    return {
      ...base,
      accounts: [{ ...base.accounts[0]!, label: "Held" }],
      pathStart: 1,
      gaps: [],
      switches: [],
      takeovers: [],
      accountsNeeded: null,
      rate: { short: 149e6, long: null, safe: 314e6 },
      history: [
        {
          account: 1,
          points: [
            { at: GOLDEN_NOW - 2 * H, remaining: 100_000_000, observed: true },
            { at: GOLDEN_NOW - H, remaining: 50_000_000, observed: true },
          ],
        },
      ],
      hourly: {
        start: GOLDEN_NOW,
        served: Array.from({ length: 168 }, () => [{ account: 1, amount: 100_000_000 }]),
      },
    };
  };

  test("keeps the framed usage chart and speed meter without a switch ahead", () => {
    const input = view();
    const lines = switchCardLines(input, GOLDEN_NOW, 200, c, { autoSwitchOff: true });
    const rows = lines.map(textOf);
    const text = rows.join("\n");

    expect(rows[0] ?? "").toMatch(/^\s*┏━+┓$/u);
    expect(rows.at(-1) ?? "").toMatch(/^\s*┗━+┛$/u);
    const titleAt = rows.findIndex((row) => row.includes("NEXT SWITCH"));
    expect(rows[titleAt]).toMatch(/NEXT SWITCH · auto-switch off\s+1\s+Held/u);
    expect(segments([lines[titleAt]!])).toContainEqual(
      expect.objectContaining({ text: " 1 ", backgroundColor: profileColor(1, c) })
    );
    expect(rows.some((row) => /^\s*┃\s*no switch this week(?:\s|┃)/u.test(row))).toBe(true);
    expect(text).not.toMatch(/━▶|switch in|likely/u);

    const chart = switchChartRows(lines);
    let aboveChart = textOfAll(lines.slice(0, lines.indexOf(chart[0]!)));
    for (const row of bigSpeedometer(input, c).map(textOf)) {
      const gaugeRow = row.trim();
      expect(aboveChart).toContain(gaugeRow);
      aboveChart = aboveChart.replace(gaugeRow, "");
    }
    expect(aboveChart).not.toMatch(/[▀▄█]/u);

    const axis = rows.find((row) => /─{4}/u.test(row) && row.includes("now"));
    expect(axis?.match(/now|\d+d/gu)).toEqual(["now", "1d", "2d", "3d", "4d", "5d", "6d"]);
    const nowAt = axis!.indexOf("now");
    const hasBar = (side: "past" | "future", color: string) =>
      chart.some((line) => {
        let column = 0;
        return line.some((part) => {
          const start = column;
          const text = typeof part === "string" ? part : part.text;
          column += text.length;
          if (typeof part === "string" || part.color !== color) return false;
          const split = Math.max(0, nowAt - start);
          return /[▁-█]/u.test(side === "past" ? text.slice(0, split) : text.slice(split));
        });
      });
    expect(hasBar("past", c.dim)).toBe(true);
    expect(hasBar("future", profileColor(1, c))).toBe(true);

    const small = textOfAll(switchCardLines(input, GOLDEN_NOW, 52, c));
    expect(small).toContain(textOf(speedometer(input, c)));
    expect(small).not.toContain("149M tok/h");

    const noPace: AllowanceView = { ...input, rate: { ...input.rate, safe: null } };
    const withoutGauge = textOfAll(switchCardLines(noPace, GOLDEN_NOW, 200, c));
    expect(withoutGauge).toContain("no switch this week");
    expect(withoutGauge).not.toMatch(/149M|safe /u);
  });

  test("wraps the no-switch summary where a card cannot fit", () => {
    const columns = 28;
    const lines = switchCardLines(view(), GOLDEN_NOW, columns, c);
    const text = textOfAll(lines).replace(/\s+/gu, " ").trim();

    expect(text).toMatch(/^NEXT SWITCH.*\bHeld\b.*\bno switch this week\b/u);
    expect(text).not.toMatch(/┏|┃|┛|━▶|switch in|likely/u);
    for (const line of lines) expect(widthOf(line)).toBeLessThanOrEqual(columns);
  });

  test("keeps the no-switch card in the overview and the summary in its short form", () => {
    const { pages } = forecastPages({ view: view(), now: GOLDEN_NOW, columns: 200, c });
    const overview = pages.find((page) => page.id === "overview");

    const full = textOfAll(overview?.lines ?? []);
    const short = textOfAll(overview?.short ?? []);
    expect({ full, short }).toEqual({
      full: expect.stringMatching(/^\s*┏━+┓$[\s\S]*no switch this week/mu),
      short: expect.stringMatching(/NEXT SWITCH.*Held.*no switch this week/u),
    });
    expect(short).not.toMatch(/┏|┃|┛|149M/u);
  });

  test("omits the no-switch line when a repeat takeover is still ahead", () => {
    const start = GOLDEN_NOW;
    const now = start + 3 * H;
    const firstTakeovers = [
      { account: 2, at: start + H },
      { account: 1, at: start + 2 * H },
    ];
    const repeat = { account: 2, at: start + 4 * H };
    const base = view();
    const input: AllowanceView = {
      ...base,
      accounts: [...base.accounts, { ...eightAccountView().accounts[1]!, label: "Returning" }],
      switches: firstTakeovers.map((t) => ({ ...t, soonest: t.at, latest: t.at })),
      takeovers: [...firstTakeovers, repeat],
    };

    expect(nextSwitch(input, now)).toBeUndefined();
    expect(sequenceAhead(input, now)).toEqual([repeat]);

    const card = textOfAll(switchCardLines(input, now, 200, c));
    const short = textOfAll(switchCardLines(input, now, 28, c));
    expect(card).toMatch(/^\s*┏━+┓$/mu);
    expect(card).toContain("NEXT SWITCH");
    expect(card).toContain("149M tok/h");
    expect(card).toMatch(/now─+1d/u);
    expect(short).toContain("NEXT SWITCH");
    expect({ card: card.includes("no switch"), short: short.includes("no switch") }).toEqual({
      card: false,
      short: false,
    });
  });

  test("reports the forecast horizon in the no-switch line and its short form", () => {
    const report = warnReport();
    const noHorizon: AllowanceView & { horizonHours?: number } = view();
    delete noHorizon.horizonHours;
    const cases = [
      { hours: undefined, line: "no switch this week" },
      { hours: 5, line: "no switch in the next 5h" },
      { hours: 24, line: "no switch in the next 1d" },
      { hours: 72, line: "no switch in the next 3d" },
      { hours: 143, line: "no switch in the next 5d23h" },
      { hours: 144, line: "no switch this week" },
      { hours: 168, line: "no switch this week" },
    ];
    const message = (lines: readonly PaneLine[]) =>
      textOfAll(lines)
        .replace(/\s+/gu, " ")
        .match(/no switch (?:this week|in the next [\dhmd]+)/u)?.[0];
    const rendered = cases.map(({ hours }) => {
      const input =
        hours === undefined
          ? noHorizon
          : viewOfReport(
              {
                ...report,
                horizonHours: hours,
                trajectory: { ...report.trajectory, switches: [], takeovers: [] },
              },
              { vendor: "Codex" }
            );
      return {
        hours: "horizonHours" in input ? input.horizonHours : undefined,
        card: message(switchCardLines(input, GOLDEN_NOW, 200, c)),
        short: message(switchCardLines(input, GOLDEN_NOW, 28, c)),
      };
    });

    expect(rendered).toEqual(cases.map(({ hours, line }) => ({ hours, card: line, short: line })));
  });

  test("draws the frame and time axis with no accounts or switch ahead", () => {
    const input: AllowanceView = {
      ...view(),
      accounts: [],
      pathStart: undefined,
      history: [],
      hourly: undefined,
      rate: { short: null, long: null, safe: null },
    };

    const rows = switchCardLines(input, GOLDEN_NOW, 200, c).map(textOf);

    expect(rows[0]).toMatch(/^\s*┏━+┓$/u);
    expect(rows.at(-1)).toMatch(/^\s*┗━+┛$/u);
    expect(rows.join("\n")).toMatch(/NEXT SWITCH\s*┃[\s\S]*no switch this week/u);
    expect(rows.find((row) => row.includes("now"))).toMatch(/now─+1d─+2d/u);
  });
});

describe("forecastLines on the golden WARN report", () => {
  test("draws the headline, NEXT SWITCH, the relay strip, next, SPEED and LEFT NOW, and no SESSIONS", () => {
    const text = textOfAll(forecastLines({ view: warnView(), now: GOLDEN_NOW, columns: 120, c }));
    expect(text).toContain("Codex runs out in");
    expect(text).toContain(FORECAST_TEXT.nextSwitch);
    expect(text).not.toContain("no switch this week");
    expect(text).toContain("THIS WEEK");
    expect(text).toContain("▶ predicted");
    expect(text).toContain("SPEED");
    expect(text).toContain("ACCOUNT");
    expect(text).not.toContain("SESSIONS");
  });

  test("no line is wider than its columns, at every width from 20 to 220", () => {
    for (const palette of [ALLOWANCE_DARK, ALLOWANCE_LIGHT]) {
      for (let columns = 20; columns <= 220; columns += 3) {
        for (const now of [GOLDEN_NOW, GOLDEN_NOW + 30 * H, GOLDEN_NOW + 80 * H]) {
          const lines = forecastLines({ view: warnView(), now, columns, c: palette });
          for (const line of lines) expect(widthOf(line)).toBeLessThanOrEqual(columns);
        }
      }
    }
  });

  test("no line is wider than its columns for the Claude pool, blocked now, with 40-character labels", () => {
    const base = warnView({ vendor: "Claude" });
    const view: AllowanceView = {
      ...base,
      blockedNow: true,
      accounts: base.accounts.map((a, i) => ({ ...a, label: `${"x".repeat(39)}${i}` })),
      switchAt: { pool: { "5h": 0.9, week: 0.95 }, accounts: { 2: { week: 0.6 } } },
    };
    for (let columns = 20; columns <= 220; columns++) {
      const lines = forecastLines({ view, now: GOLDEN_NOW, columns, c });
      for (const line of lines) expect(widthOf(line)).toBeLessThanOrEqual(columns);
    }
  });

  test("below COMPACT_COLUMNS draws no relay strip and no SPEED", () => {
    const text = textOfAll(
      forecastLines({ view: warnView(), now: GOLDEN_NOW, columns: COMPACT_COLUMNS - 1, c })
    );
    expect(text).not.toContain("▶ predicted");
    expect(text).not.toContain("SPEED");
    expect(text).toContain("ACCOUNT");
  });

  test("relay: false leaves the relay strip out and keeps the rest", () => {
    const text = textOfAll(
      forecastLines({ view: warnView(), now: GOLDEN_NOW, columns: 120, c, relay: false })
    );
    expect(text).not.toContain("▶ predicted");
    expect(text).toContain(FORECAST_TEXT.nextSwitch);
    expect(text).toContain("ACCOUNT");
  });

  test("a report that is not ok says only that not enough usage is recorded", () => {
    const view = viewOfReport(noEvidenceReport(), { vendor: "Codex" });
    expect(forecastLines({ view, now: GOLDEN_NOW, columns: 100, c })).toEqual([
      [{ text: FORECAST_TEXT.insufficient, color: c.dim }],
    ]);
  });
});

describe("the vendor's name", () => {
  test("blockedNow names the vendor in the bad colour", () => {
    const view: AllowanceView = { ...warnView({ vendor: "Claude" }), blockedNow: true };
    const lines = gapLines(view, GOLDEN_NOW, c, 100);
    expect(textOf(lines[0]!)).toBe(`╳ ${blockedNowText("Claude")}`);
    expect(blockedNowText("Claude")).toBe("Claude has nothing left now");
    expect(segments([lines[0]!]).every((s) => s.color === c.bad)).toBe(true);
  });

  test("a gap ahead reads `<vendor> runs out in`, and a started one `<vendor> is out now`", () => {
    const view = warnView({ vendor: "Claude" });
    expect(textOfAll(gapLines(view, GOLDEN_NOW, c))).toContain("Claude runs out in");
    const started = gapLines(view, view.gaps[0]!.startAt + H, c);
    expect(textOfAll(started)).toContain("Claude is out now");
    expect(textOfAll(started)).not.toContain("Codex");
  });
});

describe("several gaps ahead", () => {
  const gap = (inHours: number, hours: number, level: "warn" | "critical" = "warn") => ({
    level,
    startAt: GOLDEN_NOW + inHours * H,
    endAt: GOLDEN_NOW + (inHours + hours) * H,
    hours,
    pGap: 0.5,
    remedy: `remedy ${inHours}`,
    accounts: [],
  });

  test("one outage sentence, the soonest gap's, then a dim count of the others", () => {
    const view = { ...warnView(), gaps: [gap(50, 8), gap(5, 3), gap(20, 2, "warn")] };
    const lines = gapLines(view, GOLDEN_NOW, c);
    expect(lines.map(textOf)).toHaveLength(3);
    expect(textOf(lines[0]!)).toContain("runs out in 5h 0m, and stays out for 3h 0m.");
    expect(textOf(lines[1]!)).toContain("remedy 5");
    expect(textOf(lines[2]!).trim()).toBe("and 2 more this week, the longest 8h 0m");
    expect(segments([lines[2]!]).every((s) => s.color === c.dim)).toBe(true);
  });

  test("the count is red when one of the others is critical, not when only the first is", () => {
    const color = (gaps: AllowanceView["gaps"]) =>
      segments([gapLines({ ...warnView(), gaps }, GOLDEN_NOW, c).at(-1)!])[0]?.color;
    expect(color([gap(5, 3), gap(20, 2, "critical")])).toBe(c.bad);
    expect(color([gap(5, 3, "critical"), gap(20, 2)])).toBe(c.dim);
  });
});

describe("while the forecast is held (usage unread, or sizes not measured)", () => {
  const readTo = new Date(2026, 11, 26, 6, 54).getTime();
  const now = readTo + USAGE_READ_FRESH_MS + 1;
  const view = (usageReadTo?: number | null): AllowanceView => {
    const base = warnView({ vendor: "Claude" });
    const v = { ...base, rate: { ...base.rate, week: 900_000 } };
    v.generatedAt = now;
    v.accountsNeeded = { add: 2, at: "week", pace: "short" };
    // The switching rule's own pick, which is no forecast.
    v.nextAccount = 2;
    const by = now - GOLDEN_NOW;
    v.gaps = v.gaps.map((g) => ({ ...g, startAt: g.startAt + by, endAt: (g.endAt ?? 0) + by }));
    v.switches = [{ account: 2, at: now + H, soonest: now + H, latest: now + 2 * H }];
    return usageReadTo === undefined ? v : { ...v, usageReadTo };
  };
  const all = (v: AllowanceView) => {
    const input = { view: v, now, columns: 120, c };
    const { pages, left } = forecastPages(input);
    return [
      textOfAll(forecastLines(input)),
      textOfAll([...pages.flatMap((p) => p.lines), ...left]),
      textOfAll([...pages.flatMap((p) => p.short ?? p.lines), ...left]),
    ];
  };
  const PREDICTED = /runs out|tok\/h|safe |SPEED|switch in|likely|pace needs|━━▶|too fast/u;

  test("one notice, no predicted figure, and the account table as it was", () => {
    const table = textOfAll(leftNowLines(view(), now, c, 120));
    for (const [to, said] of [
      [
        readTo,
        "Claude Code's usage is read up to 26 Dec 06:54; the forecast returns when the rest is read.",
      ],
      [null, "Claude Code's usage is not read yet; the forecast returns when it is."],
    ] as const) {
      for (const text of all({ ...view(to), blockedNow: true })) {
        expect(text.split(said)).toHaveLength(2);
        expect(text).toContain(blockedNowText("Claude"));
        expect(text).not.toMatch(PREDICTED);
        expect(text).toContain("7D LEFT");
      }
      expect(textOfAll(leftNowLines(view(to), now, c, 120))).toBe(table);
    }
  });

  test("read within USAGE_READ_FRESH_MS, or a report that does not say: the forecast is drawn", () => {
    for (const v of [view(), view(readTo + 1)])
      for (const text of all(v)) {
        expect(text).toMatch(PREDICTED);
        expect(text).not.toContain("Claude Code's usage is");
      }
  });

  test("the row has no gauge, rate, takeover or gap", () => {
    const text = textOf(allowanceRow(view(null), now, 100, c)!.segments);
    expect(text).toContain("now");
    expect(text).not.toMatch(/\/h|╳|┈/u);
    expect(textOf(allowanceRow(view(), now, 100, c)!.segments)).toContain("/h");
  });

  test("sizes not measured: the rates alone, one notice, and the next account without a time", () => {
    const said = "The accounts' sizes are not measured yet; the forecast returns when they are.";
    const unsized = { ...view(now), usageSized: false, blockedNow: true };
    for (const text of all(unsized)) {
      expect(text.split(said)).toHaveLength(2);
      expect(text).toContain(blockedNowText("Claude"));
      expect(text).toContain("SPEED");
      expect(text).toContain("tok/h");
      expect(text).toMatch(/2 +home +next/u);
      expect(text).not.toMatch(
        /runs out|safe |slow|fine|fast|switch in|likely|pace needs|━━▶|█|░{2}/u
      );
    }
    expect(textOfAll(speedometer(unsized, c, now).map((s) => [s]))).toBe("");
    expect(bigSpeedometer(unsized, c, now)).toEqual([]);
    expect(textOfAll(gapLines({ ...unsized, blockedNow: false }, now, c))).toBe("");
  });

  test("sizes not measured while the usage is unread: the unread notice alone", () => {
    for (const text of all({ ...view(null), usageSized: false })) {
      expect(text).toContain("Claude Code's usage is not read yet");
      expect(text).not.toContain("not measured");
      expect(text).not.toMatch(PREDICTED);
    }
  });

  test("view-of-report carries burn.sized, or nothing", () => {
    const report = warnReport();
    const sized = (value?: boolean) =>
      viewOfReport(
        { ...report, burn: { ...report.burn, ...(value === undefined ? {} : { sized: value }) } },
        { vendor: "Claude" }
      );
    expect(sized(false).usageSized).toBe(false);
    expect(sized(true).usageSized).toBe(true);
    expect("usageSized" in sized()).toBe(false);
  });

  test("view-of-report carries burn.readTo: its time, null, or nothing", () => {
    const report = warnReport();
    const read = (readTo?: string | null) =>
      viewOfReport(
        { ...report, burn: { ...report.burn, ...(readTo === undefined ? {} : { readTo }) } },
        { vendor: "Claude" }
      );
    expect(read("2026-12-26T06:54:00.000Z").usageReadTo).toBe(Date.parse("2026-12-26T06:54:00Z"));
    expect(read(null).usageReadTo).toBeNull();
    expect("usageReadTo" in read()).toBe(false);
  });
});

describe("with no forecast (switches null)", () => {
  test("the relay strip draws no `active` row and no predicted use ahead", () => {
    const lines = relayLines(noForecast(warnView()), GOLDEN_NOW, 120, c);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((l) => textOf(l).trimStart().startsWith("active"))).toBe(false);
    expect(textOfAll(lines)).not.toContain("▓");
  });

  test("the relay strip with a forecast still draws `active`", () => {
    const lines = relayLines(warnView(), GOLDEN_NOW, 120, c);
    expect(lines.some((l) => textOf(l).startsWith("active"))).toBe(true);
  });

  test("forecastLines keeps the card without timed switch details or SPEED", () => {
    const text = textOfAll(
      forecastLines({ view: noForecast(warnView()), now: GOLDEN_NOW, columns: 120, c })
    );
    expect(text).toContain(FORECAST_TEXT.nextSwitch);
    expect(text).toContain("not enough data to forecast yet");
    expect(text).not.toMatch(/switch in|likely|SPEED/u);
    expect(text).toContain("ACCOUNT");
  });

  test("LEFT NOW marks the switching rule's pick as `next`", () => {
    const view = { ...noForecast(warnView()), nextAccount: 2 };
    const rows = leftNowLines(view, GOLDEN_NOW, c, 120).map(textOf);
    expect(rows[2]).toContain("next");
    expect(rows[1]).toContain("active");
  });

  test("LEFT NOW draws no `next` without a pick", () => {
    const rows = leftNowLines(noForecast(warnView()), GOLDEN_NOW, c, 120).map(textOf);
    expect(rows.slice(1).some((r) => / next /.test(r))).toBe(false);
  });
});

describe("LEFT NOW's `next` with a forecast", () => {
  test("the forecast's next switch and the switching rule's pick agree on the golden report", () => {
    const view = warnView({ nextAccountId: "bbbbbbbbbbbb" });
    expect(view.nextAccount).toBe(2);
    expect(nextSwitch(view, GOLDEN_NOW)?.account).toBe(view.nextAccount!);
  });

  test("the forecast's next switch wins over the pick", () => {
    const view = { ...warnView(), nextAccount: 1 };
    const rows = leftNowLines(view, GOLDEN_NOW, c, 120).map(textOf);
    expect(rows[2]).toContain("next");
  });
});

describe("the threshold column", () => {
  // Each account with a 5-hour window open too: one without reads `--` for 5H.
  const withSwitchAt = (accounts: Record<number, { "5h"?: number; week?: number }> = {}) => {
    const view = warnView();
    for (const a of view.accounts)
      if (!a.windows.some((w) => w.span === "5h"))
        a.windows.push({
          span: "5h",
          usedFraction: 0.1,
          resetAt: GOLDEN_NOW + 3_600_000,
          observed: true,
        });
    return { ...view, switchAt: { pool: { "5h": 0.9 }, accounts } };
  };

  test("no switch-at values: no THRESHOLD column", () => {
    expect(textOfAll(leftNowLines(warnView(), GOLDEN_NOW, c, 200))).not.toContain("THRESHOLD");
  });

  test("an account with no 5-hour window open reads -- for 5H, even with its own value", () => {
    // Account 3: a week reading only, and its own 5-hour value of 60 (eightAccountView).
    const lines = leftNowLines(eightAccountView(), GOLDEN_NOW, c, 200);
    const row = textOf(lines[3]!);
    expect(row).toContain("--·100");
    expect(row).not.toContain("60·100");
    // An account with a 5-hour window keeps its value.
    expect(textOf(lines[1]!)).toContain("90·100");
  });

  test("an account's own value bold in the text colour, one from the pool dim", () => {
    const lines = leftNowLines(withSwitchAt({ 2: { week: 0.6 } }), GOLDEN_NOW, c, 200);
    const header = textOf(lines[0]!);
    expect(header).toContain(FORECAST_TEXT.switchAt);
    expect(header.indexOf(FORECAST_TEXT.switchAt)).toBeLessThan(
      header.indexOf(FORECAST_TEXT.lostHead)
    );
    expect(textOf(lines[1]!)).toContain("90·100");
    expect(textOf(lines[2]!)).toContain("90·60");
    const own = segments([lines[2]!]).find((s) => s.text.trim() === "60");
    expect(own).toEqual({ text: "60 ", color: c.text, bold: true });
    const pooled = segments([lines[2]!]).find((s) => s.text.trim() === "90");
    expect(pooled?.color).toBe(c.dim);
    expect(pooled?.bold).toBeUndefined();
  });

  test("narrowing, the THRESHOLD column goes before the UNUSED column", () => {
    const view = withSwitchAt();
    const wide = textOf(leftNowLines(view, GOLDEN_NOW, c, 200)[0]!);
    let columns = [...wide].length;
    while (textOf(leftNowLines(view, GOLDEN_NOW, c, columns)[0]!).includes("THRESHOLD")) columns--;
    const narrow = textOf(leftNowLines(view, GOLDEN_NOW, c, columns)[0]!);
    expect(narrow).toContain(FORECAST_TEXT.lostHead);
  });

  test("forecastLines draws no pool threshold line above LEFT NOW", () => {
    const lines = forecastLines({ view: withSwitchAt(), now: GOLDEN_NOW, columns: 160, c }).map(
      textOf
    );
    const at = lines.findIndex((l) => l.startsWith("ACCOUNT"));
    expect(lines[at - 1]).toBe("");
    expect(lines.join("\n")).not.toMatch(/default threshold|SWITCH AT|all accounts/u);
  });
});

describe("untilText", () => {
  test.each([
    [0, "now"],
    [-5, "now"],
    [Number.NaN, "now"],
    [59_000, "<1m"],
    [52 * 60_000, "52m"],
    [(7 * 60 + 52) * 60_000, "7h 52m"],
    [(28 * 60 + 5) * 60_000, "1d 4h"],
  ])("%p → %p", (ms, said) => {
    expect(untilText(ms)).toBe(said);
  });
});

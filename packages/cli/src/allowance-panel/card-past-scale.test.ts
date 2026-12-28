/**
 * The two sides of the NEXT SWITCH card's chart count the same thing. The predicted tokens per hour
 * (`trajectory.hourly`) follow this machine's ledger, so the past beside them is the ledger's hours
 * (`usage`), not the accounts' drops in remaining, which count every machine and book a whole
 * reading gap into one hour. Where the forecast's level comes from the windows (evidence
 * `window-only`, unit `account-fraction`), the drops are the matching past. And a card without
 * enough data for a forecast says so, instead of promising a week without a switch.
 */
import { describe, expect, test } from "bun:test";
import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
import { ALLOWANCE_DARK as c } from "./colors.js";
import { switchCardLines } from "./forecast.js";
import { profileColor } from "./row.js";
import { GOLDEN_NOW, switchChartRows, textOf, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";

const MIN = 60_000;
const H = 60 * MIN;
/** The card's width here: a column is 1.75 h right of `now` and about 1.77 h left of it. */
const COLUMNS = 120;
const ONE = profileColor(1, c);
const TWO = profileColor(2, c);
/** An account with ledger hours that the report's `accounts[]` does not list. */
const REMOVED = "cccccccccccc";

type Hours = Record<number, number>;
type ReportData = {
  /** tokens predicted per hour ahead: account 1 serves the first 3 days, account 2 the rest */
  served: Hours;
  /** the ledger's tokens, by how many hours before the report's own hour the used hour starts */
  used?: Hours;
  /** the account the ledger's hours belong to; account 1 without it */
  usedBy?: string;
  /** account 2's own ledger hours, counted the same way */
  usedByTwo?: Hours;
  /** one drop in account 1's remaining allowance, read 12 hours back unless `dropBack` says */
  drop?: number;
  dropBack?: number;
  generatedAt?: number;
};

const iso = (at: number) => new Date(at).toISOString();

function tokReport(o: ReportData): AllowanceReport {
  const report = warnReport();
  const [one, two] = report.accounts.map((a) => a.id) as [string, string];
  const at = o.generatedAt ?? GOLDEN_NOW;
  const hour = Math.floor(at / H) * H;
  const { drop = 621_538_117, dropBack = 12, usedBy = one } = o;
  report.generatedAt = iso(at);
  report.trajectory.hourly = {
    start: iso(hour),
    stepHours: 1,
    served: Array.from({ length: 144 }, (_, h) =>
      o.served[h] ? [{ accountId: h < 72 ? one : two, tokens: o.served[h] }] : []
    ),
  };
  report.trajectory.historyByAccount = [
    {
      accountId: one,
      history: [
        { at: iso(at - (dropBack + 1) * H), remaining: drop * 2, provenance: "observed" },
        { at: iso(at - dropBack * H), remaining: drop, provenance: "observed" },
      ],
    },
  ];
  report.usage = {
    ...report.usage!,
    start: iso(hour - 335 * H),
    accounts: [...new Set([one, two, usedBy])].map((accountId) => ({
      accountId,
      cu: Array.from(
        { length: 336 },
        (_, i) =>
          (accountId === usedBy ? (o.used?.[335 - i] ?? 0) : 0) +
          (accountId === two ? (o.usedByTwo?.[335 - i] ?? 0) : 0)
      ),
    })),
  };
  return report;
}

/** The card's chart rows, its axis, and every column with a bar, numbered from `now` (the past is negative). */
function chartOf(report: AllowanceReport, now = GOLDEN_NOW) {
  const lines = switchCardLines(viewOfReport(report, { vendor: "Claude" }), now, COLUMNS, c);
  const rows = switchChartRows(lines);
  const axis = lines.map(textOf).find((l) => /─{4}/u.test(l) && l.includes("now")) ?? "";
  const [top, bottom] = rows.map((l) =>
    l.flatMap((p) =>
      typeof p === "string"
        ? [...p].map((glyph) => ({ glyph, color: undefined }))
        : [...p.text].map((glyph) => ({ glyph, color: p.color }))
    )
  );
  const bars = (bottom ?? []).flatMap((cell, x) =>
    /[▁-█]/u.test(cell.glyph)
      ? [
          {
            column: x - axis.indexOf("now"),
            glyphs: `${top![x]!.glyph}${cell.glyph}`,
            color: cell.color,
          },
        ]
      : []
  );
  return { rows, axis, bars, past: bars.filter((b) => b.column < 0) };
}

/** Predicted hours far smaller than the busiest past hour, most of the week idle. */
const SPARSE: Hours = { 7: 9_413, 14: 108_721, 28: 6_100_000, 84: 9_413, 105: 108_721 };
const LEDGER: Hours = { 5: 53_370_918 };
/** The column of the ledger's hour from 5 to 4 hours back, and of the drop read 12 hours back. */
const LEDGER_COLUMN = -3;
const DROP_COLUMN = -7;

describe("tokens forecast from the ledger", () => {
  test("every served hour ahead has a bar in its account's colour, an idle one has none", () => {
    const { bars } = chartOf(tokReport({ served: SPARSE, used: LEDGER }));
    expect(bars.filter((b) => b.column >= 0).map((b) => [b.column, b.color])).toEqual([
      [4, ONE],
      [8, ONE],
      [16, ONE],
      [48, TWO],
      [60, TWO],
    ]);
  });

  test("a drop in remaining 100 times larger draws the same chart", () => {
    const rowsWith = (drop: number) =>
      chartOf(tokReport({ served: SPARSE, used: LEDGER, drop })).rows;
    expect(rowsWith(621_538_100)).toEqual(rowsWith(6_215_381));
  });

  test.each([
    { name: "an hour 5 to 4 hours back", back: 5, at: 0, later: 0, column: LEDGER_COLUMN },
    { name: "the partial current hour", back: 0, at: 35 * MIN, later: 0, column: -1 },
    // Drawn at 09:06 from a report of 08:55: the hour ended 7.1 h ago, not 7 h or 6.1 h.
    {
      name: "a report from before the last whole hour",
      back: 7,
      at: -5 * MIN,
      later: 11 * MIN,
      column: -5,
    },
  ])("the past places a ledger hour by its time: $name", ({ back, at, later, column }) => {
    const generatedAt = GOLDEN_NOW + at;
    const report = tokReport({ served: SPARSE, used: { [back]: 53_370_918 }, generatedAt });
    const { past } = chartOf(report, generatedAt + later);
    expect(past.map((b) => [b.column, b.color])).toEqual([[column, c.dim]]);
  });

  test("the past counts an account the report no longer lists", () => {
    const { past } = chartOf(tokReport({ served: SPARSE, used: LEDGER, usedBy: REMOVED }));
    expect(past.map((b) => b.column)).toEqual([LEDGER_COLUMN]);
  });

  test("two accounts that used tokens in the same hour count as their sum", () => {
    const { past } = chartOf(
      tokReport({
        served: { 14: 32_000_000 },
        used: { 5: 8_000_000 },
        usedByTwo: { 5: 16_000_000 },
      })
    );
    // 24M of the 32M peak is 12 of the 16 levels; the larger account alone would be 8.
    expect(past).toEqual([{ column: LEDGER_COLUMN, glyphs: "▄█", color: c.dim }]);
  });

  test("evidence partial takes the past from the ledger too", () => {
    const report = tokReport({ served: SPARSE, used: LEDGER });
    report.evidence = "partial";
    expect(chartOf(report).past.map((b) => b.column)).toEqual([LEDGER_COLUMN]);
  });

  test("a small past hour beside a busy one draws the lowest block, not a blank", () => {
    const { past } = chartOf(tokReport({ served: SPARSE, used: { ...LEDGER, 14: 9_413 } }));
    expect(past.map((b) => [b.column, b.glyphs])).toEqual([
      [-8, " ▁"],
      [LEDGER_COLUMN, "██"],
    ]);
  });

  test("without the ledger's hours there is no past: the axis starts at now", () => {
    const report = tokReport({ served: SPARSE });
    report.usage = undefined;
    const { past, axis } = chartOf(report);
    expect(past).toEqual([]);
    expect(axis).toMatch(/^\s*┃\s*now/u);
  });

  test("a week busier than the past: dim bars, then coloured ones up to the top row", () => {
    const { rows, axis, bars } = chartOf(
      tokReport({
        served: { 14: 72_300_275, 84: 36_150_138 },
        used: { 5: 10_460_366 },
        drop: 10_460_366,
        dropBack: 4,
      })
    );
    expect(rows).toHaveLength(2);
    expect(bars).toEqual([
      { column: LEDGER_COLUMN, glyphs: " ▂", color: c.dim },
      { column: 8, glyphs: "██", color: ONE },
      { column: 48, glyphs: " █", color: TWO },
    ]);
    expect(axis.trim()).toBe(
      "┃   ─────−12h───now───────────1d───────────2d────────────3d───────────4d────────────5d───────────6d─────────────────┃"
    );
  });
});

describe("a forecast from the windows keeps the drops in remaining as its past", () => {
  test("tokens with evidence window-only", () => {
    const report = tokReport({ served: SPARSE, used: LEDGER });
    report.evidence = "window-only";
    expect(chartOf(report).past.map((b) => b.column)).toEqual([DROP_COLUMN]);
  });

  test("account fractions", () => {
    const report = tokReport({ served: {}, used: LEDGER, drop: 0.2 });
    report.unit = "account-fraction";
    report.trajectory.hourly = undefined;
    report.trajectory.hourlyFraction = {
      start: report.generatedAt,
      stepHours: 1,
      served: [[{ accountId: report.accounts[0]!.id, accountFraction: 0.1 }]],
    };
    expect(chartOf(report).past.map((b) => b.column)).toEqual([DROP_COLUMN]);
  });
});

describe("the card without a next switch", () => {
  const NO_DATA = "not enough data to forecast yet";
  const NO_SWITCH = "no switch this week";

  type Change = {
    evidence?: AllowanceReport["evidence"];
    trajectory?: Partial<AllowanceReport["trajectory"]>;
    /** Counted in percentages: the report's pace of the pool, and when it was read. */
    percent?: boolean;
  };

  /** The golden report with no switch ahead, then `change`, drawn as one run of words. */
  function said({ evidence = "full", trajectory, percent }: Change, columns: number): string {
    const golden = warnReport();
    const report: AllowanceReport = {
      ...golden,
      evidence,
      trajectory: { ...golden.trajectory, switches: [], ...trajectory },
    };
    if (percent)
      report.burn = {
        ...golden.burn,
        pool: { week: 0.4, day: 0.4, safe: 0.8, hiddenUpTo: 0 },
        reportedTo: new Date(GOLDEN_NOW).toISOString(),
      };
    const lines = switchCardLines(
      viewOfReport(report, { vendor: "Claude" }),
      GOLDEN_NOW,
      columns,
      c
    );
    return lines.map(textOf).join(" ").replace(/\s+/gu, " ");
  }

  const tooLittle: [string, Change][] = [
    ["evidence none", { evidence: "none" }],
    ["evidence window-only", { evidence: "window-only" }],
    ["no switches in the report", { trajectory: { switches: undefined } }],
    ["an empty forecast", { trajectory: { forecast: [] } }],
  ];
  describe.each([COLUMNS, 28])("in %i columns", (columns) => {
    test.each(tooLittle)("%s: too little data", (_, change) => {
      const text = said(change, columns);
      expect(text).toContain(NO_DATA);
      expect(text).not.toContain(NO_SWITCH);
    });

    test.each(["full", "partial"] as const)("evidence %s: no switch this week", (evidence) => {
      const text = said({ evidence }, columns);
      expect(text).toContain(NO_SWITCH);
      expect(text).not.toContain(NO_DATA);
    });

    test.each(["none", "window-only"] as const)(
      "a pool counted in percentages, tokens' evidence %s: no switch this week",
      (evidence) => {
        const text = said({ evidence, percent: true }, columns);
        expect(text).toContain(NO_SWITCH);
        expect(text).not.toContain(NO_DATA);
      }
    );

    test("a pool counted in percentages with no forecast: too little data", () => {
      for (const trajectory of [{ switches: undefined }, { forecast: [] }])
        expect(said({ trajectory, percent: true }, columns)).toContain(NO_DATA);
    });
  });
});

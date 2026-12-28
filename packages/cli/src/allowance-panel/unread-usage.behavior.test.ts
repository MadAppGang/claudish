import { expect, test } from "bun:test";
import { ALLOWANCE_DARK } from "./colors.js";
import { SPEED_LABELS, forecastLines, forecastPages, gapLines, speedLines } from "./forecast.js";
import type { PaneLine } from "./lines.js";
import { GOLDEN_NOW, eightAccountView, textOf, textOfAll, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

const now = GOLDEN_NOW;
const hour = 3_600_000;
const c = ALLOWANCE_DARK;
const columns = 160;
const tag = "(this week's pace needs 2 more accounts)";
const summary = "and 16 more this week, the longest 8h 0m";
const outage = "Claude runs out in 3h 0m, and stays out for 2h 0m.";
const noReadTime = "Claude Code's usage is not read yet; the forecast returns when it is.";
type ReadView = AllowanceView & { usageReadTo?: number | null };

function baseView(): ReadView {
  return {
    ...eightAccountView(),
    vendor: "Claude",
    rate: { short: 140e6, long: 130e6, week: 110e6, safe: 100e6, weekHours: 168 },
    gaps: [
      {
        level: "warn",
        startAt: now + 3 * hour,
        endAt: now + 5 * hour,
        hours: 2,
        pGap: 0.8,
        remedy: "Run fewer requests",
        accounts: [1, 2],
      },
    ],
  };
}

function manyGaps(laterCritical: boolean): ReadView {
  const view = baseView();
  const first = view.gaps[0]!;
  return {
    ...view,
    gaps: [
      first,
      ...Array.from({ length: 16 }, (_, i) => {
        const hours = i === 15 ? 8 : 1;
        const startAt = now + (8 + 4 * i) * hour;
        return {
          ...first,
          startAt,
          endAt: startAt + hours * hour,
          hours,
          remedy: "Other remedy",
          level: laterCritical && i === 2 ? ("critical" as const) : ("warn" as const),
        };
      }),
    ],
  };
}

function summaryColors(lines: PaneLine[]) {
  const line = lines.find((parts) => textOf(parts).trim() === summary) ?? [];
  return [
    ...new Set(
      line.flatMap((part) =>
        typeof part !== "string" && part.text.trim() !== "" ? [part.color] : []
      )
    ),
  ];
}

test("seventeen gaps draw the earliest outage and one dim summary", () => {
  const lines = gapLines(manyGaps(false), now, c, columns);
  const words = lines.map(textOf);
  expect({
    outages: words.filter((line) => line.includes("runs out")),
    summaries: words.map((line) => line.trim()).filter((line) => line.startsWith("and ")),
    remedies: words.join("\n").match(/Run fewer requests|Other remedy/gu),
    colors: summaryColors(lines),
  }).toEqual({
    outages: [expect.stringContaining(outage)],
    summaries: [summary],
    remedies: ["Run fewer requests"],
    colors: [c.dim],
  });
});

test("a later critical gap gives the summary the critical colour", () => {
  const lines = gapLines(manyGaps(true), now, c, columns);
  expect(summaryColors(lines)).toEqual([c.bad]);
});

test("a single gap draws its outage and remedy without a summary", () => {
  const lines = gapLines(baseView(), now, c, columns).map(textOf);

  expect(lines.filter((line) => line.includes("runs out"))).toEqual([
    expect.stringContaining(outage),
  ]);
  expect(lines.join("\n").match(/Run fewer requests|and \d+ more this week/gu)).toEqual([
    "Run fewer requests",
  ]);
});

test.each([
  ["a bit fast", 110e6],
  ["too fast", 130e6],
] as const)("only the week row gets the accounts tag when the week is %s", (verdict, week) => {
  const view = baseView();
  view.rate.week = week;

  const lines = speedLines(view, now, columns, c).map(textOf);
  const tagged = lines.filter((line) => line.includes(tag));
  expect(tagged.map((line) => line.split(/ {2,}/u)[0])).toEqual([SPEED_LABELS.week]);
  expect(tagged[0]).toMatch(new RegExp(`\\b${verdict}\\b`));
  expect(tagged[0]?.endsWith(tag)).toBe(true);
});

test.each([
  ["slow", 50e6],
  ["fine", 100e6],
  ["absent", null],
] as const)(
  "the speed rows and overview show no accounts tag when the week is %s",
  (verdict, week) => {
    const view = baseView();
    view.rate.week = week;
    const options = { view, now, columns, c };
    const lines = speedLines(view, now, columns, c).map(textOf);
    const weekLine = lines.find((line) => line.startsWith(SPEED_LABELS.week));
    const overview = forecastPages(options).pages.find((page) => page.id === "overview");

    if (week === null) expect(weekLine).toBeUndefined();
    else expect(weekLine).toMatch(new RegExp(`\\b${verdict}\\b`));
    expect({
      rows: lines.filter((line) => line.includes("pace needs")),
      overview: [...(overview?.lines ?? []), ...(overview?.short ?? [])]
        .map(textOf)
        .filter((line) => line.includes("pace needs")),
    }).toEqual({ rows: [], overview: [] });
  }
);

const draw = (view: ReadView, at = now) => forecastLines({ view, now: at, columns, c });
const noticeLines = (view: ReadView, at = now) =>
  draw(view, at)
    .map(textOf)
    .map((line) => line.trim())
    .filter((line) => line.includes("forecast returns"));

test("an unread interval with a timestamp says when the read stopped in local time", () => {
  const readTo = new Date(2026, 11, 26, 6, 54).getTime();
  const at = readTo + 11 * 60_000;
  const view = { ...baseView(), usageReadTo: readTo };

  expect(noticeLines(view, at)).toEqual([
    "Claude Code's usage is read up to 26 Dec 06:54; the forecast returns when the rest is read.",
  ]);
});

test("an unread interval with no timestamp says that no usage is read yet", () => {
  expect(noticeLines({ ...baseView(), usageReadTo: null })).toEqual([noReadTime]);
});

test("the unread panel hides forecast terms everywhere but keeps the account table and block", () => {
  const view: ReadView = {
    ...baseView(),
    usageReadTo: null,
    blockedNow: true,
    switchBlocked: { at: now - hour, from: 1, to: 2, kind: "locked", reason: "Login busy" },
  };

  const output = textOfAll(draw(view));
  expect(output).toMatch(/ACCOUNT[^\n]*THRESHOLD/u);
  expect(output).toContain("Claude has nothing left now");
  expect(output).toContain("auto-switch is blocked: Claude Code was saving its login");
  expect(
    output.match(/tok\/h|\bslow\b|\bfine\b|a bit fast|too fast|runs out|more accounts|switch in/gu)
  ).toBeNull();
});

test("usage read exactly ten minutes ago still gives the full forecast", () => {
  const view = baseView();

  expect(draw({ ...view, usageReadTo: now - 600_000 })).toEqual(draw(view));
  expect(textOfAll(draw(view))).toContain(outage);
});

test("at ten minutes and one millisecond the forecast disappears", () => {
  expect(noticeLines({ ...baseView(), usageReadTo: now - 600_001 })).toEqual([
    expect.stringMatching(
      /^Claude Code's usage is read up to .+; the forecast returns when the rest is read\.$/u
    ),
  ]);
});

test("a report without the read field still shows the outage, speed and next switch", () => {
  const output = textOfAll(draw(baseView()));

  expect(output).toContain(outage);
  expect(output).toContain("tok/h");
  expect(output).toContain("switch in");
  expect(output).not.toContain("forecast returns");
});

test("the report's read time and explicit null reach the view", () => {
  const report = warnReport();
  const burn = (readTo: string | null) => ({ ...report.burn, readTo });
  const view = (readTo: string | null) =>
    viewOfReport({ ...report, burn: burn(readTo) }, { vendor: "Claude" }) as ReadView;

  expect([view(new Date(now).toISOString()).usageReadTo, view(null).usageReadTo]).toEqual([
    now,
    null,
  ]);
});

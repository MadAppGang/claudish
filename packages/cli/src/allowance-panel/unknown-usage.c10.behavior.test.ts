import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWANCE_DARK as c } from "./colors.js";
import { forecastLines, switchCardLines } from "./forecast.js";
import { type HistoryView, historyLines } from "./history.js";
import type { PaneLine } from "./lines.js";
import { eightAccountView, textOf } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const hour = 3_600_000;
const day = 24 * hour;
const now = Date.UTC(2026, 11, 28, 12);
const columns = 200;

function scratch(zone = "Etc/UTC") {
  const home = mkdtempSync(join(tmpdir(), "claudish-c10-panel-"));
  const overrides = {
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDISH_ACCOUNTS_DIR: mkdtempSync(join(home, "accounts-")),
    TZ: zone,
  };
  // With TZ deleted, Bun reads the machine's zone, not the UTC the test runner starts in.
  const startZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const saved = Object.keys(overrides).map(
    (key) => [key, process.env[key] ?? (key === "TZ" ? startZone : undefined)] as const
  );
  Object.assign(process.env, overrides);
  onTestFinished(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
}

function view(at = now): AllowanceView {
  return {
    ...eightAccountView(),
    vendor: "Claude",
    usageReadTo: at,
    usageSized: true,
    rate: { short: 80e6, long: 80e6, week: 80e6, safe: 100e6, weekHours: 168 },
  };
}

const span = (d: number) => {
  const from = Date.UTC(2026, 11, d);
  return { from, to: from + day };
};

function colors(line: PaneLine) {
  return [
    ...new Set(
      line.flatMap((part) =>
        typeof part === "string" || part.text.trim() === "" ? [] : [part.color]
      )
    ),
  ];
}

const ending = "; the 7-day figure leaves them out.";
const notices = [
  { days: [23], text: "No data for 23 Dec; the 7-day figure leaves it out." },
  { days: [23, 26], text: "No data for 23 Dec and 26 Dec" + ending },
  { days: [23, 24, 26], text: "No data for 23 Dec, 24 Dec and 26 Dec" + ending },
  { days: [22, 23, 24, 26, 27], text: "No data for 5 of the last 7 days" + ending },
];

for (const { days, text } of notices) {
  test(`SPEED shows the exact dim notice for ${days.length} missing local day(s)`, () => {
    scratch();
    const given = view();
    given.unknownUse = days.map(span);
    given.rate.weekHours = 168 - 24 * days.length;
    const lines = forecastLines({ view: given, now, columns, c });
    const words = lines.map((line) => textOf(line).trim());
    const week = words.findIndex((line) => line.startsWith("last 7 days"));
    expect(week).toBeGreaterThanOrEqual(0);
    expect(words.filter((line) => line.startsWith("No data for"))).toEqual([text]);
    expect(words.indexOf(text)).toBeGreaterThan(week);
    expect(colors(lines[words.indexOf(text)]!)).toEqual([c.dim]);
  });
}

test("SPEED names the local date of a missing hour on the other side of UTC midnight", () => {
  scratch("America/New_York");
  const from = Date.parse("2026-12-26T01:00:00Z");
  const given = { ...view(), unknownUse: [{ from, to: from + hour }] };
  const lines = forecastLines({ view: given, now, columns, c }).map(textOf);
  expect(lines.map((row) => row.trim()).filter((row) => row.startsWith("No data for"))).toEqual([
    "No data for 25 Dec; the 7-day figure leaves it out.",
  ]);
});

test("SPEED has no missing-day notice with known hours or an older Codex report", () => {
  scratch();
  const known = view();
  const legacy = {
    ...known,
    vendor: "Codex" as const,
    usageSized: undefined,
    usageReadTo: undefined,
  };
  for (const given of [known, legacy]) {
    const words = forecastLines({ view: given, now, columns, c }).map(textOf).join("\n");
    expect(words).toContain("last 7 days");
    expect(words).not.toContain("No data for");
  }
});

function cells(line: PaneLine) {
  return line.flatMap((part) =>
    typeof part === "string"
      ? Array.from(part, (text) => ({ text, color: undefined as string | undefined }))
      : Array.from(part.text, (text) => ({ text, color: part.color }))
  );
}

function marks(before: PaneLine, after: PaneLine) {
  const old = cells(before);
  return cells(after).flatMap(({ text, color }, i) =>
    color === c.dim && /[^\s\p{L}\p{N}]/u.test(text) && text !== old[i]?.text ? [{ text, i }] : []
  );
}

test("the hourly chart replaces known bars with a dim non-bar mark in unknown past columns", () => {
  scratch();
  const given = view();
  given.pastUse = { start: now - 168 * hour, used: Array(168).fill(80e6) };
  given.hourly = {
    start: now,
    served: Array.from({ length: 168 }, () => [{ account: 1, amount: 80e6 }]),
  };
  const known = switchCardLines(given, now, columns, c);
  const unknown = switchCardLines(
    {
      ...given,
      unknownUse: [{ from: now - 24 * hour, to: now - 4 * hour }],
    },
    now,
    columns,
    c
  );
  expect(unknown).toHaveLength(known.length);
  const changed = unknown.flatMap((line, row) =>
    marks(known[row]!, line).map(({ text, i }) => ({
      text,
      prior: cells(known[row]!)[i]?.text,
    }))
  );
  const bars = /[▁▂▃▄▅▆▇█]/u;
  expect(
    changed.filter(({ text, prior }) => prior && bars.test(prior) && !bars.test(text)).length
  ).toBeGreaterThan(0);
});

test("history marks the same hours in each account lane and active, with a matching legend", () => {
  scratch("America/New_York");
  // On the spring transition, 01:00 is followed by 03:00 local. Both hours are missing.
  const from = Date.parse("2026-03-08T06:00:00Z");
  const base: HistoryView = {
    start: Date.parse("2026-03-08T05:00:00Z"),
    end: Date.parse("2026-03-10T04:00:00Z"),
    days: 2,
    accounts: [
      { number: 1, label: "Alpha" },
      { number: 2, label: "Beta" },
    ],
    served: [
      { number: 1, tokens: 7e6, hour: from },
      { number: 2, tokens: 9e6, hour: from + hour },
      { number: 1, tokens: 5e6, hour: Date.parse("2026-03-09T04:00:00Z") },
    ],
    switches: [{ at: from - hour, to: 1, cause: "manual" }],
  };
  const known = historyLines(base, columns, c);
  const unknown = historyLines({ ...base, unknown: [{ from, to: from + 2 * hour }] }, columns, c);
  const words = unknown.map(textOf);
  const table = words.findIndex((line) => line.includes("TOKENS A DAY"));
  expect(table).toBeGreaterThan(0);
  const strips = ["active", "Alpha", "Beta"].map((label) => {
    const stripWords = words.slice(0, table);
    expect(stripWords.join("\n")).toContain(label);
    const index = stripWords.findIndex((line) => line.includes(label));
    return marks(known[index]!, unknown[index]!);
  });
  expect(strips[0]?.length).toBeGreaterThan(0);
  expect(strips[1]).toEqual(strips[0]!);
  expect(strips[2]).toEqual(strips[0]!);
  const glyph = strips[0]![0]!.text;
  const legend = words.find(
    (line) => line.includes(glyph) && /no data|unknown|not read/iu.test(line)
  );
  expect(legend).toBeDefined();
  expect(known.map(textOf).join("\n")).not.toContain("no data");
});

test("the history table prints no data for a local day with any unknown hour", () => {
  scratch("America/New_York");
  const start = Date.parse("2026-03-08T05:00:00Z");
  const next = Date.parse("2026-03-09T04:00:00Z");
  expect(next - start).toBe(23 * hour);
  const base: HistoryView = {
    start,
    end: next + day,
    days: 2,
    accounts: [{ number: 1, label: "Alpha" }],
    served: [
      { number: 1, hour: next - hour, tokens: 17e6 },
      { number: 1, hour: next, tokens: 51e6 },
    ],
    switches: [],
  };
  const draw = (h: HistoryView) => {
    const words = historyLines(h, columns, c).map(textOf);
    const title = words.findIndex((line) => line.includes("TOKENS A DAY"));
    expect(title).toBeGreaterThanOrEqual(0);
    return words.slice(title + 1).find((line) => line.includes("Alpha"));
  };
  expect(draw(base)).toMatch(/17(?:\.0)?M.*51(?:\.0)?M/u);
  const row = draw({ ...base, unknown: [{ from: next - hour, to: next }] });
  expect(row).toMatch(/no data\s+51(?:\.0)?M/u);
  expect(row).not.toMatch(/17(?:\.0)?M/u);
});

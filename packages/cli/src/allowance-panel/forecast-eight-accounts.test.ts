/**
 * The forecast panel with eight accounts labelled with long email addresses: every row that labels
 * an account carries its number chip and the start of its name, the keys sit under the sections
 * they explain in aligned grids, and the active row alone carries its tint.
 */
import { describe, expect, test } from "bun:test";
import { withSwitchAtScale } from "../auth/accounts/switch-at-view.js";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT, tint } from "./colors.js";
import {
  FORECAST_TEXT,
  LABEL_CELLS,
  accountsNeededTag,
  activeRowColor,
  forecastLines,
  forecastPages,
} from "./forecast.js";
import type { PaneLine, PaneSegment } from "./lines.js";
import { SPEED_SLOW_SHARE } from "./row.js";
import { EIGHT_LABELS, GOLDEN_NOW, eightAccountView, textOf, widthOf } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const c = ALLOWANCE_DARK;

function panel(columns: number, colors = c): PaneLine[] {
  return forecastLines({
    view: withSwitchAtScale(eightAccountView()),
    now: GOLDEN_NOW,
    columns,
    c: colors,
  });
}

/** Each segment of a line with the cell it starts at. */
function placed(line: PaneLine): { at: number; part: PaneSegment }[] {
  let at = 0;
  const out: { at: number; part: PaneSegment }[] = [];
  for (const p of line) {
    const part = typeof p === "string" ? { text: p } : p;
    out.push({ at, part });
    at += [...part.text].length;
  }
  return out;
}

const isChip = (p: PaneSegment) => p.backgroundColor !== undefined && /^ \d+ $/u.test(p.text);
const chipNumber = (line: PaneLine) => {
  const first = line.find((p) => typeof p !== "string" && isChip(p));
  return first && typeof first !== "string" ? Number(first.text.trim()) : null;
};

/** Index of the first line whose text starts with `start`. */
const lineAt = (lines: PaneLine[], start: string) =>
  lines.findIndex((l) => textOf(l).startsWith(start));

/** The section a line belongs to: lines up to the next blank line. */
function sectionOf(lines: PaneLine[], from: number): PaneLine[] {
  const out: PaneLine[] = [];
  for (let i = from; i < lines.length && textOf(lines[i]!).trim() !== ""; i++) out.push(lines[i]!);
  return out;
}

describe.each([120, 160])("eight email-labelled accounts at %i columns", (columns) => {
  const lines = panel(columns);
  const left = lineAt(lines, "ACCOUNT");
  const rows = lines.slice(left + 1, left + 9);

  test("no line is wider than the panel", () => {
    for (const line of lines) expect(widthOf(line)).toBeLessThanOrEqual(columns);
  });

  test("every LEFT NOW row carries its chip number and the start of its name", () => {
    expect(rows).toHaveLength(8);
    rows.forEach((row, i) => {
      expect(chipNumber(row)).toBe(i + 1);
      expect(textOf(row)).toContain(EIGHT_LABELS[i]!.slice(0, 8));
    });
  });

  test("each gauge carries the share left inside it, then the compact refill time", () => {
    const text = rows.map(textOf);
    // the real share left: 55 % used, 45 % left, whatever the switch-at
    expect(text[0]).toContain("  45%    ↻2h52m");
    expect(text[0]).toContain("  70%    ↻4d0h");
    // nothing used: a full gauge with 100% inside, then the refill time; no word `full` or `left`
    expect(text[1]).toContain("  100%   ↻5h0m");
    expect(text[1]).toContain("  100%   ↻6d0h");
    // no 5-hour window open: dimmed cells with ∞, no time; its week as any other
    expect(text[2]).toContain("   ∞    ");
    expect(text[2]).toContain("  40%    ↻3d5h");
    expect(text[6]).toContain("   0%    ↻47m");
    for (const t of text) expect(t).not.toMatch(/ left|full|↻ /u);
  });

  test("a login that needs renewing says log in again; an unread account says no reading", () => {
    expect(textOf(rows[3]!)).toContain(FORECAST_TEXT.logInAgain);
    expect(textOf(rows[5]!)).toContain(FORECAST_TEXT.logInAgain);
    expect(textOf(rows[4]!)).toContain(FORECAST_TEXT.noReading);
    expect(textOf(rows[4]!)).not.toContain(FORECAST_TEXT.logInAgain);
    const mark = placed(rows[3]!).find((p) => p.part.text === FORECAST_TEXT.logInAgain)?.part;
    expect(mark?.color).toBe(c.bad);
  });

  test("no two of the eight rows' chips share a colour", () => {
    const colours = rows.map(
      (row) =>
        row.find((p): p is PaneSegment => typeof p !== "string" && isChip(p))?.backgroundColor
    );
    expect(new Set(colours).size).toBe(8);
  });

  test("every relay row starts with its own chip number; log in again is marked there too", () => {
    const relay = lines.filter((l) => /^ \d+ /u.test(textOf(l)) && textOf(l).includes("┃"));
    expect(relay.map(chipNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(textOf(relay[3]!)).toContain(FORECAST_TEXT.logInAgain);
    expect(textOf(relay[5]!)).toContain(FORECAST_TEXT.logInAgain);
    expect(textOf(relay[4]!)).not.toContain(FORECAST_TEXT.logInAgain);
  });

  test("history for the last hour only: no-data cells before it, the recorded cell as before", () => {
    const row = lines.find((l) => /^ 1 /u.test(textOf(l)) && textOf(l).includes("┃"))!;
    const now = placed(row).find((p) => p.part.text === "┃")!;
    const past = placed(row).filter((p) => p.at >= 15 && p.at < now.at);
    // Cells before history begins are no data; from there on, recorded use or idle as before. With
    // cells of an hour or more the last hour may fall in the now cell itself.
    expect(past.map((p) => p.part.text).join("")).toMatch(/^░+[█·]*$/u);
    for (const p of past.filter((q) => q.part.text === "░"))
      expect(p.part).toEqual({ text: "░", color: c.track, backgroundColor: activeRowColor(1, c) });
    // An account with history before the strip begins has no no-data cell at all.
    const full = forecastLines({
      view: {
        ...eightAccountView(),
        history: [
          {
            account: 2,
            points: [
              { at: GOLDEN_NOW - 10 * 24 * 3_600_000, remaining: 1, observed: true },
              { at: GOLDEN_NOW - 60_000, remaining: 0.9, observed: true },
            ],
          },
        ],
      },
      now: GOLDEN_NOW,
      columns,
      c,
    }).find((l) => /^ 2 /u.test(textOf(l)) && textOf(l).includes("┃"))!;
    const fullNow = placed(full).find((p) => p.part.text === "┃")!;
    const fullPast = placed(full).filter((p) => p.at >= 15 && p.at < fullNow.at);
    expect(fullPast.some((p) => p.part.text === "░")).toBe(false);
  });

  test("each key sits within the section it explains", () => {
    const relayStart = lineAt(lines, "active");
    const strip = sectionOf(lines, relayStart);
    // The strip's key: the block after the one blank line under the strip.
    const relay = sectionOf(lines, relayStart + strip.length + 1).map(textOf);
    expect(relay[0]!.startsWith(FORECAST_TEXT.legendHead)).toBe(true);
    expect(relay.some((t) => t.includes("predicted") && t.includes("no data"))).toBe(true);
    expect(relay.some((t) => t.includes("weekly refill"))).toBe(true);
    // LEFT NOW's `↻` explains itself: no key under it, nor anywhere.
    const leftNow = sectionOf(lines, left).map(textOf);
    expect(leftNow.join("\n")).not.toContain("refills in");
    const all = lines.map(textOf).join("\n");
    expect(all).not.toContain("refills in");
    expect(all.split("no data").length).toBe(2);
  });

  test("a switch near now has no switch chart key", () => {
    const at = GOLDEN_NOW + 3_600_000;
    const view: AllowanceView = {
      ...eightAccountView(),
      history: null,
      switches: [{ account: 2, at, soonest: GOLDEN_NOW, latest: at + 3_600_000 }],
      takeovers: [{ account: 2, at }],
    };
    const output = forecastLines({ view, now: GOLDEN_NOW, columns, c }).map(textOf).join("\n");
    expect(output).toContain("NEXT SWITCH");
    expect(output.includes("soonest · switch · latest")).toBe(false);
  });

  test("the account key's chips line up per grid column", () => {
    const keyLines = lines.filter(
      (l) =>
        textOf(l).startsWith("  ") &&
        placed(l).some((p) => isChip(p.part)) &&
        !textOf(l).includes("┃")
    );
    const grid = keyLines.filter(
      (l) => !rows.includes(l) && placed(l)[1] && isChip(placed(l)[1]!.part)
    );
    expect(grid.length).toBeGreaterThanOrEqual(2);
    const offsets = grid.map((l) =>
      placed(l)
        .filter((p) => isChip(p.part))
        .map((p) => p.at)
    );
    for (const o of offsets.slice(1)) expect(o).toEqual(offsets[0]!.slice(0, o.length));
    const numbers = grid.flatMap((l) =>
      placed(l)
        .filter((p) => isChip(p.part))
        .map((p) => Number(p.part.text))
    );
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("the relay strip's symbol key starts at the strip's first cell on every line", () => {
    const relayStart = lineAt(lines, "active");
    const strip = sectionOf(lines, relayStart);
    const key = sectionOf(lines, relayStart + strip.length + 1);
    expect(key.length).toBeGreaterThanOrEqual(1);
    const texts = [
      "predicted",
      "no data",
      "nothing left",
      "weekly refill",
      "5-hour refill",
      "will switch, likely between",
    ];
    const first = (l: PaneLine) =>
      placed(l).find((p) => p.part.text.trim() !== "" && p.part.text !== FORECAST_TEXT.legendHead)!;
    // The first sample of every key line sits at the strip's first cell, after the label column.
    for (const l of key) expect(first(l).at).toBe(LABEL_CELLS);
    const said = key.flatMap((l) => placed(l).filter((p) => texts.includes(p.part.text)));
    expect(said.map((p) => p.part.text)).toEqual(texts);
  });

  test("the next line: chips joined by arrows that carry the time, on one line", () => {
    const next = lines.filter((l) => textOf(l).startsWith("next"));
    expect(next).toHaveLength(1);
    // Each leg its own time: 1h 18m to the first takeover, then 1h 0m on account 2.
    expect(textOf(next[0]!)).toMatch(/^next +1 {2}━━ 1h 18m ━━▶ {2}2 {2}━━ 1h 0m ━━▶ {2}3 /u);
    expect(textOf(next[0]!)).not.toMatch(/ in |@/u);
  });

  test("the active account's rows alone carry its tint, chips keeping their own colour", () => {
    for (const colors of [ALLOWANCE_DARK, ALLOWANCE_LIGHT]) {
      const all = panel(columns, colors);
      const tint = activeRowColor(1, colors);
      const tinted = all.filter((l) =>
        l.some((p) => typeof p !== "string" && p.backgroundColor === tint)
      );
      // LEFT NOW's row and the relay strip's lane
      expect(tinted).toHaveLength(2);
      for (const line of tinted) {
        expect(chipNumber(line)).toBe(1);
        // Every cell has a background: the tint, or its own (a chip, a gauge cell, a tag).
        for (const p of line) {
          expect(typeof p).not.toBe("string");
          expect((p as PaneSegment).backgroundColor).toBeDefined();
        }
      }
    }
  });
});

describe("how many accounts to add", () => {
  /** The week's rate over the safe pace of 246k: the tag is drawn. */
  const withNeeded = (
    accountsNeeded: AllowanceView["accountsNeeded"],
    week: number | null = 300_000
  ) => {
    const view = eightAccountView();
    return { ...view, accountsNeeded, rate: { ...view.rate, week } };
  };
  const speedRows = (lines: PaneLine[]) =>
    lines.filter((l) => /^last (2 hours|day|7 days)/u.test(textOf(l)));

  test("add >= 1: a tag at the end of the week row, warn, the number bold", () => {
    const lines = forecastLines({
      view: withNeeded({ add: 2, at: "week", pace: "short" }),
      now: GOLDEN_NOW,
      columns: 160,
      c,
    });
    const [first, second, week] = speedRows(lines);
    expect(textOf(week!)).toMatch(/too fast {2}\(this week's pace needs 2 more accounts\)$/u);
    expect(textOf(first!)).not.toContain("accounts");
    expect(textOf(second!)).not.toContain("accounts");
    expect(week!.find((p) => typeof p !== "string" && p.text === "2")).toEqual({
      text: "2",
      color: c.warn,
      bold: true,
    });
    expect(
      textOf(accountsNeededTag(withNeeded({ add: 1, at: "5h", pace: "long" }), c) as PaneLine)
    ).toBe("(the 5-hour pace needs 1 more account)");
    expect(
      textOf(accountsNeededTag(withNeeded({ add: 37, at: "week", pace: "short" }), c) as PaneLine)
    ).toBe("(this week's pace needs 20 or more accounts)");
  });

  test("no SPEED sentence and no add-accounts line any more", () => {
    const text = forecastLines({
      view: withNeeded({ add: 2, at: "week", pace: "long" }),
      now: GOLDEN_NOW,
      columns: 160,
      c,
    })
      .map(textOf)
      .join("\n");
    expect(text).not.toMatch(/safe pace\.|At this speed|keep (this week's|the 5-hour) pace/u);
  });

  test("add = 0 or null: no tag", () => {
    expect(accountsNeededTag(withNeeded({ add: 0, at: "week", pace: "short" }), c)).toEqual([]);
    expect(accountsNeededTag(withNeeded(null), c)).toEqual([]);
    const lines = forecastLines({ view: withNeeded(null), now: GOLDEN_NOW, columns: 160, c });
    expect(lines.map(textOf).join("\n")).not.toMatch(/pace needs/u);
  });

  test("no tag, on the speed rows or the overview, without a week's rate over the safe pace", () => {
    const need = { add: 2, at: "week", pace: "short" } as const;
    for (const week of [null, 100_000, 240_000]) {
      const view = withNeeded(need, week);
      const input = { view, now: GOLDEN_NOW, columns: 160, c };
      expect(forecastLines(input).map(textOf).join("\n")).not.toContain("pace needs");
      for (const page of forecastPages(input).pages)
        expect([...page.lines, ...(page.short ?? [])].map(textOf).join("\n")).not.toContain(
          "pace needs"
        );
    }
    const unsafe = withNeeded(need);
    unsafe.rate = { ...unsafe.rate, safe: null };
    expect(
      forecastLines({ view: unsafe, now: GOLDEN_NOW, columns: 160, c }).map(textOf).join("\n")
    ).not.toContain("pace needs");
  });

  test("the overview page carries the same tag", () => {
    const { pages } = forecastPages({
      view: withNeeded({ add: 3, at: "week", pace: "short" }),
      now: GOLDEN_NOW,
      columns: 120,
      c,
    });
    const overview = pages.find((p) => p.id === "overview")!;
    for (const lines of [overview.lines, overview.short!])
      expect(lines.map(textOf).join("\n")).toContain("(this week's pace needs 3 more accounts)");
  });

  test("the speed bar: blue well under the safe pace, green to it, amber, then red; unlit cells too", () => {
    const lines = forecastLines({ view: eightAccountView(), now: GOLDEN_NOW, columns: 160, c });
    const bar = speedRows(lines)[0]!.filter(
      (p): p is PaneSegment => typeof p !== "string" && (p.text === "█" || p.text === "░")
    );
    const zone = (p: PaneSegment) =>
      [c.slow, c.ok, c.warn, c.bad].find(
        (z) => p.color === z || p.color === tint(z, c, c.tintGauge)
      );
    const zones = bar.map(zone);
    expect(zones.every((z) => z !== undefined)).toBe(true);
    // in order: slow, then ok, warn, bad; the slow zone ends at SPEED_SLOW_SHARE of the safe pace
    const firstOk = zones.indexOf(c.ok);
    expect(zones.slice(0, firstOk).every((z) => z === c.slow)).toBe(true);
    expect(firstOk / bar.length).toBeCloseTo(SPEED_SLOW_SHARE / 1.5, 1);
    expect(zones.lastIndexOf(c.slow)).toBeLessThan(zones.indexOf(c.warn));
    expect(c.profiles).not.toContain(c.slow);
  });
});

test("accountKey: false leaves the account key out; the account list names every account", () => {
  const lines = forecastLines({
    view: eightAccountView(),
    now: GOLDEN_NOW,
    columns: 160,
    c,
    accountKey: false,
  });
  expect(lines.some((l) => /^ {3}1 {2}work@/u.test(textOf(l)))).toBe(false);
  const mod = forecastLines({ view: eightAccountView(), now: GOLDEN_NOW, columns: 160, c });
  expect(mod.some((l) => /^ {3}1 {2}work@/u.test(textOf(l)))).toBe(true);
});

test("too narrow for the tag beside the speed row: the row leaves it out, the overview keeps it", () => {
  const base = eightAccountView();
  const view = { ...base, rate: { ...base.rate, week: 300_000 } };
  const lines = forecastLines({ view, now: GOLDEN_NOW, columns: 60, c });
  const week = lines.find((l) => /^last 7 days/u.test(textOf(l)))!;
  expect(widthOf(week)).toBeLessThanOrEqual(60);
  expect(textOf(week)).not.toContain("pace needs");
  const { pages } = forecastPages({ view, now: GOLDEN_NOW, columns: 60, c });
  const overview = pages.find((p) => p.id === "overview")!;
  expect(overview.lines.map(textOf).join("\n")).toContain(
    "(this week's pace needs 2 more accounts)"
  );
});

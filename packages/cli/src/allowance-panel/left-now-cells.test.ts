/**
 * LEFT NOW's cells as Jack asked for them: the share left drawn inside the 5H/7D gauge, `∞` for a
 * 5-hour window not open yet, compact refill times, THRESHOLD `90·80`, LOST `−12% ↻4d0h` (a dim
 * `–` at nothing), columns as wide as their widest cell; and the relay strip and the NEXT SWITCH
 * card using the panel's width.
 */
import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT, tint } from "./colors.js";
import {
  CARD_MAX,
  NO_WINDOW_MARK,
  RELAY_DAYS,
  compactUntil,
  forecastLines,
  leftNowLines,
  relayLines,
  switchCardLines,
  switcherLines,
  weekUntil,
  windowGauge,
} from "./forecast.js";
import type { PaneLine } from "./lines.js";
import { allowanceRow } from "./row.js";
import { GOLDEN_NOW, eightAccountView, textOf, widthOf } from "./test-views.js";
import type { AllowanceWindow } from "./view.js";

const window = (usedFraction: number): AllowanceWindow => ({
  span: "week",
  usedFraction,
  resetAt: GOLDEN_NOW + 3_600_000,
  observed: true,
});

// The ink on the meter's green: chip ink, or the text colour where chip ink does not read on it.
describe.each([
  ["dark", ALLOWANCE_DARK, ALLOWANCE_DARK.chipInk],
  ["light", ALLOWANCE_LIGHT, ALLOWANCE_LIGHT.text],
] as const)("the 5H/7D gauge (%s)", (_name, c, inkOnGreen) => {
  test.each([
    [0.08, "  92%   ", 7],
    [0.97, "   3%   ", 0],
    [0, "  100%  ", 8],
  ])("used %p draws %p with %p lit cells", (used, said, lit) => {
    const cells = windowGauge(window(used), c);
    expect(cells).toHaveLength(8);
    expect(cells.map((s) => s.text).join("")).toBe(said);
    cells.forEach((cell, i) => {
      if (i < lit) {
        // a lit cell: the meter's colour behind, the ink that reads on it in front, bold
        expect([c.ok, c.warn, c.bad]).toContain(cell.backgroundColor!);
        expect(cell.color).toBe(inkOnGreen);
        expect(cell.bold).toBe(true);
      } else {
        // an unlit cell: the track behind, the text colour in front
        expect(cell.backgroundColor).toBe(c.track);
        expect(cell.color).toBe(c.text);
      }
    });
  });

  test("no window open: dimmed track cells, ∞ in the dim colour, nothing green", () => {
    const cells = windowGauge(undefined, c);
    expect(cells.map((s) => s.text).join("")).toBe(`   ${NO_WINDOW_MARK}    `);
    for (const cell of cells) {
      expect(cell.backgroundColor).toBe(tint(c.track, c, c.tintNoWindow));
      expect(cell.color).toBe(c.dim);
    }
    expect(cells.some((s) => s.backgroundColor === c.ok)).toBe(false);
  });
});

test("durations in LEFT NOW are compact: no spaces", () => {
  expect(compactUntil(4 * 86_400_000 + 15 * 3_600_000)).toBe("4d15h");
  expect(compactUntil(2 * 3_600_000 + 52 * 60_000)).toBe("2h52m");
  expect(compactUntil(47 * 60_000)).toBe("47m");
});

test("a week refill always reads in days and hours, so the column compares day to day", () => {
  expect(weekUntil(4 * 86_400_000 + 4 * 3_600_000)).toBe("4d4h");
  expect(weekUntil(9 * 3_600_000 + 8 * 60_000)).toBe("0d9h");
  expect(weekUntil(13 * 3_600_000 + 8 * 60_000)).toBe("0d13h");
  expect(weekUntil(47 * 60_000)).toBe("0d<1h");
  expect(weekUntil(0)).toBe("now");
});

test("the 7D column's refill under a day starts with 0d", () => {
  const view = eightAccountView();
  const soon = GOLDEN_NOW + 9 * 3_600_000 + 8 * 60_000;
  const first = view.accounts[0];
  if (first === undefined) throw new Error("no account");
  const accounts = [
    {
      ...first,
      windows: first.windows.map((w) => (w.span === "week" ? { ...w, resetAt: soon } : w)),
    },
    ...view.accounts.slice(1),
  ];
  const text = leftNowLines({ ...view, accounts }, GOLDEN_NOW, ALLOWANCE_DARK, 160)
    .map(textOf)
    .join("\n");
  expect(text).toContain("↻0d9h");
  expect(text).not.toMatch(/↻9h8m/u);
});

describe("LEFT NOW's columns", () => {
  const c = ALLOWANCE_DARK;
  const lines = leftNowLines(eightAccountView(), GOLDEN_NOW, c, 160);
  const text = lines.map(textOf);

  test("headings ACCOUNT, 5H LEFT, 7D LEFT, THRESHOLD, LOST; no ↻ key", () => {
    expect(text[0]).toMatch(/^ACCOUNT +5H LEFT +7D LEFT +THRESHOLD +LOST$/u);
    expect(text.join("\n")).not.toContain("refills in");
  });

  test("THRESHOLD reads 90·100, own values bright and defaults dim", () => {
    expect(text[1]).toContain("90·100");
    expect(text[8]).toContain("90·80");
    const own = lines[8]!.find((p) => typeof p !== "string" && p.text.trim() === "80");
    expect(own).toMatchObject({ color: c.text, bold: true });
    const pooled = lines[8]!.find((p) => typeof p !== "string" && p.text.trim() === "90");
    expect(pooled).toMatchObject({ color: c.dim });
  });

  test("LOST reads −12% ↻4d0h; nothing lost is a dim –", () => {
    expect(text[1]).toMatch(/−12% ↻4d0h *$/u);
    const view = eightAccountView();
    view.accounts[0]!.lostShare = 0;
    const zero = leftNowLines(view, GOLDEN_NOW, c, 160)[1]!;
    expect(textOf(zero)).toMatch(/– *$/u);
    expect(zero.find((p) => typeof p !== "string" && p.text === "–")).toMatchObject({
      color: ALLOWANCE_DARK.dim,
    });
  });

  test("every column after the account is as wide as its widest cell plus two", () => {
    // At 160 columns as unbounded: the table keeps its natural widths and is never spread out.
    const natural = leftNowLines(eightAccountView(), GOLDEN_NOW, c);
    for (const drawn of [natural, lines]) {
      const head = textOf(drawn[0]!);
      const at = (word: string) => head.indexOf(word);
      // 5H holds `log in again` (12) and the gauges with their times; 7D's widest is `  70%    ↻4d0h`.
      const widest7d = Math.max(
        ...drawn.slice(1).map((l) => textOf(l).slice(at("7D"), at("THRESHOLD")).trimEnd().length)
      );
      expect(at("THRESHOLD") - at("7D")).toBe(widest7d + 2);
      expect(at("LOST") - at("THRESHOLD")).toBe("THRESHOLD".length + 2);
    }
    expect(lines.map(textOf)).toEqual(natural.map(textOf));
  });
});

describe("the panel's width", () => {
  const c = ALLOWANCE_DARK;
  test.each([120, 160, 200])(
    "the relay strip ends within one day of the right edge at %i",
    (columns) => {
      const lines = relayLines(eightAccountView(), GOLDEN_NOW, columns, c);
      const lane = lines.find((l) => /^ 1 /u.test(textOf(l)))!;
      expect(widthOf(lane)).toBeLessThanOrEqual(columns);
      expect(columns - widthOf(lane)).toBeLessThan(RELAY_DAYS + 1);
    }
  );

  test.each([120, 160])("the NEXT SWITCH card spans the panel at %i", (columns) => {
    const card = switchCardLines(eightAccountView(), GOLDEN_NOW, columns, c);
    const top = card.find((l) => textOf(l).includes("┏"))!;
    expect(widthOf(top)).toBe(Math.min(CARD_MAX, columns - 3) + 3);
  });

  test("a whole panel fits its columns", () => {
    for (const columns of [60, 100, 120, 160, 200]) {
      const lines: PaneLine[] = forecastLines({
        view: eightAccountView(),
        now: GOLDEN_NOW,
        columns,
        c,
      });
      for (const l of lines) expect(widthOf(l)).toBeLessThanOrEqual(columns);
    }
  });
});

describe("a 5-hour slot with no window open shows ∞, never a blank", () => {
  const c = ALLOWANCE_DARK;
  // account 2, the next account in the card, has only a 7-day window
  const onlyWeek = () => {
    const view = eightAccountView();
    view.accounts[1]!.windows = view.accounts[1]!.windows.filter((w) => w.span === "week");
    return view;
  };

  test("the NEXT SWITCH card's badge keeps the 5h slot with an ∞", () => {
    const card = switchCardLines(onlyWeek(), GOLDEN_NOW, 160, c);
    const row = card.find((l) => textOf(l).includes(" 2  5h "))!;
    expect(textOf(row)).toMatch(/ 2 {2}5h +∞ +7d /u);
    const mark = row.find((p) => typeof p !== "string" && p.text.trim() === "∞");
    // dim does not read on account 2's tint in dark, so the mark takes the text colour
    expect(mark).toMatchObject({ color: c.text });
    // the slot is as wide as account 1's 5h cell, so the 7d column stays aligned
    const one = card.find((l) => textOf(l).includes(" 1  5h "))!;
    expect(textOf(row).indexOf(" 7d ")).toBe(textOf(one).indexOf(" 7d "));
  });

  test("the NEXT SWITCH card's ∞ is dim where dim reads on the account's tint", () => {
    const view = eightAccountView();
    view.accounts[0]!.windows = view.accounts[0]!.windows.filter((w) => w.span === "week");
    const card = switchCardLines(view, GOLDEN_NOW, 160, c);
    const row = card.find((l) => textOf(l).includes(" 1  5h "))!;
    const mark = row.find((p) => typeof p !== "string" && p.text.trim() === "∞");
    expect(mark).toMatchObject({ color: c.dim });
  });

  test("the band row keeps a 5h mini meter with a dim ∞", () => {
    const view = onlyWeek();
    view.accounts[0]!.active = false;
    view.accounts[1]!.active = true;
    const row = allowanceRow(view, GOLDEN_NOW, 120, c);
    const text = row!.segments.map((s) => s.text).join("");
    expect(text).toContain("5h∞");
    expect(row!.segments.find((s) => s.text.startsWith("∞"))).toMatchObject({ color: c.dim });
  });
});

describe("who runs the switching, in the lines drawn for the mod", () => {
  const c = ALLOWANCE_DARK;
  const owned = (session: string, self = false) => ({
    ...eightAccountView(),
    switcher: { session, kind: "launch" as const, since: GOLDEN_NOW, self },
  });

  test("one dim line under the headline", () => {
    const lines = forecastLines({ view: owned("tmux main:2"), now: GOLDEN_NOW, columns: 160, c });
    const at = lines.findIndex((l) => textOf(l).includes("auto-switch run by"));
    expect(textOf(lines[at]!)).toBe("   auto-switch run by tmux main:2");
    expect(lines[at]!.every((p) => typeof p === "string" || p.color === c.dim)).toBe(true);
    // directly under the headline, before NEXT SWITCH
    expect(textOf(lines[at - 1]!)).toContain("runs out in");
    expect(lines.findIndex((l) => textOf(l).includes("NEXT SWITCH"))).toBeGreaterThan(at);
  });

  test("this session when the process owns it; nothing without an owner", () => {
    const self = forecastLines({ view: owned("x", true), now: GOLDEN_NOW, columns: 160, c });
    expect(self.map(textOf)).toContain("   auto-switch run by this session");
    const none = forecastLines({
      view: { ...eightAccountView(), switcher: null },
      now: GOLDEN_NOW,
      columns: 160,
      c,
    });
    expect(none.map(textOf).join("\n")).not.toContain("run by");
  });

  test("a long session name is cut with … to fit; the screen leaves the line out", () => {
    const long = owned("a-very-long-tmux-session-name:with-a-long-window-name-too");
    const [line] = switcherLines(long, c, 40);
    expect(widthOf(line!)).toBeLessThanOrEqual(40);
    expect(textOf(line!)).toMatch(/…$/u);
    const screen = forecastLines({
      view: long,
      now: GOLDEN_NOW,
      columns: 160,
      c,
      switcherLine: false,
    });
    expect(screen.map(textOf).join("\n")).not.toContain("run by");
  });
});

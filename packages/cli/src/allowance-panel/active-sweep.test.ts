import { describe, expect, test } from "bun:test";
import {
  SWEEP_CELLS,
  isSpending,
  spendStep,
  spendSweepHead,
  sweepHead,
  sweepTintAt,
} from "./active-sweep.js";
import { ALLOWANCE_DARK } from "./colors.js";
import { currentAccount, forecastLines, loadingLines } from "./forecast.js";
import type { PaneLine, PaneSegment } from "./lines.js";
import { profileColor } from "./row.js";
import { GOLDEN_NOW, eightAccountView, textOf, warnView, widthOf } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const c = ALLOWANCE_DARK;

describe("the sweep's shape", () => {
  test("the head, then a tail fading over SWEEP_CELLS - 1 cells behind it, nothing ahead", () => {
    const head = 20;
    expect(sweepTintAt(head, head)).toBe(0);
    expect([1, 2].map((d) => sweepTintAt(head, head - d))).toEqual([0.25, 0.25]);
    expect([3, 4, 5].map((d) => sweepTintAt(head, head - d))).toEqual([0.5, 0.5, 0.5]);
    expect([6, 7].map((d) => sweepTintAt(head, head - d))).toEqual([0.68, 0.68]);
    expect(sweepTintAt(head, head - SWEEP_CELLS)).toBeNull();
    expect(sweepTintAt(head, head + 1)).toBeNull();
  });

  test("the head enters before the first cell and leaves after the last, then starts again", () => {
    const width = 30;
    expect(sweepHead(0, width)).toBe(-SWEEP_CELLS);
    expect(sweepHead(width + SWEEP_CELLS, width)).toBe(width);
    expect(sweepHead(width + 2 * SWEEP_CELLS, width)).toBe(-SWEEP_CELLS);
  });

  test("the loading skeleton's lanes are drawn from the same sweep", () => {
    const lines = loadingLines({
      accounts: [{ number: 1, label: "work" }],
      frame: 9,
      columns: 100,
      c,
      step: "reading",
    });
    const lane = lines[2]!;
    const head = lane.find(
      (p): p is PaneSegment => typeof p !== "string" && p.bold === true && p.text === "━"
    );
    expect(head?.color).toBe(profileColor(1, c));
  });
});

describe("the spend rate drives the light", () => {
  test("spendStep: faster against safe pace moves further, within its bounds; 0 while idle", () => {
    expect(spendStep(500_000, 250_000)).toBeGreaterThan(spendStep(100_000, 250_000));
    expect(spendStep(1e12, 250_000)).toBeLessThanOrEqual(4);
    expect(spendStep(1, 250_000)).toBeGreaterThan(0);
    expect(spendStep(0, 250_000)).toBe(0);
    expect(spendStep(null, 250_000)).toBe(0);
    expect(spendStep(500_000, null)).toBe(spendStep(250_000, 250_000));
    // Nothing is left at any pace: any use is as far over it as can be.
    expect(spendStep(0.2, 0)).toBe(4);
    expect(spendStep(0, 0)).toBe(0);
    expect(isSpending(0)).toBe(false);
    expect(isSpending(Number.NaN)).toBe(false);
    expect(isSpending(3)).toBe(true);
  });

  test("the head moves between frames while tokens are spent", () => {
    const at = (f: number) => spendSweepHead(f, 520_000, 246_000, 400);
    expect(at(0)).not.toBeNull();
    expect(at(1)).not.toBe(at(0));
    expect(at(10)).not.toBe(at(5));
  });

  test("idle: no head at all", () => {
    expect(spendSweepHead(7, 0, 246_000, 400)).toBeNull();
    expect(spendSweepHead(7, null, 246_000, 400)).toBeNull();
  });

  test("a faster rate moves the head further per frame", () => {
    const moved = (rate: number) =>
      spendSweepHead(10, rate, 246_000, 1000)! - spendSweepHead(0, rate, 246_000, 1000)!;
    expect(moved(200_000)).toBeGreaterThan(0);
    expect(moved(500_000)).toBeGreaterThan(moved(200_000));
  });
});

/** The panel at `frame` (no frame: the lines drawn for the mod). */
function panel(view: AllowanceView, frame?: number, columns = 140): PaneLine[] {
  return forecastLines({
    view,
    now: GOLDEN_NOW,
    columns,
    c,
    ...(frame === undefined ? {} : { spend: { frame } }),
  });
}

/** The week chart's lane of account `n` labelled `label`: its chip, the label, the now line. */
function laneIndex(lines: readonly PaneLine[], n: number, label: string): number {
  const re = new RegExp(`^\\s*${n}\\s+${label.slice(0, 6)}\\S*\\s+\\S*┃`, "u");
  return lines.findIndex((l) => re.test(textOf(l)));
}

/** The ACCOUNT table's row of account `n`. */
function rowIndex(lines: readonly PaneLine[], n: number, label: string): number {
  const head = lines.findIndex((l) => textOf(l).trimStart().startsWith("ACCOUNT"));
  const re = new RegExp(`^\\s*${n}\\s+${label.slice(0, 6)}`, "u");
  return lines.findIndex((l, i) => i > head && re.test(textOf(l)));
}

/** Indexes of the lines that differ between `a` and `b`, style included. */
function changed(a: readonly PaneLine[], b: readonly PaneLine[]): number[] {
  expect(a.length).toBe(b.length);
  return a.flatMap((l, i) => (JSON.stringify(l) === JSON.stringify(b[i]) ? [] : [i]));
}

describe("the account in use's block on the panel", () => {
  for (const [name, make] of [
    ["two accounts", warnView],
    ["eight accounts", eightAccountView],
  ] as const) {
    test(`${name}: only the in-use account's lane and ACCOUNT row change between frames`, () => {
      const view = make();
      const n = currentAccount(view, GOLDEN_NOW)!.number;
      const label = view.accounts.find((a) => a.number === n)!.label!;
      const base = panel(view, 0);
      const lane = laneIndex(base, n, label);
      const row = rowIndex(base, n, label);
      expect(lane).toBeGreaterThan(0);
      expect(row).toBeGreaterThan(lane);
      const seen = new Set<number>();
      for (let f = 1; f <= 80; f++) for (const i of changed(base, panel(view, f))) seen.add(i);
      expect([...seen].sort((x, y) => x - y)).toEqual([lane, row]);
    });
  }

  test("the lane's light draws over the real cells: data keeps its glyph, empty cells light up", () => {
    const view = warnView();
    const still = panel(view);
    const lane = laneIndex(still, 1, "work");
    const glyphs = (l: PaneLine) => [...textOf(l)];
    let lit = false;
    for (let f = 0; f <= 80; f++) {
      const moving = glyphs(panel(view, f)[lane]!);
      glyphs(still[lane]!).forEach((g, x) => {
        if (moving[x] === g) return;
        // Only an idle `·` turns into the light's `━`; every other cell keeps its glyph.
        expect(g).toBe("·");
        expect(moving[x]).toBe("━");
        lit = true;
      });
    }
    expect(lit).toBe(true);
  });

  test("the ACCOUNT row keeps its text: only colour and bold move", () => {
    const view = warnView();
    const still = panel(view);
    const row = rowIndex(still, 1, "work");
    for (let f = 0; f <= 80; f += 3) expect(textOf(panel(view, f)[row]!)).toBe(textOf(still[row]!));
  });

  /** The colour of the light's head in account 1's lane. */
  const headColour = (view: AllowanceView) => {
    for (let f = 0; f <= 120; f++) {
      const lines = panel(view, f);
      const lane = lines[laneIndex(lines, 1, "work")]!;
      const head = lane.find(
        (p): p is PaneSegment => typeof p !== "string" && p.bold === true && p.text === "━"
      );
      if (head) return head.color;
    }
    return undefined;
  };

  test("the light takes the pace verdict's colour above safe pace, the account's own at or below", () => {
    const fast = warnView();
    expect(fast.rate.short!).toBeGreaterThan(fast.rate.safe! * 1.2);
    expect(headColour(fast)).toBe(c.bad);
    const fine = warnView();
    fine.rate.short = fine.rate.safe! * 0.8;
    expect(headColour(fine)).toBe(profileColor(1, c));
  });

  test("in percent, a safe pace of 0 is over by any use; one not known leaves the light calm", () => {
    const inShares = (safe: number | null): AllowanceView => ({
      ...warnView(),
      usageReadTo: GOLDEN_NOW,
      percentReadAt: GOLDEN_NOW,
      paceShare: { day: 0.2, week: 0.41, safe, hiddenUpTo: 0 },
    });
    expect(headColour(inShares(0))).toBe(c.bad);
    expect(headColour(inShares(null))).toBe(profileColor(1, c));
    // In tokens a safe pace of 0 is one not known.
    const tokens = warnView();
    tokens.rate.safe = 0;
    expect(headColour(tokens)).toBe(profileColor(1, c));
  });

  test("idle: nothing changes between frames, and the block is drawn as without a frame", () => {
    const view = warnView();
    view.rate.short = 0;
    const still = panel(view);
    for (const f of [0, 1, 5, 17, 60]) expect(changed(still, panel(view, f))).toEqual([]);
  });

  test("without a frame (the lines drawn for the mod) nothing is lit", () => {
    for (const view of [warnView(), eightAccountView()]) {
      const lines = panel(view);
      const n = currentAccount(view, GOLDEN_NOW)!.number;
      const label = view.accounts.find((a) => a.number === n)!.label!;
      const lane = lines[laneIndex(lines, n, label)]!;
      expect(
        lane.some((p) => typeof p !== "string" && p.text.includes("━") && p.color !== c.bad)
      ).toBe(false);
      expect(changed(lines, panel(view))).toEqual([]);
    }
  });

  test("every line fits the columns on every frame", () => {
    for (const view of [warnView(), eightAccountView()])
      for (const columns of [100, 121, 140, 181])
        for (let f = 0; f <= 90; f += 5)
          for (const line of panel(view, f, columns))
            expect(widthOf(line)).toBeLessThanOrEqual(columns);
  });

  test("the light adds no legend entry: the legend is the same on every frame", () => {
    const view = eightAccountView();
    const legend = (lines: PaneLine[]) =>
      lines.map(textOf).filter((t) => t.includes("predicted") && t.includes("no data"));
    const still = legend(panel(view));
    for (let f = 0; f <= 80; f += 4) expect(legend(panel(view, f))).toEqual(still);
  });
});

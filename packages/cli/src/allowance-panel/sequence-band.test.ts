/**
 * The next line and the week chart's active band show one sequence of accounts:
 * - both read one list (the trajectory's full takeover list when claudish sends it, so a return
 *   such as 2 → 5 → 2 shows; else the per-account switches);
 * - a leg shorter than a cell still marks a cell of the band, at 1-hour and at 12-hour cells;
 * - a gap (╳) never hides an account the line lists;
 * - an account the trajectory has exhausted ahead gets the exhausted red from that time to its refill.
 */
import { describe, expect, test } from "bun:test";
import { withSwitchAtScale } from "../auth/accounts/switch-at-view.js";
import { ALLOWANCE_DARK, tint } from "./colors.js";
import { EXHAUSTED_TINTS, nextLines, relayLines } from "./forecast.js";
import { profileColor } from "./row.js";
import { GOLDEN_NOW, eightAccountView, textOf } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const H = 3_600_000;
const MIN = 60_000;
const c = ALLOWANCE_DARK;

/** The account in use, then the takeovers `[account, minutes from now]`, as switches. */
function viewWith(steps: [number, number][]): AllowanceView {
  const view = eightAccountView();
  const template = view.switches![0]!;
  view.switches = steps.map(([account, minutes]) => ({
    ...template,
    account,
    at: GOLDEN_NOW + minutes * MIN,
    soonest: GOLDEN_NOW + minutes * MIN,
    latest: GOLDEN_NOW + minutes * MIN,
  }));
  view.gaps = [];
  return view;
}

const active = (view: AllowanceView) => view.accounts.find((a) => a.active === true)!.number;

/** The next line's accounts, in order, the account in use first. */
function lineSequence(view: AllowanceView, columns = 400): number[] {
  const line = nextLines(view, GOLDEN_NOW, c, columns)[0] ?? [];
  return line.flatMap((p) => {
    if (typeof p === "string") return [];
    const m = /^ (\d+) $/u.exec(p.text);
    return m ? [Number(m[1])] : [];
  });
}

/** The active band's accounts from now on, each run of cells once (gaps and blanks skipped). */
function bandSequence(view: AllowanceView, columns: number): number[] {
  const lines = relayLines(view, GOLDEN_NOW, columns, c);
  const band = lines.find((l) => textOf(l).trimStart().startsWith("active"))!;
  const head = lines.find(
    (l) => textOf(l).includes("◀") || textOf(l).includes("▶") || textOf(l).includes("┃")
  )!;
  const nowAt = textOf(lines.find((l) => textOf(l).includes("predicted")) ?? head).indexOf("┃");
  const faded = new Map(
    view.accounts.map((a) => [tint(profileColor(a.number, c), c, c.tintFaded), a.number] as const)
  );
  const cellsAfterNow: (number | null)[] = [];
  let at = 0;
  for (const p of band) {
    const text = typeof p === "string" ? p : p.text;
    for (const ch of [...text]) {
      if (at > nowAt) {
        cellsAfterNow.push(
          typeof p !== "string" && ch === "▓" ? (faded.get(p.color ?? "") ?? null) : null
        );
      }
      at++;
    }
  }
  const out: number[] = [];
  for (const n of cellsAfterNow) if (n !== null && out[out.length - 1] !== n) out.push(n);
  return out;
}

describe("one sequence on the line and the band", () => {
  // A 25-minute leg (account 3) between two long ones.
  const steps: [number, number][] = [
    [2, 3 * 60],
    [3, 3 * 60 + 25],
    [4, 20 * 60],
  ];
  for (const [name, columns] of [
    ["1-hour cells", 200],
    ["12-hour cells", 31],
  ] as const) {
    test(`a 25-minute leg shows on both, at ${name}`, () => {
      const view = viewWith(steps);
      const expected = [active(view), 2, 3, 4];
      expect(lineSequence(view)).toEqual(expected);
      expect(bandSequence(view, columns)).toEqual(expected);
    });
  }

  test("the full takeover list, when sent, is the sequence: a return 2 → 5 → 2 shows on both", () => {
    const view = viewWith(steps);
    view.takeovers = [
      { account: 2, at: GOLDEN_NOW + 3 * H },
      { account: 5, at: GOLDEN_NOW + 11 * H },
      { account: 2, at: GOLDEN_NOW + 19 * H },
    ];
    const expected = [active(view), 2, 5, 2];
    expect(lineSequence(view)).toEqual(expected);
    expect(bandSequence(view, 200)).toEqual(expected);
  });

  test("a gap never hides an account the line lists", () => {
    const view = viewWith(steps);
    // A gap over account 3's whole leg and beyond.
    view.gaps = [
      {
        ...(eightAccountView().gaps[0] ?? ({} as AllowanceView["gaps"][number])),
        startAt: GOLDEN_NOW + 3 * H + 10 * MIN,
        endAt: GOLDEN_NOW + 8 * H,
      } as AllowanceView["gaps"][number],
    ];
    const band = bandSequence(view, 200);
    for (const n of lineSequence(view).filter((n) => n !== active(view))) {
      expect(band).toContain(n);
    }
  });
});

describe("exhausted ahead, under its own lower maximum", () => {
  test("a stop at its own 60 % maximum is at its switch-at: the strongest red", () => {
    const view = viewWith([[2, 3 * 60]]);
    view.switchAt = { pool: view.switchAt?.pool ?? {}, accounts: { 6: { week: 0.6 } } };
    view.exhausted = [
      { account: 6, from: GOLDEN_NOW + 10 * H, to: GOLDEN_NOW + 30 * H, used: 0.6 },
    ];
    const lines = relayLines(withSwitchAtScale(view), GOLDEN_NOW, 200, c);
    const lane = lines.find((l) => /^\s*6\s/u.test(textOf(l)))!;
    const reds = lane.flatMap((p) => (typeof p !== "string" && p.text === "━" ? [p.color] : []));
    expect(reds.length).toBeGreaterThan(0);
    expect(new Set(reds)).toEqual(new Set([tint(c.bad, c, EXHAUSTED_TINTS[0])]));
  });
});

describe("exhausted ahead", () => {
  test("an account the trajectory has exhausted gets the red from then to its refill", () => {
    const view = viewWith([[2, 3 * 60]]);
    view.exhausted = [{ account: 5, from: GOLDEN_NOW + 10 * H, to: GOLDEN_NOW + 40 * H, used: 1 }];
    const lines = relayLines(withSwitchAtScale(view), GOLDEN_NOW, 200, c);
    const lane = lines.find((l) => /^\s*5\s/u.test(textOf(l)))!;
    const t = textOf(lane);
    const reds = lane.flatMap((p) => (typeof p !== "string" && p.text === "━" ? [p.color] : []));
    expect(new Set(reds)).toEqual(new Set([tint(c.bad, c, EXHAUSTED_TINTS[0])]));
    // It starts some cells after now (10 h at about an hour a cell), not at now.
    const head = textOf(lines.find((l) => textOf(l).includes("predicted"))!);
    expect(t.indexOf("━") - head.indexOf("┃")).toBeGreaterThan(5);
  });
});

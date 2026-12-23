/**
 * The NEXT SWITCH card's chart, from the one simulation run (\`trajectory.hourly\`): the predicted
 * tokens per hour for the next 7 days as bars, each in the colour of the account the drawn path has
 * in use that hour, so a switch shows as a colour change; the real past use on the left as before;
 * no likelihood hill and no soonest / latest marks. And on a wide card, a big speedometer at the
 * top right: the same gauge, value and step as the small one, drawn large, which then gives way.
 */
import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK as c, tint } from "./colors.js";
import { bigSpeedometer, speedometer, switchCardLines } from "./forecast.js";
import { profileColor } from "./row.js";
import { GOLDEN_NOW, eightAccountView, switchChartRows, textOf, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

const H = 3_600_000;

/** Account 1 for 30 hours, then account 2 for 60, then nothing; a switch 30 h from now. */
function hourlyView(): AllowanceView {
  const view = eightAccountView();
  view.switches = [
    {
      account: 2,
      at: GOLDEN_NOW + 30 * H,
      soonest: GOLDEN_NOW + 20 * H,
      latest: GOLDEN_NOW + 50 * H,
    },
  ];
  view.takeovers = [{ account: 2, at: GOLDEN_NOW + 30 * H }];
  const start = Math.floor(GOLDEN_NOW / H) * H;
  view.hourly = {
    start,
    served: Array.from({ length: 168 }, (_, h) =>
      h < 30
        ? [{ account: 1, amount: 1000 + (h % 5) * 400 }]
        : h < 90
          ? [{ account: 2, amount: 2000 + (h % 7) * 300 }]
          : []
    ),
  };
  return view;
}

/** The chart's bar cells after the card's left padding, by colour. */
function barColours(lines: ReturnType<typeof switchCardLines>): string[] {
  const out: string[] = [];
  for (const l of switchChartRows(lines))
    for (const p of l)
      if (typeof p !== "string" && /[▁▂▃▄▅▆▇█]/u.test(p.text) && p.color !== undefined)
        out.push(p.color);
  return out;
}

describe("the card's hourly chart", () => {
  test("bars in account 1's colour, then account 2's: the switch is the colour change", () => {
    const lines = switchCardLines(hourlyView(), GOLDEN_NOW, 160, c);
    const colours = barColours(lines);
    const one = profileColor(1, c);
    const two = profileColor(2, c);
    expect(colours).toContain(one);
    expect(colours).toContain(two);
    // On the chart's rows, every account-1 cell comes before every account-2 cell.
    const chart = switchChartRows(lines).filter((l) =>
      l.some(
        (p) =>
          typeof p !== "string" && (p.color === one || p.color === two) && /[▁-█]/u.test(p.text)
      )
    );
    for (const row of chart) {
      const t: string[] = [];
      for (const p of row)
        if (typeof p !== "string" && /[▁-█]/u.test(p.text))
          for (const _ of [...p.text]) t.push(p.color ?? "");
      const lastOne = t.lastIndexOf(one);
      const firstTwo = t.indexOf(two);
      if (lastOne >= 0 && firstTwo >= 0) expect(lastOne).toBeLessThan(firstTwo);
    }
  });

  test("seven days on the axis; no likelihood marks, no usual", () => {
    const text = switchCardLines(hourlyView(), GOLDEN_NOW, 160, c).map(textOf).join("\n");
    expect(text).toMatch(/6d/u);
    expect(text).not.toMatch(/soonest|latest|▲|usual/u);
    expect(text).toContain("switch in");
  });

  test("bars that differ by hour: not one flat level", () => {
    const lines = switchCardLines(hourlyView(), GOLDEN_NOW, 160, c);
    const glyphs = new Set(
      switchChartRows(lines).flatMap((l) =>
        l.flatMap((p) =>
          typeof p !== "string" && p.color === profileColor(2, c)
            ? [...p.text].filter((g) => /[▁-█]/u.test(g))
            : []
        )
      )
    );
    expect(glyphs.size).toBeGreaterThan(1);
  });

  test("without history or hourly data the card draws an empty chart with day ticks", () => {
    const view = hourlyView();
    const switchWithCurve = {
      ...view.switches![0]!,
      likelihood: { start: GOLDEN_NOW + 28 * H, p: [0.25, 0.75, 1, 0.75, 0.25] },
    };
    view.switches = [switchWithCurve];
    view.history = null;
    delete view.hourly;

    const lines = switchCardLines(view, GOLDEN_NOW, 160, c);
    const text = lines.map(textOf);
    expect(text.join("\n").match(/▲|soonest|latest/gu)).toBeNull();
    const axis = text.find((line) => /─{4}/u.test(line) && line.includes("now"));
    expect(axis).toMatch(/^\s*┃\s*now/u);
    expect(axis?.match(/\d+d/gu)).toEqual(["1d", "2d", "3d", "4d", "5d", "6d"]);
    expect(switchChartRows(lines).map(textOf).join("\n")).not.toMatch(/[▁-█]/u);
  });

  test("view-of-report reads trajectory.hourly with account numbers", () => {
    const report = warnReport();
    const ids = report.accounts.map((a) => a.id);
    const start = new Date(Math.floor(Date.parse(report.generatedAt) / H) * H).toISOString();
    (report.trajectory as { hourly?: unknown }).hourly = {
      start,
      stepHours: 1,
      served: [[{ accountId: ids[1], tokens: 500 }], [], [{ accountId: "unknown", tokens: 9 }]],
    };
    const view = viewOfReport(report, { vendor: "Claude" });
    expect(view.hourly).toEqual({
      start: Date.parse(start),
      served: [[{ account: view.accounts[1]!.number, amount: 500 }], [], []],
    });
  });
});

describe("the big speedometer", () => {
  const wide = () => {
    const view = hourlyView();
    view.rate = { ...view.rate, short: 149e6, safe: 314e6 };
    return view;
  };

  test("a wide card draws it at the top right, with the rate large and safe under it", () => {
    const view = wide();
    const lines = switchCardLines(view, GOLDEN_NOW, 200, c);
    const big = bigSpeedometer(view, c);
    expect(big.length).toBeGreaterThan(2);
    const text = lines.map(textOf);
    // Its rows sit on the card's first rows after the heading, at the right.
    const first = textOf(big[0]!).trim();
    const at = text.findIndex((l) => l.includes(first));
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(6);
    expect(text.join("\n")).toContain("safe 314M");
    // The small gauge gives way: its `149M/h  safe` line is gone.
    expect(text.join("\n")).not.toContain("149M/h  safe");
  });

  test("the unit sits under the big digits, never beside them against the card's border", () => {
    const view = wide();
    const big = bigSpeedometer(view, c).map(textOf);
    // The big rows hold the gauge and the digits only: no small unit after them.
    for (const row of big.slice(0, 3)) expect(row).not.toMatch(/[A-Za-z/]/);
    expect(big[3]).toBe("149M tok/h · slow · safe 314M · last 2 hours");
    // On the card, the big speedometer keeps a margin from the right border.
    const lines = switchCardLines(view, GOLDEN_NOW, 200, c).map(textOf);
    const digits = lines.find((l) => l.includes(big[0]!.trim()))!;
    expect(digits).toMatch(/ {2}┃\s*$/);
  });

  test("a narrow card keeps the small gauge and draws no big one", () => {
    const view = wide();
    const text = switchCardLines(view, GOLDEN_NOW, 90, c).map(textOf).join("\n");
    expect(text).toContain("149M/h  safe 314M");
    expect(text).not.toContain(textOf(bigSpeedometer(view, c)[0]!).trim());
  });

  test("big and small show the same value and step", () => {
    const view = wide();
    const small = speedometer(view, c).slice(0, 9);
    const big = bigSpeedometer(view, c);
    // The gauge's bottom row: one segment per small cell, three columns wide, the same colour and
    // the same lit (bold) cells, so the step is the same.
    const cells = big[2]!.filter((p) => typeof p !== "string").slice(0, 9);
    expect(cells).toHaveLength(9);
    cells.forEach((cell, i) => {
      if (typeof cell === "string") throw new Error("a string cell");
      expect([...cell.text]).toHaveLength(3);
      expect(cell.color).toBe(small[i]!.color);
      expect(cell.bold === true).toBe(small[i]!.bold === true);
    });
    // The rate is the small gauge's value, in the same colour.
    const rate = speedometer(view, c)[10]!;
    expect(big.map(textOf).join("\n")).toContain("safe 314M · last 2 hours");
    // Beside the gauge, the rate in big digits (BIG_DIGITS glyphs), bold, in the small rate's colour.
    const beside = big[0]!.filter((p) => typeof p !== "string").slice(9);
    expect(
      beside.some(
        (p) =>
          typeof p !== "string" && p.color === rate.color && p.bold === true && p.text.trim() !== ""
      )
    ).toBe(true);
    expect(tint).toBeDefined();
  });
});

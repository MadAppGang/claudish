import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK } from "./colors.js";
import { BIG_DIGITS, bigDigits, forecastLines, roughUntil, switchCardLines } from "./forecast.js";
import { GOLDEN_NOW, eightAccountView, textOf } from "./test-views.js";

const H = 3_600_000;
const MIN = 60_000;

describe("roughUntil: the card's compact durations", () => {
  test("minutes under an hour, hours under a day, then days and hours", () => {
    expect(roughUntil(45 * MIN)).toBe("45m");
    expect(roughUntil(11 * H + 20 * MIN)).toBe("11h");
    expect(roughUntil(52 * H)).toBe("2d4h");
    expect(roughUntil(96 * H)).toBe("4d");
  });
});

describe("the NEXT SWITCH card's big digits are the time to the switch, labelled switch in", () => {
  const view = () => {
    const v = eightAccountView();
    v.switches = [
      {
        account: 2,
        at: GOLDEN_NOW + 11 * H,
        soonest: GOLDEN_NOW + 6 * H,
        latest: GOLDEN_NOW + 96 * H,
      },
    ];
    return v;
  };

  test("`11h` in big digits labelled switch in, never usual; the range beside them", () => {
    const lines = switchCardLines(view(), GOLDEN_NOW, 160, ALLOWANCE_DARK).map(textOf);
    const all = lines.join("\n");
    const one = BIG_DIGITS["1"]![0];
    expect(lines.some((l) => l.includes(`${one} ${one}`))).toBe(true);
    expect(all).toContain("switch in");
    expect(all).not.toMatch(/usual/u);
    expect(all).toContain("likely 6h – 4d");
    // The old range in big digits, `6-96`, is gone.
    for (const row of bigDigits("6-96")) expect(all).not.toContain(row);
  });

  test("where the digits do not fit, one line says switch in and the range", () => {
    const lines = switchCardLines(view(), GOLDEN_NOW, 40, ALLOWANCE_DARK).map(textOf);
    expect(lines.join(" ")).toMatch(/switch in 11h.*likely 6h – 4d/u);
    expect(lines.join(" ")).not.toMatch(/usual/u);
  });
});

describe("auto-switch off", () => {
  const view = () => {
    const v = eightAccountView();
    v.switches = [
      {
        account: 2,
        at: GOLDEN_NOW + 11 * H,
        soonest: GOLDEN_NOW + 6 * H,
        latest: GOLDEN_NOW + 96 * H,
      },
    ];
    return v;
  };

  test("the card and the one-line form say so in their heading; the numbers stay", () => {
    for (const columns of [160, 40]) {
      const off = switchCardLines(view(), GOLDEN_NOW, columns, ALLOWANCE_DARK, {
        autoSwitchOff: true,
      })
        .map(textOf)
        .join("\n");
      expect(off).toContain("NEXT SWITCH · auto-switch off");
      // The one-line form may wrap between "likely" and its range at 40 columns.
      expect(off.replace(/\s+/gu, " ")).toContain("likely 6h – 4d");
      const on = switchCardLines(view(), GOLDEN_NOW, columns, ALLOWANCE_DARK)
        .map(textOf)
        .join("\n");
      expect(on).not.toContain("auto-switch off");
    }
  });

  test("forecastLines passes it from its input", () => {
    const lines = forecastLines({
      view: view(),
      now: GOLDEN_NOW,
      columns: 160,
      c: ALLOWANCE_DARK,
      autoSwitchOff: true,
    }).map(textOf);
    expect(lines.join("\n")).toContain("NEXT SWITCH · auto-switch off");
  });
});

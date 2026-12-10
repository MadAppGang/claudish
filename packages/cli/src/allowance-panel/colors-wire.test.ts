import { describe, expect, test } from "bun:test";
import {
  ALLOWANCE_DARK,
  ALLOWANCE_LIGHT,
  CHIP_INKS,
  PROFILE_COUNT,
  chipInkFor,
  contrastRatio,
  tint,
} from "./colors.js";
import { forecastLines } from "./forecast.js";
import type { PaneLine } from "./lines.js";
import { profileColor, profileNameColor } from "./row.js";
import { GOLDEN_NOW, warnView } from "./test-views.js";
import { decodeLines, encodeLines } from "./wire.js";

describe("colors", () => {
  test("the design's values: twenty account colours per theme", () => {
    expect(ALLOWANCE_DARK.profiles).toEqual([
      "#B07CFF",
      "#80F906",
      "#F98006",
      "#06E4F9",
      "#F90657",
      "#F4D7DA",
      "#808080",
      "#F9D006",
      "#0694F9",
      "#EDF4D7",
      "#39C697",
      "#DD88AB",
      "#CDE1FE",
      "#DF20AF",
      "#FCCC9C",
      "#EC8C79",
      "#F92F06",
      "#C69739",
      "#CCB0E8",
      "#B3B3B3",
    ]);
    expect(ALLOWANCE_LIGHT.profiles).toEqual([
      "#7C3AED",
      "#8CF91F",
      "#F97A1F",
      "#1D633A",
      "#1FD5F9",
      "#701010",
      "#E29CBF",
      "#9C9116",
      "#34B288",
      "#0685E0",
      "#E00661",
      "#705010",
      "#8C8C8C",
      "#631D57",
      "#1D3A63",
      "#FBDE51",
      "#03727C",
      "#F91FE7",
      "#9F8FEF",
      "#E01806",
    ]);
    expect(ALLOWANCE_DARK.profiles).toHaveLength(PROFILE_COUNT);
    expect(ALLOWANCE_LIGHT.profiles).toHaveLength(PROFILE_COUNT);
    expect(PROFILE_COUNT).toBe(20);
    expect([ALLOWANCE_DARK.page, ALLOWANCE_LIGHT.page]).toEqual(["#16171D", "#FFFFFF"]);
    expect(ALLOWANCE_DARK.tintSegment).toEqual([0.6, 0.8]);
    expect(ALLOWANCE_LIGHT.tintSegment).toEqual([0.55, 0.84]);
  });

  test("no colour repeats; every chip's ink reads at 4.5:1 or more on its colour", () => {
    for (const c of [ALLOWANCE_DARK, ALLOWANCE_LIGHT]) {
      expect(new Set(c.profiles).size).toBe(c.profiles.length);
      for (const p of c.profiles) {
        const ink = chipInkFor(p);
        expect(CHIP_INKS as readonly string[]).toContain(ink);
        expect(contrastRatio(p, ink)).toBeGreaterThanOrEqual(4.5);
      }
    }
    // In the dark theme every colour picks the dark ink.
    for (const p of ALLOWANCE_DARK.profiles) expect(chipInkFor(p)).toBe("#0B0B12");
  });

  test("a name in its colour reads at 3:1 on the page, or is drawn in the text colour", () => {
    for (const c of [ALLOWANCE_DARK, ALLOWANCE_LIGHT]) {
      for (let n = 1; n <= PROFILE_COUNT; n++) {
        const name = profileNameColor(n, c);
        if (name === c.text) expect(contrastRatio(profileColor(n, c), c.page)).toBeLessThan(3);
        else expect(contrastRatio(name, c.page)).toBeGreaterThanOrEqual(3);
      }
    }
    // The light theme's very light yellow is drawn in the text colour on white.
    expect(profileNameColor(16, ALLOWANCE_LIGHT)).toBe(ALLOWANCE_LIGHT.text);
  });

  test("tint mixes toward the page: k=0 is the colour, k=1 the page, uppercase hex", () => {
    for (const c of [ALLOWANCE_DARK, ALLOWANCE_LIGHT]) {
      expect(tint(c.ok, c, 0)).toBe(c.ok.toUpperCase());
      expect(tint(c.ok, c, 1)).toBe(c.page);
      expect(tint(c.text, c, 0.25)).toBe(c.rule);
      expect(tint(c.ok, c, 0.5)).toMatch(/^#[0-9A-F]{6}$/);
    }
    expect(tint("#000000", ALLOWANCE_LIGHT, 0.5)).toBe("#808080");
  });
});

describe("wire", () => {
  test("decode(encode(lines)) equals the lines, a segment without a look a plain string", () => {
    const lines: PaneLine[] = [
      [
        "plain",
        { text: "red", color: "#FF0000" },
        { text: "chip", color: "#000000", backgroundColor: "#FFFFFF", bold: true },
      ],
      [{ text: "no look" }, { text: "red again", color: "#FF0000" }],
      [],
    ];
    const encoded = encodeLines(lines);
    expect(encoded.styles).toHaveLength(2);
    expect(encoded.lines[1]![0]).toBe("no look");
    expect(decodeLines(encoded)).toEqual([lines[0]!, ["no look", lines[1]![1]!], []]);
  });

  test("each distinct look is sent once, runs of one look as one, and the whole panel round-trips", () => {
    const panel = forecastLines({
      view: warnView(),
      now: GOLDEN_NOW,
      columns: 140,
      c: ALLOWANCE_DARK,
    });
    const encoded = encodeLines(panel);
    const keys = encoded.styles.map((s) => JSON.stringify([s.fg, s.bg, s.bold]));
    expect(new Set(keys).size).toBe(keys.length);
    // Neighbouring runs of one look travel as one, so compare cell by cell: each character with
    // its look, as a terminal draws it.
    const cellsOf = (lines: readonly PaneLine[]) =>
      lines.map((l) =>
        l.flatMap((p) =>
          [...(typeof p === "string" ? p : p.text)].map((ch) =>
            typeof p === "string" ? [ch] : [ch, p.color, p.backgroundColor, p.bold]
          )
        )
      );
    expect(cellsOf(decodeLines(encoded))).toEqual(cellsOf(panel));
    // and it is smaller than one entry per segment
    expect(encoded.lines.flat().length).toBeLessThan(panel.flat().length);
  });
});

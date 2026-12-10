/**
 * Labels wider than their code points (CJK: two cells a character; emoji) keep every column after
 * them aligned, in LEFT NOW, the account key grid and the selector's table: all measured in
 * display cells (`displayWidth`, `Bun.stringWidth`), as the terminal draws them.
 */
import { expect, test } from "bun:test";
import { alignColumns } from "../picker/AccountPicker.js";
import { displayWidth } from "../tui/viz/text.js";
import { ALLOWANCE_DARK } from "./colors.js";
import { FORECAST_TEXT, activeRowColor, forecastLines } from "./forecast.js";
import type { PaneLine, PaneSegment } from "./lines.js";
import { GOLDEN_NOW, eightAccountView, textOf } from "./test-views.js";

const c = ALLOWANCE_DARK;
const WIDE = ["名前テスト@例え.jp", "👍 thumbs@madappgang.com"];

function wideView() {
  const view = eightAccountView();
  view.accounts[1]!.label = WIDE[0]!;
  view.accounts[2]!.label = WIDE[1]!;
  return view;
}

/** Each segment with the display cell it starts at. */
function placed(line: PaneLine): { at: number; part: PaneSegment }[] {
  let at = 0;
  return line.map((p) => {
    const part = typeof p === "string" ? { text: p } : p;
    const out = { at, part };
    at += displayWidth(part.text);
    return out;
  });
}

const isChip = (p: PaneSegment) => p.backgroundColor !== undefined && /^ \d+ $/u.test(p.text);

test.each([120, 160])(
  "LEFT NOW's window column starts at one cell on every row (%i columns)",
  (columns) => {
    const lines = forecastLines({ view: wideView(), now: GOLDEN_NOW, columns, c });
    const head = lines.findIndex((l) => textOf(l).startsWith("ACCOUNT"));
    const rows = lines.slice(head + 1, head + 9);
    expect(textOf(rows[1]!)).toContain("名前");
    expect(textOf(rows[2]!)).toContain("👍");
    const starts = rows.map(
      (row) =>
        placed(row).find(
          (p) =>
            (p.part.backgroundColor !== undefined &&
              !isChip(p.part) &&
              p.part.backgroundColor !== activeRowColor(1, c)) ||
            p.part.text === FORECAST_TEXT.logInAgain ||
            p.part.text === FORECAST_TEXT.noReading
        )?.at
    );
    expect(new Set(starts).size).toBe(1);
    expect(starts[0]).toBeDefined();
    for (const line of lines) {
      const width = line.reduce((n, p) => n + displayWidth(typeof p === "string" ? p : p.text), 0);
      expect(width).toBeLessThanOrEqual(columns);
    }
  }
);

test.each([120, 160])(
  "the account key's chips line up in display cells (%i columns)",
  (columns) => {
    const lines = forecastLines({ view: wideView(), now: GOLDEN_NOW, columns, c });
    const grid = lines.filter((l) => {
      const p = placed(l);
      return textOf(l).startsWith("  ") && p[1] !== undefined && isChip(p[1].part);
    });
    expect(grid.length).toBeGreaterThanOrEqual(2);
    const offsets = grid.map((l) =>
      placed(l)
        .filter((p) => isChip(p.part))
        .map((p) => p.at)
    );
    for (const o of offsets.slice(1)) expect(o).toEqual(offsets[0]!.slice(0, o.length));
  }
);

test("the selector's table pads a wide cell by display cells", () => {
  const lines = alignColumns([
    [WIDE[0]!, "max", "active"],
    ["work@madappgang.com", "pro", ""],
    [WIDE[1]!, "team", "next"],
  ]);
  const second = lines.map((l) => {
    const at = l.search(/max|pro|team/u);
    return displayWidth(l.slice(0, at));
  });
  expect(new Set(second).size).toBe(1);
});

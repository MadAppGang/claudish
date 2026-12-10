import { expect, test } from "bun:test";
import type { PaneLine } from "./lines.js";
import { decodeLines, encodeLines } from "./wire.js";

test("R13: rendered lines preserve glyphs, emphasis, and backgrounds without repeating a style", () => {
  const style = { color: "#FFFFFF", backgroundColor: "#7C3AED", bold: true } as const;
  const lines: PaneLine[] = [
    ["NEXT SWITCH ", { text: " 2 ", ...style }],
    [],
    [{ text: "◆", ...style }, { text: " ↻ 1h 0m" }],
  ];
  const rendered = encodeLines(lines);
  expect(rendered.styles).toEqual([{ fg: "#FFFFFF", bg: "#7C3AED", bold: true }]);
  expect(decodeLines(rendered)).toEqual([lines[0], [], [{ text: "◆", ...style }, " ↻ 1h 0m"]]);
});

/**
 * The panel's lines as plain text: the runs' text in order, no colour or terminal escape, one
 * line of text per line, trailing spaces trimmed.
 */
import { expect, test } from "bun:test";
import { type PaneLine, lineText, linesText } from "./lines.js";

test("a line keeps its runs' text in order and drops their colours", () => {
  const line: PaneLine = [
    "ACCOUNT  ",
    { text: "5H", color: "#ff0000", bold: true },
    "  ",
    { text: "40%", color: "#00ff00", backgroundColor: "#000000" },
  ];
  expect(lineText(line)).toBe("ACCOUNT  5H  40%");
});

test("a terminal escape inside a run is stripped", () => {
  expect(lineText(["\x1b[31mred\x1b[0m", { text: " \x1b[1mbold\x1b[22m" }])).toBe("red bold");
});

test("trailing spaces are trimmed, leading ones kept", () => {
  expect(lineText(["  left", { text: "   " }, "  "])).toBe("  left");
});

test("every line is kept, an empty one as an empty line", () => {
  const lines: PaneLine[] = [["NEXT SWITCH   "], [], [{ text: "acct1", color: "#123456" }, "   "]];
  expect(linesText(lines)).toBe("NEXT SWITCH\n\nacct1");
});

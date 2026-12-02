/**
 * A badged run (the week's reset) is drawn on a background colour, read from
 * the tokens at render time, with the badge ink on top.
 */
import { expect, test } from "bun:test";
import { tokens } from "../tui/viz/tokens.js";
import { segmentBackground, segmentColor } from "./AccountPicker.js";

test("a green badge is drawn on the success token, an amber one on the warn token", () => {
  const ok = { text: " 1d 6h ", dim: false, tone: "badge-ok" as const };
  const warn = { text: " 4d ", dim: false, tone: "badge-warn" as const };
  expect(segmentBackground(ok)).toBe(tokens.success);
  expect(segmentBackground(warn)).toBe(tokens.warn);
  expect(segmentColor(ok, false)).toBe(tokens.ink);
  expect(segmentColor(warn, false)).toBe(tokens.ink);
});

test("a run with no badge has no background", () => {
  expect(segmentBackground({ text: "20%", dim: false })).toBeUndefined();
  expect(segmentBackground({ text: "active", dim: false, tone: "ok" })).toBeUndefined();
});

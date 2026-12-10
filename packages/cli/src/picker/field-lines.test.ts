import { expect, test } from "bun:test";
import { displayWidth } from "../tui/viz/text.js";
import { fieldLines } from "./field-lines.js";

test("labels dim, padded to the longest and two cells, so every value starts at one column", () => {
  const lines = fieldLines([
    ["Alias", "work"],
    ["Email", "i@madappgang.com"],
    ["Organization", "MadAppGang"],
    ["Plan", "Max 20x"],
  ]);
  expect(lines.map((l) => l.map((s) => s.text).join(""))).toEqual([
    "Alias:        work",
    "Email:        i@madappgang.com",
    "Organization: MadAppGang",
    "Plan:         Max 20x",
  ]);
  for (const [label, value] of lines) {
    expect(label!.dim).toBe(true);
    expect(value!.dim).toBe(false);
    expect(displayWidth(label!.text)).toBe("Organization: ".length);
  }
});

test("a field with no value is left out, and the labels align to the ones kept", () => {
  const lines = fieldLines([
    ["Alias", ""],
    ["Email", "a@b.c"],
    ["Organization", "  "],
    ["Plan", "Pro"],
  ]);
  expect(lines.map((l) => l.map((s) => s.text).join(""))).toEqual(["Email: a@b.c", "Plan:  Pro"]);
});

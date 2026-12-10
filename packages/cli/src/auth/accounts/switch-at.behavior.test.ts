import { expect, test } from "bun:test";
import { thresholdFor } from "./policy.js";
import { DEFAULT_SWITCH_AT } from "./types.js";

test("R10: unset Claude and Codex window slots all use 99% (1 − the reading quantum), not 90%", () => {
  expect(DEFAULT_SWITCH_AT).toBe(0.99);
  for (const slot of ["5h", "7d", "primary", "secondary"]) {
    expect(thresholdFor(slot, {})).toBe(0.99);
  }
});

test("R8 R10: only an override for the same window beats the pool's window and global settings", () => {
  const pool = { switchAt: 0.92, switchAtByWindow: { "5h": 0.78, primary: 0.6 } };
  expect(thresholdFor("5h", pool, { "5h": 0.95 })).toBe(0.95);
  expect(thresholdFor("5h", pool, { "7d": 0.4 })).toBe(0.78);
  expect(thresholdFor("7d", pool, {})).toBe(0.92);
  expect(thresholdFor("primary", pool)).toBe(0.6);
  expect(thresholdFor("secondary", { switchAtByWindow: { primary: 0.6 } })).toBe(0.99);
});

test("R8 R10: an explicit zero pool threshold is not treated as unset", () => {
  expect(thresholdFor("5h", { switchAt: 0 })).toBe(0);
  const pool = { switchAt: 0.9, switchAtByWindow: { "5h": 0 } };
  expect(thresholdFor("5h", pool)).toBe(0);
  expect(thresholdFor("5h", pool, { "5h": 1 })).toBe(1);
  expect(thresholdFor("7d", pool, { "5h": 1 })).toBe(0.9);
});

import { describe, expect, test } from "bun:test";
import { DEFAULT_SWITCH_AT, switchAtFromPercent, switchAtPercent } from "./types.js";

// 99 % is an account's full (the last whole percent is not usable), so it reads 100 everywhere,
// and a typed 100 is stored as 99 %, never as the vendor's own 100 % where requests are refused.

describe("a switch-at in percent", () => {
  test("the default 99 % reads 100", () => {
    expect(switchAtPercent(DEFAULT_SWITCH_AT)).toBe(100);
    expect(switchAtPercent(0.99)).toBe(100);
  });

  test("a lower value reads as itself", () => {
    expect(switchAtPercent(0.8)).toBe(80);
    expect(switchAtPercent(0.98)).toBe(98);
  });

  test("a typed 100 is stored as the default switch-at", () => {
    expect(switchAtFromPercent(100)).toBe(DEFAULT_SWITCH_AT);
  });

  test("a typed value below 100 is stored as its fraction", () => {
    expect(switchAtFromPercent(80)).toBe(0.8);
    expect(switchAtFromPercent(99)).toBe(0.99);
  });
});

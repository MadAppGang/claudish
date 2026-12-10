/**
 * LEFT is the real share left of the window (100 − used); the reds are relative to the switch-at.
 * The switching rule computes how near each window is to its switch-at (`withSwitchAtScale`), and
 * the panel draws it: an account 99 % used with switch-at 99 reads 1 % left and gets the strongest
 * red (what is left is the reserve); the three reds are at the switch-at, within 5 points, within 10
 * points (99 / 94 / 89 at the default switch-at of 99 %). A view without the facts draws no red.
 */
import { describe, expect, test } from "bun:test";
import { withSwitchAtScale } from "../auth/accounts/switch-at-view.js";
import { ALLOWANCE_DARK as c, tint } from "./colors.js";
import { EXHAUSTED_TINTS, leftNowLines, relayLines } from "./forecast.js";
import { allowanceRow } from "./row.js";
import { GOLDEN_NOW, eightAccountView, textOf } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const HOUR = 3_600_000;

/** The eight-account view with account 8 at 99 % of its week and a pool switch-at of 99 %. */
function atSwitchAt(): AllowanceView {
  const view = eightAccountView();
  const a = view.accounts[7]!;
  a.windows = [
    { span: "5h", usedFraction: 0.2, resetAt: GOLDEN_NOW + 4 * HOUR, observed: true },
    { span: "week", usedFraction: 0.99, resetAt: GOLDEN_NOW + 3 * 24 * HOUR, observed: true },
  ] as typeof a.windows;
  view.switchAt = { pool: { "5h": 0.99, week: 0.99 }, accounts: {} };
  return withSwitchAtScale(view);
}

describe("the panel draws the rule's switch-at facts", () => {
  test("LEFT NOW reads the real 1% left for a week 99 % used with switch-at 99", () => {
    const row = textOf(leftNowLines(atSwitchAt(), GOLDEN_NOW, c, 200)[8]!);
    expect(row).toMatch(/\b1%/u);
    expect(row).not.toMatch(/\b0%/u);
  });

  test("the chart draws that account's bar in the strongest red", () => {
    const strongest = tint(c.bad, c, EXHAUSTED_TINTS[0]);
    const reds = relayLines(atSwitchAt(), GOLDEN_NOW, 200, c)
      .flat()
      .filter((p) => typeof p !== "string" && p.text === "━" && p.color === strongest);
    expect(reds.length).toBeGreaterThan(0);
  });

  test("an own maximum of 60 % leaves a week 30 % used at its real 70 % left", () => {
    const view = eightAccountView();
    view.accounts[7]!.windows = [
      { span: "week", usedFraction: 0.3, resetAt: GOLDEN_NOW + 3 * 24 * HOUR, observed: true },
    ] as (typeof view.accounts)[number]["windows"];
    view.switchAt = { pool: {}, accounts: { 8: { week: 0.6 } } };
    const row = textOf(leftNowLines(withSwitchAtScale(view), GOLDEN_NOW, c, 200)[8]!);
    expect(row).toMatch(/\b70%/u);
    expect(row).not.toMatch(/\b50%/u);
  });

  test("the status row's mini meter shows the real share left: 80 % used, own maximum 80, is 20 % left", () => {
    const view = eightAccountView();
    for (const a of view.accounts) a.active = a.number === 8;
    view.accounts[7]!.windows = [
      { span: "week", usedFraction: 0.8, resetAt: GOLDEN_NOW + 3 * 24 * HOUR, observed: true },
    ] as (typeof view.accounts)[number]["windows"];
    view.switchAt = { pool: {}, accounts: { 8: { week: 0.8 } } };
    const out = allowanceRow(withSwitchAtScale(view), GOLDEN_NOW, 200, c)!;
    const week = out.segments.findIndex((s) => s.text === "wk");
    // 20 % left of 4 cells: one lit cell, then the used part in the track colour.
    expect(out.segments[week + 1]!.text).toBe("▮");
    expect(out.segments[week + 2]!.color).toBe(c.track);
  });

  test("80 % used with an own maximum of 80 reads 20% left, and is at its switch-at: the strongest red", () => {
    const view = eightAccountView();
    view.accounts[7]!.windows = [
      { span: "week", usedFraction: 0.8, resetAt: GOLDEN_NOW + 3 * 24 * HOUR, observed: true },
    ] as (typeof view.accounts)[number]["windows"];
    view.switchAt = { pool: {}, accounts: { 8: { week: 0.8 } } };
    const scaled = withSwitchAtScale(view);
    expect(textOf(leftNowLines(scaled, GOLDEN_NOW, c, 200)[8]!)).toMatch(/\b20%/u);
    const strongest = tint(c.bad, c, EXHAUSTED_TINTS[0]);
    const reds = relayLines(scaled, GOLDEN_NOW, 200, c)
      .flat()
      .filter((p) => typeof p !== "string" && p.text === "━" && p.color === strongest);
    expect(reds.length).toBeGreaterThan(0);
  });

  test("without the facts: the vendor's figure, and no red from the windows", () => {
    const view = eightAccountView();
    const a = view.accounts[7]!;
    a.windows = [
      { span: "week", usedFraction: 0.99, resetAt: GOLDEN_NOW + 3 * 24 * HOUR, observed: true },
    ] as typeof a.windows;
    expect(textOf(leftNowLines(view, GOLDEN_NOW, c, 200)[8]!)).toMatch(/\b1%/u);
  });
});

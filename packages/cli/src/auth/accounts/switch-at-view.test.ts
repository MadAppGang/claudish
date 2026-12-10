/**
 * The switch-at facts the switching rule hands a panel: the precedence (`thresholdFor`, and
 * `poolSwitchAtFor` for "set or not"), the share toward the switch-at, how near it is, and the
 * view filled with them (`withSwitchAtScale`) and its options (`switchAtOptionsOf`).
 */
import { describe, expect, test } from "bun:test";
import type { AllowanceView } from "../../allowance-panel/view.js";
import { poolSwitchAtFor, switchAtNearness } from "./policy.js";
import { switchAtOptionsOf, withSwitchAtScale } from "./switch-at-view.js";

describe("the rule's switch-at helpers", () => {
  test("poolSwitchAtFor: the window's value, else the pool's one value, else unset", () => {
    expect(poolSwitchAtFor("5h", { switchAt: 0.9, switchAtByWindow: { "5h": 0.8 } })).toBe(0.8);
    expect(poolSwitchAtFor("7d", { switchAt: 0.9, switchAtByWindow: { "5h": 0.8 } })).toBe(0.9);
    expect(poolSwitchAtFor("7d", {})).toBeUndefined();
  });

  test("switchAtNearness: at it, within 5 points, within 10; none further", () => {
    expect(switchAtNearness(1, 1)).toBe(0);
    expect(switchAtNearness(0.96, 1)).toBe(1);
    expect(switchAtNearness(0.91, 1)).toBe(2);
    expect(switchAtNearness(0.9, 1)).toBeNull();
    expect(switchAtNearness(0.99, 0.99)).toBe(0);
    expect(switchAtNearness(0.95, 0.99)).toBe(1);
    expect(switchAtNearness(0.9, 0.99)).toBe(2);
    expect(switchAtNearness(0.6, 0.6)).toBe(0);
    expect(switchAtNearness(0.49, 0.6)).toBeNull();
  });
});

describe("the view's switch-at facts", () => {
  test("switchAtOptionsOf: the pool's values in force and each account's own values only", () => {
    expect(
      switchAtOptionsOf({ switchAtByWindow: { "5h": 0.8 } }, [
        { id: "a", maxUsageByWindow: { "7d": 0.6 } },
        { id: "b" },
      ])
    ).toEqual({ pool: { "5h": 0.8, "7d": 0.99 }, accounts: { a: { "7d": 0.6 } } });
  });

  test("withSwitchAtScale: each window's nearness, own value first", () => {
    const view = {
      accounts: [
        {
          number: 1,
          windows: [
            { span: "5h", usedFraction: 0.99, resetAt: null, observed: true },
            { span: "week", usedFraction: 0.3, resetAt: null, observed: true },
          ],
        },
      ],
      switchAt: { pool: { "5h": 0.99, week: 0.99 }, accounts: { 1: { week: 0.6 } } },
      exhausted: [{ account: 1, from: 0, to: 1, used: 0.6 }],
    } as unknown as AllowanceView;
    const out = withSwitchAtScale(view);
    const [five, week] = out.accounts[0]!.windows;
    // The share used stays the vendor's: LEFT is the real share left.
    expect(five).toMatchObject({ usedFraction: 0.99, nearness: 0 });
    expect(week).toMatchObject({ usedFraction: 0.3 });
    expect(week!.nearness).toBeUndefined();
    // The stop names no window: the account's lower switch-at (0.6) is its scale.
    expect(out.exhausted![0]!.nearness).toBe(0);
    // The input is not changed.
    expect(view.accounts[0]!.windows[0]!.nearness).toBeUndefined();
  });

  test("no switch-at values read: the view unchanged, no red drawn on a guessed default", () => {
    const view = {
      accounts: [
        { number: 1, windows: [{ span: "5h", usedFraction: 0.95, resetAt: null, observed: true }] },
      ],
      exhausted: [{ account: 1, from: 0, to: 1, used: 0.99 }],
    } as unknown as AllowanceView;
    const out = withSwitchAtScale(view);
    expect(out).toBe(view);
    expect(out.accounts[0]!.windows[0]!.nearness).toBeUndefined();
    expect(out.exhausted![0]!.nearness).toBeUndefined();
  });

  test("pool values read with no value for a window: the rule's default switch-at there", () => {
    const view = {
      accounts: [
        { number: 1, windows: [{ span: "5h", usedFraction: 0.95, resetAt: null, observed: true }] },
      ],
      switchAt: { pool: {}, accounts: {} },
    } as unknown as AllowanceView;
    // At the default of 99 %, 0.95 is within 5 points: close.
    expect(withSwitchAtScale(view).accounts[0]!.windows[0]).toMatchObject({ nearness: 1 });
  });
});

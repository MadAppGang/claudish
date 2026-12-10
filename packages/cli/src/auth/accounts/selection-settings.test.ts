import { expect, test } from "bun:test";
import { withSelectionSettings } from "./allowance-service.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./allowance/constants.js";
import type { AllowanceConfig } from "./allowance/types.js";

const base: AllowanceConfig = {
  ...DEFAULT_ALLOWANCE_CONFIG,
  strategy: "ebr",
  thresholds: { switchAt: 0.9 },
};

test("a decision follows the pool's current switch-at and priority order, not only its strategy", () => {
  expect(withSelectionSettings(base, { strategy: "ebr", thresholds: { switchAt: 0.9 } })).toEqual({
    cfg: base,
    changed: false,
  });
  const moved = withSelectionSettings(base, { strategy: "ebr", thresholds: { switchAt: 0.8 } });
  expect(moved.changed).toBe(true);
  expect(moved.cfg.thresholds).toEqual({ switchAt: 0.8 });
  const ordered = withSelectionSettings(base, {
    strategy: "ebr",
    thresholds: { switchAt: 0.9 },
    priority: ["bbbbbbbbbbbb", "aaaaaaaaaaaa"],
  });
  expect(ordered.changed).toBe(true);
  expect(ordered.cfg.priority).toEqual(["bbbbbbbbbbbb", "aaaaaaaaaaaa"]);
  // An order cleared from the account list is dropped from the model's config too.
  const unset = withSelectionSettings(ordered.cfg, {
    strategy: "ebr",
    thresholds: { switchAt: 0.9 },
  });
  expect(unset.changed).toBe(true);
  expect(unset.cfg.priority).toBeUndefined();
});

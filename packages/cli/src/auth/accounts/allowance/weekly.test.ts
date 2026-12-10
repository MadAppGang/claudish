import { describe, expect, test } from "bun:test";
import { finishView } from "./capacity.js";
import type { AccountView, Estimate } from "./types.js";
import { weeklyAllowance } from "./weekly.js";

const NOW = Date.parse("2026-12-06T00:00:00Z");

function view(lengthMinutes: number, beta: Estimate | undefined, unread = false): AccountView {
  const key = `len:${lengthMinutes}`;
  return {
    ...finishView(
      {
        account: "aaaaaaaaaaaa",
        order: 0,
        windows: [
          {
            key,
            slot: "7d",
            lengthMinutes,
            remaining: 0.5,
            resetAt: NOW + 3_600_000,
            provenance: "observed",
            semantics: "fixed-start",
            quantum: 0.01,
            rejected: false,
          },
        ],
        beta: beta ? { [key]: beta } : {},
        kappa: {},
        externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
        observedAt: NOW,
      },
      NOW
    ),
    ...(unread ? { unread: true as const } : {}),
  };
}

describe("an account's allowance per week", () => {
  test("a weekly window: 1/β; a monthly one scaled to seven days", () => {
    const week = weeklyAllowance(view(10_080, { value: 1e-9, relSd: 0.1, quality: "calibrated" }));
    expect(week?.weekly).toBeCloseTo(1e9, 0);
    expect(week?.relSd).toBe(0.1);
    const month = weeklyAllowance(view(43_200, { value: 1e-10, relSd: 0, quality: "coarse" }));
    expect(month?.weekly).toBeCloseTo(1e10 * (10_080 / 43_200), 0);
  });

  test("a peer's size counts; an assumed size, a prior, an unread account or no β do not", () => {
    expect(
      weeklyAllowance(view(10_080, { value: 1e-9, relSd: 0, quality: "peer" }))?.weekly
    ).toBeCloseTo(1e9, 0);
    expect(weeklyAllowance(view(10_080, { value: 1e-9, relSd: 0, quality: "assumed" }))).toBeNull();
    expect(weeklyAllowance(view(10_080, { value: 1e-9, relSd: 0, quality: "prior" }))).toBeNull();
    expect(
      weeklyAllowance(view(10_080, { value: 1e-9, relSd: 0, quality: "calibrated" }, true))
    ).toBeNull();
    expect(weeklyAllowance(view(10_080, undefined))).toBeNull();
  });
});

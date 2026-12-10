import { expect, test } from "bun:test";
import { poolRemaining } from "./allowance-service.js";
import { finishView } from "./allowance/capacity.js";
import type { AccountView } from "./allowance/types.js";

const NOW = Date.parse("2026-12-05T10:00:00Z");

function view(id: string, used: number, extra: Partial<AccountView> = {}): AccountView {
  return finishView(
    {
      account: id,
      order: 0,
      windows: [
        {
          key: "7d",
          slot: "7d",
          lengthMinutes: 10080,
          remaining: 1 - used,
          resetAt: NOW + 50 * 3_600_000,
          provenance: "observed",
          semantics: "fixed-start",
          quantum: 0.01,
          rejected: false,
        },
      ],
      beta: { "7d": { value: 1e-9, relSd: 0, quality: "calibrated" } },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: NOW,
      ...extra,
    },
    NOW
  );
}

test("the pool's left and capacity stop at each switch-at mark, and skip an unread account's assumption", () => {
  const read = view("aaaaaaaaaaaa", 0.5);
  const unread = view("bbbbbbbbbbbb", 0, { unread: true });
  const r = poolRemaining([read, unread], { switchAt: 0.99 })!;
  // 1G a week: left to the 99 % mark 0.49G, capacity 0.99G; the unread account adds nothing.
  expect(r.remainingNow).toBeCloseTo(0.49e9, -3);
  expect(r.capacity).toBeCloseTo(0.99e9, -3);
});

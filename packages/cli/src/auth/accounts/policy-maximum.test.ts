import { expect, test } from "bun:test";
import { type AccountCandidate, selectAccount } from "./policy.js";

const NOW = 1_800_000_000_000;
const shared = { now: NOW, switchAt: 0.8, switchAtByWindow: { "7d": 0.9 } };

function candidate(id: string, order: number, session: number, week: number): AccountCandidate {
  return {
    ref: { provider: "native-anthropic", id, label: id },
    order,
    enabled: true,
    usage: {
      observedAt: NOW,
      windows: [
        { slot: "5h", displayId: "5h", usedFraction: session, resetAt: NOW + 60_000 },
        { slot: "7d", displayId: "7d", usedFraction: week, resetAt: NOW + 120_000 },
      ],
    },
    usageFailed: false,
    needsReauth: null,
    isActive: order === 0,
  };
}

const spare = candidate("bbbbbbbbbbbb", 1, 0.1, 0.1);

function selected(active: AccountCandidate): string {
  const result = selectAccount([active, spare], shared);
  if (result.kind !== "selected") throw new Error("expected an account to be selected");
  return result.candidate.ref.id;
}

test("REQ-8: either personal window maximum makes the sticky account switch away at equality", () => {
  for (const [session, week] of [
    [0.7, 0.59],
    [0.69, 0.6],
  ] as const) {
    const active = candidate("aaaaaaaaaaaa", 0, session, week);
    expect(selected(active)).toBe(active.ref.id);
    expect(selected({ ...active, maxUsageByWindow: { "5h": 0.7, "7d": 0.6 } })).toBe(spare.ref.id);
  }
});

test("REQ-8: a personal maximum replaces the shared threshold only for its own window", () => {
  const maxUsageByWindow = { "5h": 0.95 };
  const active = candidate("aaaaaaaaaaaa", 0, 0.8, 0.89);
  const weekAtSharedMaximum = candidate(active.ref.id, 0, 0.1, 0.9);

  expect(selected(active)).toBe(spare.ref.id);
  expect(selected({ ...active, maxUsageByWindow })).toBe(active.ref.id);
  expect(selected({ ...weekAtSharedMaximum, maxUsageByWindow })).toBe(spare.ref.id);
  expect(selected(weekAtSharedMaximum)).toBe(spare.ref.id);
  expect(selected(candidate(active.ref.id, 0, 0.1, 0.89))).toBe(active.ref.id);
});

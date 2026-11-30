import { describe, expect, test } from "bun:test";
import { type AccountCandidate, selectAccount } from "./policy.js";
import type { AccountRef, UsageSnapshot } from "./types.js";

const NOW = Date.parse("2026-09-12T12:00:00.000Z");

function ref(id: string): AccountRef {
  return { provider: "openai-codex", id, label: id };
}

function usage(
  windows: Array<{ slot: string; usedFraction: number; resetAt?: number }>
): UsageSnapshot {
  return { observedAt: NOW, windows: windows.map((w) => ({ displayId: w.slot, ...w })) };
}

function candidate(
  id: string,
  order: number,
  overrides: Partial<AccountCandidate> = {}
): AccountCandidate {
  return {
    ref: ref(id),
    order,
    enabled: true,
    usage: usage([{ slot: "primary", usedFraction: 0.1, resetAt: NOW + 60_000 }]),
    usageFailed: false,
    needsReauth: null,
    isActive: false,
    ...overrides,
  };
}

const chosen = (result: ReturnType<typeof selectAccount>) =>
  result.kind === "selected" ? [result.candidate.ref.id, result.reason] : [result.kind];
const select = (candidates: AccountCandidate[], now = NOW) =>
  selectAccount(candidates, { now, switchAt: 0.9, preferred: "home" });

describe("the preferred account (account use)", () => {
  test("is chosen while eligible, over a sticky active account", () => {
    const work = candidate("work", 0, { isActive: true });
    const home = candidate("home", 1);
    expect(chosen(select([work, home]))).toEqual(["home", "preferred"]);
  });

  test("the order picks another while it is exhausted, and it comes back after its reset", () => {
    const resetAt = NOW + 3_600_000;
    const work = candidate("work", 0);
    const home = candidate("home", 1, {
      isActive: true,
      exhaustedUntil: resetAt,
      usage: usage([{ slot: "primary", usedFraction: 1, resetAt }]),
    });
    expect(chosen(select([work, home]))).toEqual(["work", "first-under-threshold"]);
    // Past the reset the window has room again: preferred once more.
    expect(chosen(select([{ ...work, isActive: true }, home], resetAt + 1))).toEqual([
      "home",
      "preferred",
    ]);
  });

  test("over threshold, needing login or disabled, it is skipped", () => {
    const work = candidate("work", 0);
    const over = candidate("home", 1, {
      usage: usage([{ slot: "primary", usedFraction: 0.95, resetAt: NOW + 60_000 }]),
    });
    const reauth = candidate("home", 1, {
      needsReauth: { since: NOW - 1000, attempts: 3, lastReason: "invalid_grant" },
    });
    const disabled = candidate("home", 1, { enabled: false });
    for (const home of [over, reauth, disabled]) {
      expect(chosen(select([work, home]))[0]).toBe("work");
    }
  });

  test("a pin still wins; no preference, or one naming no account, keeps the old order", () => {
    const work = candidate("work", 0, { isActive: true });
    const home = candidate("home", 1);
    expect(
      chosen(selectAccount([work, home], { now: NOW, preferred: "home", pin: ref("work") }))
    ).toEqual(["work", "pinned"]);
    expect(chosen(selectAccount([work, home], { now: NOW, switchAt: 0.9 }))).toEqual([
      "work",
      "sticky",
    ]);
    expect(
      chosen(selectAccount([work, home], { now: NOW, switchAt: 0.9, preferred: "gone" }))
    ).toEqual(["work", "sticky"]);
  });

  test("a ranker never overrides an eligible preferred account", () => {
    const work = candidate("work", 0);
    const home = candidate("home", 1);
    const result = selectAccount([work, home], {
      now: NOW,
      preferred: "home",
      rank: () => ({ id: "work", reason: "ebr-switch" }),
    });
    expect(chosen(result)).toEqual(["home", "preferred"]);
  });
});

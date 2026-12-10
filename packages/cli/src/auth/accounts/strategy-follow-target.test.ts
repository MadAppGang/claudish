/**
 * Under `ebr` / `lookahead` the proxy's selection takes the strategy's ranker
 * (`pool.evaluate` passes `rank`). The screen's follow target must take the same
 * choice, and a ranker that declines (no plan yet, model not loaded) must leave
 * both on the sticky rule.
 */

import { describe, expect, test } from "bun:test";
import { type FollowCandidate, nextFollowTarget } from "./claude-follow.js";
import {
  type AccountCandidate,
  type AllowanceRank,
  type SelectOptions,
  selectAccount,
} from "./policy.js";
import type { UsageSnapshot } from "./types.js";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const H = 3_600_000;
const A = "aaaaaaaaaaaa"; // held by Claude Code, spent
const B = "bbbbbbbbbbbb";
const C = "cccccccccccc";
const ORDER = [A, B, C];
// B and C reset together; B has more left, so the rule (no ranker) takes B.
const USED: Record<string, number> = { [A]: 0.995, [B]: 0.1, [C]: 0.2 };

const usage = (used: number): UsageSnapshot => ({
  observedAt: NOW - 60_000,
  windows: [{ slot: "7d", displayId: "7d", usedFraction: used, resetAt: NOW + 50 * H }],
});

function proxyPick(rank: AllowanceRank | undefined): string | null {
  const candidates: AccountCandidate[] = ORDER.map((id, order) => ({
    ref: { provider: "native-anthropic", id, label: id },
    order,
    enabled: true,
    usage: usage(USED[id] ?? 0),
    usageFailed: false,
    isActive: id === A,
    ...(id === A ? { heldByClaudeCode: true, servableByInbound: true } : {}),
  }));
  const options: SelectOptions = { now: NOW, switchAt: 0.99, stayWhenAllOver: true };
  const r = selectAccount(candidates, rank ? { ...options, rank } : options);
  return r.kind === "selected" ? r.candidate.ref.id : null;
}

function screenPick(rank: AllowanceRank | undefined): string | null {
  const rows: FollowCandidate[] = ORDER.map((id) => ({
    id,
    holder: id === A ? "claude-code" : "claudish",
    enabled: true,
    needsReauth: false,
    usage: usage(USED[id] ?? 0),
  }));
  return nextFollowTarget(rows, A, NOW, {}, undefined, null, rank ? () => rank : undefined);
}

/** A ranker that picks `id` when it is eligible, as `choose` answers. */
const picks =
  (id: string): AllowanceRank =>
  (eligible) =>
    eligible.some((c) => c.ref.id === id) ? { id, reason: "lookahead-switch" } : null;

describe("the screen's follow target under a strategy ranker", () => {
  test("sticky (no ranker): both name the first account under its switch-at", () => {
    expect(proxyPick(undefined)).toBe(B);
    expect(screenPick(undefined)).toBe(B);
  });

  test("the ranker's choice wins in both", () => {
    expect(proxyPick(picks(C))).toBe(C);
    expect(screenPick(picks(C))).toBe(C);
  });

  test("a declining ranker leaves both on the sticky rule", () => {
    const declines: AllowanceRank = () => null;
    expect(proxyPick(declines)).toBe(B);
    expect(screenPick(declines)).toBe(B);
  });

  test("the screen never offers the held account, whatever the ranker says", () => {
    expect(screenPick(picks(A))).toBe(B);
  });
});

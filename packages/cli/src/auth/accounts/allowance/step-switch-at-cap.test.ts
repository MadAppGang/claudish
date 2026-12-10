import { describe, expect, test } from "bun:test";
import { finishView } from "./capacity.js";
import { createWorld, stepBucket } from "./step.js";
import type { AccountView } from "./types.js";

const H = 3_600_000;
const T = Date.parse("2026-12-05T10:00:00Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const WEEK = "len:10080";

/** One week window, 100M tokens, `used` of it spent. */
function account(id: string, order: number, used: number, max?: number): AccountView {
  return finishView(
    {
      account: id,
      order,
      windows: [
        {
          key: WEEK,
          slot: "7d",
          lengthMinutes: 10080,
          remaining: 1 - used,
          resetAt: T + 100 * H,
          provenance: "observed",
          semantics: "fixed-start",
          quantum: 0.01,
          rejected: false,
        },
      ],
      beta: { [WEEK]: { value: 1e-8, relSd: 0, quality: "calibrated" } },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: T,
      ...(max !== undefined ? { maxUsageByWindow: { "7d": max } } : {}),
    },
    T
  );
}

/** A first, then B, as the real rule's config order picks. */
const inOrder = (candidates: AccountView[]) =>
  [...candidates].sort((x, y) => x.order - y.order)[0]?.account ?? null;

describe("the simulator stops an account at its switch-at, not at 0 %", () => {
  test("A at 55 % with its own 0.6 maximum serves 5 % of its week, and the rest of the hour goes to B", () => {
    const world = createWorld([account(A, 0, 0.55, 0.6), account(B, 1, 0.1)], T);
    const out = stepBucket(world, 0, 30_000_000, inOrder, { SHORT_WINDOW_MAX_MIN: 360 });
    const by = Object.fromEntries(out.servedBy.map((s) => [s.account, s.cu]));
    expect(by[A]).toBeCloseTo(5_000_000, -3);
    expect(by[B]).toBeCloseTo(25_000_000, -3);
    expect(out.served).toBeCloseTo(30_000_000, -3);
    expect(world.views.find((v) => v.account === A)!.windows[0]!.remaining).toBeCloseTo(0.4, 6);
  });

  test("with no account under its switch-at, the one in use keeps serving to its limit", () => {
    const world = createWorld([account(A, 0, 0.55, 0.6), account(B, 1, 0.95, 0.9)], T);
    const out = stepBucket(world, 0, 30_000_000, inOrder, { SHORT_WINDOW_MAX_MIN: 360 });
    const by = Object.fromEntries(out.servedBy.map((s) => [s.account, s.cu]));
    // A to its 0.6 first, then, B being over its own 0.9, A goes on to its limit: 45M in all.
    expect((by[A] ?? 0) + 0).toBeCloseTo(30_000_000, -3);
    expect(by[B] ?? 0).toBe(0);
  });
});

describe("the switch-at mark is the account's full: what is lost at a refill", () => {
  const cfg = {
    SHORT_WINDOW_MAX_MIN: 360,
    provider: "anthropic" as const,
    thresholds: { switchAt: 0.99 },
  };
  /** A refills within the first hour, with `used` of its week spent. */
  const refilling = (used: number, max?: number) => {
    const view = account(A, 0, used, max);
    view.windows[0]!.resetAt = T + 30 * 60_000;
    return createWorld([view], T + H);
  };

  test("an account stopped at 99 % loses nothing", () => {
    const world = refilling(0.99);
    stepBucket(world, 0, 0, inOrder, cfg);
    expect(world.leftoverAtReset[A]).toBeCloseTo(0, 9);
    expect(world.waste).toBeCloseTo(0, 0);
  });

  test("one stopped at 60 % of a 0.8 maximum loses 20 % of the window", () => {
    const world = refilling(0.6, 0.8);
    stepBucket(world, 0, 0, inOrder, cfg);
    expect(world.leftoverAtReset[A]).toBeCloseTo(0.2, 9);
    expect(world.waste).toBeCloseTo(0.2 * 100_000_000, -3);
  });
});

describe("over the switch-at is not blocked: only an empty or rejected window is", () => {
  test("Claude at 99.2 % (under one quantum left) still serves its last 0.8 % when no account is under its switch-at", () => {
    const world = createWorld([account(A, 0, 0.992), account(B, 1, 1)], T);
    world.current = A;
    const cfg = {
      SHORT_WINDOW_MAX_MIN: 360,
      provider: "anthropic" as const,
      thresholds: { switchAt: 0.99 },
    };
    const out = stepBucket(world, 0, 30_000_000, inOrder, cfg);
    expect(out.servedBy.find((x) => x.account === A)?.cu).toBeCloseTo(800_000, -3);
    expect(out.usableAtStart).toBe(true);
  });
});

describe("with every account over its switch-at", () => {
  const firstOffered = (candidates: AccountView[]) => candidates[0]?.account ?? null;

  test("Claude: once the account in use is spent, no other account over its switch-at takes over", () => {
    const world = createWorld([account(A, 0, 0.7), account(B, 1, 0.85, 0.8)], T);
    const cfg = { SHORT_WINDOW_MAX_MIN: 360, provider: "anthropic" as const };
    const first = stepBucket(world, 0, 30_000_000, firstOffered, cfg);
    expect(first.servedBy.find((x) => x.account === A)?.cu).toBeCloseTo(30_000_000, -3);
    // A is at its limit; B is over its own 0.8: the follow does not move, so nothing serves.
    const second = stepBucket(world, 1, 30_000_000, firstOffered, cfg);
    expect(second.served).toBe(0);
    expect(second.blocked).toBe(true);
  });

  test("Codex keeps its lowest-pressure takeover: B serves past its switch-at", () => {
    const world = createWorld([account(A, 0, 0.7), account(B, 1, 0.85, 0.8)], T);
    const cfg = { SHORT_WINDOW_MAX_MIN: 360, provider: "openai-codex" as const };
    stepBucket(world, 0, 30_000_000, firstOffered, cfg);
    const second = stepBucket(world, 1, 10_000_000, firstOffered, cfg);
    expect(second.servedBy.find((x) => x.account === B)?.cu).toBeCloseTo(10_000_000, -3);
  });
});

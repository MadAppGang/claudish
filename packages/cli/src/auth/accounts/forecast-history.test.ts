/**
 * The forecast history: a `forecast` row only when the forecast changes materially, an `outcome`
 * row at each real switch with the forecasts current 1 h, 6 h and 24 h before it, and the stats
 * events built from both with no account id or email: an account is its position in the pool.
 */
import { describe, expect, test } from "bun:test";
import type { AllowanceReport } from "./allowance-report-schema.js";
import { GOLDEN_ALLOWANCE_WARN_ANSWER } from "./allowance-status-golden.js";
import {
  type ForecastRow,
  GAP_MOVE_MS,
  LOST_SHARE_MOVE,
  SWITCH_MOVE_MIN_MS,
  SWITCH_MOVE_SHARE,
  forecastRowOf,
  forecastStatsOf,
  materialChanges,
  outcomeRowOf,
  outcomeStatsOf,
  planBucketOf,
  shouldWriteForecast,
} from "./forecast-history.js";

const MIN = 60_000;
const H = 60 * MIN;
const T0 = Date.parse("2026-12-05T10:00:00.000Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const C = "cccccccccccc";

function row(over: Partial<ForecastRow> = {}): ForecastRow {
  return {
    kind: "forecast",
    at: T0,
    horizonStart: T0,
    next: B,
    usual: T0 + 10 * H,
    soonest: T0 + 8 * H,
    latest: T0 + 12 * H,
    gapStart: null,
    gapMinutes: null,
    lostShare: 0.3,
    strategy: "sticky",
    paths: 200,
    ...over,
  };
}

describe("the thresholds are named", () => {
  test("values", () => {
    expect(SWITCH_MOVE_MIN_MS).toBe(15 * MIN);
    expect(SWITCH_MOVE_SHARE).toBe(0.1);
    expect(GAP_MOVE_MS).toBe(15 * MIN);
    expect(LOST_SHARE_MOVE).toBe(0.05);
  });
});

describe("a forecast row is written only on a material change", () => {
  test("the first forecast is written", () => {
    expect(materialChanges(null, row())).toEqual(["first"]);
    expect(shouldWriteForecast(null, row())).toBe(true);
  });

  test("identical or small changes write nothing", () => {
    const prev = row();
    expect(shouldWriteForecast(prev, row({ at: T0 + 5 * MIN }))).toBe(false);
    // 10 h ahead: 10 % is 60 min, so a 50-minute move is small.
    expect(shouldWriteForecast(prev, row({ usual: T0 + 10 * H + 50 * MIN }))).toBe(false);
    expect(shouldWriteForecast(prev, row({ lostShare: 0.34 }))).toBe(false);
    expect(shouldWriteForecast(prev, row({ soonest: T0 + 7 * H, latest: T0 + 13 * H }))).toBe(
      false
    );
    const gapped = row({ gapStart: T0 + 20 * H, gapMinutes: 120 });
    expect(shouldWriteForecast(gapped, row({ gapStart: T0 + 20 * H, gapMinutes: 130 }))).toBe(
      false
    );
  });

  test("the next account changing writes one row", () => {
    expect(materialChanges(row(), row({ next: C }))).toEqual(["next-account"]);
    expect(materialChanges(row(), row({ next: null }))).toEqual(["next-account"]);
  });

  test("the usual switch moving more than max(15 min, 10 % of the time to it) writes one row", () => {
    // 10 h ahead → the threshold is 60 min.
    expect(materialChanges(row(), row({ usual: T0 + 11 * H + MIN }))).toEqual(["switch-time"]);
    // 1 h ahead → the threshold is the 15-minute floor.
    const near = row({ usual: T0 + H });
    expect(materialChanges(near, row({ usual: T0 + H + 10 * MIN }))).toEqual([]);
    expect(materialChanges(near, row({ usual: T0 + H + 16 * MIN }))).toEqual(["switch-time"]);
    // A switch appearing or disappearing.
    expect(materialChanges(row(), row({ usual: null }))).toEqual(["switch-time"]);
  });

  test("a gap appearing, disappearing or its length moving over 15 min writes one row", () => {
    const gapped = row({ gapStart: T0 + 20 * H, gapMinutes: 120 });
    expect(materialChanges(row(), gapped)).toEqual(["gap"]);
    expect(materialChanges(gapped, row())).toEqual(["gap"]);
    expect(materialChanges(gapped, row({ gapStart: T0 + 20 * H, gapMinutes: 136 }))).toEqual([
      "gap",
    ]);
    // The same length, its start an hour later: material too; 10 minutes is not.
    expect(materialChanges(gapped, row({ gapStart: T0 + 21 * H, gapMinutes: 120 }))).toEqual([
      "gap",
    ]);
    expect(
      materialChanges(gapped, row({ gapStart: T0 + 20 * H + 10 * MIN, gapMinutes: 120 }))
    ).toEqual([]);
  });

  test("the lost share moving more than 5 points writes one row", () => {
    expect(materialChanges(row(), row({ lostShare: 0.36 }))).toEqual(["lost-share"]);
    expect(materialChanges(row(), row({ lostShare: null }))).toEqual(["lost-share"]);
  });
});

describe("a forecast row from the report's trajectory", () => {
  function report(): AllowanceReport {
    return structuredClone(GOLDEN_ALLOWANCE_WARN_ANSWER.allowance) as AllowanceReport;
  }

  test("numbers, the strategy and pattern-checked ids only", () => {
    const r = report();
    const now = Date.parse(r.generatedAt);
    const out = forecastRowOf(r, { now, paths: 200 })!;
    expect(out.kind).toBe("forecast");
    expect(out.at).toBe(now);
    expect(out.paths).toBe(200);
    expect(["sticky", "ebr", "lookahead"]).toContain(out.strategy);
    if (out.next !== null) expect(out.next).toMatch(/^[a-z0-9]{12}$|^legacy-codex$|^default$/u);
    for (const v of Object.values(out))
      expect(["string", "number"].includes(typeof v) || v === null).toBe(true);
  });

  test("the next account is the first switch away from the start account", () => {
    const r = report();
    const ids = r.accounts.map((a) => a.id);
    const t = r.trajectory as AllowanceReport["trajectory"] & { startAccountId?: string | null };
    t.startAccountId = ids[0]!;
    t.switches = [
      {
        accountId: ids[0]!,
        soonest: iso(T0 + H),
        usual: iso(T0 + 2 * H),
        latest: iso(T0 + 3 * H),
        probability: 1,
      },
      {
        accountId: ids[1]!,
        soonest: iso(T0 + 4 * H),
        usual: iso(T0 + 5 * H),
        latest: iso(T0 + 6 * H),
        probability: 1,
      },
    ] as NonNullable<AllowanceReport["trajectory"]["switches"]>;
    const out = forecastRowOf(r, { now: T0, paths: 40 })!;
    expect(out.next).toBe(ids[1]!);
    expect(out.usual).toBe(T0 + 5 * H);
    expect(out.soonest).toBe(T0 + 4 * H);
    expect(out.latest).toBe(T0 + 6 * H);
  });

  test("an id that fails the pattern is dropped, never stored", () => {
    const r = report();
    (r.trajectory as { switches?: unknown }).switches = [
      {
        accountId: "me@example.com",
        soonest: iso(T0),
        usual: iso(T0),
        latest: iso(T0),
        probability: 1,
      },
    ];
    expect(forecastRowOf(r, { now: T0, paths: 1 })!.next).toBeNull();
  });

  test("no forecast with insufficient evidence", () => {
    const r = report();
    r.status = "insufficient-evidence";
    expect(forecastRowOf(r, { now: T0, paths: 1 })).toBeNull();
  });
});

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

describe("an outcome row at a real switch", () => {
  const history = [
    row({ at: T0 - 30 * H, next: C, usual: T0 + 2 * H }),
    row({ at: T0 - 7 * H, next: B, usual: T0 - 20 * MIN }),
    row({ at: T0 - 90 * MIN, next: B, usual: T0 + 10 * MIN }),
  ];

  test("the forecasts current 1 h, 6 h and 24 h before: time error in minutes and the match", () => {
    const out = outcomeRowOf({ at: T0, from: A, to: B, kind: "auto", expected: B, history });
    expect(out).toMatchObject({ kind: "outcome", at: T0, from: A, to: B, switchKind: "auto" });
    expect(out.before1h).toEqual({ errorMinutes: -10, matched: true });
    expect(out.before6h).toEqual({ errorMinutes: 20, matched: true });
    expect(out.before24h).toEqual({ errorMinutes: -120, matched: false });
    expect(out.expectedMatched).toBe(true);
  });

  test("no forecast that old: null; a forecast with no switch time: matched only", () => {
    const out = outcomeRowOf({
      at: T0,
      from: A,
      to: C,
      kind: "manual",
      expected: null,
      history: [row({ at: T0 - 2 * H, next: C, usual: null })],
    });
    expect(out.before1h).toEqual({ errorMinutes: null, matched: true });
    expect(out.before6h).toBeNull();
    expect(out.before24h).toBeNull();
    expect(out.expectedMatched).toBeNull();
  });

  test("ids that fail the pattern are stored as null", () => {
    const out = outcomeRowOf({
      at: T0,
      from: "x@y.z",
      to: B,
      kind: "manual",
      expected: null,
      history: [],
    });
    expect(out.from).toBeNull();
  });
});

describe("stats events carry positions, never ids", () => {
  const pool = { provider: "native-anthropic" as const, order: [A, B, C], plans: { [B]: "max" } };

  test("a forecast event: position of the next account, plan bucket, minutes ahead", () => {
    const next = row();
    const e = forecastStatsOf(next, ["next-account"], pool);
    expect(e).toMatchObject({
      event_kind: "allowance.forecast",
      allowance_provider: "native-anthropic",
      allowance_pool_size: 3,
      allowance_next_position: 2,
      allowance_next_plan: "max",
      allowance_switch_usual_min: 600,
      allowance_switch_soonest_min: 480,
      allowance_switch_latest_min: 720,
      allowance_lost_share: 0.3,
      allowance_strategy: "sticky",
      allowance_path_count: 200,
      allowance_changes: ["next-account"],
    });
    expect(JSON.stringify(e)).not.toContain(B);
  });

  test("an outcome event: from and to as positions, errors and matches", () => {
    const out = outcomeRowOf({
      at: T0,
      from: A,
      to: B,
      kind: "auto",
      expected: B,
      history: [row({ at: T0 - 2 * H, usual: T0 + 30 * MIN })],
    });
    const e = outcomeStatsOf(out, pool);
    expect(e).toMatchObject({
      event_kind: "allowance.outcome",
      allowance_pool_size: 3,
      allowance_from_position: 1,
      allowance_to_position: 2,
      allowance_to_plan: "max",
      allowance_switch_kind: "auto",
      allowance_error_1h_min: -30,
      allowance_match_1h: true,
      allowance_expected_matched: true,
    });
    expect(e.allowance_error_6h_min).toBeUndefined();
    const text = JSON.stringify(e);
    expect(text).not.toContain(A);
    expect(text).not.toContain(B);
  });

  test("a plan string maps to a closed bucket", () => {
    expect(planBucketOf("Claude Max 20x")).toBe("max");
    expect(planBucketOf("pro")).toBe("pro");
    // Rate-limit tiers and plan classes spelled with underscores or dashes.
    expect(planBucketOf("default_claude_max_20x")).toBe("max");
    expect(planBucketOf("claude_max")).toBe("max");
    expect(planBucketOf("claude-pro")).toBe("pro");
    expect(planBucketOf("ChatGPT Plus")).toBe("plus");
    expect(planBucketOf("someone@example.com")).toBe("other");
    expect(planBucketOf(null)).toBe("unknown");
  });
});

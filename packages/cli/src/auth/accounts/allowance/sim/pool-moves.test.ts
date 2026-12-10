import { describe, expect, test } from "bun:test";
import { DEFAULT_ALLOWANCE_CONFIG } from "../constants.js";
import type { AllowanceConfig } from "../types.js";
import { runScenario } from "./run.js";
import type { Scenario } from "./scenarios.js";
import { CONTESTANTS } from "./tournament.js";
import type { Demand } from "./traces.js";
import { type VendorAccountSpec, costOf } from "./vendor.js";

const H = 3_600_000;
const T = Date.parse("2026-12-01T00:00:00Z");

function demand(at: number, session: string): Demand {
  return {
    at,
    session,
    thread: session,
    turn: 1,
    tokens: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100 },
    model: "claude",
  };
}

/** Three sessions take turns, one request every two minutes, for two hours. */
const TRACE: Demand[] = Array.from({ length: 60 }, (_, i) => demand(T + i * 120_000, `s${i % 3}`));
const CU = costOf({ id: "", windows: [] }, TRACE[0] as Demand);

function account(id: string, fiveHourCu: number): VendorAccountSpec {
  return {
    id,
    windows: [
      {
        slot: "secondary",
        lengthMinutes: 10_080,
        capacityCu: 1e6 * CU,
        semantics: "fixed-start",
        usedCu: 0,
        resetAt: T + (id === "aaaaaaaaaaaa" ? 48 : 96) * H,
      },
      {
        slot: "primary",
        lengthMinutes: 300,
        capacityCu: fiveHourCu,
        semantics: "first-use",
        usedCu: 0,
      },
    ],
    quantum: 0.01,
    rounding: "floor",
    admission: "below-cap",
    externalCuPerHour: 0,
  };
}

const scenario: Scenario = {
  name: "pool moves",
  profile: "steady",
  // A's five-hour window holds 20 requests; B's holds the rest of the trace.
  accounts: () => [account("aaaaaaaaaaaa", 20 * CU), account("bbbbbbbbbbbb", 1000 * CU)],
  alerts: false,
  cfg: { provider: "anthropic", thresholds: { switchAt: 0.99 } },
};
const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, ...scenario.cfg };

describe("pool moves", () => {
  test("one pool move with its cause, while every live session counts its own change", () => {
    const log = runScenario({
      seed: 1,
      scenario,
      contestant: CONTESTANTS.find((c) => c.name === "sticky")!,
      days: 1,
      start: T,
      trace: TRACE,
      cfg,
      planLatencyMs: 0,
    });
    expect(log.poolMoves).toHaveLength(1);
    expect(log.poolMoves[0]).toMatchObject({
      from: "aaaaaaaaaaaa",
      to: "bbbbbbbbbbbb",
      cause: "5h",
    });
    // Each of the three sessions sees the move once: three per-session changes for one move.
    expect(log.requests.filter((r) => r.switched)).toHaveLength(3);
  });
});

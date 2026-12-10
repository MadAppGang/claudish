import { describe, expect, test } from "bun:test";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import * as M from "./index.js";
import { demandProfile } from "./profile.js";
import type { AllowanceConfig, AllowanceEvent } from "./types.js";

const H = 3_600_000;
const DAY = 24 * H;
/** A Wednesday, 00:00 UTC. */
const D0 = Date.parse("2026-12-02T00:00:00Z");
const utc = { offsets: [] };
const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" };

function response(at: number, tokens: number): AllowanceEvent {
  return {
    kind: "response",
    id: String(at),
    at,
    account: "aaaaaaaaaaaa",
    session: null,
    model: "m",
    tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
    finalInput: tokens,
    outcome: "ok",
    windows: [],
  };
}

describe("the day variance when the ledger starts part way through a day", () => {
  test("a 2-hour first day does not count as the level the next full day is judged by", () => {
    const events: AllowanceEvent[] = [];
    // The ledger begins at 22:00 with two light hours.
    events.push(response(D0 + 22 * H + 60_000, 1e6), response(D0 + 23 * H + 60_000, 1e6));
    // Then three steady days of 100M tokens an hour, 12 busy hours a day.
    for (let day = 1; day <= 3; day++) {
      for (let hour = 8; hour < 20; hour++)
        events.push(response(D0 + day * DAY + hour * H + 60_000, 100e6));
    }
    const s = M.observeAll(M.initialState(), events, cfg);
    const p = demandProfile(s, D0 + 4 * DAY + H, utc, cfg);
    // Three equal days: the out-of-sample error is small, so σ² stays near its prior (σ0² = 0.49).
    expect(p.dayVariance).toBeLessThan(0.6);
  });
});

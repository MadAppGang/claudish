import { describe, expect, test } from "bun:test";
import { calibration } from "./calibrate.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { initialState, observeAll } from "./state.js";
import type { AllowanceConfig, AllowanceEvent, WindowReading } from "./types.js";

const T = Date.parse("2026-12-02T12:00:00Z");
const M = 60_000;
const H = 60 * M;
const A = "aaaaaaaaaaaa";
const ITEM = "0a1b2c3d";
const CLAUDE: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" };
const CODEX: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "openai-codex" };

function reading(used: number): WindowReading {
  return {
    key: "len:10080",
    slot: "7d",
    lengthMinutes: 10080,
    usedFraction: used,
    resetAt: T + 72 * H,
    rejected: false,
    quantum: 0.01,
  };
}

const snapshot = (at: number, used: number): AllowanceEvent => ({
  kind: "snapshot",
  at,
  account: A,
  windows: [reading(used)],
});

/** 1M tokens served (Anthropic counts: all cache read) at `at`. */
const served = (at: number, n: number): AllowanceEvent => ({
  kind: "response",
  id: `r${n}:0:${A}`,
  at,
  account: A,
  session: null,
  model: "claude-opus-5",
  tokens: { input: 0, cacheRead: 1_000_000, cacheWrite: 0, output: 0 },
  finalInput: 1_000_000,
  windows: null,
  outcome: "ok",
});

const seen = (
  at: number,
  account: string | null,
  cause: "read" | "switch" = "read"
): AllowanceEvent => ({
  kind: "item-login",
  at,
  item: ITEM,
  account,
  cause,
});

/** 7d goes 0.50 → 0.60 → 0.70 over two hours while 2M tokens are served: W = 10M tokens. */
const usage: AllowanceEvent[] = [
  snapshot(T, 0.5),
  served(T + 30 * M, 1),
  snapshot(T + H, 0.6),
  served(T + 90 * M, 2),
  snapshot(T + 2 * H, 0.7),
];

const betaOf = (events: AllowanceEvent[], cfg: AllowanceConfig) =>
  calibration(observeAll(initialState(), events, cfg), A, cfg).beta["len:10080"] ?? null;

describe("Claude calibration counts only spans its login item's observations cover", () => {
  test("covered by observations at most 2 h apart that name the account: W is learned", () => {
    const events = [seen(T - M, A), seen(T + 50 * M, A), seen(T + 2 * H + M, A), ...usage];
    const beta = betaOf(events, CLAUDE);
    expect(beta).not.toBeNull();
    expect(1 / (beta?.value ?? 0)).toBeCloseTo(10_000_000, -3);
  });

  test("no observation: Claude Code's use claudish never saw would read as a tiny W, so no span counts", () => {
    expect(betaOf(usage, CLAUDE)).toBeNull();
  });

  test("a gap over 2 h, or another account in between, breaks the coverage", () => {
    expect(betaOf([seen(T - M, A), seen(T + 2 * H + M, A), ...usage], CLAUDE)).toBeNull();
    const other = [
      seen(T - M, A),
      seen(T + 50 * M, "bbbbbbbbbbbb"),
      seen(T + 2 * H + M, A),
      ...usage,
    ];
    expect(betaOf(other, CLAUDE)).toBeNull();
  });

  test("a switch row closes the account's coverage at the switch, not before", () => {
    const events = [
      seen(T - M, A),
      seen(T + 50 * M, A),
      seen(T + 2 * H + M, "bbbbbbbbbbbb", "switch"),
      ...usage,
    ];
    expect(betaOf(events, CLAUDE)).not.toBeNull();
  });

  test("readings past the end of coverage cut the span there: the covered piece still counts", () => {
    // Covered for the first hour only; the account goes on being read (and used unseen) after.
    const events = [
      seen(T - M, A),
      seen(T + H + M, A),
      seen(T + H + 2 * M, "bbbbbbbbbbbb", "switch"),
      snapshot(T, 0.5),
      served(T + 30 * M, 1),
      snapshot(T + H, 0.52),
      snapshot(T + 2 * H, 0.9),
    ];
    const beta = betaOf(events, CLAUDE);
    // 0.02 over the covered 1M tokens (the open span's 2 quanta), not 0.4 over them.
    expect(beta?.value).toBeCloseTo(0.02 / 1_000_000, 12);
  });

  test("Codex needs no coverage: every span counts, as before", () => {
    const codex = usage.map((e) =>
      e.kind === "response"
        ? { ...e, tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 } }
        : e
    );
    expect(betaOf(codex, CODEX)).not.toBeNull();
  });
});

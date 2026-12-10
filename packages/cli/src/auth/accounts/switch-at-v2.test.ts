import { describe, expect, test } from "bun:test";
import { warnReport } from "../../allowance-panel/test-views.js";
import { allowanceReportSchema } from "./allowance-report-schema.js";
import { claudeEligible } from "./allowance-service.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./allowance/constants.js";
import { eligibleOfView, selectThresholds, viewsToCandidates } from "./allowance/request.js";
import { simulate } from "./allowance/simulate.js";
import { sticky } from "./allowance/strategies/sticky.js";
import type { AccountView, ViewWindow } from "./allowance/types.js";
import { heldSpentCause } from "./claude-follow-trigger.js";
import { buildSnapshotRow, parseLedgerRow, serializeRow, toEvent } from "./ledger/ledger-row.js";
import { DEFAULT_SWITCH_AT, type UsageSnapshot } from "./types.js";

const T = Date.parse("2026-12-02T00:00:00Z");
const H = 3_600_000;
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";

function view(id: string, order: number, remaining: number, extra: Partial<AccountView> = {}) {
  const window: ViewWindow = {
    key: "len:300",
    slot: "primary",
    lengthMinutes: 300,
    remaining,
    resetAt: T + 4 * H,
    provenance: "observed",
    semantics: "fixed-start",
    quantum: 0.01,
    rejected: false,
  };
  return {
    account: id,
    order,
    windows: [window],
    binding: window.key,
    governing: window.key,
    deliverable: remaining,
    beta: { [window.key]: { value: 0.5, quality: "calibrated", relSd: 0 } },
    kappa: {},
    externalPerHour: { value: 0, quality: "calibrated", relSd: 0 },
    observedAt: T,
    ...extra,
  } as AccountView;
}

test("the default switch-at is 99% and the allowance config sets no threshold of its own", () => {
  expect(DEFAULT_SWITCH_AT).toBe(0.99);
  expect(DEFAULT_ALLOWANCE_CONFIG.thresholds).toEqual({});
});

describe("the forecast applies the switch-at", () => {
  test("eligibleOfView: a per-window pool value, then the account's own maximum", () => {
    const used65 = view(A, 0, 0.35);
    expect(eligibleOfView(used65, {}).overThreshold).toBe(false);
    expect(eligibleOfView(used65, { switchAtByWindow: { primary: 0.6 } }).overThreshold).toBe(true);
    const own = view(A, 0, 0.35, { maxUsageByWindow: { primary: 0.7 } });
    expect(eligibleOfView(own, { switchAtByWindow: { primary: 0.6 } }).overThreshold).toBe(false);
  });

  test("selectThresholds passes only the values set", () => {
    expect(selectThresholds({})).toEqual({});
    expect(selectThresholds({ switchAt: 0.8 })).toEqual({ switchAt: 0.8 });
  });

  test("sticky leaves the active account earlier under a 60% primary switch-at", () => {
    const views = [view(A, 0, 0.5), view(B, 1, 1)];
    const demand = Array.from({ length: 6 }, () => 0.1);
    const options = {
      now: T,
      strategy: sticky,
      thread: { account: A, lastSwitchAt: null, contextTokens: 0 },
      poolActive: A,
    };
    const atDefault = simulate(views, demand, DEFAULT_ALLOWANCE_CONFIG, options);
    const at60 = simulate(
      views,
      demand,
      { ...DEFAULT_ALLOWANCE_CONFIG, thresholds: { switchAtByWindow: { primary: 0.6 } } },
      options
    );
    const firstSwitch = (r: typeof atDefault) =>
      r.decisions.find((d) => d.account === B)?.k ?? Number.POSITIVE_INFINITY;
    expect(firstSwitch(at60)).toBeLessThan(firstSwitch(atDefault));
  });

  test("an account claudish may not move to is no candidate, unless it is the active one", () => {
    const views = [view(A, 0, 0.9, { eligible: false }), view(B, 1, 0.9, { eligible: false })];
    const input = {
      now: T,
      thread: { account: A, lastSwitchAt: null, contextTokens: 0 },
      poolActive: A,
      eligible: [],
    };
    const candidates = viewsToCandidates(views, input, "native-anthropic");
    expect(candidates.map((c) => c.enabled)).toEqual([true, false]);
  });
});

describe("heldSpentCause: the threshold cause", () => {
  const usage = (fiveHour: number): UsageSnapshot => ({
    observedAt: T,
    windows: [{ slot: "5h", displayId: "5h", usedFraction: fiveHour, resetAt: T + H }],
  });

  test("a window at the pool's switch-at is spent by threshold", () => {
    expect(heldSpentCause({ usage: usage(0.8), switchAt: 0.8 }, T)).toEqual({
      why: "threshold",
      window: "session",
    });
    expect(heldSpentCause({ usage: usage(0.7), switchAtByWindow: { "5h": 0.7 } }, T)?.why).toBe(
      "threshold"
    );
  });

  test("under it, nothing; at 100% with no pool value, the limit; an own maximum first", () => {
    expect(heldSpentCause({ usage: usage(0.79), switchAt: 0.8 }, T)).toBeNull();
    expect(heldSpentCause({ usage: usage(1) }, T)?.why).toBe("limit");
    expect(heldSpentCause({ usage: usage(1), switchAt: 1 }, T)?.why).toBe("limit");
    expect(
      heldSpentCause({ usage: usage(0.85), switchAt: 0.8, maxUsageByWindow: { "5h": 0.85 } }, T)
        ?.why
    ).toBe("maximum");
    // An own maximum above the pool's value governs that window.
    expect(
      heldSpentCause({ usage: usage(0.85), switchAt: 0.8, maxUsageByWindow: { "5h": 0.9 } }, T)
    ).toBeNull();
  });
});

describe("snapshot rows", () => {
  test("a Claude reading round-trips through the ledger and folds as a snapshot event", () => {
    const usage: UsageSnapshot = {
      observedAt: T,
      windows: [
        { slot: "5h", displayId: "5h", usedFraction: 0.42, resetAt: T + H },
        { slot: "7d", displayId: "7d", usedFraction: 0.1, resetAt: T + 100 * H },
      ],
    };
    const row = buildSnapshotRow({ provider: "native-anthropic", at: T, accountId: A, usage });
    expect(row).not.toBeNull();
    const line = serializeRow(row!);
    expect(line).not.toBeNull();
    const back = parseLedgerRow(line!);
    expect(back).toEqual(row);
    expect(toEvent(back!)?.kind).toBe("snapshot");
  });

  test("an account id outside the pattern writes no row", () => {
    expect(
      buildSnapshotRow({
        provider: "native-anthropic",
        at: T,
        accountId: "Not An Id",
        usage: { observedAt: T, windows: [] },
      })
    ).toBeNull();
  });
});

test("a Claude report validates with provider native-anthropic", () => {
  const report = { ...warnReport(), provider: "native-anthropic" };
  expect(allowanceReportSchema.safeParse(report).success).toBe(true);
  expect(allowanceReportSchema.safeParse({ ...report, provider: "x-ai" }).success).toBe(false);
});

test("Claude eligibility: claudish's targets and the held account; not one Claude Code holds elsewhere", () => {
  const claude = { targets: new Set([A]), held: B };
  expect(claudeEligible(A, claude)).toBe(true);
  // Left, the held account's login goes back to claudish: its refill counts.
  expect(claudeEligible(B, claude)).toBe(true);
  expect(claudeEligible("cccccccccccc", claude)).toBe(false);
});

import { describe, expect, test } from "bun:test";
import { accountViews, combinedNow } from "./capacity.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { initialState, observeAll } from "./state.js";
import type { AllowanceConfig, AllowanceEvent, WindowReading } from "./types.js";

const H = 3_600_000;
const T = Date.parse("2026-12-04T00:00:00Z");
const W = "len:10080";
const ULTRA_1 = "aaaaaaaaaaaa";
const ULTRA_2 = "bbbbbbbbbbbb";
const TEAM = "cccccccccccc";
const OTHER = "dddddddddddd";
const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "openai-codex" };

function reading(used: number, resetAt: number): WindowReading {
  return {
    key: W,
    slot: "7d",
    lengthMinutes: 10080,
    usedFraction: used,
    resetAt,
    quantum: 0.01,
    rejected: false,
  };
}

let serial = 0;
function response(
  at: number,
  tokens: number,
  account: string,
  windows: WindowReading[] | null = null
): AllowanceEvent {
  return {
    kind: "response",
    id: `${serial++}:0:${account}`,
    at,
    account,
    session: null,
    model: "m",
    tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
    finalInput: tokens,
    windows,
    outcome: "ok",
  };
}

/** Three spans of 0.12 each on `tokensPer012` tokens: β = 0.12 / tokensPer012. */
function measured(account: string, tokensPer012: number): AllowanceEvent[] {
  const start = T - 9 * 24 * H;
  const reset = T - 2 * 24 * H;
  return [
    response(start, 0, account, [reading(0.1, reset)]),
    response(start + H, tokensPer012, account, [reading(0.22, reset)]),
    response(start + 3 * H, tokensPer012, account, [reading(0.34, reset)]),
    response(start + 6 * H, tokensPer012, account, [reading(0.46, reset)]),
  ];
}

function pool(entries: { id: string; planGroup?: string }[], extra: AllowanceEvent[]) {
  const events: AllowanceEvent[] = [
    {
      kind: "accounts",
      at: T - 10 * 24 * H,
      accounts: entries.map((e, order) => ({
        id: e.id,
        order,
        enabled: true,
        planClass: null,
        ...(e.planGroup ? { planGroup: e.planGroup } : {}),
      })),
    },
    ...extra,
    ...entries.map((e) => ({
      kind: "snapshot" as const,
      at: T,
      account: e.id,
      windows: [reading(0.5, T + 100 * H)],
    })),
  ];
  return accountViews(observeAll(initialState(), events, cfg), T, cfg);
}

describe("accounts are sized by their plan, from measurement only", () => {
  test("two same-plan accounts: the unmeasured one takes the measured one's size", () => {
    const views = pool(
      [
        { id: ULTRA_1, planGroup: "ultra" },
        { id: ULTRA_2, planGroup: "ultra" },
      ],
      measured(ULTRA_1, 12e6)
    );
    const [a, b] = views;
    expect(a!.beta[W]!.quality).not.toBe("peer");
    expect(b!.beta[W]).toMatchObject({ quality: "peer" });
    expect(b!.beta[W]!.value).toBeCloseTo(a!.beta[W]!.value, 12);
    expect(b!.sizing).toBe("peer");
  });

  test("a Team account measured at half an Ultra's size: the same 50% left counts as half the tokens", () => {
    const views = pool(
      [
        { id: ULTRA_1, planGroup: "ultra" },
        { id: TEAM, planGroup: "team" },
      ],
      [...measured(ULTRA_1, 12e6), ...measured(TEAM, 6e6)]
    );
    const combined = combinedNow(views);
    expect(combined.unit).toBe("cu");
    // Ultra: 0.5 of 100M; Team: 0.5 of 50M.
    expect(combined.value).toBeCloseTo(50e6 + 25e6, -4);
  });

  test("one unmeasured account no longer flips the unit: it takes the pool's typical size, named assumed", () => {
    const views = pool(
      [
        { id: ULTRA_1, planGroup: "ultra" },
        { id: TEAM, planGroup: "team" },
        { id: OTHER, planGroup: "enterprise" },
      ],
      [...measured(ULTRA_1, 12e6), ...measured(TEAM, 6e6)]
    );
    expect(combinedNow(views).unit).toBe("cu");
    const other = views.find((v) => v.account === OTHER)!;
    expect(other.sizing).toBe("assumed");
    expect(other.beta[W]).toMatchObject({ quality: "assumed" });
    // The median β of the measured accounts (1/100M and 1/50M): 1/66.7M, so 66.7M tokens a week.
    expect(1 / other.beta[W]!.value).toBeCloseTo(66.67e6, -6);
    expect(views.find((v) => v.account === ULTRA_1)!.sizing).toBe("measured");
  });

  test("nothing measured: account fractions, as before", () => {
    const views = pool([{ id: ULTRA_1, planGroup: "ultra" }, { id: TEAM }], []);
    expect(combinedNow(views).unit).toBe("account-fraction");
  });
});

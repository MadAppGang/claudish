import { describe, expect, test } from "bun:test";
import { accountViews, finishView, isRead } from "./capacity.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { viewsToCandidates } from "./request.js";
import { initialState, observeAll } from "./state.js";
import { createWorld, stepBucket } from "./step.js";
import type { AccountView, AllowanceConfig, AllowanceEvent, WindowReading } from "./types.js";

const H = 3_600_000;
const T = Date.parse("2026-12-05T10:00:00Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const W = "len:10080";
const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "openai-codex" };

function week(used: number, exhaustedUntil?: number): AccountView {
  return finishView(
    {
      account: A,
      order: 0,
      windows: [
        {
          key: W,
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
      beta: { [W]: { value: 1e-8, relSd: 0, quality: "calibrated" } },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: T,
      ...(exhaustedUntil !== undefined ? { exhaustedUntil } : {}),
    },
    T
  );
}

describe("the simulator's candidates are the real rule's", () => {
  test("an account a 429 marked exhausted serves no sooner than state.json's exhaustedUntil", () => {
    const world = createWorld([week(0.2, T + 3 * H)], T);
    const served = [0, 1, 2, 3].map(
      (k) => stepBucket(world, k, 1_000_000, () => A, { SHORT_WINDOW_MAX_MIN: 360 }).served
    );
    expect(served).toEqual([0, 0, 0, 1_000_000]);
  });

  test("the accounts event carries exhaustedUntil to the view", () => {
    const events: AllowanceEvent[] = [
      {
        kind: "accounts",
        at: T,
        accounts: [{ id: A, order: 0, enabled: true, planClass: null, exhaustedUntil: T + 2 * H }],
      },
    ];
    const s = observeAll(initialState(), events, cfg);
    expect(s.accounts[A]?.exhaustedUntil).toBe(T + 2 * H);
  });

  test("an unread account is a candidate, as the real rule treats it: an assumed full reading", () => {
    const reading = (used: number, resetAt: number): WindowReading => ({
      key: W,
      slot: "7d",
      lengthMinutes: 10080,
      usedFraction: used,
      resetAt,
      quantum: 0.01,
      rejected: false,
    });
    let n = 0;
    const response = (
      at: number,
      tokens: number,
      windows: WindowReading[] | null
    ): AllowanceEvent => ({
      kind: "response",
      id: `${n++}:0:${A}`,
      at,
      account: A,
      session: null,
      model: "m",
      tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
      finalInput: tokens,
      windows,
      outcome: "ok",
    });
    const start = T - 9 * 24 * H;
    const reset = T - 2 * 24 * H;
    const events: AllowanceEvent[] = [
      {
        kind: "accounts",
        at: start - 1,
        accounts: [A, B].map((id, order) => ({ id, order, enabled: true, planClass: null })),
      },
      response(start, 0, [reading(0.1, reset)]),
      response(start + H, 12e6, [reading(0.22, reset)]),
      response(start + 3 * H, 12e6, [reading(0.34, reset)]),
      response(start + 6 * H, 12e6, [reading(0.46, reset)]),
      { kind: "snapshot", at: T, account: A, windows: [reading(0.5, T + 100 * H)] },
    ];
    const views = accountViews(observeAll(initialState(), events, cfg), T, cfg);
    const b = views.find((v) => v.account === B)!;
    expect(isRead(b)).toBe(true);
    expect(b.sizing).toBe("assumed");
    expect(b.windows).toMatchObject([
      { key: W, remaining: 1, resetAt: null, provenance: "unknown" },
    ]);
    expect(b.observedAt).toBeNull();
  });
});

describe("the simulator's candidates block an account as the proxy does", () => {
  const NOW_C = Date.parse("2026-12-05T12:00:00Z");
  const view = (id: string, order: number, used: number, extra: Partial<AccountView> = {}) =>
    finishView(
      {
        account: id,
        order,
        windows: [
          {
            key: "5h",
            slot: "5h",
            lengthMinutes: 300,
            remaining: 1 - used,
            resetAt: NOW_C + 2 * 3_600_000,
            provenance: "observed",
            semantics: "fixed-start",
            quantum: 0.01,
            rejected: false,
          },
        ],
        beta: { "5h": { value: 1e-8, relSd: 0, quality: "calibrated" } },
        kappa: {},
        externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
        observedAt: NOW_C,
        ...extra,
      },
      NOW_C
    );
  const input = {
    now: NOW_C,
    thread: { account: null, lastSwitchAt: null, contextTokens: null },
    poolActive: null,
    eligible: [],
  };

  test("a quota rejection still ahead blocks it", () => {
    const [c] = viewsToCandidates(
      [view("a", 0, 0.1, { exhaustedUntil: NOW_C + 1 })],
      input,
      "native-anthropic"
    );
    expect(c?.exhaustedUntil).toBe(NOW_C + 1);
  });

  test("a window under one quantum left is not blocked: the switch-at decides", () => {
    const [c] = viewsToCandidates([view("a", 0, 0.995)], input, "native-anthropic");
    expect(c?.exhaustedUntil).toBeUndefined();
  });

  test("an empty window whose reset has passed is refilled: not blocked", () => {
    const v = view("a", 0, 1);
    v.windows[0]!.resetAt = NOW_C - 60_000;
    const [c] = viewsToCandidates([v], input, "native-anthropic");
    expect(c?.exhaustedUntil).toBeUndefined();
  });

  test("an empty window blocks it until its reset", () => {
    const [c] = viewsToCandidates([view("a", 0, 1)], input, "native-anthropic");
    expect(c?.exhaustedUntil).toBe(NOW_C + 2 * 3_600_000);
  });
});

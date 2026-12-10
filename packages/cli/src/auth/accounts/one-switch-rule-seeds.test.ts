/**
 * One switching rule, checked by its answers on the seeded pools where the three consumers once
 * disagreed. In each pool a switch is due (the account Claude Code holds is spent), and three
 * consumers of the rule must name the same next account:
 * - the proxy: `AccountPool.evaluate` over a scratch account list and state file (its real path);
 * - the auto-switch screen's follow: `nextFollowTarget`;
 * - the simulator: the `sticky` strategy's first decision.
 * "No move" (every other account over its switch-at, the held one kept) is one answer for all.
 * On a mismatch the smallest failing pool is printed. Scratch files only; the Keychain stubs throw.
 */
import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, describe, expect, test } = await import("bun:test");
const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { AccountPool } = await import("./pool.js");
const { AccountRegistry } = await import("./registry.js");
const { StateStore } = await import("./state-store.js");
const { nextFollowTarget } = await import("./claude-follow.js");
const { heldSpentCause } = await import("./claude-follow-trigger.js");
const { DEFAULT_SWITCH_AT } = await import("./types.js");
const { selectAccount } = await import("./policy.js");
const api = await import("./allowance/index.js");
const { sticky } = await import("./allowance/strategies/sticky.js");
const { eligibleOfView } = await import("./allowance/request.js");
const { stickyAccountOf } = await import("./sticky-account.js");
afterAll(() => setKeychainTestDeps(null));

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T12:00:00Z");
const ITEM = {
  backend: "login-keychain" as const,
  service: "Claude Code-credentials",
  keychainAccount: "tester",
  configDir: "/nonexistent/claude-config",
};
const INBOUND_FP = "f".repeat(64);

/** The sticky account every consumer reads (`stickyAccountOf`), with the held one being spent. */
const stickyOf = (p: Pool) =>
  stickyAccountOf({
    active: p.active,
    activeAt: p.activeAt ?? null,
    spending: p.inbound ? p.held : null,
    held: p.inbound ? p.held : null,
    now: NOW,
  });

/** One account of a random pool. */
interface Acct {
  id: string;
  /** Used share per window; absent: that window not open; `unread`: no reading at all. */
  unread: boolean;
  w5h?: number;
  w7d?: number;
  reset5h: number;
  reset7d: number;
  own?: Record<string, number>;
  exhaustedUntil?: number;
}

interface Pool {
  accounts: Acct[];
  switchAt?: number;
  switchAtByWindow?: Record<string, number>;
  /** The pinned priority order; absent: config order. */
  priority?: string[];
  held: string;
  active: string;
  /** state.json's `activeAt`; absent: not kept. */
  activeAt?: number;
  /** The request in hand comes on the held account's login (the proxy can serve it). */
  inbound?: boolean;
}

/** A seeded generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomPool(seed: number): Pool {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const level = () => pick([0, r(), 0.5, 0.9, 0.95, 0.98, 0.989, 0.99, 0.992, 1, 1]);
  const n = 2 + Math.floor(r() * 7);
  const accounts: Acct[] = Array.from({ length: n }, (_, i) => {
    const unread = r() < 0.15;
    const own: Record<string, number> | undefined =
      r() < 0.25
        ? r() < 0.5
          ? { "7d": pick([0.6, 0.8, 0.9, 1]) }
          : { "5h": pick([0.6, 0.8, 0.9, 1]), "7d": pick([0.8, 1]) }
        : undefined;
    return {
      id: `${String.fromCharCode(97 + i)}`.repeat(12),
      unread,
      ...(unread ? {} : { w7d: level() }),
      ...(unread || r() < 0.4 ? {} : { w5h: level() }),
      reset5h: NOW + (1 + Math.floor(r() * 4)) * H,
      reset7d: NOW + (1 + Math.floor(r() * 160)) * H,
      ...(own ? { own } : {}),
      ...(r() < 0.1 ? { exhaustedUntil: NOW + 2 * H } : {}),
    };
  });
  const held = pick(accounts).id;
  const active = r() < 0.7 ? held : pick(accounts).id;
  const switchAt = pick([undefined, undefined, 0.9, 0.95]);
  return {
    accounts,
    ...(switchAt !== undefined ? { switchAt } : {}),
    ...(r() < 0.2 ? { switchAtByWindow: { "5h": pick([0.8, 0.9]) } } : {}),
    ...(r() < 0.25
      ? {
          priority: accounts
            .map((a) => ({ id: a.id, k: r() }))
            .sort((x, y) => x.k - y.k)
            .map((x) => x.id),
        }
      : {}),
    held,
    active,
  };
}

function usageOf(a: Acct) {
  if (a.unread) return undefined;
  const windows = [
    ...(a.w5h !== undefined
      ? [{ slot: "5h", displayId: "5h", usedFraction: a.w5h, resetAt: a.reset5h }]
      : []),
    ...(a.w7d !== undefined
      ? [{ slot: "7d", displayId: "7d", usedFraction: a.w7d, resetAt: a.reset7d }]
      : []),
  ];
  return { observedAt: NOW - 60_000, windows };
}

const shared = (p: Pool) => ({
  ...(p.switchAt !== undefined ? { switchAt: p.switchAt } : {}),
  ...(p.switchAtByWindow ? { switchAtByWindow: p.switchAtByWindow } : {}),
});

/** Is a switch due: the held account spent at its own value or the pool's? */
function switchDue(p: Pool): boolean {
  const h = p.accounts.find((a) => a.id === p.held)!;
  const usage = usageOf(h);
  return (
    heldSpentCause(
      {
        ...shared(p),
        ...(usage ? { usage } : {}),
        ...(h.own ? { maxUsageByWindow: h.own } : {}),
        ...(h.exhaustedUntil !== undefined ? { exhaustedUntil: h.exhaustedUntil } : {}),
      },
      NOW
    ) !== null
  );
}

type Answer = string | null;

/** The proxy's answer: its real `evaluate`, over a scratch account list and state file. */
function proxyAnswer(p: Pool): Answer {
  const dir = mkdtempSync(join(tmpdir(), "claudish-rule-eq-"));
  try {
    const config = join(dir, "config.json");
    writeFileSync(
      config,
      JSON.stringify({
        subscriptionAccounts: {
          "native-anthropic": {
            generation: 1,
            ...shared(p),
            ...(p.priority ? { priority: p.priority } : {}),
            accounts: p.accounts.map((a, i) => ({
              id: a.id,
              label: `acct${i}`,
              identity: { accountUuid: `${a.id}-u`, email: `acct${i}@example.invalid` },
              store: "file",
              addedAt: "2026-12-01T00:00:00.000Z",
              ...(a.own ? { maxUsageByWindow: a.own } : {}),
            })),
          },
        },
      })
    );
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        version: 1,
        providers: {
          "native-anthropic": {
            active: p.active,
            ...(p.activeAt !== undefined ? { activeAt: p.activeAt } : {}),
            accounts: Object.fromEntries(
              p.accounts.map((a) => {
                const usage = usageOf(a);
                return [
                  a.id,
                  {
                    // Claude Code holds the held account: the proxy does not serve it itself.
                    owner: a.id === p.held ? "claude-code" : "claudish",
                    ...(a.id === p.held && p.inbound
                      ? { heldItem: ITEM, boundAccess: INBOUND_FP }
                      : {}),
                    ...(usage ? { usage } : {}),
                    ...(a.exhaustedUntil !== undefined ? { exhaustedUntil: a.exhaustedUntil } : {}),
                  },
                ];
              })
            ),
          },
        },
      })
    );
    const env = { CLAUDISH_DISABLE_KEYCHAIN: "1" };
    const registry = new AccountRegistry({ configPath: () => config, env });
    const state = new StateStore({
      path: join(dir, "state.json"),
      lockPath: join(dir, "state.lock"),
    });
    const store = {
      kind: "file" as const,
      read: async () => null,
      write: async () => {},
      delete: async () => {},
      describe: () => "isolated test store",
    };
    const pool = new AccountPool("native-anthropic", {
      registry,
      state,
      env,
      now: () => NOW,
      storeFactory: () => store as never,
    });
    const evaluation = (
      pool as unknown as {
        evaluate: (
          o: object,
          c: unknown
        ) => { selection: { kind: string; reason?: string; candidate?: { ref: { id: string } } } };
      }
    ).evaluate(
      p.inbound ? { inboundFor: { item: ITEM, inboundFingerprint: INBOUND_FP } } : {},
      pool.createSelectionContext({ now: () => NOW } as never)
    );
    const s = evaluation.selection;
    if (s.kind !== "selected" || !s.candidate) return null;
    if (s.reason === "lowest-pressure") return `lowest-pressure:${s.candidate.ref.id}`;
    return s.candidate.ref.id === p.held ? null : s.candidate.ref.id;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The screen's follow target. */
function followAnswer(p: Pool): Answer {
  return nextFollowTarget(
    p.accounts.map((a) => {
      const usage = usageOf(a);
      return {
        id: a.id,
        holder: a.id === p.held ? ("claude-code" as const) : ("claudish" as const),
        enabled: true,
        needsReauth: false,
        ...(usage ? { usage } : {}),
        ...(a.own ? { maxUsageByWindow: a.own } : {}),
        ...(a.exhaustedUntil !== undefined ? { exhaustedUntil: a.exhaustedUntil } : {}),
      };
    }),
    p.held,
    NOW,
    shared(p),
    p.priority,
    stickyOf(p)
  );
}

/** The simulator's `sticky` first decision: the held account in use, the pool's active as state has it. */
function simAnswer(p: Pool): Answer {
  const cfg = {
    ...api.DEFAULT_ALLOWANCE_CONFIG,
    provider: "anthropic" as const,
    thresholds: {
      switchAt: p.switchAt ?? DEFAULT_SWITCH_AT,
      ...(p.switchAtByWindow ? { switchAtByWindow: p.switchAtByWindow } : {}),
    },
    ...(p.priority ? { priority: p.priority } : {}),
  };
  const views = p.accounts.map((a, order) => {
    const usage = usageOf(a);
    const windows = (usage?.windows ?? []).map((w) => ({
      key: w.slot === "5h" ? "len:300" : "len:10080",
      slot: w.slot,
      lengthMinutes: w.slot === "5h" ? 300 : 10080,
      usedFraction: w.usedFraction,
      resetAt: w.resetAt,
      quantum: 0.01,
      rejected: false,
      remaining: 1 - w.usedFraction,
      provenance: "observed",
      semantics: "fixed-start",
    }));
    const beta = Object.fromEntries(
      windows.map((w) => [w.key, { value: 1e-8, quality: "calibrated", relSd: 0 }])
    );
    return api.finishView(
      {
        account: a.id,
        order,
        windows,
        beta,
        kappa: {},
        externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
        observedAt: a.unread ? null : NOW - 60_000,
        ...(a.unread ? { unread: true } : {}),
        ...(a.own ? { maxUsageByWindow: a.own } : {}),
        ...(a.exhaustedUntil !== undefined ? { exhaustedUntil: a.exhaustedUntil } : {}),
        // Claude Code holds it: the simulator does not move to it.
        ...(a.id === p.held ? { eligible: false } : {}),
      } as never,
      NOW
    );
  });
  const decision = sticky.decide(
    {
      now: NOW,
      views,
      thread: { account: p.held, lastSwitchAt: null, contextTokens: null },
      poolActive: stickyOf(p),
      eligible: views.map((v) => eligibleOfView(v, cfg.thresholds)),
    },
    null,
    cfg as never
  );
  if (decision.account === null) return null;
  if (decision.reason === "lowest-pressure") return `lowest-pressure:${decision.account}`;
  return decision.account === p.held ? null : decision.account;
}

const answers = (p: Pool) => ({
  proxy: proxyAnswer(p),
  follow: followAnswer(p),
  sim: simAnswer(p),
});

/**
 * Seeds where the consumers disagreed:
 * - 2, 400, 2000: the simulator was sticky on the thread's account (the held one), the proxy and the
 *   follow on `state.json`'s active account;
 * - 802: every account over its switch-at and the active one held by Claude Code: the proxy took the
 *   lowest-pressure account, the others did not move;
 * - 1600: the same with the active account at 100 %: the proxy stayed on an account with nothing left.
 */
const SEEDS = [2, 400, 802, 1600, 2000];

describe("the proxy, the screen's follow and the simulator name the same next account", () => {
  for (const seed of SEEDS) {
    test(`seed ${seed}`, () => {
      const p = randomPool(seed);
      expect(switchDue(p)).toBe(true);
      const a = answers(p);
      expect(a.follow).toBe(a.proxy);
      expect(a.sim).toBe(a.proxy);
    });
  }
});

/**
 * The owner's pool at 2026-12-06 14:04 local: Claude Code held account 8 at 99 % of its week, and
 * `state.json`'s active was account 3 (6 %, the account claudish's own proxied requests had been
 * signed with), with no `activeAt`. The screen of that build stayed on the active account and moved
 * the login 8 → 3; the forecast expected account 1 (97 % of its week, first in the order).
 */
describe("the owner's pool at the 14:04 switch: the switching order takes account 6", () => {
  const id = (n: number) => String.fromCharCode(96 + n).repeat(12);
  const acct = (n: number, w7d: number, resetH: number, w5h?: number, reset5hH = 1): Acct => ({
    id: id(n),
    unread: false,
    w7d,
    ...(w5h !== undefined ? { w5h } : {}),
    reset5h: NOW + reset5hH * H,
    reset7d: NOW + resetH * H,
  });
  const pool: Pool = {
    accounts: [
      acct(1, 0.97, 35),
      acct(2, 1, 4),
      acct(3, 0.06, 112),
      acct(4, 0.61, 116),
      acct(5, 1, 10),
      acct(6, 0.58, 21, 0.18, 2.4),
      acct(7, 0, 161),
      acct(8, 0.99, 148),
    ],
    held: id(8),
    active: id(3),
    inbound: true,
  };

  test("held 8 at its switch-at: all three move to account 6, whose week refills first", () => {
    expect(switchDue(pool)).toBe(true);
    expect(answers(pool)).toEqual({ proxy: id(6), follow: id(6), sim: id(6) });
  });

  test("control: the stay-then-move rule of that build keeps the active account 3", () => {
    const r = selectAccount(
      pool.accounts.map((a, order) => ({
        ref: { provider: "native-anthropic" as const, id: a.id, label: a.id },
        order,
        enabled: true,
        usage: usageOf(a) ?? null,
        usageFailed: false,
        isActive: a.id === pool.active,
        ...(a.id === pool.held ? { heldByClaudeCode: true, servableByInbound: true } : {}),
      })),
      {
        now: NOW,
        switchAt: DEFAULT_SWITCH_AT,
        stayWhenAllOver: true,
        order: "expiry",
        exclude: [{ provider: "native-anthropic", id: pool.held, label: pool.held }],
      }
    );
    expect(r.kind === "selected" ? r.candidate.ref.id : null).toBe(id(3));
  });
});

describe("the switching order: how fresh the active account is no longer decides", () => {
  const pool = (activeAt: number, priority?: string[]): Pool => ({
    accounts: [
      { id: "b".repeat(12), unread: false, w7d: 0.2, reset5h: NOW + H, reset7d: NOW + 90 * H },
      // a and b refill in the same hour: the priority order decides between them.
      { id: "a".repeat(12), unread: false, w7d: 0.3, reset5h: NOW + H, reset7d: NOW + 90 * H },
      { id: "h".repeat(12), unread: false, w7d: 1, reset5h: NOW + H, reset7d: NOW + 70 * H },
    ],
    held: "h".repeat(12),
    active: "a".repeat(12),
    activeAt,
    inbound: true,
    ...(priority ? { priority } : {}),
  });

  test("an active account stale or fresh: all three take the first usable account in config order", () => {
    for (const at of [NOW - 3 * H, NOW - 10 * 60_000]) {
      const p = pool(at);
      expect(switchDue(p)).toBe(true);
      expect(answers(p)).toEqual({
        proxy: "b".repeat(12),
        follow: "b".repeat(12),
        sim: "b".repeat(12),
      });
    }
  });

  test("a pinned order: all three take its first usable account", () => {
    const p = pool(NOW - 3 * H, ["a".repeat(12), "h".repeat(12), "b".repeat(12)]);
    expect(answers(p)).toEqual({
      proxy: "a".repeat(12),
      follow: "a".repeat(12),
      sim: "a".repeat(12),
    });
  });
});

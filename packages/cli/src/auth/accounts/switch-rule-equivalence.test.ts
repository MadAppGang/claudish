import { test } from "bun:test";
import { finishView } from "./allowance/capacity.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./allowance/constants.js";
import { sticky } from "./allowance/strategies/sticky.js";
import {
  type FollowCandidate,
  heldSpentCause,
  liveFollowStep,
  nextFollowTarget,
} from "./claude-follow.js";
import { AccountPool, type AccountPoolOptions } from "./pool.js";
import { DEFAULT_SWITCH_AT } from "./types.js";

const NOW = 1_800_000_000_000;
const SEED = 0x5ca1ab1e;
const provider = "native-anthropic";
const slots = ["5h", "7d"] as const;
type Values = Partial<Record<(typeof slots)[number], number>>;
interface Row {
  id: string;
  used: Values;
  own: Values;
  /** Each window's reset: staggered, with ties, so the ranking by reset is exercised. */
  resets: Record<(typeof slots)[number], number>;
  exhaustedUntil?: number;
}
interface State {
  held: string;
  active: string;
  /** The pinned priority order; absent: config order. */
  priority?: string[];
  shared: { switchAt?: number; switchAtByWindow?: Values };
  rows: Row[];
}

function generator(initial: number) {
  let seed = initial;
  const int = (n: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % n;
  };
  const fraction = () => (1 + int(1000)) / 1000;
  return (i: number): State => {
    const size = 2 + int(7);
    const held = int(size);
    const shared = {
      switchAt: int(2) ? fraction() : undefined,
      switchAtByWindow: { "5h": int(2) ? fraction() : undefined },
    };
    const rows = Array.from({ length: size }, (_, index): Row => {
      const own: Values = {};
      const used: Values = {};
      for (const slot of slots) {
        if (int(3) === 0) own[slot] = fraction();
        const at =
          own[slot] ??
          (slot === "5h" ? shared.switchAtByWindow[slot] : undefined) ??
          shared.switchAt ??
          DEFAULT_SWITCH_AT;
        const readings = [
          0,
          1,
          at,
          Math.max(0, at - 0.001),
          Math.min(1, at + 0.001),
          fraction(),
          undefined,
        ];
        const value = i % 11 === 0 ? Math.max(at, fraction()) : readings[int(readings.length)];
        if (value !== undefined) used[slot] = value;
      }
      const resets = {
        "5h": NOW + (1 + int(5)) * 3_600_000,
        "7d": NOW + (1 + int(7)) * 86_400_000,
      };
      return { id: String(index), own, used, resets, exhaustedUntil: [NOW - 1, NOW + 1][int(8)] };
    });
    return {
      rows,
      held: String(held),
      active: String(int(size)),
      priority: int(2)
        ? rows
            .map((r) => ({ id: r.id, k: int(1000) }))
            .sort((a, b) => a.k - b.k)
            .map((x) => x.id)
        : undefined,
      shared,
    };
  };
}

function choices(s: State) {
  const item = {
    backend: "credentials-file" as const,
    configDir: "/test",
    service: "test",
    keychainAccount: "test",
  };
  const inboundFor = { item, inboundFingerprint: "test" };
  const rows: FollowCandidate[] = s.rows.map(({ id, own, used, resets, exhaustedUntil }) => {
    const windows = slots.flatMap((slot) =>
      used[slot] === undefined
        ? []
        : [{ slot, displayId: slot, usedFraction: used[slot], resetAt: resets[slot] }]
    );
    return {
      id,
      holder: id === s.held ? "claude-code" : "claudish",
      enabled: true,
      needsReauth: false,
      usage: windows.length ? { observedAt: NOW, windows } : null,
      maxUsageByWindow: own,
      exhaustedUntil,
    };
  });
  const accounts = Object.fromEntries(
    rows.map((row) => [
      row.id,
      {
        ...row,
        owner: row.holder,
        ...(row.id === s.held
          ? { heldItem: item, boundAccess: inboundFor.inboundFingerprint }
          : {}),
      },
    ])
  );
  // Only the two disk readers are doubles. Exercise the request's actual candidate and option builders, without leasing any credential.
  const pool = new AccountPool(provider, {
    registry: {
      snapshot: () => ({
        accounts: { [provider]: rows.map((row) => ({ ...row, label: row.id })) },
        settings: { [provider]: { ...s.shared, ...(s.priority ? { priority: s.priority } : {}) } },
      }),
    } as unknown as AccountPoolOptions["registry"],
    state: {
      read: () => ({
        kind: "ok",
        state: { providers: { [provider]: { accounts, active: s.active } } },
      }),
      ownershipSnapshot: () => ({ readable: true, accounts }),
    } as unknown as AccountPoolOptions["state"],
    now: () => NOW,
    // No measured order from a real accounts directory: only the pinned one in the state.
    env: { CLAUDISH_ACCOUNTS_DIR: "/nonexistent/switch-rule-equivalence" },
  });
  // biome-ignore lint/complexity/useLiteralKeys: exercise the private read-only evaluator without exposing a production API.
  const { selection } = pool["evaluate"]({ inboundFor }, pool.createSelectionContext());
  const target = nextFollowTarget(rows, s.held, NOW, s.shared, s.priority, s.active);
  const wanted = nextFollowTarget(
    rows,
    s.held,
    NOW,
    s.shared,
    s.priority,
    s.active,
    undefined,
    true
  );
  const step = liveFollowStep({
    now: NOW,
    setting: "on",
    accounts: rows.length,
    suspended: false,
    shared: s.shared,
    held: rows.find((r) => r.id === s.held)!,
    target,
    wanted,
  });
  const views = s.rows.map((r, order) =>
    finishView(
      {
        account: r.id,
        order,
        observedAt: NOW,
        maxUsageByWindow: r.own,
        exhaustedUntil: r.exhaustedUntil,
        beta: {},
        kappa: {},
        externalPerHour: { value: 0, quality: "calibrated", relSd: 0 },
        windows: slots.map((slot) => ({
          key: slot,
          slot,
          lengthMinutes: slot === "5h" ? 300 : 10080,
          remaining: r.used[slot] === undefined ? null : 1 - r.used[slot],
          resetAt: r.resets[slot],
          provenance: r.used[slot] === undefined ? "unknown" : "observed",
          semantics: "fixed-start",
          quantum: 0.01,
          rejected: false,
        })),
      },
      NOW
    )
  );
  const prediction = sticky.decide(
    {
      now: NOW,
      views,
      // The account the pool is sticky on, as the proxy's `state.json` active and the
      // follow's `active` read it: the three start from the same account.
      poolActive: s.active,
      thread: { account: null, lastSwitchAt: null, contextTokens: null },
      eligible: [],
    },
    null,
    {
      ...DEFAULT_ALLOWANCE_CONFIG,
      provider: "anthropic",
      ...(s.priority ? { priority: s.priority } : {}),
      thresholds: { ...s.shared, switchAt: s.shared.switchAt ?? DEFAULT_SWITCH_AT },
    }
  );
  const held = rows.find((r) => r.id === s.held)!;
  return {
    proxy:
      selection.kind === "selected" && !passThrough(selection) ? selection.candidate.ref.id : null,
    screen: step.kind === "switch" ? step.to : s.held,
    simulator: prediction.account,
    heldSpent: heldSpentCause({ ...s.shared, ...held }, NOW) !== null,
  };
}

/**
 * The proxy's `stayWhenAllOver` fallback: every account over its switch-at and the active one at
 * its limit, so the request goes out on Claude Code's own login (the held account, servable by the
 * inbound bearer) and the pool chooses nothing. The simulator has no inbound request to forward and
 * answers null there; both mean no account of the pool can take over.
 */
function passThrough(selection: {
  reason: string;
  candidate: { isActive?: boolean; servableByInbound?: boolean };
}) {
  return (
    selection.reason === "sticky" &&
    selection.candidate.isActive !== true &&
    selection.candidate.servableByInbound === true
  );
}

function* reductions(s: State): Generator<State> {
  for (const row of s.rows) {
    if (s.rows.length > 2 && row.id !== s.held && row.id !== s.active)
      yield {
        ...s,
        rows: s.rows.filter((r) => r !== row),
        ...(s.priority ? { priority: s.priority.filter((id) => id !== row.id) } : {}),
      };
    for (const field of ["used", "own"] as const)
      for (const slot of slots) {
        if (row[field][slot] === undefined) continue;
        const values = { ...row[field] };
        delete values[slot];
        yield { ...s, rows: s.rows.map((r) => (r === row ? { ...r, [field]: values } : r)) };
      }
    if (row.exhaustedUntil !== undefined)
      yield {
        ...s,
        rows: s.rows.map((r) => (r === row ? { ...r, exhaustedUntil: undefined } : r)),
      };
  }
  if (s.active !== s.held) yield { ...s, active: s.held };
  if (s.priority !== undefined) yield { ...s, priority: undefined };
  if (Object.keys(s.shared).length) yield { ...s, shared: {} };
}

/**
 * Where the three answers mean different things, compared on what they share:
 * - "No account chosen" is staying put: the proxy's `none` (or its pass-through on Claude Code's own
 *   login, {@link passThrough}) and the simulator's null leave the pool
 *   on its active account (nothing can serve; the request is refused or the path blocks), so both
 *   read as `active`.
 * - The screen moves Claude Code's login off a spent held account, and back to a higher account in
 *   the priority order while the held one serves (`liveFollowStep`, priority fill's return): it is
 *   compared against the proxy's choice every time; a proxy with no account means the screen
 *   stays.
 */
function disagreement(s: State) {
  const { proxy, screen, simulator } = choices(s);
  const proxyOn = proxy ?? s.active;
  const simulatorOn = simulator ?? s.active;
  const screenDiffers = screen !== (proxy ?? s.held);
  return `${screenDiffers}:${proxyOn !== simulatorOn}`;
}

test("4,096 seeded Claude pools agree on the first account", () => {
  const generate = generator(SEED);
  let first: { state: State; index: number; signature: string } | undefined;
  let failures = 0;
  for (let i = 0; i < 4096; i++) {
    const state = generate(i);
    const signature = disagreement(state);
    if (signature !== "false:false") {
      failures++;
      first ??= { state, index: i, signature };
    }
  }
  if (!first) return;
  let state = first.state;
  for (;;) {
    const smaller = Array.from(reductions(state)).find((s) => disagreement(s) === first.signature);
    if (!smaller) break;
    state = smaller;
  }
  throw new Error(
    `${failures}/4096 disagree; seed ${SEED}, case ${first.index}\n${JSON.stringify(state)}\n${JSON.stringify(choices(state))}`
  );
});

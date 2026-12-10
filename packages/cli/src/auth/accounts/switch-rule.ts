/**
 * The switching rule's answer for one pool, read without a Keychain grant: the
 * account it would move to next, and the switch-at in force per window for the
 * pool and for each account. The MCP `allowance_status` render reads it; it
 * holds no grant, so it cannot ask Claude Code's login item who it holds.
 *
 * Claude: who Claude Code holds is the newest `item-login` ledger row for this
 * process's item (`claudeCodeItemBinding`, paths only), observed at most
 * {@link HELD_OBSERVATION_MAX_AGE_MS} ago. No row, an older one, or one naming
 * a login claudish does not know: held is unknown and there is no next account,
 * never a guess. Each account's reading is the newer of its `state.json` usage
 * and its latest `snapshot` row. The next account is then `nextFollowTarget`
 * over `followCandidatesOf`, the rule the switch screen's follow runs.
 *
 * Codex: held is the pool's active account; the next account is what
 * `selectAccount` answers as `first-under-threshold` with it excluded.
 *
 * Windows are named `5h` and `7d`. A Claude slot already is. A Codex slot is
 * positional, so each is named by its length on the latest reading (six hours
 * or less is `5h`).
 */

import { claudeCodeItemBinding } from "../claude-code-facts.js";
import { getAllowanceService } from "./allowance-service.js";
import type { Thresholds } from "./claude-follow-trigger.js";
import { type FollowRow, followCandidatesOf, nextFollowTarget } from "./claude-follow.js";
import { ATTRIBUTION_MAX_GAP_MS } from "./harness-usage/attribution.js";
import { itemKeyOf } from "./harness-usage/item-login.js";
import { readLedger } from "./ledger/ledger-reader.js";
import type { LedgerRow } from "./ledger/ledger-row.js";
import {
  type AccountCandidate,
  type AllowanceRank,
  type SelectOptions,
  selectAccount,
  thresholdFor,
} from "./policy.js";
import { type AccountDescription, getAccountPool } from "./pool.js";
import { priorityFor } from "./priority.js";
import { getAccountRegistry } from "./registry.js";
import { getStateStore } from "./state-store.js";
import { stickyAccountOf } from "./sticky-account.js";
import {
  type AccountProvider,
  DEFAULT_SWITCH_AT,
  type UsageSnapshot,
  type UsageWindow,
} from "./types.js";

export type SwitchWindow = "5h" | "7d";

/**
 * An `item-login` observation older than this names no held account. It is
 * the transcript attribution's bracket: the switch screen writes a `read` row
 * every 60 s while open and a native request an `inbound` row at most once a
 * minute, so a Claude Code in use is observed far more often; past 2 h a
 * `/login` claudish never saw is as likely as not.
 */
export const HELD_OBSERVATION_MAX_AGE_MS = ATTRIBUTION_MAX_GAP_MS;

export interface SwitchFacts {
  provider: AccountProvider;
  /** The account the harness spends now; null when unknown. Codex: the active account. */
  held: { accountId: string; observedAt: number | null } | null;
  /** The switching rule's next account; null when held is unknown or no account is under its switch-at. */
  nextAccountId: string | null;
  switchAt: {
    /** In force for each window with no account value. */
    pool: Record<SwitchWindow, number>;
    /** In force for each account and window: its own value, else the pool's. */
    accounts: Record<string, Record<SwitchWindow, number>>;
    /** Each account's own values only; an account with none is absent. */
    own: Record<string, Partial<Record<SwitchWindow, number>>>;
  };
}

export type SwitchRow = FollowRow & Pick<AccountDescription, "isActive" | "stateFailed">;

const SHORT_WINDOW_MAX_MIN = 360;

/** The slot each named window reads, from the readings that know a length. */
function codexSlots(usages: readonly (UsageSnapshot | undefined)[]): Record<SwitchWindow, string> {
  const slots: Record<SwitchWindow, string> = { "5h": "secondary", "7d": "primary" };
  for (const usage of usages) {
    for (const w of usage?.windows ?? []) {
      if (w.lengthMinutes === undefined) continue;
      slots[w.lengthMinutes <= SHORT_WINDOW_MAX_MIN ? "5h" : "7d"] = w.slot;
    }
  }
  return slots;
}

/** A `snapshot` row's windows as a reading. */
function usageOfSnapshot(row: Extract<LedgerRow, { kind: "snapshot" }>): UsageSnapshot {
  const windows: UsageWindow[] = row.windows.map((w) => {
    const slot = w.slot ?? w.key;
    return {
      slot,
      displayId: slot,
      usedFraction: w.usedFraction,
      ...(typeof w.lengthMinutes === "number" ? { lengthMinutes: w.lengthMinutes } : {}),
      ...(typeof w.resetAt === "number" ? { resetAt: w.resetAt } : {}),
    };
  });
  return { windows, observedAt: row.at };
}

/**
 * Pure: the switching rule over `rows` (config order) and the ledger rows read.
 * `item` is the ledger key of this process's login item (`itemKeyOf`), null
 * when it has none.
 */
export function switchFactsOf(o: {
  provider: AccountProvider;
  rows: readonly SwitchRow[];
  ledger: readonly LedgerRow[];
  item: string | null;
  shared: Thresholds;
  now: number;
  /** The priority order (pinned, else measured); absent: config order. */
  priority?: readonly string[];
  /** The configured strategy's ranker (`ebr`, `lookahead`); absent: sticky. */
  rankFor?: (options: SelectOptions) => AllowanceRank | undefined;
  /** `state.json`'s `activeAt`: how fresh the active account is (`stickyAccountOf`). */
  activeAt?: number | null;
}): SwitchFacts {
  const latest = new Map<string, UsageSnapshot>();
  for (const row of o.ledger) {
    if (row.kind !== "snapshot" || row.provider !== o.provider || row.at > o.now) continue;
    const prior = latest.get(row.accountId);
    if (!prior || row.at >= prior.observedAt) latest.set(row.accountId, usageOfSnapshot(row));
  }
  const rows: SwitchRow[] = o.rows.map((row) => {
    const snap = latest.get(row.ref.id);
    const own = row.state.usage;
    if (!snap || (own && own.observedAt >= snap.observedAt)) return row;
    return { ...row, state: { ...row.state, usage: snap } };
  });

  const slots: Record<SwitchWindow, string> =
    o.provider === "openai-codex"
      ? codexSlots(rows.map((row) => row.state.usage))
      : { "5h": "5h", "7d": "7d" };
  const at = (own?: Record<string, number>): Record<SwitchWindow, number> => ({
    "5h": thresholdFor(slots["5h"], o.shared, own),
    "7d": thresholdFor(slots["7d"], o.shared, own),
  });
  const accounts: Record<string, Record<SwitchWindow, number>> = {};
  const own: Record<string, Partial<Record<SwitchWindow, number>>> = {};
  for (const row of rows) {
    accounts[row.ref.id] = at(row.record.maxUsageByWindow);
    const mine: Partial<Record<SwitchWindow, number>> = {};
    for (const w of ["5h", "7d"] as const) {
      const value = row.record.maxUsageByWindow?.[slots[w]];
      if (value !== undefined) mine[w] = value;
    }
    if (Object.keys(mine).length > 0) own[row.ref.id] = mine;
  }
  const switchAt = { pool: at(), accounts, own };

  if (o.provider === "native-anthropic") {
    let observed: { accountId: string | null; at: number } | undefined;
    for (const row of o.ledger) {
      if (row.kind !== "item-login" || row.item !== o.item || row.at > o.now) continue;
      if (!observed || row.at >= observed.at) observed = { accountId: row.accountId, at: row.at };
    }
    const known =
      o.item !== null &&
      observed !== undefined &&
      observed.accountId !== null &&
      o.now - observed.at <= HELD_OBSERVATION_MAX_AGE_MS &&
      rows.some((row) => row.ref.id === observed?.accountId);
    if (!known || !observed?.accountId) {
      return { provider: o.provider, held: null, nextAccountId: null, switchAt };
    }
    return {
      provider: o.provider,
      held: { accountId: observed.accountId, observedAt: observed.at },
      nextAccountId: nextFollowTarget(
        followCandidatesOf(rows),
        observed.accountId,
        o.now,
        o.shared,
        o.priority,
        // The sticky account as the proxy keeps it: a stale active one gives way to the held one.
        stickyAccountOf({
          active: rows.find((row) => row.isActive)?.ref.id ?? null,
          activeAt: o.activeAt ?? null,
          spending: null,
          held: observed.accountId,
          now: o.now,
        }),
        o.rankFor
      ),
      switchAt,
    };
  }

  const active = rows.find((row) => row.isActive);
  const candidates = rows.map(
    (row, order): AccountCandidate => ({
      ref: row.ref,
      order,
      enabled: row.record.enabled !== false,
      usage: row.state.usage ?? null,
      usageFailed: row.stateFailed,
      isActive: false,
      ...(row.state.exhaustedUntil !== undefined
        ? { exhaustedUntil: row.state.exhaustedUntil }
        : {}),
      ...(row.record.maxUsageByWindow ? { maxUsageByWindow: row.record.maxUsageByWindow } : {}),
    })
  );
  const options: SelectOptions = {
    now: o.now,
    ...o.shared,
    ...(o.priority ? { priority: o.priority } : {}),
    ...(active ? { exclude: [active.ref] } : {}),
  };
  const rank = o.rankFor?.(options);
  const result = selectAccount(candidates, rank ? { ...options, rank } : options);
  const ranked = rank !== undefined && result.kind === "selected" && result.reverted === undefined;
  return {
    provider: o.provider,
    held: active ? { accountId: active.ref.id, observedAt: null } : null,
    nextAccountId:
      result.kind === "selected" && (ranked || result.reason === "first-under-threshold")
        ? result.candidate.ref.id
        : null,
    switchAt,
  };
}

/**
 * The pool's switch-at values: the ones the user set, and for the Claude pool its 99 % default
 * when none is set (Codex leaves its default to `thresholdFor`).
 */
/** The order the rule fills `provider`'s accounts in, as an option; none without one. */
function priorityOption(
  provider: AccountProvider,
  env: NodeJS.ProcessEnv
): { priority?: readonly string[] } {
  const priority = priorityFor(provider, getAccountRegistry().settingsFor(provider).priority, env);
  return priority ? { priority } : {};
}

export function sharedThresholdsOf(provider: AccountProvider): Thresholds {
  const entry = getAccountRegistry().snapshot(provider).settings[provider];
  return {
    ...(entry?.switchAt !== undefined
      ? { switchAt: entry.switchAt }
      : provider === "native-anthropic"
        ? { switchAt: DEFAULT_SWITCH_AT }
        : {}),
    ...(entry?.switchAtByWindow ? { switchAtByWindow: entry.switchAtByWindow } : {}),
  };
}

/**
 * The switching rule for `provider` as it stands at `now`: the account list,
 * `state.json` and the last {@link HELD_OBSERVATION_MAX_AGE_MS} of the ledger.
 * No Keychain read. Throws when the account list cannot be read.
 */
export async function readSwitchFacts(
  provider: AccountProvider,
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env
): Promise<SwitchFacts> {
  const shared = sharedThresholdsOf(provider);
  const rows = getAccountPool(provider).describe().accounts;
  const binding = provider === "native-anthropic" ? claudeCodeItemBinding(env) : null;
  const ledger = await readLedger({
    sinceMs: now - HELD_OBSERVATION_MAX_AGE_MS,
    source: "raw",
    env,
  });
  return switchFactsOf({
    provider,
    rows,
    activeAt: getStateStore().read().state.providers[provider]?.activeAt ?? null,
    ledger: ledger.rows,
    item: binding ? itemKeyOf(binding) : null,
    shared,
    now,
    ...priorityOption(provider, env),
    rankFor: (options) => getAllowanceService().followRanker(provider, options),
  });
}

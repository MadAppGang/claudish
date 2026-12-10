/**
 * The priority order of a provider's accounts: the order the switching rule
 * fills them in (`policy.ts`, priority fill).
 *
 * - **Pinned**: `subscriptionAccounts.<provider>.priority`, written only by
 *   {@link setPriority} (a permutation of the enabled accounts). It wins.
 *   Clearing it (`null`) goes back to the measured order.
 * - **Measured**: the allowance each account gives per week, most first,
 *   written by the forecast run to `priority-measured.json` (ids and numbers
 *   only). Two accounts change places only when the gap between them is larger
 *   than both estimates' uncertainty, so the order does not flip as readings
 *   arrive.
 * - **Neither**: config order (the rule's own fallback).
 *
 * An enabled account the order does not name goes after every named one; a
 * named id that is no longer configured is ignored.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "./atomic-write.js";
import { mutateAccountsConfig } from "./config-lock.js";
import { accountIdFits } from "./ledger/ledger-row.js";
import { accountsDir } from "./paths.js";
import type { AccountProvider, SubscriptionAccountsEntry } from "./types.js";

/** One account's measured weekly allowance, in weighted tokens. */
export interface WeeklyMeasure {
  id: string;
  /** Position in the account list. */
  order: number;
  /** Weighted tokens per week; null when not measured. */
  weekly: number | null;
  /** Relative standard deviation of `weekly`; null when unknown. */
  relSd: number | null;
}

export interface MeasuredPriority {
  at: number;
  order: string[];
  weeklyTokens: Record<string, number>;
}

export function measuredPriorityPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(accountsDir(env), "priority-measured.json");
}

/** `b` gives clearly more than `a`: by more than either estimate's own uncertainty. */
function clearlyMore(a: WeeklyMeasure, b: WeeklyMeasure): boolean {
  if (b.weekly === null) return false;
  if (a.weekly === null) return true;
  const uncertainty = Math.max((a.relSd ?? 0) * a.weekly, (b.relSd ?? 0) * b.weekly);
  return b.weekly - a.weekly > uncertainty;
}

/**
 * The measured order: most weekly allowance first, an unmeasured account after
 * every measured one. Starting from `previous` (then config order for accounts
 * it does not name), two neighbours swap only when the lower one gives clearly
 * more, so a gap within the uncertainty keeps the order it had.
 */
export function measuredOrder(
  measures: readonly WeeklyMeasure[],
  previous: readonly string[] = []
): string[] {
  const at = new Map(previous.map((id, i) => [id, i]));
  const list = [...measures].sort(
    (a, b) =>
      (at.get(a.id) ?? previous.length + a.order) - (at.get(b.id) ?? previous.length + b.order)
  );
  for (let pass = 0; pass < list.length; pass++) {
    let swapped = false;
    for (let i = 0; i + 1 < list.length; i++) {
      const a = list[i] as WeeklyMeasure;
      const b = list[i + 1] as WeeklyMeasure;
      if (clearlyMore(a, b)) {
        list[i] = b;
        list[i + 1] = a;
        swapped = true;
      }
    }
    if (!swapped) break;
  }
  return list.map((m) => m.id);
}

/** Writes the measured order of `provider`. A failure is swallowed: the rule falls back. */
export function writeMeasuredPriority(
  env: NodeJS.ProcessEnv,
  provider: AccountProvider,
  value: MeasuredPriority
): void {
  try {
    const order = value.order.filter((id) => accountIdFits(provider, id));
    const weeklyTokens = Object.fromEntries(
      Object.entries(value.weeklyTokens).filter(
        ([id, n]) => accountIdFits(provider, id) && Number.isFinite(n) && n >= 0
      )
    );
    let all: Record<string, unknown> = {};
    try {
      const raw = JSON.parse(readFileSync(measuredPriorityPath(env), "utf8")) as Record<
        string,
        unknown
      >;
      if (raw.version === 1 && raw.providers && typeof raw.providers === "object") {
        all = raw.providers as Record<string, unknown>;
      }
    } catch {
      /* no file yet */
    }
    all[provider] = { at: value.at, order, weeklyTokens };
    atomicWriteFileSync(
      measuredPriorityPath(env),
      `${JSON.stringify({ version: 1, providers: all })}\n`
    );
  } catch {
    /* the rule falls back to config order */
  }
}

/** The measured order of `provider`, or null when none was written. */
export function readMeasuredPriority(
  env: NodeJS.ProcessEnv,
  provider: AccountProvider
): MeasuredPriority | null {
  try {
    const raw = JSON.parse(readFileSync(measuredPriorityPath(env), "utf8")) as {
      version?: unknown;
      providers?: Record<string, { at?: unknown; order?: unknown; weeklyTokens?: unknown }>;
    };
    const p = raw.version === 1 ? raw.providers?.[provider] : undefined;
    if (!p || typeof p.at !== "number" || !Array.isArray(p.order)) return null;
    const order = p.order.filter(
      (id): id is string => typeof id === "string" && accountIdFits(provider, id)
    );
    const weeklyTokens: Record<string, number> = {};
    if (p.weeklyTokens && typeof p.weeklyTokens === "object") {
      for (const [id, n] of Object.entries(p.weeklyTokens as Record<string, unknown>)) {
        if (accountIdFits(provider, id) && typeof n === "number" && Number.isFinite(n)) {
          weeklyTokens[id] = n;
        }
      }
    }
    return { at: p.at, order, weeklyTokens };
  } catch {
    return null;
  }
}

let measuredMemo: {
  path: string;
  stamp: string;
  provider: string;
  value: MeasuredPriority | null;
} | null = null;

/**
 * {@link readMeasuredPriority}, read again only when the file changed: the request path asks on
 * every selection, and a stat is all an unchanged file costs. The stamp is the inode, size and
 * mtime: the writer replaces the file, so two writes in one millisecond still differ.
 */
export function cachedMeasuredPriority(
  env: NodeJS.ProcessEnv,
  provider: AccountProvider
): MeasuredPriority | null {
  const path = measuredPriorityPath(env);
  let stamp: string;
  try {
    const st = statSync(path);
    stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
  const memo = measuredMemo;
  if (memo && memo.path === path && memo.stamp === stamp && memo.provider === provider) {
    return memo.value;
  }
  const value = readMeasuredPriority(env, provider);
  measuredMemo = { path, stamp, provider, value };
  return value;
}

/** The order the rule uses for `provider`: its pin, else its measured order, else none. */
export function priorityFor(
  provider: AccountProvider,
  pinned: readonly string[] | undefined,
  env: NodeJS.ProcessEnv = process.env
): readonly string[] | undefined {
  if (pinned && pinned.length > 0) return pinned;
  return resolvePriority(undefined, cachedMeasuredPriority(env, provider));
}

/** The order the rule uses: the pin, else the measured order, else undefined (config order). */
export function resolvePriority(
  pinned: readonly string[] | undefined,
  measured: MeasuredPriority | null
): readonly string[] | undefined {
  if (pinned && pinned.length > 0) return pinned;
  if (measured && measured.order.length > 0) return measured.order;
  return undefined;
}

/** The Claude pool's measured order, for the account selector (no forecast is run). */
export function measuredClaudePriority(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const m = readMeasuredPriority(env, "native-anthropic");
  return m && m.order.length > 0 ? m.order : null;
}

const enabledIds = (entry: SubscriptionAccountsEntry) =>
  entry.accounts.filter((a) => a.enabled !== false).map((a) => a.id);

/** Why `order` cannot be pinned for `entry`, or null when it can. */
export function priorityRefusal(
  entry: SubscriptionAccountsEntry,
  order: readonly string[]
): string | null {
  const enabled = enabledIds(entry);
  const known = new Set(entry.accounts.map((a) => a.id));
  const seen = new Set<string>();
  for (const id of order) {
    if (!known.has(id)) return `no account has id ${id}`;
    if (!enabled.includes(id)) return `account ${id} is disabled`;
    if (seen.has(id)) return `account ${id} is listed twice`;
    seen.add(id);
  }
  const missing = enabled.filter((id) => !seen.has(id));
  if (missing.length > 0) return `the order leaves out ${missing.join(", ")}`;
  return null;
}

/**
 * Pin the priority order of `provider` (a permutation of its enabled accounts),
 * or clear the pin with null. One config transaction; the generation moves only
 * on a change. Throws on an order that is not a permutation. The caller
 * invalidates the registry.
 */
export function setPriority(
  configPath: () => string,
  provider: AccountProvider,
  order: readonly string[] | null
): { changed: boolean; lines: string[] } {
  let lines: string[] = [];
  const changed = mutateAccountsConfig(configPath(), provider, (entry) => {
    if (order === null) {
      delete entry.priority;
      lines = ["Priority order cleared: claudish fills accounts in the order it measured."];
      return;
    }
    const refusal = priorityRefusal(entry, order);
    if (refusal) throw new Error(`Cannot save this priority order: ${refusal}.`);
    entry.priority = [...order];
    const label = (id: string) => entry.accounts.find((a) => a.id === id)?.label ?? id;
    lines = [
      `Priority order pinned: ${order.map((id, i) => `${i + 1}. ${label(id)}`).join(", ")}.`,
    ];
  });
  return { changed, lines };
}

/** {@link setPriority} for the Claude pool. */
export function setClaudePriority(
  configPath: () => string,
  order: readonly string[] | null
): { changed: boolean; lines: string[] } {
  return setPriority(configPath, "native-anthropic", order);
}

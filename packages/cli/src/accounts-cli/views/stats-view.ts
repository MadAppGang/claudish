/**
 * `claudish stats`: what was spent, per account, read from the usage ledger
 * (`ledger-reader.ts`). It never reads `state.json`: `usage` answers "what is
 * left now", `stats` answers "what was spent".
 *
 * Outcomes come from response rows. A day the compactor has already rolled up
 * holds hourly rollups instead, which carry counts and tokens but no outcome;
 * their requests are counted as `summarized`.
 */

import { type LedgerRow, isTrafficRow } from "../../auth/accounts/ledger/ledger-row.js";
import { resolveProvider } from "../capabilities.js";
import { dim, strong, warn } from "./usage-view.js";

export interface AccountStats {
  accountId: string;
  label: string | null;
  requests: number;
  outcomes: { ok: number; quota: number; other: number; summarized: number };
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  models: string[];
  first: number | null;
  last: number | null;
  quotaEvents: number;
}

export interface ProviderStats {
  provider: string;
  accounts: AccountStats[];
  /** Intervals in which no account of the provider could serve. */
  noEligible: { intervals: number; minutes: number };
}

function blankAccount(accountId: string): AccountStats {
  return {
    accountId,
    label: null,
    requests: 0,
    outcomes: { ok: 0, quota: 0, other: 0, summarized: 0 },
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    models: [],
    first: null,
    last: null,
    quotaEvents: 0,
  };
}

function seen(stats: AccountStats, at: number, model: string): void {
  stats.first = stats.first === null ? at : Math.min(stats.first, at);
  stats.last = stats.last === null ? at : Math.max(stats.last, at);
  if (!stats.models.includes(model)) stats.models.push(model);
}

/** Pure: the provider's rows folded per account, in order of first appearance. */
export function aggregateStats(
  rows: readonly LedgerRow[],
  provider: string,
  o: { now: number; onlyId?: string }
): ProviderStats {
  const accounts = new Map<string, AccountStats>();
  const noEligible = { intervals: 0, minutes: 0 };
  const account = (id: string) => {
    let stats = accounts.get(id);
    if (!stats) {
      stats = blankAccount(id);
      accounts.set(id, stats);
    }
    return stats;
  };
  for (const row of rows) {
    // Readings, item logins and Claude Code's own usage are not traffic claudish served.
    if (row.provider !== provider || !isTrafficRow(row)) continue;
    if (row.kind === "no-eligible") {
      noEligible.intervals++;
      noEligible.minutes += Math.max(0, ((row.until ?? o.now) - row.at) / 60_000);
      continue;
    }
    if (o.onlyId !== undefined && row.accountId !== o.onlyId) continue;
    const stats = account(row.accountId);
    if (row.kind === "response") {
      stats.requests++;
      if (row.label) stats.label = row.label;
      if (row.outcome === "ok") stats.outcomes.ok++;
      else if (row.outcome === "quota") {
        stats.outcomes.quota++;
        stats.quotaEvents++;
      } else stats.outcomes.other++;
      stats.tokens.input += row.inTok;
      stats.tokens.output += row.outTok;
      stats.tokens.cacheRead += row.cacheReadTok;
      stats.tokens.cacheWrite += row.cacheWriteTok;
      seen(stats, row.at, row.model);
    } else {
      stats.requests += row.n;
      stats.outcomes.summarized += row.n;
      stats.tokens.input += row.tokens.input;
      stats.tokens.output += row.tokens.output;
      stats.tokens.cacheRead += row.tokens.cacheRead;
      stats.tokens.cacheWrite += row.tokens.cacheWrite;
      seen(stats, row.hour, row.model);
    }
  }
  noEligible.minutes = Math.round(noEligible.minutes);
  return { provider, accounts: [...accounts.values()], noEligible };
}

function shortTime(at: number): string {
  return new Date(at).toISOString().replace("T", " ").slice(0, 16);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** The provider's name as the user types it. */
function displayName(provider: string): string {
  return resolveProvider(provider)?.key ?? provider;
}

export function renderStats(stats: ProviderStats, labels: ReadonlyMap<string, string>): string[] {
  const name = displayName(stats.provider);
  if (stats.accounts.length === 0 && stats.noEligible.intervals === 0) {
    return ["", `${name}: no usage records yet.`];
  }
  const lines = ["", strong(name)];
  for (const a of stats.accounts) {
    const label = labels.get(a.accountId) ?? a.label ?? a.accountId;
    const parts = [`${a.outcomes.ok} ok`, `${a.outcomes.quota} quota`];
    if (a.outcomes.other > 0) parts.push(`${a.outcomes.other} other`);
    if (a.outcomes.summarized > 0) parts.push(`${a.outcomes.summarized} summarized`);
    lines.push(`  ${strong(label)}  ${plural(a.requests, "request")}: ${parts.join(", ")}`);
    lines.push(
      `      ${dim(
        `tokens: ${a.tokens.input} in, ${a.tokens.output} out, ${a.tokens.cacheRead} cache read, ` +
          `${a.tokens.cacheWrite} cache write`
      )}`
    );
    if (a.models.length > 0) lines.push(`      ${dim(`models: ${a.models.join(", ")}`)}`);
    if (a.first !== null && a.last !== null) {
      lines.push(`      ${dim(`first ${shortTime(a.first)} UTC · last ${shortTime(a.last)} UTC`)}`);
    }
    if (a.quotaEvents > 0) lines.push(`      ${warn(plural(a.quotaEvents, "quota rejection"))}`);
  }
  if (stats.noEligible.intervals > 0) {
    lines.push(
      `  ${warn(
        `no eligible account: ${plural(stats.noEligible.intervals, "interval")}, ${stats.noEligible.minutes} min`
      )}`
    );
  }
  return lines;
}

/**
 * The stats of `provider` since `sinceMs` ago (all records when absent), for
 * one account or all, as lines or the aggregate object.
 */
export async function statsOutput(
  provider: string,
  onlyId: string | undefined,
  o: {
    json: boolean;
    sinceMs?: number;
    now?: number;
    env?: NodeJS.ProcessEnv;
    labels?: ReadonlyMap<string, string>;
  }
): Promise<string[] | object> {
  const now = o.now ?? Date.now();
  const { readLedger } = await import("../../auth/accounts/ledger/ledger-reader.js");
  const { rows } = await readLedger({
    sinceMs: o.sinceMs === undefined ? 0 : now - o.sinceMs,
    ...(o.env ? { env: o.env } : {}),
  });
  const stats = aggregateStats(rows, provider, {
    now,
    ...(onlyId === undefined ? {} : { onlyId }),
  });
  return o.json ? stats : renderStats(stats, o.labels ?? new Map());
}

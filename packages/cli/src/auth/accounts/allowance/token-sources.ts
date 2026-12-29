/**
 * Where the model's token figures come from: one list of sources, each what one ledger recorded.
 * **Pure**. Every reader of demand, of an account's served tokens and of the hours not known takes
 * the sources added up (`tokenUse`), so what is measured does not depend on how many there are.
 */

import type { AccountId, AllowanceState, HourBucket, Ms } from "./types.js";

export interface TokenSource {
  /** Tokens per hour, ascending. */
  demand: readonly HourBucket[];
  /** Tokens served by account, each list ascending. */
  served: Readonly<Record<AccountId, readonly { at: Ms; cu: number }[]>>;
  /** The first hour recorded; null: nothing yet, or not known apart from `demand`. */
  recordedFrom: Ms | null;
  /** The hours whose use was not all read. */
  unknown: readonly { from: Ms; to: Ms }[];
  /** Since when the pool is blocked, while it still is. */
  censorOpenAt: Ms | null;
}

/** The sources of `s`: the ledger of this machine. */
export function tokenSources(s: AllowanceState): TokenSource[] {
  return [
    {
      demand: s.demand,
      served: Object.fromEntries(Object.entries(s.accounts).map(([id, a]) => [id, a.served ?? []])),
      recordedFrom: s.recordedFrom ?? null,
      unknown: s.unknown ?? [],
      censorOpenAt: s.censorOpenAt,
    },
  ];
}

/** Overlapping spans joined, ascending. */
function joined(spans: readonly { from: Ms; to: Ms }[]): { from: Ms; to: Ms }[] {
  const out: { from: Ms; to: Ms }[] = [];
  for (const span of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else out.push({ ...span });
  }
  return out;
}

/** The hours of several sources added up. A blocked pool is blocked for all of them at once. */
function addedHours(sources: readonly TokenSource[]): HourBucket[] {
  const byHour = new Map<Ms, HourBucket>();
  for (const b of sources.flatMap((x) => x.demand)) {
    const sum = byHour.get(b.hour);
    if (!sum) {
      byHour.set(b.hour, { ...b });
      continue;
    }
    if (sum.tokens !== undefined || b.tokens !== undefined)
      sum.tokens = (sum.tokens ?? sum.cu) + (b.tokens ?? b.cu);
    sum.cu += b.cu;
    sum.n += b.n;
    sum.censoredMinutes = Math.max(sum.censoredMinutes, b.censoredMinutes);
    if (b.noAccountCu !== undefined) sum.noAccountCu = (sum.noAccountCu ?? 0) + b.noAccountCu;
  }
  return [...byHour.values()].sort((a, b) => a.hour - b.hour);
}

const least = (values: readonly (Ms | null)[]): Ms | null => {
  const known = values.filter((v) => v !== null);
  return known.length > 0 ? Math.min(...known) : null;
};

/**
 * Several sources as one: their tokens added up, and an hour known only where every one of them
 * knows it. A single source is returned as it is.
 */
export function mergeSources(sources: readonly TokenSource[]): TokenSource {
  const [first, ...rest] = sources;
  if (first && rest.length === 0) return first;
  const served: Record<AccountId, { at: Ms; cu: number }[]> = {};
  for (const [id, list] of sources.flatMap((x) => Object.entries(x.served))) {
    served[id] = [...(served[id] ?? []), ...list];
  }
  for (const list of Object.values(served)) list.sort((a, b) => a.at - b.at);
  const starts = sources.flatMap((x) => (x.recordedFrom === null ? [] : [x.recordedFrom]));
  return {
    demand: addedHours(sources),
    served,
    recordedFrom: starts.length > 0 ? Math.max(...starts) : null,
    unknown: joined(sources.flatMap((x) => x.unknown)),
    censorOpenAt: least(sources.map((x) => x.censorOpenAt)),
  };
}

/** What the model reads as the pool's tokens: every source of `s` added up. */
export function tokenUse(s: AllowanceState): TokenSource {
  return mergeSources(tokenSources(s));
}

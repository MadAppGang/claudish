/**
 * Where the forecast history is written (`forecast-history.ts` is pure): a
 * `forecast` ledger row each time a Claude report's forecast changes
 * materially, and an `outcome` row at each real switch, measured against the
 * forecasts current 1 h, 6 h and 24 h before it. Each also becomes one stats
 * event (`recordStats` applies the stats consent; the ledger row is written
 * either way). Never throws: a record, never a decision.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { recordStats } from "../../stats.js";
import type { AllowanceReport } from "./allowance-report-schema.js";
import { atomicWriteFileSync } from "./atomic-write.js";
import { withFileLock } from "./file-lock.js";
import type { FollowRefusalKind } from "./follow-refusal-kinds.js";
import {
  type ForecastRow,
  type StatsPool,
  type SwitchKind,
  forecastRowOf,
  forecastStatsOf,
  materialChanges,
  outcomeRowOf,
  outcomeStatsOf,
  storableId,
} from "./forecast-history.js";
import { readLedger } from "./ledger/ledger-reader.js";
import { LEDGER_ROW_VERSION, type LedgerRow, type SwitchWhy } from "./ledger/ledger-row.js";
import { appendUsageRow } from "./ledger/ledger-writer.js";
import { accountsDir } from "./paths.js";
import { getAccountRegistry } from "./registry.js";
import { usageStore } from "./usage-store/usage-store.js";

const PROVIDER = "native-anthropic" as const;
const HOUR_MS = 3_600_000;
/** The outcome measures against forecasts up to 24 h old; a margin for the latest before that. */
const HISTORY_MS = 25 * HOUR_MS;

/**
 * The last forecast row written, shared by every process (two screens, the proxy): a small file
 * beside the ledger, compared and replaced under a lock, so a forecast is written once however
 * many processes draw it.
 */
function lastPath(env: NodeJS.ProcessEnv): string {
  return join(accountsDir(env), "forecast-last.json");
}

function readLast(env: NodeJS.ProcessEnv): ForecastRow | null | undefined {
  try {
    const raw = JSON.parse(readFileSync(lastPath(env), "utf8")) as { row?: unknown };
    return raw.row && typeof raw.row === "object" ? (raw.row as ForecastRow) : null;
  } catch {
    return undefined;
  }
}

function poolOf(): StatsPool {
  const records = getAccountRegistry().listAccounts(PROVIDER);
  return {
    provider: PROVIDER,
    order: records.map((r) => r.id),
    plans: Object.fromEntries(
      records.map((r) => [
        r.id,
        r.identity?.planName ?? r.identity?.rateLimitTier ?? r.identity?.plan ?? null,
      ])
    ),
  };
}

function forecastOfRow(row: LedgerRow): ForecastRow | null {
  if (row.kind !== "forecast") return null;
  const { v: _v, provider: _p, ...rest } = row;
  return rest;
}

/**
 * The forecast rows of the last `HISTORY_MS` before `now`, oldest first: from the usage
 * store, else from the raw ledger.
 */
async function history(env: NodeJS.ProcessEnv, now: number): Promise<ForecastRow[]> {
  const store = usageStore(env, { now });
  if (store) {
    try {
      return store
        .forecasts({ sinceMs: now - HISTORY_MS, untilMs: now + 1 })
        .map(forecastOfRow)
        .filter((r): r is ForecastRow => r !== null);
    } catch {
      /* read the ledger */
    }
  }
  const read = await readLedger({
    sinceMs: now - HISTORY_MS,
    untilMs: now + 1,
    source: "raw",
    env,
  });
  return read.rows.map(forecastOfRow).filter((r): r is ForecastRow => r !== null);
}

/** After a Claude report: write its forecast row when it changed materially. */
export async function recordForecast(
  report: AllowanceReport,
  o: { now: number; paths: number; env: NodeJS.ProcessEnv; key: string }
): Promise<void> {
  try {
    const row = forecastRowOf(report, { now: o.now, paths: o.paths });
    if (!row) return;
    const changes = await withFileLock(
      `${lastPath(o.env)}.lock`,
      { timeoutMs: 2_000, staleMs: 10_000, onUnavailable: "fail" },
      async () => {
        // The last row written by any process; with no file yet, the ledger's latest.
        let prev = readLast(o.env);
        if (prev === undefined) {
          const rows = await history(o.env, o.now);
          prev = rows[rows.length - 1] ?? null;
        }
        const found = materialChanges(prev, row);
        if (found.length === 0) return found;
        appendUsageRow({ v: LEDGER_ROW_VERSION, provider: PROVIDER, ...row }, o.env);
        atomicWriteFileSync(lastPath(o.env), `${JSON.stringify({ row })}\n`);
        return found;
      }
    );
    if (changes.length === 0) return;
    recordStats(forecastStatsOf(row, changes, poolOf()));
  } catch {
    /* a record only */
  }
}

/** At a real switch: its outcome row, measured against the forecasts written before it. */
export async function recordSwitchOutcome(o: {
  at: number;
  from: string | null;
  to: string | null;
  kind: SwitchKind;
  expected: string | null;
  env: NodeJS.ProcessEnv;
  /** An automatic switch's cause. */
  why?: SwitchWhy;
}): Promise<void> {
  try {
    const row = outcomeRowOf({
      at: o.at,
      from: o.from,
      to: o.to,
      kind: o.kind,
      expected: o.expected,
      history: await history(o.env, o.at),
      ...(o.why ? { why: o.why } : {}),
    });
    appendUsageRow({ v: LEDGER_ROW_VERSION, provider: PROVIDER, ...row }, o.env);
    recordStats(outcomeStatsOf(row, poolOf()));
  } catch {
    /* a record only */
  }
}

/** At a refused switch: its row, for the switch history. */
export function recordSwitchRefused(o: {
  at: number;
  from: string | null;
  to: string | null;
  refusal: FollowRefusalKind | undefined;
  why: SwitchWhy | null;
  env: NodeJS.ProcessEnv;
}): void {
  try {
    appendUsageRow(
      {
        v: LEDGER_ROW_VERSION,
        kind: "switch-refused",
        at: o.at,
        provider: PROVIDER,
        from: storableId(o.from),
        to: storableId(o.to),
        refusal: o.refusal ?? "other",
        why: o.why,
      },
      o.env
    );
  } catch {
    /* a record only */
  }
}

/** Tests: nothing is held in memory any more; kept so callers need not change. */
export function _resetForecastHistoryForTests(): void {}

/**
 * The allowance model's I/O shell (architecture §2.4), a process singleton.
 *
 * Step 1 of the build: `record` and `recordNoEligible` only APPEND to the usage
 * ledger. There is no model state, no forecast and no ranker yet, so nothing
 * here can change which account serves a request. The ledger is written under
 * every strategy (sticky included), because the forecast, alerts and
 * contributions that later steps build all read it.
 *
 * Both entry points are synchronous and never throw: they run on the response
 * path, inside the handler's finalization and inside `pool.acquire`'s throw
 * path, where an exception would replace the answer the request was about to
 * give.
 *
 * Step 11 adds the ranking seam (§2.3): `safeRanker`, the in-memory thread
 * map, and `allowanceHintOf` for the handler.
 *
 * Step 12 adds the model, every part of it OFF the request path (§2.4):
 *
 * - **Lazy load.** The first `requestSettled` (the handler's response-complete
 *   point) arms a LOAD_DEFER_MS timer that schedules an async load (rollups for
 *   [now − 42 d, now − 48 h], raw rows for the last 48 h, the registry's
 *   `accounts` event); `evaluateAlerts` loads on its own chain. `ranker` and
 *   `record` never load: a quota row is recorded mid-request, before a
 *   rotation sends the next account's request, and a ledger read there would
 *   run while that request is in flight. Until the load completes, `decide`
 *   declines (sticky). Afterwards a ledger tail refreshes the state at most
 *   every REFRESH_MIN_MS, on the same scheduled chain. Rows this process
 *   recorded wait in `pending` and are folded after the request settles,
 *   deduplicated by id.
 * - **Memo.** The forecast is cached under `forecastKey`; a miss is recomputed
 *   in slices of 100 paths, one per tick, and the plans use the last forecast
 *   meanwhile.
 * - **Plans.** One per thread key (LRU, as the thread map) and one POOL plan.
 *   After every response the threads that decided since, and the pool, are
 *   replanned when `choose` reports the plan stale (the strategy's
 *   `needsReplan`) or the forecast moved. A decision without a fresh plan is
 *   counted in `staleDecisions`, logged with each evaluation.
 * - **Alerts.** `evaluateAlerts` every EVAL_CADENCE on an unref'd timer while
 *   this process served a pooled request in the last 24 h, and after a
 *   response (debounced to one per EVAL_CADENCE). `alerts` itself reuses the
 *   gap evaluation while its `inputsKey` holds; the forecast moves hourly. The
 *   memory lives in `allowance-alerts.json`, read-modified-written under a
 *   200 ms try-lock, and a transition is announced only by the process whose
 *   write added its id. The notice goes through `logStderr`, which an
 *   interactive session routes to DiagOutput: it reaches HEADLESS runs only.
 * - **Label.** Each evaluation hands `{level, remainingPct, gap epochs}` to the
 *   token trackers attached for the provider (§3.3).
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENV } from "../../config.js";
import type { AllowanceLabel } from "../../handlers/shared/token-tracker.js";
import { log, logStderr } from "../../logger.js";
import { isPaneChild } from "../../pane/child-env.js";
import { type DiskCacheV3, readAllModelsCache } from "../../providers/all-models-cache.js";
import { type ItemBinding, claudeCodeItemBinding } from "../claude-code-facts.js";
import {
  ALLOWANCE_REPORT_SCHEMA,
  type AllowanceReport,
  allowanceReportSchema,
} from "./allowance-report-schema.js";
import {
  type AlertPayload,
  type AlertsRun,
  alertsSliced,
  paceForecast,
  remedyText,
} from "./allowance/alerts.js";
import { accountViews, combinedNow, isRead, strongBetas } from "./allowance/capacity.js";
import { choose, planFor } from "./allowance/choose.js";
import {
  DEFAULT_ALLOWANCE_CONFIG,
  USAGE_HOURS,
  alertModelConfig,
  alertStrategy,
  trajPaths,
} from "./allowance/constants.js";
import { contributions } from "./allowance/contributions.js";
import { forecastKey } from "./allowance/digest.js";
import { forecastSliced } from "./allowance/forecast.js";
import {
  type PoolPace,
  countsPercent,
  percentagesReadAt,
  poolPace,
  shareViews,
} from "./allowance/pool-pace.js";
import { plainRateSpans, rateSpans } from "./allowance/profile.js";
import { candidatesToChooseRequest, switchAtOf, threadKeyOf } from "./allowance/request.js";
import { evidenceOf, ledgerDays, spendingNow } from "./allowance/state.js";
import { initialState, observeAll, observeAllInPlace } from "./allowance/state.js";
import { STRATEGIES } from "./allowance/strategies/strategy.js";
import { sparkline, trajectory } from "./allowance/trajectory.js";
import type {
  AccountView,
  Alert,
  AlertMemory,
  AllowanceConfig,
  AllowanceEvent,
  AllowanceState,
  Calendar,
  ChooseRequest,
  Forecast,
  Gap,
  PaceResult,
  Plan,
  PlanClass,
  ResponseOutcome,
  StrategyName,
  SwitchThresholds,
  ThreadKey,
  TokenCounts,
  Trajectory,
  Transition,
  ViewWindow,
} from "./allowance/types.js";
import { usageByHour } from "./allowance/usage.js";
import { weeklyAllowance } from "./allowance/weekly.js";
import {
  API_PRICE_MONTH_MS,
  type ApiPriceFigures,
  type ApiPriceSpan,
  apiPriceByAccount,
  apiPriceOfRows,
  claudeApiPricesOf,
} from "./api-price.js";
import { atomicWriteFileSync } from "./atomic-write.js";
import { claudeOwnership, sameItemBinding } from "./claude-ownership.js";
import { claudePlanGroup } from "./claude-plan-group.js";
import { claudeTokenWeights } from "./claude-token-weights.js";
import { FileLockUnavailableError, acquireFileLock } from "./file-lock.js";
import { writeExpectedNext } from "./forecast-expectation.js";
import { recordForecast } from "./forecast-history-record.js";
import { type CursorFile, readCursorFile } from "./harness-usage/cursor.js";
import { daySpans, readIn, unknownSpans } from "./harness-usage/day-read.js";
import { type FeedResult, harnessFeed } from "./harness-usage/feeder.js";
import { itemKeyOf } from "./harness-usage/item-login.js";
import { type RereadOptions, harnessReread } from "./harness-usage/reread.js";
import { type HourlyMark, hourlyMark } from "./ledger/hourly-mark.js";
import { type LedgerTail, createLedgerTail, readLedger } from "./ledger/ledger-reader.js";
import {
  type ItemLoginRow,
  type LedgerProvider,
  type LedgerRow,
  SESSION_PATTERN,
  buildItemLoginRow,
  buildNoEligibleRow,
  buildResponseRow,
  buildSnapshotRow,
  dayStart,
  modelEventOf,
  toEvent,
  utcDay,
} from "./ledger/ledger-row.js";
import { appendUsageRow, ledgerEnabled, setLedgerIdleProbe } from "./ledger/ledger-writer.js";
import { pickHolds } from "./manual-pick.js";
import {
  accountsDir,
  allowanceAlertsLockPath,
  allowanceAlertsPath,
  harnessCursorPath,
  statePath,
} from "./paths.js";
import type { AllowanceRank, SelectOptions, SelectReason } from "./policy.js";
import {
  measuredOrder,
  priorityFor,
  readMeasuredPriority,
  writeMeasuredPriority,
} from "./priority.js";
import { getAccountRegistry } from "./registry.js";
import { type FollowRefusal, StateStore, getStateStore } from "./state-store.js";
import { stickyAccountOf } from "./sticky-account.js";
import { type SwitcherView, readSwitcher } from "./switcher.js";
import {
  type AccountProvider,
  type AccountRecord,
  type AccountRef,
  type AllowanceSelectionHint,
  type UsageSnapshot,
  isAccountProvider,
} from "./types.js";
import { usageStore } from "./usage-store/usage-store.js";

/** Thread map bounds (§2.2): LRU 512, entries idle for over 24 h dropped. */
const THREAD_MAP_MAX = 512;
const THREAD_IDLE_MS = 24 * 60 * 60 * 1000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The load's split (§2.4): rollups up to 48 h ago, raw rows after. */
const LOAD_HISTORY_MS = 42 * DAY_MS;
const LOAD_RAW_MS = 48 * HOUR_MS;
/**
 * The first load waits this long after a request settles. A non-streamed answer
 * settles just before the handler returns it; the timer's first tick follows
 * that return.
 */
const LOAD_DEFER_MS = 1_000;
/** The ledger tail refreshes the state at most this often (§2.4). */
const REFRESH_MIN_MS = 60_000;

/** The pause before each background run of the transcript feeder: a process with no other work exits. */
const HARNESS_RUN_PAUSE_MS = 50;

/** The Claude API price figures are read again at most this often. */
const API_PRICE_TTL_MS = 10 * 60_000;
/** The alert timer runs while a pooled request was served within this (§2.4). */
const SERVED_RECENTLY_MS = DAY_MS;
/** The `allowance-alerts.json` try-lock: a short wait, off the request path. */
const ALERTS_LOCK_WAIT_MS = 200;
const ALERTS_LOCK_STALE_MS = 10_000;
/** Compare-and-set retries of one alert step before it gives up until the next. */
const ALERTS_CAS_ATTEMPTS = 3;
/**
 * An in-flight request older than this is treated as settled: a lost settle
 * callback must not stop every later ledger read.
 */
const IN_FLIGHT_MAX_MS = 30 * 60_000;
/**
 * Rows buffered for the next fold, per provider. Past it the oldest is dropped:
 * every buffered row is also in the ledger, so a later load still sees it.
 */
const PENDING_MAX = 4096;
/** A failed load is retried after this, doubling per failure up to LOAD_RETRY_MAX_MS. */
const LOAD_RETRY_MIN_MS = 60_000;
const LOAD_RETRY_MAX_MS = HOUR_MS;
/** Announced transition ids kept per provider in the alert memory file. */
const ANNOUNCED_MAX = 256;
/** The calendar is sampled over [now − 42 d, now + 9 d] and rebuilt daily. */
const CALENDAR_FUTURE_MS = 9 * DAY_MS;

/** What the service remembers about one thread. Never persisted. */
interface ThreadEntry {
  account: string;
  lastSwitchAt: number | null;
  lastAt: number;
}

/** A ranking that never chooses: the policy reverts to sticky with `rank declined`. */
const DECLINE: AllowanceRank = () => null;

/** Something that shows the label: a session's `TokenTracker`. */
export interface AllowanceLabelSink {
  setAllowanceLabel(label: AllowanceLabel | undefined): void;
}

/** The compacted days marked as read in full, by day. */
type DayMarks = ReadonlyMap<string, HourlyMark>;

/**
 * The marked days whose transcripts were read again: their use is in their hourly file only, not in
 * the raw segment a load would read for the last hours of one.
 */
function rereadIn(marks: DayMarks): Set<string> {
  return new Set([...marks].flatMap(([day, { reread }]) => (reread ? [day] : [])));
}

/** One provider's model, as this process holds it. */
interface ProviderModel {
  cfg: AllowanceConfig;
  state: AllowanceState | null;
  /** The transcript feeder's cursor as of the rows folded so far; null with no cursor file. */
  cursor: CursorFile | null;
  /** The days the last load took from a summary whose transcripts were read again. */
  reread: ReadonlySet<string>;
  loading: boolean;
  /** The deferred first load, armed by `requestSettled`. */
  loadTimer: ReturnType<typeof setTimeout> | null;
  tail: LedgerTail | null;
  lastTailAt: number;
  /** Own rows and tail rows waiting for the next fold; at most PENDING_MAX. */
  pending: AllowanceEvent[];
  /** Consecutive failed loads, and the earliest time the next may run. */
  loadFailures: number;
  nextLoadAt: number;
  cal: Calendar;
  calBuiltAt: number;
  fc: Forecast | null;
  /** Keyed like the thread map; `""` is the POOL plan (root = `poolActive`). */
  plans: Map<string, Plan | null>;
  /** The last request each thread (and the pool) decided on: what a replan plans for. */
  requests: Map<string, ChooseRequest>;
  /** Threads that decided since the last replan. */
  dirty: Set<string>;
  staleDecisions: number;
  loggedStale: number;
  lastServedAt: number;
  lastEvalAt: number;
  timer: ReturnType<typeof setInterval> | null;
  /** Serializes every scheduled task of this provider. */
  chain: Promise<void>;
  scheduled: boolean;
  sinks: Set<AllowanceLabelSink>;
  label: AllowanceLabel | undefined;
  /** The last evaluation's Monte Carlo quantiles and remedy scans, reused while their key holds. */
  payload: AlertPayload | null;
  /** The last report evaluation's safe pace, reused while its key holds. */
  pace: PaceResult | null;
  /** The last evaluation's active alerts, blocked state and (report only) safe pace, for `report()`. */
  lastAlerts: ReportAlerts;
}

/** `allowance-alerts.json`: the shared memory and the ids already announced. */
interface AlertsFile {
  version: 1;
  providers: Record<string, { memory: AlertMemory; announced: string[] }>;
}

/**
 * Drop, in place, every window reading taken at or before its account's login:
 * those readings describe the credential the login replaced. Run after each
 * load and fold, so the forecast, the alerts, the label, the strategy's
 * decisions and the report all read the same post-login windows, and a
 * pre-login row folded late is dropped too. The ledger is not changed.
 * Readings are ascending, so an account with nothing to drop costs one compare
 * per window.
 */
function dropReadingsBeforeLogin(s: AllowanceState, loginAt: Record<string, number>): void {
  for (const [id, at] of Object.entries(loginAt)) {
    const track = s.accounts[id];
    if (!track) continue;
    for (const w of Object.values(track.windows)) {
      if ((w.readings[0]?.at ?? Number.POSITIVE_INFINITY) <= at) {
        w.readings = w.readings.filter((r) => r.at > at);
      }
    }
  }
}

/** The pure core's cost table: Codex is priced as itself, everything else as Anthropic. */
function costProviderOf(provider: AccountProvider): AllowanceConfig["provider"] {
  return provider === "openai-codex" ? "openai-codex" : "anthropic";
}

function vendorLabel(provider: AccountProvider): string {
  return provider === "openai-codex" ? "Codex" : "Claude";
}

/**
 * The process's local calendar: offsets sampled hourly over the window the
 * model reads, kept only where they change (DST transitions).
 */
export function localCalendar(now: number): Calendar {
  const offsets: Calendar["offsets"] = [];
  const from = Math.floor((now - LOAD_HISTORY_MS) / HOUR_MS) * HOUR_MS;
  for (let t = from; t <= now + CALENDAR_FUTURE_MS; t += HOUR_MS) {
    const offsetMinutes = -new Date(t).getTimezoneOffset();
    if (offsets.length === 0 || offsets[offsets.length - 1]?.offsetMinutes !== offsetMinutes) {
      offsets.push({ from: offsets.length === 0 ? 0 : t, offsetMinutes });
    }
  }
  return { offsets };
}

/** `Thu 14:00`, local time, 24 h. */
export function formatLocalTime(at: number): string {
  const d = new Date(at);
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()];
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${day} ${hh}:${mm}`;
}

function eventTime(e: AllowanceEvent): number {
  return e.kind === "rollup" ? e.hour : e.at;
}

/** The gap an alert announces: the Monte Carlo p50 when there is one, else the deterministic run. */
function gapSpan(alert: Alert): { start: number; end: number } {
  return {
    start: alert.gap.start?.p50 ?? alert.gap.atLongRate.start,
    end: alert.gap.end?.p50 ?? alert.gap.atLongRate.end,
  };
}

/**
 * The one stderr line of §3.2 for a won transition, or null for one that is
 * never announced (`deescalated`).
 */
export function allowanceNotice(
  provider: AccountProvider,
  transition: Transition,
  alert: Alert | undefined,
  accounts: number,
  formatTime: (at: number) => string = formatLocalTime
): string | null {
  const vendor = vendorLabel(provider);
  if (transition.to === "cleared") return `${vendor} allowance: the projected gap has cleared.`;
  if (transition.to === "deescalated" || !alert) return null;
  const { start, end } = gapSpan(alert);
  const who =
    accounts <= 1
      ? "the account is"
      : accounts === 2
        ? "both accounts are"
        : `all ${accounts} accounts are`;
  const hours = Math.round((end - start) / HOUR_MS);
  const remedy = remedyText(alert.remedy, start, formatTime);
  const advice = remedy ? ` ${remedy.charAt(0).toUpperCase()}${remedy.slice(1)}.` : "";
  return `${vendor} allowance: at the current rate ${who} spent ${formatTime(start)} and blocked until ${formatTime(end)} (${hours} h).${advice} \`claudish usage codex --forecast\``;
}

function emptyAlertsFile(): AlertsFile {
  return { version: 1, providers: {} };
}

/** The shared memory, or an empty one when absent or unreadable: a fresh chain, never a throw. */
function readAlertsFile(env: NodeJS.ProcessEnv): AlertsFile {
  try {
    const parsed = JSON.parse(readFileSync(allowanceAlertsPath(env), "utf8")) as AlertsFile;
    if (parsed?.version !== 1 || typeof parsed.providers !== "object" || !parsed.providers) {
      return emptyAlertsFile();
    }
    return parsed;
  } catch {
    return emptyAlertsFile();
  }
}

/**
 * The Claude Code conversation that delegated this process, for the ledger's
 * `parent`: `CLAUDISH_PARENT_SESSION`, honoured only in the pane child itself
 * (`isPaneChild`: the MCP server set it in the pane's `slotEnv`) and only when it
 * matches the ledger's SESSION_PATTERN. A value that fails becomes null, never
 * altered: a Claude Code id with `_` or over 64 characters is not attributed.
 */
function delegatingSession(env: NodeJS.ProcessEnv): string | null {
  const value = env[ENV.CLAUDISH_PARENT_SESSION];
  if (!value || !isPaneChild(env)) return null;
  return SESSION_PATTERN.test(value) ? value : null;
}

/** One account attempt of one inbound request, as the handler hands it over (§2.2). */
export interface UsageAttemptRecord {
  requestId: string;
  /** 0-based position in the request's attempt list. */
  attempt: number;
  at: number;
  account: AccountRef;
  planClass: PlanClass | null;
  session: string | null | undefined;
  model: string;
  reason: SelectReason | undefined;
  outcome: ResponseOutcome;
  /** null for an attempt that billed nothing this handler saw (quota, early error). */
  tokens: TokenCounts | null;
  finalInput: number | null;
  usage?: UsageSnapshot;
}

/** One attempt of an account outside the allowance model, by provider and account id only. */
export interface UsageHistoryRecord {
  provider: LedgerProvider;
  accountId: string;
  requestId: string;
  attempt: number;
  at: number;
  session: string | null | undefined;
  model: string;
  reason: SelectReason | undefined;
  outcome: ResponseOutcome;
  tokens: TokenCounts | null;
  finalInput: number | null;
  /** The provider's window readings, for a pooled provider; ignored for a single login. */
  usage?: UsageSnapshot;
  /** Anthropic's `request-id` header of the attempt's response, when it passed its pattern. */
  upstreamRequestId?: string;
}

export class AllowanceService {
  private warned = false;
  private rankWarned = false;
  private pendingWarned = false;
  private readonly taskWarned = new Set<string>();
  /** Requests in flight in this process, by token → start time (§2.4: ledger reads wait for none). */
  private readonly inFlight = new Map<number, number>();
  private nextFlight = 0;
  /** Keyed `provider + "\0" + threadKey`; insertion order is recency. */
  private readonly threads = new Map<string, ThreadEntry>();
  private readonly models = new Map<AccountProvider, ProviderModel>();
  /** `state.json` at `statePath(this.env)`, read by `report()` only; built on first use. */
  private reportStateStore: StateStore | null = null;
  /**
   * The last Claude API price figures, the pool's and each account's week, and when they were
   * read; at most one read per API_PRICE_TTL_MS.
   */
  private apiPriceRead: {
    at: number;
    figures: ApiPriceFigures | null;
    byAccount: Map<string, ApiPriceSpan> | null;
  } | null = null;
  /** The transcript feeder's cursor as last parsed, and the file it was parsed from. */
  private cursorRead: { file: string; cursor: CursorFile | null } | null = null;
  /** The transcript feeder runs for this process: a report's own run, or the background ones after it. */
  private harnessFeeding = false;
  /** Compacted days are being read again for this process, in the background. */
  private harnessRereading = false;
  /** The delegating conversation every row of this process carries (`delegatingSession`). */
  private readonly parentSession: string | null;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly clock: () => number = Date.now
  ) {
    this.parentSession = delegatingSession(env);
  }

  /** Append one attempt's row. Synchronous, never throws, never awaits. */
  record(attempt: UsageAttemptRecord): void {
    try {
      const row = buildResponseRow({
        provider: attempt.account.provider,
        requestId: attempt.requestId,
        attempt: attempt.attempt,
        at: attempt.at,
        accountId: attempt.account.id,
        label: attempt.account.label,
        planClass: attempt.planClass,
        session: attempt.session,
        model: attempt.model,
        reason: attempt.reason,
        outcome: attempt.outcome,
        tokens: attempt.tokens,
        finalInput: attempt.finalInput,
        usage: attempt.usage,
        parent: this.parentSession,
      });
      if (!row) {
        this.warnOnce("a usage row failed its guards and was not written");
        return;
      }
      appendUsageRow(row, this.env);
      this.afterResponse(row);
    } catch {
      this.warnOnce("a usage row could not be recorded");
    }
  }

  /**
   * Append one attempt's row for an account no allowance model plans: a Claude
   * account, or a single login's `default`. The row carries no label. History
   * only, read by `claudish stats`. Synchronous, never throws, never awaits.
   */
  recordHistory(attempt: UsageHistoryRecord): void {
    try {
      const row = buildResponseRow({
        provider: attempt.provider,
        requestId: attempt.requestId,
        attempt: attempt.attempt,
        at: attempt.at,
        accountId: attempt.accountId,
        label: null,
        planClass: null,
        session: attempt.session,
        model: attempt.model,
        reason: attempt.reason,
        outcome: attempt.outcome,
        tokens: attempt.tokens,
        finalInput: attempt.finalInput,
        usage: attempt.usage,
        parent: this.parentSession,
        ...(attempt.upstreamRequestId ? { upstreamRequestId: attempt.upstreamRequestId } : {}),
      });
      if (!row) {
        this.warnOnce("a usage row failed its guards and was not written");
        return;
      }
      appendUsageRow(row, this.env);
    } catch {
      this.warnOnce("a usage row could not be recorded");
    }
  }

  /**
   * Append one usage reading of one pooled account as a `snapshot` row, and
   * hand it to the provider's model when one is loaded. A Claude usage read
   * calls it: it is how the model sees windows of accounts no request through
   * claudish read. Synchronous, never throws, never awaits.
   */
  recordSnapshot(provider: AccountProvider, accountId: string, usage: UsageSnapshot): void {
    try {
      const row = buildSnapshotRow({ provider, at: usage.observedAt, accountId, usage });
      if (!row) return;
      appendUsageRow(row, this.env);
      const m = this.models.get(provider);
      const event = toEvent(row);
      if (m?.state && event) this.buffer(m, event);
    } catch {
      this.warnOnce("a usage reading could not be recorded");
    }
  }

  /**
   * The inbound request finished: its stream body ended, or its answer is being
   * returned. The ONLY point that schedules the first load (deferred by
   * LOAD_DEFER_MS) and the fold of the rows its attempts buffered. Synchronous,
   * never throws.
   */
  requestSettled(provider: AccountProvider): void {
    try {
      const m = this.modelFor(provider);
      if (m.state) {
        this.scheduleFold(provider, m);
        return;
      }
      if (m.loadTimer || m.loading || !this.idle() || this.clock() < m.nextLoadAt) return;
      m.loadTimer = setTimeout(() => {
        m.loadTimer = null;
        // Another request began meanwhile: its own settle re-arms the load.
        if (!this.idle()) return;
        this.enqueue(m, () => this.load(provider, m), "load");
        this.scheduleFold(provider, m);
      }, LOAD_DEFER_MS);
      m.loadTimer.unref?.();
    } catch {
      this.warnOnce("a settled request could not be scheduled");
    }
  }

  /**
   * An inbound request began (any provider). Returns its idempotent release,
   * which the handler calls when the request settles, BEFORE `requestSettled`.
   * While any request is in flight no ledger is read (§2.4). Never throws.
   */
  requestStarted(): () => void {
    try {
      const id = ++this.nextFlight;
      this.inFlight.set(id, this.clock());
      return () => {
        this.inFlight.delete(id);
      };
    } catch {
      return () => {};
    }
  }

  /** True when no request of this process is in flight (one older than IN_FLIGHT_MAX_MS is dropped). */
  idle(): boolean {
    const now = this.clock();
    for (const [id, at] of this.inFlight) {
      if (now - at > IN_FLIGHT_MAX_MS) this.inFlight.delete(id);
      else return false;
    }
    return true;
  }

  /** A pool-wide block (`AllAccountsExhaustedError` from `acquire`): opens a censored interval. */
  recordNoEligible(provider: AccountProvider, now: number = Date.now()): void {
    try {
      const row = buildNoEligibleRow(provider, now);
      appendUsageRow(row, this.env);
      const event = toEvent(row);
      if (event) this.buffer(this.modelFor(provider), event);
    } catch {
      this.warnOnce("a no-eligible row could not be recorded");
    }
  }

  /**
   * The rank closure for one evaluation (§2.3). It maps the eligible candidates
   * through the shared `candidatesToChooseRequest`, fills the thread's account
   * and last switch from the thread map, and asks `decide`. Any throw inside it
   * is caught and declines.
   */
  ranker(
    provider: AccountProvider,
    hint: AllowanceSelectionHint | null,
    options: SelectOptions
  ): AllowanceRank {
    try {
      this.modelFor(provider);
    } catch (err) {
      this.warnRankOnce(err);
    }
    return (eligible) => {
      try {
        const now = options.now;
        const thread = hint?.threadKey ? this.thread(provider, hint.threadKey, now) : undefined;
        const request = candidatesToChooseRequest(eligible, options, {
          session: hint?.sessionKey ?? null,
          thread: hint?.threadKey ?? null,
          threadAccount: thread?.account ?? null,
          lastSwitchAt: thread?.lastSwitchAt ?? null,
          contextTokens: hint?.contextTokens ?? null,
        });
        return this.decide(provider, request);
      } catch (err) {
        this.warnRankOnce(err);
        return null;
      }
    };
  }

  /**
   * The ranker for a decision asked outside any request: the switch screen's
   * follow target. The configured strategy decides as {@link ranker} does, and a
   * planning strategy with no pool plan yet gets one made here first (this
   * caller is never on the request path), so the screen names the account the
   * proxy's plan would. Undefined under `sticky` or while the model cannot load.
   */
  followRanker(provider: AccountProvider, options: SelectOptions): AllowanceRank | undefined {
    let m: ProviderModel;
    try {
      if (this.configFor(provider).strategy === "sticky") return undefined;
      m = this.modelFor(provider);
    } catch {
      return undefined;
    }
    return (eligible) => {
      try {
        const state = m.state;
        if (!state) return null;
        const request = candidatesToChooseRequest(eligible, options, {
          session: null,
          thread: null,
          threadAccount: null,
          lastSwitchAt: null,
          contextTokens: null,
        });
        const fresh = withSelectionSettings(m.cfg, this.configFor(provider));
        if (fresh.changed) {
          m.cfg = fresh.cfg;
          m.plans.clear();
        }
        const strategy = m.cfg.strategy;
        if (STRATEGIES[strategy].plan && !m.plans.has("")) {
          remember(m.plans, "", planFor(state, request, m.cal, m.cfg, m.fc ?? undefined));
        }
        return this.decide(provider, request);
      } catch (err) {
        this.warnRankOnce(err);
        return null;
      }
    };
  }

  /**
   * One decision over a mapped request: `choose` with the thread's (or the
   * pool's) last plan. Null declines (sticky serves): before the load
   * completes, or when the strategy declines. Never computes a plan or a
   * forecast; a missing or stale plan is counted and replanned after the
   * response.
   */
  decide(
    provider: AccountProvider,
    request: ChooseRequest
  ): { id: string; reason: SelectReason } | null {
    const m = this.modelFor(provider);
    if (!m.state) return null;
    // The pool read its settings for THIS request (strategy, switch-at values, priority); the
    // model follows that read, never a copy up to REFRESH_MIN_MS old.
    const fresh = withSelectionSettings(m.cfg, this.configFor(provider));
    if (fresh.changed) {
      m.cfg = fresh.cfg;
      m.plans.clear();
    }
    const strategy = m.cfg.strategy;
    if (strategy === "sticky") return null;
    const key = request.thread ?? "";
    remember(m.requests, key, request);
    if (request.thread) {
      remember(m.requests, "", {
        ...request,
        thread: null,
        threadAccount: null,
        lastSwitchAt: null,
      });
    }
    // A new thread starts from the POOL plan; `choose`'s staleness check rejects an unsuitable one.
    const plan = m.plans.get(key) ?? m.plans.get("") ?? null;
    const result = choose(m.state, request, plan, m.cal, m.cfg);
    if (STRATEGIES[m.cfg.strategy].plan && (plan === null || result.plan?.stale)) {
      m.staleDecisions++;
    }
    m.dirty.add(key);
    if (result.account === null) return null;
    // `lookahead` without a fresh plan answers with the MODEL's sticky pick (ledger views,
    // `thresholdFor`); declining lets the pool's own sticky path decide over the live
    // `state.json` view (§1.8 step 3).
    if (strategy === "lookahead" && !result.usedPlan) return null;
    return { id: result.account, reason: result.reason };
  }

  /**
   * Attach a label sink for `provider` (a session's token tracker); it gets the
   * current label at once and every later one. Never throws.
   */
  attachLabelSink(provider: AccountProvider, sink: AllowanceLabelSink): void {
    try {
      const m = this.modelFor(provider);
      if (m.sinks.has(sink)) return;
      m.sinks.add(sink);
      if (m.label) sink.setAllowanceLabel(m.label);
    } catch {
      /* the label is advisory */
    }
  }

  /**
   * Detach `sink` from every provider: its handler shut down. A sink left
   * attached keeps its tracker alive and is written on every evaluation for the
   * life of the process. Never throws.
   */
  detachLabelSink(sink: AllowanceLabelSink): void {
    for (const m of this.models.values()) m.sinks.delete(sink);
  }

  /** The latest label for `provider`, for diagnostics and tests. */
  labelFor(provider: AccountProvider): AllowanceLabel | undefined {
    return this.models.get(provider)?.label;
  }

  /** Decisions taken without a fresh plan since this process started (§2.4 `staleDecisions`). */
  staleDecisions(provider: AccountProvider): number {
    return this.models.get(provider)?.staleDecisions ?? 0;
  }

  /** Resolves once every task scheduled so far for `provider` has run. Test and CLI seam. */
  async settled(provider: AccountProvider): Promise<void> {
    const m = this.models.get(provider);
    if (!m) return;
    for (let last: Promise<void> | undefined; last !== m.chain; ) {
      last = m.chain;
      await last;
    }
  }

  /**
   * The 5-minute step of §1.9, off the request path: load if needed, refresh,
   * then `alerts` against the SHARED memory under the try-lock. Returns the
   * transitions this process won (and announced). Never throws.
   */
  evaluateAlerts(provider: AccountProvider): Promise<Transition[]> {
    return this.evaluate(provider, true);
  }

  /** `announce: false` is the report's read-only evaluation: no lock, no write, no win. */
  private evaluate(provider: AccountProvider, announce: boolean): Promise<Transition[]> {
    const m = this.modelFor(provider);
    let won: Transition[] = [];
    this.enqueue(
      m,
      async () => {
        await this.load(provider, m);
        await this.refresh(provider, m);
        // A switch-at written since the last tail applies to this evaluation.
        m.cfg = { ...m.cfg, thresholds: this.configFor(provider).thresholds };
        won = await this.alertStep(provider, m, announce);
      },
      "alert"
    );
    return m.chain.then(() => won);
  }

  /**
   * The `AllowanceReport` (§3.1), the single builder for `usage codex --forecast`,
   * its `--json` and the MCP tool: load, refresh, one alert evaluation (which
   * also refreshes the forecast), then the trajectory over `horizonMs` and the
   * contributions of each account's binding window. Validated against
   * `claudish.allowance.v1` before it is returned.
   */
  async report(provider: AccountProvider, horizonMs: number): Promise<AllowanceReport> {
    // Claude Code's own usage, read from its transcripts, before the ledger is read.
    if (provider === "native-anthropic") await this.feedHarness(provider);
    // Read-only: evaluates against the shared memory but never takes the lock,
    // writes it or announces. A poller (the magus mod) must not win the
    // transitions a headless run is there to print.
    await this.evaluate(provider, false);
    const m = this.modelFor(provider);
    const now = this.clock();
    // The evaluation above dropped every reading taken before an account's login.
    const s = m.state ?? initialState();
    const labels = new Map<string, string>();
    try {
      for (const r of getAccountRegistry().listAccounts(provider))
        labels.set(r.id, r.label ?? r.id);
    } catch {
      /* labels are cosmetic */
    }
    const pathStart = this.startAccount(provider, s, now);
    const writes = !(this.env.NODE_ENV === "test" && !this.env.CLAUDISH_ACCOUNTS_DIR);
    const report = buildReport({
      provider,
      s,
      now,
      horizonMs,
      cfg: m.cfg,
      cal: m.cal,
      fc: m.fc,
      alerts: m.lastAlerts,
      labels,
      poolActive: this.activeNow(provider, s),
      pathStart,
      switcher: provider === "native-anthropic" ? this.switcherNow() : null,
      switchBlocked: provider === "native-anthropic" ? this.switchBlockedNow() : null,
      usageReadTo: provider === "native-anthropic" ? this.usageReadTo(s) : undefined,
      priorityPinned: this.priorityPinned(provider),
      apiPrice: await this.apiPriceNow(provider),
      apiPriceByAccount: await this.apiPriceByAccountNow(provider),
      ...(provider === "native-anthropic" ? { provider } : {}),
    });
    // The measured priority order, for the rule to fill in while nothing is pinned. A test with
    // no pinned accounts directory never writes the user's own file.
    if (report.evidence !== "none" && writes) {
      this.writeMeasuredOrder(provider, s, now, m.cfg);
    }
    // What this forecast expects next, for the login follow to record beside the switch it makes.
    // A test with no pinned accounts directory never writes the user's own file.
    if (
      provider === "native-anthropic" &&
      report.evidence !== "none" &&
      !(this.env.NODE_ENV === "test" && !this.env.CLAUDISH_ACCOUNTS_DIR)
    ) {
      writeExpectedNext(this.env, {
        at: now,
        from: pathStart,
        next: report.trajectory.takeovers?.[0]?.accountId ?? null,
      });
      await recordForecast(report, {
        now,
        paths: trajPaths(alertModelConfig(m.cfg)),
        env: this.env,
        key: accountsDir(this.env),
      });
    }
    return report;
  }

  /**
   * What the Claude pool's last 7 and 30 days of use would cost on the metered Claude API
   * (`api-price.ts`), from the ledger's usage rows (hourly files for compacted days, raw segments
   * for the rest) and the cloud models catalog's Claude API prices. Read at most once per
   * API_PRICE_TTL_MS: the figures move by the hour, and the read is 30 days of ledger. Null for a
   * Codex pool, with no priced connection, on a read that fails, and in a test with no pinned
   * accounts directory (the user's own ledger). Never throws.
   */
  async apiPriceNow(
    provider: AccountProvider,
    catalog: () => DiskCacheV3 | null = readAllModelsCache
  ): Promise<ApiPriceFigures | null> {
    return (await this.apiPriceReadNow(provider, catalog))?.figures ?? null;
  }

  /**
   * Each account's last 7 days at the Claude API's prices (`apiPriceByAccount`), by account id,
   * from the same read and under the same rules as `apiPriceNow`. Never throws.
   */
  async apiPriceByAccountNow(
    provider: AccountProvider,
    catalog: () => DiskCacheV3 | null = readAllModelsCache
  ): Promise<Map<string, ApiPriceSpan> | null> {
    return (await this.apiPriceReadNow(provider, catalog))?.byAccount ?? null;
  }

  /** The one ledger read behind `apiPriceNow` and `apiPriceByAccountNow`; null where neither reads. */
  private async apiPriceReadNow(
    provider: AccountProvider,
    catalog: () => DiskCacheV3 | null
  ): Promise<NonNullable<AllowanceService["apiPriceRead"]> | null> {
    if (provider !== "native-anthropic") return null;
    if (this.env.NODE_ENV === "test" && !this.env.CLAUDISH_ACCOUNTS_DIR) return null;
    const now = this.clock();
    if (this.apiPriceRead !== null && now - this.apiPriceRead.at < API_PRICE_TTL_MS)
      return this.apiPriceRead;
    let figures: ApiPriceFigures | null = null;
    let byAccount: Map<string, ApiPriceSpan> | null = null;
    try {
      const prices = claudeApiPricesOf(catalog());
      if (prices.size > 0) {
        const read = await readLedger({ sinceMs: now - API_PRICE_MONTH_MS, env: this.env });
        figures = apiPriceOfRows(read.rows, prices, now);
        byAccount = apiPriceByAccount(read.rows, prices, now);
      }
    } catch {
      figures = null;
      byAccount = null;
    }
    this.apiPriceRead = { at: now, figures, byAccount };
    return this.apiPriceRead;
  }

  /** The account list pins the priority order of `provider`. */
  private priorityPinned(provider: AccountProvider): boolean {
    try {
      return (getAccountRegistry().settingsFor(provider).priority?.length ?? 0) > 0;
    } catch {
      return false;
    }
  }

  /**
   * Writes `provider`'s measured order: weekly allowance, most first, starting from the order
   * written last so a gap within the uncertainty does not reorder (`measuredOrder`).
   */
  private writeMeasuredOrder(
    provider: AccountProvider,
    s: AllowanceState,
    now: number,
    cfg: AllowanceConfig
  ): void {
    try {
      const views = accountViews(s, now, cfg);
      const measures = views.map((v) => {
        const w = weeklyAllowance(v);
        return {
          id: v.account,
          order: v.order,
          weekly: w?.weekly ?? null,
          relSd: w?.relSd ?? null,
        };
      });
      if (!measures.some((m) => m.weekly !== null)) return;
      const previous = readMeasuredPriority(this.env, provider)?.order ?? [];
      writeMeasuredPriority(this.env, provider, {
        at: now,
        order: measuredOrder(measures, previous),
        weeklyTokens: Object.fromEntries(
          measures.flatMap((m) => (m.weekly === null ? [] : [[m.id, Math.round(m.weekly)]]))
        ),
      });
    } catch {
      /* the rule keeps the order it has */
    }
  }

  /** The one switcher of the Claude pool, as the report shows it; null with none or unreadable. */
  private switcherNow(): SwitcherView | null {
    // A test with no pinned accounts directory would read the user's real state.json.
    if (this.env.NODE_ENV === "test" && !this.env.CLAUDISH_ACCOUNTS_DIR) return null;
    try {
      return readSwitcher({ now: this.clock() });
    } catch {
      return null;
    }
  }

  /**
   * The account the user chose by hand (`state.json` `manualPick`), only while Claude Code's
   * login holds it here; null otherwise or unreadable.
   */
  private heldManualPick(): string | null {
    try {
      this.reportStateStore ??= new StateStore({ path: statePath(this.env) });
      const pick = this.reportStateStore.followSnapshot({ force: false }).manualPick?.id;
      if (!pick) return null;
      const held = this.claudeTargets(getAccountRegistry().listAccounts("native-anthropic"))?.held;
      return pickHolds(pick, held) ? pick : null;
    } catch {
      return null;
    }
  }

  /**
   * The Claude pool's last refused switch, while none has gone through since; null: none
   * or unreadable. Read from `statePath(this.env)`, as {@link activeNow} reads `active`.
   */
  private switchBlockedNow(): FollowRefusal | null {
    try {
      this.reportStateStore ??= new StateStore({ path: statePath(this.env) });
      return this.reportStateStore.followSnapshot({ force: false }).followRefusals?.at(-1) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The login items the Claude pool uses, by ledger key: this process's item, and
   * each item a held account is bound to.
   */
  private harnessItems(): Map<string, ItemBinding> {
    const bindings = new Map<string, ItemBinding>();
    const own = claudeCodeItemBinding(this.env);
    if (own) bindings.set(itemKeyOf(own), own);
    const snapshot = getStateStore().ownershipSnapshot({ force: false });
    for (const fields of Object.values(snapshot.accounts)) {
      if (fields.owner === "claude-code" && fields.heldItem) {
        bindings.set(itemKeyOf(fields.heldItem), fields.heldItem);
      }
    }
    return bindings;
  }

  /**
   * The time up to which the Claude pool's transcripts are read, as the model
   * `s` has it: the earliest `to` of the items it uses; null when one has none.
   * Undefined where there is nothing to say: Codex, no item, or a state no
   * intervals were set on. Never throws.
   */
  private usageReadTo(s: AllowanceState): number | null | undefined {
    if (s.readIntervals === undefined) return undefined;
    try {
      const items = [...this.harnessItems().keys()];
      if (items.length === 0) return undefined;
      const to = Math.min(
        ...items.map((item) => s.readIntervals?.[item]?.to ?? Number.NEGATIVE_INFINITY)
      );
      return Number.isFinite(to) ? to : null;
    } catch {
      return null;
    }
  }

  /**
   * One run of the transcript feeder (`harness-usage/`) over the transcripts of
   * every Claude Code config directory a Claude account's login item names
   * ({@link harnessItems}). Never in a
   * pane child, never with the ledger off (a test without a pinned accounts
   * directory), never on a request path: only a report calls it. When it wrote
   * rows, the loaded model tails the ledger at once, so this report sees them.
   * When its budget ended the run, or this process's own repeated read of a closed day
   * holds the lock, further runs follow in the background ({@link feedOn}); a report made
   * meanwhile starts none of its own. Once all is read, the compacted days that were not
   * are read again ({@link rereadDays}). Never throws.
   */
  private async feedHarness(provider: AccountProvider): Promise<void> {
    if (isPaneChild(this.env) || !ledgerEnabled(this.env) || this.harnessFeeding) return;
    this.harnessFeeding = true;
    let more = false;
    try {
      const bindings = this.harnessItems();
      if (bindings.size === 0) return;
      const roots = [...bindings].map(([item, b]) => ({
        dir: join(b.configDir, "projects"),
        item,
      }));
      const options = {
        roots,
        env: {
          home: this.env.HOME && this.env.HOME.length > 0 ? this.env.HOME : homedir(),
          ...(this.env.CLAUDISH_ACCOUNTS_DIR
            ? { accountsDir: this.env.CLAUDISH_ACCOUNTS_DIR }
            : {}),
        },
      };
      const feed = harnessFeed(options);
      const run = async (): Promise<FeedResult> => {
        const fed = await feed(this.clock());
        const m = this.models.get(provider);
        if (fed.rows > 0 && m) m.lastTailAt = 0;
        if (fed.done) void this.rereadDays(options);
        return fed;
      };
      const first = await run();
      more = first.budget === true || (first.busy === true && this.harnessRereading);
      if (more) void this.feedOn(run);
    } catch {
      this.warnOnce("Claude Code's transcripts could not be read");
    } finally {
      if (!more) this.harnessFeeding = false;
    }
  }

  /**
   * The rest of the transcripts, one feeder run (and one hold of its lock) after
   * another over the first run's listing, until a run ends for another reason than
   * its budget or another process's hold of the lock. A run that ends on its budget
   * has read or settled something (`harnessFeed`), and a lock nobody releases goes
   * stale, so the runs come to an end.
   * The pause before each run is an unref'd timer, so the process may exit between
   * two runs; the next report reads on from the cursors. Never throws.
   */
  private async feedOn(run: () => Promise<FeedResult>): Promise<void> {
    try {
      for (let more = true; more; ) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, HARNESS_RUN_PAUSE_MS);
          timer.unref?.();
        });
        const fed = await run();
        more = fed.budget === true || fed.busy === true;
      }
    } catch {
      this.warnOnce("Claude Code's transcripts could not be read");
    } finally {
      this.harnessFeeding = false;
    }
  }

  /**
   * Read the compacted days again whose transcripts were not all read (`harness-usage/reread.ts`),
   * in the background: one run, and one hold of the feeder's lock, after another, none while the
   * feeder itself reads on. The pause before each run is an unref'd timer, as in {@link feedOn}. A
   * model takes such a day anew at its next refresh. Never throws.
   */
  private async rereadDays(o: RereadOptions): Promise<void> {
    if (this.harnessRereading) return;
    this.harnessRereading = true;
    try {
      const run = harnessReread(o);
      for (let more = true; more; ) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, HARNESS_RUN_PAUSE_MS);
          timer.unref?.();
        });
        if (!this.harnessFeeding) ({ more } = await run(this.clock()));
      }
    } catch {
      this.warnOnce("Claude Code's transcripts could not be read again");
    } finally {
      this.harnessRereading = false;
    }
  }

  /** The marks of a full read on the Claude pool's compacted days, by day. */
  private marksNow(provider: AccountProvider): DayMarks {
    const marks = new Map<string, HourlyMark>();
    if (provider !== "native-anthropic") return marks;
    const now = this.clock();
    // All the days a load reads, not only those still read again: `markUnknown` compares each.
    for (let i = 0; i <= LOAD_HISTORY_MS / DAY_MS; i++) {
      const day = utcDay(now - i * DAY_MS);
      const mark = hourlyMark(day, this.env);
      if (mark?.complete) marks.set(day, mark);
    }
    return marks;
  }

  /**
   * The transcript feeder's cursor, for the Claude pool: which transcripts of each
   * login item were read, and over which time; its `cursor` is null with no cursor file. Null
   * for Codex. Parsed again only when the file changed, so an unchanged file answers the same
   * object. Never throws.
   */
  private cursorNow(provider: AccountProvider): { cursor: CursorFile | null } | null {
    if (provider !== "native-anthropic") return null;
    // A test with no pinned accounts directory would read the user's real cursor.
    if (this.env.NODE_ENV === "test" && !this.env.CLAUDISH_ACCOUNTS_DIR) return null;
    let file = "absent";
    try {
      const st = statSync(harnessCursorPath(this.env));
      file = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      /* absent: nothing is known to be read */
    }
    if (this.cursorRead?.file !== file) {
      this.cursorRead = { file, cursor: readCursorFile(this.env) };
    }
    return this.cursorRead;
  }

  /**
   * Give the model the time that was read: the intervals `cursor` vouches for (`readIn`) and the
   * days marked as read in full, but one read again since the model was loaded, which has other rows
   * now. Both must be read before the rows they speak for, and those folded first.
   */
  private takeCursor(m: ProviderModel, cursor: CursorFile | null, marks: DayMarks): void {
    if (!m.state) return;
    m.cursor = cursor;
    m.state.readIntervals = cursor ? readIn(cursor) : {};
    m.state.readDays = daySpans(
      [...marks].flatMap(([day, { reread }]) => (!reread || m.reread.has(day) ? [day] : []))
    );
  }

  /**
   * Name the hours whose use is not known, because the transcripts of their day were not all
   * read: by the cursor the model has, the login items observed that day, and the marks of the
   * hourly files. Nothing for Codex. Never throws.
   */
  private markUnknown(provider: AccountProvider, m: ProviderModel): void {
    const s = m.state;
    if (!s || provider !== "native-anthropic") return;
    const now = this.clock();
    const first = s.recordedFrom ?? s.demand[0]?.hour ?? null;
    // Each day's mark is read once, for both questions: the file may be replaced between two reads.
    const marks = new Map<string, HourlyMark | null>();
    const markOf = (day: string) => {
      let mark = marks.get(day);
      if (mark === undefined) {
        mark = hourlyMark(day, this.env);
        marks.set(day, mark);
      }
      return mark;
    };
    const spans = unknownSpans({
      now,
      firstAt: first === null ? null : Math.max(first, now - LOAD_HISTORY_MS),
      cursor: m.cursor,
      itemsOf: (from, to) =>
        Object.entries(s.itemRuns ?? {}).flatMap(([item, runs]) =>
          runs.some((run) => run.to >= from && run.from < to) ? [item] : []
        ),
      marked: (day) => markOf(day)?.complete === true,
      // A day read again by any process has other figures than this model until it is loaded anew.
      outdated: (day) => markOf(day)?.reread === true && !m.reread.has(day),
    });
    if (spans.length > 0) s.unknown = spans;
    else s.unknown = undefined;
  }

  /**
   * The pool's active account as `state.json` says it NOW: the model's
   * `poolActive` is refreshed at most every REFRESH_MIN_MS, and the report's
   * `accounts[].active` must match `usage`. Read from `statePath(this.env)`,
   * not the process singleton, so a service built for another accounts dir reads
   * its own file. An unreadable or corrupt file falls back to the model's value.
   */
  private activeNow(provider: AccountProvider, s: AllowanceState): string | null {
    if (provider === "native-anthropic") {
      try {
        const held = this.claudeTargets(getAccountRegistry().listAccounts(provider))?.held;
        if (held !== undefined) return held;
      } catch {
        /* an unreadable account list falls back to state.json */
      }
    }
    return this.stateActive(provider, s);
  }

  /**
   * Where the forecast's paths start, the account the panel draws first. For the
   * Claude pool: the account being spent now by evidence (`spendingNow`: the most
   * tokens served in the last hour, from Claude Code's transcripts and claudish's
   * responses), else the account Claude Code holds, else `state.json`'s active. A
   * recorded active account goes stale while Claude Code serves on its own login;
   * the tokens being charged do not. Codex: `state.json`'s active.
   */
  private startAccount(provider: AccountProvider, s: AllowanceState, now: number): string | null {
    if (provider !== "native-anthropic") return this.stateActive(provider, s);
    let held: string | null = null;
    try {
      held = this.claudeTargets(getAccountRegistry().listAccounts(provider))?.held ?? null;
    } catch {
      /* an unreadable account list: no held account */
    }
    return stickyAccountOf({
      active: this.stateActive(provider, s),
      activeAt: this.stateActiveAt(provider),
      spending: spendingNow(s, now),
      held,
      now,
    });
  }

  /** `state.json`'s `activeAt` for the provider; null when absent or unreadable. */
  private stateActiveAt(provider: AccountProvider): number | null {
    try {
      this.reportStateStore ??= new StateStore({ path: statePath(this.env) });
      const read = this.reportStateStore.read();
      if (read.kind === "failed") return null;
      return read.state.providers[provider]?.activeAt ?? null;
    } catch {
      return null;
    }
  }

  /**
   * `state.json`'s `active` for the provider: the account the proxy's switching
   * rule keeps while it is under its switch-at (`isActive` in `pool.ts`), so
   * the trajectory's paths start where the proxy would. An unreadable or
   * corrupt file falls back to the model's value.
   */
  private stateActive(provider: AccountProvider, s: AllowanceState): string | null {
    try {
      this.reportStateStore ??= new StateStore({ path: statePath(this.env) });
      const read = this.reportStateStore.read();
      if (read.kind === "failed") return s.poolActive ?? null;
      return read.state.providers[provider]?.active ?? null;
    } catch {
      return s.poolActive ?? null;
    }
  }

  /**
   * Each account's `loginAt` from `state.json`, read as {@link activeNow} reads
   * `active`. An unreadable file answers none: the model then keeps the ledger.
   */
  private loginTimes(provider: AccountProvider): Record<string, number> {
    try {
      this.reportStateStore ??= new StateStore({ path: statePath(this.env) });
      const read = this.reportStateStore.read();
      if (read.kind === "failed") return {};
      const out: Record<string, number> = {};
      for (const [id, st] of Object.entries(read.state.providers[provider]?.accounts ?? {})) {
        if (typeof st.loginAt === "number" && Number.isFinite(st.loginAt)) out[id] = st.loginAt;
      }
      return out;
    } catch {
      return {};
    }
  }

  // -------------------------------------------------------------------------
  // The model, off the request path

  private modelFor(provider: AccountProvider): ProviderModel {
    let m = this.models.get(provider);
    if (!m) {
      const now = this.clock();
      m = {
        cfg: this.configFor(provider),
        state: null,
        cursor: null,
        reread: new Set(),
        loading: false,
        loadTimer: null,
        tail: null,
        lastTailAt: 0,
        pending: [],
        loadFailures: 0,
        nextLoadAt: 0,
        cal: localCalendar(now),
        calBuiltAt: now,
        fc: null,
        plans: new Map(),
        requests: new Map(),
        dirty: new Set(),
        staleDecisions: 0,
        loggedStale: 0,
        lastServedAt: 0,
        lastEvalAt: 0,
        timer: null,
        chain: Promise.resolve(),
        scheduled: false,
        sinks: new Set(),
        label: undefined,
        payload: null,
        pace: null,
        lastAlerts: { active: [], blockedNow: false, status: "insufficient-evidence", pace: null },
      };
      this.models.set(provider, m);
    }
    return m;
  }

  private configFor(provider: AccountProvider): AllowanceConfig {
    let strategy: StrategyName = "sticky";
    let thresholds: SwitchThresholds = {};
    let priority: readonly string[] | undefined;
    let keep: string | null = null;
    try {
      const registry = getAccountRegistry();
      strategy = registry.settingsFor(provider).strategy;
      priority = priorityFor(provider, registry.settingsFor(provider).priority, this.env);
      // While Claude Code holds the account the user chose by hand, the forecast stays on it until
      // it is spent, as the follow does.
      if (provider === "native-anthropic") keep = this.heldManualPick();
      // The values the user set, not the defaulted ones: `thresholdFor` applies the default
      // (99 %, the same for every provider).
      const entry = registry.snapshot(provider).settings[provider];
      thresholds = {
        ...(entry?.switchAt !== undefined ? { switchAt: entry.switchAt } : {}),
        ...(entry?.switchAtByWindow ? { switchAtByWindow: { ...entry.switchAtByWindow } } : {}),
      };
    } catch {
      /* an unreadable account list reads as sticky at the default threshold */
    }
    // The Claude pool counts weighted tokens: a cache read draws a fraction of an input token.
    const tokenWeights = provider === "native-anthropic" ? claudeTokenWeights() : null;
    return {
      ...DEFAULT_ALLOWANCE_CONFIG,
      strategy,
      thresholds,
      ...(priority ? { priority } : {}),
      ...(keep ? { keep } : {}),
      ...(tokenWeights ? { tokenWeights } : {}),
      provider: costProviderOf(provider),
    };
  }

  /** Run `task` on its own tick, after every task already scheduled for this provider. */
  private enqueue(
    m: ProviderModel,
    task: () => Promise<void> | void,
    kind: "load" | "fold" | "alert" = "fold"
  ): void {
    m.chain = m.chain
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(task)
      .catch((err) => this.warnTaskOnce(kind, err));
  }

  /** After a recorded response: buffer it until the request settles. */
  private afterResponse(row: LedgerRow): void {
    const provider = row.provider;
    // Only a pool has an allowance model; a single login's rows are history only.
    if (!isAccountProvider(provider)) return;
    const m = this.modelFor(provider);
    const event = toEvent(row);
    if (event) this.buffer(m, event);
    if (row.kind === "response" && row.outcome === "ok") {
      m.lastServedAt = this.clock();
      this.ensureTimer(provider, m);
    }
  }

  /**
   * Buffer one row for the next fold. Before the first load nothing drains the
   * buffer, so a model that never loads drops its oldest row, with one warning.
   */
  private buffer(m: ProviderModel, e: AllowanceEvent): void {
    m.pending.push(e);
    if (m.pending.length <= PENDING_MAX) return;
    m.pending.splice(0, m.pending.length - PENDING_MAX);
    this.warnPendingOnce();
  }

  /** Fold the buffered rows, replan what is stale, step the alerts when due. */
  private scheduleFold(provider: AccountProvider, m: ProviderModel): void {
    if (m.scheduled) return;
    m.scheduled = true;
    this.enqueue(m, () => this.refresh(provider, m));
    this.enqueue(m, () => this.refreshForecast(m));
    this.enqueue(m, () => this.replan(m));
    this.enqueue(
      m,
      async () => {
        m.scheduled = false;
        if (this.clock() - m.lastEvalAt >= m.cfg.EVAL_CADENCE_MS) {
          await this.alertStep(provider, m, true);
        }
      },
      "alert"
    );
  }

  private ensureTimer(provider: AccountProvider, m: ProviderModel): void {
    if (m.timer) return;
    m.timer = setInterval(() => {
      if (this.clock() - m.lastServedAt > SERVED_RECENTLY_MS) {
        if (m.timer) clearInterval(m.timer);
        m.timer = null;
        return;
      }
      // A step due while a request is in flight waits for the next tick (§2.4).
      if (this.idle()) void this.evaluateAlerts(provider);
    }, m.cfg.EVAL_CADENCE_MS);
    m.timer.unref?.();
  }

  /**
   * The lazy load (§2.4). Idempotent; a failure leaves the state unloaded, is
   * logged once, and holds the next attempt off for LOAD_RETRY_MIN_MS, doubling
   * per consecutive failure up to LOAD_RETRY_MAX_MS. With `anew` a loaded model is replaced, and
   * answers until the new one is there; it stays when the load fails.
   */
  private async load(provider: AccountProvider, m: ProviderModel, anew = false): Promise<void> {
    if ((m.state && !anew) || m.loading || !this.idle() || this.clock() < m.nextLoadAt) return;
    m.loading = true;
    try {
      const now = this.clock();
      // The rollup/raw handoff on a whole hour: an hourly rollup covers its
      // whole hour, so a cutoff inside one would count its later half twice.
      const handoff = Math.floor((now - LOAD_RAW_MS) / HOUR_MS) * HOUR_MS;
      // The tail is primed BEFORE the reads: a row another process appends in
      // between is in both, and the fold's id dedup drops the second copy. Primed
      // after, it would be in neither. It covers every day the raw read covers
      // (the handoff's day on), so a row appended later to one of them (a
      // request open across midnight UTC) is folded as a fresh load would read
      // it. Older days are compacted and read from their hourly files; a late
      // raw row there is MTL-325.
      const tail = createLedgerTail({
        startAtEnd: true,
        fromDay: utcDay(handoff),
        now,
        env: this.env,
      });
      await tail.tail();
      // Before the ledger: the feeder writes its rows first, so every row of the time read is there.
      const reads = this.cursorNow(provider);
      const marks = this.marksNow(provider);
      const reread = rereadIn(marks);
      const [older, recent] = await Promise.all([
        readLedger({ sinceMs: now - LOAD_HISTORY_MS, untilMs: handoff, env: this.env }),
        readLedger({ sinceMs: handoff, source: "raw", env: this.env }),
      ]);
      const rows = [...older.rows, ...(await this.withReread(recent.rows, handoff, reread))];
      if (provider === "native-anthropic") {
        rows.push(
          ...(await this.missingItemLogins(older.rows, now - LOAD_HISTORY_MS, handoff, now))
        );
      }
      const events = this.eventsOf(provider, rows);
      events.push(this.accountsEvent(provider, now, rows));
      m.cfg = this.configFor(provider);
      m.state = observeAll(initialState(), events, m.cfg);
      m.reread = reread;
      if (reads) this.takeCursor(m, reads.cursor, marks);
      this.markUnknown(provider, m);
      dropReadingsBeforeLogin(m.state, this.loginTimes(provider));
      m.tail = tail;
      m.lastTailAt = now;
      m.loadFailures = 0;
      m.nextLoadAt = 0;
      log(
        `[allowance] ${provider}: model loaded from ${events.length} event(s) in ${this.clock() - now} ms`
      );
    } catch (err) {
      m.nextLoadAt =
        this.clock() + Math.min(LOAD_RETRY_MAX_MS, LOAD_RETRY_MIN_MS * 2 ** m.loadFailures);
      m.loadFailures++;
      this.warnOnce(
        `the model could not be loaded: ${String((err as Error)?.message ?? err).slice(0, 120)}`
      );
    } finally {
      m.loading = false;
    }
  }

  /**
   * The raw rows from `sinceMs` on, with the use of each day in `reread` taken from its hourly
   * file instead of its raw segment.
   */
  private async withReread(
    raw: LedgerRow[],
    sinceMs: number,
    reread: ReadonlySet<string>
  ): Promise<LedgerRow[]> {
    const last = [...reread].sort().at(-1);
    const untilMs = last === undefined ? 0 : dayStart(last) + DAY_MS;
    if (untilMs <= sinceMs) return raw;
    const { rows } = await readLedger({ sinceMs, untilMs, env: this.env });
    return [
      ...raw.filter((r) => r.kind !== "harness-usage" || !reread.has(utcDay(r.at))),
      ...rows.filter((r) => r.kind === "harness-rollup" && reread.has(utcDay(r.hour))),
    ];
  }

  /**
   * The `item-login` rows of `[sinceMs, untilMs)` that `rows` lacks: an hourly file keeps none, and
   * without them no span of its day is covered, so an account would lose its measured size at a
   * restart. From the usage store, or from the raw segments still on disk when it cannot be read.
   */
  private async missingItemLogins(
    rows: readonly LedgerRow[],
    sinceMs: number,
    untilMs: number,
    now: number
  ): Promise<ItemLoginRow[]> {
    let logins: ItemLoginRow[] | null = null;
    try {
      const store = usageStore(this.env, { now });
      logins =
        store?.itemLogins(sinceMs).flatMap((o) => {
          const row = o.at < untilMs ? buildItemLoginRow(o) : null;
          return row ? [row] : [];
        }) ?? null;
    } catch {
      /* read the raw segments */
    }
    logins ??= (await readLedger({ sinceMs, untilMs, source: "raw", env: this.env })).rows.filter(
      (r): r is ItemLoginRow => r.kind === "item-login"
    );
    const keyOf = (r: ItemLoginRow) => `${r.at}:${r.item}:${r.accountId}:${r.cause}`;
    const seen = new Set(rows.flatMap((r) => (r.kind === "item-login" ? [keyOf(r)] : [])));
    return logins.filter((r) => {
      const key = keyOf(r);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** This provider's rows as events, oldest first. */
  private eventsOf(provider: AccountProvider, rows: LedgerRow[]): AllowanceEvent[] {
    return rows
      .filter((r) => r.provider === provider)
      .map(modelEventOf)
      .filter((e): e is AllowanceEvent => e !== null)
      .sort((a, b) => eventTime(a) - eventTime(b));
  }

  /**
   * The registry's account list as the model's `accounts` event; plan classes
   * from the rows, each account's own `maxUsageByWindow` from its record. For
   * the Claude pool, the accounts a switch may not move Claude Code's login to
   * are marked not eligible ({@link claudeTargets}), and the active account is
   * the one Claude Code's login holds here. An account Claude Code holds is capacity like any
   * other ({@link claudeForecastTargets}).
   */
  private accountsEvent(provider: AccountProvider, now: number, rows: LedgerRow[]): AllowanceEvent {
    const planClass = new Map<string, PlanClass | null>();
    for (const r of rows) {
      if (r.kind === "response" && r.provider === provider && r.planClass) {
        planClass.set(r.accountId, r.planClass);
      }
    }
    const records = getAccountRegistry().listAccounts(provider);
    let active: string | null | undefined;
    try {
      active = getStateStore().activeId(provider) ?? null;
    } catch {
      active = undefined; // unreadable: keep the last one
    }
    const claude = provider === "native-anthropic" ? this.claudeTargets(records) : null;
    if (claude?.held !== undefined) active = claude.held;
    // A quota rejection's exhaustedUntil: the simulator serves nothing before it, as the pool does.
    let exhausted: Record<string, { exhaustedUntil?: number }> = {};
    try {
      exhausted = getStateStore().read().state.providers[provider]?.accounts ?? {};
    } catch {
      /* unreadable: no marks */
    }
    return {
      kind: "accounts",
      at: now,
      ...(active !== undefined ? { active } : {}),
      accounts: records.map((r, order) => ({
        id: r.id,
        order,
        enabled: r.enabled,
        planClass: planClass.get(r.id) ?? null,
        ...((exhausted[r.id]?.exhaustedUntil ?? 0) > now
          ? { exhaustedUntil: exhausted[r.id]?.exhaustedUntil as number }
          : {}),
        // A Claude account's rate tier or plan: same-plan accounts share a measured size.
        ...(provider === "native-anthropic" && claudePlanGroup(r.identity)
          ? { planGroup: claudePlanGroup(r.identity) as string }
          : {}),
        ...(r.maxUsageByWindow ? { maxUsageByWindow: { ...r.maxUsageByWindow } } : {}),
        ...(claude && !claudeEligible(r.id, claude) ? { eligible: false } : {}),
      })),
    };
  }

  /**
   * The Claude accounts a switch of Claude Code's login may move to: those
   * claudish holds that need no login (the follow's `targetReason`). Also the
   * one account Claude Code's login holds here, when exactly one does. An
   * unreadable state answers null: no account is marked, as before.
   */
  private claudeTargets(
    records: readonly AccountRecord[]
  ): { targets: Set<string>; held?: string } | null {
    try {
      const store = getStateStore();
      const snapshot = store.ownershipSnapshot({ force: false });
      if (!snapshot.readable) return null;
      const item = claudeCodeItemBinding(this.env);
      const states = store.read().state.providers["native-anthropic"]?.accounts ?? {};
      const byId = new Map(records.map((r) => [r.id, r]));
      return claudeForecastTargets(
        records.map((r) => r.id),
        {
          holder: (id) => {
            const r = byId.get(id);
            const holder = claudeOwnership(snapshot, {
              provider: "native-anthropic",
              id,
              label: r?.label ?? id,
            });
            if (holder.kind === "claude-code") {
              return { kind: "claude-code", here: !!item && sameItemBinding(holder.item, item) };
            }
            return { kind: holder.kind === "claudish" ? "claudish" : "unknown" };
          },
          needsLogin: (id) => states[id]?.needsReauth !== undefined,
        }
      );
    } catch {
      return null;
    }
  }

  /**
   * Fold pending own rows, and the ledger tail at most every REFRESH_MIN_MS, or
   * at once when more transcript time was read. The state takes the new read
   * intervals only together with the rows of that time: a stretch trusted before
   * its rows are folded reads its use as a tiny size. A day whose transcripts were read again
   * since the load has other figures than the ones folded, so the model is loaded anew; the day
   * stays unknown until that is done, which a request in flight or a failed read puts off.
   */
  private async refresh(provider: AccountProvider, m: ProviderModel): Promise<void> {
    if (!m.state) return;
    if ([...rereadIn(this.marksNow(provider))].some((day) => !m.reread.has(day))) {
      await this.load(provider, m, true);
    }
    const now = this.clock();
    const events = m.pending.splice(0);
    // Before the tail: the feeder writes its rows first, so the tail holds every row of that time.
    let reads = this.cursorNow(provider);
    const marks = this.marksNow(provider);
    const readOn = reads !== null && reads.cursor !== m.cursor;
    if (m.tail && (readOn || now - m.lastTailAt >= REFRESH_MIN_MS) && this.idle()) {
      m.lastTailAt = now;
      const rows: LedgerRow[] = [];
      // One call reads a bounded piece of each segment.
      for (let more = true; more; ) {
        const read = await m.tail.tail();
        rows.push(...read.rows);
        more = readOn && read.rows.length + read.skipped > 0;
      }
      events.push(...this.eventsOf(provider, rows));
      try {
        events.push(this.accountsEvent(provider, now, rows));
      } catch {
        /* an unreadable account list keeps the last one */
      }
      const cfg = this.configFor(provider);
      if (cfg.strategy !== m.cfg.strategy) m.plans.clear();
      m.cfg = cfg;
    } else {
      reads = null;
    }
    if (now - m.calBuiltAt >= DAY_MS) {
      m.cal = localCalendar(now);
      m.calBuiltAt = now;
    }
    if (events.length > 0) {
      events.sort((a, b) => eventTime(a) - eventTime(b));
      m.state = observeAllInPlace(m.state, events, m.cfg);
    }
    if (reads) this.takeCursor(m, reads.cursor, marks);
    this.markUnknown(provider, m);
    dropReadingsBeforeLogin(m.state, this.loginTimes(provider));
  }

  /**
   * Recompute the memoized forecast when its key moved, in slices (one per
   * `setImmediate` tick): 1000 paths in one run held the event loop for the
   * whole forecast. The state is not folded meanwhile: every fold runs on the
   * same chain.
   */
  private async refreshForecast(m: ProviderModel): Promise<void> {
    if (!m.state) return;
    const now = this.clock();
    const horizon = m.cfg.SIM_MAX_STEPS * HOUR_MS;
    if (m.fc && m.fc.key === forecastKey(m.state, now, horizon, m.cal, m.cfg)) return;
    m.fc = await runSliced(forecastSliced(m.state, now, horizon, m.cal, m.cfg));
  }

  /**
   * Replan every thread that decided since the last replan, and the pool, when
   * stale: one key per `setImmediate` tick, so a team's N threads are N short
   * tasks and never one ~N × PLAN_LATENCY block.
   */
  private async replan(m: ProviderModel): Promise<void> {
    if (!m.state || !STRATEGIES[m.cfg.strategy].plan) {
      m.dirty.clear();
      return;
    }
    const keys = new Set([...m.dirty, ""]);
    m.dirty.clear();
    for (const key of keys) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!m.state || !STRATEGIES[m.cfg.strategy].plan) return;
      const last = m.requests.get(key);
      if (!last) continue;
      const request = { ...last, now: this.clock() };
      const plan = m.plans.get(key) ?? null;
      const stale =
        plan === null ||
        (m.fc !== null && plan.forecastKey !== m.fc.key) ||
        choose(m.state, request, plan, m.cal, m.cfg).plan?.stale === true;
      if (!stale) continue;
      remember(m.plans, key, planFor(m.state, request, m.cal, m.cfg, m.fc ?? undefined));
    }
  }

  /**
   * `alerts` against the shared memory, under the try-lock. A transition is
   * announced only when this process's own write added its id; a lock not had
   * within ALERTS_LOCK_WAIT_MS skips the step (the next one runs in 5 min).
   *
   * The evaluation always runs OUTSIDE the lock, one simulation per tick
   * (orchestrator decision 3 after step 12), against the memory as last read.
   * Under the lock the memory is compared with that read: equal, the result is
   * written (after the lock fence); moved by another process, the lock is
   * released and the sliced evaluation redone against the new memory, at most
   * ALERTS_CAS_ATTEMPTS times. Nothing synchronous and long runs under the lock.
   *
   * `announce: false` (the report) evaluates against the shared memory and
   * stops there: no lock, no write, no announcement, no label.
   */
  private async alertStep(
    provider: AccountProvider,
    m: ProviderModel,
    announce: boolean
  ): Promise<Transition[]> {
    if (!m.state) return [];
    const now = this.clock();
    if (announce) m.lastEvalAt = now;
    await this.refreshForecast(m);
    if (!m.state) return [];
    const state = m.state;
    const fc = m.fc ?? undefined;
    let peek = readAlertsFile(this.env).providers[provider]?.memory ?? null;
    let won: Transition[] = [];
    let landed: AlertsRun | null = null;
    for (let attempt = 0; attempt < ALERTS_CAS_ATTEMPTS && landed === null; attempt++) {
      // Only the report reads the safe pace: an announce step never pays for its scan.
      const result = await runSliced(
        alertsSliced(state, now, peek, m.cal, m.cfg, fc, {
          reuse: m.payload,
          pace: !announce,
          paceReuse: m.pace,
        })
      );
      if (result.payload) m.payload = result.payload;
      if (result.pace) m.pace = result.pace;
      if (!announce) {
        m.lastAlerts = {
          active: result.active,
          blockedNow: result.blockedNow,
          status: result.status,
          pace: result.pace,
        };
        return [];
      }
      let handle: Awaited<ReturnType<typeof acquireFileLock>>;
      try {
        handle = await acquireFileLock(allowanceAlertsLockPath(this.env), {
          timeoutMs: ALERTS_LOCK_WAIT_MS,
          pollMs: 25,
          staleMs: ALERTS_LOCK_STALE_MS,
          heartbeatMs: 0,
          log,
        });
      } catch (err) {
        if (err instanceof FileLockUnavailableError) return [];
        throw err;
      }
      try {
        const file = readAlertsFile(this.env);
        const prior = file.providers[provider] ?? null;
        const memory = prior?.memory ?? null;
        if (JSON.stringify(memory) !== JSON.stringify(peek)) {
          // Another process moved the memory: redo, sliced, outside the lock.
          peek = memory;
          continue;
        }
        const announced = new Set(prior?.announced ?? []);
        const wins = result.transitions.filter((t) => !announced.has(t.id));
        file.providers[provider] = {
          memory: result.memory,
          announced: [...(prior?.announced ?? []), ...wins.map((t) => t.id)].slice(-ANNOUNCED_MAX),
        };
        // A holder stolen from (suspended past ALERTS_LOCK_STALE_MS) must not write.
        if (!handle.holdsLock()) {
          this.warnOnce("the alert memory lock was lost; nothing was written");
          return [];
        }
        atomicWriteFileSync(allowanceAlertsPath(this.env), `${JSON.stringify(file)}\n`);
        won = wins;
        landed = result;
      } catch (err) {
        // No write, no win: nothing is announced from an evaluation that did not land.
        this.warnOnce(
          `the alert memory could not be updated: ${String((err as Error)?.message ?? err).slice(0, 120)}`
        );
        return [];
      } finally {
        handle.release();
      }
    }
    if (landed === null) {
      log(`[allowance] ${provider}: the alert memory kept moving; step skipped`);
      return [];
    }
    m.lastAlerts = {
      active: landed.active,
      blockedNow: landed.blockedNow,
      status: landed.status,
      pace: null,
    };
    const active = landed.active;
    const status = landed.status;

    const accounts = accountViews(m.state, now, m.cfg).length;
    for (const t of won) {
      const line = allowanceNotice(
        provider,
        t,
        active.find((a) => a.level === t.level),
        accounts
      );
      log(`[allowance] ${provider}: ${t.level} ${t.to} (${t.id})`);
      if (line && (t.to === "raised" || t.to === "escalated" || t.to === "cleared")) {
        logStderr(line);
      }
    }
    if (m.staleDecisions !== m.loggedStale) {
      m.loggedStale = m.staleDecisions;
      log(`[allowance] ${provider}: staleDecisions=${m.staleDecisions}`);
    }
    this.publishLabel(m, now, status, active);
    return won;
  }

  private publishLabel(
    m: ProviderModel,
    now: number,
    status: "ok" | "insufficient-evidence",
    active: Alert[]
  ): void {
    if (!m.state) return;
    let label: AllowanceLabel | undefined;
    if (status === "ok") {
      // The same figure as the report's `combined`, as a share of its capacity.
      const views = poolViews(m.state, now, m.cfg);
      const pool = poolRemaining(views, m.cfg.thresholds);
      const remainingPct =
        pool === null || pool.capacity <= 0
          ? null
          : Math.round((100 * Math.max(0, pool.remainingNow)) / pool.capacity);
      const top = active[0];
      const span = top ? gapSpan(top) : null;
      label = {
        level: top ? top.level : "ok",
        remainingPct,
        gapStartSec: span ? Math.round(span.start / 1000) : null,
        gapEndSec: span ? Math.round(span.end / 1000) : null,
        observedAt: now,
      };
    }
    m.label = label;
    for (const sink of m.sinks) {
      try {
        sink.setAllowanceLabel(label);
      } catch {
        /* the label is advisory */
      }
    }
  }

  /**
   * After a successful lease: the thread's account for its next request. A
   * change of account is a switch. Never throws.
   */
  noteSelection(
    provider: AccountProvider,
    threadKey: ThreadKey | null,
    account: string,
    now: number
  ): void {
    if (!threadKey) return;
    try {
      const key = `${provider}\u0000${threadKey}`;
      const prev = this.thread(provider, threadKey, now);
      const switched = prev !== undefined && prev.account !== account;
      this.threads.delete(key);
      this.threads.set(key, {
        account,
        lastSwitchAt: switched ? now : (prev?.lastSwitchAt ?? null),
        lastAt: now,
      });
      while (this.threads.size > THREAD_MAP_MAX) {
        const oldest = this.threads.keys().next().value;
        if (oldest === undefined) break;
        this.threads.delete(oldest);
      }
    } catch (err) {
      this.warnRankOnce(err);
    }
  }

  /** A thread's entry, or undefined once it has been idle past THREAD_IDLE_MS. */
  private thread(
    provider: AccountProvider,
    threadKey: ThreadKey,
    now: number
  ): ThreadEntry | undefined {
    const key = `${provider}\u0000${threadKey}`;
    const entry = this.threads.get(key);
    if (entry && now - entry.lastAt > THREAD_IDLE_MS) {
      this.threads.delete(key);
      return undefined;
    }
    return entry;
  }

  warnRankOnce(err: unknown): void {
    if (this.rankWarned) return;
    this.rankWarned = true;
    try {
      const why = String((err as Error)?.message ?? err).slice(0, 120);
      log(`[allowance] the ranker failed and declines to sticky: ${why}`);
    } catch {
      /* non-fatal */
    }
  }

  /** One line per kind of scheduled task: a load, fold or alert failure never uses up the ranker's warning. */
  private warnTaskOnce(kind: "load" | "fold" | "alert", err: unknown): void {
    if (this.taskWarned.has(kind)) return;
    this.taskWarned.add(kind);
    try {
      const why = String((err as Error)?.message ?? err).slice(0, 120);
      log(`[allowance] a scheduled ${kind} task failed: ${why}`);
    } catch {
      /* non-fatal */
    }
  }

  private warnPendingOnce(): void {
    if (this.pendingWarned) return;
    this.pendingWarned = true;
    try {
      log(`[allowance] the fold buffer is full (${PENDING_MAX} rows); the oldest are dropped`);
    } catch {
      /* non-fatal */
    }
  }

  private warnOnce(message: string): void {
    if (this.warned) return;
    this.warned = true;
    try {
      log(`[allowance] ${message}`);
    } catch {
      /* non-fatal */
    }
  }
}

/** Drive a sliced evaluation, one step per `setImmediate` tick. */
async function runSliced<T>(gen: Generator<void, T>): Promise<T> {
  for (;;) {
    const next = gen.next();
    if (next.done) return next.value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const iso = (at: number): string => new Date(at).toISOString();
const isoOrNull = (at: number | null): string | null => (at === null ? null : iso(at));

/**
 * `x` to `digits` significant digits, 0 kept as 0. The report rounds the
 * trajectory's forecast quantiles with it (4 digits): the model's 16 digits
 * were about a fifth of the trajectory's bytes, and 4 keep the worst error
 * under 1 % of an hour's p10–p90 spread. Monotone, so p10 ≤ p50 ≤ p90 holds.
 * Values ≥ 1e21 print in exponent notation, which `Number` still parses.
 */
export function toSignificant(x: number, digits: number): number {
  return x === 0 ? 0 : Number(x.toPrecision(digits));
}

/** The forecast quantiles' significant digits (R3): 4 cost the bytes of 3 in cu. */
const FORECAST_DIGITS = 4;

/** The views the pool's totals are counted on: in shares where the pool counts reported percentages. */
function poolViews(s: AllowanceState, now: number, cfg: AllowanceConfig): AccountView[] {
  return countsPercent(cfg) ? shareViews(s, now, cfg).views : accountViews(s, now, cfg);
}

/**
 * The ONE "remaining" of the report's `combined` and the status line's
 * `pool N%`: `combinedNow` (Σ_a min_w r/β in cu, or Σ_a min_w r in
 * account-fraction) over the full capacity in the same unit (Σ_a min_w 1/β, or
 * the read accounts' sizes, 1 each unless counted in shares). Null with no read account.
 */
export function poolRemaining(
  views: readonly AccountView[],
  thresholds: AllowanceConfig["thresholds"] = {}
): { remainingNow: number; capacity: number; unit: "cu" | "account-fraction" } | null {
  // An unread account's assumed window is no reading: it counts in neither left nor capacity.
  const read = views.filter((v) => isRead(v) && !v.unread);
  if (read.length === 0) return null;
  // Each window's switch-at is the account's full: left and capacity both stop at that mark.
  const full = (v: AccountView, w: ViewWindow) => switchAtOf(v, w.slot, thresholds);
  const now = combinedNow(read, full);
  let capacity = 0;
  for (const v of read) {
    let least = Number.POSITIVE_INFINITY;
    for (const w of v.windows) {
      const size =
        now.unit === "account-fraction" ? (v.share ?? 1) : 1 / (v.beta[w.key]?.value ?? 1);
      least = Math.min(least, full(v, w) * size);
    }
    if (Number.isFinite(least)) capacity += least;
  }
  return { remainingNow: now.value, capacity, unit: now.unit };
}

/** The report's `burn.pool`: rates per hour in the largest plan's weekly allowances → shares per week. */
function poolBurnView(pace: PoolPace, safe: number | undefined) {
  const perWeek = (rate: number | null | undefined) =>
    rate === null || rate === undefined || !(pace.total > 0) ? null : (rate * 168) / pace.total;
  const { week, day, hiddenUpTo, weekHours } = pace.rates;
  return {
    week: perWeek(week),
    day: perWeek(day),
    safe: perWeek(safe),
    hiddenUpTo: weekHours > 0 ? perWeek(hiddenUpTo / weekHours) : null,
  };
}

/** What `buildReport` reads of the last alert evaluation. */
export interface ReportAlerts {
  active: Alert[];
  blockedNow: boolean;
  status: "ok" | "insufficient-evidence";
  /** The safe pace while no alert is active (report evaluations only); absent or null otherwise. */
  pace?: PaceResult | null;
}

/**
 * A switch's likelihood curve as the report sends it (MTL-299): 3 decimals,
 * leading and trailing zeros trimmed with `start` moved to the first kept
 * hour. Absent when nothing survives the rounding.
 */
function likelihoodView(l: {
  start: number;
  p: readonly number[];
}): { start: string; stepHours: 1; p: number[] } | undefined {
  const p = l.p.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000);
  const first = p.findIndex((v) => v > 0);
  if (first < 0) return undefined;
  let last = p.length - 1;
  while (last > first && p[last] === 0) last--;
  return { start: iso(l.start + first * HOUR_MS), stepHours: 1, p: p.slice(first, last + 1) };
}

/** A trajectory switch as the report sends it: p10 / p50 / p90 as ISO, the curve trimmed. */
function switchView(sw: Trajectory["switches"][number]) {
  return {
    accountId: sw.account,
    soonest: iso(sw.q.p10),
    usual: iso(sw.q.p50),
    latest: iso(sw.q.p90),
    probability: Math.min(1, Math.max(0, sw.probability)),
    likelihood: likelihoodView(sw.likelihood),
  };
}

/** A trajectory blocked run as the report sends it: the paths' median start and end. */
function blockedView(b: Trajectory["blocked"][number]) {
  return { from: iso(b.from.p50), to: iso(b.to.p50), kind: b.kind, probability: b.probability };
}

/**
 * The Claude accounts the forecast may serve from, and the one Claude Code holds in this
 * process's item (`held`, when exactly one). An account Claude Code holds is capacity in any
 * item: Claude Code spends it, and a switch moves Claude Code's login, not claudish's token
 * (claudish's own signing keeps its restriction in `pool.ts`). An account claudish holds counts
 * when it needs no login; one whose holder is unknown, or that needs a login, does not.
 */
export function claudeForecastTargets(
  ids: readonly string[],
  o: {
    holder: (
      id: string
    ) => { kind: "claude-code"; here: boolean } | { kind: "claudish" | "unknown" };
    needsLogin: (id: string) => boolean;
  }
): { targets: Set<string>; held?: string } {
  const targets = new Set<string>();
  const held: string[] = [];
  for (const id of ids) {
    const h = o.holder(id);
    if (h.kind === "claude-code" && h.here) held.push(id);
    if (h.kind === "unknown" || o.needsLogin(id)) continue;
    targets.add(id);
  }
  return { targets, ...(held.length === 1 ? { held: held[0] } : {}) };
}

/** May the forecast's selection move to Claude account `id`? ({@link claudeForecastTargets}) */
export function claudeEligible(
  id: string,
  claude: { targets: Set<string>; held?: string }
): boolean {
  return claude.targets.has(id) || claude.held === id;
}

/** A pace-forecast gap as the report writes it. */
function paceGapView(g: Pick<Gap, "kind" | "start" | "end">): {
  kind: "7d" | "5h";
  start: string;
  end: string;
} {
  return { kind: g.kind, start: iso(g.start), end: iso(g.end) };
}

/** The model's unit as the report names it: its `cu` is one token. */
function reportUnit(unit: "cu" | "account-fraction"): "tok" | "account-fraction" {
  return unit === "cu" ? "tok" : unit;
}

/**
 * The report's `usage` section (MTL-297): `usageByHour` in whole cu, a
 * positive cell at least 1 so a served hour never reads as idle. Every
 * `accounts[]` entry first, in its order (all zeros when unused), then any
 * other account that served in the span, by `order` then id. Censored minutes
 * are sparse `[cell, minutes]` pairs, minutes that round to 0 omitted; the use
 * no account is known to have served, sparse `[cell, cu]` pairs where there is any; the hours
 * whose use is not known, runs `[first cell, cells]` where there are any.
 */
function usageView(
  s: AllowanceState,
  now: number,
  views: readonly AccountView[]
): NonNullable<AllowanceReport["usage"]> {
  const grid = usageByHour(s, now, USAGE_HOURS);
  const cell = (cu: number) => (cu > 0 ? Math.max(1, Math.round(cu)) : 0);
  const byId = new Map(grid.accounts.map((a) => [a.account, a]));
  const listed = new Set(views.map((v) => v.account));
  const others = grid.accounts
    .filter((a) => !listed.has(a.account) && a.cu.some((cu) => cu > 0))
    .sort((a, b) => a.order - b.order || (a.account < b.account ? -1 : 1));
  const censored: [number, number][] = [];
  grid.censoredMinutes.forEach((minutes, i) => {
    const m = Math.min(60, Math.round(minutes));
    if (m > 0) censored.push([i, m]);
  });
  const noAccount = grid.noAccountCu.flatMap((cu, i): [number, number][] =>
    cu > 0 ? [[i, cell(cu)]] : []
  );
  return {
    start: iso(grid.start),
    stepHours: 1,
    hours: USAGE_HOURS,
    unit: "tok",
    coveredFrom: grid.coveredFrom === null ? null : iso(grid.coveredFrom),
    accounts: [
      ...views.map((v) => ({
        accountId: v.account,
        cu: (byId.get(v.account)?.cu ?? new Array<number>(grid.hours).fill(0)).map(cell),
      })),
      ...others.map((a) => ({ accountId: a.account, cu: a.cu.map(cell) })),
    ],
    ...(noAccount.length > 0 ? { noAccount } : {}),
    ...(grid.unknown.length > 0 ? { unknown: grid.unknown } : {}),
    censored,
  };
}

/** The inputs of one report: the model's state and the last evaluation. */
/**
 * An account's priority-fill fields in the report: its weekly allowance (in tokens, while the
 * pool's sizes are measured), its
 * 1-based place in the fill order (`priority`, else config order), the pin flag, and the whole
 * days since it last served (the ledger's age when it served none in it).
 */
function priorityFieldsOf(
  v: AccountView,
  views: readonly AccountView[],
  s: AllowanceState,
  now: number,
  priority: readonly string[] | undefined,
  pinned: boolean,
  sized: boolean
): {
  weeklyTokens?: number;
  priority: number;
  priorityPinned?: true;
  unusedDays?: number;
} {
  const weekly = sized ? weeklyAllowance(v) : null;
  const named = new Map((priority ?? []).map((id, i) => [id, i]));
  const place = (x: AccountView) => named.get(x.account) ?? named.size + x.order;
  const rank =
    1 +
    views.filter((x) => place(x) < place(v) || (place(x) === place(v) && x.order < v.order)).length;
  const served = s.accounts[v.account]?.served;
  const last = served && served.length > 0 ? served[served.length - 1]?.at : undefined;
  const age = ledgerDays(s, now);
  const unusedDays =
    last !== undefined
      ? Math.max(0, Math.floor((now - last) / 86_400_000))
      : age > 0
        ? Math.floor(age)
        : undefined;
  return {
    ...(weekly ? { weeklyTokens: Math.round(weekly.weekly) } : {}),
    priority: rank,
    ...(pinned ? { priorityPinned: true as const } : {}),
    ...(unusedDays !== undefined ? { unusedDays } : {}),
  };
}

export interface ReportInput {
  /** The pool reported (the Codex pool when absent). */
  provider?: "openai-codex" | "native-anthropic";
  s: AllowanceState;
  now: number;
  horizonMs: number;
  cfg: AllowanceConfig;
  cal: Calendar;
  fc: Forecast | null;
  alerts: ReportAlerts;
  /** Account id → the registry's label. */
  labels: Map<string, string>;
  /**
   * The active account read at report time (for Claude, the account Claude
   * Code holds); absent → the model's `s.poolActive`. It sets
   * `accounts[].active`, and is where the trajectory's paths start unless
   * `pathStart` is given.
   */
  poolActive?: string | null;
  /**
   * Where the trajectory's paths start: the account the proxy's switching rule
   * is sticky on (`state.json` `active`); absent → `poolActive`.
   */
  pathStart?: string | null;
  /** The process that switches Claude Code's login for every session (`switcher.ts`); null: none. */
  switcher?: SwitcherView | null;
  /** The Claude pool's last refused switch while none has gone through since; null: none. */
  switchBlocked?: FollowRefusal | null;
  /** The Claude pool's transcripts are read up to here; null: not yet; absent: not said. */
  usageReadTo?: number | null;
  /** `cfg.priority` is the user's pin (`subscriptionAccounts.<provider>.priority`). */
  priorityPinned?: boolean;
  /** The Claude API price of the last 7 and 30 days (`apiPriceOfRows`); null or absent: none. */
  apiPrice?: ApiPriceFigures | null;
  /**
   * Each account's last 7 days at the Claude API's prices (`apiPriceByAccount`), by account id;
   * null or absent: none, and no account carries `apiPriceWeek`.
   */
  apiPriceByAccount?: ReadonlyMap<string, ApiPriceSpan> | null;
}

/** One span of the Claude API price as the report sends it: dollars to the cent. */
function apiPriceSpanView(s: ApiPriceSpan) {
  return {
    usd: s.usd === null ? null : Math.max(0, Math.round(s.usd * 100) / 100),
    tokens: Math.max(0, Math.round(s.tokens)),
    unpricedTokens: Math.max(0, Math.round(s.unpricedTokens)),
  };
}

/** The significant digits of an hour's share of an account's window. */
const HOURLY_DIGITS = 4;

/**
 * The drawn path's hours as the report's trajectory carries them. In `cu`, `hourly`: whole tokens,
 * and the demand. In account-fraction, `hourlyFraction`: a part is a share of an account's window,
 * far below 1, so it keeps significant digits instead, and there is no demand. `tokensPer`: the
 * tokens one unit of the path stands for (1 in `cu`); null: not known, so it stays a fraction.
 */
function hourlyView(hourly: NonNullable<Trajectory["hourly"]>, tokensPer: number | null) {
  const head = { start: iso(hourly.start), stepHours: 1 as const };
  if (tokensPer === null) {
    return {
      hourlyFraction: {
        ...head,
        served: hourly.served.map((parts) =>
          parts.map((p) => ({
            accountId: p.account,
            accountFraction: toSignificant(p.amount, HOURLY_DIGITS),
          }))
        ),
      },
    };
  }
  return {
    hourly: {
      ...head,
      served: hourly.served.map((parts) =>
        parts.map((p) => ({ accountId: p.account, tokens: Math.round(p.amount * tokensPer) }))
      ),
      demand: {
        p10: hourly.demand.p10.map((x) => Math.round(x * tokensPer)),
        p50: hourly.demand.p50.map((x) => Math.round(x * tokensPer)),
        p90: hourly.demand.p90.map((x) => Math.round(x * tokensPer)),
      },
    },
  };
}

/**
 * The `AllowanceReport` from the pure core's outputs (§3.1): ms → ISO, ids
 * cut to 8 characters, evidence `none` → a valid report with empty arrays.
 * Throws when the result does not validate: a builder that leaks a field the
 * schema refuses never ships it.
 */
export function buildReport(input: ReportInput): AllowanceReport {
  const { s, now, cfg, cal, fc } = input;
  const horizonMs = Math.min(168 * HOUR_MS, Math.max(HOUR_MS, input.horizonMs));
  const evidence = evidenceOf(s, now);
  const none = evidence === "none";
  const views = accountViews(s, now, cfg);
  const poolActive = input.poolActive !== undefined ? input.poolActive : (s.poolActive ?? null);
  // A shallow copy: the paths start from the account the proxy would keep.
  const pathStart = input.pathStart !== undefined ? input.pathStart : poolActive;
  const traj = trajectory({ ...s, poolActive: pathStart }, now, horizonMs, cal, cfg);
  // The model counts tokens in its `cu` fields; the report names the unit `tok`.
  const unit = reportUnit(fc?.unit ?? traj.unit);
  const rates = none ? { long: 0, short: 0, week: null, weekHours: null } : rateSpans(s, now);
  // A rate whose evidence is shorter than its half-life is a few turns' mean, not a rate.
  const ledgerHours = ledgerDays(s, now) * 24;
  // A rate whose evidence is shorter than its span is not sent, in either count.
  const spansView = (r: { long: number | null; short: number | null }) => ({
    long: ledgerHours < cfg.BURN_LONG_HL_H ? null : r.long,
    short: ledgerHours < cfg.BURN_SHORT_HL_H ? null : r.short,
  });
  const plain = none ? null : plainRateSpans(s, now);
  const label = (id: string) => input.labels.get(id) ?? id;
  const percent = countsPercent(cfg) ? poolPace(s, now, cfg) : null;
  const sized = percent ? !none && strongBetas(views) : unit === "tok";
  const pooled = poolViews(s, now, cfg);
  const pool = poolRemaining(pooled, cfg.thresholds);
  // Accounts of plans of different sizes are counted at their sizes, not as equal ones.
  const equalSizes = pooled.every((v) => (v.share ?? 1) === 1);
  const status = none ? "insufficient-evidence" : input.alerts.status;
  const fmt = (at: number) => formatLocalTime(at);
  // What one unit of the reported pace is in this machine's tokens: the chart ahead is drawn in
  // the unit of the hours behind it, at this machine's part of the pool's use.
  const reported = percent?.rates.week ?? 0;
  const tokensPerShare = reported > 0 && rates.week ? rates.week / reported : null;
  // One simulation at this week's pace: its gaps, its slower gaps and accountsNeeded.
  const pace = none ? null : paceForecast(s, now, cal, cfg);
  const report: AllowanceReport = {
    schema: ALLOWANCE_REPORT_SCHEMA,
    generatedAt: iso(now),
    forecastAt: fc && !none ? iso(fc.buckets[0]?.start ?? now) : null,
    provider: input.provider ?? "openai-codex",
    strategy: cfg.strategy,
    alertModel: alertStrategy(cfg.strategy),
    evidence,
    unit,
    assumption: unit === "account-fraction" && equalSizes ? "equal-capacity" : null,
    horizonHours: Math.round(horizonMs / HOUR_MS),
    accounts: views.map((v) => {
      const g = v.governing === null ? undefined : v.beta[v.governing];
      const k = v.binding === null || v.binding === v.governing ? undefined : v.kappa[v.binding];
      const lost = traj.lostAtReset[v.account];
      return {
        label: label(v.account),
        id: v.account,
        planClass: s.accounts[v.account]?.planClass ?? null,
        deliverable: v.deliverable === null ? null : Math.min(1, Math.max(0, v.deliverable)),
        binding: v.binding,
        // An unread account's one window is the simulator's assumption, never a reading.
        windows: v.windows
          .filter((w) => w.remaining !== null && !v.unread)
          .map((w) => ({
            key: w.key,
            displayId: w.slot,
            usedFraction: Math.min(1, Math.max(0, 1 - (w.remaining ?? 0))),
            resetAt: w.resetAt === null ? null : iso(w.resetAt),
            provenance: w.provenance,
            semantics: w.semantics,
          })),
        lambda: null,
        calibration: { beta: g?.quality ?? "prior", kappa: k?.quality ?? null },
        ...(v.sizing ? { sizing: v.sizing } : {}),
        // `usage`'s predicate (pool.ts `isActive`); an active id outside `accounts[]` flags none.
        active: poolActive !== null && v.account === poolActive,
        // The registry position (`accountsEvent`), disabled accounts counted: `usage`'s number − 1.
        order: v.order,
        lostAtReset: lost
          ? {
              at: iso(lost.at),
              p10: Math.min(1, Math.max(0, lost.q.p10)),
              p50: Math.min(1, Math.max(0, lost.q.p50)),
              p90: Math.min(1, Math.max(0, lost.q.p90)),
            }
          : null,
        ...priorityFieldsOf(v, views, s, now, cfg.priority, input.priorityPinned === true, sized),
        // With per-account figures, every account carries one: no use in the week prices nothing.
        ...(input.apiPriceByAccount
          ? {
              apiPriceWeek: apiPriceSpanView(
                input.apiPriceByAccount.get(v.account) ?? {
                  usd: null,
                  tokens: 0,
                  unpricedTokens: 0,
                }
              ),
            }
          : {}),
      };
    }),
    combined: {
      remainingNow: pool?.remainingNow ?? null,
      capacity: pool?.capacity ?? null,
    },
    burn: {
      ...spansView(rates),
      week: rates.week,
      // The hours `week` really covers: under 168 while the ledger is younger than a week, so the
      // label says "since Dec 2" or "last 3.4 days", never "last 7 days"; and less the hours whose
      // use is not known.
      ...(none ? {} : { weekHours: rates.weekHours }),
      // One prediction: the drawn path's highest clean multiple of its own demand, as a rate
      // (`safeRate`), in tokens only. In account fractions the demand comes from the windows' use
      // since their refill, so a multiple of it is no multiple of the ledger's tokens: no safe pace.
      sustainable: traj.safeRate ?? null,
      ...(percent && !none
        ? {
            pool: poolBurnView(percent, traj.pace?.safe),
            ...(plain ? { tokens: { ...spansView(plain), week: plain.week } } : {}),
            reportedTo: isoOrNull(percentagesReadAt(s, now)),
          }
        : {}),
      ...(input.provider === "native-anthropic" ? { sized: strongBetas(views) } : {}),
      ...(input.usageReadTo !== undefined ? { readTo: isoOrNull(input.usageReadTo) } : {}),
      unit: "tok/h",
    },
    alerts: none
      ? []
      : input.alerts.active.map((a) => {
          const r = a.remedy;
          const start = a.gap.start?.p50 ?? a.gap.atLongRate.start;
          const q = <T>(
            x: { p10: number; p25: number; p50: number; p75: number; p90: number },
            f: (n: number) => T
          ) => ({
            p10: f(x.p10),
            p25: f(x.p25),
            p50: f(x.p50),
            p75: f(x.p75),
            p90: f(x.p90),
          });
          return {
            level: a.level,
            since: iso(a.raisedAt),
            gapStartEpoch: start,
            gapStart: a.gap.start ? q(a.gap.start, iso) : null,
            gapEnd: a.gap.end ? q(a.gap.end, iso) : null,
            gapHours: a.gap.lengthMs ? q(a.gap.lengthMs, (ms) => ms / HOUR_MS) : null,
            pGap: Math.min(1, Math.max(0, a.pGap)),
            binding: a.gap.atLongRate.binding.map((b) => ({
              account: label(b.account),
              window: b.window,
            })),
            remedy: {
              kind: r.kind,
              cutToPercent: r.kind === "cut" ? Math.round(r.cutToFraction * 100) : null,
              until: r.kind === "not-addressable" ? null : iso(r.until),
              pauseHours:
                r.kind === "not-addressable" || r.pauseMs === null ? null : r.pauseMs / HOUR_MS,
              reason: r.kind === "not-addressable" ? r.reason : null,
              text: remedyText(r, start, fmt),
            },
          };
        }),
    blockedNow: none ? false : input.alerts.blockedNow,
    // In reported percentages the drawn path is that simulation: no second answer beside it.
    accountsNeeded: (percent ? traj.accountsNeeded : pace?.accountsNeeded) ?? null,
    paceForecast: pace
      ? {
          slowerFactor: pace.slowerFactor,
          gaps: percent
            ? (traj.gaps ?? []).map((g) =>
                paceGapView({ kind: g.kind, start: g.start, end: g.end ?? now + horizonMs })
              )
            : pace.gaps.map(paceGapView),
          slowerGaps: pace.slowerGaps.map(paceGapView),
        }
      : null,
    switcher: input.switcher
      ? {
          session: input.switcher.session,
          kind: input.switcher.kind,
          since: iso(input.switcher.since),
          self: input.switcher.self,
        }
      : null,
    // Every report carries the key, null while nothing is refused.
    switchBlocked: input.switchBlocked
      ? {
          at: iso(input.switchBlocked.at),
          from: input.switchBlocked.from,
          to: input.switchBlocked.to,
          kind: input.switchBlocked.kind,
          reason: input.switchBlocked.reason.slice(0, 600),
        }
      : null,
    // Every report carries the key, null when nothing was priced (and for a Codex pool).
    apiPrice: input.apiPrice
      ? {
          lastWeek: apiPriceSpanView(input.apiPrice.lastWeek),
          lastMonth: apiPriceSpanView(input.apiPrice.lastMonth),
        }
      : null,
    status,
    trajectory: {
      history: traj.history.map((h) => ({
        at: iso(h.at),
        remaining: h.remaining,
        provenance: h.provenance,
      })),
      forecast: traj.forecast.map((f) => ({
        at: iso(f.at),
        // Rounded here, never in the model: spark48 below reads the full-precision trajectory.
        p10: toSignificant(f.q.p10, FORECAST_DIGITS),
        p50: toSignificant(f.q.p50, FORECAST_DIGITS),
        p90: toSignificant(f.q.p90, FORECAST_DIGITS),
        pBlocked: f.pBlocked,
      })),
      resets: traj.resets.map((r) => ({
        at: iso(r.at),
        account: label(r.account),
        window: r.window,
        projected: r.projected,
      })),
      blocked: traj.blocked.map(blockedView),
      // The last 24 h only: the window spark48 draws. A week per account would add
      // about 12.7 KB per account to every model-visible allowance_status answer.
      historyByAccount: none
        ? []
        : views
            .filter((v) => traj.historyByAccount[v.account] !== undefined)
            .map((v) => ({
              accountId: v.account,
              history: (traj.historyByAccount[v.account] ?? [])
                .filter((h) => h.at >= now - 24 * HOUR_MS)
                .map((h) => ({ at: iso(h.at), remaining: h.remaining, provenance: h.provenance })),
            })),
      switches: traj.switches.map(switchView),
      // The account the paths start on: the one the panel draws first.
      ...(none
        ? {}
        : {
            startAccountId:
              pathStart !== null && views.some((v) => v.account === pathStart) ? pathStart : null,
          }),
      ...(traj.takeovers && traj.takeovers.length > 0
        ? { takeovers: traj.takeovers.map((t) => ({ accountId: t.account, at: iso(t.at) })) }
        : {}),
      ...(traj.exhaustedByAccount && traj.exhaustedByAccount.length > 0
        ? {
            exhaustedByAccount: traj.exhaustedByAccount.map((e) => ({
              accountId: e.account,
              from: iso(e.from),
              to: iso(e.to),
              usedFraction: Math.min(1, Math.max(0, e.usedFraction)),
            })),
          }
        : {}),
      ...(traj.gaps && traj.gaps.length > 0
        ? {
            gaps: traj.gaps.map((g) => ({
              start: iso(g.start),
              end: g.end === null ? null : iso(g.end),
              hours: Math.round(g.hours * 10) / 10,
              probability: Math.min(1, Math.max(0, Math.round(g.probability * 1000) / 1000)),
              level: g.level,
              accountIds: g.accounts,
            })),
          }
        : {}),
      ...(traj.weekUnused
        ? {
            weekUnused: {
              accountsInUse: traj.weekUnused.accountsInUse,
              accounts: traj.weekUnused.accounts,
              unusedShare: Math.min(
                1,
                Math.max(0, Math.round(traj.weekUnused.unusedShare * 1000) / 1000)
              ),
              ...(traj.weekUnused.unusedTokens !== null
                ? { unusedTokens: Math.round(traj.weekUnused.unusedTokens) }
                : {}),
            },
          }
        : {}),
      ...(traj.accountsNeeded ? { accountsNeeded: traj.accountsNeeded } : {}),
      ...(traj.hourly ? hourlyView(traj.hourly, traj.unit === "cu" ? 1 : tokensPerShare) : {}),
      spark48: sparkline(
        {
          ...traj,
          history: traj.history.filter((h) => h.at >= now - 24 * HOUR_MS),
          forecast: traj.forecast.filter((f) => f.at <= now + 24 * HOUR_MS),
        },
        48
      ),
    },
    sessions: none
      ? []
      : contributions(s, { now, window: "binding" }, cfg).map((c) => ({
          session: c.session === "unattributed" ? "unattributed" : c.session.slice(0, 8),
          parent: c.parent === null ? null : c.parent.slice(0, 8),
          account: c.account === "all" ? "all" : label(c.account),
          window: c.window,
          share: Math.min(1, Math.max(0, c.share)),
          usedFraction: c.usedFraction === null ? null : Math.min(1, Math.max(0, c.usedFraction)),
          cu: Math.max(0, c.cu),
          tokens: {
            in: c.tokens.input,
            out: c.tokens.output,
            cacheRead: c.tokens.cacheRead,
            cacheWrite: c.tokens.cacheWrite,
          },
          models: c.models,
          exactness: c.exactness,
          firstAt: iso(c.firstAt),
          lastAt: iso(c.lastAt),
        })),
    usage: usageView(s, now, views),
  };
  return allowanceReportSchema.parse(report);
}

/** Set `key` as the most recent entry of an LRU bounded like the thread map. */
function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > THREAD_MAP_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

let instance: AllowanceService | undefined;
let safeRankerWarned = false;

/**
 * The ranker `pool.evaluate` passes to `selectAccount` (§2.3). TOTAL: its whole
 * body (service access, lazy construction, the closure) sits in `try/catch`,
 * and on any error it returns a closure that declines, so the policy serves
 * sticky. Nothing here can reach `rethrowSelectionFailure` and become a
 * `RefreshUnavailableError`.
 */
/**
 * `current` with the selection settings of a fresh read (strategy, switch-at values, priority)
 * when any differs; `changed` says whether plans made under the old ones must be dropped.
 */
export function withSelectionSettings(
  current: AllowanceConfig,
  read: Pick<AllowanceConfig, "strategy" | "thresholds" | "priority" | "keep">
): { cfg: AllowanceConfig; changed: boolean } {
  const key = (c: Pick<AllowanceConfig, "strategy" | "thresholds" | "priority" | "keep">) =>
    JSON.stringify([c.strategy, c.thresholds ?? {}, c.priority ?? null, c.keep ?? null]);
  if (key(current) === key(read)) return { cfg: current, changed: false };
  const { priority: _old, keep: _oldKeep, ...rest } = current;
  return {
    cfg: {
      ...rest,
      strategy: read.strategy,
      thresholds: read.thresholds,
      ...(read.priority !== undefined ? { priority: read.priority } : {}),
      ...(read.keep !== undefined ? { keep: read.keep } : {}),
    },
    changed: true,
  };
}

export function safeRanker(
  provider: AccountProvider,
  hint: AllowanceSelectionHint | null,
  options: SelectOptions
): AllowanceRank | undefined {
  try {
    return getAllowanceService().ranker(provider, hint, options);
  } catch (err) {
    if (!safeRankerWarned) {
      safeRankerWarned = true;
      try {
        const why = String((err as Error)?.message ?? err).slice(0, 120);
        log(`[allowance] ${provider}: no ranker, selection stays sticky: ${why}`);
      } catch {
        /* non-fatal */
      }
    }
    return DECLINE;
  }
}

/**
 * The thread hint for one inbound request (§2.2), from the request the handler
 * is about to send. `contextTokens` is THIS request's input estimate: the
 * serialized system prompt and messages, UTF-8 bytes / 4 (the handler makes no
 * other request-size estimate). Null on any failure: the hint is advisory.
 */
export function allowanceHintOf(
  sessionId: string | null | undefined,
  request: { system?: unknown; messages?: unknown }
): AllowanceSelectionHint {
  const sessionKey = sessionId ?? null;
  let threadKey: string | null = null;
  let contextTokens: number | null = null;
  try {
    threadKey = threadKeyOf(sessionKey, request);
  } catch {
    threadKey = null;
  }
  try {
    const serialized = JSON.stringify([request.system ?? null, request.messages ?? []]);
    contextTokens = Math.ceil(Buffer.byteLength(serialized, "utf8") / 4);
  } catch {
    contextTokens = null;
  }
  return { sessionKey, threadKey, contextTokens };
}

export function getAllowanceService(): AllowanceService {
  if (!instance) {
    instance = new AllowanceService();
    // Compaction waits for no request in flight too (§2.4).
    setLedgerIdleProbe(() => instance?.idle() ?? true);
  }
  return instance;
}

/** Test seam: replace or drop the process singleton. */
export function _setAllowanceServiceForTests(service: AllowanceService | undefined): void {
  instance = service;
}

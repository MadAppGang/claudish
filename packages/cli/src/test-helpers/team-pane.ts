/**
 * Shared set-up for team tests that start real panes (architecture §12.1). Test-only.
 *
 * Every pane is the fake interactive child (`CLAUDISH_BIN`) inside a real headless
 * magmux, built from a hermetic environment passed as `parentEnv` (X-M9) — the test
 * process's own `process.env` is never mutated. `sockRoot` is per test, so the
 * no-orphan check and the startup sweep stay inside it.
 */

import { loadavg } from "node:os";
import { join } from "node:path";
import { type PsRow, readProcessTableAsync } from "../pane/process-identity.js";
import {
  MAGMUX,
  NO_MAGMUX_MESSAGE,
  type OrphanReport,
  type PaneTestEnv,
  killLeftovers,
  makePaneTestEnv,
  waitNoOrphans,
} from "../pane/test-helpers/hermetic-env.js";
import {
  type TeamHandle,
  type TeamRunOptions,
  activeRunAt,
  cancelTeamRun,
  getStatus,
  teamRunRow,
  teamRunRowFromDisk,
} from "../team-orchestrator.js";

export { MAGMUX, NO_MAGMUX_MESSAGE, makePaneTestEnv, type PaneTestEnv };

/** No credential resolution: every model spawns bare. */
export const spawnPlanner = async () => ({ pinned: new Map<string, string>() });

/** Orchestrator options for a hermetic pane run. */
export function paneRunOptions(
  t: PaneTestEnv,
  extra: TeamRunOptions = {},
  env: Record<string, string> = {}
): TeamRunOptions {
  return {
    cwd: t.cwd,
    parentEnv: { ...t.env, ...env },
    spawnPlanner,
    paneTimings: { replStableMs: 200 },
    ...extra,
  };
}

/** A team session directory inside the test's temp dir. */
export function teamDirOf(t: PaneTestEnv, name = "team"): string {
  return join(t.tmp, name);
}

/** How long `finishPaneTest` waits for the panes' reap by default. */
export const FINISH_PANE_TEST_MS = 10_000;

/**
 * The timeout of an `afterEach` that awaits `finishPaneTest`: its whole wait plus room for the
 * final sweep. Bun's 5 s hook default ends the hook inside the wait on a loaded machine, where
 * a reap takes 3.5 to 6.4 s at the median (`REAP_DEADLINE_MS`).
 */
export const FINISH_PANE_TEST_HOOK_MS = FINISH_PANE_TEST_MS + 5_000;

/**
 * Wait for every process and file of this test's panes to be gone, then clean up. The cleanup
 * runs whatever the leftover check did.
 */
export async function finishPaneTest(
  t: PaneTestEnv,
  ms = FINISH_PANE_TEST_MS
): Promise<OrphanReport> {
  try {
    const report = await waitNoOrphans({ sockRoot: t.sockRoot }, ms);
    killLeftovers({ sockRoot: t.sockRoot });
    return report;
  } finally {
    t.cleanup();
  }
}

/**
 * How far below its test's timeout a `stepBudget` ends, so that the step the budget ran
 * out under throws by name before the runner ends the test with no text.
 *
 * What has to fit is the path from the budget's end to the throw: the timer firing, the
 * read of every slot's row and of the load average, and the cancel of the run. Measured
 * on real panes over 7 runs, one at a time, at a load average of 3.9 to 5.0 on 18
 * cores, from the deadline to the error in the caller's hands: 3.8 to 5.5 ms with the
 * run registered (two panes cancelled), 0.3 to 2.6 ms with the run still spawning (14
 * starts, nothing to cancel yet). 1 000 ms is 180 times the slowest, kept for an event
 * loop that runs late under load. A body that used to end in the last second before the
 * timeout now fails by name instead; no narrower margin was measured as safe.
 */
export const NAMED_ERROR_MARGIN_MS = 1_000;

/**
 * One time limit for the steps of a test body, counted from its creation. A step given
 * the budget may use whatever is left of it, and reports the time it took.
 *
 * A step that fails on the budget's end spends the budget. The step's deadline and
 * `left()` are two readings: the step waits a whole number of milliseconds, or on a timer,
 * while `left()` reads the clock, so the clock can still be a fraction of a millisecond
 * short of the end when the step has already failed on it. Without `spend()` the next
 * step would be granted that fraction as a wait instead of failing at once by its own
 * name.
 */
export interface StepBudget {
  /** The whole budget. */
  readonly ms: number;
  /** What is left of it now; 0 once it has run out or was spent. */
  left(): number;
  /** Called by a step that failed on the budget's end: `left()` is 0 from then on. */
  spend(): void;
  /** Called by a step when it ends, met or not. */
  record(step: string, ms: number): void;
  /** Every recorded step in order, as `<step> <ms> ms` joined by ", ". */
  used(): string;
}

/** A budget of `ms` from now, on the clock `now` (milliseconds; a test passes its own). */
export function stepBudget(ms: number, now: () => number = () => performance.now()): StepBudget {
  const began = now();
  const steps: string[] = [];
  let spent = false;
  return {
    ms,
    left: () => (spent ? 0 : Math.max(0, ms - (now() - began))),
    spend: () => {
      spent = true;
    },
    record: (step, took) => {
      steps.push(`${step} ${Math.round(took)} ms`);
    },
    used: () => (steps.length > 0 ? steps.join(", ") : "no step that reported its time"),
  };
}

/** `waitUntil`'s bounds, and what to add to its timeout error. */
export interface WaitUntilOptions {
  ms?: number;
  intervalMs?: number;
  /** Read when the wait gives up: what the caller knows about the thing it waited for. */
  detail?: () => string;
  /**
   * The test body's budget. The wait then ends at `ms` or at the budget's end, whichever
   * comes first, and its timeout error says which and what used the budget before it. A
   * wait that begins with no budget left asks once and fails without sleeping.
   */
  budget?: StepBudget;
}

export async function waitUntil(
  pred: () => boolean,
  what: string,
  bounds: number | WaitUntilOptions = 10_000,
  interval = 25
): Promise<void> {
  const ms = typeof bounds === "number" ? bounds : (bounds.ms ?? 10_000);
  const intervalMs = typeof bounds === "number" ? interval : (bounds.intervalMs ?? interval);
  const budget = typeof bounds === "number" ? undefined : bounds.budget;
  if (budget) return waitUntilWithin(budget, pred, what, ms, intervalMs, bounds);
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) {
      const detail = typeof bounds === "number" ? undefined : bounds.detail;
      throw new Error(`timed out waiting for ${what}${detail ? detailSuffix(detail) : ""}`);
    }
    await Bun.sleep(intervalMs);
  }
}

/** `waitUntil` under a budget: bounded by `ownMs` or by what the budget has left. */
async function waitUntilWithin(
  budget: StepBudget,
  pred: () => boolean,
  what: string,
  ownMs: number,
  intervalMs: number,
  bounds: number | WaitUntilOptions
): Promise<void> {
  const usedBefore = budget.used();
  const budgetLeft = budget.left();
  const granted = Math.min(ownMs, budgetLeft);
  const began = performance.now();
  try {
    while (!pred()) {
      const left = granted - (performance.now() - began);
      if (left <= 0) {
        const why =
          budgetLeft <= 0
            ? `the ${budget.ms} ms budget was used up before this wait began, by: ${usedBefore}`
            : budgetLeft < ownMs
              ? `the ${budget.ms} ms budget ended ${Math.round(granted)} ms into this wait; used before it: ${usedBefore}`
              : `after its own ${ownMs} ms; of the ${budget.ms} ms budget, used before it: ${usedBefore}`;
        if (budgetLeft <= 0 || budgetLeft < ownMs) budget.spend();
        const detail = typeof bounds === "number" ? undefined : bounds.detail;
        throw new Error(
          `timed out waiting for ${what} (${why})${detail ? detailSuffix(detail) : ""}`
        );
      }
      await Bun.sleep(Math.min(intervalMs, Math.ceil(left)));
    }
  } finally {
    budget.record(what, performance.now() - began);
  }
}

/** The caller's detail as the tail of a timeout error; a detail that throws is named, not thrown. */
function detailSuffix(detail: () => string): string {
  try {
    return `: ${detail()}`;
  } catch (e) {
    return ` (no detail: ${e instanceof Error ? e.message : String(e)})`;
  }
}

/**
 * Every slot of the team run at `sessionPath` on one line, as
 * `<slot>: model=… state=… activity=… idle_seconds=… last_activity_at=…` joined by "; ".
 * The rows are the registered run's; before the run is registered they are `status.json`'s,
 * which carry no activity and no idle clock. Never throws.
 */
export function describeTeamSlots(sessionPath: string): string {
  try {
    const row = teamRunRow(sessionPath) ?? teamRunRowFromDisk(sessionPath, getStatus(sessionPath));
    if (row.slots.length === 0) return "no slot in the run's status";
    return row.slots
      .map(
        (s) =>
          `${s.slot}: model=${s.model} state=${s.state} activity=${s.activity} idle_seconds=${s.idle_seconds} last_activity_at=${s.last_activity_at}`
      )
      .join("; ");
  } catch {
    return "the run has no readable status yet";
  }
}

/** The 1-minute load average, as `load1=<n.nn>`. */
export function describeLoad(): string {
  return `load1=${(loadavg()[0] ?? 0).toFixed(2)}`;
}

/** How often an abandoned start is checked for its run, and for how long at most. */
const ABANDONED_START_POLL_MS = 25;
const ABANDONED_START_WATCH_MS = 120_000;

/**
 * How long a teardown waits for the starts its test gave up on. Half of the reap wait:
 * the two share `FINISH_PANE_TEST_MS`, so a teardown that waits here still ends inside
 * `FINISH_PANE_TEST_HOOK_MS`.
 */
export const ABANDONED_START_END_MS = FINISH_PANE_TEST_MS / 2;

/** A start `awaitTeamStart` gave up on, until it has ended. */
interface AbandonedStart {
  sessionPath: string;
  /** Resolves once the start has rejected, or has returned and its run has ended. */
  ended: Promise<void>;
}

const abandonedStarts = new Set<AbandonedStart>();
let abandonedStartWatches = 0;

/** How many abandoned starts are still being polled for a run to cancel. */
export function abandonedStartWatchCount(): number {
  return abandonedStartWatches;
}

/**
 * End a start nobody awaits any more, without waiting for it. A run is cancellable only
 * once it is registered, which happens after its last pane is spawned, so a start still
 * spawning is watched, for `watchMs` at most, until its run appears at `sessionPath`; the
 * cancel then moves every slot out of STARTING and the start returns. A start that
 * returned meanwhile is cancelled through its handle, and one that rejected has already
 * stopped its own panes. The watch never holds the process open. The start stays listed
 * for `abandonedTeamStartsEnded` until it has ended.
 */
function endAbandonedStart(start: Promise<TeamHandle>, sessionPath: string, watchMs: number): void {
  const cancel = (runId: string): void => {
    void cancelTeamRun(sessionPath, undefined, runId).catch(() => undefined);
  };
  const cancelRegistered = (): boolean => {
    const active = activeRunAt(sessionPath);
    if (active) cancel(active.runId);
    return active !== null;
  };
  let watch: ReturnType<typeof setInterval> | undefined;
  const stopWatch = (): void => {
    if (watch === undefined) return;
    clearInterval(watch);
    watch = undefined;
    abandonedStartWatches--;
  };
  if (!cancelRegistered()) {
    const until = Date.now() + watchMs;
    watch = setInterval(() => {
      if (cancelRegistered() || Date.now() > until) stopWatch();
    }, ABANDONED_START_POLL_MS);
    watch.unref?.();
    abandonedStartWatches++;
  }
  const abandoned: AbandonedStart = {
    sessionPath,
    ended: start
      .then((handle) => {
        stopWatch();
        cancel(handle.runId);
        return handle.done;
      }, stopWatch)
      .then(
        () => undefined,
        () => undefined
      )
      .then(() => {
        abandonedStarts.delete(abandoned);
      }),
  };
  abandonedStarts.add(abandoned);
}

/** What a teardown's wait for the abandoned starts came to. */
export interface AbandonedStartsWait {
  /** How long the wait took; 0 when no start was given up on. */
  waitedMs: number;
  /** Names every start that had not ended after `ms`; null when all had. */
  error: Error | null;
}

/**
 * Wait up to `ms` for every start `awaitTeamStart` gave up on to end: the start has
 * rejected (it stops its own panes first), or it has returned and its cancelled run's
 * `done` has resolved. A teardown awaits this before `finishPaneTest`, which otherwise
 * checks for leftovers, and removes the test's directories, under a start that is still
 * spawning panes. Never throws: the caller cleans up first and throws `error` after. A
 * start named in `error` is not listed again.
 *
 * The wait ends on the clock `now` (milliseconds; a test passes its own), not on its
 * timer: a timer can fire a fraction of a millisecond before the clock has passed `ms`,
 * and the wait then sleeps what is left. So a wait that names a late start never reports
 * a `waitedMs` below `ms`. The starts are asked at least once, whatever `ms` is.
 */
export async function abandonedTeamStartsEnded(
  ms = ABANDONED_START_END_MS,
  now: () => number = () => performance.now()
): Promise<AbandonedStartsWait> {
  const pending = [...abandonedStarts];
  if (pending.length === 0) return { waitedMs: 0, error: null };
  const began = now();
  const expired = Symbol("expired");
  const allEnded = Promise.all(pending.map((a) => a.ended));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (let left = ms; ; ) {
      const first = await Promise.race([
        allEnded,
        new Promise<typeof expired>((resolve) => {
          timer = setTimeout(() => resolve(expired), Math.max(0, Math.ceil(left)));
        }),
      ]);
      clearTimeout(timer);
      if (first !== expired) break;
      left = ms - (now() - began);
      if (left <= 0) break;
    }
  } finally {
    clearTimeout(timer);
  }
  const late = pending.filter((a) => abandonedStarts.has(a));
  for (const a of late) abandonedStarts.delete(a);
  const waitedMs = Math.round(now() - began);
  if (late.length === 0) return { waitedMs, error: null };
  const starts = late
    .map((a) => `${a.sessionPath}: ${describeTeamSlots(a.sessionPath)}`)
    .join(" | ");
  return {
    waitedMs,
    error: new Error(
      `timed out after ${ms} ms waiting for the abandoned team start to end: ${starts}; ${describeLoad()}`
    ),
  };
}

/**
 * Await a team start under a deadline of its own: `bound` ms from this call, or what is
 * left of a `StepBudget`, which then records the time the start took. A start that
 * returns or rejects in time is passed through unchanged. Otherwise this throws
 * `timed out after <ms> ms waiting for the team start` with every slot's row as read at
 * the deadline and the load average, and the start it gave up on is ended: its run is
 * cancelled as soon as it can be, so its panes are reaped like any cancelled slot's. The
 * caller's teardown waits for that end with `abandonedTeamStartsEnded`.
 */
export async function awaitTeamStart(
  start: Promise<TeamHandle>,
  sessionPath: string,
  bound: number | StepBudget,
  opts: { abandonedWatchMs?: number } = {}
): Promise<TeamHandle> {
  const budget = typeof bound === "number" ? undefined : bound;
  const ms = typeof bound === "number" ? bound : Math.floor(bound.left());
  const began = performance.now();
  const expired = Symbol("expired");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      const left = ms - (performance.now() - began);
      if (left <= 0) break;
      const first = await Promise.race([
        start,
        new Promise<typeof expired>((resolve) => {
          timer = setTimeout(() => resolve(expired), Math.ceil(left));
        }),
      ]);
      if (first !== expired) return first;
    }
  } finally {
    clearTimeout(timer);
    budget?.record("the team start", performance.now() - began);
  }
  budget?.spend();
  const message = `timed out after ${ms} ms waiting for the team start: ${describeTeamSlots(sessionPath)}; ${describeLoad()}`;
  endAbandonedStart(start, sessionPath, opts.abandonedWatchMs ?? ABANDONED_START_WATCH_MS);
  throw new Error(message);
}

/**
 * Wait up to `ms` for a process `match` accepts; returns its row. A read `ps` could not
 * make is read again on the next poll. Every read is asynchronous: the code the test waits
 * on runs on this same event loop, and a synchronous `ps` every `intervalMs` would starve it
 * for as long as each read takes.
 */
export async function waitForProcess(
  match: (row: PsRow) => boolean,
  what: string,
  ms = 10_000,
  intervalMs = 25
): Promise<PsRow> {
  const end = Date.now() + ms;
  for (;;) {
    const table = await readProcessTableAsync();
    const row = table?.find(match);
    if (row) return row;
    if (Date.now() > end) {
      const why = table ? "" : " (process table unavailable: ps could not run)";
      throw new Error(`timed out waiting for ${what}${why}`);
    }
    await Bun.sleep(intervalMs);
  }
}

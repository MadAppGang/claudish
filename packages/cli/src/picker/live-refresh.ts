/**
 * The live switch view's refresh loop, kept out of the component so a key is
 * never waiting on it: the account selector starts it in an effect and stops
 * it in that effect's cleanup.
 *
 * One refresh at start, then one per interval. At most one is in flight: a
 * tick that finds one running is skipped, so a slow read or a switch never
 * stacks. After the stop function runs, no result is delivered and no refresh
 * is started; a refresh already running ends on its own (`LiveSource.settle`).
 */

import type { LiveFollowState } from "../accounts-cli/backend.js";
import type { SwitchAlert } from "../auth/accounts/switch-alert.js";
import type { PickerAccountRow, RowSegment } from "./AccountPicker.js";

/** One refreshed screen of the view. */
export interface LiveFrame {
  header: RowSegment[];
  rows: PickerAccountRow[];
  follow: LiveFollowState;
  /** What automatic switching did in this refresh; shown until the next key. */
  event?: string;
  /** Switching does not work and sessions will stop for it: the red banner, until it is over. */
  alert?: SwitchAlert;
}

export type LiveFrameResult =
  | { kind: "frame"; frame: LiveFrame }
  | { kind: "failed"; reason: string };

/** A refresh's result: a screen's frame, or why there is none. */
export type LiveResult = { kind: "failed"; reason: string } | { kind: string };

/** The source of one live screen; `T` is its result, the selector's frame by default. */
export interface LiveSource<T extends LiveResult = LiveFrameResult> {
  intervalMs: number;
  /** Should not reject; a rejection is reported as `failed`. */
  refresh(): Promise<T>;
  /** Resolves once the refresh in flight, if any, has ended. */
  settle?(): Promise<void>;
  /** The step the refresh in flight is at, in words (`Reading usage · 3 of 8 accounts`); null when unknown. */
  progress?(): string | null;
  /** True while an automatic switch runs. */
  switching?(): boolean;
  /** The next refresh builds a fresh forecast instead of showing the latest stored one. */
  freshForecast?(): void;
  /** True when a switch committed since the last refresh: the view refreshes at once. */
  switchSeen?(): Promise<boolean>;
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Starts the loop; returns the function that stops it. */
export function startLiveRefresh<T extends LiveResult>(
  source: LiveSource<T>,
  onResult: (r: T | { kind: "failed"; reason: string }) => void,
  o: {
    intervalMs?: number;
    /** Called as each refresh starts, so a view can say one is in flight. */
    onStart?: () => void;
    /** True for a result that asks for the next refresh at once (an early answer), not an interval later. */
    again?: (r: T | { kind: "failed"; reason: string }) => boolean;
  } = {}
): (() => void) & { now(): void } {
  let stopped = false;
  let busy = false;
  const deliver = (r: T | { kind: "failed"; reason: string }) => {
    busy = false;
    if (stopped) return;
    try {
      onResult(r);
    } catch {
      // A frame the view could not take is dropped; the next one replaces it.
    }
    let again = false;
    try {
      again = o.again?.(r) === true;
    } catch {
      again = false;
    }
    if (again) setTimeout(tick, 0);
  };
  const tick = () => {
    if (stopped || busy) return;
    busy = true;
    try {
      o.onStart?.();
    } catch {
      // The view's note that a refresh started is only a note.
    }
    let started: Promise<T>;
    try {
      started = source.refresh();
    } catch (err) {
      started = Promise.reject(err);
    }
    started.then(deliver, (err: unknown) => deliver({ kind: "failed", reason: reasonOf(err) }));
  };
  tick();
  const timer = setInterval(tick, o.intervalMs ?? source.intervalMs);
  // `now()`: a refresh at once (none while one runs), for a key that asks for one.
  return Object.assign(
    () => {
      stopped = true;
      clearInterval(timer);
    },
    { now: tick }
  );
}

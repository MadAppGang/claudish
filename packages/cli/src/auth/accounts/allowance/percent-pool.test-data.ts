/** Test data: a Claude pool whose accounts are read every 2 hours, used evenly around the clock. */

import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { initialState, observeAll } from "./state.js";
import type { AllowanceConfig, AllowanceEvent, AllowanceState, Calendar } from "./types.js";

export const HOUR = 3_600_000;
export const MINUTE = 60_000;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;
export const T0 = Date.UTC(2026, 11, 1);
export const UTC: Calendar = { offsets: [{ from: 0, offsetMinutes: 0 }] };

export const cfg: AllowanceConfig = {
  ...DEFAULT_ALLOWANCE_CONFIG,
  provider: "anthropic",
  TRAJ_PATHS: 24,
};

export interface Spec {
  /** Weekly share used per day. */
  perDay: number;
  /** Hours after T0 the first weekly window resets. */
  resetH: number;
  group?: string;
  /** Tokens this machine served per 1.0 of the week; 0: none. */
  tokensPerWeek?: number;
  /** Turned off, its use still the pool's. */
  disabled?: boolean;
  /** 5-hour share used per 1.0 of the week; absent: no 5-hour window read. */
  kappa?: number;
}

/** `days` days of readings every 2 hours up to `now`, each account used evenly around the clock. */
export function pool(specs: Record<string, Spec>, days: number, now: number): AllowanceState {
  const events: AllowanceEvent[] = [];
  const ids = Object.keys(specs);
  for (const id of ids) {
    const spec = specs[id]!;
    const first = T0 + spec.resetH * HOUR;
    for (let at = now - days * DAY; at <= now; at += 2 * HOUR) {
      const resetAt = first + Math.ceil(Math.max(0, at + 1 - first) / WEEK) * WEEK;
      const used = Math.min(1, ((at - (resetAt - WEEK)) / DAY) * spec.perDay);
      const windows = [
        {
          key: "7d",
          slot: "7d",
          lengthMinutes: 10_080,
          usedFraction: used,
          quantum: 0.01,
          resetAt,
          rejected: false,
        },
      ];
      if (spec.kappa !== undefined) {
        const reset5 = Math.floor(at / (5 * HOUR) + 1) * 5 * HOUR;
        const since = (at - (reset5 - 5 * HOUR)) / DAY;
        windows.push({
          key: "5h",
          slot: "5h",
          lengthMinutes: 300,
          usedFraction: Math.min(1, since * spec.perDay * spec.kappa),
          quantum: 0.01,
          resetAt: reset5,
          rejected: false,
        });
      }
      events.push({ kind: "snapshot", at, account: id, windows });
      const cu = ((spec.tokensPerWeek ?? 0) * spec.perDay) / 12;
      if (cu > 0)
        events.push({
          kind: "response",
          id: `${id}:${at}`,
          at: at + MINUTE,
          account: id,
          session: null,
          model: "m",
          tokens: { input: cu, output: 0, cacheRead: 0, cacheWrite: 0 },
          finalInput: 0,
          windows: null,
          outcome: "ok",
        });
      events.push({ kind: "item-login", at, item: id, account: id, cause: "read" });
    }
  }
  events.push({
    kind: "accounts",
    at: now,
    accounts: ids.map((id, order) => ({
      id,
      order,
      enabled: specs[id]?.disabled !== true,
      planClass: null,
      ...(specs[id]?.group ? { planGroup: specs[id]!.group } : {}),
    })),
    active: ids[0],
  });
  events.sort((a, b) => ("at" in a ? a.at : 0) - ("at" in b ? b.at : 0));
  const s = observeAll(initialState(), events, cfg);
  s.readIntervals = Object.fromEntries(ids.map((id) => [id, { from: 0, to: now + DAY }]));
  return s;
}

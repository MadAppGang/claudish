/**
 * The switch-at facts a panel draws, computed by the switching rule and handed to the panel as
 * data: per account and window the switch-at in force (`thresholdFor`), and how near the window is
 * to it (`switchAtNearness`: the exhausted reds). The panel (`allowance-panel/`) imports no
 * switching module: it reads these fields and decides nothing about thresholds itself. A view with
 * no switch-at values read (`view.switchAt` absent) is returned as it is: no red is drawn on a
 * guessed default.
 *
 * Called where a view is built for drawing (the auto-switch screen's backend, the MCP render),
 * after `viewOfReport`.
 */

import type { AllowanceSpan, AllowanceView, SwitchAtValues } from "../../allowance-panel/view.js";
import { switchAtNearness, thresholdFor } from "./policy.js";

/** A view span → the rule's window slot. */
const SLOT_OF: Readonly<Record<AllowanceSpan, string>> = { "5h": "5h", week: "7d" };

/** Span-keyed switch-at values → slot-keyed, the unset left out. */
function slotsOf(values: SwitchAtValues | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const span of ["5h", "week"] as const) {
    const v = values?.[span];
    if (v !== undefined && Number.isFinite(v)) out[SLOT_OF[span]] = v;
  }
  return out;
}

/** The windows a Claude switch-at is set for. */
const WINDOWS = ["5h", "7d"] as const;

/**
 * The switch-at values the panel's view options carry, by window key: the pool's in force for each
 * window (`thresholdFor` with no account value), and each account's own values only.
 */
export function switchAtOptionsOf(
  shared: { switchAt?: number; switchAtByWindow?: Record<string, number> },
  own: readonly { id: string; maxUsageByWindow?: Record<string, number> }[]
): { pool: Record<string, number>; accounts: Record<string, Record<string, number>> } {
  const pool: Record<string, number> = {};
  for (const slot of WINDOWS) pool[slot] = thresholdFor(slot, shared);
  const accounts: Record<string, Record<string, number>> = {};
  for (const row of own) {
    const values: Record<string, number> = {};
    for (const slot of WINDOWS) {
      const value = row.maxUsageByWindow?.[slot];
      if (value !== undefined) values[slot] = value;
    }
    if (Object.keys(values).length > 0) accounts[row.id] = values;
  }
  return { pool, accounts };
}

/**
 * `view` with the switch-at facts filled in: each window's
 * `nearness`, and each exhausted stretch's `nearness` (against the account's
 * lower switch-at: the stretch names no window, and it is a stop at a switch-at).
 */
export function withSwitchAtScale(view: AllowanceView): AllowanceView {
  if (view.switchAt === undefined) return view;
  const pool = { switchAtByWindow: slotsOf(view.switchAt?.pool) };
  const inForce: Record<number, SwitchAtValues> = {};
  const accounts = view.accounts.map((a) => {
    const own = slotsOf(view.switchAt?.accounts[a.number]);
    const at = (span: AllowanceSpan) => thresholdFor(SLOT_OF[span], pool, own);
    inForce[a.number] = { "5h": at("5h"), week: at("week") };
    return {
      ...a,
      windows: a.windows.map((w) => {
        const near = switchAtNearness(w.usedFraction, at(w.span));
        return {
          ...w,
          ...(near !== null ? { nearness: near } : {}),
        };
      }),
    };
  });
  const exhausted = view.exhausted?.map((e) => {
    const values = inForce[e.account];
    const lower = Math.min(values?.["5h"] ?? 1, values?.week ?? 1);
    return { ...e, nearness: switchAtNearness(e.used, lower) ?? 2 };
  });
  return {
    ...view,
    accounts,
    ...(exhausted ? { exhausted } : {}),
  };
}

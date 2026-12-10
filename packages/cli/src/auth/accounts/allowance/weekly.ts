/**
 * An account's allowance per week, in cu (weighted tokens with token weights):
 * the size of its governing window (`1/β`) scaled to seven days. **Pure**.
 *
 * Measured (`calibrated`, `coarse`) or borrowed from a same-plan peer
 * (`peer`) sizes count; an `assumed` size (the pool's typical one) or a
 * `prior` does not, so an account nobody measured is not ranked as if it
 * were. Null without one.
 */

import type { AccountView } from "./types.js";

const WEEK_MINUTES = 10_080;

export function weeklyAllowance(view: AccountView): { weekly: number; relSd: number } | null {
  if (view.governing === null || view.unread) return null;
  const beta = view.beta[view.governing];
  if (!beta || !(beta.value > 0) || !Number.isFinite(beta.value)) return null;
  if (beta.quality !== "calibrated" && beta.quality !== "coarse" && beta.quality !== "peer") {
    return null;
  }
  const window = view.windows.find((w) => w.key === view.governing);
  const minutes = window?.lengthMinutes;
  if (!minutes || !(minutes > 0)) return null;
  return {
    weekly: (1 / beta.value) * (WEEK_MINUTES / minutes),
    relSd: Number.isFinite(beta.relSd) && beta.relSd >= 0 ? beta.relSd : 0,
  };
}

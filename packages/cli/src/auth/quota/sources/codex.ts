/**
 * Codex (ChatGPT Plus/Pro) quota adapter.
 *
 * Codex stamps the current plan state onto the headers of **every** inference
 * response, so the session's own traffic carries the numbers: `scrape` reads
 * them at no cost and no latency.
 *
 * `claudish quota codex` reads each configured account from the vendor's
 * read-only usage endpoint instead (`accounts/usage/codex-wham.ts`), the one the
 * Codex CLI's `/status` reads. It sends no inference request and spends nothing.
 */

import { getAccountRegistry } from "../../accounts/registry.js";
import type { UsageSnapshot } from "../../accounts/types.js";
import type { AccountQuotaReading, QuotaAdapter } from "../adapter.js";
import { CODEX_WINDOW_SLOTS } from "../codex-window-slots.js";
import {
  type PlanUsage,
  type QuotaCapability,
  type QuotaWindow,
  epochSecondsToIso,
  toUsedPct,
} from "../types.js";

/** Headers Codex stamps on every response. */
const H_PLAN = "x-codex-plan-type";

/**
 * Codex exposes two window slots, each with a used-percent, a reset time, and
 * — crucially — its own DURATION in minutes.
 *
 * That duration is why nothing here hardcodes "5h"/"7d". Measured on a Pro
 * account 2026-08-05, `primary` reported `window-minutes: 10080` (seven days)
 * while `secondary` reported `0`. So on that plan the primary slot is the
 * WEEKLY window and the secondary slot is unused — the exact opposite of the
 * long-standing assumption in `quota-command.ts`, which labels primary as
 * "5h window" and secondary as "Weekly" and therefore renders both a
 * mislabelled bar and a phantom one.
 *
 * Slot names are positions, not durations. Read the duration.
 *
 * EXPORTED because the account pool needs the STABLE slot id and this table is
 * the only place the pairing between a slot and its three header names exists.
 * `windowFrom` below replaces the id with the formatted duration, so a consumer
 * that needs to know *which slot* produced a window cannot recover it from the
 * result — and `switchAtByWindow` is keyed on the slot, never on the formatted
 * duration, which changes with the user's plan.
 */
export { CODEX_WINDOW_SLOTS } from "../codex-window-slots.js";

/**
 * Render a window duration the way a status line should show it: "5h", "7d".
 * Falls back to minutes when the value divides into nothing tidy.
 */
export function formatWindowMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  if (minutes < 60) return `${minutes}m`;
  // Not a whole number of hours: render both parts rather than rounding. An
  // earlier version rounded, which turned a 90-minute window into "2h" — a
  // label that misstates the user's actual limit.
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

export function codexPlanLabel(planType: string | null): string {
  if (!planType) return "Codex";
  const pretty = planType.charAt(0).toUpperCase() + planType.slice(1);
  return `Codex ${pretty}`;
}

/**
 * Build a window from one Codex slot.
 *
 * Returns undefined when the slot reports no percent, or when its duration is
 * zero — a zero-length window is a slot the plan does not use, and rendering
 * it produces a permanent "0%" bar for a limit that does not exist.
 */
function windowFrom(
  headers: Headers,
  slot: (typeof CODEX_WINDOW_SLOTS)[number]
): QuotaWindow | undefined {
  const raw = headers.get(slot.pct);
  if (raw === null) return undefined;

  const pct = toUsedPct(Number.parseFloat(raw));
  if (pct === undefined) return undefined;

  // Duration decides both whether the slot is real and what to call it.
  const minutesRaw = headers.get(slot.minutes);
  let id: string = slot.fallbackId;
  if (minutesRaw !== null) {
    const minutes = Number.parseInt(minutesRaw, 10);
    if (Number.isFinite(minutes) && minutes <= 0) return undefined; // slot unused
    const formatted = formatWindowMinutes(minutes);
    if (formatted) id = formatted;
  }

  const window: QuotaWindow = { id, used_pct: pct };

  // Codex reports resets as epoch SECONDS — not milliseconds, not ISO.
  const resetRaw = headers.get(slot.reset);
  if (resetRaw !== null) {
    const iso = epochSecondsToIso(Number.parseInt(resetRaw, 10));
    if (iso) window.resets_at = iso;
  }
  return window;
}

/** Pull plan usage out of any Codex response. Pure, synchronous, never throws. */
export function scrapeCodexHeaders(headers: Headers): PlanUsage | undefined {
  const windows: QuotaWindow[] = [];
  for (const slot of CODEX_WINDOW_SLOTS) {
    const w = windowFrom(headers, slot);
    if (w) windows.push(w);
  }

  // No usable window means this response carried nothing — an error response,
  // or a proxy that stripped the headers. Report absence, don't invent a zero.
  if (windows.length === 0) return undefined;

  return {
    label: codexPlanLabel(headers.get(H_PLAN)),
    windows,
    source: "provider",
    observed_at: new Date().toISOString(),
  };
}

/** An account snapshot in the shape `claudish quota` renders. */
function planUsageOf(usage: UsageSnapshot): PlanUsage {
  return {
    label: usage.label ?? "Codex",
    windows: usage.windows.map((w) => ({
      id: w.displayId,
      used_pct: Math.round(w.usedFraction * 100),
      ...(w.resetAt === undefined ? {} : { resets_at: new Date(w.resetAt).toISOString() }),
    })),
    source: "provider",
    observed_at: new Date(usage.observedAt).toISOString(),
  };
}

export const codexQuotaAdapter: QuotaAdapter = {
  providerId: "openai-codex",
  label: "Codex",

  capability(): QuotaCapability {
    return { kind: "headers" };
  },

  isAvailable(): boolean {
    // Sync on purpose: called from the CLI's provider list and from registry
    // lookups, neither of which can await.
    //
    // The account list, not the legacy file: a Codex login can live in the
    // Keychain (a `keychain` account row, and since MTL-372 the moved legacy
    // login), where no `codex-oauth.json` exists. The registry still synthesizes
    // the legacy account from that file, so a legacy-only user stays available.
    // Configuration only: no Keychain call, no token read. An unreadable account
    // list answers true, the registry's safe projection.
    return getAccountRegistry().mayHaveConfiguredAccounts("openai-codex");
  },

  scrape(response: Response): PlanUsage | undefined {
    return scrapeCodexHeaders(response.headers);
  },

  /**
   * Serve `claudish quota codex`: each configured account's reading from the
   * vendor's read-only usage endpoint, recorded in the account's state as a
   * response's usage is. Costs no quota. A failed read is reported per account.
   */
  async fetchAccounts(): Promise<AccountQuotaReading[]> {
    const [{ getAccountPool }, { refreshCodexAccountUsage }] = await Promise.all([
      import("../../accounts/pool.js"),
      import("../../accounts/usage/codex-wham.js"),
    ]);
    const pool = getAccountPool("openai-codex");
    const readings: AccountQuotaReading[] = [];
    for (const record of pool.accounts()) {
      const ref = { provider: "openai-codex" as const, id: record.id, label: record.label };
      const result = await refreshCodexAccountUsage(ref, { pool });
      readings.push(
        result.kind === "failed"
          ? { account: record.label, error: "Could not read usage." }
          : { account: record.label, plan: planUsageOf(result.usage) }
      );
    }
    return readings;
  },
};

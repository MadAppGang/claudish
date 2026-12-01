/**
 * What the Claude and Codex backends share: the rows of a pool, its usage view,
 * and the translation of the management's errors into exit codes.
 */

import { accountView } from "../../auth/accounts/account-view.js";
import { LoginCancelledError } from "../../auth/accounts/errors.js";
import { getAccountPool } from "../../auth/accounts/pool.js";
import { getAccountRegistry } from "../../auth/accounts/registry.js";
import { getStateStore } from "../../auth/accounts/state-store.js";
import { type AccountProvider, isAccountsError } from "../../auth/accounts/types.js";
import type { AccountRef, AccountRow } from "../backend.js";
import { AccountCancelled, AccountCommandError } from "../errors.js";
import { type ProviderReport, poolJson, renderPoolLines } from "../views/usage-view.js";

/** The pool's description; an unreadable account list is reported, never shown as empty. */
export function poolReport(provider: AccountProvider): ProviderReport {
  try {
    return { provider, pool: getAccountPool(provider).describe() };
  } catch (err) {
    return {
      provider,
      pool: null,
      error: isAccountsError(err) || err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * The pool's rows as the dispatcher and the selector see them. Throws when
 * unreadable. `unavailable` names the rows whose usage read just failed, so a row
 * with no stored reading says "usage unavailable" rather than "usage unknown".
 */
export function poolRows(
  provider: AccountProvider,
  now = Date.now(),
  unavailable: ReadonlyMap<string, string> = new Map()
): AccountRow[] {
  const report = poolReport(provider);
  if (report.error !== undefined || !report.pool) {
    throw new Error(report.error ?? "the account list could not be read");
  }
  const pool = report.pool;
  return pool.accounts.map((row) => {
    const view = accountView(row, pool, now);
    const usage =
      view.usage.kind === "unknown"
        ? unavailable.has(row.ref.id)
          ? "usage unavailable"
          : view.usage.text
        : view.usage.windows.map((w) => w.text).join("  ");
    const holder =
      row.holder?.kind === "claude-code"
        ? "held by Claude Code"
        : row.holder?.kind === "unknown"
          ? `holder unknown: ${row.holder.reason}`
          : undefined;
    const blocker =
      view.status === "exhausted"
        ? (view.resetText ?? "exhausted")
        : view.status === "needs-login"
          ? "needs login"
          : view.status === "disabled"
            ? "disabled"
            : view.stateUnreadable
              ? "state unreadable"
              : undefined;
    return {
      id: row.ref.id,
      label: row.record.label,
      ...(view.email ? { email: view.email } : {}),
      ...(view.orgName ? { orgName: view.orgName } : {}),
      ...(view.plan ? { plan: view.plan } : {}),
      usage,
      ...(holder ? { holder } : {}),
      ...(blocker ? { blocker } : {}),
      ...(provider === "native-anthropic" && row.holder && row.holder.kind !== "claudish"
        ? { notSwitchable: holder ?? "not held by claudish" }
        : {}),
      enabled: row.record.enabled,
    };
  });
}

/** Re-read past every cache and flush coalesced writes. NOT a vendor call. */
export async function refreshPoolCaches(): Promise<void> {
  getAccountRegistry().invalidate();
  const state = getStateStore();
  await state.flush();
  state.read(true);
}

/**
 * The pool's usage block. With no account named and no other provider, the
 * detail lines (thresholds, strategy, source health) are printed too.
 */
export function poolUsage(
  provider: AccountProvider,
  ref: AccountRef | undefined,
  o: { json: boolean; detailed: boolean; unavailable?: ReadonlyMap<string, string> }
): string[] | object {
  const report = poolReport(provider);
  const unavailable = o.unavailable ?? new Map<string, string>();
  if (o.json) return poolJson(report, ref?.id, unavailable);
  return renderPoolLines(report, {
    detailed: o.detailed,
    now: Date.now(),
    unavailable,
    ...(ref ? { onlyId: ref.id } : {}),
  });
}

/**
 * The pool's spending from the usage ledger, labelled from the account list
 * when it reads; an unreadable list falls back to the labels the rows carry.
 */
export async function poolStats(
  provider: AccountProvider,
  ref: AccountRef | undefined,
  o: { json: boolean; sinceMs?: number }
): Promise<string[] | object> {
  let labels = new Map<string, string>();
  try {
    labels = new Map(poolRows(provider).map((row) => [row.id, row.label]));
  } catch {
    // The ledger rows carry their own labels.
  }
  const { statsOutput } = await import("../views/stats-view.js");
  return statsOutput(provider, ref?.id, { ...o, labels });
}

/** Runs a management call, translating its cancellation and exit-code errors. */
export async function translated<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof AccountCommandError) throw err;
    if (err instanceof LoginCancelledError) throw new AccountCancelled();
    if (err instanceof Error && err.name === "ExitPromptError") throw new AccountCancelled();
    const exitCode = (err as { exitCode?: unknown }).exitCode;
    if (err instanceof Error && (exitCode === 2 || exitCode === 3)) {
      throw new AccountCommandError(exitCode, err.message);
    }
    throw err;
  }
}

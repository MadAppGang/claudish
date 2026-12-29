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
import {
  type ClaudeCodeShown,
  type ProviderReport,
  poolJson,
  renderPoolLines,
  rowProblem,
  tableRowOf,
} from "../views/usage-view.js";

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
 * with no stored reading says `usage not available` across its usage columns.
 */
export function poolRows(
  provider: AccountProvider,
  now = Date.now(),
  unavailable: ReadonlyMap<string, string> = new Map(),
  shown?: ClaudeCodeShown
): AccountRow[] {
  const report = poolReport(provider);
  if (report.error !== undefined || !report.pool) {
    throw new Error(report.error ?? "the account list could not be read");
  }
  const pool = report.pool;
  return pool.accounts.map((row) => {
    const view = accountView(row, pool, now);
    const table = tableRowOf(row, view, unavailable.get(row.ref.id), shown);
    const problem = rowProblem(view, table);
    return {
      id: row.ref.id,
      label: row.record.label,
      ...(view.email ? { email: view.email } : {}),
      ...(view.orgName ? { orgName: view.orgName } : {}),
      ...(view.plan ? { plan: view.plan } : {}),
      table,
      ...(problem ? { problem } : {}),
      ...(view.loginEnds ? { loginEnds: view.loginEnds } : {}),
      // The active row can be picked: a switch to it changes nothing, or repairs
      // a Claude Code that shows another account. Only an unsettled owner refuses.
      ...(provider === "native-anthropic" &&
      row.holder &&
      row.holder.kind !== "claudish" &&
      row.holder.kind !== "claude-code"
        ? { notSwitchable: "can't switch to it now" }
        : {}),
      enabled: row.record.enabled,
      ...(view.maximum ? { maximum: view.maximum } : {}),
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

/** The pool's usage block; `verbose` adds each row's details and the pool's settings. */
export function poolUsage(
  provider: AccountProvider,
  ref: AccountRef | undefined,
  o: {
    json: boolean;
    verbose: boolean;
    unavailable?: ReadonlyMap<string, string>;
    shown?: ClaudeCodeShown;
  }
): string[] | object {
  const report = poolReport(provider);
  const unavailable = o.unavailable ?? new Map<string, string>();
  if (o.json) return poolJson(report, ref?.id, unavailable);
  return renderPoolLines(report, {
    verbose: o.verbose,
    now: Date.now(),
    unavailable,
    ...(ref ? { onlyId: ref.id } : {}),
    ...(o.shown !== undefined ? { shown: o.shown } : {}),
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

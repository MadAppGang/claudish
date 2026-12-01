/**
 * `claudish usage` for a pooled provider: one block per account, from the
 * account list and `state.json`. Pure renderers over a `PoolDescription`.
 *
 * ## `--refresh` does not spend quota
 *
 * claudish never issues inference traffic to measure quota. A reading comes
 * from a real response's headers, or, for a Claude account, from the plan
 * usage read `usage claude` makes for rows with no fresh reading
 * (`claude-usage-read.ts`; not a model request). A row still without one is
 * `unknown`, or `unavailable` when its read failed, and `unknown` counts as
 * ELIGIBLE. `--refresh` re-reads the account list and `state.json` past every
 * cache and flushes coalesced writes.
 *
 * ## A user with only the legacy file sees `codex default (legacy file)`
 *
 * With `~/.claudish/codex-oauth.json` present and no `subscriptionAccounts`,
 * the registry synthesizes that account IN MEMORY and this view shows it, with
 * nothing written to the user's config.
 */

import {
  type AccountView,
  accountVendorOf,
  accountView,
} from "../../auth/accounts/account-view.js";
import type { AccountDescription, PoolDescription } from "../../auth/accounts/pool.js";
import type { AccountProvider } from "../../auth/accounts/types.js";
import { cliAnsi } from "../../theme/ansi.js";

/**
 * Every one of these reads `cliAnsi()` per call rather than capturing it.
 * Theme detection runs AFTER module load, so a module-level `const` snapshots
 * the dark palette and renders invisible text on a light terminal.
 */
export function ok(text: string): string {
  const c = cliAnsi();
  return `${c.GREEN}${text}${c.RESET}`;
}
export function warn(text: string): string {
  const c = cliAnsi();
  return `${c.YELLOW}${text}${c.RESET}`;
}
export function bad(text: string): string {
  const c = cliAnsi();
  return `${c.RED}${text}${c.RESET}`;
}
export function dim(text: string): string {
  const c = cliAnsi();
  return `${c.GRAY}${text}${c.RESET}`;
}
export function strong(text: string): string {
  const c = cliAnsi();
  return `${c.BOLD}${text}${c.RESET}`;
}

function pct(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

/** One account's windows, e.g. `5h 41% ↻14:05  7d 12% ↻Fri 09:00`, coloured once past its threshold. */
function renderWindows(view: AccountView, unavailable: string | undefined): string {
  if (view.usage.kind === "unknown") {
    return unavailable === undefined ? dim(view.usage.text) : warn("usage unavailable");
  }
  return view.usage.windows.map((w) => (w.overThreshold ? warn(w.text) : w.text)).join("  ");
}

export function renderRow(
  row: AccountDescription,
  pool: PoolDescription,
  now: number,
  unavailable?: string
): string[] {
  const view = accountView(row, pool, now);
  const lines: string[] = [];
  const marker = view.active ? ok("●") : dim("○");
  const legacy = view.legacy ? dim(" (legacy file)") : "";
  const disabled = view.enabled ? "" : dim(" disabled");
  const flags = (view.active ? dim("  active") : "") + (view.preferred ? dim("  used first") : "");
  if (row.ref.provider === "native-anthropic" && view.email) {
    // The selector's order: email, organization, plan, usage, then the label.
    const org = view.orgName ? `  ${dim(view.orgName)}` : "";
    const plan = view.plan ? `  ${view.plan}` : "";
    const label =
      view.label.toLowerCase() === view.email.toLowerCase() ? "" : `  ${dim(view.label)}`;
    lines.push(
      `  ${marker} ${strong(view.email)}${org}${plan}${disabled}  ${renderWindows(view, unavailable)}${label}${flags}`
    );
  } else {
    const plan = view.plan ? dim(` ${view.plan}`) : "";
    const identity = view.identity ? dim(` ${view.identity}`) : "";
    lines.push(
      `  ${marker} ${strong(view.label)}${legacy}${identity}${plan}${disabled}  ${renderWindows(view, unavailable)}${flags}`
    );
  }
  // Each window's used, left and reset, worded as the config TUI's detail panel.
  if (view.usage.kind === "windows") {
    for (const w of view.usage.windows) lines.push(`      ${dim(w.detail)}`);
  } else if (unavailable !== undefined) {
    lines.push(`      ${dim(`usage read: ${unavailable}`)}`);
  }
  if (view.ownership) {
    lines.push(
      `      ${view.ownership.command ? warn(view.ownership.text) : dim(view.ownership.text)}` +
        (view.ownership.command ? `: run \`${view.ownership.command}\`` : "")
    );
  }
  if (view.stateUnreadable) {
    // "Could not read" is not "nothing is there", and the difference decides
    // whether this account is ranked last or treated as fresh.
    lines.push(`      ${warn("state unreadable — ranked last, never assumed fresh")}`);
  }
  if (view.resetText !== null) lines.push(`      ${warn(view.resetText)}`);
  if (view.status === "needs-login") {
    lines.push(`      ${bad("needs login")}: run \`${view.loginCommand}\``);
    if (view.needsLoginReason) lines.push(`      ${dim(view.needsLoginReason)}`);
  }
  lines.push(`      ${dim(view.lastSeen)}`);
  return lines;
}

/** Account-list source health. The view must be able to SAY "could not read". */
function renderSources(pool: PoolDescription): string[] {
  const lines: string[] = [];
  for (const [name, status] of Object.entries(pool.sources)) {
    if (status.state !== "failed") continue;
    lines.push(
      `  ${bad(`could not read the ${name} account list`)}: ${status.error ?? "unknown error"}`
    );
    lines.push(
      `      ${dim(
        status.servingLastKnownGood
          ? "serving the last known-good account list — an unreadable account list is never read as an empty one"
          : "no last known-good account list in this process; requests will fail rather than sign a metered key"
      )}`
    );
  }
  for (const drop of pool.dropped) {
    lines.push(`  ${warn(`state not persisted — ${drop.field} for ${drop.account}`)}`);
    lines.push(`      ${dim(drop.reason)}`);
  }
  return lines;
}

export interface ProviderReport {
  provider: AccountProvider;
  pool: PoolDescription | null;
  /** Set when the account list could not be read at all. */
  error?: string;
}

/**
 * One provider's block. `onlyId` keeps one account; `detailed` adds the
 * thresholds, the strategy and the account-list source health.
 */
export function renderPoolLines(
  report: ProviderReport,
  o: {
    detailed: boolean;
    onlyId?: string;
    now: number;
    /** Rows whose usage read just failed, with the reason. */
    unavailable?: ReadonlyMap<string, string>;
  }
): string[] {
  const lines: string[] = [];
  const name = accountVendorOf(report.provider);
  if (report.error) return ["", strong(name), `  ${bad(report.error)}`];
  const pool = report.pool;
  if (!pool) return lines;
  const rows = pool.accounts.filter((row) => o.onlyId === undefined || row.ref.id === o.onlyId);
  if (rows.length === 0 && !o.detailed) return lines;
  lines.push("", strong(name));
  if (!pool.poolEnabled)
    lines.push(`  ${warn("pool disabled in config — no account is selectable")}`);
  if (rows.length === 0) lines.push(`  ${dim(`No ${name} accounts are configured.`)}`);
  for (const row of rows) {
    lines.push(...renderRow(row, pool, o.now, o.unavailable?.get(row.ref.id)));
  }
  if (o.detailed) {
    const perWindow = Object.entries(pool.switchAtByWindow)
      .map(([slot, value]) => `${slot} ${pct(value)}`)
      .join(", ");
    lines.push(
      `  ${dim(`switch at ${pct(pool.switchAt)}${perWindow ? ` (per window: ${perWindow})` : ""}`)}`
    );
    lines.push(`  ${dim(`strategy: ${pool.strategy}`)}`);
    lines.push(...renderSources(pool));
  }
  return lines;
}

/** The machine-readable block: identity only, never token material or key tails. */
export function poolJson(
  report: ProviderReport,
  onlyId?: string,
  unavailable: ReadonlyMap<string, string> = new Map()
): object {
  return {
    provider: report.provider,
    ...(report.error ? { error: report.error } : {}),
    ...(report.pool
      ? {
          poolEnabled: report.pool.poolEnabled,
          switchAt: report.pool.switchAt,
          switchAtByWindow: report.pool.switchAtByWindow,
          strategy: report.pool.strategy,
          sources: report.pool.sources,
          dropped: report.pool.dropped,
          accounts: report.pool.accounts
            .filter((row) => onlyId === undefined || row.ref.id === onlyId)
            .map((row) => ({
              id: row.ref.id,
              label: row.record.label,
              legacy: row.record.legacy,
              enabled: row.record.enabled,
              store: row.store,
              active: row.isActive,
              stateUnreadable: row.stateFailed,
              pressure: row.pressure,
              windows: row.state.usage?.windows ?? [],
              observedAt: row.state.usage?.observedAt ?? null,
              ...(unavailable.has(row.ref.id)
                ? { usageUnavailable: unavailable.get(row.ref.id) }
                : {}),
              exhaustedUntil: row.state.exhaustedUntil ?? null,
              needsReauth: row.state.needsReauth ?? null,
              blocker: row.blocker?.kind ?? null,
              // Claude accounts only: who may refresh it, and the item Claude Code holds it in.
              ...(row.holder ? { holder: row.holder } : {}),
              identity: row.record.identity,
            })),
        }
      : {}),
  };
}

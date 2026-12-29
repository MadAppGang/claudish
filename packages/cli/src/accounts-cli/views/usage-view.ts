/**
 * `claudish usage` for a pooled provider: the provider's name, then one table
 * row per account (`account-table.ts`), from the account list and `state.json`.
 * A dim line under a row appears only when the user must act; `--verbose` adds
 * each row's details in plain words. Pure renderers over a `PoolDescription`.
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
  windowName,
} from "../../auth/accounts/account-view.js";
import type { ConfigAccountIdentity } from "../../auth/accounts/claude-config-account.js";
import type { AccountDescription, PoolDescription } from "../../auth/accounts/pool.js";
import type { AccountProvider } from "../../auth/accounts/types.js";
import { cliAnsi } from "../../theme/ansi.js";
import {
  CHECKING_LOGIN,
  LOG_IN_AGAIN,
  type TableRow,
  type TableSegment,
  accountTable,
} from "./account-table.js";

/** Renews every login that ends soon, one after another. */
const RENEW_LOGINS_COMMAND = "claudish login claude --ending";

/** The selection strategy a pool has unless its config names another. */
const DEFAULT_STRATEGY = "sticky";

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

/**
 * A badge: the text on a background colour, in the badge ink. With no colours
 * (NO_COLOR) the badge reads as the plain reset, in parentheses.
 */
function badge(text: string, tone: "ok" | "warn"): string {
  const c = cliAnsi();
  const bg = tone === "ok" ? c.BG_GREEN : c.BG_YELLOW;
  if (bg === "") return `(${text.trim()})`;
  return `${bg}${c.BADGE_INK}${text}${c.RESET}`;
}

/** A table segment in the CLI's colours. */
function paint(segment: TableSegment): string {
  switch (segment.style) {
    case "badge-ok":
      return badge(segment.text, "ok");
    case "badge-warn":
      return badge(segment.text, "warn");
    case "dim":
      return dim(segment.text);
    case "strong":
      return strong(segment.text);
    case "warn":
      return warn(segment.text);
    case "ok":
      return ok(segment.text);
    default:
      return segment.text;
  }
}

/** Table lines in the CLI's colours. */
export function paintTable(lines: readonly TableSegment[][]): string[] {
  return lines.map((segments) => segments.map(paint).join(""));
}

/**
 * The account `oauthAccount` in Claude Code's config file names, by its ids;
 * null when the file names none; undefined when it was not read.
 */
export type ClaudeCodeShown = ConfigAccountIdentity | null | undefined;

/** Does Claude Code's config file name this row's account? */
function shownRow(row: AccountDescription, shown: ConfigAccountIdentity | null): boolean {
  const { accountUuid, organizationUuid } = row.record.identity;
  if (!shown?.accountUuid || shown.accountUuid !== accountUuid) return false;
  return (
    !shown.organizationUuid || !organizationUuid || shown.organizationUuid === organizationUuid
  );
}

/**
 * Who uses the account now: Claude Code for a Claude account, the selection
 * for Codex. A Claude account is `active` only when Claude Code's login item
 * holds it and its config file names it too; when only one of the two names
 * it, `checking Claude Code's login`: the next read of the item adopts what
 * Claude Code holds. A disagreement alone never asks for a login.
 */
function claudeStatus(
  row: AccountDescription,
  view: AccountView,
  shown: ClaudeCodeShown
): "active" | typeof CHECKING_LOGIN | undefined {
  if (row.ref.provider !== "native-anthropic") return view.active ? "active" : undefined;
  const held = row.holder?.kind === "claude-code";
  if (shown === undefined) return held ? "active" : undefined;
  const named = shownRow(row, shown);
  if (held && named) return "active";
  return held || named ? CHECKING_LOGIN : undefined;
}

/**
 * What the user must do about a row, as a line under it: {@link problemOf},
 * unless the row's status already names the action or says claudish is settling it.
 */
export function rowProblem(view: AccountView, row: TableRow): string | undefined {
  return row.status === LOG_IN_AGAIN || row.status === CHECKING_LOGIN ? undefined : problemOf(view);
}

/** One account as a table row; `unavailable` set when its usage read just failed. */
export function tableRowOf(
  row: AccountDescription,
  view: AccountView,
  unavailable: string | undefined,
  shown?: ClaudeCodeShown
): TableRow {
  // The email, else a Codex account's ChatGPT id, else the label.
  const account = view.email ?? row.record.identity.chatgptAccountId ?? view.label;
  const named = view.label.toLowerCase() !== account.toLowerCase();
  // The account Claude Code uses outranks the state of claudish's own copy of its login, and a
  // rejected stored login outranks a disagreement between Claude Code's item and config file.
  // A rejected login stays a rejected login while the pool lets one retry through.
  const loginRejected = view.status === "needs-login" || row.state?.needsReauth != null;
  const claude = claudeStatus(row, view, shown);
  const status = !view.enabled
    ? "disabled"
    : claude === "active"
      ? "active"
      : loginRejected
        ? LOG_IN_AGAIN
        : claude;
  return {
    account,
    ...(view.orgName ? { org: view.orgName } : {}),
    ...(view.plan ? { plan: view.plan } : {}),
    windows:
      view.usage.kind === "windows"
        ? view.usage.windows.map((w) => ({
            name: w.name,
            usedPercent: w.usedPercent,
            ...(w.resetsIn ? { resetsIn: w.resetsIn } : {}),
            ...(w.resetsInMs !== undefined ? { resetsInMs: w.resetsInMs } : {}),
            overThreshold: w.overThreshold,
          }))
        : [],
    ...(view.usage.kind === "unknown" && unavailable !== undefined
      ? { usageNote: "usage not available" }
      : {}),
    ...(named ? { name: view.label } : {}),
    ...(status ? { status } : {}),
  };
}

/**
 * The one thing the user must do about an account, as a command, or undefined
 * when nothing is needed: log in again, finish a switch, repair the state file,
 * or renew a login that ends soon.
 */
export function problemOf(view: AccountView): string | undefined {
  if (view.status === "needs-login") return `Log in again: ${view.loginCommand}`;
  const command = view.ownership?.command;
  if (!command) {
    return view.loginEnds
      ? `${view.loginEnds.text}. Log in again: ${RENEW_LOGINS_COMMAND}`
      : undefined;
  }
  if (command.startsWith("claudish switch")) return `Finish the switch: ${command}`;
  if (command.startsWith("claudish add")) return `Add it from Claude Code: ${command}`;
  if (command.startsWith("claudish")) return `Log in again: ${command}`;
  return `Fix the account file: ${command}`;
}

/** The plain-word details `--verbose` adds under a row. */
function detailLines(view: AccountView, unavailable: string | undefined): string[] {
  const lines: string[] = [];
  if (view.usage.kind === "windows") {
    for (const w of view.usage.windows) lines.push(w.detail);
  } else if (unavailable !== undefined) {
    lines.push(unavailable);
  } else if (view.usage.text === "refilled since last seen") {
    lines.push("Its limits have reset since its last use.");
  } else {
    lines.push("No usage seen yet.");
  }
  if (view.resetText !== null) lines.push(`Limit reached; ${view.resetText}.`);
  if (view.needsLoginReason) lines.push(`Anthropic said: ${view.needsLoginReason}`);
  if (view.stateUnreadable) lines.push("claudish couldn't read this account's saved usage.");
  if (view.lastSeen.startsWith("last used")) lines.push(`L${view.lastSeen.slice(1)}.`);
  return lines;
}

/** Account-list source health, in plain words. The view must be able to say "could not read". */
function renderSources(pool: PoolDescription): string[] {
  const lines: string[] = [];
  for (const [name, status] of Object.entries(pool.sources)) {
    if (status.state !== "failed") continue;
    lines.push(
      bad(`claudish couldn't read the ${name} account list: ${status.error ?? "unknown error"}`)
    );
    lines.push(
      dim(
        status.servingLastKnownGood
          ? "  Using the last list it read."
          : "  Requests fail until it can be read; no API key is used instead."
      )
    );
  }
  for (const drop of pool.dropped) {
    lines.push(warn(`Not saved: ${drop.field} for ${drop.account}.`));
    lines.push(dim(`  ${drop.reason}`));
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
 * One provider's block: its name, the accounts table, and a dim line under a
 * row only when the user must act. `verbose` adds each row's details and the
 * pool's settings. `onlyId` keeps one account.
 */
export function renderPoolLines(
  report: ProviderReport,
  o: {
    verbose: boolean;
    onlyId?: string;
    now: number;
    /** Rows whose usage read just failed, with the reason. */
    unavailable?: ReadonlyMap<string, string>;
    /** The account Claude Code's config file names, when it was read. */
    shown?: ClaudeCodeShown;
  }
): string[] {
  const name = accountVendorOf(report.provider);
  if (report.error) return ["", strong(name), bad(report.error)];
  const pool = report.pool;
  if (!pool) return [];
  const rows = pool.accounts.filter((row) => o.onlyId === undefined || row.ref.id === o.onlyId);
  const lines: string[] = ["", strong(name)];
  if (!pool.poolEnabled) lines.push(warn("Switching between accounts is off in the config."));
  if (rows.length === 0) {
    lines.push(dim(`No ${name} accounts yet. Add one: claudish add ${name}`));
    return lines;
  }
  const views = rows.map((row) => accountView(row, pool, o.now));
  const tableRows = rows.map((row, i) =>
    tableRowOf(row, views[i] as AccountView, o.unavailable?.get(row.ref.id), o.shown)
  );
  const table = paintTable(accountTable(tableRows));
  lines.push(table[0] as string);
  rows.forEach((row, i) => {
    const view = views[i] as AccountView;
    lines.push(table[i + 1] as string);
    const problem = rowProblem(view, tableRows[i] as TableRow);
    if (problem) lines.push(dim(`  ${problem}`));
    if (o.verbose) {
      for (const detail of detailLines(view, o.unavailable?.get(row.ref.id))) {
        lines.push(dim(`  ${detail}`));
      }
    }
  });
  if (pool.strategy !== DEFAULT_STRATEGY) lines.push(dim(`Strategy: ${pool.strategy}.`));
  if (o.verbose) {
    const perWindow = Object.entries(pool.switchAtByWindow)
      .map(([slot, value]) => `${windowName(slot)} ${pct(value)}`)
      .join(", ");
    lines.push(
      dim(
        `Moves to the next account when one is ${pct(pool.switchAt)} used` +
          (perWindow ? ` (${perWindow})` : "") +
          "."
      )
    );
  }
  lines.push(...renderSources(pool));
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
              // Known for a Claude account once its login was read.
              ...(row.state.loginEndsAt !== undefined
                ? { loginEndsAt: row.state.loginEndsAt }
                : {}),
              blocker: row.blocker?.kind ?? null,
              // Claude accounts only: who may refresh it, and the item Claude Code holds it in.
              ...(row.holder ? { holder: row.holder } : {}),
              identity: row.record.identity,
            })),
        }
      : {}),
  };
}

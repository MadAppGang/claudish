/**
 * What one configured account looks like to a person: the facts `claudish
 * account list` prints and the config TUI's Providers tab shows, derived once.
 *
 * Pure and colour-free. Each surface paints these facts its own way (ANSI on the
 * CLI, theme tokens in the TUI), so the two can never disagree about whether an
 * account needs a login or which window is past its threshold.
 *
 * Reads only an `AccountDescription` — configuration and `state.json`, never
 * token material — so building it cannot prompt the Keychain.
 */

import { shellWord } from "./account-label.js";
import type { Holder } from "./claude-ownership.js";
import { liveWindows } from "./policy.js";
import type { AccountDescription, PoolDescription } from "./pool.js";
import { type AccountProvider, formatReset, printable } from "./types.js";

/** One status per account; a blocker outranks "in use". */
export type AccountStatus =
  | "active"
  | "ready"
  | "disabled"
  | "exhausted"
  | "needs-login"
  | "unavailable";

export interface AccountWindowView {
  /** `5h 41%`. */
  text: string;
  /**
   * `7d  43% used · 57% left · resets in 6d 15h (Fri 5 Dec 11:02)`; a spent
   * window drops the `left` part, and an unknown reset drops the reset part.
   */
  detail: string;
  /** At or past the window's switch threshold. */
  overThreshold: boolean;
}

export type AccountUsageView =
  | { kind: "windows"; windows: AccountWindowView[] }
  | { kind: "unknown"; text: "usage unknown" | "refilled since last seen" };

export interface AccountView {
  /** The label exactly as configured. */
  label: string;
  legacy: boolean;
  /** The login lives in the legacy credential file, so removing it needs `--delete-file`. */
  legacyFile: boolean;
  enabled: boolean;
  active: boolean;
  /** The account selection tries first (`claudish account use`). */
  preferred: boolean;
  status: AccountStatus;
  /** Email, else the ChatGPT account id — omitted when the label already says it. */
  identity: string | null;
  plan: string | null;
  usage: AccountUsageView;
  /** True when `state.json` could not be read: ranked last, never assumed fresh. */
  stateUnreadable: boolean;
  /** Set when exhausted: when the account can serve again. */
  resetText: string | null;
  /** Set when a login is needed: the vendor's last refusal reason. */
  needsLoginReason: string | null;
  /** `claudish login codex <label>`, shell-quoted. */
  loginCommand: string;
  /** Who holds a Claude account claudish does not, and what settles an unknown holder. */
  ownership?: { text: string; command?: string };
  /** `last seen 5 min ago · <store>` or `never contacted · <store>`. */
  lastSeen: string;
}

/** Vendor label as the user names it on a command line. */
export function accountVendorOf(provider: AccountProvider): "codex" | "claude" {
  return provider === "openai-codex" ? "codex" : "claude";
}

function pct(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

/**
 * When a window resets, relative and in local time: `resets in 6d 15h (Fri 5 Dec
 * 11:02)`, `resets in 3h 12m (…)`, `resets in 7m (…)`. A reset already passed
 * reads `resets any moment (…)`. `timeZone` (an IANA name) replaces the local
 * zone; tests pass one rather than changing the process's `TZ`.
 */
export function formatWindowReset(resetAt: number, now: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(timeZone ? { timeZone } : {}),
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(resetAt));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  const when = `${part("weekday")} ${part("day")} ${part("month")} ${part("hour")}:${part("minute")}`;
  const minutes = Math.ceil((resetAt - now) / 60_000);
  if (minutes <= 0) return `resets any moment (${when})`;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rel =
    days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
  return `resets in ${rel} (${when})`;
}

/** One window as the detail panel and `account list` show it: used, left, reset. */
export function windowDetail(
  w: { displayId: string; usedFraction: number; resetAt?: number },
  now: number,
  timeZone?: string
): string {
  const used = Math.round(w.usedFraction * 100);
  const parts = [`${used}% used`];
  if (used < 100) parts.push(`${100 - used}% left`);
  if (w.resetAt !== undefined && Number.isFinite(w.resetAt)) {
    parts.push(formatWindowReset(w.resetAt, now, timeZone));
  }
  return `${w.displayId}  ${parts.join(" · ")}`;
}

/**
 * Only the windows selection reads (`liveWindows`): a reading whose recorded
 * reset has passed says nothing about the account now, and printing it showed
 * `5h 91%` a day after that window refilled.
 */
function usageOf(row: AccountDescription, pool: PoolDescription, now: number): AccountUsageView {
  const usage = row.state.usage ?? null;
  const windows = liveWindows(usage, now);
  if (windows.length === 0) {
    return {
      kind: "unknown",
      text: usage && usage.windows.length > 0 ? "refilled since last seen" : "usage unknown",
    };
  }
  return {
    kind: "windows",
    windows: windows.map((w) => ({
      text: `${w.displayId} ${pct(w.usedFraction)}`,
      detail: windowDetail(w, now),
      overThreshold: w.usedFraction >= (pool.switchAtByWindow[w.slot] ?? pool.switchAt),
    })),
  };
}

function statusOf(row: AccountDescription): AccountStatus {
  switch (row.blocker?.kind) {
    case "needs-reauth":
      return "needs-login";
    case "exhausted":
      return "exhausted";
    case "disabled":
      return "disabled";
    case "excluded":
    case "unavailable":
      return "unavailable";
    default:
      return row.isActive ? "active" : "ready";
  }
}

/** A path as one shell word. */
function quotedPath(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

/** The one command that settles an unknown holder. */
function unknownHolderCommand(
  reason: Extract<Holder, { kind: "unknown" }>["reason"],
  label: string,
  ownership: NonNullable<PoolDescription["ownership"]>
): string {
  switch (reason) {
    case "state-unreadable":
      return ownership.failure === "corrupt"
        ? `mv ${quotedPath(ownership.statePath)} ${quotedPath(`${ownership.statePath}.corrupt`)}`
        : `chmod 600 ${quotedPath(ownership.statePath)}`;
    case "handoff-open":
      return "claudish account use claude --resume";
    case "owner-absent":
      return ownership.heldHere
        ? `claudish login claude ${shellWord(label)}`
        : "claudish account import claude";
  }
}

function ownershipOf(row: AccountDescription, pool: PoolDescription): AccountView["ownership"] {
  const { holder } = row;
  if (!holder || holder.kind === "claudish") return undefined;
  if (holder.kind === "claude-code") {
    return { text: `held by Claude Code (${printable(holder.item.configDir)})` };
  }
  return {
    text: `ownership unknown: ${holder.reason}`,
    ...(pool.ownership
      ? { command: unknownHolderCommand(holder.reason, row.record.label, pool.ownership) }
      : {}),
  };
}

export function accountView(
  row: AccountDescription,
  pool: PoolDescription,
  now: number
): AccountView {
  const { record } = row;
  const who =
    record.identity.email ?? record.identity.accountUuid ?? record.identity.chatgptAccountId;
  const blocker = row.blocker;
  const ownership = ownershipOf(row, pool);
  const minutes = row.state.lastSeenAt
    ? Math.max(0, Math.round((now - row.state.lastSeenAt) / 60_000))
    : null;
  return {
    label: record.label,
    legacy: record.legacy,
    legacyFile: record.legacy || record.store === "legacy-codex-file",
    enabled: record.enabled,
    active: row.isActive,
    preferred: pool.preferred !== undefined && pool.preferred === row.ref.id,
    status: statusOf(row),
    identity: who && who.toLowerCase() !== record.label.toLowerCase() ? printable(who) : null,
    plan: record.identity.plan ? printable(record.identity.plan) : null,
    usage: usageOf(row, pool, now),
    stateUnreadable: row.stateFailed,
    resetText:
      blocker?.kind === "exhausted"
        ? formatReset(blocker.resetAt, now, blocker.estimated === true)
        : null,
    needsLoginReason:
      blocker?.kind === "needs-reauth" ? (row.state.needsReauth?.lastReason ?? null) : null,
    loginCommand: `claudish login ${accountVendorOf(row.ref.provider)} ${shellWord(record.label)}`,
    ...(ownership ? { ownership } : {}),
    lastSeen:
      minutes !== null
        ? `last seen ${minutes} min ago · ${row.store}`
        : `never contacted · ${row.store}`,
  };
}

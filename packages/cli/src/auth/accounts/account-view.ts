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
import { claudePlanName } from "./claude-plan.js";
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
  /** `5h 41% ↻14:05`; the reset part only when the reset is known. */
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
  /** The account selection tries first (`claudish switch`). */
  preferred: boolean;
  status: AccountStatus;
  /** Email, else the ChatGPT account id — omitted when the label already says it. */
  identity: string | null;
  /** The account's email, when it has one. */
  email?: string;
  /** The organization's name (a Claude account), never its uuid. */
  orgName?: string;
  /** The plan as shown: a Claude plan by `claudePlanName`, others as stored. */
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

/**
 * When a window resets, short and in local time, for a row: `↻14:05` today,
 * `↻Fri 09:00` within the next 7 days, `↻5 Dec` further on, `↻now` once passed.
 */
export function formatResetShort(resetAt: number, now: number, timeZone?: string): string {
  if (resetAt <= now) return "↻now";
  const format = (at: number) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      ...(timeZone ? { timeZone } : {}),
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(at));
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? "";
    return {
      date: `${part("year")}-${part("month")}-${part("day")}`,
      weekday: part("weekday"),
      dayMonth: `${part("day")} ${part("month")}`,
      clock: `${part("hour")}:${part("minute")}`,
    };
  };
  const when = format(resetAt);
  const today = format(now);
  if (when.date === today.date) return `↻${when.clock}`;
  // A weekday names one day only within the week and when it is not today's.
  if (resetAt - now < 7 * 24 * 3_600_000 && when.weekday !== today.weekday) {
    return `↻${when.weekday} ${when.clock}`;
  }
  return `↻${when.dayMonth}`;
}

/** One window as the detail panel and `usage` show it: used, left, reset. */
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
      text: `${w.displayId} ${pct(w.usedFraction)}${
        w.resetAt !== undefined && Number.isFinite(w.resetAt)
          ? ` ${formatResetShort(w.resetAt, now)}`
          : ""
      }`,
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
      return "claudish switch claude --resume";
    case "owner-absent":
      return ownership.heldHere
        ? `claudish login claude ${shellWord(label)}`
        : "claudish add claude --from-claude-code";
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

function planOf(row: AccountDescription): string | null {
  const { identity } = row.record;
  const plan =
    row.ref.provider === "native-anthropic"
      ? claudePlanName(identity.plan, identity.planName)
      : (identity.plan ?? null);
  return plan ? printable(plan) : null;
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
    ...(record.identity.email ? { email: printable(record.identity.email) } : {}),
    ...(record.identity.orgName ? { orgName: printable(record.identity.orgName) } : {}),
    plan: planOf(row),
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

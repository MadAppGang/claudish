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
import { isUsageOverThreshold, liveWindows } from "./policy.js";
import type { AccountDescription, PoolDescription } from "./pool.js";
import {
  ACCOUNT_MAXIMUM_SLOTS,
  type AccountMaximum,
  type AccountProvider,
  formatReset,
  printable,
} from "./types.js";

/** One status per account; a blocker outranks "in use". */
/** An account's 1-based place in `priority`; one the order does not name comes after it. */
function priorityPlace(priority: readonly string[] | undefined, id: string): { priority?: number } {
  if (!priority) return {};
  const i = priority.indexOf(id);
  return { priority: i < 0 ? priority.length + 1 : i + 1 };
}

export type AccountStatus =
  | "active"
  | "ready"
  | "disabled"
  | "exhausted"
  | "needs-login"
  | "unavailable";

export interface AccountWindowView {
  /** `session`, `week`, or the window's own short name ({@link windowName}). */
  name: string;
  usedPercent: number;
  /** `2h 10m`, `4d 3h`, `now`; absent when the reset is unknown. */
  resetsIn?: string;
  /** Milliseconds until the reset; absent when the reset is unknown. */
  resetsInMs?: number;
  /** `session 41% used, resets in 2h 10m`; the reset part only when it is known. */
  text: string;
  /** {@link text} with the local reset time: `week 61% used, resets in 4d 3h (Fri 09:00)`. */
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
  /** 1-based place in the order selection fills accounts in; absent: no order (config order). */
  priority?: number;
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
  /** Set from {@link LOGIN_ENDS_SOON_MS} before the login ends, while the account is enabled. */
  loginEnds?: LoginEndsView;
  /** `last used 5 min ago`, or `not used yet`. */
  lastSeen: string;
  /** The account's own maximum, percent per window; absent when it has none. */
  maximum?: AccountMaximum;
}

/** When a login ends, and how the views say it. */
export interface LoginEndsView {
  /** Epoch ms. */
  at: number;
  /** `Login ends in 2d 1h (Thu 20:00)`, or `Login ended`. */
  text: string;
}

/** How long before a login ends the views say so. */
export const LOGIN_ENDS_SOON_MS = 3 * 24 * 3_600_000;

/** An account's own maximum as percentages; undefined when it has none. */
export function accountMaximumOf(
  fractions: Record<string, number> | undefined
): AccountMaximum | undefined {
  if (!fractions) return undefined;
  const maximum: AccountMaximum = {};
  for (const slot of ACCOUNT_MAXIMUM_SLOTS) {
    const value = fractions[slot];
    if (value !== undefined) maximum[slot] = Math.round(value * 100);
  }
  return Object.keys(maximum).length > 0 ? maximum : undefined;
}

/** Vendor label as the user names it on a command line. */
export function accountVendorOf(provider: AccountProvider): "codex" | "claude" {
  return provider === "openai-codex" ? "codex" : "claude";
}

/**
 * A window's name as people read it, in Claude Code's own words on its usage
 * screen ("Current session", "Current week"): the 5-hour window is `session`,
 * the 7-day one `week`. Any other window keeps its own short name.
 */
export function windowName(displayId: string): string {
  if (displayId === "5h") return "session";
  if (displayId === "7d") return "week";
  return displayId;
}

/**
 * Time until a reset, in its two largest units: `4d 3h`, `2h 10m`, `25m`,
 * `now` once passed. A zero second unit is left out (`4d`, `2h`).
 */
export function formatResetsIn(resetAt: number, now: number): string {
  const minutes = Math.ceil((resetAt - now) / 60_000);
  if (minutes <= 0) return "now";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
  return `${minutes}m`;
}

/**
 * When a window resets, in local time, for the detail line: `14:05` today,
 * `Fri 09:00` within the next 7 days, `5 Dec` further on. `timeZone` (an IANA
 * name) replaces the local zone; tests pass one rather than changing `TZ`.
 */
export function formatResetClock(resetAt: number, now: number, timeZone?: string): string {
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
  if (when.date === today.date) return when.clock;
  // A weekday names one day only within the week and when it is not today's.
  if (resetAt - now < 7 * 24 * 3_600_000 && when.weekday !== today.weekday) {
    return `${when.weekday} ${when.clock}`;
  }
  return when.dayMonth;
}

/** The end of a login, once it is near or past; undefined before that and without a date. */
export function loginEndsView(
  at: number | undefined,
  now: number,
  timeZone?: string
): LoginEndsView | undefined {
  if (at === undefined || !Number.isFinite(at) || at - now > LOGIN_ENDS_SOON_MS) return undefined;
  if (at <= now) return { at, text: "Login ended" };
  const clock = formatResetClock(at, now, timeZone);
  return { at, text: `Login ends in ${formatResetsIn(at, now)} (${clock})` };
}

/**
 * One window in words: `session 12% used, resets in 2h 10m`. `detailed` adds the
 * local reset time: `week 61% used, resets in 4d 3h (Fri 09:00)`.
 */
export function windowDetail(
  w: { displayId: string; usedFraction: number; resetAt?: number },
  now: number,
  o: { detailed?: boolean; timeZone?: string } = {}
): string {
  const text = `${windowName(w.displayId)} ${Math.round(w.usedFraction * 100)}% used`;
  if (w.resetAt === undefined || !Number.isFinite(w.resetAt)) return text;
  const resetsIn = formatResetsIn(w.resetAt, now);
  const reset = resetsIn === "now" ? "resets now" : `resets in ${resetsIn}`;
  const clock =
    o.detailed && resetsIn !== "now" ? ` (${formatResetClock(w.resetAt, now, o.timeZone)})` : "";
  return `${text}, ${reset}${clock}`;
}

/**
 * Only the windows selection reads (`liveWindows`): a reading whose recorded
 * reset has passed says nothing about the account now, and printing it showed
 * a session 91% used a day after that window refilled.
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
    windows: windows.map((w) => {
      const known = w.resetAt !== undefined && Number.isFinite(w.resetAt);
      return {
        name: windowName(w.displayId),
        usedPercent: Math.round(w.usedFraction * 100),
        ...(known
          ? {
              resetsIn: formatResetsIn(w.resetAt as number, now),
              resetsInMs: (w.resetAt as number) - now,
            }
          : {}),
        text: windowDetail(w, now),
        detail: windowDetail(w, now, { detailed: true }),
        // The rule's own test, one window at a time.
        overThreshold: isUsageOverThreshold(
          { observedAt: usage?.observedAt ?? now, windows: [w] },
          now,
          {
            ...pool,
            ...(row.record.maxUsageByWindow
              ? { maxUsageByWindow: row.record.maxUsageByWindow }
              : {}),
          }
        ),
      };
    }),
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
    return { text: `active in Claude Code (${printable(holder.item.configDir)})` };
  }
  return {
    text: `claudish can't tell who manages its login (${holder.reason})`,
    ...(pool.ownership
      ? { command: unknownHolderCommand(holder.reason, row.record.label, pool.ownership) }
      : {}),
  };
}

function planOf(row: AccountDescription): string | null {
  const { identity } = row.record;
  const plan =
    row.ref.provider === "native-anthropic"
      ? claudePlanName(identity.planName, identity.plan)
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
  const maximum = accountMaximumOf(record.maxUsageByWindow);
  const loginEnds = record.enabled ? loginEndsView(row.state.loginEndsAt, now) : undefined;
  const minutes = row.state.lastSeenAt
    ? Math.max(0, Math.round((now - row.state.lastSeenAt) / 60_000))
    : null;
  return {
    label: record.label,
    legacy: record.legacy,
    legacyFile: record.legacy || record.store === "legacy-codex-file",
    enabled: record.enabled,
    active: row.isActive,
    ...priorityPlace(pool.priority, row.ref.id),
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
    ...(loginEnds ? { loginEnds } : {}),
    lastSeen: minutes !== null ? `last used ${minutes} min ago` : "not used yet",
    ...(maximum ? { maximum } : {}),
  };
}

/**
 * Automatic switching of Claude Code's account, as `usage claude` shows it:
 * the setting when off, the last switch, a stopped one and a refused one, from
 * `state.json`.
 */

import { followEnabled, printableReason } from "../../auth/accounts/follow-setting.js";
import type { FollowState } from "../../auth/accounts/state-store.js";
import type { AccountRow } from "../backend.js";
import { dim, warn } from "./usage-view.js";

const RESUME = "claudish switch claude --resume";

export interface FollowViewContext {
  setting: "on" | "off" | undefined;
  /** Configured Claude accounts. */
  accounts: number;
}

function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** ` 60%`, or nothing when the value is not known. */
function percentText(percent: number | undefined): string {
  return percent === undefined ? "" : ` ${percent}%`;
}

/**
 * What the held account reached: `reached its usage threshold 60% for the 7
 * days` when the switch was for its own threshold, `reached the default
 * threshold 80%` for the value all accounts share, else `hit its weekly limit`.
 */
function spentText(
  last: Pick<NonNullable<FollowState["lastFollow"]>, "from" | "why" | "window">,
  o: Pick<FollowWords, "limitOf" | "maximumOf" | "poolSwitchAtOf">
): string {
  if (last.why === "maximum") {
    const percent = last.window ? o.maximumOf?.(last.from, last.window) : undefined;
    const window = last.window === "week" ? "7 days" : last.window;
    return `reached its usage threshold${percentText(percent)}${window ? ` for the ${window}` : ""}`;
  }
  if (last.why === "threshold") {
    const percent = last.window ? o.poolSwitchAtOf?.(last.window) : undefined;
    return `reached the default threshold${percentText(percent)}`;
  }
  const recorded =
    last.window === "week" ? "weekly" : last.window === "session" ? "session" : undefined;
  const limit = recorded ?? o.limitOf?.(last.from);
  return `hit its ${limit ? `${limit} ` : ""}limit`;
}

/** How the follow lines name accounts and read their limits and switch-at values. */
export interface FollowWords {
  /** Each account as messages name it: its email, else its name. */
  labels: ReadonlyMap<string, string>;
  /** The limit an account hit (`weekly`, `session`), when its usage says. */
  limitOf?: (id: string) => string | undefined;
  /** An account's own switch-at for a window, in percent, when it has one. */
  maximumOf?: (id: string, window: "session" | "week") => number | undefined;
  /** The switch-at for all accounts for a window, in percent, when one is set. */
  poolSwitchAtOf?: (window: "session" | "week") => number | undefined;
}

/**
 * {@link FollowWords} from the account rows: the table's account name, the
 * limit a row shows at 100%, the row's own switch-at, and `pool`, the
 * switch-at for all accounts in percent by window slot (`5h`, `7d`).
 */
export function followWordsOf(
  list: readonly AccountRow[],
  pool: Partial<Record<"5h" | "7d", number>> = {}
): FollowWords {
  const labels = new Map(list.map((row) => [row.id, row.table.account]));
  const limitOf = (id: string) => {
    const full = list
      .find((row) => row.id === id)
      ?.table.windows.filter((w) => w.usedPercent >= 100);
    if (full?.some((w) => w.name === "week")) return "weekly";
    if (full?.some((w) => w.name === "session")) return "session";
    return undefined;
  };
  const maximumOf = (id: string, window: "session" | "week") =>
    list.find((row) => row.id === id)?.maximum?.[window === "session" ? "5h" : "7d"];
  const poolSwitchAtOf = (window: "session" | "week") => pool[window === "session" ? "5h" : "7d"];
  return { labels, limitOf, maximumOf, poolSwitchAtOf };
}

/**
 * An automatic switch, plain: `Switched to <T>. <H> hit its weekly limit.`,
 * `… reached its usage threshold 60% for the 7 days.` when H was at its own
 * threshold, or `… reached the default threshold 80%.`.
 */
export function automaticSwitchLine(
  last: Pick<NonNullable<FollowState["lastFollow"]>, "from" | "to" | "why" | "window">,
  o: FollowWords
): string {
  const name = (id: string) => o.labels.get(id) ?? id;
  if (last.why === "return") {
    return `Switched back to ${name(last.to)}: it can serve again and comes before ${name(last.from)}.`;
  }
  return `Switched to ${name(last.to)}. ${name(last.from)} ${spentText(last, o)}.`;
}

export function followLines(
  state: FollowState,
  o: FollowViewContext &
    FollowWords & {
      /** A follow that did not switch, with its reason. */
      verbose?: boolean;
    }
): string[] {
  const name = (id: string) => o.labels.get(id) ?? id;
  const lines: string[] = [];
  if (o.setting === "off") lines.push(dim("Automatic switching is off."));
  const last = state.lastFollow;
  if (last?.outcome === "switched") {
    lines.push(dim(automaticSwitchLine(last, o) + (o.verbose ? ` (${clock(last.at)})` : "")));
  } else if (last && o.verbose) {
    lines.push(
      dim(
        `Automatic switch from ${name(last.from)} to ${name(last.to)} at ${clock(last.at)}: ` +
          `${last.outcome}${last.reason ? ` (${last.reason})` : ""}.`
      )
    );
  }
  const suspended = state.followSuspended;
  if (suspended) {
    lines.push(warn(`The switch stopped halfway. Finish it: ${RESUME}`));
    if (o.verbose) lines.push(dim(`  ${clock(suspended.at)}: ${suspended.reason}`));
  }
  // Refused switches since the last one that went through: the newest says why.
  const blocked = state.followRefusals?.at(-1);
  if (blocked) lines.push(warn(`Claude switching is blocked: ${printableReason(blocked.reason)}`));
  return o.accounts < 2 && lines.length === 0 ? [] : lines;
}

export function followJson(state: FollowState, o: FollowViewContext): object {
  return {
    enabled: followEnabled(o.setting, o.accounts),
    setting: o.setting ?? "on",
    ...(state.lastFollow ? { lastFollow: state.lastFollow } : {}),
    ...(state.followSuspended ? { followSuspended: state.followSuspended } : {}),
  };
}

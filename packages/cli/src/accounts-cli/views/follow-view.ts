/**
 * Automatic switching of Claude Code's account, as `usage claude` shows it:
 * the setting when off, the last switch, a stopped one and a refused one, from
 * `state.json`.
 */

import { followEnabled, printableReason } from "../../auth/accounts/claude-follow.js";
import type { FollowState } from "../../auth/accounts/state-store.js";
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

/**
 * What the held account reached: `reached its 60% week maximum` when the
 * switch was for its own maximum, else `hit its weekly limit`.
 */
function spentText(
  last: NonNullable<FollowState["lastFollow"]>,
  o: {
    limitOf?: (id: string) => string | undefined;
    maximumOf?: (id: string, window: "session" | "week") => number | undefined;
  }
): string {
  if (last.why === "maximum") {
    const percent = last.window ? o.maximumOf?.(last.from, last.window) : undefined;
    const parts = [percent !== undefined ? `${percent}%` : "", last.window ?? ""].filter(Boolean);
    return `reached its ${parts.length > 0 ? `${parts.join(" ")} ` : ""}maximum`;
  }
  const recorded =
    last.window === "week" ? "weekly" : last.window === "session" ? "session" : undefined;
  const limit = recorded ?? o.limitOf?.(last.from);
  return `hit its ${limit ? `${limit} ` : ""}limit`;
}

export function followLines(
  state: FollowState,
  o: FollowViewContext & {
    /** Each account as messages name it: its email, else its name. */
    labels: ReadonlyMap<string, string>;
    /** The limit an account hit (`weekly`, `session`), when its usage says. */
    limitOf?: (id: string) => string | undefined;
    /** An account's own maximum for a window, in percent, when it has one. */
    maximumOf?: (id: string, window: "session" | "week") => number | undefined;
    /** A follow that did not switch, with its reason. */
    verbose?: boolean;
  }
): string[] {
  const name = (id: string) => o.labels.get(id) ?? id;
  const lines: string[] = [];
  if (o.setting === "off") lines.push(dim("Automatic switching is off."));
  const last = state.lastFollow;
  if (last?.outcome === "switched") {
    lines.push(
      dim(
        `Switched to ${name(last.to)}. ${name(last.from)} ${spentText(last, o)}.` +
          (o.verbose ? ` (${clock(last.at)})` : "")
      )
    );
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

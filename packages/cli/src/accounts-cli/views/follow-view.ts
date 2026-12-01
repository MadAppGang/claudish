/**
 * The automatic follow of Claude Code's login, as `usage claude` shows it:
 * the setting, the last follow and a suspension, from `state.json`.
 */

import { followEnabled } from "../../auth/accounts/claude-follow.js";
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

export function followLines(
  state: FollowState,
  o: FollowViewContext & { labels: ReadonlyMap<string, string> }
): string[] {
  const name = (id: string) => o.labels.get(id) ?? id;
  const lines: string[] = [];
  if (o.setting === "off")
    lines.push(`  ${dim("Automatic follow of Claude Code's login is off.")}`);
  const last = state.lastFollow;
  if (last) {
    const move = `${name(last.from)} -> ${name(last.to)} at ${clock(last.at)}`;
    lines.push(
      last.outcome === "switched"
        ? `  ${dim(`Claude Code's login followed ${move} (${name(last.from)} exhausted)`)}`
        : `  ${dim(`Last automatic follow ${move}: ${last.outcome}${last.reason ? ` (${last.reason})` : ""}`)}`
    );
  }
  const suspended = state.followSuspended;
  if (suspended) {
    lines.push(
      `  ${warn(`Automatic follow is suspended since ${clock(suspended.at)}: ${suspended.reason}`)}`,
      `  ${warn(`Run \`${RESUME}\` to settle it.`)}`
    );
  }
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

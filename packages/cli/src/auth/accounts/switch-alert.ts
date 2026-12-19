/**
 * When Claude account switching does not work and sessions will stop for it: one
 * decision and one wording, for the switch screens and for the banner over a
 * running Claude Code session.
 */

import { shellWord } from "./account-label.js";
import {
  FOLLOW_REFUSED_BACKOFF_CAP_MS,
  FOLLOW_REFUSED_BACKOFF_MS,
  heldSpent,
} from "./claude-follow-trigger.js";
import type { LiveFollowFacts } from "./claude-follow.js";
import { isBlockingRefusalKind } from "./follow-refusal-kinds.js";
import { followEnabled } from "./follow-setting.js";
import type { FollowRefusal } from "./state-store.js";

/** What a banner says, in the order it says it. */
export interface SwitchAlert {
  title: string;
  /** Why, whole: never cut to one row by the wording. */
  reason: string;
  /** What stops because of it. */
  impact: string;
  /** What to do. */
  fix: string;
}

export interface SwitchAlertFacts {
  follow: Pick<
    LiveFollowFacts,
    "now" | "setting" | "accounts" | "suspended" | "held" | "shared" | "target"
  >;
  /** The newest refused switch since the last one that went through. */
  refusal?: FollowRefusal;
  /** An account's name as messages show it; undefined for an id no row has. */
  nameOf: (id: string) => string | undefined;
}

/** A refusal is retried within the longest wait; an older one says nothing about now. */
const REFUSAL_CURRENT_MS = FOLLOW_REFUSED_BACKOFF_CAP_MS + FOLLOW_REFUSED_BACKOFF_MS;

const SWITCH_BY_HAND = "Switch by hand: claudish switch claude";

/** At a limit of Anthropic's, not only at a switch-at value the user set. */
function atLimit(held: NonNullable<LiveFollowFacts["held"]>, now: number): boolean {
  if (held.exhaustedUntil !== undefined && held.exhaustedUntil > now) return true;
  return (held.usage?.windows ?? []).some(
    (w) => w.usedFraction >= 1 && (w.resetAt === undefined || w.resetAt > now)
  );
}

/**
 * The alert for the facts as they are now, or null. Only while a switch is needed: with
 * automatic switching on and the account in use spent (or not readable), and the switch stopped
 * halfway, refused, or left with no account to go to. An account past a switch-at value the user
 * set, with no other free, still serves, so that alone is no alert.
 */
export function switchAlertOf(f: SwitchAlertFacts): SwitchAlert | null {
  const { now, setting, accounts, suspended, held, shared, target } = f.follow;
  if (!followEnabled(setting, accounts)) return null;
  const heldName = held ? (f.nameOf(held.id) ?? "the account in use") : "the account in use";
  const impact = `Claude Code sessions stop when ${heldName} has no usage left.`;
  if (suspended) {
    return {
      title: "ACCOUNT SWITCH STOPPED HALFWAY",
      reason: "claudish does not know which account Claude Code uses now. It switches no more.",
      impact,
      fix: "Finish the switch: claudish switch claude --resume",
    };
  }
  if (held && heldSpent({ ...shared, ...held }, now) === null) return null;
  const r = f.refusal;
  if (r && isBlockingRefusalKind(r.kind) && now - r.at < REFUSAL_CURRENT_MS) {
    const to = f.nameOf(r.to);
    const title = "CANNOT SWITCH CLAUDE ACCOUNT";
    if (r.kind === "relogin-required") {
      return {
        title,
        reason: `${to ?? "The next account"} needs a new login.`,
        impact,
        fix: `Run: claudish login claude${to === undefined ? "" : ` ${shellWord(to)}`}`,
      };
    }
    const reason = r.reason.replace(/\s+/gu, " ").trim() || "No reason was given.";
    return {
      title,
      reason: to === undefined ? reason : `Switch to ${to} refused: ${reason}`,
      impact,
      fix: r.kind === "locked" ? `claudish tries again. ${SWITCH_BY_HAND}` : SWITCH_BY_HAND,
    };
  }
  if (held && (target === null || target === held.id) && atLimit(held, now)) {
    return {
      title: "NO CLAUDE ACCOUNT LEFT",
      reason: `${heldName} reached its limit, and no other account can take over.`,
      impact: "Claude Code sessions stop until an account has usage again.",
      fix: "See the accounts: claudish usage claude. Add one: claudish login claude",
    };
  }
  return null;
}

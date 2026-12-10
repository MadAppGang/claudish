/**
 * Why a switch of Claude Code's login was refused, as a closed set: what a view says to do follows
 * from it. The one list the state (`state.json` `followRefusals`), the ledger and the allowance
 * report's `switchBlocked` all parse.
 */
export const FOLLOW_REFUSAL_KINDS = [
  "facts-mismatch",
  "relogin-required",
  "locked",
  "other",
] as const;

export type FollowRefusalKind = (typeof FOLLOW_REFUSAL_KINDS)[number];

/**
 * Kinds nothing here records any more. An older claudish that is still running may append them to
 * `state.json`, so they stay parseable, but they never block switching and are never shown: the
 * follow state reads without them and the next write of `state.json` drops them.
 */
export const RETIRED_FOLLOW_REFUSAL_KINDS: readonly FollowRefusalKind[] = ["facts-mismatch"];

/** A refusal kind that may block automatic switching. */
export type BlockingFollowRefusalKind = Exclude<FollowRefusalKind, "facts-mismatch">;

/** Does a refusal of this kind block automatic switching? */
export function isBlockingRefusalKind(kind: string): kind is BlockingFollowRefusalKind {
  return (
    (FOLLOW_REFUSAL_KINDS as readonly string[]).includes(kind) &&
    !(RETIRED_FOLLOW_REFUSAL_KINDS as readonly string[]).includes(kind)
  );
}

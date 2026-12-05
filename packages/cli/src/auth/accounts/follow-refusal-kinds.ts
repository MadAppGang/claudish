/**
 * Why a switch of Claude Code's login was refused, as a closed set: what a view says to do follows
 * from it. The one list the state (`state.json` `followRefusals`) and the allowance report's
 * `switchBlocked` both read.
 */
export const FOLLOW_REFUSAL_KINDS = [
  "facts-mismatch",
  "relogin-required",
  "locked",
  "other",
] as const;

export type FollowRefusalKind = (typeof FOLLOW_REFUSAL_KINDS)[number];

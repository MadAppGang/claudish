/**
 * A Claude plan as the selector and `usage claude` show it, by rule from the
 * stored values (`identity.plan`, the profile's `organization_type`, and
 * `identity.rateLimitTier`), which stay verbatim. No table of plan names: a
 * plan Anthropic adds later is shown by the same rule.
 *
 * The rule follows Claude Code's own spelling (`Claude Max`, `Claude Team`,
 * `Claude Pro`; the `plan display names` fact): a leading `claude_` dropped,
 * each `_`-separated word capitalised, `Claude ` in front. A rate-limit tier
 * naming a multiplier (`default_claude_max_20x`) adds it: `Claude Max 20x`.
 */

const MULTIPLIER = /(?:^|_)(\d{1,3})x(?:_|$)/i;

export function claudePlanName(plan: string, rateLimitTier?: string | null): string {
  const words = plan
    .trim()
    .replace(/^claude[_ ]/i, "")
    .split(/[_ ]+/)
    .filter((w) => w !== "");
  const name = ["Claude", ...words.map((w) => `${w[0]?.toUpperCase() ?? ""}${w.slice(1)}`)].join(
    " "
  );
  const multiplier = rateLimitTier ? MULTIPLIER.exec(rateLimitTier)?.[1] : undefined;
  return multiplier ? `${name} ${multiplier}x` : name;
}

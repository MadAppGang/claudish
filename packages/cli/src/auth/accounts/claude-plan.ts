/**
 * A Claude plan as the selector and `usage claude` show it: the plan name
 * saved for the account (`identity.planName`, from the profile's
 * `organization.plan_display_name`), as it is (`Ultra`), when it matches
 * Claude Code's pattern (the `plan display name` facts). The column already
 * says PLAN, so no vendor word is added. With no display name saved, a Team or
 * Enterprise subscription (`identity.plan`) is named as Claude Code names it
 * (`CLAUDE_SUBSCRIPTION_NAMES`); any other shows nothing.
 */

import { CLAUDE_PLAN_DISPLAY_NAME, CLAUDE_SUBSCRIPTION_NAMES } from "../claude-code-facts.js";

export function claudePlanName(
  planName: string | null | undefined,
  subscription?: string | null
): string | null {
  if (planName && CLAUDE_PLAN_DISPLAY_NAME.test(planName)) return planName;
  if (planName) return null;
  return (subscription && CLAUDE_SUBSCRIPTION_NAMES[subscription]) || null;
}

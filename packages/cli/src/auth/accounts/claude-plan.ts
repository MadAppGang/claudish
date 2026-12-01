/**
 * A Claude plan as the selector and `usage claude` show it: the plan name
 * saved for the account (`identity.planName`, from the profile's
 * `organization.plan_display_name`), as it is (`Ultra`), when it matches
 * Claude Code's pattern (the `plan display name` facts). The column already
 * says PLAN, so no vendor word is added. With no plan name saved, nothing is
 * shown: the subscription type (`claude_max`) is never turned into a name,
 * and the rate-limit tier is a code, not a name.
 */

import { CLAUDE_PLAN_DISPLAY_NAME } from "../claude-code-facts.js";

export function claudePlanName(planName: string | null | undefined): string | null {
  return planName && CLAUDE_PLAN_DISPLAY_NAME.test(planName) ? planName : null;
}

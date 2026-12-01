/**
 * A Claude plan as the selector and `usage claude` show it: the plan name
 * saved for the account (`identity.planName`, from the profile's
 * `organization.plan_display_name`), as `Claude <name>`, the way Claude Code
 * shows it (the `plan display name` facts), when it matches Claude Code's
 * pattern. With no plan name saved, nothing is shown: the subscription type
 * (`claude_max`) is never turned into a name, and the rate-limit tier is a
 * code, not a name.
 */

import { CLAUDE_PLAN_DISPLAY_NAME } from "../claude-code-facts.js";

export function claudePlanName(planName: string | null | undefined): string | null {
  return planName && CLAUDE_PLAN_DISPLAY_NAME.test(planName) ? `Claude ${planName}` : null;
}

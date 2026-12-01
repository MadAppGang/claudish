/**
 * A Claude plan as the selector and `usage claude` show it, the way Claude Code
 * names it (the `plan display name` facts): the organization's own plan display
 * name (`identity.planName`, from the profile's `organization.plan_display_name`)
 * as `Claude <name>` when it matches Claude Code's pattern; else the
 * subscription type's name from Claude Code's table. A plan of any other type
 * gets no name: claudish never makes one up, and the rate-limit tier is a code,
 * not a name.
 */

import { CLAUDE_PLAN_DISPLAY_NAME, CLAUDE_PLAN_DISPLAY_NAMES } from "../claude-code-facts.js";

export function claudePlanName(
  plan: string | null | undefined,
  planName?: string | null
): string | null {
  if (planName && CLAUDE_PLAN_DISPLAY_NAME.test(planName)) return `Claude ${planName}`;
  if (!plan) return null;
  // The profile's organization type (`claude_max`) and the item's subscription type (`max`).
  const type = plan
    .trim()
    .toLowerCase()
    .replace(/^claude_/, "");
  return Object.hasOwn(CLAUDE_PLAN_DISPLAY_NAMES, type)
    ? (CLAUDE_PLAN_DISPLAY_NAMES[type] as string)
    : null;
}

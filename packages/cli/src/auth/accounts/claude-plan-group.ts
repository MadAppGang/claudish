/**
 * The plan group of a Claude account: which accounts the allowance model may
 * treat as the same size. Read from the account's stored identity, the rate
 * tier Claude's profile reports (`rateLimitTier`, e.g. `default_claude_max_20x`)
 * first, else its plan name (`Team`). Lower-cased, spaces to `-`, and kept only
 * when it matches {@link PLAN_GROUP_PATTERN}: a pattern-checked id, never free
 * text. No size is attached to a group: sizes come only from measuring an
 * account of the group (`calibrate.ts` `pooled`).
 */

import type { AccountIdentity } from "./types.js";

export const PLAN_GROUP_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

export function claudePlanGroup(
  identity: Pick<AccountIdentity, "rateLimitTier" | "planName"> | undefined
): string | null {
  for (const raw of [identity?.rateLimitTier, identity?.planName]) {
    if (typeof raw !== "string") continue;
    const key = raw.trim().toLowerCase().replace(/\s+/g, "-");
    if (PLAN_GROUP_PATTERN.test(key)) return key;
  }
  return null;
}

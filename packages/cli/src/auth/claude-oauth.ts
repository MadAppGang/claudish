/**
 * Claude's profile and usage endpoints, called with a Claude login's access
 * token. A login itself is Claude Code's own (`claude auth login`); claudish
 * reads it.
 *
 * Every call goes to a fixed Anthropic address (`claude-code-facts.ts`; a loopback
 * `CLAUDISH_TEST_UPSTREAM` excepted) and takes no URL. The token is on a signing
 * lease of the call's own, and no byte of an answer that failed reaches a message
 * or a log: an error body can quote the token.
 */

import { acquireSigningLease, containsExactValue } from "../redact.js";
import { resolveUpstreamUrl } from "../test-upstream.js";
import { type UsageSnapshot, type UsageWindow, printable } from "./accounts/types.js";
import {
  CLAUDE_OAUTH_BETA,
  CLAUDE_OAUTH_PROFILE_URL,
  CLAUDE_OAUTH_USAGE_TIMEOUT_MS,
  CLAUDE_OAUTH_USAGE_URL,
  CLAUDE_PLAN_DISPLAY_NAME,
  CLAUDE_USAGE_WINDOWS,
} from "./claude-code-facts.js";

/** Whose token it is. */
export interface ClaudeProfile {
  accountUuid: string;
  /** The organization the token signs for: with the account, which login it is. */
  organizationUuid?: string;
  /** The organization's name (`organization.name`), as `claude auth status` prints it. */
  orgName?: string;
  email?: string;
  plan?: string;
  /** `organization.rate_limit_tier` (`default_claude_max_20x`), display only. */
  rateLimitTier?: string;
  /** `organization.plan_display_name`, as Claude Code accepts it; display only. */
  planName?: string;
  /**
   * The `oauthAccount` block Claude Code 2.1.333 writes into its config file
   * for this profile (`hxa`'s call of `M5o`, the `account` facts), without
   * `profileFetchedAt`; absent when the profile names no organization.
   */
  configAccount?: Record<string, unknown>;
}

export interface ClaudeProfileDeps {
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

/** The answer could not be had or used. Names the endpoint and status, never the answer. */
export class ClaudeProfileError extends Error {
  /** The answer's status; absent when there was none. */
  readonly status?: number;

  constructor(detail: string, status?: number) {
    super(`Claude profile read failed: ${detail} (${CLAUDE_OAUTH_PROFILE_URL})`);
    this.name = "ClaudeProfileError";
    if (status !== undefined) this.status = status;
  }
}

/** The whole read: request, answer and body. */
const PROFILE_TIMEOUT_MS = 10_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAN = /^[\w .+-]{1,40}$/;
const MAX_EMAIL_LENGTH = 254;
const MAX_ORG_NAME_LENGTH = 100;

/** A name that prints as itself: no control characters, not blank, not long. */
export function isOrgName(value: string): boolean {
  return value.length <= MAX_ORG_NAME_LENGTH && value.trim() !== "" && printable(value) === value;
}

/** An email address that prints as itself. */
export function isEmail(value: string): boolean {
  return (
    value.length <= MAX_EMAIL_LENGTH && printable(value) === value && value.split("@").length === 2
  );
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The block Claude Code writes from a profile answer, field by field as its
 * `hxa` does, with `organizationName` as its roles read adds it. A value that
 * carries the token is left out, the whole object included.
 */
function configAccountOf(
  account: Record<string, unknown>,
  organization: Record<string, unknown>,
  ids: { accountUuid: string; organizationUuid: string; email?: string; planName?: string },
  accessToken: string
): Record<string, unknown> | undefined {
  const clean = (value: unknown): boolean =>
    value === undefined || !containsExactValue(JSON.stringify(value), [accessToken]);
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const out: Record<string, unknown> = {
    accountUuid: ids.accountUuid,
    emailAddress: ids.email,
    organizationUuid: ids.organizationUuid,
    hasExtraUsageEnabled: organization.has_extra_usage_enabled ?? false,
    billingType: organization.billing_type ?? undefined,
    accountCreatedAt: account.created_at,
    subscriptionCreatedAt: organization.subscription_created_at ?? undefined,
    ccOnboardingFlags: organization.cc_onboarding_flags ?? {},
    claudeCodeTrialEndsAt: organization.claude_code_trial_ends_at ?? null,
    claudeCodeTrialDurationDays: organization.claude_code_trial_duration_days ?? null,
    seatTier: organization.seat_tier ?? null,
    singleSeatTeam: organization.single_seat_team ?? undefined,
    planDisplayName: ids.planName,
  };
  const displayName = text(account.display_name);
  const fullName = text(account.full_name);
  const organizationName = text(organization.name);
  if (displayName) out.displayName = displayName;
  if (fullName) out.fullName = fullName;
  if (organizationName) out.organizationName = organizationName;
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return Object.values(out).every(clean) ? out : undefined;
}

/** The fields of one profile answer; a field that could carry the token is not one. */
function profileOf(answer: unknown, accessToken: string): ClaudeProfile {
  const { account, organization } = recordOf(answer);
  const field = (value: unknown, accept: (text: string) => boolean): string | undefined =>
    typeof value === "string" && accept(value) && !containsExactValue(value, [accessToken])
      ? value
      : undefined;
  const accountUuid = field(recordOf(account).uuid, (text) => UUID.test(text));
  if (accountUuid === undefined) throw new ClaudeProfileError("the answer names no account");
  const email = field(recordOf(account).email, isEmail);
  const plan = field(recordOf(organization).organization_type, (text) => PLAN.test(text));
  const organizationUuid = field(recordOf(organization).uuid, (text) => UUID.test(text));
  const orgName = field(recordOf(organization).name, isOrgName);
  const rateLimitTier = field(recordOf(organization).rate_limit_tier, (text) => PLAN.test(text));
  const planName = field(recordOf(organization).plan_display_name, (text) =>
    CLAUDE_PLAN_DISPLAY_NAME.test(text)
  );
  const configAccount =
    organizationUuid === undefined
      ? undefined
      : configAccountOf(
          recordOf(account),
          recordOf(organization),
          {
            accountUuid,
            organizationUuid,
            ...(email ? { email } : {}),
            ...(planName ? { planName } : {}),
          },
          accessToken
        );
  return {
    accountUuid,
    ...(organizationUuid === undefined ? {} : { organizationUuid }),
    ...(orgName === undefined ? {} : { orgName }),
    ...(email === undefined ? {} : { email }),
    ...(plan === undefined ? {} : { plan }),
    ...(rateLimitTier === undefined ? {} : { rateLimitTier }),
    ...(planName === undefined ? {} : { planName }),
    ...(configAccount === undefined ? {} : { configAccount }),
  };
}

/** One profile read: request, answer and the fields of its body. */
async function readProfile(accessToken: string, deps: ClaudeProfileDeps): Promise<ClaudeProfile> {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = deps.timeoutMs ?? PROFILE_TIMEOUT_MS;
  const unanswered = (err: unknown): ClaudeProfileError => {
    const name = (err as { name?: unknown })?.name;
    return new ClaudeProfileError(
      name === "TimeoutError" || name === "AbortError"
        ? `no answer within ${timeoutMs} ms`
        : "the connection failed"
    );
  };
  let response: Response;
  try {
    response = await doFetch(resolveUpstreamUrl(CLAUDE_OAUTH_PROFILE_URL), {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      // A redirect would carry the token to another address.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw unanswered(err);
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new ClaudeProfileError(`HTTP ${response.status}`, response.status);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    throw unanswered(err);
  }
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new ClaudeProfileError("the answer is not JSON", response.status);
  }
  return profileOf(answer, accessToken);
}

// ---------------------------------------------------------------------------
// The usage read
// ---------------------------------------------------------------------------

/** A usage read never throws: windows, or why there are none. Never the answer's text. */
export type ClaudeUsageRead =
  | { ok: true; usage: UsageSnapshot }
  | { ok: false; reason: string; status?: number };

export interface ClaudeUsageDeps {
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  now?: () => number;
}

/** One plan window of the answer, or null when it gives no usable reading. */
function usageWindowOf(
  value: unknown,
  window: { slot: string; minutes: number },
  accessToken: string
): UsageWindow | null {
  const { utilization, resets_at: resetsAt } = recordOf(value);
  if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0) {
    return null;
  }
  const resetAt =
    typeof resetsAt === "string" && !containsExactValue(resetsAt, [accessToken])
      ? Date.parse(resetsAt)
      : Number.NaN;
  return {
    slot: window.slot,
    displayId: window.slot,
    lengthMinutes: window.minutes,
    // The answer gives a percentage; a window reads a fraction.
    usedFraction: Math.min(1, utilization / 100),
    ...(Number.isFinite(resetAt) ? { resetAt } : {}),
  };
}

async function readUsage(accessToken: string, deps: ClaudeUsageDeps): Promise<ClaudeUsageRead> {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = deps.timeoutMs ?? CLAUDE_OAUTH_USAGE_TIMEOUT_MS;
  let response: Response;
  try {
    response = await doFetch(resolveUpstreamUrl(CLAUDE_OAUTH_USAGE_URL), {
      method: "GET",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "anthropic-beta": CLAUDE_OAUTH_BETA,
        "content-type": "application/json",
      },
      // A redirect would carry the token to another address.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = (err as { name?: unknown })?.name;
    return {
      ok: false,
      reason:
        name === "TimeoutError" || name === "AbortError"
          ? `no answer within ${timeoutMs} ms`
          : "the connection failed",
    };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return { ok: false, reason: `HTTP ${response.status}`, status: response.status };
  }
  let answer: unknown;
  try {
    answer = JSON.parse(await response.text());
  } catch {
    return { ok: false, reason: "the answer is not JSON", status: response.status };
  }
  const body = recordOf(answer);
  const windows: UsageWindow[] = [];
  for (const [name, window] of Object.entries(CLAUDE_USAGE_WINDOWS)) {
    const read = usageWindowOf(body[name], window, accessToken);
    if (read) windows.push(read);
  }
  if (windows.length === 0) {
    return { ok: false, reason: "the answer has no plan window", status: response.status };
  }
  return { ok: true, usage: { windows, observedAt: (deps.now ?? Date.now)() } };
}

/**
 * The plan windows of the login `accessToken` signs for, with no model request
 * (`CLAUDE_OAUTH_USAGE_URL`, a fixed Anthropic address; a loopback
 * `CLAUDISH_TEST_UPSTREAM` excepted). One request, no refresh and no retry: a
 * 401 is reported as such, for the caller to show as unavailable.
 */
export async function fetchClaudeUsage(
  accessToken: string,
  deps: ClaudeUsageDeps = {}
): Promise<ClaudeUsageRead> {
  const lease = acquireSigningLease();
  lease.add([accessToken]);
  try {
    return await readUsage(accessToken, deps);
  } finally {
    lease.release();
  }
}

/** The account `accessToken` belongs to. */
export async function fetchClaudeProfile(
  accessToken: string,
  deps: ClaudeProfileDeps = {}
): Promise<ClaudeProfile> {
  const lease = acquireSigningLease();
  lease.add([accessToken]);
  try {
    return await readProfile(accessToken, deps);
  } finally {
    lease.release();
  }
}

/**
 * Claude's profile endpoint, called with a Claude login's access token. A
 * login itself is Claude Code's own (`claude auth login`); claudish reads it.
 *
 * Every call goes to a fixed Anthropic address (`claude-code-facts.ts`; a loopback
 * `CLAUDISH_TEST_UPSTREAM` excepted) and takes no URL. The token is on a signing
 * lease of the call's own, and no byte of an answer that failed reaches a message
 * or a log: an error body can quote the token.
 */

import { acquireSigningLease, containsExactValue } from "../redact.js";
import { resolveUpstreamUrl } from "../test-upstream.js";
import { printable } from "./accounts/types.js";
import { CLAUDE_OAUTH_PROFILE_URL } from "./claude-code-facts.js";

/** Whose token it is. */
export interface ClaudeProfile {
  accountUuid: string;
  /** The organization the token signs for: with the account, which login it is. */
  organizationUuid?: string;
  email?: string;
  plan?: string;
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

function isEmail(value: string): boolean {
  return (
    value.length <= MAX_EMAIL_LENGTH && printable(value) === value && value.split("@").length === 2
  );
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
  return {
    accountUuid,
    ...(organizationUuid === undefined ? {} : { organizationUuid }),
    ...(email === undefined ? {} : { email }),
    ...(plan === undefined ? {} : { plan }),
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

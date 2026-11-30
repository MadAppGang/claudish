/**
 * Claude's OAuth endpoints, called with a Claude login's token.
 *
 * Every call goes to a fixed Anthropic address (`claude-code-facts.ts`; a loopback
 * `CLAUDISH_TEST_UPSTREAM` excepted) and takes no URL. The token is on a signing
 * lease of the call's own, and no byte of an answer that failed reaches a message
 * or a log: an error body can quote the token.
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { log } from "../logger.js";
import { acquireSigningLease, containsExactValue } from "../redact.js";
import { resolveUpstreamUrl } from "../test-upstream.js";
import { printable } from "./accounts/types.js";
import {
  CLAUDE_LOGIN_REFRESH_LIFETIME_MS,
  CLAUDE_OAUTH_AUTHORIZE_URL,
  CLAUDE_OAUTH_CLIENT_ID,
  CLAUDE_OAUTH_PROFILE_URL,
  CLAUDE_OAUTH_TOKEN_URL,
  CLAUDE_SUBSCRIPTION_SCOPES,
  CLAUDE_SUBSCRIPTION_TYPES,
} from "./claude-code-facts.js";

/** Whose token it is. */
export interface ClaudeProfile {
  accountUuid: string;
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
  return {
    accountUuid,
    ...(email === undefined ? {} : { email }),
    ...(plan === undefined ? {} : { plan }),
  };
}

async function readProfile(accessToken: string, deps: ClaudeProfileDeps): Promise<ClaudeProfile> {
  const { answer } = await readProfileAnswer(accessToken, deps);
  return profileOf(answer, accessToken);
}

/** The parsed answer of one profile read, and whether it carried Anthropic's request id. */
async function readProfileAnswer(
  accessToken: string,
  deps: ClaudeProfileDeps
): Promise<{ answer: unknown; requestId: boolean }> {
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
  return { answer, requestId: response.headers.has("request-id") };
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

// ---------------------------------------------------------------------------
// A Claude subscription login: PKCE in the browser, then the profile
// ---------------------------------------------------------------------------

/** The profile fields a login stores beside the account. */
export interface ClaudeLoginProfile extends ClaudeProfile {
  /** `organization.organization_type` through {@link CLAUDE_SUBSCRIPTION_TYPES}; else null. */
  subscriptionType: string | null;
  rateLimitTier: string | null;
  organizationUuid?: string;
  /** The answer carried Anthropic's `request-id` header. */
  requestId: boolean;
}

const RATE_LIMIT_TIER = /^[\w .:+-]{1,64}$/;

function loginProfileOf(
  answer: unknown,
  requestId: boolean,
  accessToken: string
): ClaudeLoginProfile {
  const profile = profileOf(answer, accessToken);
  const organization = recordOf(recordOf(answer).organization);
  const clean = (value: unknown, pattern: RegExp): string | undefined =>
    typeof value === "string" && pattern.test(value) && !containsExactValue(value, [accessToken])
      ? value
      : undefined;
  const type = clean(organization.organization_type, PLAN);
  const organizationUuid = clean(organization.uuid, UUID);
  return {
    ...profile,
    subscriptionType: type !== undefined ? (CLAUDE_SUBSCRIPTION_TYPES[type] ?? null) : null,
    rateLimitTier: clean(organization.rate_limit_tier, RATE_LIMIT_TIER) ?? null,
    ...(organizationUuid === undefined ? {} : { organizationUuid }),
    requestId,
  };
}

/** The account and its plan fields, for a login. The token is on a lease of its own. */
export async function fetchClaudeLoginProfile(
  accessToken: string,
  deps: ClaudeProfileDeps = {}
): Promise<ClaudeLoginProfile> {
  const lease = acquireSigningLease();
  lease.add([accessToken]);
  try {
    const { answer, requestId } = await readProfileAnswer(accessToken, deps);
    return loginProfileOf(answer, requestId, accessToken);
  } finally {
    lease.release();
  }
}

/** The browser came back to the loopback listener. */
interface ClaudeLoginCallback {
  code: string;
  state: string;
}

export interface ClaudeLoginDeps {
  /** Shows the authorize page. Default: the platform's opener, with the URL printed. */
  openBrowser?: (url: string) => Promise<void>;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  /** How long the browser may take. Default 5 min. */
  timeoutMs?: number;
  print?: (line: string) => void;
}

/**
 * A finished login: `oauth` is the `claudeAiOauth` object Claude Code's own
 * login writes, every field of `CLAUDE_CODE_OAUTH_FIELDS` in its order.
 */
export interface ClaudeLoginResult {
  oauth: Record<string, unknown>;
  profile: ClaudeLoginProfile;
}

/** A login failed. Names the step and status, never a code, verifier, token or answer. */
export class ClaudeLoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeLoginError";
  }
}

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const EXCHANGE_TIMEOUT_MS = 30_000;

function authorizeUrl(challenge: string, state: string, redirectUri: string): string {
  const params = new URLSearchParams();
  params.append("code", "true");
  params.append("client_id", CLAUDE_OAUTH_CLIENT_ID);
  params.append("response_type", "code");
  params.append("redirect_uri", redirectUri);
  params.append("scope", CLAUDE_SUBSCRIPTION_SCOPES.join(" "));
  params.append("code_challenge", challenge);
  params.append("code_challenge_method", "S256");
  params.append("state", state);
  return `${CLAUDE_OAUTH_AUTHORIZE_URL}?${params.toString()}`;
}

async function platformOpener(url: string, print: (line: string) => void): Promise<void> {
  const command =
    process.platform === "darwin"
      ? "/usr/bin/open"
      : process.platform === "win32"
        ? "explorer"
        : "xdg-open";
  print(`Opening the browser for your Claude login. If it does not open, visit:\n${url}\n`);
  await new Promise<void>((resolve) => {
    execFile(command, [url], () => resolve());
  });
}

function page(title: string): string {
  return `<html><body><h1>${title}</h1><p>You can close this window and return to your terminal.</p></body></html>`;
}

function callbackRefusal(url: URL, state: string): string | null {
  if (url.searchParams.has("error")) return "The Claude login was refused in the browser.";
  if (url.searchParams.get("state") !== state) {
    return "The Claude login came back with another state; nothing was saved.";
  }
  if (!url.searchParams.get("code")) return "The Claude login came back with no code.";
  return null;
}

/**
 * Listen on a loopback port, show the authorize page, and resolve with the code
 * the browser brings back to `/callback`. A wrong `state` or an `error` ends the
 * login; nothing else does before the timeout.
 */
function awaitCallback(
  state: string,
  opts: { timeoutMs: number; open: (redirectUri: string) => Promise<void> }
): Promise<{ callback: ClaudeLoginCallback; redirectUri: string }> {
  return new Promise((resolve, reject) => {
    let redirectUri = "";
    const timer = setTimeout(
      () => finish(new ClaudeLoginError("The Claude login timed out; nothing was saved.")),
      opts.timeoutMs
    );
    const finish = (err?: Error, callback?: ClaudeLoginCallback) => {
      clearTimeout(timer);
      server.close();
      if (err) reject(err);
      else if (callback) resolve({ callback, redirectUri });
    };
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/callback") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      const refusal = callbackRefusal(url, state);
      if (refusal !== null) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end(page("Login failed"));
        finish(new ClaudeLoginError(refusal));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(page("Login complete"));
      finish(undefined, { code: url.searchParams.get("code") ?? "", state });
    });
    server.on("error", (err) =>
      finish(new ClaudeLoginError(`The login listener could not start: ${err.message}`))
    );
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        finish(new ClaudeLoginError("The login listener has no port."));
        return;
      }
      redirectUri = `http://localhost:${address.port}/callback`;
      log(`[ClaudeLogin] listening on port ${address.port}`);
      opts
        .open(redirectUri)
        .catch(() =>
          finish(new ClaudeLoginError("The browser could not be opened for the Claude login."))
        );
    });
  });
}

interface ExchangeAnswer {
  access: string;
  refresh: string;
  expiresIn: number;
  refreshExpiresIn?: number;
  scopes: string[];
  accountUuid?: string;
  organizationUuid?: string;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function exchangeAnswerOf(answer: unknown): ExchangeAnswer {
  const a = recordOf(answer);
  const access = optionalText(a.access_token);
  const refresh = optionalText(a.refresh_token);
  const expiresIn = finiteOrUndefined(a.expires_in);
  if (!access || !refresh || expiresIn === undefined) {
    throw new ClaudeLoginError(
      "The Claude token answer lacks access_token, refresh_token or expires_in; nothing was saved."
    );
  }
  const refreshExpiresIn = finiteOrUndefined(a.refresh_token_expires_in);
  const accountUuid = optionalText(recordOf(a.account).uuid);
  const organizationUuid = optionalText(recordOf(a.organization).uuid);
  return {
    access,
    refresh,
    expiresIn,
    ...(refreshExpiresIn === undefined ? {} : { refreshExpiresIn }),
    scopes: (optionalText(a.scope) ?? "").split(" ").filter(Boolean),
    ...(accountUuid && UUID.test(accountUuid) ? { accountUuid } : {}),
    ...(organizationUuid && UUID.test(organizationUuid) ? { organizationUuid } : {}),
  };
}

async function exchangeCode(
  body: Record<string, string>,
  deps: ClaudeLoginDeps
): Promise<ExchangeAnswer> {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  let response: Response;
  try {
    response = await doFetch(resolveUpstreamUrl(CLAUDE_OAUTH_TOKEN_URL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    throw new ClaudeLoginError(
      `The Claude token exchange got no answer (${CLAUDE_OAUTH_TOKEN_URL}); nothing was saved.`
    );
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new ClaudeLoginError(
      `The Claude token exchange answered HTTP ${response.status} (${CLAUDE_OAUTH_TOKEN_URL}); ` +
        "nothing was saved."
    );
  }
  let answer: unknown;
  try {
    answer = JSON.parse(await response.text());
  } catch {
    throw new ClaudeLoginError("The Claude token answer is not JSON; nothing was saved.");
  }
  return exchangeAnswerOf(answer);
}

/**
 * The stored login, in Claude Code's field order. A null `subscriptionType`
 * goes without its companions; `clientId` is absent for Claude Code's client.
 */
function oauthOf(
  tokens: ExchangeAnswer,
  profile: ClaudeLoginProfile,
  now: number
): Record<string, unknown> {
  const organizationUuid = profile.organizationUuid ?? tokens.organizationUuid;
  return {
    accessToken: tokens.access,
    refreshToken: tokens.refresh,
    expiresAt: now + tokens.expiresIn * 1000,
    refreshTokenExpiresAt:
      tokens.refreshExpiresIn === undefined
        ? now + CLAUDE_LOGIN_REFRESH_LIFETIME_MS
        : now + tokens.refreshExpiresIn * 1000,
    scopes: tokens.scopes,
    subscriptionType: profile.subscriptionType,
    ...(profile.subscriptionType === null
      ? {}
      : { subscriptionTypeSource: profile.requestId ? "sign_in" : "profile" }),
    rateLimitTier: profile.rateLimitTier,
    accountUuid: profile.accountUuid,
    ...(organizationUuid === undefined ? {} : { organizationUuid }),
  };
}

/**
 * A Claude subscription login: S256 PKCE with a `state`, a loopback listener on
 * `http://localhost:<port>/callback`, the JSON code exchange, then the profile
 * read. The code, verifier and both tokens are on one signing lease until the
 * login returns. Persistence is the caller's.
 */
export async function runClaudeLogin(deps: ClaudeLoginDeps = {}): Promise<ClaudeLoginResult> {
  const print = deps.print ?? console.log;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(32).toString("base64url");
  const open = deps.openBrowser ?? ((url: string) => platformOpener(url, print));
  const lease = acquireSigningLease();
  lease.add([verifier]);
  try {
    const { callback, redirectUri } = await awaitCallback(state, {
      timeoutMs: deps.timeoutMs ?? LOGIN_TIMEOUT_MS,
      open: (uri) => open(authorizeUrl(challenge, state, uri)),
    });
    lease.add([callback.code]);
    const tokens = await exchangeCode(
      {
        grant_type: "authorization_code",
        code: callback.code,
        redirect_uri: redirectUri,
        client_id: CLAUDE_OAUTH_CLIENT_ID,
        code_verifier: verifier,
        state,
      },
      deps
    );
    lease.add([tokens.access, tokens.refresh]);
    const now = (deps.now ?? Date.now)();
    let profile: ClaudeLoginProfile;
    try {
      profile = await fetchClaudeLoginProfile(tokens.access, deps);
    } catch (err) {
      throw new ClaudeLoginError(
        `${err instanceof Error ? err.message : String(err)}; nothing was saved.`
      );
    }
    return { oauth: oauthOf(tokens, profile, now), profile };
  } finally {
    lease.release();
  }
}

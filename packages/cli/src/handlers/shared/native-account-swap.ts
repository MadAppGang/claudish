/**
 * The Claude account pool on the native path: which account signs a request, the
 * one retry on another account, and what each response reports. The only place the
 * native path calls the pool.
 *
 * A request takes part only when its launch set a pool scope, it goes out with a
 * Claude login bearer, and that bearer is ATTRIBUTED: known to belong to the one
 * account Claude Code holds in the scope's item. Every other request is forwarded
 * exactly as it would be with no pool: not swapped, reported, retried or counted.
 *
 * The inbound bearer itself is on no object here, only its fingerprint. It is read
 * from the request again when a retry goes out on it, and for the one profile read
 * that attributes a bearer nothing knows yet.
 */

import type { Context } from "hono";
import {
  type FollowTrigger,
  followTriggerDecision,
  followWindowFrom,
  itemBindingKey,
} from "../../auth/accounts/claude-follow-trigger.js";
import { reportAccountOutcome } from "../../auth/accounts/outcomes.js";
import { type InboundFor, type NativeLease, getAccountPool } from "../../auth/accounts/pool.js";
import { OwnershipNotPersistedError } from "../../auth/accounts/state-store.js";
import { launchOwnsSwitching } from "../../auth/accounts/switcher-launch.js";
import { fingerprintOf } from "../../auth/accounts/token-store.js";
import { type AccountsError, isAccountsError } from "../../auth/accounts/types.js";
import { anthropicOutcome } from "../../auth/accounts/usage/anthropic.js";
import type { ItemBinding } from "../../auth/claude-code-facts.js";
import { ClaudeProfileError, fetchClaudeProfile } from "../../auth/claude-oauth.js";
import { log } from "../../logger.js";
import {
  CLAUDE_LOGIN_BEARER,
  type ForwardRequest,
  inboundAuthHeaders,
} from "./anthropic-forward.js";
import {
  addSigningSecrets,
  credentialValuesFromRequest,
  readCallVar,
  writeCallVar,
} from "./call-context.js";

/** A launch whose native requests may be signed by the pool. */
export interface NativePoolScope {
  /** Claude Code's login item on this launch; null = not one certain item, so nothing is pooled. */
  item: ItemBinding | null;
  /** Whether a request of this launch may start automatic follow (an interactive launch). */
  follow: boolean;
}

/** One pooled send: what signed it, and what a retry needs. */
export interface NativeAccountUse {
  lease: NativeLease;
  inboundFor: InboundFor;
  arm: "oauth";
  /** The launch's follow permission, decided at launch (`NativePoolScope.follow`). */
  follow: boolean;
}

export type NativeSelection =
  | { kind: "none" }
  | { kind: "use"; use: NativeAccountUse }
  | { kind: "failed"; error: AccountsError };

const POOL_SCOPE_KEY = "claudishNativePoolScope" as const;

const NONE: NativeSelection = { kind: "none" };

/** Set the pool scope of the request on `c`. */
export function setNativePoolScope(c: Context, scope: NativePoolScope): void {
  writeCallVar(c, POOL_SCOPE_KEY, scope);
}

function pool() {
  return getAccountPool("native-anthropic");
}

/** The Claude login bearer `forward` goes out with, or null. */
function loginBearerOf(forward: ForwardRequest): string | null {
  const { authorization } = forward.headers;
  if (!authorization || forward.headers["x-api-key"] !== undefined) return null;
  return CLAUDE_LOGIN_BEARER.test(authorization) ? authorization.replace(/^Bearer\s+/i, "") : null;
}

/** Sign `forward` with the lease. A store bearer is on the request's signing lease first. */
function applyLease(c: Context, forward: ForwardRequest, lease: NativeLease): void {
  if (lease.source === "store") {
    const authorization = `Bearer ${lease.accessToken}`;
    addSigningSecrets(c, credentialValuesFromRequest({ authorization }));
    forward.headers.authorization = authorization;
    return;
  }
  const inbound = inboundAuthHeaders(c.req.raw.headers).authorization;
  if (inbound) forward.headers.authorization = inbound;
}

/** The request's bearer and item, when the launch set a pool scope and it carries a Claude login. */
function inboundOf(c: Context, forward: ForwardRequest): InboundFor | null {
  const item = readCallVar<NativePoolScope>(c, POOL_SCOPE_KEY)?.item;
  if (!item) return null;
  const bearer = loginBearerOf(forward);
  if (bearer === null) return null;
  return { item, inboundFingerprint: fingerprintOf(bearer) };
}

/**
 * Is this bearer held back by the follow window: bound to the account Claude
 * Code's login is being moved away from? Such a request goes out as it came,
 * never on another account's stored token. Never throws.
 */
function heldByFollowWindow(inboundFor: InboundFor): boolean {
  try {
    const state = pool().followState();
    if (!state) return false;
    const from = followWindowFrom(state, itemBindingKey(inboundFor.item), Date.now());
    return from !== null && pool().boundAccountOf(inboundFor) === from;
  } catch {
    return false;
  }
}

/**
 * Should H's quota rejection to this request be answered with the transient
 * 429? True inside the follow window for a bearer bound to H: Claude Code then
 * retries, and the retry goes out on the login it holds by then.
 */
export function followWindowRetry(c: Context, forward: ForwardRequest): boolean {
  const inboundFor = inboundOf(c, forward);
  return inboundFor !== null && heldByFollowWindow(inboundFor);
}

/**
 * Start automatic follow when a request signed with claudish's stored token
 * for T was served while the account Claude Code holds is spent: exhausted,
 * or at its own maximum (`heldSpent`). Never
 * waits, never throws: the child is the trigger's to watch.
 */
export function followClaudeCodeLogin(
  use: NativeAccountUse,
  response: { status: number; headers: Headers },
  trigger: FollowTrigger
): void {
  try {
    if (!use.follow || use.lease.source !== "store") return;
    const held = pool().attributeInbound(use.inboundFor);
    if (!held) return;
    const facts = pool().nativeFollowFacts(held);
    if (!facts) return;
    const fire = followTriggerDecision({
      now: Date.now(),
      // A unified quota rejection, a per-minute 429 and a 401 all say T did not serve.
      rejected: response.status === 401 || response.status === 429,
      storeLease: true,
      held: {
        id: held.id,
        ...(facts.heldExhaustedUntil !== undefined
          ? { exhaustedUntil: facts.heldExhaustedUntil }
          : {}),
        usage: facts.heldUsage,
        ...(facts.heldMaxUsageByWindow ? { maxUsageByWindow: facts.heldMaxUsageByWindow } : {}),
      },
      to: use.lease.account.id,
      toUsage: facts.usageOf(use.lease.account.id),
      setting: facts.setting,
      accounts: facts.accounts,
      state: facts.state,
      shared: facts.shared,
      priority: facts.priority,
    });
    if (!fire) return;
    // One switcher for every session: a launch that does not own it never switches.
    if (!launchOwnsSwitching()) {
      log(
        "[accounts] native-anthropic: follow not started: this launch does not hold the switching " +
          "(another session holds it, or its lease could not be written)"
      );
      return;
    }
    trigger.fire({
      to: use.lease.account.id,
      from: held.id,
      item: itemBindingKey(use.inboundFor.item),
    });
  } catch (err) {
    log(`[accounts] native-anthropic: follow not started: ${bindFailureText(err)}`);
  }
}

/**
 * Choose the account for one request and sign `forward` with it. `none` leaves
 * `forward` untouched. A throw that is not an accounts error propagates.
 */
export async function selectNativeAccount(
  c: Context,
  forward: ForwardRequest
): Promise<NativeSelection> {
  const inboundFor = inboundOf(c, forward);
  if (!inboundFor) return NONE;
  if (!pool().attributeInbound(inboundFor)) return NONE;
  if (heldByFollowWindow(inboundFor)) return NONE;
  let lease: NativeLease;
  try {
    lease = await pool().acquire({
      inboundFor,
      selectionContext: pool().createSelectionContext(),
    });
  } catch (error) {
    if (!isAccountsError(error)) throw error;
    // What attributed the bearer may have gone while the pool was asked.
    return pool().attributeInbound(inboundFor) ? { kind: "failed", error } : NONE;
  }
  if (!pool().attributeInbound(inboundFor)) return NONE;
  if (!pool().nativeLeaseHeld(lease)) {
    log(
      `[accounts] native-anthropic: ${lease.account.label} changed owner while it was selected; ` +
        "the request goes out on Claude Code's own login"
    );
    return NONE;
  }
  applyLease(c, forward, lease);
  const follow = readCallVar<NativePoolScope>(c, POOL_SCOPE_KEY)?.follow === true;
  // A launch that may switch offers itself as the one switcher early, not at its first limit.
  if (follow) launchOwnsSwitching();
  return { kind: "use", use: { lease, inboundFor, arm: "oauth", follow } };
}

/**
 * Choose another account after `use`'s was rejected, and sign `forward` with
 * it. The retry takes part on the first send's conditions: a readable account
 * list and a bearer still attributed, before and after the choice, and a store
 * lease still held. `none`: there is no second send, `forward` is untouched,
 * and the first rejection is the answer.
 */
export async function retryNativeAccount(
  c: Context,
  forward: ForwardRequest,
  use: NativeAccountUse
): Promise<NativeSelection> {
  const { inboundFor } = use;
  if (!pool().attributeInbound(inboundFor) || heldByFollowWindow(inboundFor)) return NONE;
  let lease: NativeLease;
  try {
    lease = await pool().acquire({
      exclude: [use.lease.account],
      inboundFor,
      selectionContext: use.lease.selectionContext,
    });
  } catch (error) {
    if (!isAccountsError(error)) throw error;
    return pool().attributeInbound(inboundFor) ? { kind: "failed", error } : NONE;
  }
  if (!pool().attributeInbound(inboundFor) || !pool().nativeLeaseHeld(lease)) return NONE;
  applyLease(c, forward, lease);
  return { kind: "use", use: { lease, inboundFor, arm: "oauth", follow: use.follow } };
}

/** The error a further acquire would raise after the retry was rejected too, or null. */
export function nativeCapacityError(use: NativeAccountUse): AccountsError | null {
  try {
    return pool().errorIfNoEligible({
      inboundFor: use.inboundFor,
      selectionContext: use.lease.selectionContext,
    });
  } catch (error) {
    if (!isAccountsError(error)) throw error;
    return error;
  }
}

/**
 * Report what a response says about the account that signed it. Never throws. A 401
 * to the inbound bearer is Claude Code's to handle and says nothing here.
 */
export async function reportNativeResponse(
  use: NativeAccountUse,
  status: number,
  headers: Headers,
  ctx: { requestId: string; observedAt: number }
): Promise<void> {
  const { lease } = use;
  if (status === 401 && lease.source === "inbound") return;
  await reportAccountOutcome(
    {
      requestId: ctx.requestId,
      account: lease.account,
      outcome: anthropicOutcome(status, headers, ctx.observedAt),
      observedAt: ctx.observedAt,
      reason: lease.reason,
      leaseSource: lease.source,
    },
    new Map(),
    pool()
  );
}

/** A failure of ours to word; any other error could quote what it was given. */
function bindFailureText(err: unknown): string {
  if (err instanceof ClaudeProfileError || err instanceof OwnershipNotPersistedError) {
    return err.message;
  }
  return err instanceof Error ? err.name : "unknown error";
}

/**
 * Find out which account an unattributed bearer belongs to, once per bearer, by one
 * profile read with that bearer. Runs beside the request and never throws.
 */
export async function bindInboundBearer(
  c: Context,
  forward: ForwardRequest,
  status: number
): Promise<void> {
  try {
    const item = readCallVar<NativePoolScope>(c, POOL_SCOPE_KEY)?.item;
    if (!item || status === 401) return;
    const bearer = loginBearerOf(forward);
    if (bearer === null) return;
    const accounts = pool();
    const inboundFor: InboundFor = { item, inboundFingerprint: fingerprintOf(bearer) };
    if (!accounts.beginInboundBind(inboundFor)) return;
    let bound = false;
    try {
      const { accountUuid, organizationUuid } = await fetchClaudeProfile(bearer);
      const result = await accounts.bindInbound(inboundFor, {
        accountUuid,
        ...(organizationUuid ? { organizationUuid } : {}),
      });
      bound = true;
      log(
        result.kind === "bound"
          ? `[accounts] native-anthropic: Claude Code's login is ${result.account.label}`
          : "[accounts] native-anthropic: Claude Code's login is not the account claudish has for " +
              "it, so its requests are not pooled; run `claudish add claude --from-claude-code`"
      );
    } catch (err) {
      log(`[accounts] native-anthropic: login not attributed: ${bindFailureText(err)}`);
    } finally {
      accounts.endInboundBind(inboundFor, bound);
    }
  } catch (err) {
    log(`[accounts] native-anthropic: login not attributed: ${bindFailureText(err)}`);
  }
}

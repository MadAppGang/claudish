/**
 * Automatic follow: when the account Claude Code holds (H) is exhausted and a
 * request was served by another Claude account claudish holds (T), Claude
 * Code's login is switched to T, unattended.
 *
 * The proxy never writes Claude Code's item. It starts one child,
 * `claudish switch claude --id <T> --if-exhausted <H> --item <key>`, which
 * runs here: every condition is checked with forced reads, a claim in
 * `state.json` lets one process through, the conditions are checked again
 * under both accounts' gates, and the switch runs with no confirmation. Its
 * outcome is recorded as `lastFollow`; an unknown one suspends the follow
 * until `claudish switch claude --resume` settles it.
 */

import { createHash, randomBytes } from "node:crypto";
import { log } from "../../logger.js";
import { type ClaudeCodeItemGrant, writerRunning } from "../claude-code-credentials.js";
import type { ItemBinding } from "../claude-code-facts.js";
import {
  ClaudeHandoff,
  type ClaudeHandoffDeps,
  ClaudeHandoffError,
  ClaudeHandoffSkipped,
} from "./claude-handoff.js";
import { claudeOwnership, sameItemBinding } from "./claude-ownership.js";
import { withRawConfigTransaction } from "./config-lock.js";
import { isUsageOverThreshold } from "./policy.js";
import {
  type FollowClaim,
  FollowConflictError,
  type FollowOutcome,
  type FollowState,
  type StateStore,
  getStateStore,
} from "./state-store.js";
import type { AccountRef, SubscriptionAccountsEntry } from "./types.js";

const PROVIDER = "native-anthropic";

/** A claim this old may be replaced, whoever made it. */
export const FOLLOW_CLAIM_MS = 60_000;
/** At most one follow in this long. */
export const FOLLOW_SPACING_MS = 60_000;

const RESUME = "claudish switch claude --resume";

/** The `--item` value naming one Claude Code login item: a hash of its binding. */
export function itemBindingKey(binding: ItemBinding): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        binding.backend,
        binding.service,
        binding.keychainAccount,
        binding.configDir,
        binding.keychainFile ?? "",
      ])
    )
    .digest("hex")
    .slice(0, 16);
}

// ---------------------------------------------------------------------------
// The decision: pure
// ---------------------------------------------------------------------------

export interface FollowTargetFacts {
  id: string;
  holder: "claudish" | "claude-code" | "unknown";
  enabled: boolean;
  needsReauth: boolean;
  exhaustedUntil?: number;
  overThreshold: boolean;
}

/** Everything a follow is decided on, read with forced reads. */
export interface FollowFacts {
  now: number;
  follow: "on" | "off" | undefined;
  /** Configured Claude accounts. */
  accounts: number;
  noticeAccepted: boolean;
  /** The `--item` asked for, and the key of the item this process's grant reaches. */
  item: { expected: string; actual: string };
  state: FollowState & { readable: boolean; handoffOpen: boolean };
  /** H, as the proxy named it. */
  from: string;
  /** The one account Claude Code holds in the item; null when none or several. */
  held: { id: string; exhaustedUntil?: number } | null;
  target: FollowTargetFacts | null;
  /** The claim on disk belongs to a process that still runs, and is not this one's. */
  claimLive: boolean;
}

export type FollowDecision = { kind: "follow" } | { kind: "skip"; reason: string };

function skip(reason: string): FollowDecision {
  return { kind: "skip", reason };
}

/** Is automatic follow on for this many accounts with this setting? */
export function followEnabled(follow: "on" | "off" | undefined, accounts: number): boolean {
  return follow !== "off" && accounts >= 2;
}

/** Why the setting, the notice, the item or the state stop a follow; null when none does. */
function settingReason(f: FollowFacts): string | null {
  if (f.follow === "off") return "automatic follow is off";
  if (f.accounts < 2) return "fewer than two Claude accounts are configured";
  if (!f.noticeAccepted) return "the owned-accounts notice is not accepted";
  if (f.item.expected !== f.item.actual) return "another Claude Code login item";
  if (!f.state.readable) return "claudish's account state could not be read";
  if (f.state.followSuspended) return `automatic follow is suspended until \`${RESUME}\``;
  if (f.state.handoffOpen) return "a switch of Claude Code's login is open";
  return null;
}

/** Why H or T stop a follow; null when neither does. */
function accountReason(f: FollowFacts): string | null {
  const { held, target: t, now } = f;
  if (!held || held.id !== f.from) return `${f.from} is not the account Claude Code holds`;
  if (held.exhaustedUntil === undefined || held.exhaustedUntil <= now) {
    return `${f.from} is not exhausted`;
  }
  if (!t) return "no Claude account has that id";
  if (t.id === held.id) return `${t.id} is already the account Claude Code holds`;
  if (t.holder !== "claudish") return `${t.id} is not an account claudish holds`;
  if (!t.enabled) return `${t.id} is disabled`;
  if (t.needsReauth) return `${t.id} needs a login`;
  if (t.exhaustedUntil !== undefined && t.exhaustedUntil > now) return `${t.id} is exhausted`;
  if (t.overThreshold) return `${t.id} is over its switch threshold`;
  return null;
}

/** Why another follow, finished or running, stops this one; null when none does. */
function spacingReason(f: FollowFacts): string | null {
  const last = f.state.lastFollow;
  if (last && f.now - last.at < FOLLOW_SPACING_MS) {
    return "Claude Code's login followed less than 60 s ago";
  }
  const claim = f.state.follow;
  if (claim && f.claimLive && f.now - claim.startedAt < FOLLOW_CLAIM_MS) {
    return "another follow is running";
  }
  return null;
}

export function followDecision(f: FollowFacts): FollowDecision {
  const reason = settingReason(f) ?? accountReason(f) ?? spacingReason(f);
  return reason === null ? { kind: "follow" } : skip(reason);
}

// ---------------------------------------------------------------------------
// Reading the facts
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function entryOf(configPath: string): SubscriptionAccountsEntry {
  return withRawConfigTransaction(configPath, (raw) => {
    const block = isRecord(raw.subscriptionAccounts) ? raw.subscriptionAccounts : {};
    const entry = block[PROVIDER];
    return {
      config: raw,
      result:
        isRecord(entry) && Array.isArray(entry.accounts)
          ? (entry as unknown as SubscriptionAccountsEntry)
          : { generation: 0, accounts: [] },
    };
  });
}

function refOf(row: SubscriptionAccountsEntry["accounts"][number]): AccountRef {
  return { provider: PROVIDER, id: row.id, label: row.label };
}

/** Is the claim's process still running? A claim of this process is never live. */
export function claimLive(
  grant: ClaudeCodeItemGrant,
  claim: FollowClaim | undefined,
  ownClaimId?: string
): boolean {
  if (!claim || claim.id === ownClaimId) return false;
  return writerRunning(grant, { pid: claim.pid, started: claim.lstart });
}

function heldFacts(id: string, exhaustedUntil: number | undefined): FollowFacts["held"] {
  return exhaustedUntil === undefined ? { id } : { id, exhaustedUntil };
}

export interface FollowRequest {
  grant: ClaudeCodeItemGrant;
  from: string;
  to: string;
  item: string;
}

/** The facts as they are now: the account list, the state file and the item, all forced. */
export function readFollowFacts(
  request: FollowRequest,
  deps: { configPath: () => string; state: StateStore; now: () => number },
  ownClaimId?: string
): FollowFacts {
  const now = deps.now();
  const entry = entryOf(deps.configPath());
  const rows = entry.accounts;
  const binding = request.grant.binding;
  const snapshot = deps.state.ownershipSnapshot({ force: true });
  const accounts = deps.state.read(true).state.providers[PROVIDER]?.accounts ?? {};
  const followed = deps.state.followSnapshot({ force: true });
  const held = rows.filter((row) => {
    const holder = claudeOwnership(snapshot, refOf(row));
    return holder.kind === "claude-code" && sameItemBinding(holder.item, binding);
  });
  const heldRow = held.length === 1 ? held[0] : undefined;
  const targetRow = rows.find((row) => row.id === request.to);
  const targetState = targetRow ? accounts[targetRow.id] : undefined;
  const { readable: followReadable, ...followState } = followed;
  return {
    now,
    follow: entry.follow,
    accounts: rows.length,
    noticeAccepted: entry.noticeAcceptedAt !== undefined,
    item: { expected: request.item, actual: itemBindingKey(binding) },
    state: {
      readable: snapshot.readable && followReadable,
      handoffOpen: snapshot.handoff !== undefined,
      ...followState,
    },
    from: request.from,
    held: heldRow ? heldFacts(heldRow.id, accounts[heldRow.id]?.exhaustedUntil) : null,
    target: targetRow
      ? {
          id: targetRow.id,
          holder: claudeOwnership(snapshot, refOf(targetRow)).kind,
          enabled: targetRow.enabled !== false,
          needsReauth: targetState?.needsReauth !== undefined,
          ...(targetState?.exhaustedUntil !== undefined
            ? { exhaustedUntil: targetState.exhaustedUntil }
            : {}),
          overThreshold: isUsageOverThreshold(targetState?.usage, now, {
            ...(entry.switchAt !== undefined ? { switchAt: entry.switchAt } : {}),
            ...(entry.switchAtByWindow ? { switchAtByWindow: entry.switchAtByWindow } : {}),
          }),
        }
      : null,
    claimLive: claimLive(request.grant, followed.follow, ownClaimId),
  };
}

// ---------------------------------------------------------------------------
// The child: `switch claude --if-exhausted`
// ---------------------------------------------------------------------------

export interface FollowResult {
  outcome: FollowOutcome;
  from: string;
  to: string;
  reason?: string;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Take the claim: refused when a live claim, a suspension or a recent follow is on disk. */
async function takeClaim(
  state: StateStore,
  grant: ClaudeCodeItemGrant,
  claim: FollowClaim
): Promise<void> {
  await state.commitFollow((current) => {
    if (current.followSuspended) {
      throw new FollowConflictError(`automatic follow is suspended until \`${RESUME}\``);
    }
    if (current.lastFollow && claim.startedAt - current.lastFollow.at < FOLLOW_SPACING_MS) {
      throw new FollowConflictError("Claude Code's login followed less than 60 s ago");
    }
    const other = current.follow;
    if (
      other &&
      claim.startedAt - other.startedAt < FOLLOW_CLAIM_MS &&
      claimLive(grant, other, claim.id)
    ) {
      throw new FollowConflictError("another follow is running");
    }
    return { ...current, follow: claim };
  });
}

/** Release the claim and record the outcome; an unknown outcome suspends the follow. */
async function settleClaim(
  state: StateStore,
  claim: FollowClaim,
  result: FollowResult,
  now: () => number
): Promise<void> {
  try {
    await state.commitFollow((current) => {
      const { follow, ...rest } = current;
      const at = now();
      return {
        ...rest,
        ...(follow && follow.id !== claim.id ? { follow } : {}),
        lastFollow: {
          at,
          from: result.from,
          to: result.to,
          outcome: result.outcome,
          ...(result.reason ? { reason: result.reason } : {}),
        },
        ...(result.outcome === "unknown"
          ? { followSuspended: current.followSuspended ?? { at, reason: result.reason ?? "" } }
          : {}),
      };
    });
  } catch (err) {
    log(`[accounts] native-anthropic: the follow's outcome was not recorded: ${errorText(err)}`);
  }
}

/**
 * A switch's outcome is unknown: no automatic follow until `--resume` settles
 * it. An earlier suspension is kept. Never throws; a failure is logged.
 */
export async function suspendFollow(state: StateStore, reason: string, at: number): Promise<void> {
  try {
    await state.commitFollow((current) => ({
      ...current,
      followSuspended: current.followSuspended ?? { at, reason },
    }));
  } catch (err) {
    log(`[accounts] native-anthropic: the follow could not be suspended: ${errorText(err)}`);
  }
}

/** `--resume` settled: the suspension is cleared. Returns whether there was one. */
export async function clearFollowSuspension(state: StateStore): Promise<boolean> {
  let had = false;
  await state.commitFollow((current) => {
    const { followSuspended, ...rest } = current;
    had = followSuspended !== undefined;
    return rest;
  });
  return had;
}

/**
 * Run one follow H -> T. Never asks: a condition that does not hold is
 * `skipped`. Throws nothing a caller must handle; every end is a result.
 */
export async function runClaudeFollow(
  request: FollowRequest,
  deps: ClaudeHandoffDeps & { pid?: number }
): Promise<FollowResult> {
  const state = deps.state ?? getStateStore();
  const now = deps.now ?? Date.now;
  const base = { from: request.from, to: request.to };
  const done = (outcome: FollowOutcome, reason?: string): FollowResult => {
    const result = { outcome, ...base, ...(reason ? { reason } : {}) };
    log(
      `[accounts] native-anthropic: follow ${request.from} -> ${request.to}: ${outcome}` +
        (reason ? ` (${reason})` : "")
    );
    return result;
  };
  if (request.grant.mode !== "write")
    return done("refused", "Claude Code's login can only be read here");
  const readDeps = { configPath: deps.configPath, state, now };

  let decision: FollowDecision;
  try {
    decision = followDecision(readFollowFacts(request, readDeps));
  } catch (err) {
    return done("refused", errorText(err));
  }
  if (decision.kind === "skip") return done("skipped", decision.reason);

  const pid = deps.pid ?? process.pid;
  const claim: FollowClaim = {
    id: randomBytes(8).toString("hex"),
    ...base,
    item: request.item,
    pid,
    lstart: request.grant.deps.processStart(pid) ?? "",
    startedAt: now(),
  };
  try {
    await takeClaim(state, request.grant, claim);
  } catch (err) {
    if (err instanceof FollowConflictError) return done("skipped", err.message);
    return done("refused", errorText(err));
  }

  const recheck = () => {
    const facts = readFollowFacts(request, readDeps, claim.id);
    // The spacing was checked when the claim was taken; the claim is this follow's own.
    const { lastFollow: _checked, ...followState } = facts.state;
    const again = followDecision({ ...facts, state: followState });
    return again.kind === "skip" ? again.reason : null;
  };
  let ended: { outcome: FollowOutcome; reason?: string };
  try {
    const handoff = new ClaudeHandoff(request.grant, {
      ...deps,
      state,
      confirm: async () => false,
    });
    await handoff.run({ id: request.to, yes: true, recheck });
    ended = { outcome: "switched" };
  } catch (err) {
    ended = outcomeOf(err);
  }
  const result = done(ended.outcome, ended.reason);
  await settleClaim(state, claim, result, now);
  return result;
}

/** The outcome a switch's error stands for. */
function outcomeOf(err: unknown): { outcome: FollowOutcome; reason: string } {
  if (err instanceof ClaudeHandoffSkipped) return { outcome: "skipped", reason: err.reason };
  if (err instanceof ClaudeHandoffError && err.exitCode === 3) {
    return { outcome: "unknown", reason: err.message };
  }
  return { outcome: "refused", reason: errorText(err) };
}

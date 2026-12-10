/**
 * Automatic follow: when the account Claude Code holds (H) is spent (exhausted,
 * or at its switch-at, its own or the pool's: `heldSpent`) and a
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

import { randomBytes } from "node:crypto";
import { log } from "../../logger.js";
import { redactSecrets } from "../../redact.js";
import { type ClaudeCodeItemGrant, writerRunning } from "../claude-code-credentials.js";
import {
  FOLLOW_CLAIM_MS,
  FOLLOW_SPACING_MS,
  type SpentCause,
  type SpentFacts,
  type Thresholds,
  followEnabled,
  heldSpent,
  heldSpentCause,
  itemBindingKey,
  ranksBefore,
} from "./claude-follow-trigger.js";
import {
  ClaudeConfigBehindItemError,
  ClaudeHandoff,
  type ClaudeHandoffDeps,
  ClaudeHandoffError,
  ClaudeHandoffSkipped,
} from "./claude-handoff.js";
import { claudeOwnership, sameItemBinding } from "./claude-ownership.js";
import { withRawConfigTransaction } from "./config-lock.js";
import { printableReason } from "./follow-setting.js";
import { readExpectedNext } from "./forecast-expectation.js";
import { recordSwitchOutcome, recordSwitchRefused } from "./forecast-history-record.js";
import { pickHolds } from "./manual-pick.js";
import {
  type AccountCandidate,
  type AllowanceRank,
  type SelectOptions,
  isUsageOverThreshold,
  selectAccount,
} from "./policy.js";
import type { AccountDescription } from "./pool.js";
import { readMeasuredPriority, resolvePriority } from "./priority.js";
import {
  FOLLOW_REFUSALS_MAX,
  type FollowClaim,
  FollowConflictError,
  type FollowOutcome,
  type FollowRefusal,
  type FollowRefusalKind,
  type FollowState,
  type LastFollow,
  type StateStore,
  getStateStore,
} from "./state-store.js";
import { type ProcessIdentity, otherSwitcher, realProcessIdentity } from "./switcher.js";
import {
  type AccountRef,
  DEFAULT_SWITCH_AT,
  type SubscriptionAccountsEntry,
  type UsageSnapshot,
} from "./types.js";

const PROVIDER = "native-anthropic";

const RESUME = "claudish switch claude --resume";

export { followEnabled, heldSpent, heldSpentCause, itemBindingKey, printableReason };
export type { SpentCause, SpentFacts, Thresholds };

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
  /** T's latest usage reading: its weekly refill places it in the switching order. */
  usage?: UsageSnapshot | null;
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
  /** The one account Claude Code holds in the item, with the pool's switch-at; null when none or several. */
  held: ({ id: string } & SpentFacts & Thresholds) | null;
  target: FollowTargetFacts | null;
  /** The claim on disk belongs to a process that still runs, and is not this one's. */
  claimLive: boolean;
  /**
   * The priority order (pinned, else measured): a target before H in it may take over while H
   * still serves, priority fill's one preemption. Absent: only a spent H is left.
   */
  priority?: readonly string[];
}

export type FollowDecision = { kind: "follow" } | { kind: "skip"; reason: string };

function skip(reason: string): FollowDecision {
  return { kind: "skip", reason };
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

/**
 * Why T may not be the account a follow moves Claude Code's login to; null
 * when it may. `overThreshold` already reads T's own maximum, so a T at its
 * own maximum is over its switch threshold.
 */
export function targetReason(t: FollowTargetFacts, heldId: string, now: number): string | null {
  if (t.id === heldId) return `${t.id} is already the account Claude Code holds`;
  if (t.holder !== "claudish") return `${t.id} is not an account claudish holds`;
  if (!t.enabled) return `${t.id} is disabled`;
  if (t.needsReauth) return `${t.id} needs a login`;
  if (t.exhaustedUntil !== undefined && t.exhaustedUntil > now) return `${t.id} is exhausted`;
  if (t.overThreshold) return `${t.id} is over its switch threshold`;
  return null;
}

/** Why H or T stop a follow; null when neither does. */
function accountReason(f: FollowFacts): string | null {
  const { held, target: t, now } = f;
  if (!held || held.id !== f.from) return `${f.from} is not the account Claude Code holds`;
  if (!t) return "no Claude account has that id";
  const mayReturn =
    ranksBefore(
      f.priority,
      { id: t.id, ...(t.usage !== undefined ? { usage: t.usage } : {}) },
      { id: held.id, ...(held.usage !== undefined ? { usage: held.usage } : {}) },
      now
    ) && !pickHolds(f.state.manualPick, held.id);
  if (heldSpent(held, now) === null && !mayReturn) {
    return `${f.from} is neither exhausted nor at its maximum`;
  }
  return targetReason(t, held.id, now);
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
// The live switch view's step: pure
// ---------------------------------------------------------------------------

/** One Claude account as the live view weighs it as a place to switch to. */
export interface FollowCandidate extends SpentFacts {
  id: string;
  holder: "claudish" | "claude-code" | "unknown";
  enabled: boolean;
  needsReauth: boolean;
}

/** The pool row fields a follow candidate reads. */
export type FollowRow = Pick<AccountDescription, "ref" | "record" | "state" | "holder">;

/** What says whether a row is spent: its exhaustion, its reading and its own maximum. */
export function spentFactsOfRow(row: FollowRow): SpentFacts {
  return {
    ...(row.state.exhaustedUntil !== undefined ? { exhaustedUntil: row.state.exhaustedUntil } : {}),
    ...(row.state.usage ? { usage: row.state.usage } : {}),
    ...(row.record.maxUsageByWindow ? { maxUsageByWindow: row.record.maxUsageByWindow } : {}),
  };
}

/** The pool's rows, in config order, as {@link nextFollowTarget} reads them. */
export function followCandidatesOf(rows: readonly FollowRow[]): FollowCandidate[] {
  return rows.map((row) => ({
    id: row.ref.id,
    holder: row.holder?.kind ?? "unknown",
    enabled: row.record.enabled !== false,
    needsReauth: row.state.needsReauth !== undefined,
    ...spentFactsOfRow(row),
  }));
}

/**
 * Where the one switching rule moves when the held account is spent
 * (`selectAccount`, as the proxy and the simulator's `sticky` run it, with the
 * held account no longer a candidate): the highest account in the priority
 * order (`priority`, the pinned or measured order; config order without one)
 * under its switch-at. With `keepHeld`, the held account stays a candidate: the
 * answer is then where the rule wants Claude Code's login now, a higher account
 * whose short window refilled included. Null when none is usable: the follow
 * does not move (never the least full). Rows claudish does not hold, disabled rows, rows that need a login and
 * exhausted rows are blocked as selection blocks them; thresholds are
 * `thresholdFor`'s, each row's own maximum first, the default 99 % when none is
 * set. The screen shows it as "next" while the held account still serves
 * (`liveFollowStep` waits). `rankFor` gives the configured strategy's ranker
 * (`ebr`); its choice wins as it does in the proxy's selection.
 */
export function nextFollowTarget(
  rows: readonly FollowCandidate[],
  heldId: string | null,
  now: number,
  shared: Thresholds,
  priority?: readonly string[],
  active?: string | null,
  rankFor?: (options: SelectOptions) => AllowanceRank | undefined,
  keepHeld = false
): string | null {
  const candidates = rows.map(
    (row, order): AccountCandidate => ({
      ref: { provider: PROVIDER, id: row.id, label: row.id },
      order,
      enabled: row.enabled,
      usage: row.usage ?? null,
      usageFailed: false,
      // The pool's active account (state.json), sticky as the proxy keeps it.
      isActive: active !== undefined && active !== null && row.id === active,
      ...(row.exhaustedUntil !== undefined ? { exhaustedUntil: row.exhaustedUntil } : {}),
      ...(row.needsReauth
        ? { needsReauth: { since: now, attempts: 1, lastReason: "needs a new login" } }
        : {}),
      ...(row.holder === "claude-code" ? { heldByClaudeCode: true } : {}),
      ...(row.holder === "unknown" ? { ownershipUnknown: "not known" } : {}),
      ...(row.maxUsageByWindow ? { maxUsageByWindow: row.maxUsageByWindow } : {}),
      // Kept, the held account serves on Claude Code's own login.
      ...(keepHeld && row.id === heldId ? { servableByInbound: true } : {}),
    })
  );
  const options: SelectOptions = {
    now,
    switchAt: shared.switchAt ?? DEFAULT_SWITCH_AT,
    ...(shared.switchAtByWindow ? { switchAtByWindow: shared.switchAtByWindow } : {}),
    ...(priority ? { priority } : {}),
    ...(heldId !== null && !keepHeld
      ? { exclude: [{ provider: PROVIDER, id: heldId, label: heldId }] }
      : {}),
    stayWhenAllOver: true,
  };
  // `ebr` / `lookahead`: the strategy's choice, as the proxy's selection takes it; a declined
  // ranker leaves the sticky rule below.
  const rank = rankFor?.(options);
  const result = selectAccount(candidates, rank ? { ...options, rank } : options);
  if (rank && result.kind === "selected" && result.reverted === undefined) {
    return result.candidate.ref.id;
  }
  return result.kind === "selected" &&
    (result.reason === "first-under-threshold" || result.reason === "sticky")
    ? result.candidate.ref.id
    : null;
}

/** What the live view decides a switch on, read at each refresh. */
export interface LiveFollowFacts {
  now: number;
  setting: "on" | "off" | undefined;
  /** Configured Claude accounts. */
  accounts: number;
  /** A switch's outcome is unknown: `followSuspended` is on disk. */
  suspended: boolean;
  /** When the last follow, of any process, was recorded. */
  lastFollowAt?: number;
  /** The one account Claude Code holds in the item; null when none or several. */
  held: ({ id: string } & SpentFacts) | null;
  /** The pool's switch-at values as configured; H is spent at them too. */
  shared?: Thresholds;
  /** {@link nextFollowTarget}'s answer. */
  target: string | null;
  /**
   * {@link nextFollowTarget} with the held account kept a candidate: where the rule wants the
   * login now. Another account than the held one while the held one still serves is a return
   * to a higher account. Absent: no return is considered.
   */
  wanted?: string | null;
  /** The account the user chose by hand (`state.json` `manualPick`); absent or null: none. */
  manualPick?: string | null;
}

export type LiveFollowStep =
  | {
      kind: "switch";
      from: string;
      to: string;
      /** `return`: the held account still serves, and a higher one in the priority order can. */
      why: SpentCause["why"] | "return";
      window?: SpentCause["window"];
    }
  | { kind: "wait"; reason: string };

/**
 * Switch now? Only with follow on, no suspension, no follow in the last
 * {@link FOLLOW_SPACING_MS}, one account held, that account spent
 * ({@link heldSpentCause}, at its own value or the pool's `shared` one) and a
 * target other than it.
 */
export function liveFollowStep(f: LiveFollowFacts): LiveFollowStep {
  const wait = (reason: string): LiveFollowStep => ({ kind: "wait", reason });
  if (f.setting === "off") return wait("automatic follow is off");
  if (!followEnabled(f.setting, f.accounts)) {
    return wait("fewer than two Claude accounts are configured");
  }
  if (f.suspended) return wait(`automatic follow is suspended until \`${RESUME}\``);
  if (f.lastFollowAt !== undefined && f.now - f.lastFollowAt < FOLLOW_SPACING_MS) {
    return wait("Claude Code's login followed less than 60 s ago");
  }
  if (!f.held) return wait("Claude Code holds no one claudish account");
  const cause = heldSpentCause({ ...f.shared, ...f.held }, f.now);
  if (!cause) {
    // Priority fill's one preemption: back to a higher account that can serve again. Never away
    // from the account the user chose by hand while it serves.
    if (pickHolds(f.manualPick, f.held.id)) {
      return wait(`${f.held.id} was chosen by hand and still serves`);
    }
    if (f.wanted && f.wanted !== f.held.id) {
      return { kind: "switch", from: f.held.id, to: f.wanted, why: "return" };
    }
    return wait(`${f.held.id} is neither exhausted nor at its maximum`);
  }
  if (f.target === null || f.target === f.held.id) return wait("no Claude account can take over");
  return {
    kind: "switch",
    from: f.held.id,
    to: f.target,
    why: cause.why,
    ...(cause.window ? { window: cause.window } : {}),
  };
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

function heldFacts(
  row: SubscriptionAccountsEntry["accounts"][number],
  state: { exhaustedUntil?: number; usage?: UsageSnapshot } | undefined,
  entry: SubscriptionAccountsEntry
): FollowFacts["held"] {
  return {
    id: row.id,
    ...(entry.switchAt !== undefined ? { switchAt: entry.switchAt } : {}),
    ...(entry.switchAtByWindow ? { switchAtByWindow: entry.switchAtByWindow } : {}),
    ...(state?.exhaustedUntil !== undefined ? { exhaustedUntil: state.exhaustedUntil } : {}),
    ...(state?.usage ? { usage: state.usage } : {}),
    ...(row.maxUsageByWindow ? { maxUsageByWindow: row.maxUsageByWindow } : {}),
  };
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
  deps: {
    configPath: () => string;
    state: StateStore;
    now: () => number;
    env?: NodeJS.ProcessEnv;
  },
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
    held: heldRow ? heldFacts(heldRow, accounts[heldRow.id], entry) : null,
    target: targetRow
      ? {
          id: targetRow.id,
          holder: claudeOwnership(snapshot, refOf(targetRow)).kind,
          enabled: targetRow.enabled !== false,
          needsReauth: targetState?.needsReauth !== undefined,
          ...(targetState?.usage ? { usage: targetState.usage } : {}),
          ...(targetState?.exhaustedUntil !== undefined
            ? { exhaustedUntil: targetState.exhaustedUntil }
            : {}),
          overThreshold: isUsageOverThreshold(targetState?.usage, now, {
            switchAt: entry.switchAt ?? DEFAULT_SWITCH_AT,
            ...(entry.switchAtByWindow ? { switchAtByWindow: entry.switchAtByWindow } : {}),
            ...(targetRow.maxUsageByWindow ? { maxUsageByWindow: targetRow.maxUsageByWindow } : {}),
          }),
        }
      : null,
    claimLive: claimLive(request.grant, followed.follow, ownClaimId),
    // The order the rule fills: pinned, else measured, else config order.
    priority:
      resolvePriority(entry.priority, readMeasuredPriority(deps.env ?? process.env, PROVIDER)) ??
      rows.map((row) => row.id),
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
  /** A refused follow's closed reason; present only when `outcome` is `refused`. */
  refusal?: FollowRefusalKind;
  /** Why H was spent when the follow was decided: its limit, its own maximum or the pool's switch-at. */
  /** `return`: H still served, and T comes before it in the priority order. */
  why?: SpentCause["why"] | "return";
  /** The window that said so, when one did. */
  window?: SpentCause["window"];
  /** What the latest forecast expected next (`readExpectedNext`); absent: none fresh. */
  expected?: string | null;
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

/** A refused switch's closed reason: what its error says the remedy is. */
export function refusalKindOf(err: unknown): FollowRefusalKind {
  if (err instanceof ClaudeHandoffError && err.refusal !== undefined) return err.refusal;
  return "other";
}

/** The same refusal: kind, accounts and text. */
function sameRefusal(a: FollowRefusal, b: FollowRefusal): boolean {
  return a.kind === b.kind && a.from === b.from && a.to === b.to && a.reason === b.reason;
}

/**
 * `current` with refusal `r` recorded, ordered by when it was decided (`at`, taken at the decision,
 * before any wait), whatever order refusals reach the lock in. Dropped when a later event already
 * supersedes it: a verified completion at or after it (`switchCompletedAt`), or, for a
 * `relogin-required` refusal, a save of that account's login at or after it (`loginSavedAt`). The
 * same refusal as the newest only moves that entry's time forward (a delayed duplicate never moves
 * it back) and an older duplicate is dropped; a new one is inserted in time order, the oldest
 * dropped past FOLLOW_REFUSALS_MAX. `stored` is the entry as kept (no credential shape, no control
 * character); `fresh` says whether it was new, for the one log line it gets.
 */
export function withFollowRefusal(
  current: FollowState,
  refusal: FollowRefusal
): { next: FollowState; fresh: boolean; stored: FollowRefusal } {
  // Kept in state.json, reported and printed: no credential shape and no control character.
  const r = { ...refusal, reason: printableReason(redactSecrets(refusal.reason)) };
  const superseded =
    (current.switchCompletedAt !== undefined && r.at <= current.switchCompletedAt) ||
    (r.kind === "relogin-required" &&
      r.at <= (current.loginSavedAt?.[r.to] ?? Number.NEGATIVE_INFINITY));
  if (superseded) return { next: current, fresh: false, stored: r };
  const list = [...(current.followRefusals ?? [])].sort((x, y) => x.at - y.at);
  const newest = list[list.length - 1];
  if (newest && sameRefusal(newest, r)) {
    const moved = { ...newest, at: Math.max(newest.at, r.at) };
    return {
      next: { ...current, followRefusals: [...list.slice(0, -1), moved] },
      fresh: false,
      stored: moved,
    };
  }
  if (list.some((x) => sameRefusal(x, r) && x.at >= r.at)) {
    return { next: current, fresh: false, stored: r };
  }
  const at = list.findIndex((x) => x.at > r.at);
  const inserted = at === -1 ? [...list, r] : [...list.slice(0, at), r, ...list.slice(at)];
  return {
    next: { ...current, followRefusals: inserted.slice(-FOLLOW_REFUSALS_MAX) },
    fresh: inserted.slice(-FOLLOW_REFUSALS_MAX).includes(r),
    stored: r,
  };
}

/** `id` when it names an account row of the list, else "": a refusal names accounts by id only. */
function knownAccountId(configPath: (() => string) | undefined, id: string): string {
  if (!configPath || id === "") return "";
  try {
    return entryOf(configPath()).accounts.some((row) => row.id === id) ? id : "";
  } catch {
    return "";
  }
}

/** Where a refusal's one line goes: the debug log, unless a test counts them. */
type LogLine = (line: string) => void;

/** The one log line of a refusal not seen before (no secret: the text holds paths and fact names). */
function logRefusal(r: FollowRefusal, logLine: LogLine): void {
  logLine(
    `[accounts] native-anthropic: switch ${r.from} -> ${r.to} refused (${r.kind}): ${r.reason}`
  );
}

/** Record a refusal that happened before a claim was taken. Never throws; a failure is logged. */
async function recordFollowRefusal(
  state: StateStore,
  r: FollowRefusal,
  logLine: LogLine
): Promise<void> {
  let fresh = true;
  let stored = withFollowRefusal({}, r).stored;
  try {
    await state.commitFollow((current) => {
      const out = withFollowRefusal(current, r);
      fresh = out.fresh;
      stored = out.stored;
      return out.next;
    });
  } catch (err) {
    log(`[accounts] native-anthropic: the refused switch was not recorded: ${errorText(err)}`);
  }
  if (fresh) logRefusal(stored, logLine);
}

/** Record refusal `r` (under `state.lock`, ordered against completions). Never throws. */
export async function recordFollowRefusalAt(
  state: StateStore,
  r: FollowRefusal,
  logLine: LogLine = log
): Promise<void> {
  await recordFollowRefusal(state, r, logLine);
}

/**
 * Account `id`'s login was saved at `at` (`login claude`, `add claude`): recorded as
 * `loginSavedAt[id]` (only moving forward) even when no refusal names it, and its
 * `relogin-required` refusals decided at or before `at` cleared. A refusal decided after the save
 * (about the new login) stays, and one decided before it that reaches the lock later is dropped
 * (`withFollowRefusal`). Never throws; a failure is logged.
 */
export async function clearReloginRefusals(
  state: StateStore,
  id: string,
  at: number
): Promise<void> {
  try {
    await state.commitFollow((doc) => {
      const { followRefusals, loginSavedAt, ...rest } = doc;
      const savedAt = Math.max(loginSavedAt?.[id] ?? at, at);
      const kept = (followRefusals ?? []).filter(
        (r) => !(r.kind === "relogin-required" && r.to === id && r.at <= savedAt)
      );
      return {
        ...rest,
        loginSavedAt: { ...loginSavedAt, [id]: savedAt },
        ...(kept.length > 0 ? { followRefusals: kept } : {}),
      };
    });
  } catch (err) {
    log(`[accounts] native-anthropic: the saved login was not recorded: ${errorText(err)}`);
  }
}

/**
 * The automatic child stopped before `runClaudeFollow` could start (its write grant refused):
 * recorded as a refusal of kind `other` and returned as the refused outcome. The accounts are
 * recorded by row id only: `--if-exhausted` text that names no row is recorded as "".
 */
export async function refuseFollowBeforeStart(
  request: { from: string; to: string },
  err: unknown,
  deps: {
    state?: StateStore;
    now?: () => number;
    configPath?: () => string;
    /** When the refusal was decided, taken by the caller before any wait. */
    at?: number;
  } = {}
): Promise<FollowResult> {
  const at = deps.at ?? (deps.now ?? Date.now)();
  const state = deps.state ?? getStateStore();
  const reason = errorText(err);
  await recordFollowRefusal(
    state,
    {
      at,
      from: knownAccountId(deps.configPath, request.from),
      to: knownAccountId(deps.configPath, request.to),
      kind: "other",
      reason,
    },
    log
  );
  return { outcome: "refused", from: request.from, to: request.to, reason, refusal: "other" };
}

/**
 * Release the claim and record the outcome; an unknown outcome suspends the follow. A refusal is
 * recorded beside it. A switch that went through was already recorded by the handoff's completion
 * (`completeSwitch`, which clears only older refusals), so nothing is cleared here.
 */
async function settleClaim(
  state: StateStore,
  claim: FollowClaim,
  result: FollowResult,
  ended: { decidedAt: number; record: boolean },
  logLine: LogLine
): Promise<void> {
  let refusal: FollowRefusal | undefined;
  let fresh = false;
  try {
    await state.commitFollow((current) => {
      const { follow, followRefusals, ...rest } = current;
      // When the switch ended, taken before this wait for the lock: a completion that reached the
      // lock first, later than the refusal was decided, still supersedes it.
      const at = ended.decidedAt;
      refusal =
        result.outcome === "refused" && ended.record
          ? {
              at,
              from: result.from,
              to: result.to,
              kind: result.refusal ?? "other",
              reason: result.reason ?? "",
            }
          : undefined;
      const recorded = refusal
        ? withFollowRefusal({ ...current, ...(followRefusals ? { followRefusals } : {}) }, refusal)
        : undefined;
      fresh = recorded?.fresh ?? false;
      if (recorded) refusal = recorded.stored;
      const kept = recorded?.next.followRefusals ?? followRefusals;
      // The newest follow stays the last one: a settlement delayed past a newer one never moves
      // `lastFollow` (and the spacing it sets) back.
      const newer = current.lastFollow !== undefined && current.lastFollow.at > at;
      return {
        ...rest,
        ...(kept ? { followRefusals: kept } : {}),
        ...(follow && follow.id !== claim.id ? { follow } : {}),
        lastFollow: newer
          ? (current.lastFollow as LastFollow)
          : {
              at,
              from: result.from,
              to: result.to,
              outcome: result.outcome,
              ...(result.reason ? { reason: result.reason } : {}),
              ...(result.why ? { why: result.why } : {}),
              ...(result.window ? { window: result.window } : {}),
              item: claim.item,
              ...(result.expected !== undefined ? { expected: result.expected } : {}),
            },
        ...(result.outcome === "unknown"
          ? { followSuspended: current.followSuspended ?? { at, reason: result.reason ?? "" } }
          : {}),
      };
    });
  } catch (err) {
    log(`[accounts] native-anthropic: the follow's outcome was not recorded: ${errorText(err)}`);
  }
  if (refusal && fresh) logRefusal(refusal, logLine);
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
  deps: ClaudeHandoffDeps & {
    pid?: number;
    ppid?: number;
    /** How the switcher lease's process is checked; tests inject it. */
    switcherIdentity?: ProcessIdentity;
    /** Where a refusal's one line goes; the debug log by default (tests count the lines). */
    logLine?: (line: string) => void;
    /**
     * Runs once the claim is taken and the follow will switch, before the switch: the approvals of
     * Claude Code's account moves, so a follow that is skipped writes nothing. What it returns is
     * added to the switch's dependencies. Never throws into the follow.
     */
    beforeSwitch?: () => Promise<Partial<ClaudeHandoffDeps>>;
  }
): Promise<FollowResult> {
  const logLine = deps.logLine ?? log;
  const state = deps.state ?? getStateStore();
  const now = deps.now ?? Date.now;
  const base = { from: request.from, to: request.to };
  const done = (
    outcome: FollowOutcome,
    reason?: string,
    refusal?: FollowRefusalKind
  ): FollowResult => {
    const result: FollowResult = {
      outcome,
      ...base,
      ...(reason ? { reason } : {}),
      ...(outcome === "refused" ? { refusal: refusal ?? "other" } : {}),
    };
    // A refusal's line is written once per new reason or target, where it is recorded.
    if (outcome !== "refused") {
      log(
        `[accounts] native-anthropic: follow ${request.from} -> ${request.to}: ${outcome}` +
          (reason ? ` (${reason})` : "")
      );
    }
    return result;
  };
  /** A refusal before any claim: recorded on its own, then returned. */
  const refused = async (err: unknown): Promise<FollowResult> => {
    const at = now();
    const result = done("refused", errorText(err), refusalKindOf(err));
    await recordFollowRefusal(
      state,
      {
        at,
        from: knownAccountId(deps.configPath, result.from),
        to: knownAccountId(deps.configPath, result.to),
        kind: result.refusal ?? "other",
        reason: result.reason ?? "",
      },
      logLine
    );
    return result;
  };
  if (request.grant.mode !== "write")
    return refused(new Error("Claude Code's login can only be read here"));
  const readDeps = {
    configPath: deps.configPath,
    state,
    now,
    ...(deps.env ? { env: deps.env } : {}),
  };

  let decision: FollowDecision;
  let cause: SpentCause | null = null;
  try {
    const facts = readFollowFacts(request, readDeps);
    decision = followDecision(facts);
    cause = facts.held ? heldSpentCause(facts.held, facts.now) : null;
  } catch (err) {
    return refused(err);
  }
  if (decision.kind === "skip") return done("skipped", decision.reason);

  const pid = deps.pid ?? process.pid;
  // One switcher for every session: another live owner switches, this one does not.
  const owner = otherSwitcher(
    state,
    now(),
    deps.switcherIdentity ?? realProcessIdentity,
    pid,
    deps.ppid ?? process.ppid
  );
  if (owner) return done("skipped", `${owner.session} switches accounts`);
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
    return refused(err);
  }

  const recheck = () => {
    // Under the handoff's locks, just before the write: another session may have taken the
    // switching since the claim (the screen's lease).
    const other = otherSwitcher(
      state,
      now(),
      deps.switcherIdentity ?? realProcessIdentity,
      pid,
      deps.ppid ?? process.ppid
    );
    if (other) return `${other.session} switches accounts`;
    const facts = readFollowFacts(request, readDeps, claim.id);
    // The spacing was checked when the claim was taken; the claim is this follow's own.
    const { lastFollow: _checked, ...followState } = facts.state;
    const again = followDecision({ ...facts, state: followState });
    return again.kind === "skip" ? again.reason : null;
  };
  // What the forecast expected next, read before the switch (a report drawn after it starts
  // from the new account), and only when it started from the account this follow moves off.
  const read = readExpectedNext(deps.env ?? process.env, now());
  const expectation = read && read.from === request.from ? read : undefined;
  let ended: {
    outcome: FollowOutcome;
    reason?: string;
    refusal?: FollowRefusalKind;
    record?: boolean;
  };
  let decidedAt: number;
  const extra = deps.beforeSwitch ? await deps.beforeSwitch().catch(() => ({})) : {};
  try {
    const handoff = new ClaudeHandoff(request.grant, {
      ...deps,
      ...extra,
      state,
      confirm: async () => false,
    });
    await handoff.run({ id: request.to, yes: true, recheck });
    decidedAt = now();
    ended = { outcome: "switched" };
  } catch (err) {
    // Taken at the decision, before any wait: the refusal is ordered by it under the lock.
    decidedAt = now();
    ended = outcomeOf(err);
  }
  const result: FollowResult = {
    ...done(ended.outcome, ended.reason, ended.refusal),
    ...(cause ? { why: cause.why } : { why: "return" as const }),
    ...(cause?.window ? { window: cause.window } : {}),
    ...(expectation ? { expected: expectation.next } : {}),
  };
  if (result.outcome === "switched" && expectation) {
    logLine(
      `[accounts] native-anthropic: switched to ${result.to}; the forecast expected ${expectation.next ?? "no switch"}`
    );
  }
  await settleClaim(state, claim, result, { decidedAt, record: ended.record !== false }, logLine);
  if (result.outcome === "switched") {
    await recordSwitchOutcome({
      at: now(),
      from: result.from,
      to: result.to,
      kind: "auto",
      expected: expectation?.next ?? null,
      env: deps.env ?? process.env,
      ...(result.why ? { why: result.why } : {}),
    });
  } else if (result.outcome === "refused") {
    recordSwitchRefused({
      at: decidedAt,
      from: result.from,
      to: result.to,
      refusal: ended.refusal,
      why: result.why ?? null,
      env: deps.env ?? process.env,
    });
  }
  return result;
}

/** The outcome a switch's error stands for. */
function outcomeOf(err: unknown): {
  outcome: FollowOutcome;
  reason: string;
  refusal?: FollowRefusalKind;
  record?: boolean;
} {
  if (err instanceof ClaudeHandoffSkipped) return { outcome: "skipped", reason: err.reason };
  // The item already holds T and only the config file lags: not a blocked switch. The next switch
  // to T repairs the config file (the already-active repair), so nothing is recorded.
  if (err instanceof ClaudeConfigBehindItemError) {
    return { outcome: "refused", reason: err.message, refusal: "other", record: false };
  }
  if (err instanceof ClaudeHandoffError && err.exitCode === 3) {
    return { outcome: "unknown", reason: err.message };
  }
  return { outcome: "refused", reason: errorText(err), refusal: refusalKindOf(err) };
}

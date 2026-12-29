/**
 * `~/.claudish/accounts/state.json` — the shared, cross-process account state:
 * usage snapshots, `exhaustedUntil`, `needsReauth`, who holds each Claude account,
 * and the sticky `active` account.
 *
 * ## Every write is a FIELD-WISE read-modify-write under `state.lock`
 *
 * The document is re-read INSIDE the lock and merged field by field. The defect
 * this exists to prevent is not the rename — a correct locked RMW also ends in an
 * atomic rename — it is persisting a snapshot taken BEFORE the lock, under which
 * process B's usage write silently erases process A's exhaustion mark.
 *
 * Merge rules:
 *
 * | Field | Rule |
 * |---|---|
 * | `usage` | newest `observedAt` wins |
 * | `exhaustedUntil` | `max(existing, incoming)` — a later reset is never walked back; a clear removes only marks it had SEEN |
 * | `loginAt` | `max(existing, incoming)`; evidence observed at or before it (`usage.observedAt`, a quota observation's `at`, an exhaustion mark's decision time `exhaustedAt`) is ignored, and a usage snapshot or exhaustion mark at or before it is removed, whichever reaches the file first |
 * | `loginEndsAt` | `max(existing, incoming)`: a refresh never moves it, a new login makes it later; {@link StateStore.commitOwnership} replaces it when a login is adopted |
 * | `needsReauth` | set by the gate holder only, self-healing against its recorded baseline; a clear after a rotation removes only a failure recorded BELOW the new generation, and a self-heal clear only a mark about the material it saw replaced |
 * | `owner`, `heldItem`, `boundAccess`, `storedLoginVerified`, `handoff` | only {@link StateStore.commitOwnership}, never the overlay |
 * | `follow`, `lastFollow`, `followSuspended`, `followRefusals`, `switchCompletedAt`, `loginSavedAt`, `manualPick` | only {@link StateStore.commitFollow}, never the overlay |
 * | `switcher`, `switchRequests`, `requestOutcomes` | only {@link StateStore.commitSwitcher}, never the overlay |
 * | `active` | compare-and-set, with reload-and-reapply, and the target must still exist in the account list |
 *
 * ## The pending overlay: what this process knows that the document does not
 *
 * Every mark is first recorded in an in-memory PENDING overlay, then written.
 * The overlay is what this process's own selection reads, layered over the
 * document, and it is cleared only by a write that actually landed. So:
 *
 * - a mark dropped because `state.lock` was busy, or `state.json` was
 *   unreadable, is still honoured by this process — and is MERGED into the next
 *   write that succeeds, whichever field that write was for. It is never
 *   discarded by an unrelated success, which is what the previous "drop the
 *   cache after any write" rule did;
 * - a coalesced sub-threshold usage reading rides on the next write, or on the
 *   `beforeExit` flush.
 *
 * ## The document is REVALIDATED, never served forever
 *
 * `read()` re-stats `state.json` on every call and re-reads it when its mtime,
 * size or inode changed — the same rule `registry.ts` uses. A long-lived `serve`
 * process therefore sees another process's exhaustion, `needsReauth` and
 * `active` within one answer. An I/O failure is never cached: the next answer
 * retries it.
 *
 * ## Failure semantics, which differ from the refresh gate on purpose
 *
 * Failing a user's turn because an EXHAUSTION MARK could not be persisted is
 * worse than the mark being late. So an update that cannot be written is
 * dropped — **silently** when it is coalescible (a sub-threshold usage
 * movement), **loudly** when it is selection-relevant (a threshold crossing,
 * exhaustion, `needsReauth`, `active`): logged, and surfaced in `usage`
 * as "state not persisted — <field> for <account>" until a later write carries it.
 * The pending value is still used for this process's own selection.
 *
 * Ownership is the opposite: a change that did not reach the file never happened.
 * {@link StateStore.commitOwnership} throws instead of keeping it in memory, and
 * {@link StateStore.ownershipSnapshot} reads the file alone.
 *
 * ## `failed` is not `absent`, and a file we could not read is NEVER overwritten
 *
 * Three outcomes, kept apart both when reading and under the lock:
 *
 * - **absent** (`ENOENT`) — start from an empty document.
 * - **unreadable** (`EACCES`, `EMFILE`, `EIO`, …) — reads report
 *   `unknown-failed`, which the policy ranks LAST; a write does NOT happen: the
 *   mark stays pending in memory and the drop is reported. Writing an empty
 *   document over a file that merely could not be read would erase every other
 *   account's exhaustion, every `needsReauth` and the `active` pointer.
 * - **corrupt** (unparseable, or not an object) — reads report `unknown-failed`.
 *   Under the lock the file is moved to `state.json.corrupt-<ts>` (the evidence
 *   is kept) and only then is a fresh document written. If it cannot be moved,
 *   nothing is written. A corrupt file that mentions `native-anthropic` may hold
 *   the owners of Claude accounts, so it is never replaced: the marks stay
 *   pending, as for an unreadable file.
 *
 * Quarantine happens ONLY under `state.lock`. A lock-free reader that renamed a
 * corrupt file aside could, between its read and its rename, move a VALID
 * document that a locked writer had just put in its place.
 *
 * **A stale OVER-THRESHOLD reading must never decay into "unknown".** That decay
 * is what resurrects a spent account before its window resets; `unknown` is
 * reserved for an account with no usable observation at all. The rule is enforced
 * in `policy.ts`, and this module's job is simply never to drop an old snapshot.
 */

import { existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { log } from "../../logger.js";
import { atomicWriteFileSync } from "./atomic-write.js";
import {
  type OwnershipFields,
  type OwnershipSnapshot,
  ownershipOfDocument,
} from "./claude-ownership.js";
import type { FileLockOptions, LockHandle } from "./file-lock.js";
import { stateLockFilePath, statePath } from "./paths.js";
import { getAccountRegistry } from "./registry.js";
import { withStateLock } from "./state-lock.js";
import {
  ACCOUNT_ID_PATTERN,
  type AccountProvider,
  type AccountRef,
  type NeedsReauthRecord,
  type UsageSnapshot,
} from "./types.js";

export interface QuotaObservation {
  at: number;
  resetAt?: number;
  estimated?: boolean;
}

/** State for one account. Every field optional: absence is a real answer. */
export interface AccountState {
  usage?: UsageSnapshot;
  /** Epoch ms. The account cannot serve until then. */
  exhaustedUntil?: number;
  /** True when `exhaustedUntil` was synthesized rather than reported. */
  exhaustedEstimated?: boolean;
  /**
   * Epoch ms the current `exhaustedUntil` was decided. Absent = unknown (a mark
   * an older claudish wrote): a login then removes it only through the
   * exhaustion it saw.
   */
  exhaustedAt?: number;
  quotaEstimateCount?: number;
  quotaObservations?: Record<string, QuotaObservation>;
  needsReauth?: NeedsReauthRecord;
  /** Who may refresh a Claude account; read through `claudeOwnership` only. */
  owner?: OwnershipFields["owner"];
  heldItem?: OwnershipFields["heldItem"];
  boundAccess?: OwnershipFields["boundAccess"];
  /**
   * A Claude account's stored record at `generation` is known to be the
   * account's current login. Set only where that is proven: a switch's save of
   * H from the item (committed with the switch), and a switch's verifying
   * refresh of T (under T's refresh gate). An adoption drops it from every row
   * it touches. A switch writes T's stored login into Claude Code's item with
   * no refresh only when this matches the store's current generation; absent
   * (every row an older claudish wrote) or older, the switch refreshes first.
   */
  storedLoginVerified?: { generation: number };
  /** Epoch ms of the last outcome report, for `usage`'s "last seen". */
  lastSeenAt?: number;
  /**
   * Epoch ms of the last login. Usage, quota and exhaustion evidence observed
   * at or before it describe the credential the login replaced, so no merge
   * brings it back.
   */
  loginAt?: number;
  /**
   * Epoch ms the stored login ends: the vendor's end of its refresh token. A
   * refresh keeps it; only a new browser login gives a later one. A date, never
   * a secret, so the views read it here and not from the token store.
   */
  loginEndsAt?: number;
}

export interface ProviderState {
  /** The sticky account id. Compare-and-set; validated against the account list. */
  active?: string;
  /**
   * When `active` last served a request claudish signed (set when it became active, stamped
   * again by each lease on it): how fresh the sticky account is (`stickyAccountOf`).
   */
  activeAt?: number;
  accounts: Record<string, AccountState>;
}

export interface AccountsState {
  version: 1;
  providers: Partial<Record<AccountProvider, ProviderState>>;
  /** The open `HandoffJournal`, as it is in the file. */
  handoff?: Record<string, unknown>;
}

/** How the read went. `failed` and `absent` are different answers. */
export type StateReadKind = "ok" | "absent" | "failed";

export interface StateReadResult {
  kind: StateReadKind;
  state: AccountsState;
  error?: string;
}

export function emptyState(): AccountsState {
  return { version: 1, providers: {} };
}

/** A dropped update, surfaced by `usage` until a later write carries it. */
export interface DropRecord {
  field: string;
  account: string;
  reason: string;
  at: number;
}

export interface StateStoreOptions {
  path?: string;
  lockPath?: string;
  now?: () => number;
  /**
   * Does this account still exist in the account list? Injected rather than imported
   * so the store stays testable without a config file — and so a reapplied
   * `active` change cannot point at an account another process deleted.
   * {@link getStateStore} wires it to the process account list.
   */
  accountListHas?: (provider: AccountProvider, accountId: string) => boolean;
  /** Coalescing window for sub-threshold usage writes. */
  coalesceMs?: number;
  /** Seams for `state.lock` (clock, hostname, liveness, sleep). */
  lockDeps?: FileLockOptions["deps"];
}

/** One write per 5 s per process for sub-threshold usage movements. */
export const COALESCE_MS = 5_000;

/** How long an ownership commit waits for `state.lock`. */
const OWNERSHIP_LOCK_TIMEOUT_MS = 1_000;

/** The provider key every owner and the journal are stored under. */
const CLAUDE_PROVIDER: AccountProvider = "native-anthropic";

/** A raw `state.json`, as a commit's `mutate` gets it. */
export type StateDoc = Record<string, unknown>;

/** An ownership change that is not in the file, and is kept nowhere else. */
export class OwnershipNotPersistedError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(`The account ownership change was not saved: ${detail}`, options);
    this.name = new.target.name;
  }
}

/** The file does not say what the change was decided on. */
export class OwnershipConflictError extends OwnershipNotPersistedError {}

/** The follow fields under `providers["native-anthropic"]`. */
export type FollowOutcome = "switched" | "skipped" | "refused" | "unknown";

/** The one process switching Claude Code's login to follow an exhausted account. */
export interface FollowClaim {
  id: string;
  from: string;
  to: string;
  /** The item binding key the switch writes. */
  item: string;
  pid: number;
  /** The claimant's start time as `ps -o lstart=` prints it; with `pid`, its identity. */
  lstart: string;
  startedAt: number;
}

export interface LastFollow {
  at: number;
  from: string;
  to: string;
  outcome: FollowOutcome;
  reason?: string;
  /**
   * Why the follow moved: the held account's limit, its own maximum or the pool's switch-at; or
   * `return`, back to an account higher in the priority order while the held one still served.
   */
  why?: "limit" | "maximum" | "threshold" | "return";
  /** The window that said so, when one did. */
  window?: "session" | "week";
  /** The item binding key the follow was for. */
  item?: string;
  /**
   * The account the latest forecast expected next when this switch was made; null: it expected
   * no switch. Absent: no forecast was fresh enough to say (`forecast-expectation.ts`).
   */
  expected?: string | null;
}

/** Set by any switch whose outcome is unknown; automatic follow stays off until `--resume` settles. */
export interface FollowSuspended {
  at: number;
  reason: string;
}

export { FOLLOW_REFUSAL_KINDS, type FollowRefusalKind } from "./follow-refusal-kinds.js";
import {
  FOLLOW_REFUSAL_KINDS,
  type FollowRefusalKind,
  isBlockingRefusalKind,
} from "./follow-refusal-kinds.js";
import type { ManualPick } from "./manual-pick.js";

/** The refusals kept, newest last; the oldest goes first. */
export const FOLLOW_REFUSALS_MAX = 5;

/**
 * One refused switch from `from` (the account in Claude Code's login) to `to`. `reason`
 * is the refusal's own text: paths and fact names, never token material.
 */
export interface FollowRefusal {
  at: number;
  from: string;
  to: string;
  kind: FollowRefusalKind;
  reason: string;
}

export interface FollowState {
  follow?: FollowClaim;
  lastFollow?: LastFollow;
  followSuspended?: FollowSuspended;
  /**
   * Refused automatic switches since the last switch that went through, oldest first; at most FOLLOW_REFUSALS_MAX.
   */
  followRefusals?: FollowRefusal[];
  /**
   * When the last verified switch completed (ms). A completion clears only refusals older than it,
   * and a refusal decided at or before it is dropped when it reaches the lock later.
   */
  switchCompletedAt?: number;
  /**
   * When each account's login was last saved (`login claude`, `add claude`), by account id (ms).
   * A `relogin-required` refusal about that account decided at or before it is cleared, and
   * dropped when it reaches the lock later; one decided after it stays.
   */
  loginSavedAt?: Record<string, number>;
  /**
   * The account the user chose by hand (`manual-pick.ts`). While Claude Code holds it, no switch
   * returns to a higher account; any switch claudish makes on its own clears it.
   */
  manualPick?: ManualPick;
}

/** The follow fields as the file has them; `readable` false when it could not be read. */
export type FollowSnapshot = FollowState & { readable: boolean };

/** A follow change that is not in the file. */
export class FollowNotPersistedError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(`The follow state was not saved: ${detail}`, options);
    this.name = new.target.name;
  }
}

/** The follow fields are not what the change was decided on. */
export class FollowConflictError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "FollowConflictError";
  }
}

const FOLLOW_OUTCOMES: readonly string[] = ["switched", "skipped", "refused", "unknown"];

function parseFollowClaim(raw: unknown): FollowClaim | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, from, to, item, pid, lstart, startedAt } = raw;
  return typeof id === "string" &&
    typeof from === "string" &&
    typeof to === "string" &&
    typeof item === "string" &&
    typeof pid === "number" &&
    Number.isInteger(pid) &&
    typeof lstart === "string" &&
    typeof startedAt === "number" &&
    Number.isFinite(startedAt)
    ? { id, from, to, item, pid, lstart, startedAt }
    : undefined;
}

function parseLastFollow(raw: unknown): LastFollow | undefined {
  if (!isRecord(raw)) return undefined;
  const { at, from, to, outcome, reason, why, window, item, expected } = raw;
  if (
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    typeof from !== "string" ||
    typeof to !== "string" ||
    typeof outcome !== "string" ||
    !FOLLOW_OUTCOMES.includes(outcome)
  ) {
    return undefined;
  }
  return {
    at,
    from,
    to,
    outcome: outcome as FollowOutcome,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(why === "limit" || why === "maximum" || why === "threshold" || why === "return"
      ? { why }
      : {}),
    ...(window === "session" || window === "week" ? { window } : {}),
    ...(typeof item === "string" ? { item } : {}),
    ...(expected === null || (typeof expected === "string" && ACCOUNT_ID_PATTERN.test(expected))
      ? { expected }
      : {}),
  };
}

function parseFollowSuspended(raw: unknown): FollowSuspended | undefined {
  if (!isRecord(raw)) return undefined;
  const { at, reason } = raw;
  return typeof at === "number" && Number.isFinite(at) && typeof reason === "string"
    ? { at, reason }
    : undefined;
}

function parseFollowRefusal(raw: unknown): FollowRefusal[] {
  if (!isRecord(raw)) return [];
  const { at, from, to, kind, reason } = raw;
  return typeof at === "number" &&
    Number.isFinite(at) &&
    typeof from === "string" &&
    typeof to === "string" &&
    typeof kind === "string" &&
    // A retired kind (an older claudish still running may append one) reads as absent.
    isBlockingRefusalKind(kind) &&
    typeof reason === "string"
    ? [{ at, from, to, kind, reason }]
    : [];
}

/**
 * Removes from a raw document every refusal of a retired kind, so the next write of `state.json`,
 * whichever writes it, leaves none behind. Entries this build cannot read are left as they are.
 */
function dropRetiredRefusals(doc: Record<string, unknown>): void {
  const providers = isRecord(doc.providers) ? doc.providers : undefined;
  const node =
    providers && isRecord(providers[CLAUDE_PROVIDER]) ? providers[CLAUDE_PROVIDER] : undefined;
  if (!node || !Array.isArray(node.followRefusals)) return;
  const kept = node.followRefusals.filter(
    (r: unknown) =>
      !isRecord(r) ||
      typeof r.kind !== "string" ||
      !(FOLLOW_REFUSAL_KINDS as readonly string[]).includes(r.kind) ||
      isBlockingRefusalKind(r.kind)
  );
  if (kept.length === node.followRefusals.length) return;
  if (kept.length === 0) delete node.followRefusals;
  else node.followRefusals = kept;
}

/** The follow fields of a raw document; a malformed field (or refusal entry) reads as absent. */
export function followOfDocument(raw: Record<string, unknown>): FollowState {
  const providers = isRecord(raw.providers) ? raw.providers : {};
  const node = isRecord(providers[CLAUDE_PROVIDER]) ? providers[CLAUDE_PROVIDER] : {};
  const follow = parseFollowClaim(node.follow);
  const lastFollow = parseLastFollow(node.lastFollow);
  const followSuspended = parseFollowSuspended(node.followSuspended);
  const followRefusals = Array.isArray(node.followRefusals)
    ? node.followRefusals.flatMap(parseFollowRefusal).slice(-FOLLOW_REFUSALS_MAX)
    : [];
  const loginSavedAt = parseLoginSavedAt(node.loginSavedAt);
  const manualPick = parseManualPick(node.manualPick);
  return {
    ...(follow ? { follow } : {}),
    ...(lastFollow ? { lastFollow } : {}),
    ...(followSuspended ? { followSuspended } : {}),
    ...(followRefusals.length > 0 ? { followRefusals } : {}),
    ...(typeof node.switchCompletedAt === "number" && Number.isFinite(node.switchCompletedAt)
      ? { switchCompletedAt: node.switchCompletedAt }
      : {}),
    ...(loginSavedAt ? { loginSavedAt } : {}),
    ...(manualPick ? { manualPick } : {}),
  };
}

/** `manualPick` as the file has it: an account id and a finite time; undefined otherwise. */
function parseManualPick(value: unknown): ManualPick | undefined {
  if (!isRecord(value)) return undefined;
  const { id, at } = value;
  return typeof id === "string" && id !== "" && typeof at === "number" && Number.isFinite(at)
    ? { id, at }
    : undefined;
}

/** `loginSavedAt` as the file has it: finite times by account id; undefined when none. */
function parseLoginSavedAt(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [id, at] of Object.entries(value)) {
    if (typeof at === "number" && Number.isFinite(at)) out[id] = at;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * `current` after a verified switch completed at `at`: refusals decided after it stay, older ones
 * go, and the completion time only moves forward. Applied under `state.lock` (`commitFollow`), so
 * a completion and a refusal are one ordered transition whichever reaches the lock first.
 */
export function withSwitchCompleted(current: FollowState, at: number, pick?: string): FollowState {
  const { followRefusals, switchCompletedAt, manualPick: _previous, ...rest } = current;
  const kept = (followRefusals ?? []).filter((r) => r.at > at);
  return {
    ...rest,
    switchCompletedAt: Math.max(switchCompletedAt ?? at, at),
    ...(kept.length > 0 ? { followRefusals: kept } : {}),
    // A switch the user made sets their pick; one claudish made on its own leaves none.
    ...(pick !== undefined ? { manualPick: { id: pick, at } } : {}),
  };
}

// ---------------------------------------------------------------------------
// The one switcher (`switcher.ts`): its lease, the requests to it, their outcomes
// ---------------------------------------------------------------------------

/** The one process that switches Claude Code's login for every session (`switcher.ts`). */
export interface SwitcherLease {
  pid: number;
  /** The owner's start time as `ps -o lstart=` prints it; with `pid`, its identity. */
  lstart: string;
  kind: "launch" | "autoswitch";
  /** A name a person recognises: the terminal pane or tab, else `claudish <pid>`. */
  session: string;
  since: number;
  renewedAt: number;
}

export type SwitchRequestKind = "use" | "follow-on" | "follow-off";

/** An action a session asks the switcher to run for it. */
export interface SwitchRequest {
  id: string;
  kind: SwitchRequestKind;
  /** The account to switch Claude Code's login to; `use` only. */
  accountId?: string;
  from: { pid: number; session: string };
  at: number;
}

export type SwitchRequestOutcomeKind = "done" | "refused" | "skipped" | "unknown" | "expired";

/** What the switcher did with a request, for the session that asked. */
export interface SwitchRequestOutcome {
  id: string;
  outcome: SwitchRequestOutcomeKind;
  reason?: string;
  at: number;
}

export interface SwitcherState {
  switcher?: SwitcherLease;
  switchRequests?: SwitchRequest[];
  requestOutcomes?: SwitchRequestOutcome[];
}

export type SwitcherSnapshot = SwitcherState & { readable: boolean };

const SESSION_TEXT_MAX = 80;
const REQUEST_KINDS: readonly string[] = ["use", "follow-on", "follow-off"];
const OUTCOME_KINDS: readonly string[] = ["done", "refused", "skipped", "unknown", "expired"];

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const shortText = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= SESSION_TEXT_MAX;

function parseSwitcherLease(raw: unknown): SwitcherLease | undefined {
  if (!isRecord(raw)) return undefined;
  const { pid, lstart, kind, session, since, renewedAt } = raw;
  return typeof pid === "number" &&
    Number.isInteger(pid) &&
    typeof lstart === "string" &&
    (kind === "launch" || kind === "autoswitch") &&
    shortText(session) &&
    finite(since) &&
    finite(renewedAt)
    ? { pid, lstart, kind, session, since, renewedAt }
    : undefined;
}

function parseSwitchRequest(raw: unknown): SwitchRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, kind, accountId, from, at } = raw;
  if (typeof id !== "string" || typeof kind !== "string" || !REQUEST_KINDS.includes(kind)) {
    return undefined;
  }
  if (!isRecord(from) || typeof from.pid !== "number" || !shortText(from.session) || !finite(at)) {
    return undefined;
  }
  if (accountId !== undefined && typeof accountId !== "string") return undefined;
  return {
    id,
    kind: kind as SwitchRequestKind,
    ...(typeof accountId === "string" ? { accountId } : {}),
    from: { pid: from.pid, session: from.session },
    at,
  };
}

function parseRequestOutcome(raw: unknown): SwitchRequestOutcome | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, outcome, reason, at } = raw;
  return typeof id === "string" &&
    typeof outcome === "string" &&
    OUTCOME_KINDS.includes(outcome) &&
    finite(at)
    ? {
        id,
        outcome: outcome as SwitchRequestOutcomeKind,
        ...(typeof reason === "string" ? { reason } : {}),
        at,
      }
    : undefined;
}

/** The switcher fields of a raw document; a malformed entry reads as absent. */
export function switcherOfDocument(raw: Record<string, unknown>): SwitcherState {
  const providers = isRecord(raw.providers) ? raw.providers : {};
  const node = isRecord(providers[CLAUDE_PROVIDER]) ? providers[CLAUDE_PROVIDER] : {};
  const switcher = parseSwitcherLease(node.switcher);
  const list = <T>(value: unknown, parse: (v: unknown) => T | undefined): T[] =>
    Array.isArray(value) ? value.map(parse).filter((v): v is T => v !== undefined) : [];
  const switchRequests = list(node.switchRequests, parseSwitchRequest);
  const requestOutcomes = list(node.requestOutcomes, parseRequestOutcome);
  return {
    ...(switcher ? { switcher } : {}),
    ...(switchRequests.length > 0 ? { switchRequests } : {}),
    ...(requestOutcomes.length > 0 ? { requestOutcomes } : {}),
  };
}

/** One Claude account's entry in `doc`, created when absent. */
export function claudeAccountNode(
  doc: StateDoc,
  accountId: string
): OwnershipFields & Record<string, unknown> {
  return accountNode(doc, { provider: CLAUDE_PROVIDER, id: accountId });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Narrow a parsed document into `AccountsState`.
 *
 * Unknown providers and unknown fields are dropped from the TYPED view but the
 * raw document is not rewritten from it — see {@link StateStore.persist}, which
 * merges into the document it just read so a newer claudish's fields survive an
 * older one's write.
 */
function viewOf(raw: Record<string, unknown>): AccountsState {
  const providers = isRecord(raw.providers) ? raw.providers : {};
  const out: AccountsState = { version: 1, providers: {} };
  for (const [provider, value] of Object.entries(providers)) {
    if (!isRecord(value)) continue;
    const accounts: Record<string, AccountState> = {};
    if (isRecord(value.accounts)) {
      for (const [id, st] of Object.entries(value.accounts)) {
        if (isRecord(st)) accounts[id] = st as AccountState;
      }
    }
    out.providers[provider as AccountProvider] = {
      accounts,
      ...(typeof value.active === "string" ? { active: value.active } : {}),
      ...(typeof value.activeAt === "number" && Number.isFinite(value.activeAt)
        ? { activeAt: value.activeAt }
        : {}),
    };
  }
  if (isRecord(raw.handoff)) out.handoff = raw.handoff;
  return out;
}

// ---------------------------------------------------------------------------
// Reading the file: absent / unreadable / corrupt / ok
// ---------------------------------------------------------------------------

interface FileStamp {
  mtimeMs: number;
  size: number;
  ino: number;
}

type DiskRead =
  | { kind: "absent" }
  | { kind: "ok"; raw: Record<string, unknown>; stamp: FileStamp }
  /** Could not be READ. Never cached, never overwritten. */
  | { kind: "unreadable"; error: string }
  /**
   * Read, but not a JSON object. Cached against its stamp; quarantined under the
   * lock unless it `mayHoldOwners`.
   */
  | { kind: "corrupt"; error: string; stamp: FileStamp; mayHoldOwners: boolean };

type StatProbe = { kind: "absent" } | { kind: "present"; stamp: FileStamp } | { kind: "error" };

function statProbe(file: string): StatProbe {
  try {
    const st = statSync(file);
    return { kind: "present", stamp: { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino } };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "absent" } : { kind: "error" };
  }
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

/** Decided on the text alone, so it holds whatever account list this process has. */
function namesClaude(text: string): boolean {
  return text.includes(CLAUDE_PROVIDER);
}

function readDisk(file: string): DiskRead {
  let stamp: FileStamp;
  try {
    const st = statSync(file);
    stamp = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    return { kind: "unreadable", error: errorText(err) };
  }
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", error: errorText(err) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { kind: "corrupt", error: errorText(err), stamp, mayHoldOwners: namesClaude(text) };
  }
  if (!isRecord(parsed)) {
    return {
      kind: "corrupt",
      error: "state.json is not an object",
      stamp,
      mayHoldOwners: namesClaude(text),
    };
  }
  return { kind: "ok", raw: parsed, stamp };
}

// ---------------------------------------------------------------------------
// The pending overlay
// ---------------------------------------------------------------------------

/**
 * The material a `needsReauth` mark was recorded against: its baseline pair.
 * Two marks with the same pair are about the same failed credential.
 */
export type ReauthMaterial = Pick<NeedsReauthRecord, "failedFingerprint" | "failedGeneration">;

/** Everything this process has decided about one account that may not be on disk yet. */
interface PendingAccount {
  ref: AccountRef;
  usage?: UsageSnapshot;
  lastSeenAt?: number;
  /** Remove any exhaustion mark whose reset is at or before this. Applied BEFORE `exhausted`. */
  clearExhaustedUpTo?: number;
  /** `at`: when this process decided the mark; absent = no bound applies. */
  exhausted?: { resetAt: number; estimated: boolean; at?: number };
  /** A login: see {@link AccountState.loginAt}. Applied BEFORE every other field. */
  loginAt?: number;
  loginEndsAt?: number;
  quota?: Map<string, QuotaObservation>;
  successfulUsageAt?: number;
  needsReauth?:
    | { op: "set"; record: NeedsReauthRecord }
    /**
     * With neither bound, unconditional (a login). `belowGeneration`: only a
     * failure recorded below it. `failedAgainst`: only a failure recorded against
     * that same material. See {@link mergeNeedsReauth}.
     */
    | { op: "clear"; belowGeneration?: number; failedAgainst?: ReauthMaterial };
}

interface PendingActive {
  accountId: string;
  expectedPrevious?: string;
  /** When it became active (`activeAt`). */
  at?: number;
}

function accountKey(ref: AccountRef): string {
  return `${ref.provider}:${ref.id}`;
}

function newerUsage(a: UsageSnapshot | undefined, b: UsageSnapshot): UsageSnapshot {
  return a && a.observedAt > b.observedAt ? a : b;
}

/** Reach into `doc.providers[p]`, creating the path. */
function providerNode(doc: Record<string, unknown>, provider: string): Record<string, unknown> {
  if (!isRecord(doc.providers)) doc.providers = {};
  const providers = doc.providers as Record<string, unknown>;
  if (!isRecord(providers[provider])) providers[provider] = { accounts: {} };
  return providers[provider] as Record<string, unknown>;
}

/** Reach into `doc.providers[p].accounts[id]`, creating the path. */
function accountNode(
  doc: Record<string, unknown>,
  ref: Pick<AccountRef, "provider" | "id">
): Record<string, unknown> {
  const provider = providerNode(doc, ref.provider);
  if (!isRecord(provider.accounts)) provider.accounts = {};
  const accounts = provider.accounts as Record<string, unknown>;
  if (!isRecord(accounts[ref.id])) accounts[ref.id] = {};
  return accounts[ref.id] as Record<string, unknown>;
}

/** Merge one account's pending marks into a document node, by the table in the header. */
function mergeAccount(node: Record<string, unknown>, p: PendingAccount): void {
  mergeLoginAt(node, p);
  mergeLoginEnds(node, p);
  mergeUsage(node, p);
  mergeExhaustion(node, p);
  mergeQuotaObservations(node, p);
  mergeNeedsReauth(node, p);
}

/** The login bound on this node, or 0 when the account was never logged in. */
function loginBound(node: Record<string, unknown>): number {
  return numberOr(node.loginAt, 0);
}

/** Remove the exhaustion mark and its companions. */
function dropExhaustion(node: Record<string, unknown>): void {
  delete node.exhaustedUntil;
  delete node.exhaustedEstimated;
  delete node.exhaustedAt;
}

/**
 * `loginAt`: the later of the two. Whatever the node holds from before the
 * login (a usage snapshot, an exhaustion mark decided at or before it, quota
 * observations, the estimate count) goes. The mark is removed here as well as
 * refused in {@link mergeExhaustion}, so a pre-login mark another process
 * flushed before the login's write goes too.
 */
function mergeLoginAt(node: Record<string, unknown>, p: PendingAccount): void {
  if (p.loginAt !== undefined) node.loginAt = Math.max(loginBound(node), p.loginAt);
  const bound = loginBound(node);
  if (bound === 0) return;
  if (isRecord(node.usage) && numberOr(node.usage.observedAt, 0) <= bound) delete node.usage;
  if (typeof node.exhaustedAt === "number" && node.exhaustedAt <= bound) dropExhaustion(node);
  if (p.loginAt === undefined) return;
  delete node.quotaEstimateCount;
  if (isRecord(node.quotaObservations)) {
    const kept = Object.entries(node.quotaObservations).filter(
      ([, v]) => isRecord(v) && numberOr(v.at, 0) > bound
    );
    if (kept.length > 0) node.quotaObservations = Object.fromEntries(kept);
    else delete node.quotaObservations;
  }
}

/** `loginEndsAt`: the later of the two. */
function mergeLoginEnds(node: Record<string, unknown>, p: PendingAccount): void {
  if (p.loginEndsAt === undefined) return;
  node.loginEndsAt = Math.max(numberOr(node.loginEndsAt, 0), p.loginEndsAt);
}

/** `usage`: newest `observedAt` wins, never one from before the login. `lastSeenAt`: the later of the two. */
function mergeUsage(node: Record<string, unknown>, p: PendingAccount): void {
  if (p.usage && p.usage.observedAt > loginBound(node)) {
    const existing = node.usage as UsageSnapshot | undefined;
    if (!isRecord(existing) || numberOr(existing.observedAt, 0) <= p.usage.observedAt) {
      node.usage = p.usage;
    }
  }
  if (p.lastSeenAt !== undefined) {
    node.lastSeenAt = Math.max(numberOr(node.lastSeenAt, 0), p.lastSeenAt);
  }
}

/** `exhaustedUntil`: a bounded clear first, then `max()`. */
function mergeExhaustion(node: Record<string, unknown>, p: PendingAccount): void {
  if (p.clearExhaustedUpTo !== undefined) {
    const current = node.exhaustedUntil;
    // A login's clear never removes a mark decided after the login began: a
    // fixed window reset makes that mark carry the same reset as the one seen.
    const decidedAfterLogin =
      p.loginAt !== undefined &&
      typeof node.exhaustedAt === "number" &&
      node.exhaustedAt > p.loginAt;
    if (!decidedAfterLogin && (typeof current !== "number" || current <= p.clearExhaustedUpTo)) {
      dropExhaustion(node);
    }
  }
  if (!p.exhausted) return;
  // A mark decided at or before the login is about the replaced credential.
  if (p.exhausted.at !== undefined && p.exhausted.at <= loginBound(node)) return;
  const previous = numberOr(node.exhaustedUntil, 0);
  // max(): a later reset is never walked back by a staler observation. On a
  // tie, a REPORTED reset beats an estimated one.
  if (p.exhausted.resetAt > previous) {
    node.exhaustedUntil = p.exhausted.resetAt;
    node.exhaustedEstimated = p.exhausted.estimated;
    if (p.exhausted.at !== undefined) node.exhaustedAt = p.exhausted.at;
    else delete node.exhaustedAt;
  } else if (p.exhausted.resetAt === previous) {
    node.exhaustedEstimated = node.exhaustedEstimated === true && p.exhausted.estimated;
    // Two decisions of one reset: the later one dates the mark; unknown stays unknown.
    if (typeof node.exhaustedAt === "number" && p.exhausted.at !== undefined) {
      node.exhaustedAt = Math.max(node.exhaustedAt, p.exhausted.at);
    } else delete node.exhaustedAt;
  }
}

/** Identical merge for the pending view and the locked, re-read disk document. */
function mergeQuotaObservations(node: Record<string, unknown>, p: PendingAccount): void {
  const seen = isRecord(node.quotaObservations) ? { ...node.quotaObservations } : {};
  const latestQuotaAt = Math.max(
    0,
    ...Object.values(seen).map((v) => (isRecord(v) ? numberOr(v.at, 0) : 0))
  );
  if (
    p.successfulUsageAt !== undefined &&
    latestQuotaAt <= p.successfulUsageAt &&
    numberOr(node.exhaustedUntil, Number.POSITIVE_INFINITY) <= p.successfulUsageAt
  ) {
    node.quotaEstimateCount = 0;
  }
  const bound = loginBound(node);
  let merged = false;
  for (const [requestId, observation] of p.quota ?? []) {
    if (observation.at <= bound) continue;
    merged = true;
    const prior = isRecord(seen[requestId]) ? seen[requestId] : undefined;
    const authoritative =
      observation.estimated !== true && numberOr(observation.resetAt, 0) > observation.at;
    let resetAt: number;
    if (authoritative) {
      resetAt = Math.max(
        observation.resetAt as number,
        prior?.estimated === false ? numberOr(prior.resetAt, 0) : 0
      );
      node.quotaEstimateCount = 0;
    } else if (prior) {
      resetAt = numberOr(prior.resetAt, observation.at);
    } else {
      const count = Math.max(0, numberOr(node.quotaEstimateCount, 0));
      resetAt = observation.at + Math.min(5 * 60, 15 * 2 ** Math.min(count, 5)) * 60_000;
      node.quotaEstimateCount = Math.min(count + 1, 6);
    }
    const estimated = !authoritative && (!prior || prior.estimated === true);
    seen[requestId] = { at: observation.at, resetAt, estimated };
    mergeExhaustion(node, { ref: p.ref, exhausted: { resetAt, estimated, at: observation.at } });
  }
  if (merged) {
    // The request-local fold deduplicates its entire lifetime; retain recent ids
    // on disk as well so concurrent/repeated publication cannot double estimates.
    node.quotaObservations = Object.fromEntries(
      Object.entries(seen)
        .sort(
          ([, a], [, b]) =>
            numberOr((b as QuotaObservation).at, 0) - numberOr((a as QuotaObservation).at, 0)
        )
        .slice(0, 128)
    );
  }
}

/**
 * `needsReauth`: a set replaces. A clear removes the mark unless one of its
 * bounds says the mark on disk is NEWER evidence than the clear saw:
 *
 * - `belowGeneration` (after a successful rotation): a failure recorded AT or
 *   ABOVE the generation that healed us is kept — another process's rotation
 *   went bad afterwards.
 * - `failedAgainst` (the self-heal, after reading material the mark does not
 *   name): only a mark recorded against that SAME material — fingerprint and
 *   generation — is removed. A failure another process recorded against the new
 *   material survives, including when this clear rides on a later write.
 */
function mergeNeedsReauth(node: Record<string, unknown>, p: PendingAccount): void {
  if (p.needsReauth?.op === "set") {
    node.needsReauth = p.needsReauth.record;
    return;
  }
  if (p.needsReauth?.op !== "clear") return;
  const { belowGeneration: below, failedAgainst } = p.needsReauth;
  const current = node.needsReauth;
  const failedAt = isRecord(current) ? numberOr(current.failedGeneration, -1) : -1;
  if (below !== undefined && failedAt >= below) return;
  if (
    failedAgainst !== undefined &&
    isRecord(current) &&
    (current.failedFingerprint !== failedAgainst.failedFingerprint ||
      current.failedGeneration !== failedAgainst.failedGeneration)
  ) {
    return;
  }
  delete node.needsReauth;
}

/**
 * The state document, and every rule for changing it.
 *
 * One instance per process (see {@link getStateStore}); a test builds its own
 * with an explicit path and an injected clock.
 */
export class StateStore {
  private readonly file: string;
  private readonly lockFile: string;
  private readonly now: () => number;
  private readonly accountListHas: (provider: AccountProvider, accountId: string) => boolean;
  private readonly coalesceMs: number;
  private readonly lockDeps: FileLockOptions["deps"] | undefined;

  /** The last document read from disk. `null` = re-read on the next answer. */
  private disk: (DiskRead & { version: number }) | null = null;
  private diskVersion = 0;

  /** Marks not yet known to be on disk. Cleared only by a write that landed. */
  private readonly pendingAccounts = new Map<string, PendingAccount>();
  private readonly pendingActive = new Map<AccountProvider, PendingActive>();
  /** A lease on the active account: its `activeAt`, carried by the next write (never one of its own). */
  private readonly pendingActiveAt = new Map<AccountProvider, { accountId: string; at: number }>();
  private pendingVersion = 0;

  /** The merged view, memoized on (disk version, pending version). */
  private view: { key: string; result: StateReadResult } | null = null;

  /** Selection-relevant updates still not on disk, keyed by `${field}:${account}`. */
  private readonly drops = new Map<string, DropRecord>();
  /** Last usage write attempt per `${provider}:${id}`, for coalescing. */
  private readonly lastUsageWrite = new Map<string, number>();
  private flushHookInstalled = false;
  /** The pending version the last `beforeExit` flush attempted, so it cannot loop. */
  private exitFlushVersion = -1;

  constructor(opts: StateStoreOptions = {}) {
    this.file = opts.path ?? statePath();
    this.lockFile = opts.lockPath ?? stateLockFilePath();
    this.now = opts.now ?? (() => Date.now());
    this.accountListHas = opts.accountListHas ?? (() => true);
    this.coalesceMs = opts.coalesceMs ?? COALESCE_MS;
    this.lockDeps = opts.lockDeps;
  }

  // -- read ----------------------------------------------------------------

  /**
   * The document as this process should see it: what is on disk, revalidated
   * against the file's stamp, with this process's pending marks layered on top.
   *
   * Never throws: a caller that cannot read the state must still be able to
   * select an account (ranked last), because refusing to serve a turn over an
   * unreadable diagnostic file would be worse than serving it uninformed.
   * `force` re-reads the file even when its stamp has not moved.
   */
  read(force = false): StateReadResult {
    const disk = this.diskState(force);
    const key = `${disk.version}:${this.pendingVersion}`;
    if (this.view?.key === key) return this.view.result;

    const raw: Record<string, unknown> =
      disk.kind === "ok" ? structuredClone(disk.raw) : { version: 1, providers: {} };
    this.applyPending(raw, false);
    const result: StateReadResult = {
      kind: disk.kind === "ok" ? "ok" : disk.kind === "absent" ? "absent" : "failed",
      state: viewOf(raw),
      ...(disk.kind === "unreadable" || disk.kind === "corrupt" ? { error: disk.error } : {}),
    };
    this.view = { key, result };
    return result;
  }

  /** The on-disk document, re-read only when the file changed or could not be read. */
  private diskState(force: boolean): DiskRead & { version: number } {
    const cached = this.disk;
    if (!force && cached && cached.kind !== "unreadable") {
      const probe = statProbe(this.file);
      const unchanged =
        (cached.kind === "absent" && probe.kind === "absent") ||
        (cached.kind !== "absent" &&
          probe.kind === "present" &&
          sameStamp(cached.stamp, probe.stamp));
      if (unchanged) return cached;
    }
    const read = readDisk(this.file);
    if (read.kind === "unreadable") {
      log(`[accounts] state.json could not be READ: ${read.error}`);
    } else if (read.kind === "corrupt" && !(cached?.kind === "corrupt")) {
      log(`[accounts] state.json is corrupt (${read.error}); ranking every account last`);
    }
    this.disk = { ...read, version: ++this.diskVersion };
    return this.disk;
  }

  /** One account's state, plus whether the read that produced it failed. */
  stateFor(ref: AccountRef): { state: AccountState; failed: boolean } {
    const read = this.read();
    const state = read.state.providers[ref.provider]?.accounts[ref.id] ?? {};
    return { state, failed: read.kind === "failed" };
  }

  /**
   * Who holds each Claude account, from the file alone: what this process has not
   * written is no evidence of ownership. `force` re-reads the file even when its
   * stamp has not moved.
   */
  ownershipSnapshot(opts: { force: boolean }): OwnershipSnapshot {
    const disk = this.diskState(opts.force);
    switch (disk.kind) {
      case "ok":
        return ownershipOfDocument(disk.raw);
      case "absent":
        return { readable: true, accounts: {} };
      default:
        return { readable: false, failure: disk.kind, accounts: {} };
    }
  }

  /**
   * The follow fields, from the file alone, as {@link ownershipSnapshot} reads
   * owners. `force` re-reads the file even when its stamp has not moved.
   */
  followSnapshot(opts: { force: boolean }): FollowSnapshot {
    const disk = this.diskState(opts.force);
    switch (disk.kind) {
      case "ok":
        return { readable: true, ...followOfDocument(disk.raw) };
      case "absent":
        return { readable: true };
      default:
        return { readable: false };
    }
  }

  /** The switcher fields, from the file alone, as {@link followSnapshot} reads the follow ones. */
  switcherSnapshot(opts: { force: boolean }): SwitcherSnapshot {
    const disk = this.diskState(opts.force);
    switch (disk.kind) {
      case "ok":
        return { readable: true, ...switcherOfDocument(disk.raw) };
      case "absent":
        return { readable: true };
      default:
        return { readable: false };
    }
  }

  /** The file this store reads and writes, for a message that names it. */
  path(): string {
    return this.file;
  }

  /** The sticky account id for a provider, or undefined. */
  activeId(provider: AccountProvider): string | undefined {
    return this.read().state.providers[provider]?.active;
  }

  /** Selection-relevant updates this process has not yet managed to persist. */
  dropped(): readonly DropRecord[] {
    return Array.from(this.drops.values());
  }

  // -- the overlay ---------------------------------------------------------

  private pendingFor(ref: AccountRef): PendingAccount {
    const key = accountKey(ref);
    let pending = this.pendingAccounts.get(key);
    if (!pending) {
      pending = { ref };
      this.pendingAccounts.set(key, pending);
    }
    return pending;
  }

  private touched(): void {
    this.pendingVersion++;
  }

  private hasPending(): boolean {
    return (
      this.pendingAccounts.size > 0 || this.pendingActive.size > 0 || this.pendingActiveAt.size > 0
    );
  }

  /**
   * Layer every pending mark onto `doc`.
   *
   * `forDisk` gates the diagnostics only: the same merge runs for the view and
   * for the write, so what this process selects on is what it would persist.
   */
  private applyPending(doc: Record<string, unknown>, forDisk: boolean): void {
    for (const pending of this.pendingAccounts.values()) {
      mergeAccount(accountNode(doc, pending.ref), pending);
    }
    for (const [provider, pending] of this.pendingActive) {
      this.mergeActive(providerNode(doc, provider), provider, pending, forDisk);
    }
    for (const [provider, touch] of this.pendingActiveAt) {
      const node = providerNode(doc, provider);
      if (node.active !== touch.accountId) continue;
      const prior = typeof node.activeAt === "number" ? node.activeAt : 0;
      node.activeAt = Math.max(prior, touch.at);
    }
  }

  /** `active`: compare-and-set, reload-and-reapply, and never a deleted target. */
  private mergeActive(
    node: Record<string, unknown>,
    provider: AccountProvider,
    pending: PendingActive,
    forDisk: boolean
  ): void {
    const current = typeof node.active === "string" ? node.active : undefined;
    const target = this.accountListHas(provider, pending.accountId);
    if (pending.expectedPrevious !== undefined && current !== pending.expectedPrevious && !target) {
      // Reload-and-reapply: another process moved `active` while we decided,
      // and our choice has since been removed from the account list.
      if (forDisk) {
        log(
          `[accounts] not reapplying active=${pending.accountId} for ${provider}: it is no longer in the account list`
        );
      }
      if (current !== undefined && this.accountListHas(provider, current)) node.active = current;
      else delete node.active;
      return;
    }
    if (!target) {
      delete node.active;
      return;
    }
    node.active = pending.accountId;
    if (pending.at !== undefined) node.activeAt = pending.at;
  }

  // -- write ---------------------------------------------------------------

  /**
   * Write every pending mark under the lock, re-reading INSIDE it.
   *
   * Returns true when the write landed, which clears the whole overlay. On any
   * failure to write, the marks STAY pending (still honoured in memory, merged
   * into the next write that lands) and the drop is recorded — loudly unless
   * `coalescible`.
   */
  private async persist(field: string, account: string, coalescible: boolean): Promise<boolean> {
    let outcome: WriteOutcome | { kind: "lock-unavailable" };
    try {
      outcome =
        (await withStateLock(async (handle) => this.writeUnderLock(handle), {
          path: this.lockFile,
          ...(this.lockDeps ? { deps: this.lockDeps } : {}),
        })) ?? ({ kind: "lock-unavailable" } as const);
    } catch (err) {
      // A filesystem fault taking the lock or writing (`ENOSPC`, `EIO`, a
      // read-only HOME) is a diagnostic-state drop like any other, never a
      // request failure: a raw throw here used to fail a lease that already
      // held a usable token, as an unclassified error.
      outcome = { kind: "write-failed", error: err instanceof Error ? err.message : String(err) };
    }

    if (outcome.kind === "written") return true;

    const reason =
      outcome.kind === "lock-unavailable"
        ? "state.lock could not be acquired"
        : outcome.kind === "fenced"
          ? "state.lock was lost before the write"
          : outcome.kind === "unreadable"
            ? `state.json could not be read under the lock, so it was not overwritten (${outcome.error})`
            : outcome.kind === "corrupt-unmovable"
              ? `state.json is corrupt and could not be moved aside, so it was not overwritten (${outcome.error})`
              : outcome.kind === "corrupt-kept"
                ? `state.json is corrupt and may say who holds the Claude accounts, so it was not overwritten (${outcome.error})`
                : `state.json could not be written (${outcome.error})`;
    if (!coalescible) {
      const record: DropRecord = { field, account, reason, at: this.now() };
      this.drops.set(`${field}:${account}`, record);
      log(`[accounts] state not persisted — ${field} for ${account} (${reason})`);
    } else if (outcome.kind !== "lock-unavailable") {
      log(`[accounts] coalesced usage not persisted (${reason}); kept pending`);
    }
    this.installFlushHook();
    return false;
  }

  /** The critical section. Synchronous from here on: nothing can interleave. */
  private writeUnderLock(handle: LockHandle): WriteOutcome {
    // A concurrent call in this process already carried everything pending onto
    // disk while this one waited for the lock: its marks landed, nothing to do.
    if (!this.hasPending()) return { kind: "written" };
    const disk = readDisk(this.file);
    let doc: Record<string, unknown>;
    switch (disk.kind) {
      case "unreadable":
        // NEVER overwrite a file we could not read — it may hold every other
        // account's state. The marks stay pending.
        log(`[accounts] state.json could not be read under the lock: ${disk.error}`);
        return { kind: "unreadable", error: disk.error };
      case "corrupt": {
        if (disk.mayHoldOwners) return { kind: "corrupt-kept", error: disk.error };
        if (!handle.holdsLock()) return { kind: "fenced" };
        const moved = this.quarantine(disk.error);
        if (!moved) return { kind: "corrupt-unmovable", error: disk.error };
        doc = { version: 1, providers: {} };
        break;
      }
      case "absent":
        doc = { version: 1, providers: {} };
        break;
      default:
        doc = disk.raw;
    }

    this.applyPending(doc, true);
    dropRetiredRefusals(doc);

    // The FENCE, immediately before the commit. `state.lock` has no heartbeat
    // and a 10 s stale TTL; a holder suspended past it may have been stolen
    // from, and a stolen-from holder must not rename over its successor's merge.
    // Checked again once the file is flushed, right before the rename: a write
    // that stalled past the TTL lost the lock while it wrote.
    if (!handle.holdsLock()) return { kind: "fenced" };
    let fenced = false;
    try {
      atomicWriteFileSync(this.file, `${JSON.stringify(doc, null, 2)}\n`, {
        mode: 0o600,
        beforePublish: () => {
          if (handle.holdsLock()) return;
          fenced = true;
          throw new Error("state.lock was lost");
        },
      });
    } catch (err) {
      if (fenced) return { kind: "fenced" };
      // Nothing landed: the marks stay pending, as for any other failed write.
      return { kind: "write-failed", error: err instanceof Error ? err.message : String(err) };
    }
    this.pendingLanded();
    return { kind: "written" };
  }

  /** A write that merged every pending mark is on disk. */
  private pendingLanded(): void {
    // Everything pending was merged into what just landed.
    this.pendingAccounts.clear();
    this.pendingActive.clear();
    this.pendingActiveAt.clear();
    this.drops.clear();
    this.touched();
    // Re-read on the next answer rather than trusting our own copy: another
    // process may write between this rename and the next stat.
    this.disk = null;
  }

  /**
   * The only way ownership or the handoff journal changes: `mutate` compares and
   * sets on the document as it is on disk, under `state.lock`. It throws
   * {@link OwnershipConflictError} when the document is not what the change was
   * decided on.
   *
   * Waits at most 1 s for the lock and never past `deadline` (epoch ms, this
   * store's clock). Any failure throws {@link OwnershipNotPersistedError}: the
   * change is discarded, and this process's pending marks stay pending.
   */
  async commitOwnership(
    mutate: (doc: StateDoc) => void,
    opts: { deadline?: number } = {}
  ): Promise<void> {
    const remaining = this.untilDeadline(opts.deadline);
    let done: true | null;
    try {
      done = await withStateLock(
        async (handle): Promise<true> => {
          this.commitUnderLock(handle, mutate, opts.deadline);
          return true;
        },
        {
          path: this.lockFile,
          timeoutMs: Math.min(OWNERSHIP_LOCK_TIMEOUT_MS, remaining),
          ...(this.lockDeps ? { deps: this.lockDeps } : {}),
        }
      );
    } catch (err) {
      if (err instanceof OwnershipNotPersistedError || err instanceof FollowConflictError) {
        throw err;
      }
      throw new OwnershipNotPersistedError(errorText(err), { cause: err });
    }
    if (done === null) throw new OwnershipNotPersistedError("state.lock could not be acquired");
  }

  /**
   * The only way the follow fields change, built like {@link commitOwnership}:
   * `change` gets the fields as they are on disk, under `state.lock`, and
   * returns them as they should be; a field it leaves out is removed. It throws
   * {@link FollowConflictError} when they are not what the change was decided
   * on, which propagates unchanged. Any other failure throws
   * {@link FollowNotPersistedError}. Returns what was written.
   */
  async commitFollow(
    change: (current: FollowState) => FollowState,
    opts: { deadline?: number } = {}
  ): Promise<FollowState> {
    let written: FollowState = {};
    try {
      await this.commitOwnership((doc) => {
        written = change(followOfDocument(doc));
        const node = providerNode(doc, CLAUDE_PROVIDER);
        for (const key of ["follow", "lastFollow", "followSuspended"] as const) {
          if (written[key] === undefined) delete node[key];
          else node[key] = { ...written[key] };
        }
        const refusals = (written.followRefusals ?? []).slice(-FOLLOW_REFUSALS_MAX);
        if (refusals.length === 0) delete node.followRefusals;
        else node.followRefusals = refusals.map((r) => ({ ...r }));
        if (written.switchCompletedAt === undefined) delete node.switchCompletedAt;
        else node.switchCompletedAt = written.switchCompletedAt;
        if (written.loginSavedAt === undefined) delete node.loginSavedAt;
        else node.loginSavedAt = { ...written.loginSavedAt };
        if (written.manualPick === undefined) delete node.manualPick;
        else node.manualPick = { ...written.manualPick };
      }, opts);
    } catch (err) {
      if (err instanceof FollowConflictError) throw err;
      const detail =
        err instanceof OwnershipNotPersistedError
          ? err.message.replace(/^The account ownership change was not saved: /, "")
          : errorText(err);
      throw new FollowNotPersistedError(detail, { cause: err });
    }
    return written;
  }

  /**
   * The only way the switcher fields change, built like {@link commitFollow}:
   * `change` gets them as they are on disk, under `state.lock`, and returns
   * them as they should be; a field it leaves out is removed. This is the
   * compare-and-set the lease rests on: two processes deciding at once are
   * serialised by the lock, and the second sees what the first wrote. Throws
   * {@link FollowNotPersistedError} when nothing was written.
   */
  async commitSwitcher(
    change: (current: SwitcherState) => SwitcherState,
    opts: { deadline?: number } = {}
  ): Promise<SwitcherState> {
    let written: SwitcherState = {};
    try {
      await this.commitOwnership((doc) => {
        written = change(switcherOfDocument(doc));
        const node = providerNode(doc, CLAUDE_PROVIDER);
        if (written.switcher === undefined) delete node.switcher;
        else node.switcher = { ...written.switcher };
        for (const key of ["switchRequests", "requestOutcomes"] as const) {
          const value = written[key];
          if (value === undefined || value.length === 0) delete node[key];
          else node[key] = value.map((entry) => ({ ...entry }));
        }
      }, opts);
    } catch (err) {
      const detail =
        err instanceof OwnershipNotPersistedError
          ? err.message.replace(/^The account ownership change was not saved: /, "")
          : errorText(err);
      throw new FollowNotPersistedError(detail, { cause: err });
    }
    return written;
  }

  /** The ms left until `deadline`; throws when there are none. */
  private untilDeadline(deadline: number | undefined): number {
    if (deadline === undefined) return Number.POSITIVE_INFINITY;
    const remaining = deadline - this.now();
    if (remaining <= 0) throw new OwnershipNotPersistedError("the time for it ran out");
    return remaining;
  }

  /** Synchronous, like {@link writeUnderLock}. */
  private commitUnderLock(
    handle: LockHandle,
    mutate: (doc: StateDoc) => void,
    deadline: number | undefined
  ): void {
    const disk = readDisk(this.file);
    if (disk.kind === "unreadable" || disk.kind === "corrupt") {
      throw new OwnershipNotPersistedError(`state.json is ${disk.kind} (${disk.error})`);
    }
    const doc: StateDoc = disk.kind === "ok" ? disk.raw : { version: 1, providers: {} };
    this.applyPending(doc, true);
    dropRetiredRefusals(doc);
    mutate(doc);
    // The lock and the deadline are checked again once the file is flushed,
    // right before the rename: a write that stalled may have outlived either.
    const fence = () => {
      if (!handle.holdsLock()) throw new OwnershipNotPersistedError("state.lock was lost");
      this.untilDeadline(deadline);
    };
    fence();
    atomicWriteFileSync(this.file, `${JSON.stringify(doc, null, 2)}\n`, {
      mode: 0o600,
      beforePublish: fence,
    });
    this.pendingLanded();
  }

  /**
   * Move a corrupt document aside, keeping it as evidence. Under the lock only.
   * Returns false when it could not be moved — the caller then writes nothing.
   */
  private quarantine(detail: string): boolean {
    let target = `${this.file}.corrupt-${this.now()}`;
    for (let n = 1; existsSync(target); n++) target = `${this.file}.corrupt-${this.now()}-${n}`;
    try {
      renameSync(this.file, target);
      log(`[accounts] state.json was corrupt (${detail}); moved to ${target}`);
      return true;
    } catch (err) {
      log(`[accounts] state.json was corrupt (${detail}); could not move it aside: ${err}`);
      return false;
    }
  }

  /**
   * Record a usage reading.
   *
   * `selectionRelevant` — a threshold crossing — persists immediately; anything
   * else coalesces at one write per `coalesceMs` per account and is flushed on
   * `beforeExit` (or carried by the next write that lands). Overshoot is then
   * bounded by the requests already in flight at the crossing, which is the
   * point of persisting the crossing itself at once.
   */
  noteUsage(ref: AccountRef, usage: UsageSnapshot): void {
    const pending = this.pendingFor(ref);
    pending.usage = newerUsage(pending.usage, usage);
    pending.lastSeenAt = Math.max(pending.lastSeenAt ?? 0, usage.observedAt);
    this.touched();
    this.installFlushHook();
  }

  async recordUsage(
    ref: AccountRef,
    usage: UsageSnapshot,
    opts: { selectionRelevant: boolean } = { selectionRelevant: true }
  ): Promise<boolean> {
    this.noteUsage(ref, usage);
    const key = accountKey(ref);
    if (!opts.selectionRelevant) {
      const last = this.lastUsageWrite.get(key) ?? 0;
      if (this.now() - last < this.coalesceMs) {
        this.installFlushHook();
        return false;
      }
    }
    this.lastUsageWrite.set(key, this.now());
    return this.persist("usage", ref.label, !opts.selectionRelevant);
  }

  /**
   * Mark an account exhausted until `resetAt`. Always selection-relevant, so it
   * is persisted immediately and dropped loudly when it cannot be.
   */
  async markExhausted(
    ref: AccountRef,
    resetAt: number,
    opts: { estimated?: boolean; usage?: UsageSnapshot } = {}
  ): Promise<boolean> {
    const pending = this.pendingFor(ref);
    const estimated = opts.estimated === true;
    const previous = pending.exhausted;
    const at = this.now();
    if (!previous || resetAt > previous.resetAt) {
      pending.exhausted = { resetAt, estimated, at };
    } else if (resetAt === previous.resetAt) {
      pending.exhausted = { resetAt, estimated: previous.estimated && estimated, at };
    }
    if (opts.usage) pending.usage = newerUsage(pending.usage, opts.usage);
    pending.lastSeenAt = Math.max(pending.lastSeenAt ?? 0, this.now());
    this.touched();
    return this.persist("exhaustedUntil", ref.label, false);
  }

  /** Install quota evidence before reporting/persistence can fail. No lock or I/O. */
  noteQuota(
    ref: AccountRef,
    requestId: string,
    observation: QuotaObservation,
    usage?: UsageSnapshot
  ): void {
    const pending = this.pendingFor(ref);
    pending.quota ??= new Map();
    const previous = pending.quota.get(requestId);
    if (!previous || (previous.estimated === true && observation.estimated !== true)) {
      pending.quota.set(requestId, observation);
    } else if (observation.estimated !== true && previous.estimated !== true) {
      pending.quota.set(requestId, {
        at: previous.at,
        resetAt: Math.max(previous.resetAt ?? 0, observation.resetAt ?? 0),
        estimated: false,
      });
    }
    if (usage) pending.usage = newerUsage(pending.usage, usage);
    pending.lastSeenAt = Math.max(pending.lastSeenAt ?? 0, observation.at);
    this.touched();
    this.installFlushHook();
  }

  async markQuota(
    ref: AccountRef,
    requestId: string,
    observation: QuotaObservation,
    usage?: UsageSnapshot
  ): Promise<boolean> {
    this.noteQuota(ref, requestId, observation, usage);
    try {
      return await this.persist("exhaustedUntil", ref.label, false);
    } catch {
      const reason = "quota observation could not be persisted; kept pending";
      this.drops.set(`exhaustedUntil:${ref.label}`, {
        field: "exhaustedUntil",
        account: ref.label,
        reason,
        at: observation.at,
      });
      log(`[accounts] state not persisted — exhaustedUntil for ${ref.label} (${reason})`);
      this.installFlushHook();
      return false;
    }
  }

  /** A failed reporter keeps staged evidence selectable and visible to account status. */
  noteOutcomeFailure(ref: AccountRef): void {
    this.drops.set(`outcome:${ref.label}`, {
      field: "outcome",
      account: ref.label,
      reason: "outcome reporting failed; observation kept pending",
      at: this.now(),
    });
    this.installFlushHook();
  }

  /**
   * Keep when the account's login ends. `at` comes from a stored or an adopted
   * login's fields, so anything but a finite number is ignored, and so is a date
   * no later than the known one. No lock or I/O: the next write carries it.
   * Returns true when there is something to write.
   */
  noteLoginEnds(ref: AccountRef, at: unknown): boolean {
    if (typeof at !== "number" || !Number.isFinite(at)) return false;
    if (numberOr(this.stateFor(ref).state.loginEndsAt, 0) >= at) return false;
    this.pendingFor(ref).loginEndsAt = at;
    this.touched();
    this.installFlushHook();
    return true;
  }

  /** A successful usage observation resets estimation only after its known reset. */
  noteSuccessfulUsage(ref: AccountRef, observedAt: number): void {
    const pending = this.pendingFor(ref);
    pending.successfulUsageAt = Math.max(pending.successfulUsageAt ?? 0, observedAt);
    this.touched();
  }

  /**
   * Clear an exhaustion mark (its window reset, or a login re-armed it).
   *
   * Clears only what this process has SEEN: a mark with a later reset, written
   * by another process after this decision, is newer evidence and survives —
   * including when this clear is carried by a later write. A login uses
   * {@link recordLogin} instead.
   */
  async clearExhausted(ref: AccountRef): Promise<boolean> {
    const seen = this.stateFor(ref).state.exhaustedUntil ?? this.now();
    const pending = this.pendingFor(ref);
    pending.clearExhaustedUpTo = Math.max(pending.clearExhaustedUpTo ?? seen, seen);
    pending.exhausted = undefined;
    this.touched();
    return this.persist("exhaustedUntil", ref.label, false);
  }

  /**
   * Record a login in ONE write: `loginAt` (`opts.at`, the moment the login
   * began) and a clear of the exhaustion mark it saw then (`opts.exhaustedSeen`,
   * else marks resetting by `opts.at`). Usage, quota and exhaustion evidence
   * decided at or before `loginAt` never comes back, in whichever order another
   * process's pending overlay reaches the file; evidence observed after the
   * login lands as usual, including a mark decided after `loginAt` that carries
   * the seen reset. A mark with no decision time goes by the seen reset alone.
   */
  async recordLogin(
    ref: AccountRef,
    opts: { at: number; exhaustedSeen?: number }
  ): Promise<boolean> {
    const pending = this.pendingFor(ref);
    pending.loginAt = Math.max(pending.loginAt ?? 0, opts.at);
    const seen = opts.exhaustedSeen ?? opts.at;
    pending.clearExhaustedUpTo = Math.max(pending.clearExhaustedUpTo ?? seen, seen);
    const mark = pending.exhausted;
    const stale =
      mark !== undefined &&
      (mark.at === undefined ? mark.resetAt <= seen : mark.at <= pending.loginAt);
    if (stale) pending.exhausted = undefined;
    if (pending.usage && pending.usage.observedAt <= pending.loginAt) pending.usage = undefined;
    this.touched();
    return this.persist("loginAt", ref.label, false);
  }

  /**
   * Write `needsReauth`.
   *
   * **Callers must hold that account's refresh gate.** The flag is a sticky
   * statement about material the holder just proved dead; a non-holder writing
   * it can pin off an account the new owner is mid-way through rotating
   * successfully. `token-manager.ts` checks the fence before calling this.
   */
  async setNeedsReauth(ref: AccountRef, record: NeedsReauthRecord): Promise<boolean> {
    this.pendingFor(ref).needsReauth = { op: "set", record };
    this.touched();
    return this.persist("needsReauth", ref.label, false);
  }

  /**
   * Clear `needsReauth` — the material moved, or the user logged in again.
   *
   * `belowGeneration` is the generation that healed the account: only a failure
   * recorded against an OLDER generation is cleared. `failedAgainst` is the
   * baseline of the mark the caller judged stale (`token-manager.ts`'s
   * self-heal): only a mark about that same material is cleared. With neither
   * (a login) the flag is cleared unconditionally.
   *
   * Unlike {@link setNeedsReauth}, this needs no gate: each bound removes only
   * evidence the caller has seen superseded, so it cannot erase a newer failure.
   */
  async clearNeedsReauth(
    ref: AccountRef,
    opts: { belowGeneration?: number; failedAgainst?: ReauthMaterial } = {}
  ): Promise<boolean> {
    this.pendingFor(ref).needsReauth = {
      op: "clear",
      ...(opts.belowGeneration === undefined ? {} : { belowGeneration: opts.belowGeneration }),
      ...(opts.failedAgainst === undefined
        ? {}
        : {
            failedAgainst: {
              failedFingerprint: opts.failedAgainst.failedFingerprint,
              failedGeneration: opts.failedAgainst.failedGeneration,
            },
          }),
    };
    this.touched();
    return this.persist("needsReauth", ref.label, false);
  }

  /**
   * Set the sticky account, compare-and-set on `expectedPrevious`.
   *
   * On a mismatch the change is REAPPLIED against the value read under the lock
   * — and the reapply VALIDATES that the target still exists in the account list. If
   * another process removed it, `active` is cleared instead of being pointed at
   * a deleted account, and the policy's default selection takes over.
   */
  async setActive(
    provider: AccountProvider,
    accountId: string,
    expectedPrevious?: string
  ): Promise<boolean> {
    this.pendingActive.set(provider, {
      accountId,
      ...(expectedPrevious === undefined ? {} : { expectedPrevious }),
      at: this.now(),
    });
    this.touched();
    return this.persist("active", accountId, false);
  }

  /**
   * The active account served another request: its `activeAt` moves to `at`. No write of its
   * own; the next write (the response's usage reading, or the exit flush) carries it, and it
   * lands only while that account is still `active`.
   */
  touchActive(provider: AccountProvider, accountId: string, at: number): void {
    const prior = this.pendingActiveAt.get(provider);
    if (prior && prior.accountId === accountId && prior.at >= at) return;
    this.pendingActiveAt.set(provider, { accountId, at });
    this.touched();
  }

  /**
   * Write everything still pending now. Called on `beforeExit` and by
   * `usage --refresh`. A failure leaves it pending, as any write does.
   */
  async flush(): Promise<void> {
    if (!this.hasPending()) return;
    await this.persist("pending state", "this process", true);
  }

  private installFlushHook(): void {
    if (this.flushHookInstalled) return;
    this.flushHookInstalled = true;
    process.on("beforeExit", () => {
      // One attempt per distinct pending state. A flush that fails leaves the
      // marks pending; re-attempting on every `beforeExit` would keep the event
      // loop alive forever against a lock or file that is not coming back.
      if (!this.hasPending() || this.exitFlushVersion === this.pendingVersion) return;
      this.exitFlushVersion = this.pendingVersion;
      void this.flush();
    });
  }
}

type WriteOutcome =
  | { kind: "written" }
  | { kind: "unreadable"; error: string }
  | { kind: "corrupt-unmovable"; error: string }
  /** It may say who holds the Claude accounts: never replaced. */
  | { kind: "corrupt-kept"; error: string }
  | { kind: "fenced" }
  | { kind: "write-failed"; error: string };

// ---------------------------------------------------------------------------
// Process singleton + the test seam
// ---------------------------------------------------------------------------

let store: StateStore | null = null;
let loggedListUnavailable = false;

/**
 * The process account list, as the `active` validator.
 *
 * An UNREADABLE account list answers "present": the caller made its choice from
 * a successful read moments ago, and the cost of a wrong "present" (an `active`
 * pointer naming a removed account, which matches no candidate and is replaced
 * on the next lease) is smaller than a wrong "absent" (a valid sticky account
 * cleared, and its prompt cache with it).
 */
function processAccountListHas(provider: AccountProvider, accountId: string): boolean {
  try {
    return getAccountRegistry()
      .listAccounts(provider)
      .some((account) => account.id === accountId);
  } catch (err) {
    if (!loggedListUnavailable) {
      loggedListUnavailable = true;
      log(`[accounts] account list unreadable while validating active; keeping the choice: ${err}`);
    }
    return true;
  }
}

export function getStateStore(): StateStore {
  if (!store) store = new StateStore({ accountListHas: processAccountListHas });
  return store;
}

/** {@link StateStore.ownershipSnapshot} of the process state store. */
export function ownershipSnapshot(opts: { force: boolean }): OwnershipSnapshot {
  return getStateStore().ownershipSnapshot(opts);
}

/** {@link StateStore.commitOwnership} on the process state store. */
export function commitOwnership(
  mutate: (doc: StateDoc) => void,
  opts?: { deadline?: number }
): Promise<void> {
  return getStateStore().commitOwnership(mutate, opts);
}

/** Replace (or with `null`, restore) the process state store. */
export function setStateStoreForTests(next: StateStore | null): void {
  store = next;
}

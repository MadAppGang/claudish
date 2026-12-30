/**
 * `AccountPool` — one per provider. Selection, leasing, outcome reporting, and
 * the presence predicate the billing layer reads.
 *
 * ## `hasAnyCredentials()` is CONFIGURATION, never token material
 *
 * > ≥1 enabled account in `config.subscriptionAccounts[provider].accounts`,
 * > OR the legacy `~/.claudish/codex-oauth.json` path present in the account list.
 *
 * It performs no Keychain call, opens no token file and cannot `await`. And it
 * has three properties that each closed a real hole:
 *
 * - **An unreadable store does not lower it.** Revision 1 of the design
 *   (ai-docs/reports/multi-subscription-plan-review-2026-09.md) computed
 *   it from stored token material, which is an I/O question — and the interface
 *   that predicate implements answers I/O failures with `false`, so a locked
 *   Keychain re-opened the metered door the predicate exists to close.
 * - **It may THROW.** An unreadable ACCOUNT LIST is "unknown", and where the answer
 *   decides who pays, unknown must resolve to the safe side. The only way to say
 *   unknown through a boolean is to throw. Typed source failures use the shared
 *   terminal/transient auth verdict, never a metered signature.
 * - **Exhaustion and `needsReauth` do not lower it.** Those are READINESS facts;
 *   this answers a CONFIGURATION question. An exhausted pool must fail visibly,
 *   not fall through to a per-token key.
 *
 * The cost of all three, recorded rather than discovered later: a pooled user can
 * no longer silently degrade to a working metered request, so a claudish bug or
 * an unreadable store becomes a visible failed request instead of an invisible
 * charge. That is the intended direction.
 *
 * ## A Claude account is claudish's only while `state.json` says so
 *
 * Claude Code may hold a Claude account too. Selection, a lease, an exchange and
 * the `needsReauth` self-heal each ask `claudeOwnership` first, and an account
 * claudish does not hold has its token neither read, sent nor refreshed. The one
 * Claude Code holds can still serve a request that carries its own bearer.
 */

import { classifyConnectionError } from "../../handlers/shared/connection-error.js";
import { log } from "../../logger.js";
import { type ItemBinding, claudeCodeItemBinding } from "../claude-code-facts.js";
import { shellWord } from "./account-label.js";
import { getAllowanceService, safeRanker } from "./allowance-service.js";
import type { StrategyName } from "./allowance/types.js";
import { type ClaudeAccountKey, findClaudeRow, sameClaudeAccount } from "./claude-identity.js";
import {
  type Holder,
  type OwnershipSnapshot,
  claudeOwnership,
  mayUseStore,
  parseItemBinding,
  sameItemBinding,
} from "./claude-ownership.js";
import { exchangeFor } from "./exchange.js";
import { recordItemLogin } from "./harness-usage/item-login.js";
import { InboundBindings } from "./inbound-bindings.js";
import { accountRefreshLockPath } from "./paths.js";
import {
  type AccountCandidate,
  type SelectOptions,
  type SelectReason,
  type SelectResult,
  blockerFor,
  isReauthRetryDue,
  isUsageOverThreshold,
  pressure,
  selectAccount,
} from "./policy.js";
import { priorityFor } from "./priority.js";
import { withRefreshGate } from "./refresh-lock.js";
import { type AccountRegistry, codexSourceFailed, getAccountRegistry } from "./registry.js";
import {
  type AccountState,
  type FollowState,
  OwnershipConflictError,
  type StateDoc,
  type StateStore,
  claudeAccountNode,
  getStateStore,
} from "./state-store.js";
import { stickyAccountOf } from "./sticky-account.js";
import {
  type AccessTokenResult,
  type GetAccessTokenOptions,
  TokenManager,
  type TokenManagerOptions,
} from "./token-manager.js";
import { type TokenStore, nonBlockingReads, storeFor } from "./token-store.js";
import {
  type AccountBlocker,
  type AccountLeaseFailure,
  type AccountOutcome,
  type AccountProvider,
  type AccountRecord,
  type AccountRef,
  type AccountSelectionContext,
  type AccountsError,
  AllAccountsExhaustedError,
  type AllowanceSelectionHint,
  NeedsReauthError,
  NoUsableAccountError,
  PersistOutcomeUnknownError,
  RefreshUnavailableError,
  type UsageSnapshot,
  buildExhaustedMessage,
  buildUnusableMessage,
  defaultSwitchAtFor,
  isAccountsError,
  sameAccount,
} from "./types.js";

/** What a request is handed: a token, and the account it belongs to. */
export interface AccountLease {
  account: AccountRef;
  accessToken: string;
  /** From the leased token record, never the config's display identity. */
  accountId?: string;
  selectionContext?: AccountSelectionContext;
  /** Why the policy chose it — logged, and shown by `usage`. */
  reason: SelectReason;
}

/** The request's own Claude login bearer, by fingerprint, and the item it comes from. */
export interface InboundFor {
  item: ItemBinding;
  inboundFingerprint: string;
}

/**
 * What a native request is handed: one of claudish's own tokens, or its own bearer,
 * forwarded as it came because the account it belongs to was selected.
 */
export type NativeLease =
  | (AccountLease & { source: "store"; selectionContext: AccountSelectionContext })
  | {
      source: "inbound";
      account: AccountRef;
      selectionContext: AccountSelectionContext;
      reason: SelectReason;
    };

/** What `AccountPool.bindInbound` found out about a bearer. */
export type InboundBinding =
  /** The account Claude Code holds in the item, so its requests are pooled from now on. */
  | { kind: "bound"; account: AccountRef }
  /** Another account, registered or not. */
  | { kind: "elsewhere" };

export interface AcquireOptions {
  exclude?: AccountRef[];
  pin?: AccountRef;
  forceRefresh?: boolean;
  /**
   * The bearer the vendor just rejected (the 401 re-sign). Passed to the token
   * manager so the forced refresh replaces THAT token rather than returning it.
   */
  rejectedAccessToken?: string;
  selectionContext?: AccountSelectionContext;
}

/** With `inboundFor`, the account that bearer belongs to can serve without a token. */
type PoolQuery = AcquireOptions & { inboundFor?: InboundFor };

interface PoolEvaluation {
  records: AccountRecord[];
  candidates: AccountCandidate[];
  options: SelectOptions;
  selection: SelectResult;
  /** True when the allowance model's ranker took part (`strategy` `ebr`/`lookahead`, no pin). */
  ranked: boolean;
}

/**
 * How long a failed lease keeps an account at the back of the queue.
 *
 * Deprioritised, not blocked: a single-account pool still tries it on the next
 * request (the gate holder may have finished), while a pool with a healthy
 * second account stops paying the failed one's 20 s gate wait on every request.
 */
export const LEASE_FAILURE_DEPRIORITIZE_MS = 60_000;

/**
 * The token options for the account the policy chose. A forced refresh belongs
 * to the account the caller PINNED; a pin the policy could not honour must not
 * force-refresh some other account.
 */
function tokenOptionsFor(opts: AcquireOptions, reason: SelectReason): GetAccessTokenOptions {
  if (opts.pin && reason !== "pinned") return {};
  return {
    ...(opts.forceRefresh ? { forceRefresh: true } : {}),
    ...(opts.rejectedAccessToken ? { rejectedAccessToken: opts.rejectedAccessToken } : {}),
  };
}

/**
 * The per-account blocker a lease failure becomes, or `null` for an error that
 * is not about THIS account (an unreadable account list, a bug) — those
 * propagate instead of being tried around.
 */
/**
 * The row was removed, disabled or rebound while its lease waited on the gate.
 * Still a `NoUsableAccountError` for a pin (that account cannot serve); for any
 * other lease it is a per-account blocker, so the next account is tried.
 */
class AccountChangedDuringLeaseError extends NoUsableAccountError {}

/**
 * The row was rebound to another STORE only — same id, same identity, still
 * enabled — while its lease ran: the legacy Codex file moved into the Keychain
 * (MTL-372). The account still serves, from its new store, so this is
 * transient (503) for a pin as well: the same-hop retry leases the same id on
 * the new store and keeps the pin. A terminal 401 here would walk a bare chain
 * from a live subscription onto a metered hop.
 */
class AccountStoreMovedDuringLeaseError extends RefreshUnavailableError {
  constructor(label: string) {
    super("account store moved while leasing", `${label} now reads from its new store; retry`);
  }
}

/**
 * The account list could not be read just now, so the registry served its
 * last-known-good copy, and that copy may predate the legacy file move
 * (MTL-372). Two leases cannot go on from it:
 *
 * - an EMPTY store: the copy may still name the emptied store, so "needs a
 *   login" (terminal 401, which walks a bare chain to a metered hop) is
 *   unproven;
 * - an exchange of a `legacy-codex-file` row: the move may have published the
 *   Keychain row and crashed before deleting the file, so the file's refresh
 *   token is the one the Keychain copy also holds. Exchanging it rotates the
 *   token under a row the list no longer names, and the Keychain copy dies.
 *
 * Transient (503), pin included; it is recorded like any unavailable lease, so
 * an unpinned lease tries the next account. No journal is written and no
 * exchange is made.
 */
class AccountListUnreadableDuringLeaseError extends RefreshUnavailableError {
  constructor(label: string, configPath: string, what = "its store is empty") {
    super(
      "account list could not be read",
      `${label}: ${what} and ${configPath} could not be read; retry`
    );
  }
}

/** `tryLease`'s answer for an unpinned store-only move: lease the same id again. */
const STORE_MOVED = Symbol("store-moved");

/**
 * `tryLease`'s answer when the lease could not even be attempted (an empty
 * store while the account list cannot be read): blocked for this request, but
 * no credential was tried, so it is not a re-auth attempt.
 */
const NOT_ATTEMPTED = Symbol("not-attempted");

/**
 * The pool's re-auth attempt stamp per account: one committed value, plus the
 * stamps of leases still in flight.
 *
 * A lease stamps the row before it awaits, so a concurrent request sees the
 * attempt and the `needsReauth` retry schedule counts it. A lease that turns
 * out to have tried no credential (a store-only move, an unreadable account
 * list) withdraws its stamp. Withdrawal removes ONLY that lease's mark: a
 * saved-and-put-back previous value would, under two overlapping acquires,
 * put the other lease's in-flight stamp back as if it had been committed, and
 * a due retry would then read "attempted just now" with nothing attempted.
 */
class ReauthAttemptStamps {
  private readonly committed = new Map<string, number>();
  private readonly inFlight = new Map<string, Set<{ at: number }>>();

  /** The latest stamp, committed or in flight. */
  get(id: string): number | undefined {
    let latest = this.committed.get(id);
    for (const mark of this.inFlight.get(id) ?? []) {
      if (latest === undefined || mark.at > latest) latest = mark.at;
    }
    return latest;
  }

  /** Every account's latest stamp, for a request's selection context. */
  snapshot(): Map<string, number> {
    const out = new Map<string, number>();
    for (const id of new Set([...this.committed.keys(), ...this.inFlight.keys()])) {
      const at = this.get(id);
      if (at !== undefined) out.set(id, at);
    }
    return out;
  }

  /** Stamp a lease in flight; it settles exactly once, by `commit` or `restore`. */
  begin(id: string, at: number): { commit: () => void; restore: () => void } {
    const mark = { at };
    let marks = this.inFlight.get(id);
    if (!marks) {
      marks = new Set();
      this.inFlight.set(id, marks);
    }
    marks.add(mark);
    /** False when `clear` already dropped the mark. */
    const withdraw = (): boolean => {
      const current = this.inFlight.get(id);
      if (!current?.delete(mark)) return false;
      if (current.size === 0) this.inFlight.delete(id);
      return true;
    };
    return {
      commit: () => {
        if (!withdraw()) return;
        const previous = this.committed.get(id);
        if (previous === undefined || at > previous) this.committed.set(id, at);
      },
      restore: () => {
        withdraw();
      },
    };
  }

  /**
   * A healed mark: its retry clock is gone, committed and in flight. A lease
   * still in flight then settles without stamping, as it did when the stamp
   * was a plain map entry deleted under it.
   */
  clear(id: string): void {
    this.committed.delete(id);
    this.inFlight.delete(id);
  }
}

/** The vendor account a row is bound to, as one string: a Claude login is account and organization. */
function vendorAccountKey(record: AccountRecord): string {
  return record.provider === "native-anthropic"
    ? `${record.identity.accountUuid ?? ""}/${record.identity.organizationUuid ?? ""}`
    : (record.identity.chatgptAccountId ?? "");
}

/** Both rows name the same vendor account, which a login to another account changes. */
function sameVendorAccount(a: AccountRecord, b: AccountRecord): boolean {
  return a.provider === "native-anthropic"
    ? sameClaudeAccount(a.identity, b.identity) ||
        (a.identity.accountUuid === undefined && b.identity.accountUuid === undefined)
    : a.identity.chatgptAccountId === b.identity.chatgptAccountId;
}

/**
 * Is `current` the same live account as `leased`, rebound only to another store?
 * Disabled, removed and identity-changed rows are not: those stay terminal for a pin.
 */
function isStoreOnlyMove(leased: AccountRecord, current: AccountRecord | undefined): boolean {
  return (
    current !== undefined &&
    current.id === leased.id &&
    current.enabled &&
    current.store !== leased.store &&
    sameVendorAccount(current, leased)
  );
}

function leaseFailureBlocker(ref: AccountRef, err: unknown): AccountBlocker | null {
  if (err instanceof AccountChangedDuringLeaseError) {
    return {
      kind: "unavailable",
      ref,
      reason: "account changed while leasing",
      upstreamStatus: 503,
    };
  }
  if (err instanceof NeedsReauthError) {
    const recorded = err.blockers.find((b) => b.kind === "needs-reauth");
    return {
      kind: "needs-reauth",
      ref,
      reason:
        recorded?.kind === "needs-reauth" && recorded.reason
          ? recorded.reason
          : "no stored credential",
    };
  }
  if (err instanceof RefreshUnavailableError) {
    return {
      kind: "unavailable",
      ref,
      reason: err.reason,
      upstreamStatus: err.upstreamStatus,
      ...(err.detail ? { detail: err.detail } : {}),
    };
  }
  if (err instanceof PersistOutcomeUnknownError) {
    return {
      kind: "unavailable",
      ref,
      reason: "a token rotation's persist outcome is unknown",
      upstreamStatus: err.upstreamStatus,
    };
  }
  return null;
}

/** One row of `usage`. */
export interface AccountDescription {
  ref: AccountRef;
  record: AccountRecord;
  state: AccountState;
  /** True when the state READ failed — "unknown", not "fresh". */
  stateFailed: boolean;
  isActive: boolean;
  /** 0..1, or null when nothing is known. */
  pressure: number | null;
  eligible: boolean;
  blocker: AccountBlocker | null;
  store: string;
  /** Who holds it. Claude accounts only. */
  holder?: Holder;
}

export interface PoolDescription {
  provider: AccountProvider;
  accounts: AccountDescription[];
  switchAt: number;
  switchAtByWindow: Record<string, number>;
  /** The selection strategy in config (`sticky` when unset), allowance §2.5. */
  strategy: StrategyName;
  /** The order selection fills accounts in (`priority.ts`: pinned, else measured); absent: config order. */
  priority?: readonly string[];
  /** The order is the user's pin. */
  priorityPinned?: boolean;
  poolEnabled: boolean;
  /** Selection-relevant state updates this process could not persist. */
  dropped: readonly { field: string; account: string; reason: string }[];
  /** Account-list source states — `usage` must be able to SAY "failed". */
  sources: ReturnType<AccountRegistry["sources"]>;
  /** What an unknown holder's remedy depends on. Claude accounts only. */
  ownership?: {
    statePath: string;
    failure?: OwnershipSnapshot["failure"];
    /** Claude Code holds one of the rows in the item it uses here. */
    heldHere: boolean;
  };
}

export interface AccountPoolOptions {
  registry?: AccountRegistry;
  state?: StateStore;
  now?: () => number;
  /** Override the store for every account (tests hand in a fake). */
  storeFactory?: (record: AccountRecord) => TokenStore;
  env?: NodeJS.ProcessEnv;
}

/** The vendor name used in the pinned exhaustion message. */
function vendorName(provider: AccountProvider): string {
  return provider === "openai-codex" ? "Codex" : "Claude";
}

/** The command that re-logs in one account, named in the pinned message. */
function loginCommandFor(ref: AccountRef): string {
  const vendor = ref.provider === "openai-codex" ? "codex" : "claude";
  return `claudish login ${vendor} ${shellWord(ref.label)}`;
}

/** No ownership changes under an open handoff but the handoff's own. */
function refuseOpenHandoff(doc: StateDoc): void {
  if (doc.handoff !== undefined && doc.handoff !== null) {
    throw new OwnershipConflictError("a handoff is open");
  }
}

/** Selection-observation bugs are never a newly metered unknown auth failure. */
function rethrowSelectionFailure(err: unknown): never {
  if (classifyConnectionError(err) || isAccountsError(err)) throw err;
  throw new RefreshUnavailableError(
    "account selection unavailable",
    err instanceof Error ? err.message : String(err)
  );
}

export class AccountPool {
  readonly provider: AccountProvider;
  private readonly registry: AccountRegistry;
  private readonly state: StateStore;
  private readonly now: () => number;
  private readonly storeFactory: (record: AccountRecord) => TokenStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly managers = new Map<string, TokenManager>();
  /** Last refresh attempt per account, for the `needsReauth` retry schedule. */
  private readonly lastReauthAttempt = new ReauthAttemptStamps();
  /** The last failed lease per account, which deprioritises it for a while. */
  private readonly leaseFailures = new Map<string, AccountLeaseFailure>();
  /** The Claude login bearers this process has met. */
  private readonly inboundBindings = new InboundBindings();

  constructor(provider: AccountProvider, opts: AccountPoolOptions = {}) {
    this.provider = provider;
    this.registry = opts.registry ?? getAccountRegistry();
    this.state = opts.state ?? getStateStore();
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? (() => Date.now());
    this.storeFactory = opts.storeFactory ?? ((record) => storeFor(record.store, this.env));
  }

  /**
   * **The presence fact.** See the header — configuration only, may throw
   * `AccountListUnavailableError`, and neither exhaustion nor an unreadable token
   * store may lower it.
   */
  hasAnyCredentials(): boolean {
    return this.registry.hasConfiguredAccounts(this.provider);
  }

  /** Every configured account, in config order. */
  accounts(): AccountRecord[] {
    return this.registry.listAccounts(this.provider);
  }

  private refOf(record: AccountRecord): AccountRef {
    return { provider: this.provider, id: record.id, label: record.label };
  }

  /**
   * Capture process ranking facts once; another request cannot change this map.
   *
   * `allowance` builds the request's thread hint (§2.2). It runs only while the
   * provider's `strategy` is `ebr` or `lookahead`, so a sticky pool pays for no
   * hashing, and a throw from it leaves the hint absent.
   */
  createSelectionContext(allowance?: () => AllowanceSelectionHint): AccountSelectionContext {
    const context: AccountSelectionContext = {
      provider: this.provider,
      failed: new Map(),
      leaseFailures: new Map(this.leaseFailures),
      reauthAttempts: this.lastReauthAttempt.snapshot(),
    };
    if (allowance && this.allowanceStrategyOn()) {
      try {
        context.allowance = allowance();
      } catch {
        /* advisory: no hint, the ranker sees an unknown thread */
      }
    }
    return context;
  }

  /** `strategy` is `ebr` or `lookahead`. Never throws: an unreadable list reads as sticky. */
  private allowanceStrategyOn(): boolean {
    try {
      const strategy = this.registry.snapshot(this.provider).settings[this.provider]?.strategy;
      return strategy !== undefined && strategy !== "sticky";
    } catch {
      return false;
    }
  }

  // -- who holds a Claude account ------------------------------------------

  private ownership(force: boolean): OwnershipSnapshot {
    const snapshot = this.state.ownershipSnapshot({ force });
    this.inboundBindings.learn(snapshot);
    return snapshot;
  }

  /** May claudish use its own copy of this account? Always, for a Codex account. */
  private ownedByClaudish(ref: AccountRef, force: boolean): boolean {
    return (
      this.provider !== "native-anthropic" ||
      mayUseStore(claudeOwnership(this.ownership(force), ref))
    );
  }

  /**
   * The access token of row `id`, for a read of that account's own usage: its
   * stored login through its token manager (a refresh included), only while
   * claudish holds it. Ownership is read before the store, so a row Claude Code
   * holds, or whose holder is unknown, is answered null with its store untouched.
   * Changes nothing about selection: no active account, no lease failure.
   */
  async ownAccessToken(id: string): Promise<string | null> {
    const record = this.accounts().find((a) => a.id === id);
    if (!record) return null;
    const ref = this.refOf(record);
    if (!this.ownedByClaudish(ref, true)) return null;
    const token = await this.managerFor(record).getAccessToken(ref);
    return this.ownedByClaudish(ref, true) ? token.accessToken : null;
  }

  /**
   * The token of the account the next request would lease, for a read of that
   * account's own data before any request. Codex only: a Claude row may be held by
   * Claude Code, and this checks no owner. Null when no account can serve.
   *
   * It chooses as {@link acquire} does (the heal, the selection, the next account
   * after a failed login, the same account after a store-only move) and selects
   * nothing: no active account, no lease failure. An expired token is refreshed as a
   * request would refresh it, and an exchange sent is stamped as the account's re-auth
   * attempt, so the next request does not repeat a retry that just failed. A connection
   * failure is thrown.
   *
   * The opt-in `ebr` and `lookahead` strategies rank by the request's thread and size,
   * which no launch has, so under them the request can lease another account.
   *
   * The stores are read without blocking the event loop. Once `expired` answers true,
   * no further account is read; what is already in progress ends and is saved.
   */
  async peekSelectedToken(expired: () => boolean = () => false): Promise<{
    account: AccountRef;
    accessToken: string;
    accountId?: string;
  } | null> {
    if (this.provider !== "openai-codex") return null;
    const context = this.createSelectionContext();
    await this.healReauthMarks(context, undefined, { expired });
    const passes = this.accounts().length + 1;
    let storeMovesLeft = passes;
    for (let pass = 0; pass < passes && !expired(); pass++) {
      const { selection } = this.evaluate({}, context);
      if (selection.kind === "none") return null;
      const { ref } = selection.candidate;
      const token = await this.peekToken(ref, context);
      if (token === STORE_MOVED) {
        if (storeMovesLeft-- > 0) pass--;
      } else if (token) {
        const { accountId } = token.record;
        return {
          account: ref,
          accessToken: token.accessToken,
          ...(accountId ? { accountId } : {}),
        };
      }
    }
    return null;
  }

  /** One read for {@link peekSelectedToken}; a failure is recorded in `context` alone. */
  private async peekToken(
    ref: AccountRef,
    context: AccountSelectionContext
  ): Promise<AccessTokenResult | typeof STORE_MOVED | null> {
    const row = () => this.accounts().find((a) => a.id === ref.id);
    const record = row();
    let blocker: AccountBlocker | null = null;
    if (record?.enabled) {
      try {
        const token = await this.peekManagerFor(record).getAccessToken(ref);
        const current = row();
        if (current?.enabled && current.store === record.store) return token;
      } catch (err) {
        if (classifyConnectionError(err)) throw err;
        blocker = leaseFailureBlocker(ref, err);
        if (!blocker) throw err;
      }
      if (isStoreOnlyMove(record, row())) return STORE_MOVED;
    }
    context.failed.set(
      ref.id,
      blocker ?? {
        kind: "unavailable",
        ref,
        reason: "account changed while its token was read",
        upstreamStatus: 503,
      }
    );
    return null;
  }

  /** The one row Claude Code holds in `item`; none when several say so. */
  private heldRow(
    records: AccountRecord[],
    snapshot: OwnershipSnapshot,
    item: ItemBinding
  ): AccountRecord | null {
    const held = records.filter((record) => {
      const holder = claudeOwnership(snapshot, this.refOf(record));
      return holder.kind === "claude-code" && sameItemBinding(holder.item, item);
    });
    return held.length === 1 ? (held[0] as AccountRecord) : null;
  }

  /** The held row the bearer is known to belong to. */
  private servableRow(
    records: AccountRecord[],
    snapshot: OwnershipSnapshot,
    inboundFor: InboundFor
  ): AccountRecord | null {
    const row = this.heldRow(records, snapshot, inboundFor.item);
    if (!row) return null;
    const account = this.inboundBindings.accountOf(inboundFor.inboundFingerprint);
    return account === row.id ? row : null;
  }

  /**
   * The rows and their owners, or null when the pool takes no part in a native
   * request: no row, disabled, or either document unreadable. The request then
   * goes out on the user's own login, so unreadable never means another payer.
   */
  private nativePool(
    force: boolean
  ): { records: AccountRecord[]; snapshot: OwnershipSnapshot } | null {
    let list: ReturnType<AccountRegistry["snapshot"]>;
    try {
      list = this.registry.snapshot(this.provider);
    } catch {
      return null;
    }
    const records = list.accounts[this.provider];
    if (list.config.state === "failed" || records.length === 0) return null;
    if (list.settings[this.provider]?.enabled === false) return null;
    const snapshot = this.ownership(force);
    return snapshot.readable ? { records, snapshot } : null;
  }

  /** The account a bearer is attributed to: the one Claude Code holds in its item. */
  attributeInbound(inboundFor: InboundFor): AccountRef | null {
    const native = this.nativePool(false);
    const row = native && this.servableRow(native.records, native.snapshot, inboundFor);
    if (!row) return null;
    // Which account the item held at this request, for the transcript feeder.
    recordItemLogin({
      binding: inboundFor.item,
      accountId: row.id,
      cause: "inbound",
      env: this.env,
    });
    return this.refOf(row);
  }

  /**
   * The account a bearer is known to belong to, held or not: bound in this
   * process or named by `state.json`. Null when nothing is known.
   */
  boundAccountOf(inboundFor: InboundFor): string | null {
    const native = this.nativePool(false);
    if (!native) return null;
    return this.inboundBindings.accountOf(inboundFor.inboundFingerprint) ?? null;
  }

  /** The follow fields of `state.json`, from a cached read; null when it cannot be read. */
  followState(): FollowState | null {
    const followed = this.state.followSnapshot({ force: false });
    if (!followed.readable) return null;
    const { readable: _readable, ...state } = followed;
    return state;
  }

  /**
   * What the automatic follow reads about the account list and the state, from
   * cached reads: the follow setting, the number of accounts, H's exhaustion and
   * the follow fields. Null when either document cannot be read.
   */
  nativeFollowFacts(held: AccountRef): {
    setting: "on" | "off" | undefined;
    accounts: number;
    heldExhaustedUntil: number | undefined;
    /** H's latest usage reading: its own maximum and a 100% window are read on it. */
    heldUsage: UsageSnapshot | null;
    /** H's own maximum per window slot, when it has one. */
    heldMaxUsageByWindow: Record<string, number> | undefined;
    /** The pool's switch-at values as configured (not defaulted): H is spent at them too. */
    shared: { switchAt?: number; switchAtByWindow?: Record<string, number> };
    state: FollowState;
    /** The order the rule fills: pinned, else measured, else config order. */
    priority: readonly string[];
    /** An account's latest usage reading: its weekly refill places it in the switching order. */
    usageOf(id: string): UsageSnapshot | null;
  } | null {
    const native = this.nativePool(false);
    const state = this.followState();
    if (!native || !state) return null;
    let setting: "on" | "off" | undefined;
    let shared: { switchAt?: number; switchAtByWindow?: Record<string, number> } = {};
    let priority: readonly string[] | undefined;
    try {
      const entry = this.registry.snapshot(this.provider).settings[this.provider];
      setting = entry?.follow;
      priority = priorityFor(this.provider, entry?.priority, this.env);
      shared = {
        ...(entry?.switchAt !== undefined ? { switchAt: entry.switchAt } : {}),
        ...(entry?.switchAtByWindow ? { switchAtByWindow: entry.switchAtByWindow } : {}),
      };
    } catch {
      return null;
    }
    const heldState = this.state.stateFor(held).state;
    return {
      setting,
      accounts: native.records.length,
      heldExhaustedUntil: heldState.exhaustedUntil,
      heldUsage: heldState.usage ?? null,
      heldMaxUsageByWindow: native.records.find((record) => record.id === held.id)
        ?.maxUsageByWindow,
      shared,
      state,
      priority: priority ?? native.records.map((record) => record.id),
      usageOf: (id) =>
        this.state.stateFor({ provider: this.provider, id, label: id }).state.usage ?? null,
    };
  }

  /**
   * May a native lease still sign, right before its request goes out? A store
   * lease was decided on who held its account when it was selected; the
   * selection then awaited, and an ownership commit in that time (a switch of
   * another Claude Code's login to it) leaves the copy Claude Code's. So the
   * owners are read again from disk, and the row must still be configured as
   * leased. An inbound lease signs with the request's own bearer: always.
   */
  nativeLeaseHeld(lease: NativeLease): boolean {
    if (lease.source === "inbound") return true;
    let rows: AccountRecord[];
    try {
      rows = this.accounts();
    } catch {
      return false;
    }
    const row = rows.find((record) => record.id === lease.account.id);
    return row?.enabled === true && this.ownedByClaudish(lease.account, true);
  }

  /**
   * Should the account of this bearer be read now? True starts the attempt, which
   * `endInboundBind` ends. One per bearer, and none while a handoff is open.
   */
  beginInboundBind(inboundFor: InboundFor): boolean {
    const native = this.nativePool(false);
    if (!native || native.snapshot.handoff) return false;
    return this.inboundBindings.begin(inboundFor.inboundFingerprint, this.now());
  }

  endInboundBind(inboundFor: InboundFor, succeeded: boolean): void {
    this.inboundBindings.end(inboundFor.inboundFingerprint, succeeded, this.now());
  }

  /**
   * Record that the bearer belongs to the login `key` (account and organization).
   *
   * The account held in the item: the bearer is bound to it. Another registered
   * account that claudish held: Claude Code was signed in to it, so it stops being
   * claudish's, under its refresh gate. Any other: kept in this process only.
   * Throws when a commit did not land.
   */
  async bindInbound(inboundFor: InboundFor, key: ClaudeAccountKey): Promise<InboundBinding> {
    const native = this.nativePool(true);
    if (!native || native.snapshot.handoff) {
      throw new OwnershipConflictError("the accounts changed while it was read");
    }
    const { records, snapshot } = native;
    const { item, inboundFingerprint } = inboundFor;
    const row = findClaudeRow(records, key);
    if (!row) {
      this.inboundBindings.remember(inboundFingerprint, null);
      return { kind: "elsewhere" };
    }
    const ref = this.refOf(row);
    if (claudeOwnership(snapshot, ref).kind !== "claude-code") {
      await this.giveUpRow(row, snapshot.accounts[row.id]?.owner, inboundFingerprint);
      this.inboundBindings.remember(inboundFingerprint, row.id);
      return { kind: "elsewhere" };
    }
    const held = this.heldRow(records, snapshot, item);
    if (held?.id === row.id) {
      await this.state.commitOwnership((doc) => {
        refuseOpenHandoff(doc);
        const node = claudeAccountNode(doc, row.id);
        const current = parseItemBinding(node.heldItem);
        if (node.owner !== "claude-code" || !current || !sameItemBinding(current, item)) {
          throw new OwnershipConflictError(`${row.label} is no longer held by Claude Code`);
        }
        node.boundAccess = inboundFingerprint;
      });
    }
    this.inboundBindings.remember(inboundFingerprint, row.id);
    return held?.id === row.id ? { kind: "bound", account: ref } : { kind: "elsewhere" };
  }

  /** Claude Code is signed in to a row claudish held: nobody is known to hold it now. */
  private async giveUpRow(
    row: AccountRecord,
    owner: AccountState["owner"],
    inboundFingerprint: string
  ): Promise<void> {
    await withRefreshGate(
      row.provider,
      row.id,
      () =>
        this.state.commitOwnership((doc) => {
          refuseOpenHandoff(doc);
          const node = claudeAccountNode(doc, row.id);
          if (node.owner !== owner) {
            throw new OwnershipConflictError(`the owner of ${row.label} changed`);
          }
          node.owner = undefined;
          node.heldItem = undefined;
          node.boundAccess = inboundFingerprint;
        }),
      { path: accountRefreshLockPath(row, this.env) }
    );
  }

  /** One registry read, one shared-state read, one evaluation time. No token I/O. */
  private evaluate(opts: PoolQuery, context: AccountSelectionContext): PoolEvaluation {
    try {
      if (context.provider !== this.provider)
        throw new Error("selection context belongs to another claudish provider");
      const snapshot = this.registry.snapshot(this.provider);
      const records = snapshot.accounts[this.provider];
      const settings = snapshot.settings[this.provider];
      const priority = priorityFor(this.provider, settings?.priority, this.env);
      const now = this.now();
      const read = this.state.read();
      const providerState = read.state.providers[this.provider];
      const ownership = this.provider === "native-anthropic" ? this.ownership(false) : null;
      const servable =
        ownership && opts.inboundFor ? this.servableRow(records, ownership, opts.inboundFor) : null;
      // The sticky account (`stickyAccountOf`): the Claude pool's active one while it served
      // recently, else the account this request's own login is spending. Codex: `active`.
      const sticky =
        this.provider === "native-anthropic"
          ? stickyAccountOf({
              active: providerState?.active ?? null,
              activeAt: providerState?.activeAt ?? null,
              spending: null,
              held: servable?.id ?? null,
              now,
            })
          : (providerState?.active ?? null);
      const candidates = records.map((record, order) => {
        const holder = ownership && claudeOwnership(ownership, this.refOf(record));
        const state = providerState?.accounts[record.id] ?? {};
        const retryDue = isReauthRetryDue(
          state.needsReauth,
          context.reauthAttempts.get(record.id) ?? state.needsReauth?.since ?? 0,
          now
        );
        const failure = context.leaseFailures.get(record.id);
        return {
          ref: this.refOf(record),
          order,
          enabled: record.enabled,
          usage: state.usage ?? null,
          usageFailed: read.kind === "failed",
          isActive: sticky !== null && sticky === record.id,
          exhaustedUntil: state.exhaustedUntil,
          exhaustedEstimated: state.exhaustedEstimated,
          needsReauth: state.needsReauth && !retryDue ? state.needsReauth : null,
          recentCredentialFailure:
            failure !== undefined && now - failure.at < LEASE_FAILURE_DEPRIORITIZE_MS,
          ...(holder?.kind === "claude-code" ? { heldByClaudeCode: true } : {}),
          ...(holder?.kind === "unknown" ? { ownershipUnknown: holder.reason } : {}),
          ...(servable?.id === record.id ? { servableByInbound: true } : {}),
          ...(record.maxUsageByWindow ? { maxUsageByWindow: record.maxUsageByWindow } : {}),
        } satisfies AccountCandidate;
      });
      const options: SelectOptions = {
        now,
        switchAt: settings?.switchAt ?? defaultSwitchAtFor(this.provider),
        switchAtByWindow: settings?.switchAtByWindow ?? {},
        exclude: [...(opts.exclude ?? []), ...Array.from(context.failed.values(), (b) => b.ref)],
        ...(opts.pin ? { pin: opts.pin } : {}),
        ...(priority && !opts.pin ? { priority } : {}),
        ...(this.provider === "native-anthropic" ? { stayWhenAllOver: true } : {}),
      };
      // The allowance model (§2.3). Absent `strategy` or `sticky` adds nothing,
      // so `selectAccount` runs the same code path as before the model existed.
      // `safeRanker` is total: it can decline, never throw.
      const ranked =
        settings?.strategy !== undefined && settings.strategy !== "sticky" && !opts.pin;
      const rank = ranked
        ? safeRanker(this.provider, context.allowance ?? null, options)
        : undefined;
      const selectOptions: SelectOptions = rank ? { ...options, rank } : options;
      const selection = selectAccount(candidates, selectOptions);
      return { records, candidates, options, selection, ranked: rank !== undefined };
    } catch (err) {
      return rethrowSelectionFailure(err);
    }
  }

  /** Read-only capacity query. Never leases, heals, refreshes or writes active. */
  errorIfNoEligible(opts: PoolQuery = {}): AccountsError | null {
    try {
      const context = opts.selectionContext ?? this.createSelectionContext();
      const evaluation = this.evaluate(opts, context);
      return evaluation.selection.kind === "none"
        ? this.noEligibleError(evaluation, context)
        : null;
    } catch (err) {
      return rethrowSelectionFailure(err);
    }
  }

  private settings() {
    return this.registry.settingsFor(this.provider);
  }

  /**
   * Choose an account and hand back a usable token.
   *
   * **A per-account credential failure is tried around, not propagated.** When
   * the chosen account's token cannot be had — it needs a login
   * (`NeedsReauthError`), its refresh is unavailable (`RefreshUnavailableError`),
   * or a rotation's persist outcome is unknown (`PersistOutcomeUnknownError`) —
   * the account is recorded (and deprioritised for
   * {@link LEASE_FAILURE_DEPRIORITIZE_MS}), excluded, and the next eligible
   * account is tried. The loop is bounded to one pass over the account list. A
   * `needsReauth` account whose retry came due is therefore retried WITHOUT
   * failing the request when another account is healthy. One whose stored
   * credential is no longer the one that failed is not waiting on a retry at
   * all: {@link healReauthMarks} clears its mark before selection.
   *
   * A PIN is the exception: `acquire({pin})` is the 401 re-sign of one specific
   * account, and quietly signing a different one would make that retry a
   * different experiment — so the pinned account's failure propagates.
   *
   * When nothing is left, the error is chosen by what was actually found — see
   * the table in `errors.ts`. Quota wording is reserved for a pool with at least
   * one EXHAUSTED account (the design's mixed-pool rule: exhaustion dominates,
   * because that capacity returns on a clock and the chain should advance with
   * the cost warning). A disabled, logged-out or transiently unavailable pool
   * never says "usage limit".
   *
   * With `inboundFor`, the account that bearer belongs to is a candidate too. Its
   * lease takes no token: the request keeps its own bearer.
   */
  async acquire(opts: AcquireOptions & { inboundFor: InboundFor }): Promise<NativeLease>;
  async acquire(opts?: AcquireOptions & { inboundFor?: undefined }): Promise<AccountLease>;
  async acquire(opts: PoolQuery = {}): Promise<AccountLease | NativeLease> {
    const context = opts.selectionContext ?? this.createSelectionContext();
    // Check exact pins before any heal can read another account's store.
    let evaluation = this.evaluate(opts, context);
    if (opts.pin && evaluation.selection.kind === "none")
      throw this.acquireNoEligibleError(evaluation, context, opts);
    await this.healReauthMarks(context, opts.pin);
    evaluation = this.evaluate(opts, context);
    // One bounded pass, including removals between selection and lease. A
    // store-only move (the legacy file move, MTL-372) does not spend that
    // budget: it has its own, because each row can move at most once.
    const attempts = evaluation.records.length + 1;
    let storeMovesLeft = evaluation.records.length + 1;
    let fresh = true;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (!fresh) evaluation = this.evaluate(opts, context);
      fresh = false;
      const selection = evaluation.selection;
      if (selection.kind === "none") throw this.acquireNoEligibleError(evaluation, context, opts);
      const { candidate, reason } = selection;
      const record = this.accounts().find(
        (a) => sameAccount(this.refOf(a), candidate.ref) && a.enabled
      );
      if (!record) {
        context.failed.set(candidate.ref.id, {
          kind: "unavailable",
          ref: candidate.ref,
          reason: "removed or disabled in the account list",
          upstreamStatus: 503,
        });
        continue;
      }
      const at = this.now();
      let token: AccessTokenResult | null = null;
      if (!candidate.servableByInbound) {
        const step = await this.leaseStep(record, candidate.ref, reason, at, context, opts);
        if (step === STORE_MOVED) {
          if (storeMovesLeft-- > 0) attempt--;
          continue;
        }
        if (!step) continue;
        token = step;
        this.leaseFailures.delete(record.id);
        context.leaseFailures.delete(record.id);
      }
      // Only successful leases may change stickiness; capacity queries never do.
      // Under the allowance model a threaded request keeps its stickiness in the
      // service's thread map instead, so two threads on different accounts do
      // not rewrite `active` on alternate requests (§2.3).
      const threadKey = evaluation.ranked ? (context.allowance?.threadKey ?? null) : null;
      if (!threadKey) {
        const recorded = this.state.activeId(this.provider);
        // A new sticky account is written (with its `activeAt`); the same one only stamps the
        // time, carried by the next write.
        if (recorded !== record.id) await this.state.setActive(this.provider, record.id, recorded);
        else this.state.touchActive(this.provider, record.id, at);
      }
      if (evaluation.ranked) {
        if (selection.reverted !== undefined)
          log(
            `[accounts] ${this.provider}: allowance model reverted to sticky (${selection.reverted})`
          );
        try {
          getAllowanceService().noteSelection(this.provider, threadKey, record.id, at);
        } catch {
          /* the thread map is advisory; a broken service never fails a lease */
        }
      }
      log(`[accounts] ${this.provider}: selected ${record.label} (${reason})`);
      const lease = { account: candidate.ref, reason, selectionContext: context };
      if (!token) return { ...lease, source: "inbound" };
      return {
        ...lease,
        ...(opts.inboundFor ? { source: "store" as const } : {}),
        accessToken: token.accessToken,
        ...(token.record.accountId ? { accountId: token.record.accountId } : {}),
      };
    }
    evaluation = this.evaluate(opts, context);
    if (evaluation.selection.kind === "none")
      throw this.acquireNoEligibleError(evaluation, context, opts);
    throw new RefreshUnavailableError("account list changed during selection");
  }

  /**
   * `noEligibleError` for `acquire`'s throw path, which is the ONE place a
   * pool-wide block reaches the usage ledger: an `AllAccountsExhaustedError`
   * opens a censored interval there (allowance architecture §2.2). Never from
   * `describe()` or `errorIfNoEligible()`, which are capacity queries. The
   * record is synchronous and cannot throw, so the error thrown is unchanged.
   */
  private acquireNoEligibleError(
    evaluation: PoolEvaluation,
    context: AccountSelectionContext,
    opts: AcquireOptions
  ): AccountsError {
    const error = this.noEligibleError(evaluation, context);
    // A PINNED account's exhaustion is not a pool-wide block: other accounts may still serve.
    if (error instanceof AllAccountsExhaustedError && !opts.pin) {
      getAllowanceService().recordNoEligible(this.provider, this.now());
    }
    return error;
  }

  /**
   * A lease whose row changed after its token was read. Throws for a pin;
   * otherwise the caller's loop re-evaluates.
   *
   * A store-only rebind (the legacy file move, MTL-372) is not a failure of
   * this account: nothing is recorded, so the next pass leases the same id from
   * its new store, and a pin answers transient (503) so its same-hop retry does
   * the same. Anything else is recorded as unavailable for this request, and a
   * pin on it cannot serve, which is terminal.
   */
  private noteLeaseChanged(
    record: AccountRecord,
    ref: AccountRef,
    rows: AccountRecord[],
    context: AccountSelectionContext,
    opts: AcquireOptions
  ): boolean {
    if (
      isStoreOnlyMove(
        record,
        rows.find((a) => a.id === record.id)
      )
    ) {
      if (opts.pin) throw new AccountStoreMovedDuringLeaseError(record.label);
      log(
        `[accounts] ${this.provider}: ${record.label} moved store while leasing; leasing it again`
      );
      return true;
    }
    context.failed.set(record.id, {
      kind: "unavailable",
      ref,
      reason: "account changed while leasing",
      upstreamStatus: 503,
    });
    if (opts.pin)
      throw new NoUsableAccountError(
        `Pinned ${vendorName(this.provider)} account ${record.label} changed while leasing.`
      );
    return false;
  }

  /**
   * One lease of `record` for `acquire`'s loop, with the row re-checked after
   * the await: a token, `null` (try the next pass) or `STORE_MOVED`.
   *
   * The lease is stamped as the row's re-auth attempt first. A store-only move
   * (the legacy file move, MTL-372) leased nothing and tried no credential, so
   * the stamp is restored: left in place, a due `needsReauth` retry reads
   * "attempted just now" on the next pass (and, through the pool's map, on the
   * next request) and blocks the rebound row, and a single-account pool
   * answers a terminal NeedsReauthError. A pinned move throws transient after
   * the same restore. An empty store while the account list cannot be read
   * (`AccountListUnreadableDuringLeaseError`) tried no credential either, so it
   * restores the stamp too, pinned or not; its unavailable blocker stays for
   * this request.
   */
  private async leaseStep(
    record: AccountRecord,
    ref: AccountRef,
    reason: SelectReason,
    at: number,
    context: AccountSelectionContext,
    opts: AcquireOptions
  ): Promise<AccessTokenResult | typeof STORE_MOVED | null> {
    const stamps = this.stampReauthAttempt(record.id, at, context);
    let restored = false;
    const restore = () => {
      restored = true;
      stamps.restore();
    };
    try {
      const token = await this.tryLease(record, opts, reason, context);
      if (token === STORE_MOVED) {
        restore();
        return STORE_MOVED;
      }
      if (token === NOT_ATTEMPTED) {
        restore();
        return null;
      }
      if (!token) return null;
      // A lease may await a refresh. Removal/disable/rebinding during that await
      // cannot publish an artifact or move active back to the old account.
      const rows = this.accounts();
      const stillConfigured = rows.some(
        (a) => a.id === record.id && a.enabled && a.store === record.store
      );
      if (stillConfigured) {
        if (this.ownedByClaudish(ref, false)) return token;
        // Claude Code took the account while the token was read: drop the token.
        // The next pass reads who holds it, so nothing is recorded against it.
        restore();
        if (opts.pin) {
          throw new NoUsableAccountError(
            `Pinned ${vendorName(this.provider)} account ${record.label} is no longer held by claudish.`
          );
        }
        return null;
      }
      if (!this.noteLeaseChanged(record, ref, rows, context, opts)) return null;
      restore();
      return STORE_MOVED;
    } catch (err) {
      if (
        err instanceof AccountStoreMovedDuringLeaseError ||
        err instanceof AccountListUnreadableDuringLeaseError
      ) {
        restore();
      }
      throw err;
    } finally {
      if (!restored) stamps.commit();
    }
  }

  /**
   * Stamp a lease as this row's re-auth attempt, in the pool and the request
   * context, and hand back how to settle it. A pass that turns out to be a
   * store-only move, or an empty store under an unreadable list, attempted
   * nothing, so `leaseStep` restores both; every other pass commits. See
   * {@link ReauthAttemptStamps} for why the pool's stamp is withdrawn, not
   * put back.
   */
  private stampReauthAttempt(
    id: string,
    at: number,
    context: AccountSelectionContext
  ): { restore: () => void; commit: () => void } {
    // The pool's stamp is shared by overlapping acquires, so it is tentative
    // until the lease settles and a restore removes only its own mark. The
    // request's map belongs to one acquire, whose passes run one at a time.
    const pool = this.lastReauthAttempt.begin(id, at);
    const request = context.reauthAttempts.get(id);
    context.reauthAttempts.set(id, at);
    return {
      restore: () => {
        pool.restore();
        if (request === undefined) context.reauthAttempts.delete(id);
        else context.reauthAttempts.set(id, request);
      },
      commit: () => pool.commit(),
    };
  }

  /**
   * A lease failure that tried no credential, so it is not this account's
   * failure: `STORE_MOVED` or `NOT_ATTEMPTED` (unpinned), a rethrow (pinned),
   * or `undefined` for every other error.
   *
   * - A store-only rebind: recorded, it would exclude the rebound row for this
   *   request and deprioritise it for LEASE_FAILURE_DEPRIORITIZE_MS. Unpinned,
   *   the next pass leases it again.
   * - An empty store while the list cannot be read: unavailable for THIS
   *   request, but not a lease failure that deprioritises the row, and (in
   *   `leaseStep`) not a re-auth attempt.
   */
  private unattemptedLease(
    record: AccountRecord,
    ref: AccountRef,
    reason: SelectReason,
    context: AccountSelectionContext,
    err: unknown
  ): typeof STORE_MOVED | typeof NOT_ATTEMPTED | undefined {
    if (err instanceof AccountStoreMovedDuringLeaseError) {
      if (reason === "pinned") throw err;
      log(
        `[accounts] ${this.provider}: ${record.label} moved store while leasing; leasing it again`
      );
      return STORE_MOVED;
    }
    if (!(err instanceof AccountListUnreadableDuringLeaseError)) return undefined;
    context.failed.set(record.id, {
      kind: "unavailable",
      ref,
      reason: err.reason,
      upstreamStatus: err.upstreamStatus,
    });
    if (reason === "pinned") throw err;
    log(
      `[accounts] ${this.provider}: ${record.label}'s account list could not be read; trying the next account`
    );
    return NOT_ATTEMPTED;
  }

  /**
   * One lease attempt. `STORE_MOVED` when the row was rebound to another store
   * only (unpinned); `NOT_ATTEMPTED` when the account list could not be read
   * (unpinned, blocked for this request). A pin rethrows both as transient
   * after the caller restores its re-auth stamp.
   */
  private async tryLease(
    record: AccountRecord,
    opts: AcquireOptions,
    reason: SelectReason,
    context: AccountSelectionContext
  ): Promise<AccessTokenResult | typeof STORE_MOVED | typeof NOT_ATTEMPTED | null> {
    const ref = this.refOf(record);
    try {
      return await this.managerFor(record).getAccessToken(ref, tokenOptionsFor(opts, reason));
    } catch (err) {
      if (classifyConnectionError(err)) throw err;
      const unattempted = this.unattemptedLease(record, ref, reason, context, err);
      if (unattempted) return unattempted;
      const blocker = leaseFailureBlocker(ref, err);
      if (!blocker) throw err;
      const evidence = { at: this.now(), blocker };
      this.leaseFailures.set(record.id, evidence);
      context.leaseFailures.set(record.id, evidence);
      context.failed.set(record.id, blocker);
      if (reason === "pinned") throw err;
      const cause =
        blocker.kind === "unavailable" && blocker.detail
          ? `: ${blocker.reason} (${blocker.detail})`
          : "";
      log(
        `[accounts] ${this.provider}: ${record.label} could not be leased (${blocker.kind}${cause}); trying the next account`
      );
      return null;
    }
  }

  /**
   * The selection-time half of the `needsReauth` self-heal.
   *
   * A marked account is blocked until its retry comes due, and until then it is
   * never leased — so the token manager's own check, which runs on a lease,
   * would leave an account the user has already logged in again blocked for up
   * to 30 minutes. Before selecting, each enabled marked account's stored
   * credential is compared with the material its mark names; one that moved is
   * cleared and is a candidate on THIS request. Same material: nothing changes,
   * and the retry schedule decides.
   *
   * Token material is read only for MARKED accounts claudish holds, so an unmarked
   * pool reads exactly what it read before. Never throws (see `healNeedsReauth`), apart
   * from an unreadable account list, which the lease loop would raise anyway.
   *
   * With `peek`, for {@link peekSelectedToken}: non-blocking reads, and none once
   * `expired` answers true.
   */
  private async healReauthMarks(
    context: AccountSelectionContext,
    pin?: AccountRef,
    peek?: { expired: () => boolean }
  ): Promise<void> {
    const managerFor = (record: AccountRecord) =>
      peek ? this.peekManagerFor(record) : this.managerFor(record);
    for (const record of this.accounts()) {
      if (peek?.expired()) return;
      const ref = this.refOf(record);
      if (!record.enabled || (pin && !sameAccount(pin, ref))) continue;
      if (!this.state.stateFor(ref).state.needsReauth) continue;
      if (!this.ownedByClaudish(ref, false)) continue;
      let healed = await managerFor(record).healNeedsReauth(ref);
      if (!healed) {
        // The old store may have read empty because the row was just rebound
        // to another store (the legacy file move, MTL-372): the material is in
        // the new store, so ask it too.
        const current = this.accounts().find((a) => a.id === record.id);
        if (current && isStoreOnlyMove(record, current)) {
          healed = await managerFor(current).healNeedsReauth(this.refOf(current));
        }
      }
      if (healed) {
        // The retry clock belonged to the mark just cleared.
        this.lastReauthAttempt.clear(record.id);
        context.reauthAttempts.delete(record.id);
      }
    }
  }

  /**
   * Build the error for a pool with nothing eligible left.
   *
   * Every account's REAL state is reported, including one the caller excluded:
   * the rotation after a quota 429 excludes the account it just marked
   * exhausted, and naming it "excluded" would drop its reset from the message
   * and hide the one fact that makes the error a quota error.
   */
  private noEligibleError(
    evaluation: PoolEvaluation,
    context: AccountSelectionContext
  ): AccountsError {
    const { records, options } = evaluation;
    const { now, pin } = options;
    const failed = context.failed;
    const pinned = pin && evaluation.candidates.find((c) => sameAccount(pin, c.ref));
    if (pin && (!pinned || !pinned.enabled || !failed.has(pin.id))) {
      const blockers = evaluation.selection.kind === "none" ? evaluation.selection.blockers : [];
      return new NoUsableAccountError(
        `Pinned ${vendorName(this.provider)} account ${pin.label} cannot serve this request: ` +
          (!pinned
            ? "no longer configured."
            : !pinned.enabled
              ? "disabled."
              : (blockers.find((b) => b.kind === "unavailable")?.reason ??
                "excluded for this request.")),
        blockers
      );
    }
    const candidates = pin
      ? evaluation.candidates.filter((c) => sameAccount(pin, c.ref))
      : evaluation.candidates;
    // Strip request exclusions to recover each account's real quota/reset state.
    const underlyingOpts: SelectOptions = {
      now,
      switchAt: options.switchAt,
      switchAtByWindow: options.switchAtByWindow,
    };
    const blockers: AccountBlocker[] = [];
    for (const candidate of candidates) {
      const underlying = failed.get(candidate.ref.id) ?? blockerFor(candidate, now, underlyingOpts);
      if (underlying) blockers.push(underlying);
      else if ((options.exclude ?? []).some((e) => sameAccount(e, candidate.ref))) {
        blockers.push({ kind: "excluded", ref: candidate.ref });
      }
    }
    // A removed account may still have a real failed-lease observation this request.
    for (const [id, blocker] of failed) {
      if (pin && !sameAccount(pin, blocker.ref)) continue;
      if (!candidates.some((c) => c.ref.id === id)) blockers.push(blocker);
    }
    // The rule itself chose none (every account over its switch-at, none able to stay): its own
    // blockers name the accounts it held back, each with the reset that frees it.
    if (evaluation.selection.kind === "none") {
      for (const b of evaluation.selection.blockers) {
        if (!blockers.some((x) => x.ref.id === b.ref.id)) blockers.push(b);
      }
    }
    const vendor = vendorName(this.provider);
    const input = { vendor, total: records.length, blockers, now, loginCommand: loginCommandFor };
    const named = blockers.filter((b) => b.kind !== "excluded");

    if (named.some((b) => b.kind === "exhausted")) {
      return new AllAccountsExhaustedError(buildExhaustedMessage(input), blockers);
    }
    if (named.length > 0 && named.every((b) => b.kind === "needs-reauth")) {
      return new NeedsReauthError(
        `Every ${vendor} account needs a browser login.\n` +
          named.map((b) => `  ${b.ref.label} — run \`${loginCommandFor(b.ref)}\``).join("\n"),
        named
      );
    }
    if (named.some((b) => b.kind === "unavailable")) {
      // Transient: the next attempt may simply work, so this stays non-terminal.
      const statuses = named.flatMap((b) =>
        b.kind === "unavailable" && b.upstreamStatus !== undefined ? [b.upstreamStatus] : []
      );
      const status = statuses.find((s) => s === 429) ?? statuses.find((s) => s !== 503) ?? 503;
      return new RefreshUnavailableError(buildUnusableMessage(input), undefined, blockers, status);
    }
    return new NoUsableAccountError(buildUnusableMessage(input), blockers);
  }

  /** The token manager's `validateAccount` for one leased row. */
  private validateLeasedRow(
    record: AccountRecord,
    phase: "before-exchange" | "before-persist" | "store-empty"
  ): void {
    // Two answers re-read the list for real, because the registry re-reads only
    // on a stat-stamp change and `chmod 000` or an EMFILE on an unchanged file
    // would otherwise keep reporting "present": an empty store, about to become
    // a terminal login demand, and an exchange of the legacy file's token, which
    // a published move may have handed to the Keychain row (R4-2).
    const legacyExchange = phase === "before-exchange" && record.store === "legacy-codex-file";
    const reread = phase === "store-empty" || legacyExchange;
    if (reread) this.registry.invalidate();
    let snapshot: ReturnType<AccountRegistry["snapshot"]>;
    try {
      snapshot = this.registry.snapshot(this.provider);
    } catch (err) {
      // After the vendor rotated, an unreadable list is not a removal.
      if (phase === "before-persist") return;
      throw err;
    }
    // A source read failing: the snapshot is the last-known-good copy, which
    // still names this store even if the move rebound the row. Transient (503)
    // for these two answers only: elsewhere a stale list keeps serving as
    // designed, and `before-persist` (the vendor already rotated) must persist.
    const failedSource = reread ? this.failedSourceOf(snapshot) : undefined;
    if (failedSource) {
      throw new AccountListUnreadableDuringLeaseError(
        record.label,
        failedSource.path,
        legacyExchange ? "its legacy file token is about to be exchanged" : "its store is empty"
      );
    }
    const current = snapshot.accounts[this.provider].find((row) => row.id === record.id);
    // Only the store changed (the legacy file move published): transient, pin
    // included. Removed, disabled or re-identified rows stay terminal.
    if (isStoreOnlyMove(record, current)) throw new AccountStoreMovedDuringLeaseError(record.label);
    const rebound =
      !current || current.store !== record.store || !sameVendorAccount(current, record);
    if (rebound || (phase !== "before-persist" && !current.enabled)) {
      throw new AccountChangedDuringLeaseError(
        `Account ${record.label} was removed, disabled or rebound during refresh.`
      );
    }
    // Not before the persist: by then the vendor has rotated the token.
    if (phase !== "before-persist" && !this.ownedByClaudish(this.refOf(record), true)) {
      throw new RefreshUnavailableError("not held by claudish", record.label);
    }
  }

  /** The source this provider's list depends on that failed just now, if any. */
  private failedSourceOf(snapshot: ReturnType<AccountRegistry["snapshot"]>) {
    if (this.provider === "openai-codex") return codexSourceFailed(snapshot);
    return snapshot.config.state === "failed" ? snapshot.config : undefined;
  }

  private managerFor(record: AccountRecord): TokenManager {
    return this.cachedManager("request", record, () => ({ store: this.storeFactory(record) }));
  }

  /**
   * The manager {@link peekSelectedToken} reads through: non-blocking store reads, and
   * a re-auth stamp for each exchange sent. It shares the request manager's single
   * flight, so a request beside a peek repeats neither its read nor its exchange.
   */
  private peekManagerFor(record: AccountRecord): TokenManager {
    return this.cachedManager("peek", record, () => ({
      store: nonBlockingReads(this.storeFactory(record)),
      singleFlightWith: this.managerFor(record),
      beforeSend: async (ref) => this.lastReauthAttempt.begin(ref.id, this.now()).commit(),
    }));
  }

  private cachedManager(
    use: "request" | "peek",
    record: AccountRecord,
    own: () => Pick<TokenManagerOptions, "store" | "singleFlightWith" | "beforeSend">
  ): TokenManager {
    const key = `${use}:${record.id}:${record.store}:${vendorAccountKey(record)}`;
    const existing = this.managers.get(key);
    if (existing) return existing;
    const manager = new TokenManager({
      ...own(),
      exchange: exchangeFor(this.provider),
      lockPathFor: () => accountRefreshLockPath(record, this.env),
      validateAccount: (_ref, phase) => this.validateLeasedRow(record, phase),
      state: this.state,
      now: this.now,
      env: this.env,
    });
    this.managers.set(key, manager);
    return manager;
  }

  /**
   * Record what a request learned about an account.
   *
   * Errors are logged and surfaced through `usage` rather than
   * swallowed: routing this through `capturePlanUsage`, whose body discards every
   * error as non-fatal, would make a failed `state.json` write invisible — and an
   * exhaustion that was never recorded is an account that gets picked again on
   * the next turn.
   */
  isActive(ref: AccountRef): boolean {
    return this.state.activeId(ref.provider) === ref.id;
  }

  observationState(ref: AccountRef): AccountState {
    return this.state.stateFor(ref).state;
  }

  /** The pending overlay precedes the fallible reporter, not just its disk write. */
  stageOutcome(
    ref: AccountRef,
    outcome: AccountOutcome,
    context: { requestId: string; observedAt: number }
  ): void {
    if (outcome.kind === "quota") {
      this.state.noteQuota(
        ref,
        context.requestId,
        { at: context.observedAt, resetAt: outcome.resetAt, estimated: outcome.estimated },
        outcome.usage
      );
    } else if ("usage" in outcome && outcome.usage) {
      this.state.noteUsage(ref, outcome.usage);
      if (outcome.kind === "ok") this.state.noteSuccessfulUsage(ref, outcome.usage.observedAt);
    }
  }

  noteOutcomeFailure(ref: AccountRef): void {
    this.state.noteOutcomeFailure(ref);
  }

  /** A vendor reading shows the window has room again: drop the exhaustion mark. */
  async clearExhausted(ref: AccountRef): Promise<boolean> {
    return this.state.clearExhausted(ref);
  }

  async report(
    ref: AccountRef,
    outcome: AccountOutcome,
    context?: { requestId: string; observedAt: number; leaseSource?: "store" | "inbound" }
  ): Promise<void> {
    try {
      switch (outcome.kind) {
        case "usage":
        case "ok":
          if (outcome.usage) {
            if (outcome.kind === "ok")
              this.state.noteSuccessfulUsage(ref, outcome.usage.observedAt);
            let selectionRelevant = true;
            try {
              selectionRelevant = this.crossesThreshold(outcome.usage, ref);
            } catch {
              // Configuration failure must not discard a response observation.
            }
            await this.state.recordUsage(ref, outcome.usage, { selectionRelevant });
            // A Claude usage read is the model's only reading of an account no
            // request through claudish touched: it goes into the ledger too.
            if (outcome.kind === "usage" && this.provider === "native-anthropic") {
              getAllowanceService().recordSnapshot(this.provider, ref.id, outcome.usage);
            }
          }
          break;
        case "quota":
          if (context) {
            await this.state.markQuota(
              ref,
              context.requestId,
              {
                at: context.observedAt,
                resetAt: outcome.resetAt,
                estimated: outcome.estimated,
              },
              outcome.usage
            );
          } else {
            await this.state.markExhausted(ref, outcome.resetAt, {
              estimated: outcome.estimated,
              ...(outcome.usage ? { usage: outcome.usage } : {}),
            });
          }
          break;
        case "needs-reauth":
          // The FLAG itself is written under the gate by `token-manager.ts`;
          // this path only records that a request saw the condition.
          log(`[accounts] ${ref.label}: reported needs-reauth (${outcome.reason})`);
          break;
        case "auth-failed":
          log(`[accounts] ${ref.label}: ${outcome.kind}`);
          if (this.provider === "native-anthropic" && context?.leaseSource !== "inbound") {
            this.leaseFailures.set(ref.id, {
              at: this.now(),
              blocker: {
                kind: "unavailable",
                ref,
                reason: `Anthropic answered ${outcome.status} to its stored login`,
              },
            });
          }
          break;
        case "http-error":
        case "transport-error":
          log(`[accounts] ${ref.label}: ${outcome.kind}`);
          break;
      }
    } catch (err) {
      log(`[accounts] failed to record an outcome for ${ref.label}`);
      throw err;
    }
  }

  /**
   * Does this reading put any window at or past its threshold? The account's
   * own maximum for a window, when it has one, is that window's threshold.
   */
  private crossesThreshold(usage: UsageSnapshot, ref: AccountRef): boolean {
    const settings = this.settings();
    const own = this.accounts().find((record) => record.id === ref.id)?.maxUsageByWindow;
    return isUsageOverThreshold(usage, this.now(), {
      ...settings,
      ...(own ? { maxUsageByWindow: own } : {}),
    });
  }

  /** Everything `usage` renders. Read-only. */
  describe(): PoolDescription {
    const settings = this.settings();
    const describedPriority = priorityFor(this.provider, settings.priority, this.env);
    const evaluation = this.evaluate({}, this.createSelectionContext());
    const { candidates, records, options: selectOpts } = evaluation;
    const { now } = selectOpts;
    const ownership = this.provider === "native-anthropic" ? this.ownership(false) : null;
    const item = ownership && claudeCodeItemBinding(this.env);

    const accounts: AccountDescription[] = candidates.map((candidate, i) => {
      const record = records[i] as AccountRecord;
      const { state, failed } = this.state.stateFor(candidate.ref);
      // Per account, not read off a failed selection: a pool with one healthy
      // account and one exhausted one selects fine, and the user still needs to
      // be told why the second is sitting out.
      const blocker = blockerFor(candidate, now, selectOpts);
      return {
        ref: candidate.ref,
        record,
        state,
        stateFailed: failed,
        isActive: candidate.isActive,
        pressure: pressure(candidate, now),
        eligible: blocker === null,
        blocker,
        store: this.storeFactory(record).describe(),
        ...(ownership ? { holder: claudeOwnership(ownership, candidate.ref) } : {}),
      };
    });

    return {
      provider: this.provider,
      accounts,
      switchAt: settings.switchAt,
      switchAtByWindow: settings.switchAtByWindow,
      strategy: settings.strategy,
      ...(describedPriority ? { priority: describedPriority } : {}),
      ...(settings.priority ? { priorityPinned: true } : {}),
      poolEnabled: settings.enabled,
      dropped: this.state.dropped(),
      sources: this.registry.sources(),
      ...(ownership
        ? {
            ownership: {
              statePath: this.state.path(),
              ...(ownership.failure ? { failure: ownership.failure } : {}),
              heldHere: accounts.some(
                ({ holder }) =>
                  item && holder?.kind === "claude-code" && sameItemBinding(holder.item, item)
              ),
            },
          }
        : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Process singletons + the test seam
// ---------------------------------------------------------------------------

const pools = new Map<AccountProvider, AccountPool>();

/** The process-wide pool for one provider. */
export function getAccountPool(provider: AccountProvider): AccountPool {
  const existing = pools.get(provider);
  if (existing) return existing;
  const pool = new AccountPool(provider);
  pools.set(provider, pool);
  return pool;
}

/**
 * Install (or with `null`, drop) a pool for one provider.
 *
 * The seam every account test uses instead of `mock.module()`, whose registry is
 * process-global in Bun and has broken sibling e2e files in this repo before.
 */
export function setAccountPoolForTests(provider: AccountProvider, pool: AccountPool | null): void {
  if (pool) pools.set(provider, pool);
  else pools.delete(provider);
}

/** Drop every installed pool. For a test's `afterEach`. */
export function resetAccountPoolsForTests(): void {
  pools.clear();
}

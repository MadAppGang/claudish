/**
 * The usage ledger's row schema, v1 (allowance architecture §2.1), and the only
 * way a row is built.
 *
 * ## A row holds numbers, closed sets and pattern-checked identifiers only
 *
 * The ledger is a sink of upstream data that bypasses `log`/`redactSecrets`, so
 * it may carry nothing a provider could have echoed: no body text, no header
 * text, no display label of the plan. Every string field is either a member of
 * a closed set (`planClass`, `reason`, `outcome`, `provider`) or matches a
 * pattern no secret survives (`session`, `model`, window keys). A value that
 * fails its guard is replaced (`"other"`, `null`) or its window dropped, never
 * stored. `x-codex-plan-type` is lower-cased and mapped into {@link PlanClass}
 * on the request path, so even a signing secret injected into that header
 * lands as `"other"`.
 *
 * `project` is deliberately absent: `basename(cwd)` is the wrong directory under
 * `serve` and MCP.
 *
 * `parent` (optional, `SESSION_PATTERN`) is the Claude Code conversation that
 * delegated the session through the claudish MCP server. The key is omitted when
 * there is none, so such a row is byte-identical to one from before the field; an
 * older reader strips it, a newer one reads its absence as null.
 * `upstreamRequestId` (optional, `REQUEST_ID_PATTERN`) is Anthropic's
 * `request-id` header on a native response row, the same way.
 *
 * ## Kinds that are not traffic claudish served
 *
 * - `snapshot`: one usage reading of one account (a Claude usage read), numbers
 *   only. The model folds it as a reading.
 * - `harness-usage`: one API response Claude Code made on its own login, read
 *   from its transcript (`harness-usage/`), keyed `h:<request id>`; the model
 *   folds it as an `ok` response with no windows. Compaction keeps it as a
 *   `harness-rollup`. Its `accountId` is null when the response spent an account
 *   of the pool and which one is not known: the pool's demand, no account's use.
 * - `item-login`: which account Claude Code's login item held at one moment.
 *   Not spend: `toEvent` gives none, `modelEventOf` its observation.
 * - `harness-read`: ends an hourly file whose day's transcripts were read in
 *   full (`hourly-mark.ts`). Not spend, and the model folds nothing for it.
 *
 * These schemas are strict: a row with any other key is not a row. An older
 * reader skips each such line and counts it. `claudish stats` ignores them.
 */

import { z } from "zod";
import { readingsFromSnapshot, windowKey } from "../allowance/readings.js";
import type {
  AllowanceEvent,
  PlanClass,
  ResponseOutcome,
  TokenCounts,
  WindowReading,
} from "../allowance/types.js";
import { FOLLOW_REFUSAL_KINDS } from "../follow-refusal-kinds.js";
import type { SelectReason } from "../policy.js";
import {
  ACCOUNT_ID_PATTERN,
  ACCOUNT_LABEL_PATTERN,
  ACCOUNT_PROVIDERS,
  type AccountProvider,
  LEGACY_CODEX_ACCOUNT_ID,
  type UsageSnapshot,
  type UsageWindow,
  isAccountProvider,
} from "../types.js";

export const LEDGER_ROW_VERSION = 1;

/** Each row is one `write()` under 4 KB, so concurrent appenders never interleave. */
export const MAX_ROW_BYTES = 4095;

export const PLAN_CLASSES = [
  "free",
  "plus",
  "pro",
  "team",
  "business",
  "enterprise",
  "other",
] as const satisfies readonly PlanClass[];

/** `SelectReason`, as a closed set the schema can check. */
export const SELECT_REASONS = [
  "pinned",
  "preferred",
  "sticky",
  "first-under-threshold",
  "lowest-pressure",
  "ebr-initial",
  "ebr-sticky",
  "ebr-switch",
  "ebr-forced",
  "ebr-unknown-usage",
  "lookahead-initial",
  "lookahead-sticky",
  "lookahead-switch",
  "lookahead-forced",
  "lookahead-unknown-usage",
] as const satisfies readonly (SelectReason | "preferred")[];

// A reason added to `SelectReason` must be listed above, or this stops compiling.
type UnlistedSelectReason = Exclude<SelectReason, (typeof SELECT_REASONS)[number]>;
const selectReasonsComplete: [UnlistedSelectReason] extends [never] ? true : never = true;
void selectReasonsComplete;

export const LEDGER_OUTCOMES = [
  "ok",
  "quota",
  "error",
  "cancelled",
] as const satisfies readonly ResponseOutcome[];

export const SESSION_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
/** Anthropic's opaque request id (`request-id` header, transcript `requestId`). Not a credential. */
export const REQUEST_ID_PATTERN = /^req_[A-Za-z0-9]{1,64}$/;
/** A `harness-usage` row's id: `h:` and the request id. */
export const HARNESS_ROW_ID_PATTERN = /^h:req_[A-Za-z0-9]{1,64}$/;
/** A login item, named by a hash of its binding. */
export const ITEM_KEY_PATTERN = /^[0-9a-f]{8,16}$/;
export const ITEM_LOGIN_CAUSES = ["read", "switch", "inbound"] as const;
export type ItemLoginCause = (typeof ITEM_LOGIN_CAUSES)[number];
/** Why an automatic switch of Claude Code's login was made (the follow's cause). */
export const SWITCH_WHYS = ["limit", "maximum", "threshold", "return"] as const;
export type SwitchWhy = (typeof SWITCH_WHYS)[number];
export const MODEL_PATTERN = /^[A-Za-z0-9._:/@-]{1,80}$/;
/** A window's `slot` and a named window key. */
export const WINDOW_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,40}$/;

/** `used-percent` is a whole percent on Codex (#49645). */
export const CODEX_QUANTUM = 0.01;

/**
 * The providers of the account verb table that keep ONE login, each in its own
 * credential file. Their rows name that login as the one account
 * {@link SINGLE_LOGIN_ACCOUNT_ID}.
 */
export const SINGLE_LOGIN_LEDGER_PROVIDERS = [
  "antigravity",
  "grok-subscription",
  "kimi-coding",
  "meta-muse-code",
] as const;

export type SingleLoginLedgerProvider = (typeof SINGLE_LOGIN_LEDGER_PROVIDERS)[number];

/** Every provider a row may name: the two account pools and the single logins. */
export const LEDGER_PROVIDERS = [...ACCOUNT_PROVIDERS, ...SINGLE_LOGIN_LEDGER_PROVIDERS] as const;

export type LedgerProvider = (typeof LEDGER_PROVIDERS)[number];

/** The account id of a single-login provider's one login. */
export const SINGLE_LOGIN_ACCOUNT_ID = "default";

export function isSingleLoginLedgerProvider(name: string): name is SingleLoginLedgerProvider {
  return (SINGLE_LOGIN_LEDGER_PROVIDERS as readonly string[]).includes(name);
}

/**
 * Whether `accountId` names an account of `provider`: a pooled id for a pool
 * (the legacy Codex id for Codex only), `default` for a single login.
 */
export function accountIdFits(provider: string, accountId: string): boolean {
  if (isSingleLoginLedgerProvider(provider)) return accountId === SINGLE_LOGIN_ACCOUNT_ID;
  if (!isAccountProvider(provider)) return false;
  return (
    ACCOUNT_ID_PATTERN.test(accountId) ||
    (provider === "openai-codex" && accountId === LEGACY_CODEX_ACCOUNT_ID)
  );
}

const providerSchema = z.enum(LEDGER_PROVIDERS);
const finiteNonNegative = z.number().finite().nonnegative();
const tokenCount = z.number().int().nonnegative();

const accountIdSchema = z
  .string()
  .refine(
    (id) =>
      ACCOUNT_ID_PATTERN.test(id) ||
      id === LEGACY_CODEX_ACCOUNT_ID ||
      id === SINGLE_LOGIN_ACCOUNT_ID
  );

export const windowReadingSchema = z.object({
  key: z.string().regex(/^(len:\d{1,7}|slot:[A-Za-z0-9_.:-]{1,40}|[A-Za-z0-9_.:-]{1,40})$/),
  slot: z.string().regex(WINDOW_NAME_PATTERN),
  lengthMinutes: z.number().int().positive().nullable(),
  usedFraction: z.number().finite().min(0).max(1),
  resetAt: finiteNonNegative.nullable(),
  rejected: z.boolean(),
  quantum: z.number().finite().min(0).max(1),
});

export const responseRowSchema = z.object({
  v: z.literal(LEDGER_ROW_VERSION),
  kind: z.literal("response"),
  at: finiteNonNegative,
  id: z.string().regex(/^[A-Za-z0-9-]{1,64}:\d{1,4}:[a-z0-9-]{1,32}$/),
  provider: providerSchema,
  accountId: accountIdSchema,
  label: z.string().regex(ACCOUNT_LABEL_PATTERN).nullable(),
  planClass: z.enum(PLAN_CLASSES).nullable(),
  session: z.string().regex(SESSION_PATTERN).nullable(),
  model: z.string().regex(MODEL_PATTERN),
  reason: z.enum(SELECT_REASONS).nullable(),
  outcome: z.enum(LEDGER_OUTCOMES),
  inTok: tokenCount,
  cacheReadTok: tokenCount,
  cacheWriteTok: tokenCount,
  /** Of `cacheWriteTok`, the one-hour writes; absent when none. */
  cacheWrite1hTok: tokenCount.optional(),
  outTok: tokenCount,
  finalInTok: tokenCount,
  windows: z.array(windowReadingSchema).max(16).nullable(),
  parent: z.string().regex(SESSION_PATTERN).nullable().optional(),
  upstreamRequestId: z.string().regex(REQUEST_ID_PATTERN).optional(),
});

/**
 * A raw segment holds the bare row: it OPENS a censored interval. An hourly
 * file holds one row per interval, SEALED: `until` is where it closed (the
 * provider's next `ok`), and `continues` marks one still open at the day's end
 * (`until` is then that end), so the next day's replay keeps it open.
 */
export const noEligibleRowSchema = z.object({
  v: z.literal(LEDGER_ROW_VERSION),
  kind: z.literal("no-eligible"),
  at: finiteNonNegative,
  provider: providerSchema,
  until: finiteNonNegative.optional(),
  continues: z.literal(true).optional(),
});

const tokenCountsSchema = z.object({
  input: tokenCount,
  cacheRead: tokenCount,
  cacheWrite: tokenCount,
  cacheWrite1h: tokenCount.optional(),
  output: tokenCount,
});

/**
 * One line of an hourly file: rows per (hour, account, session, model). Tokens
 * are the nested `tokens` object of allowance §2.1; {@link parseRow} also reads
 * the flat `inTok`/`cacheReadTok`/`cacheWriteTok`/`outTok` form that the first
 * writer published, so a rollup already on disk is never lost.
 */
export const rollupRowSchema = z.object({
  v: z.literal(LEDGER_ROW_VERSION),
  kind: z.literal("rollup"),
  id: z.string().max(256),
  hour: finiteNonNegative,
  provider: providerSchema,
  accountId: accountIdSchema,
  session: z.string().regex(SESSION_PATTERN).nullable(),
  model: z.string().regex(MODEL_PATTERN),
  n: z.number().int().nonnegative(),
  tokens: tokenCountsSchema,
  first: z.array(windowReadingSchema).max(16).nullable(),
  last: z.array(windowReadingSchema).max(16).nullable(),
  censoredMinutes: z.number().finite().min(0).max(60),
  /** The group's delegating conversation: the first non-null `parent` of its rows. */
  parent: z.string().regex(SESSION_PATTERN).nullable().optional(),
});

/** A pooled account id (the legacy Codex id for Codex only is checked by `accountIdFits`). */
const pooledIdSchema = z
  .string()
  .refine((id) => ACCOUNT_ID_PATTERN.test(id) || id === LEGACY_CODEX_ACCOUNT_ID);

/**
 * A snapshot's window: the key, the used fraction and the reset are required;
 * the rest default as a named, exact window reads (`slot` = `key`).
 */
const snapshotWindowSchema = windowReadingSchema.partial({
  slot: true,
  lengthMinutes: true,
  rejected: true,
  quantum: true,
});

export const snapshotRowSchema = z
  .object({
    v: z.literal(LEDGER_ROW_VERSION),
    kind: z.literal("snapshot"),
    at: finiteNonNegative,
    provider: z.enum(ACCOUNT_PROVIDERS),
    accountId: pooledIdSchema,
    windows: z.array(snapshotWindowSchema).min(1).max(16),
  })
  .strict();

export const harnessUsageRowSchema = z
  .object({
    v: z.literal(LEDGER_ROW_VERSION),
    kind: z.literal("harness-usage"),
    at: finiteNonNegative,
    provider: z.literal("native-anthropic"),
    id: z.string().regex(HARNESS_ROW_ID_PATTERN),
    /** null: an account of the pool, not known which. */
    accountId: z.string().regex(ACCOUNT_ID_PATTERN).nullable(),
    item: z.string().regex(ITEM_KEY_PATTERN),
    session: z.string().regex(SESSION_PATTERN).nullable(),
    model: z.string().regex(MODEL_PATTERN),
    tokens: tokenCountsSchema.strict(),
  })
  .strict();

/** `harness-usage` rows per (hour, account, session, model), as `rollup` sums `response` rows. */
export const harnessRollupRowSchema = z
  .object({
    v: z.literal(LEDGER_ROW_VERSION),
    kind: z.literal("harness-rollup"),
    id: z.string().max(256),
    hour: finiteNonNegative,
    provider: z.literal("native-anthropic"),
    /** null: an account of the pool, not known which. */
    accountId: z.string().regex(ACCOUNT_ID_PATTERN).nullable(),
    session: z.string().regex(SESSION_PATTERN).nullable(),
    model: z.string().regex(MODEL_PATTERN),
    n: z.number().int().nonnegative(),
    tokens: tokenCountsSchema.strict(),
  })
  .strict();

export const itemLoginRowSchema = z
  .object({
    v: z.literal(LEDGER_ROW_VERSION),
    kind: z.literal("item-login"),
    at: finiteNonNegative,
    provider: z.literal("native-anthropic"),
    item: z.string().regex(ITEM_KEY_PATTERN),
    accountId: z.string().regex(ACCOUNT_ID_PATTERN).nullable(),
    cause: z.enum(ITEM_LOGIN_CAUSES),
  })
  .strict();

const finiteTime = z.number().finite();
const poolAccountId = z.string().regex(ACCOUNT_ID_PATTERN);

/**
 * One forecast, written only when it changed materially (`forecast-history.ts`): times,
 * minutes, a share, a closed strategy and pattern-checked account ids. Never read back into
 * the model; `outcome` rows measure against it.
 */
export const forecastRowSchema = z
  .object({
    v: z.literal(LEDGER_ROW_VERSION),
    kind: z.literal("forecast"),
    at: finiteNonNegative,
    provider: z.literal("native-anthropic"),
    horizonStart: finiteNonNegative,
    next: poolAccountId.nullable(),
    usual: finiteTime.nullable(),
    soonest: finiteTime.nullable(),
    latest: finiteTime.nullable(),
    gapStart: finiteTime.nullable(),
    gapMinutes: z.number().int().nonnegative().nullable(),
    lostShare: z.number().min(0).max(1).nullable(),
    strategy: z.enum(["sticky", "ebr", "lookahead"]),
    paths: z.number().int().nonnegative(),
  })
  .strict();

const outcomeCheckSchema = z
  .object({ errorMinutes: z.number().int().nullable(), matched: z.boolean() })
  .strict()
  .nullable();

/** One real switch, measured against the forecasts current 1 h, 6 h and 24 h before it. */
export const outcomeRowSchema = z
  .object({
    v: z.literal(LEDGER_ROW_VERSION),
    kind: z.literal("outcome"),
    at: finiteNonNegative,
    provider: z.literal("native-anthropic"),
    from: poolAccountId.nullable(),
    to: poolAccountId.nullable(),
    switchKind: z.enum(["auto", "manual"]),
    before1h: outcomeCheckSchema,
    before6h: outcomeCheckSchema,
    before24h: outcomeCheckSchema,
    expectedMatched: z.boolean().nullable(),
    /** An automatic switch's cause; absent on a manual one and on rows written before it. */
    why: z.enum(SWITCH_WHYS).optional(),
  })
  .strict();

/**
 * One refused switch of Claude Code's login: when, between which accounts, the refusal's closed
 * kind and the automatic switch's cause (null for a manual one). Never read into the model.
 */
export const switchRefusedRowSchema = z
  .object({
    v: z.literal(LEDGER_ROW_VERSION),
    kind: z.literal("switch-refused"),
    at: finiteNonNegative,
    provider: z.literal("native-anthropic"),
    from: poolAccountId.nullable(),
    to: poolAccountId.nullable(),
    refusal: z.enum(FOLLOW_REFUSAL_KINDS),
    why: z.enum(SWITCH_WHYS).nullable(),
  })
  .strict();

/**
 * The last line of an hourly file whose day's transcripts were read in full, for every known login
 * item: no figure, only that the `harness-rollup` rows above it are all of them. `at` is the
 * day's start; `reread` says that they were replaced by a second read of the transcripts.
 */
export const harnessReadRowSchema = z
  .object({
    v: z.literal(LEDGER_ROW_VERSION),
    kind: z.literal("harness-read"),
    at: finiteNonNegative,
    provider: z.literal("native-anthropic"),
    reread: z.literal(true).optional(),
  })
  .strict();

export const ledgerRowSchema = z.discriminatedUnion("kind", [
  responseRowSchema,
  noEligibleRowSchema,
  rollupRowSchema,
  snapshotRowSchema,
  harnessUsageRowSchema,
  harnessRollupRowSchema,
  itemLoginRowSchema,
  forecastRowSchema,
  outcomeRowSchema,
  switchRefusedRowSchema,
  harnessReadRowSchema,
]);

export type ResponseRow = z.infer<typeof responseRowSchema>;
export type NoEligibleRow = z.infer<typeof noEligibleRowSchema>;
export type RollupRow = z.infer<typeof rollupRowSchema>;
export type SnapshotRow = z.infer<typeof snapshotRowSchema>;
export type HarnessUsageRow = z.infer<typeof harnessUsageRowSchema>;
export type HarnessRollupRow = z.infer<typeof harnessRollupRowSchema>;
export type ItemLoginRow = z.infer<typeof itemLoginRowSchema>;
export type ForecastLedgerRow = z.infer<typeof forecastRowSchema>;
export type OutcomeLedgerRow = z.infer<typeof outcomeRowSchema>;
export type SwitchRefusedRow = z.infer<typeof switchRefusedRowSchema>;
export type HarnessReadRow = z.infer<typeof harnessReadRowSchema>;
export type LedgerRow = z.infer<typeof ledgerRowSchema>;
/** The rows of traffic claudish served: what `claudish stats` counts. */
export type TrafficRow = ResponseRow | NoEligibleRow | RollupRow;

export function isTrafficRow(row: LedgerRow): row is TrafficRow {
  return row.kind === "response" || row.kind === "no-eligible" || row.kind === "rollup";
}

/** The upstream plan-type value, lower-cased into the closed set. Absent → null. */
export function planClassOf(raw: string | null | undefined): PlanClass | null {
  if (raw === null || raw === undefined) return null;
  const value = raw.trim().toLowerCase();
  if (value.length === 0) return null;
  return (PLAN_CLASSES as readonly string[]).includes(value) ? (value as PlanClass) : "other";
}

/**
 * The window key (allowance §1.4), defined once in the model's `readings.ts`
 * so a ledger row and a state.json reading key the same window the same way.
 */
export function windowKeyFor(provider: AccountProvider, window: UsageWindow): string {
  return windowKey(provider, window);
}

/** A snapshot's windows as guarded readings; a window whose name fails its pattern is dropped. */
export function readingsOf(
  provider: AccountProvider,
  usage: UsageSnapshot | undefined
): WindowReading[] | null {
  const readings = (readingsFromSnapshot(provider, usage, CODEX_QUANTUM) ?? []).filter(
    (reading) => windowReadingSchema.safeParse(reading).success
  );
  return readings.length > 0 ? readings : null;
}

export interface ResponseRowInput {
  provider: LedgerProvider;
  requestId: string;
  attempt: number;
  at: number;
  accountId: string;
  /** Written only when it passes ACCOUNT_LABEL_PATTERN; null writes none. */
  label: string | null;
  planClass: PlanClass | null;
  session: string | null | undefined;
  model: string;
  reason: SelectReason | undefined;
  outcome: ResponseOutcome;
  tokens: TokenCounts | null;
  finalInput: number | null;
  usage?: UsageSnapshot;
  /** The delegating conversation's session id; dropped unless it passes SESSION_PATTERN. */
  parent?: string | null;
  /** Anthropic's `request-id` header; dropped unless it passes REQUEST_ID_PATTERN. */
  upstreamRequestId?: string | null;
}

/** A row whose account id is not one of its provider's (see {@link accountIdFits}). */
function accountMismatch(row: LedgerRow): boolean {
  if (row.kind === "no-eligible" || row.kind === "harness-read") return false;
  // Forecast and outcome rows name accounts only through their pattern-checked fields.
  if (row.kind === "forecast" || row.kind === "outcome" || row.kind === "switch-refused")
    return false;
  // The kinds whose schema allows it: a login claudish does not know, use of an unknown account.
  if (row.accountId === null) return false;
  return !accountIdFits(row.provider, row.accountId);
}

function count(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

/**
 * Build a response row through every guard, or null when an identifier that
 * cannot be replaced (the account id, the request id) fails its pattern, or the
 * row would not fit one write.
 */
export function buildResponseRow(input: ResponseRowInput): ResponseRow | null {
  if (!accountIdFits(input.provider, input.accountId)) return null;
  const row: ResponseRow = {
    v: LEDGER_ROW_VERSION,
    kind: "response",
    at: input.at,
    id: `${input.requestId}:${input.attempt}:${input.accountId}`,
    provider: input.provider,
    accountId: input.accountId,
    label: input.label !== null && ACCOUNT_LABEL_PATTERN.test(input.label) ? input.label : null,
    planClass: input.planClass,
    session: input.session && SESSION_PATTERN.test(input.session) ? input.session : null,
    model: MODEL_PATTERN.test(input.model) ? input.model : "other",
    reason:
      input.reason !== undefined && (SELECT_REASONS as readonly string[]).includes(input.reason)
        ? input.reason
        : null,
    outcome: input.outcome,
    inTok: count(input.tokens?.input),
    cacheReadTok: count(input.tokens?.cacheRead),
    cacheWriteTok: count(input.tokens?.cacheWrite),
    ...(input.tokens ? oneHourTok(input.tokens) : {}),
    outTok: count(input.tokens?.output),
    finalInTok: count(input.finalInput),
    windows: isAccountProvider(input.provider) ? readingsOf(input.provider, input.usage) : null,
  };
  // A parent that fails its pattern, or names the row's own session, is dropped (the key
  // omitted), never the row: attribution is optional, the row is not.
  const parent = input.parent;
  if (parent && SESSION_PATTERN.test(parent) && parent !== row.session) row.parent = parent;
  const upstream = input.upstreamRequestId;
  if (upstream && REQUEST_ID_PATTERN.test(upstream)) row.upstreamRequestId = upstream;
  return responseRowSchema.safeParse(row).success ? row : null;
}

/**
 * One usage reading of one pooled account as a `snapshot` row, or null when
 * the id is not the provider's or no window survives its guards.
 */
export function buildSnapshotRow(input: {
  provider: AccountProvider;
  at: number;
  accountId: string;
  usage: UsageSnapshot | undefined;
}): SnapshotRow | null {
  if (!accountIdFits(input.provider, input.accountId)) return null;
  const windows = readingsOf(input.provider, input.usage);
  if (!windows) return null;
  const row: SnapshotRow = {
    v: LEDGER_ROW_VERSION,
    kind: "snapshot",
    at: input.at,
    provider: input.provider,
    accountId: input.accountId,
    windows,
  };
  return snapshotRowSchema.safeParse(row).success ? row : null;
}

/**
 * One Claude Code response read from its transcript as a `harness-usage` row,
 * or null when an identifier fails its pattern. A model outside the pattern is
 * written as `other`, a session outside it as null. `accountId` null: an account
 * of the pool, not known which.
 */
export function buildHarnessUsageRow(input: {
  at: number;
  requestId: string;
  accountId: string | null;
  item: string;
  session: string | null;
  model: string;
  tokens: TokenCounts;
}): HarnessUsageRow | null {
  if (!REQUEST_ID_PATTERN.test(input.requestId)) return null;
  const row: HarnessUsageRow = {
    v: LEDGER_ROW_VERSION,
    kind: "harness-usage",
    at: input.at,
    provider: "native-anthropic",
    id: `h:${input.requestId}`,
    accountId: input.accountId,
    item: input.item,
    session: input.session && SESSION_PATTERN.test(input.session) ? input.session : null,
    model: MODEL_PATTERN.test(input.model) ? input.model : "other",
    tokens: {
      input: count(input.tokens.input),
      cacheRead: count(input.tokens.cacheRead),
      cacheWrite: count(input.tokens.cacheWrite),
      ...oneHourWrites(input.tokens),
      output: count(input.tokens.output),
    },
  };
  return harnessUsageRowSchema.safeParse(row).success ? row : null;
}

/** `{cacheWrite1h}` when the one-hour share is positive (capped at the cache writes), else nothing. */
export function oneHourWrites(tokens: TokenCounts): { cacheWrite1h?: number } {
  const n = Math.min(count(tokens.cacheWrite1h), count(tokens.cacheWrite));
  return n > 0 ? { cacheWrite1h: n } : {};
}

/** Claude Code's login item `item` held `accountId` (null: a login claudish does not know). */
export function buildItemLoginRow(input: {
  at: number;
  item: string;
  accountId: string | null;
  cause: ItemLoginCause;
}): ItemLoginRow | null {
  const row: ItemLoginRow = {
    v: LEDGER_ROW_VERSION,
    kind: "item-login",
    at: input.at,
    provider: "native-anthropic",
    item: input.item,
    accountId: input.accountId,
    cause: input.cause,
  };
  return itemLoginRowSchema.safeParse(row).success ? row : null;
}

export function buildNoEligibleRow(provider: AccountProvider, at: number): NoEligibleRow {
  return { v: LEDGER_ROW_VERSION, kind: "no-eligible", at, provider };
}

/** One serialized line, or null when it would not fit one atomic append. */
export function serializeRow(row: LedgerRow): string | null {
  const line = `${JSON.stringify(row)}\n`;
  return Buffer.byteLength(line, "utf8") <= MAX_ROW_BYTES ? line : null;
}

/**
 * A rollup in the first writer's flat token form, rewritten to the nested
 * `tokens` object. Anything else is returned as is. A row carrying both forms
 * keeps its nested `tokens`.
 */
function nestRollupTokens(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const row = value as Record<string, unknown>;
  if (row.kind !== "rollup" || "tokens" in row) return value;
  const { inTok, cacheReadTok, cacheWriteTok, outTok, ...rest } = row;
  return {
    ...rest,
    tokens: { input: inTok, cacheRead: cacheReadTok, cacheWrite: cacheWriteTok, output: outTok },
  };
}

/** Parse one line; null for anything that is not a valid v1 row. */
export function parseLedgerRow(line: string): LedgerRow | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = ledgerRowSchema.safeParse(nestRollupTokens(value));
  return parsed.success && !accountMismatch(parsed.data) ? parsed.data : null;
}

function tokensOf(row: ResponseRow): TokenCounts {
  return {
    input: row.inTok,
    cacheRead: row.cacheReadTok,
    cacheWrite: row.cacheWriteTok,
    ...((row.cacheWrite1hTok ?? 0) > 0 ? { cacheWrite1h: row.cacheWrite1hTok } : {}),
    output: row.outTok,
  };
}

/** A response row's `{cacheWrite1hTok}` when the one-hour share is positive, else nothing. */
function oneHourTok(tokens: TokenCounts): { cacheWrite1hTok?: number } {
  const n = oneHourWrites(tokens).cacheWrite1h;
  return n ? { cacheWrite1hTok: n } : {};
}

/** A snapshot row's windows as readings, each default filled in. */
function snapshotReadings(row: SnapshotRow): WindowReading[] {
  return row.windows.map((w) => ({
    key: w.key,
    slot: w.slot ?? w.key,
    lengthMinutes: w.lengthMinutes ?? null,
    usedFraction: w.usedFraction,
    resetAt: w.resetAt,
    rejected: w.rejected ?? false,
    quantum: w.quantum ?? 0,
  }));
}

/** A row as the model's event; null for a row the model does not fold (`item-login`). */
/**
 * The event the allowance model folds for `row`: `toEvent`'s, and for an
 * `item-login` row (no spend, so `toEvent` gives none) its observation, which
 * the model folds into coverage runs (`AllowanceState.itemRuns`).
 */
export function modelEventOf(row: LedgerRow): AllowanceEvent | null {
  if (row.kind === "item-login") {
    return {
      kind: "item-login",
      at: row.at,
      item: row.item,
      account: row.accountId,
      cause: row.cause,
    };
  }
  return toEvent(row);
}

export function toEvent(row: LedgerRow): AllowanceEvent | null {
  switch (row.kind) {
    case "snapshot":
      return {
        kind: "snapshot",
        at: row.at,
        account: row.accountId,
        windows: snapshotReadings(row),
      };
    case "harness-usage":
      return {
        kind: "response",
        id: row.id,
        at: row.at,
        account: row.accountId,
        session: row.session,
        model: row.model,
        tokens: { ...row.tokens },
        finalInput: row.tokens.input + row.tokens.cacheRead + row.tokens.cacheWrite,
        windows: null,
        outcome: "ok",
      };
    case "harness-rollup":
      return {
        kind: "rollup",
        id: row.id,
        hour: row.hour,
        account: row.accountId,
        session: row.session,
        model: row.model,
        n: row.n,
        tokens: { ...row.tokens },
        first: null,
        last: null,
        censoredMinutes: 0,
      };
    case "item-login":
    case "forecast":
    case "outcome":
    case "switch-refused":
    case "harness-read":
      return null;
    case "response":
      return {
        kind: "response",
        id: row.id,
        at: row.at,
        account: row.accountId,
        session: row.session,
        model: row.model,
        tokens: tokensOf(row),
        finalInput: row.finalInTok,
        windows: row.windows,
        outcome: row.outcome,
        parent: row.parent ?? null,
      };
    case "no-eligible":
      return row.until === undefined
        ? { kind: "no-eligible", at: row.at }
        : {
            kind: "no-eligible",
            at: row.at,
            until: row.until,
            ...(row.continues ? { continues: true } : {}),
          };
    case "rollup":
      return {
        kind: "rollup",
        id: row.id,
        hour: row.hour,
        account: row.accountId,
        session: row.session,
        model: row.model,
        n: row.n,
        tokens: { ...row.tokens },
        first: row.first,
        last: row.last,
        censoredMinutes: row.censoredMinutes,
        parent: row.parent ?? null,
      };
  }
}

/** When a row happened: a rollup's hour start, every other row's `at`. */
export function ledgerRowTime(row: LedgerRow): number {
  return row.kind === "rollup" || row.kind === "harness-rollup" ? row.hour : row.at;
}

/** `YYYY-MM-DD` of a UTC instant. */
export function utcDay(at: number): string {
  const d = new Date(at);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${d.getUTCFullYear()}-${mm}-${dd}`;
}

/** The epoch ms of a `YYYY-MM-DD` UTC day's midnight, or NaN. */
export function dayStart(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

/**
 * `claudish.allowance.v1`: the allowance report's wire schema (allowance
 * architecture §3.1), and the `allowance_status` answer that carries it to the
 * Claude Code mod (§3.4).
 *
 * ## One schema, three readers
 *
 * `claudish usage codex --forecast --json`, the MCP tool `allowance_status` and the
 * magus mod's `allowance-source.ts` all read this shape. Fields are only ever
 * ADDED within v1: a renamed or removed field breaks a script or blanks the mod
 * band with no error on our side. Times are ISO strings for scripts; the pure
 * core uses ms and the shell converts.
 *
 * The objects are not strict, so a reader built against an older v1 keeps
 * parsing a newer report and drops what it does not know.
 *
 * ## Model-visible
 *
 * The MCP answer reaches the model: it carries no project, and a session id is
 * at most 8 characters (`sessions[].session`). Both are checked here, so a
 * builder that leaks a full id fails validation instead of shipping it.
 */

import { z } from "zod";
import { FOLLOW_REFUSAL_KINDS } from "./follow-refusal-kinds.js";

export const ALLOWANCE_REPORT_SCHEMA = "claudish.allowance.v1";

/** The closed glyph set of the one sparkline renderer (`sparkline`, §1.10), and space. */
export const SPARKLINE_GLYPHS = "▁▂▃▄▅▆▇█▒▓┊ ";

const iso = z.iso.datetime({ offset: true });
const fraction = z.number().min(0).max(1);
const finite = z.number().finite();
const nonNegative = z.number().finite().min(0);

const quantilesOf = <T extends z.ZodType>(t: T) =>
  z.object({ p10: t, p25: t, p50: t, p75: t, p90: t });

const alertLevel = z.enum(["warn", "critical"]);
const strategyName = z.enum(["sticky", "ebr", "lookahead"]);
const evidence = z.enum(["none", "window-only", "partial", "full"]);
const unit = z.enum(["tok", "account-fraction"]);

const paceGapSchema = z.object({ kind: z.enum(["7d", "5h"]), start: iso, end: iso }).strict();
const provenance = z.enum(["observed", "reset-inferred", "unknown"]);
const semantics = z.enum(["fixed-start", "sliding", "unknown"]);
const gapKind = z.enum(["7d", "5h"]);
const exactness = z.enum(["single-session", "pro-rata", "external-unidentified", "uncalibrated"]);

/**
 * One span of the Claude API price (`apiPrice`, `accounts[].apiPriceWeek`): dollars to the cent
 * (null: nothing priced), tokens, unpriced tokens.
 */
const apiPriceSpanSchema = z
  .object({
    usd: nonNegative.nullable(),
    tokens: z.number().int().nonnegative(),
    unpricedTokens: z.number().int().nonnegative(),
  })
  .strict();

const accountSchema = z.object({
  label: z.string(),
  id: z.string(),
  planClass: z.string().nullable(),
  /** Governing-window fraction deliverable before the governing reset. */
  deliverable: fraction.nullable(),
  binding: z.string().nullable(),
  windows: z.array(
    z.object({
      key: z.string(),
      displayId: z.string(),
      usedFraction: fraction,
      resetAt: iso.nullable(),
      provenance,
      semantics,
    })
  ),
  /**
   * λ is an output of a `lookahead` plan's stay simulation (types.ts
   * `Plan.lambda`). The report never computes it, so null means NOT COMPUTED;
   * it never means "no switch".
   */
  lambda: z.union([z.literal(0), z.literal(1)]).nullable(),
  /** The quality of each estimate: `prior`, `coarse` or `calibrated`. */
  calibration: z.object({ beta: z.string(), kappa: z.string().nullable() }),
  /**
   * How the account's size is known: `measured` (its own readings), `peer` (a
   * measured account of the same plan), `assumed` (neither: the pool's typical
   * size, an explicit assumption). Absent: no size (the report is in account
   * fractions), or an older claudish.
   */
  sizing: z.enum(["measured", "peer", "assumed"]).optional(),
  /**
   * The account the pool is on: `state.json` `active` read at report time, the
   * same predicate as `usage`. At most one is true; all are false when
   * no account is active or the active one is disabled or removed (it is then
   * not in `accounts[]`). Added within v1; absent from a report of an older
   * claudish.
   */
  active: z.boolean().optional(),
  /**
   * The 0-based position in `usage`, disabled accounts counted.
   * `accounts[]` holds only ENABLED accounts, so an index into it is not the
   * profile number; the number is `order + 1`. Added within v1; absent from a
   * report of an older claudish.
   */
  order: z.number().int().min(0).optional(),
  /**
   * The share of the account's GOVERNING window expected to expire unused at
   * its next governing reset `at`, as p10 / p50 / p90 over the trajectory's
   * paths: points of the whole window, the unit of the window's remaining
   * share, so remaining − lost is the reserve above the switch-at mark plus the
   * drain before `at` (the same in both units). Independent of
   * `horizonHours`: the simulation always reaches that reset. Resets apply at
   * hour starts, so demand between `at` and the next hour counts as spent (a
   * slight under-statement). Null for an unread account, a sliding governing
   * window or one without a reset time, a reset past the simulation grid, or
   * no evidence. Added within v1; absent from a report of an older claudish.
   */
  lostAtReset: z
    .object({ at: iso, p10: fraction, p50: fraction, p90: fraction })
    .nullable()
    .optional(),
  /**
   * The allowance the account gives per week, in tokens (weighted by token type when the pool
   * weighs them): its governing window's measured size, or a same-plan peer's, scaled to seven
   * days. The measured priority order sorts by it. Absent: not measured.
   */
  weeklyTokens: nonNegative.optional(),
  /** 1-based place in the order the switching rule fills accounts in. */
  priority: z.number().int().min(1).optional(),
  /** The order is the user's pin (every row carries it then); absent: measured or config order. */
  priorityPinned: z.literal(true).optional(),
  /**
   * Whole days since the account last served a request claudish recorded; for an account that
   * served none in the ledger, the ledger's age (unused at least that long). Absent: no ledger.
   */
  unusedDays: z.number().int().nonnegative().optional(),
  /**
   * What the account's own last 7 days of use would cost on the metered Claude API, at the cloud
   * models catalog's prices (the same rule as `apiPrice`, grouped by the account that served each
   * row). Absent: a Codex pool, nothing priced in the catalog, or an older claudish.
   */
  apiPriceWeek: apiPriceSpanSchema.optional(),
});

const remedySchema = z.object({
  kind: z.enum(["cut", "pause", "not-addressable"]),
  cutToPercent: z.number().min(0).max(100).nullable(),
  until: iso.nullable(),
  pauseHours: nonNegative.nullable(),
  reason: z.enum(["external-use", "no-grid-point"]).nullable(),
  /** The one line every surface prints. */
  text: z.string(),
});

const alertSchema = z.object({
  level: alertLevel,
  since: iso,
  /** Absolute, so a reader formats it at render time (R19): ms since the Unix epoch, the median start. */
  gapStartEpoch: nonNegative,
  gapStart: quantilesOf(iso).nullable(),
  gapEnd: quantilesOf(iso).nullable(),
  gapHours: quantilesOf(nonNegative).nullable(),
  pGap: fraction,
  binding: z.array(z.object({ account: z.string(), window: z.string() })),
  remedy: remedySchema,
});

/** One hour of `trajectory.history`, and of each account's `historyByAccount` series. */
const historyPoint = z.object({
  at: iso,
  remaining: finite,
  provenance: z.enum(["observed", "reset-inferred"]),
});

/** One predicted switch (`trajectory.switches[]`, `trajectory.slower.switches[]`). */
const switchSchema = z.object({
  accountId: z.string(),
  soonest: iso,
  usual: iso,
  latest: iso,
  probability: fraction,
  /**
   * The relative likelihood of this takeover per hour: `p[i]` covers the
   * hour starting at `start + i × stepHours`, `start` on the forecast's
   * hourly grid. Peak-normalised (the largest entry is 1, 3 decimals); the
   * total mass is `probability`. A Gaussian kernel over the paths' takeover
   * times, except a takeover too tight to smooth (at a fixed reset): then
   * the per-hour count, often a single `[1]`. Leading and trailing zeros
   * are trimmed. `p` is shape only: the hour to show is `usual`, never the
   * argmax. A smoothed hill has a flat top (within 5 % of 1 for 15-20 h on a
   * real pool), and the highest hour inside it is sampling noise; two
   * switches' argmaxes can even swap order while their medians do not.
   * Added within v1; absent from a report of an older claudish.
   */
  likelihood: z
    .object({
      start: iso,
      stepHours: z.literal(1),
      p: z.array(z.number().min(0).max(1)).min(1),
    })
    .optional(),
});

/** One projected blocked run (`trajectory.blocked[]`, `trajectory.slower.blocked[]`). */
const blockedSchema = z.object({ from: iso, to: iso, kind: gapKind, probability: fraction });

const trajectorySchema = z.object({
  history: z.array(historyPoint),
  /**
   * `history` split per read account, in `accounts[]` order, for the LAST 24 h
   * only (at ≥ generatedAt − 24 h, at most 25 points each): each point is that
   * account's own term at the same `at`, so the accounts' `remaining` at one
   * `at` sum to `history`'s. `accountId` is `accounts[].id`. Empty with no
   * evidence. Added within v1; absent from a report of an older claudish.
   */
  historyByAccount: z
    .array(z.object({ accountId: z.string(), history: z.array(historyPoint) }))
    .optional(),
  forecast: z.array(
    z.object({ at: iso, p10: finite, p50: finite, p90: finite, pBlocked: fraction })
  ),
  resets: z.array(
    z.object({ at: iso, account: z.string(), window: z.string(), projected: z.boolean() })
  ),
  blocked: z.array(blockedSchema),
  /**
   * When each account takes over, over the trajectory's simulated paths:
   * `soonest` / `usual` / `latest` are the p10 / p50 / p90 of its FIRST
   * takeover on the paths where it has one inside the horizon, `probability`
   * the share of paths that have one (entries under 0.1 are dropped). The
   * active account appears too once it takes back over (after its reset).
   * `accountId` is `accounts[].id`; map it to `accounts[].order + 1` for the
   * profile number. Ordered by `usual`. Empty with one account, no evidence, or
   * no takeover inside the horizon. Added within v1; absent from a report of
   * an older claudish.
   */
  switches: z.array(switchSchema).optional(),
  /**
   * The representative path's every takeover (the one future `switches` draws),
   * returns included, in time order. Absent when none, or from an older claudish.
   */
  takeovers: z.array(z.object({ accountId: z.string(), at: iso }).strict()).optional(),
  /**
   * The account the paths start on (`accounts[].id`), the one the panel draws first: for the
   * Claude pool the account being spent now by evidence. Null when it is no read account.
   * Absent with no evidence, or from an older claudish.
   */
  startAccountId: z.string().nullable().optional(),
  /**
   * Where that path has each account out of service: from the end of a stretch
   * it served to the refill of its most-spent window, with that window's
   * simulated used share when it stopped. Absent when none.
   */
  exhaustedByAccount: z
    .array(z.object({ accountId: z.string(), from: iso, to: iso, usedFraction: fraction }).strict())
    .optional(),
  /**
   * The same simulated paths again with every hour's demand × `factor` (0.667,
   * "a third less busy"), each on its own capacity draw: `switches` and
   * `blocked` by exactly the rules above. The forecast panel draws its `slower`
   * row from them ("no gap" when `blocked` is empty) and its "slow down and it
   * lasts" time from the first switch's `usual`; an empty `switches` means no
   * takeover inside the horizon at that pace. The slower scenario is NOT
   * guaranteed better, under any strategy: after a short-window reset the two
   * runs can drain different accounts, so a slower switch or gap can come
   * earlier. Compare the two; never assume. Added within v1; absent from a
   * report of an older claudish.
   */
  slower: z
    .object({
      factor: z.number().gt(0).lt(1),
      switches: z.array(switchSchema),
      blocked: z.array(blockedSchema),
    })
    .optional(),
  /**
   * The drawn path's gaps (the same path as `takeovers`): each blocked stretch, open-ended
   * (`end` null) when still blocked at the horizon, with the share of all paths blocked over it,
   * a level (24 h or more: critical) and the accounts whose windows block it. Absent: no gap.
   */
  gaps: z
    .array(
      z
        .object({
          start: iso,
          end: iso.nullable(),
          hours: nonNegative,
          probability: fraction,
          level: z.enum(["warn", "critical"]),
          accountIds: z.array(z.string()),
        })
        .strict()
    )
    .optional(),
  /**
   * The drawn path's coming week: the accounts it serves from, of the read accounts, and the
   * allowance (to each account's switch-at) left unused at each account's next refill, as a
   * share and in tokens (absent in account-fraction).
   */
  weekUnused: z
    .object({
      accountsInUse: z.number().int().nonnegative(),
      accounts: z.number().int().nonnegative(),
      unusedShare: fraction,
      unusedTokens: nonNegative.optional(),
    })
    .strict()
    .optional(),
  /**
   * Accounts like the pool's typical one that would serve the drawn path's unserved demand:
   * 0 keeps up, 20 means 20 or more; `at` the window of its first gap.
   */
  /**
   * Per hour of the horizon (at most 168 entries, from `start`): the drawn path's served tokens
   * by the account serving them, in serving order ([] for an hour nothing served; more than one
   * part for an hour split at a switch), and demand (served + unserved) across all paths. In
   * tokens; absent in account-fraction.
   */
  hourly: z
    .object({
      start: iso,
      stepHours: z.literal(1),
      served: z.array(z.array(z.object({ accountId: z.string(), tokens: nonNegative }).strict())),
      demand: z
        .object({
          p10: z.array(nonNegative),
          p50: z.array(nonNegative),
          p90: z.array(nonNegative),
        })
        .strict()
        .optional(),
    })
    .strict()
    .optional(),
  /**
   * `hourly` for a simulation with no measured window size, which has no token count to send: the
   * same hours and parts, each `accountFraction`, the share of one account's governing window
   * served that hour (every account counted as the same size), and no demand. A report carries
   * `hourly` or `hourlyFraction`, never both.
   */
  hourlyFraction: z
    .object({
      start: iso,
      stepHours: z.literal(1),
      served: z.array(
        z.array(z.object({ accountId: z.string(), accountFraction: nonNegative }).strict())
      ),
    })
    .strict()
    .optional(),
  accountsNeeded: z
    .object({
      add: z.number().int().nonnegative(),
      at: z.enum(["week", "5h"]),
      pace: z.enum(["short", "long"]),
    })
    .strict()
    .optional(),
  /** The server-rendered sparkline: only the closed glyph set, so a reader can draw it verbatim. */
  spark48: z.string().regex(/^[▁▂▃▄▅▆▇█▒▓┊ ]*$/u),
});

/**
 * claudish cu each account served per hour over the last 14 days (MTL-297).
 * `cu[i]` covers the UTC hour starting at `start + i × stepHours`; the last
 * cell is the current, partial hour. Every `accounts[]` entry comes first, in
 * that order and all zeros when unused, then any other account (disabled or
 * removed) that served in the span. A positive cell is at least 1, so an hour
 * an account served never reads as idle. `unit` is always tok, whatever the
 * report's `unit`. `censored` lists `[cell, minutes]` (ascending, minutes
 * 1–60) when the POOL had no eligible account: such a cell's cu is what was
 * served, so a zero there means blocked, not idle; a blockage still in
 * progress counts up to the report time. `coveredFrom` is the first
 * hour the ledger has a row for, clamped to `start`; an earlier zero means
 * claudish was not recording yet. Added within v1; absent from a report of an
 * older claudish.
 *
 * `noAccount` lists `[cell, cu]` (ascending) of what the pool used and no
 * account is known to have served: in no `accounts[]` cell, and part of the
 * hour's total. Absent when there is none, and from an older claudish.
 *
 * `unknown` lists runs `[first cell, cells]` (ascending) of hours whose use is not known,
 * because the transcripts of their day were not all read. Their `cu` is only the part that was
 * read: no figure for the hour, in no rate, and never to be drawn as low use. Absent when there
 * is none, and from an older claudish.
 */
const usageSchema = z.object({
  start: iso,
  stepHours: z.literal(1),
  hours: z.literal(336),
  unit: z.literal("tok"),
  coveredFrom: iso.nullable(),
  accounts: z.array(
    z.object({
      accountId: z.string(),
      cu: z.array(z.number().int().min(0)).length(336),
    })
  ),
  noAccount: z
    .array(z.tuple([z.number().int().min(0).max(335), z.number().int().min(1)]))
    .optional(),
  unknown: z
    .array(z.tuple([z.number().int().min(0).max(335), z.number().int().min(1).max(336)]))
    .optional(),
  censored: z.array(z.tuple([z.number().int().min(0).max(335), z.number().int().min(1).max(60)])),
});

const sessionSchema = z.object({
  /** The first 8 characters of a Claude Code session id, or `unattributed`. Local data. */
  session: z.union([z.string().max(8), z.literal("unattributed")]),
  /**
   * The first 8 characters of the Claude Code conversation that delegated this
   * session through the claudish MCP server (`create_session`, `team`), so a
   * reader can sum a conversation's children. It is the conversation live in the
   * calling window when the call ran; a later `/clear` there does not move it.
   * Null for a session claudish did not spawn from MCP (interactive claudish, CLI
   * `team`, `serve`, `run_prompt`), one recorded by an older claudish, and
   * `unattributed`. Local data. Added within v1; absent from a report of an older
   * claudish.
   */
  parent: z.union([z.string().max(8), z.null()]).optional(),
  account: z.string(),
  window: z.string(),
  share: fraction,
  usedFraction: fraction.nullable(),
  cu: nonNegative,
  tokens: z.object({
    in: nonNegative,
    out: nonNegative,
    cacheRead: nonNegative,
    cacheWrite: nonNegative,
  }),
  models: z.record(z.string(), nonNegative),
  exactness,
  firstAt: iso,
  lastAt: iso,
});

export const allowanceReportSchema = z.object({
  schema: z.literal(ALLOWANCE_REPORT_SCHEMA),
  generatedAt: iso,
  /** When the forecast behind the report was computed; null with no forecast yet. */
  forecastAt: iso.nullable(),
  /** The pool reported: the Codex pool, or the Claude pool when asked for it. */
  provider: z.enum(["openai-codex", "native-anthropic"]),
  strategy: strategyName,
  /**
   * The strategy the alerts and the trajectory simulate (`alertStrategy`):
   * `ebr` while `strategy` is `lookahead`. Added within v1; absent from a report
   * of an older claudish, where it equals `strategy`.
   */
  alertModel: strategyName.optional(),
  evidence,
  unit,
  assumption: z.literal("equal-capacity").nullable(),
  horizonHours: z.number().min(1).max(168),
  accounts: z.array(accountSchema),
  combined: z.object({ remainingNow: finite.nullable(), capacity: finite.nullable() }),
  burn: z.object({
    /**
     * Null while the ledger covers less than the rate's half-life (24 h long,
     * 2 h short): a decayed mean of a few minutes reads as a sustained rate.
     */
    long: nonNegative.nullable(),
    short: nonNegative.nullable(),
    /**
     * Tokens per hour over the last 7 days, a plain mean over the hours the
     * ledger covers in them (`weekRate`); null under a day of ledger. Absent
     * from an older claudish.
     */
    week: nonNegative.nullable().optional(),
    /**
     * The hours `week` covers: 168, or fewer while the ledger is younger than a week. Label
     * the figure with this span ("since Dec 2", "last 3.4 days"), never "last 7 days" when it
     * is under 168. Null under a day of ledger. Absent from an older claudish.
     */
    weekHours: nonNegative.nullable().optional(),
    /**
     * The safe pace in tokens per hour (tok/h): the highest burn rate at which no 7d gap
     * of 1 h or more is projected over the alert simulation horizon (to the
     * latest governing reset + 24 h, at least 96 h; NOT `horizonHours`), with
     * the forecast's hour-of-week profile and the alert model. Under an active
     * alert it is the top alert's remedy: `cutToPercent / 100 × burn.long` for a
     * cut, 0 for a pause or a not-addressable gap. Otherwise it is scanned
     * (resolution about 6 %; a lower bound when capped at 64 × the refill
     * throughput). Reported whenever `status` is `ok`, also while `long` is null
     * (the ledger is shorter than its half-life); null under
     * `insufficient-evidence`, or while the forecast runs in account fractions
     * (no measured account size): its demand is then no rate in tokens. Always null for Claude,
     * whose safe pace is `pool.safe`: the tokens are one machine's, the allowance every device's.
     */
    sustainable: nonNegative.nullable(),
    /**
     * Claude only: the pool's pace as the accounts' percentages report it, every device's use in
     * it. Each figure is a share of all enabled accounts' weekly allowance per 7 days (1: all of
     * them emptied each week), an account counted at its plan's measured size. `week` and `day`:
     * the last 7 days and 24 hours, null while too few of their hours are covered. `safe`: the
     * highest pace with no weekly gap before the horizon; `week` is over it exactly when the
     * forecast has one. `hiddenUpTo`: the most the week may have used besides, unseen: after the last
     * reading of windows that have refilled since, and since the last reading of an enabled account,
     * each only when it is longer than the account's shortest window lasts, or than 5 hours for one
     * with a weekly window only. Absent for Codex, with no reading, and from an older claudish.
     */
    pool: z
      .object({
        week: nonNegative.nullable(),
        day: nonNegative.nullable(),
        safe: nonNegative.nullable(),
        hiddenUpTo: nonNegative.nullable(),
      })
      .optional(),
    /**
     * With `pool`: `short`, `long` and `week` with every token counted once. The three beside it
     * are weighted as the model weighs them (a cache read a tenth of an input token), which is no
     * number a person can count. Absent from an older claudish.
     */
    tokens: z
      .object({
        short: nonNegative.nullable(),
        long: nonNegative.nullable(),
        week: nonNegative.nullable(),
      })
      .optional(),
    /** With `pool`: when an account's weekly percentage was last read; null: none was. */
    reportedTo: iso.nullable().optional(),
    /**
     * Claude only: the accounts' sizes in tokens are measured. An older claudish forecast in tokens
     * only then. Absent for Codex and from an older claudish.
     */
    sized: z.boolean().optional(),
    /**
     * Claude only: the time up to which Claude Code's own usage is read from its transcripts, the
     * earliest of the login items the pool uses. Null while one of them is not read yet. The rates
     * and the forecast are too low by what was used after it. Absent for Codex and from an older
     * claudish.
     */
    readTo: iso.nullable().optional(),
    unit: z.string(),
  }),
  alerts: z.array(alertSchema),
  blockedNow: z.boolean(),
  /**
   * The fewest extra accounts like the pool's typical one (its median W; in
   * account-fraction, one account-window) that leave the alert model's own
   * simulation with no `at` gap (week first, then 5h) at the `pace` rate
   * through the horizon. 0: the pool keeps up. 20 means 20 or more. null: no
   * evidence or no read account, so no capacity to copy. Absent: an older
   * claudish.
   */
  accountsNeeded: z
    .object({
      add: z.number().int().min(0).max(20),
      at: z.enum(["week", "5h"]),
      pace: z.enum(["short", "long"]),
    })
    .strict()
    .nullable()
    .optional(),
  /**
   * The forecast at this week's pace as one deterministic simulation (the run
   * `accountsNeeded` and the safe-pace scan read): its gaps of an hour or more,
   * and the same simulation at `slowerFactor` × the pace. A gap is listed
   * exactly when `accountsNeeded.add` > 0. null with no evidence; absent from
   * an older claudish.
   */
  paceForecast: z
    .object({
      slowerFactor: z.number().gt(0).lt(1),
      gaps: z.array(paceGapSchema),
      slowerGaps: z.array(paceGapSchema),
    })
    .strict()
    .nullable()
    .optional(),
  /**
   * The one process that switches Claude Code's login for every session (the
   * lease in `state.json`): its session name, whether it is a launch or the
   * auto-switch screen, since when, and whether it is the process that wrote
   * this report. null: no session switches now (the next eligible one takes
   * over at its next check), or a Codex pool. Absent: an older claudish.
   */
  switcher: z
    .object({
      session: z.string().min(1).max(80),
      kind: z.enum(["launch", "autoswitch"]),
      since: iso,
      self: z.boolean(),
    })
    .strict()
    .nullable()
    .optional(),
  /**
   * The last refused automatic switch of the Claude pool, while none has gone through since
   * (`state.json` `followRefusals`, newest): when, from the account in Claude Code's login to the
   * one it was to move to (`accounts[].id`), the closed reason, and the refusal's own text (never
   * token material). Absent (or null): not blocked, a Codex pool, or an
   * older claudish.
   */
  switchBlocked: z
    .object({
      at: iso,
      from: z.string(),
      to: z.string(),
      kind: z.enum(FOLLOW_REFUSAL_KINDS),
      reason: z.string().max(600),
    })
    .strict()
    .nullable()
    .optional(),
  /**
   * What the Claude pool's use in the last 7 and 30 days would cost on the metered Claude API,
   * priced from the cloud models catalog per model and token type (`api-price.ts`): per span the
   * dollars (null when no token in it is priced), the tokens used, and those no price covered.
   * Null: a Codex pool, the catalog prices no Claude API connection, or the ledger could not be
   * read. Absent: an older claudish.
   */
  apiPrice: z
    .object({
      lastWeek: apiPriceSpanSchema,
      lastMonth: apiPriceSpanSchema,
    })
    .strict()
    .nullable()
    .optional(),
  status: z.enum(["ok", "insufficient-evidence"]),
  trajectory: trajectorySchema,
  sessions: z.array(sessionSchema),
  usage: usageSchema.optional(),
});

export type AllowanceReport = z.infer<typeof allowanceReportSchema>;

/**
 * The report's top-level parts an `allowance_status` caller may ask for alone
 * (`sections`). Every other key is the header and is always sent.
 */
export const ALLOWANCE_REPORT_SECTIONS = [
  "accounts",
  "alerts",
  "burn",
  "combined",
  "sessions",
  "trajectory",
  "usage",
] as const;

export type AllowanceReportSection = (typeof ALLOWANCE_REPORT_SECTIONS)[number];

/**
 * The sections every full answer carries, from the first v1 on. A section
 * added later (`usage`) is absent from an older claudish's full answer, so a
 * full answer is checked against these only; a section named in `sections` is
 * required whatever its age.
 */
export const ALLOWANCE_REPORT_SECTIONS_V1_BASE = [
  "accounts",
  "alerts",
  "burn",
  "combined",
  "sessions",
  "trajectory",
] as const satisfies readonly AllowanceReportSection[];

const partialReport = allowanceReportSchema.partial({
  accounts: true,
  alerts: true,
  burn: true,
  combined: true,
  sessions: true,
  trajectory: true,
  usage: true,
});

/**
 * The `allowance_status` MCP answer (§3.4): the mod contract's version and
 * capabilities, then the report, or null with a one-line reason (no account
 * pool for the provider, the service could not load). Mod contract v1 is NOT
 * bumped: `allowance` is an additive capability, and mod 2.10.x declines any
 * other version.
 *
 * `sections` (added within v1) marks a PARTIAL report: the caller asked for
 * those sections, sorted, and `allowance` carries the header plus only them,
 * each of which must be present. Without it, the V1_BASE sections must be
 * present; `usage` may be absent (an older claudish).
 */
export const allowanceStatusAnswerSchema = z
  .object({
    contract_version: z.literal(1),
    capabilities: z.array(z.string()),
    sections: z.array(z.enum(ALLOWANCE_REPORT_SECTIONS)).min(1).optional(),
    allowance: partialReport.nullable(),
    reason: z.string().optional(),
    /** With `render`: the header only, and the panel or band row as styled lines. */
    rendered: z
      .object({
        part: z.enum(["row", "panel"]),
        columns: z.number().int().min(20).max(400),
        renderedAt: iso,
        styles: z.array(
          z
            .object({
              fg: z.string().optional(),
              bg: z.string().optional(),
              bold: z.literal(true).optional(),
            })
            .strict()
        ),
        lines: z.array(
          z.array(z.union([z.string(), z.tuple([z.string(), z.number().int().nonnegative()])]))
        ),
      })
      .optional(),
  })
  .superRefine((answer, ctx) => {
    if (answer.allowance === null) return;
    // A rendered answer carries the report's header and no section.
    if (answer.rendered !== undefined && answer.sections === undefined) return;
    const wanted: readonly AllowanceReportSection[] =
      answer.sections ?? ALLOWANCE_REPORT_SECTIONS_V1_BASE;
    for (const section of wanted) {
      if (answer.allowance[section] === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["allowance", section],
          message: `section ${section} is missing`,
        });
      }
    }
  });

export type AllowanceStatusAnswer = z.infer<typeof allowanceStatusAnswerSchema>;

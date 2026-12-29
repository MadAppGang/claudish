/**
 * The allowance view the panel and the row draw: an account pool's report, numbered and in epoch
 * ms, with nothing left that a renderer would have to decode. Moved from the magus claudish mod
 * (`types/index.d.ts`, the `ClaudishAllowance*` types); `vendor`, `nextAccount` and `switchAt` are
 * added here. view-of-report.ts builds it from claudish's own report.
 *
 * All times are epoch ms; fractions are 0..1; rates are compute units per hour (cu/h) whatever the
 * view's `unit`, which is the pool's (remaining and capacity).
 */

export type AllowanceSpan = "5h" | "week";

export type AllowanceWindow = {
  span: AllowanceSpan;
  usedFraction: number;
  /** how near the switch-at: 0 at or past it, 1 within 5 points, 2 within 10; absent further away */
  nearness?: 0 | 1 | 2;
  resetAt: number | null;
  /** read from the account, not inferred from a reset */
  observed: boolean;
};

export type AllowanceViewAccount = {
  /** 1-based place in the account list, disabled accounts counted */
  number: number;
  /** the account's label, display-safe, at most 40 characters; null without one */
  label: string | null;
  /** the plan class, display-safe, at most 40 characters */
  plan: string | null;
  /** a 5h and a week window at most */
  windows: AllowanceWindow[];
  /** the account in use now; null when unknown */
  active: boolean | null;
  /** the median share of the governing window expected to expire unused at its next refill; null when unknown */
  lostShare: number | null;
  /** when that refill is; absent or null when unknown */
  lostAt?: number | null;
  /** the governing window; absent or null when unknown or another length */
  binding?: AllowanceSpan | null;
  /** true when the account's login must be renewed before claudish can use it; absent when not known */
  relogin?: true;
  /** when its login ends, epoch ms; set only once that is near or past */
  loginEndsAt?: number;
  /**
   * how its size is known: its own readings, a same-plan account's, or assumed (the pool's typical
   * size; the screen says `size assumed`); absent when the forecast is in account fractions
   */
  sizing?: "measured" | "peer" | "assumed";
  /** the allowance per week it was measured to give, in weighted tokens; absent when not measured */
  weeklyTokens?: number;
  /** its 1-based rank in the order the switching rule uses it; absent without a priority order */
  priority?: number;
  /** whole days since it last served; absent when never seen or unknown */
  unusedDays?: number;
  /**
   * what its last 7 days would cost on the metered Claude API (the report's
   * `accounts[].apiPriceWeek`): dollars, null when nothing of it was priced, and the tokens no
   * catalog price covered; absent when the report sends none
   */
  apiPriceWeek?: { usd: number | null; unpricedTokens: number };
  /** the tokens it served in the last 7 days, as recorded (the report's `apiPriceWeek.tokens`) */
  usedTokensWeek?: number;
};

/** A projected time with no allowance left, from the report's thresholded alerts: the only source of a future ╳. */
export type AllowanceGap = {
  level: "warn" | "critical";
  /** the median start */
  startAt: number;
  /** the median end; null when none is projected */
  endAt: number | null;
  /** the median length in hours */
  hours: number | null;
  /** the probability the gap happens */
  pGap: number;
  /** the one-line remedy, display-safe, at most 160 characters */
  remedy: string;
  /** the numbers of the accounts whose windows bind it */
  accounts: number[];
};

/** A window refill: the trajectory's reset. */
export type AllowanceRefill = {
  at: number;
  account: number | null;
  span: AllowanceSpan | null;
  projected: boolean;
};

/** One hour of the forecast of the pool's remaining allowance, and the share of paths blocked then. */
export type AllowancePoint = {
  at: number;
  p10: number;
  p50: number;
  p90: number;
  pBlocked: number;
};

/**
 * When an account takes over (its first takeover inside the horizon): `at` the usual time,
 * `soonest`..`latest` its likely window, `probability` the share of paths where it happens.
 */
export type AllowanceSwitch = {
  account: number;
  at: number;
  soonest: number;
  latest: number;
  probability?: number;
};

/** One hour of an account's own remaining allowance: `observed` read, not inferred from a refill. */
export type AllowanceHistoryPoint = { at: number; remaining: number; observed: boolean };

/** An account's last 24 hours, by number. */
export type AllowanceHistory = { account: number; points: AllowanceHistoryPoint[] };

/** One takeover of the trajectory's future: account `account` serves from `at` (ms). */
export type AllowanceTakeover = { account: number; at: number };

/**
 * What the drawn path serves per hour (the report's `trajectory.hourly` or `hourlyFraction`):
 * `start` the hour the first entry covers (ms), then per hour the parts served, by account number,
 * in serving order ([] idle). `amount` is in the forecast's unit: tokens, or a share of an
 * account's window.
 */
export type AllowanceHourly = {
  start: number;
  served: { account: number; amount: number }[][];
  /** beside `paceShare`: the amounts are shares of an account's window, while `pastUse` is tokens */
  inShares?: true;
};

export type AllowanceWeekUnused = {
  inUse: number;
  accounts: number;
  unusedShare: number;
  unusedTokens: number | null;
};

/** An account spent in the trajectory's future, from `from` to `to` (ms), `used` its window's share then. */
export type AllowanceExhausted = {
  account: number;
  from: number;
  to: number;
  used: number;
  /** how near the account's lower switch-at the stop is (`withSwitchAtScale`) */
  nearness?: 0 | 1 | 2;
};

/** Why automatic switching is blocked: what the panel says to do follows from it. */
export type SwitchBlockedKind = "relogin-required" | "locked" | "other";

export type AllowanceSwitchBlocked = {
  at: number;
  from: number | null;
  to: number | null;
  kind: SwitchBlockedKind;
  reason: string;
};

/** Switch-at fractions per window. */
export type SwitchAtValues = { "5h"?: number; week?: number };

export type AllowanceView = {
  generatedAt: number;
  status: "ok" | "insufficient-evidence";
  evidence: "none" | "window-only" | "partial" | "full";
  /** the pool quantities' unit (remaining and capacity); never the rates' */
  unit: "tok" | "account-fraction";
  /** the vendor whose pool this is, as the panel's sentences name it */
  vendor: "Codex" | "Claude";
  /** tokens per hour. short: the recent rate; long: the day's; safe: the sustainable rate */
  /** week: tokens per hour over the last 7 days, a plain mean; absent or null with less than a day */
  /** weekHours: the hours `week` really covers (under 168 while the ledger is younger than a week) */
  rate: {
    short: number | null;
    long: number | null;
    week?: number | null;
    weekHours?: number | null;
    safe: number | null;
  };
  /**
   * the Claude pool's pace, every device's use in it (the report's `burn.pool`): shares of all
   * accounts' weekly allowance per 7 days, null where not known. `hiddenUpTo`: the most the week
   * may have used besides. With it, `rate` is this machine's tokens alone, and the safe pace is
   * turned into them (`safePaceOf`); absent for Codex and from an older claudish
   */
  paceShare?: {
    week: number | null;
    day: number | null;
    safe: number | null;
    hiddenUpTo: number | null;
  };
  /** with `paceShare`: when an account's weekly percentage was last read (`burn.reportedTo`); null: never */
  percentReadAt?: number | null;
  /**
   * the time up to which Claude Code's own usage is read (the report's `burn.readTo`); null: not
   * read yet; absent where the report does not say (Codex, an older claudish)
   */
  usageReadTo?: number | null;
  /**
   * whether the accounts' sizes are measured, so the forecast ran in tokens (the report's
   * `burn.sized`); absent where the report does not say (Codex, an older claudish)
   */
  usageSized?: boolean;
  accounts: AllowanceViewAccount[];
  pool: { remaining: number | null; capacity: number | null };
  gaps: AllowanceGap[];
  /** nothing is left now: the only source of the now-cell ╳ */
  blockedNow: boolean;
  /**
   * accounts to add to keep up with the pace (the report's `accountsNeeded`): `add` more accounts
   * like the pool's typical one close every `at` gap at the `pace` rate; 0 keeps up, 20 means 20 or
   * more; null when the capacity is unknown
   */
  accountsNeeded: { add: number; at: "week" | "5h"; pace: "short" | "long" } | null;
  /**
   * the one session that switches accounts for every session (the report's `switcher`): its name,
   * launch or auto-switch screen, since when (ms), and whether it is this process; null when none
   */
  switcher: { session: string; kind: "launch" | "autoswitch"; since: number; self: boolean } | null;
  /**
   * the last automatic switch was refused and none has gone through since (the report's
   * `switchBlocked`): when (ms), from and to by account number (null for an account the view does
   * not list), the closed reason and the refusal's text; absent or null when not blocked
   */
  switchBlocked?: AllowanceSwitchBlocked | null;
  /**
   * every takeover of the trajectory's one future, returns included (the report's
   * `trajectory.takeovers`), by account number, in time order; absent from a report that does not
   * send it, and the panel then reads `switches`
   */
  takeovers?: AllowanceTakeover[];
  /**
   * the last real switch of Claude Code's login, by account number, when the drawer knows it
   * (the auto-switch screen reads it from the follow state): after the report was built, it is
   * the current state in place of the forecast's
   */
  realSwitch?: { account: number; at: number };
  /**
   * the account the trajectory's paths start on (the report's `trajectory.startAccountId`), by
   * number: the forecast's first stretch is this account's, whichever account Claude Code holds;
   * absent from a report that does not send it, and the panel then starts from `active`
   */
  pathStart?: number;
  /**
   * this week's use of the pool (the report's `weekUnused`): accounts in use of all, and the
   * allowance the forecast leaves unused this week as a share and in tokens (null: no size)
   */
  weekUnused?: AllowanceWeekUnused;
  /** the priority order is the user's own (pinned), not the measured one */
  priorityPinned?: true;
  /** what the drawn path serves per hour for the coming week, from the one simulation run */
  hourly?: AllowanceHourly;
  /**
   * this machine's own tokens per past hour, from its ledger, every account and the use of no known
   * account summed (the report's `usage`): the past beside a forecast in tokens whose level came from that ledger. `used[i]`
   * covers the hour from `start` + i hours (ms). null: such a forecast without the ledger's hours,
   * so no past is drawn; absent: the forecast's level came from the windows, and the past is the
   * drop in `history`
   */
  pastUse?: { start: number; used: number[] } | null;
  /**
   * beside `paceShare`: `pastUse` by account (the report's `usage`), and the use of no known account
   * apart. An account's percentage counts every device, so a drop in `history` in hours without
   * tokens here is another device's. Absent: the two cannot be told apart
   */
  hereUse?: {
    start: number;
    accounts: { account: number; used: number[] }[];
    noAccount: number[];
  };
  /**
   * the past hours whose use is not known, because Claude Code's transcripts of them were not all
   * read (the report's `usage.unknown`), as spans of whole hours (ms): in none of the rates, and in
   * `pastUse` only the part that was read. Absent when there is none
   */
  unknownUse?: { from: number; to: number }[];
  /** how many hours ahead the forecast reaches (the report's `horizonHours`); absent when not known */
  horizonHours?: number;
  /**
   * the times that future has an account unable to serve, a window spent, from the end of its use
   * to the window's refill (the report's `trajectory.exhaustedByAccount`), with the window's used
   * share then; absent when not sent
   */
  exhausted?: AllowanceExhausted[];
  refills: AllowanceRefill[];
  forecast: AllowancePoint[];
  /** null: no forecast */
  switches: AllowanceSwitch[] | null;
  history?: AllowanceHistory[] | null;
  /** the account the switching rule picks next, as a decision and not a time; null when none */
  nextAccount: number | null;
  /** the switch-at values: the pool's, and each account's own (by number) */
  switchAt?: { pool: SwitchAtValues; accounts: Record<number, SwitchAtValues> };
};

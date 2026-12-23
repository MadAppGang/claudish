/**
 * Test data for the allowance-panel tests: the golden WARN and no-evidence reports as views, and a
 * flat text form of drawn lines.
 */

import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
import {
  GOLDEN_ALLOWANCE_AT,
  GOLDEN_ALLOWANCE_NO_EVIDENCE_ANSWER,
  GOLDEN_ALLOWANCE_WARN_ANSWER,
} from "../auth/accounts/allowance-status-golden.js";
import { CHART_ROWS } from "./forecast.js";
import type { PaneLine } from "./lines.js";
import { type ViewOfReportOptions, viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

export const GOLDEN_NOW = Date.parse(GOLDEN_ALLOWANCE_AT);

/**
 * The golden WARN report, with its one gap also in the trajectory (`trajectory.gaps`), where the
 * panel reads gaps: the same run as the alert, by account id.
 */
export function warnReport(): AllowanceReport {
  const report = structuredClone(GOLDEN_ALLOWANCE_WARN_ANSWER.allowance) as AllowanceReport;
  const idOf = new Map(report.accounts.map((a) => [a.label, a.id] as const));
  (report.trajectory as { gaps?: unknown }).gaps = report.alerts.map((a) => ({
    start: new Date(a.gapStartEpoch ?? Date.parse(a.gapStart!.p50)).toISOString(),
    end: a.gapEnd?.p50 ?? null,
    hours: a.gapHours?.p50 ?? 0,
    probability: a.pGap,
    level: a.level,
    accountIds: a.binding.flatMap((b) => idOf.get(b.account) ?? []),
  }));
  return report;
}

export function noEvidenceReport(): AllowanceReport {
  return structuredClone(GOLDEN_ALLOWANCE_NO_EVIDENCE_ANSWER.allowance) as AllowanceReport;
}

export function warnView(o: Partial<ViewOfReportOptions> = {}): AllowanceView {
  return viewOfReport(warnReport(), { vendor: "Codex", ...o });
}

const MIN = 60_000;
const HOUR = 60 * MIN;

/** The eight labels of {@link eightAccountView}: long email addresses, as a Claude pool names them. */
export const EIGHT_LABELS = [
  "work@madappgang.com",
  "i@madappgang.com",
  "mail@erudenko.com",
  "jack.rudenko.personal@example-company.com",
  "ops@madappgang.com",
  "billing.team@erudenko.com",
  "research@madappgang.com",
  "night-shift@madappgang.com",
] as const;

/**
 * Eight accounts labelled with email addresses, on the golden WARN view's clock and alerts:
 * 1 active, 45% of its 5 hours left; 2 nothing used (full meters); 3 no 5-hour window open;
 * 4 and 6 need a new login; 5 no reading at all; 7 nothing left of its 5 hours; 8 a little used.
 * Account 1 has history for the last hour only. A takeover chain 2 → 3 → 8 → 7 ahead, and
 * per-account thresholds on 3 and 8; two accounts to add to keep this week's pace.
 */
export function eightAccountView(): AllowanceView {
  const base = warnView();
  const now = GOLDEN_NOW;
  const w = (span: "5h" | "week", usedFraction: number, resetIn: number) => ({
    span,
    usedFraction,
    resetAt: now + resetIn,
    observed: true,
  });
  const accounts: AllowanceView["accounts"] = EIGHT_LABELS.map((label, i) => ({
    number: i + 1,
    label,
    plan: "max",
    windows: [],
    active: i === 0,
    lostShare: null,
    lostAt: null,
  }));
  accounts[0]!.windows = [w("5h", 0.55, 2 * HOUR + 52 * MIN), w("week", 0.3, 4 * 24 * HOUR)];
  accounts[0]!.lostShare = 0.12;
  accounts[0]!.lostAt = now + 4 * 24 * HOUR;
  accounts[1]!.windows = [w("5h", 0, 5 * HOUR), w("week", 0, 6 * 24 * HOUR)];
  accounts[1]!.lostShare = 0.4;
  accounts[1]!.lostAt = now + 6 * 24 * HOUR;
  accounts[2]!.windows = [w("week", 0.6, 3 * 24 * HOUR + 5 * HOUR)];
  accounts[3]!.relogin = true;
  accounts[5]!.relogin = true;
  accounts[6]!.windows = [w("5h", 1, 47 * MIN), w("week", 0.95, 23 * HOUR)];
  accounts[7]!.windows = [w("5h", 0.2, 4 * HOUR + 10 * MIN), w("week", 0.1, 5 * 24 * HOUR)];
  const take = (account: number, inMs: number) => ({
    account,
    at: now + inMs,
    soonest: now + inMs - HOUR,
    latest: now + inMs + HOUR,
    probability: 0.9,
  });
  return {
    ...base,
    accounts,
    refills: [
      { at: now + 4 * 24 * HOUR, account: 1, span: "week", projected: false },
      { at: now + 2 * HOUR + 52 * MIN, account: 1, span: "5h", projected: false },
    ],
    switches: [
      take(2, HOUR + 18 * MIN),
      take(3, 2 * HOUR + 18 * MIN),
      take(8, 15 * HOUR + 18 * MIN),
      take(7, 3 * 24 * HOUR + 19 * HOUR),
    ],
    history: [
      {
        account: 1,
        points: [
          { at: now - 50 * MIN, remaining: 0.5, observed: true },
          { at: now - 10 * MIN, remaining: 0.45, observed: true },
        ],
      },
    ],
    switchAt: { pool: { "5h": 0.9, week: 1 }, accounts: { 3: { "5h": 0.6 }, 8: { week: 0.8 } } },
    accountsNeeded: { add: 2, at: "week", pace: "short" },
  };
}

/** A line's text, styles dropped. */
export function textOf(line: PaneLine): string {
  return line.map((p) => (typeof p === "string" ? p : p.text)).join("");
}

/** The fixed-height rows above the time axis, including blank chart rows. */
export function switchChartRows(lines: readonly PaneLine[]): PaneLine[] {
  const axis = lines.findIndex(
    (line) => /─{4}/u.test(textOf(line)) && textOf(line).includes("now")
  );
  return axis < CHART_ROWS ? [] : lines.slice(axis - CHART_ROWS, axis);
}

/** A line's width in cells (code points). */
export function widthOf(line: PaneLine): number {
  return [...textOf(line)].length;
}

/** All lines' text, one per line. */
export function textOfAll(lines: readonly PaneLine[]): string {
  return lines.map(textOf).join("\n");
}

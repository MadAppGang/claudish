// Pure layout of the forecast panel: a view in, styled lines out, in the order of the approved v12
// design (ai-docs/reports/2026-10-27-allowance-band-design/forecast-panel.ts): the alert headline,
// the NEXT SWITCH card, the relay strip, the `next` line, SPEED, the pool's SWITCH AT line, LEFT
// NOW, then a legend whose first line is the profile key. Moved from the magus claudish mod
// (`hooks/status/forecast.ts`); the mod now draws the lines claudish renders over MCP
// (`allowance_status` with `render`), and claudish's own screen draws the same lines.
// The panel names accounts by their label, in their profile colour; the band row keeps the
// profile numbers, and the legend's profile key maps one to the other.
// One function per section; each returns [] when the view carries nothing for it, so a part the
// report does not hold (what an hour ahead serves, who served each past hour, any
// forecast at all) is simply absent, never computed here. No I/O, no clock, no
// colour but AllowanceColors.
//
// Every line fits the panel's columns: a sentence wraps at a word (a duration is one word:
// `2h 52m` never splits), and a section that runs out of room drops a whole column, never part of
// a number or time. Below COMPACT_COLUMNS the panel draws only the headline, NEXT SWITCH in one
// line, `next` and LEFT NOW's meters.
//
// The same rules as the row (row.ts): a red ╳ comes only from the report's verdict (the view's
// gaps and blockedNow), never from the forecast's pBlocked; only a chip or badge cell carries a
// backgroundColor (the profile chips, the relay strip's `unused → lost` tag); the design's grey fog
// behind the predicted half is not painted.

import { shellWord } from "../auth/accounts/account-label.js";
import { switchAtPercent } from "../auth/accounts/types.js";
import { truncate } from "../tui/viz/text.js";
import {
  SWEEP_CELLS,
  isSpending,
  lightLine,
  spendSweepHead,
  sweepHead,
  sweepTintAt,
} from "./active-sweep.js";
import { type AllowanceColors, badgeInk, tint } from "./colors.js";
import {
  NO_DATA_MARK,
  type PaneLine,
  type PaneSegment,
  isGraphic,
  lineCells,
  padLine,
} from "./lines.js";
import {
  MINUS,
  NO_WINDOW,
  SPEED_SLOW_SHARE,
  gaugeCells,
  gaugePace,
  paceVerdict,
  poolPaceInTokens,
  profileChip,
  profileChipInk,
  profileColor,
  profileNameColor,
  rateCells,
  rateValue,
  safePaceOf,
  usdText,
  verdictColor,
} from "./row.js";
import { EXHAUSTED_TINTS, exhaustedTintOf } from "./switch-at-scale.js";
import { drawnView, forecastHeld, percentagesUnread, usageUnread } from "./usage-read.js";
import type {
  AllowanceHistory,
  AllowanceSpan,
  AllowanceSwitch,
  AllowanceView,
  AllowanceViewAccount,
  AllowanceWindow,
} from "./view.js";

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;

/** A row label's width: the relay strip's, `next`'s and the speed rows' first column. */
export const LABEL_CELLS = 15;
/** The relay strip's label column where LABEL_CELLS leaves no room for its cells: `active` and a space. */
export const RELAY_LABEL_MIN = 7;
/** The indent of the lines under the headline and of the NEXT SWITCH card. */
export const INDENT = "   ";
/** A meter (left now, lost) in eighths. */
export const METER_CELLS = 8;
/** The speed bar's widest and narrowest: the bar is the graphic, so the words around it go first. */
export const SPEED_CELLS = 36;
export const SPEED_MIN = 8;
/**
 * The NEXT SWITCH card's widest and narrowest (frame included); narrower than CARD_MIN it is one
 * line. Up to CARD_MAX the card, its chart and its axis use the panel's whole width; the cap keeps
 * a very wide answer under the MCP render's byte budget.
 */
export const CARD_MAX = 200;
export const CARD_MIN = 40;
/** The forecast's reach, in hours, from which "this week" describes it: six of the seven days. */
const WEEK_HORIZON_HOURS = 144;
/** Below this many columns the panel is compact: no card fits, so no relay strip or SPEED either. */
export const COMPACT_COLUMNS = INDENT.length + CARD_MIN;
/** The relay strip's span: this week's Monday 00:00 (local) to the end of next Monday. */
export const RELAY_DAYS = 8;
/** The relay strip's past at most: the future is always the larger part (and the past at most a fifth). */
export const RELAY_PAST_MAX_HOURS = 24;
export { EXHAUSTED_TINTS };
export { USAGE_READ_FRESH_MS } from "./usage-read.js";
/**
 * The relay strip's cells per day at the least (12-hour cells). It takes as many as the width
 * allows, `(columns − label) / RELAY_DAYS` whole cells a day, so the strip ends at the right edge
 * (less than RELAY_DAYS cells short) and every day starts on a cell.
 */
export const RELAY_MIN_CELLS_PER_DAY = 2;
/** The finest the strip goes: hourly cells, as fine as the history it draws. */
export const RELAY_MAX_CELLS_PER_DAY = 24;
/** The alert headline's likelihood dots: pGap in tenths. */
export const LIKELY_DOTS = 10;
// LEFT NOW's columns, as the design spaces them.
/** The account column at its widest: `[n] ` and a name, then two cells before the next column. */
const LEFT_NAME_MAX = 32;
/** The fewest name characters a layout with more than the meters keeps beside the chip. */
const LEFT_NAME_MIN_CHARS = 6;
const LEFT_STATE_CELLS = 9;
/** A name in the account key, at its longest: one long email must not make the key one column. */
const KEY_NAME_MAX = 24;
/** The key grids' indent and the gap between their columns. */
const KEY_INDENT = "  ";
const KEY_GAP = "   ";

/** Every sentence the panel says on its own, so tests and callers name them rather than retype them. */
export const FORECAST_TEXT = {
  insufficient: "Not enough usage recorded yet",
  /** the panel's own slice (the forecast) has not arrived yet */
  pending: "Asking claudish for the forecast",
  /** the NEXT SWITCH card's title */
  nextSwitch: "NEXT SWITCH",
  /** after NEXT SWITCH while automatic switching is off: the card then forecasts when the account runs out */
  autoSwitchOff: "auto-switch off",
  /** what the NEXT SWITCH card says, and its one-line form, while no switch is ahead */
  noSwitch: "no switch this week",
  /** the same where the forecast reaches less of the week; the time it reaches follows */
  noSwitchWithin: "no switch in the next",
  /** the same where the report holds too little for a forecast, so no switch ahead proves nothing */
  noForecast: "not enough data to forecast yet",
  /** the first of the amber lines while the last automatic switch was refused (switchBlockedLines) */
  switchBlocked: "auto-switch is blocked: ",
  /** the account list's first column: the account (the table is the screen's account list) */
  accountsHead: "ACCOUNT",
  /** LEFT NOW's lost column: the share each account's NEXT refill throws away (forward, claudish's lostAtReset) */
  lostHead: "LOST",
  /** LEFT NOW's window headings: the cells are the share LEFT, never the share used */
  left5h: "5H LEFT",
  left7d: "7D LEFT",
  /** the dim line while the switching rule fills by soonest reset because a gap is forecast */
  /** the dim label in the label column of the legend's first line */
  legendHead: "key",
  /** the legend's entry for an exhausted account's bar until its refill */
  exhausted: "exhausted until refill",
  /** LEFT NOW's column of the tokens each account served in the last 7 days */
  usedWeek: "USED/WK",
  /** the same beside a pool pace every device adds to: these tokens are this machine's */
  usedWeekHere: "THIS MAC/WK",
  /** beside an account whose login ends soon, before the time left: `ends in 2d` */
  loginEndsIn: "ends in",
  /** the same once it has ended */
  loginEnded: "login ended",
  /** SPEED while this machine's transcripts are not read: it has no rate to show */
  speedUnread: "this Mac's use is not read yet",
  /** under SPEED: the pool ran over its safe pace in the last day and this machine did not */
  othersMore: "In the last day the accounts emptied faster than this Mac's speed shows.",
  /** the reverse: this machine ran over it and the pool did not */
  othersLess: "In the last day the accounts emptied slower than this Mac's speed shows.",
  /** the chart's axis: tokens this machine alone used; and the week chart's use by it */
  thisMac: "this Mac",
  /** the week chart's use of an account by the other devices signed in to it */
  otherDevices: "other devices",
  /** LEFT NOW's column of what each account's last 7 days would cost on the metered Claude API */
  apiPriceWeek: "API $/WK",
  /** LEFT NOW's column of each account's usage threshold per window */
  switchAt: "THRESHOLD",
  /** an account claudish has no usage reading for at all */
  noReading: "no reading",
  /** an account whose login must be renewed before claudish can use it */
  logInAgain: "log in again",
} as const;

/** The headline while nothing is left now, naming the pool's vendor. */
export function blockedNowText(vendor: AllowanceView["vendor"]): string {
  return `${vendor} has nothing left now`;
}

/** The legend's groups, in the order they are drawn: the lane's state, refills, switching. */
export type LegendGroup = "state" | "refill" | "switch";

/**
 * The marks the legend can explain, each with its words and its group, in legend order (each
 * group's entries together); the legend explains only those drawn (drawnMarks). `┼` stands for
 * the switch window `├─┼─┤`.
 */
export const LEGEND: readonly (readonly [mark: LegendMark, text: string, group: LegendGroup])[] = [
  ["█", FORECAST_TEXT.thisMac, "state"],
  ["▂", FORECAST_TEXT.otherDevices, "state"],
  ["▓", "predicted", "state"],
  ["░", "no data", "state"],
  ["╳", "nothing left", "state"],
  ["━", FORECAST_TEXT.exhausted, "state"],
  ["┃", "weekly refill", "refill"],
  ["◆", "5-hour refill", "refill"],
  ["↻", "refills in", "refill"],
  ["┼", "will switch, likely between", "switch"],
];
export type LegendMark = "█" | "▂" | "▓" | "░" | "╳" | "━" | "┃" | "◆" | "┼" | "↻";

// ── small parts ───────────────────────────────────────────────────────────────

const text = (t: string, c: AllowanceColors): PaneSegment => ({ text: t, color: c.text });
const strong = (t: string, color: string): PaneSegment => ({ text: t, color, bold: true });
const dim = (t: string, c: AllowanceColors): PaneSegment => ({ text: t, color: c.dim });
const heading = (t: string, c: AllowanceColors): PaneSegment => strong(t, c.text);

/** Segments that look like a legend mark but are not one (the now line, the card's frame): drawnMarks skips them. */
const UNMARKED = new WeakSet<PaneSegment>();
function unmarked(seg: PaneSegment): PaneSegment {
  UNMARKED.add(seg);
  return seg;
}

/** A lit copy of an unmarked segment, or a cell drawn as the light (`from` null), is unmarked too. */
function adoptMarks(from: PaneSegment | null, to: PaneSegment): void {
  if (from === null || UNMARKED.has(from)) unmarked(to);
}

/**
 * The light over the account in use's block while it spends tokens: its head's cell across the
 * panel's `columns` (spendSweepHead at the gauges' pace and safe pace), so its week chart lane
 * and its ACCOUNT row are lit in the same cells on the same frame. In the account's colour up to
 * the safe pace, in the pace verdict's colour above it. Null without `spend` (the lines drawn for
 * the mod), without an account in use, or while nothing is spent.
 */
function activeLight(
  view: AllowanceView,
  now: number,
  columns: number,
  c: AllowanceColors,
  spend: { frame: number } | undefined
): { account: number; head: number; color: string } | null {
  if (spend === undefined || !Number.isFinite(columns)) return null;
  const account = currentAccount(view, now)?.number;
  if (account === undefined) return null;
  // It moves while this machine spends, at the pace the gauges read.
  const { rate, safe } = gaugePace(view);
  if (!isSpending(view.rate.short)) return null;
  const pace = isSpending(rate) ? rate : null;
  const head = spendSweepHead(
    spend.frame,
    pace ?? view.rate.short,
    pace === null ? null : safe,
    columns
  );
  if (head === null) return null;
  const fast = pace !== null && safe !== null && pace > safe;
  const color = fast ? verdictColor(paceVerdict(pace, safe), c) : profileColor(account, c);
  return { account, head, color };
}

/** A line's width in display cells: `lineCells`, the panel's one measure. */
const cells = lineCells;

/** The line padded with spaces to `n` display cells (never cut): `padLine`. */
const padTo = padLine;

function clamp01(x: number): number {
  return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
}

/** A share as a percentage: one decimal under 1 %, whole above. */
function percent(share: number): string {
  const p = Math.max(0, share) * 100;
  return p > 0 && p < 1 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`;
}

/** A meter's colour by its lit eighths: green from half, amber from a quarter, red below (the design's). */
function eighthsColor(eighths: number, c: AllowanceColors): string {
  return eighths >= METER_CELLS / 2 ? c.ok : eighths >= METER_CELLS / 4 ? c.warn : c.bad;
}

/**
 * A duration from now, as the panel writes every time: `52m`, `7h 52m`, `1d 4h`; `<1m` under a
 * minute; `now` for none or a time already past.
 */
export function untilText(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const min = Math.floor(ms / MIN_MS);
  if (min < 1) return "<1m";
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// ── flowing a line ────────────────────────────────────────────────────────────

/** A piece of a flowed line: `body` never breaks; `gap` goes before it, except where it starts a line. */
type Atom = { gap: PaneLine; body: PaneLine };

/**
 * `said`'s words as atoms in `style`, the first after `first`. A duration (`2h 52m`, `◆ 2h 52m`,
 * `1d 19h–5d 0h`) stays one atom, so a time is never split across lines.
 */
function words(said: string, style: (t: string) => PaneSegment, first: PaneLine = []): Atom[] {
  const out: string[] = [];
  for (const w of said.split(" ").filter((w) => w !== "")) {
    const last = out.length - 1;
    if (last >= 0 && /(^◆|\d[dhm])$/.test(out[last]!) && /^\d/.test(w)) out[last] += ` ${w}`;
    else out.push(w);
  }
  return out.map((w, i) => ({ gap: i === 0 ? first : [" "], body: [style(w)] }));
}

const sameLook = (a: PaneSegment, b: PaneSegment) =>
  a.color === b.color &&
  !!a.bold === !!b.bold &&
  a.backgroundColor === undefined &&
  b.backgroundColor === undefined;

/** Neighbouring segments of one look as one segment (a space between two of them included). */
function joined(line: PaneLine): PaneLine {
  const out: PaneLine = [];
  line.forEach((part, i) => {
    const prev = out[out.length - 1];
    const next = line[i + 1];
    if (typeof prev === "object" && typeof part === "object" && sameLook(prev, part))
      out[out.length - 1] = { ...prev, text: prev.text + part.text };
    else if (
      typeof prev === "object" &&
      typeof part === "string" &&
      typeof next === "object" &&
      sameLook(prev, next)
    )
      out[out.length - 1] = { ...prev, text: prev.text + part };
    else out.push(part);
  });
  return out;
}

/**
 * `lead` then `atoms`, on as many lines as `columns` needs: an atom that does not fit on the line
 * starts the next one, after `indent`. Nothing is cut; an atom wider than a whole line goes whole
 * on a line of its own.
 */
function flow(
  lead: PaneLine,
  atoms: readonly Atom[],
  columns: number,
  indent: string | PaneLine
): PaneLine[] {
  const start: PaneLine = typeof indent === "string" ? [indent] : indent;
  const out: PaneLine[] = [];
  let line: PaneLine = [...lead];
  let fresh = false;
  for (const a of atoms) {
    if (fresh) {
      line.push(...a.body);
      fresh = false;
    } else if (cells(line) + cells(a.gap) + cells(a.body) <= columns) {
      line.push(...a.gap, ...a.body);
    } else {
      out.push(line);
      line = [...start, ...a.body];
    }
    if (cells(line) >= columns) {
      out.push(line);
      line = [...start];
      fresh = true;
    }
  }
  if (!fresh) out.push(line);
  return out.map(joined);
}

/** The account claudish says is in use; undefined when none is (or claudish does not say). */
function activeAccount(view: AllowanceView): AllowanceViewAccount | undefined {
  return view.accounts.find((a) => a.active === true);
}

/**
 * The account the forecast starts on: the trajectory's own start (view.pathStart) when the view
 * lists it, else the account in use. The drawings start from currentAccount, which falls back to it.
 */
function pathStartAccount(view: AllowanceView): AllowanceViewAccount | undefined {
  const start =
    view.pathStart === undefined
      ? undefined
      : view.accounts.find((a) => a.number === view.pathStart);
  return start ?? activeAccount(view);
}

/** Account `n`'s label as claudish sends it; null without one (or without the account). */
function labelOf(view: AllowanceView, n: number): string | null {
  return view.accounts.find((a) => a.number === n)?.label ?? null;
}

/** `t` within `room` display cells: whole, or cut with `…` at its end. */
function fitText(t: string, room: number): string {
  return cells([t]) <= room ? t : truncate(t, Math.max(1, room));
}

/**
 * Account `n` as every row of the panel labels it: its number on its profile chip, then its label,
 * bold in its profile colour, cut with `…` to the cells `max` leaves. The chip is never dropped for
 * the name: without a label, or without room for a character and the `…`, the chip alone.
 */
function accountName(
  view: AllowanceView,
  n: number,
  c: AllowanceColors,
  max: number = Number.POSITIVE_INFINITY
): PaneLine {
  const chip = profileChip(n, c);
  const l = labelOf(view, n);
  const room = max - cells([chip]) - 1;
  if (l === null || (cells([l]) > room && room < 2)) return [chip];
  return [chip, " ", strong(fitText(l, room), profileNameColor(n, c))];
}

/** The active account's row background: its profile colour most of the way to the page. */
export function activeRowColor(n: number, c: AllowanceColors): string {
  return tint(profileColor(n, c), c, c.tintActiveRow);
}

/**
 * `line` on the active row's background: every cell without a background of its own (chips keep
 * theirs). Text keeps its colour where that reads on the tint and takes badgeInk's ink where it does
 * not; `dim` reads on every active tint, so the lane's idle `·` stays `dim`. Drawn marks (isGraphic)
 * keep theirs, as their colour is their meaning. Plain string parts are blank padding and take the
 * tint only.
 */
function onActiveRow(line: PaneLine, n: number, c: AllowanceColors): PaneLine {
  const backgroundColor = activeRowColor(n, c);
  return line.map((part) => {
    if (typeof part === "string") return { text: part, backgroundColor };
    if (part.backgroundColor !== undefined) return part;
    const drawn: PaneSegment = {
      ...part,
      backgroundColor,
      ...(isGraphic(part.text) ? {} : { color: badgeInk(backgroundColor, c, part.color) }),
    };
    return UNMARKED.has(part) ? unmarked(drawn) : drawn;
  });
}

/** Whether claudish says account `n`'s login must be renewed. */
function needsLogin(view: AllowanceView, n: number): boolean {
  return view.accounts.find((a) => a.number === n)?.relogin === true;
}

/** Account `n` on its chip, as the design's NEXT SWITCH card draws it: ` second `; ` 2 ` without a label. */
function accountChip(view: AllowanceView, n: number, c: AllowanceColors): PaneSegment {
  const l = labelOf(view, n);
  return l === null ? profileChip(n, c) : { ...profileChip(n, c), text: ` ${l} ` };
}

/** The takeovers ahead (usual time after now), soonest first; [] when claudish reports none. */
export function switchesAhead(view: AllowanceView, now: number): AllowanceSwitch[] {
  return (view.switches ?? [])
    .filter((s) => Number.isFinite(s.at) && s.at > now)
    .sort((a, b) => a.at - b.at);
}

/** The takeovers from the report's own time on, soonest first: the full list, else the switches. */
function takeoversSinceBuilt(view: AllowanceView, now: number): { account: number; at: number }[] {
  const built = view.generatedAt > 0 ? Math.min(view.generatedAt, now) : now;
  const source =
    view.takeovers && view.takeovers.length > 0
      ? view.takeovers
      : (view.switches ?? []).map((t) => ({ account: t.account, at: t.at }));
  return source
    .filter((t) => Number.isFinite(t.at) && t.at >= built)
    .map((t) => ({ account: t.account, at: t.at }))
    .sort((a, b) => a.at - b.at);
}

/**
 * The account in use NOW, the one current state every drawing starts from (the card's hand-off,
 * the dim start line, the next line, the week chart's band and lanes). The forecast drawn may be
 * minutes old: the latest of its takeovers at or before `now` (from the report's own time on);
 * a real switch after the report was built (view.realSwitch) instead; with neither, the account
 * the forecast starts on (pathStartAccount).
 */
export function currentAccount(view: AllowanceView, now: number): AllowanceViewAccount | undefined {
  const built = view.generatedAt > 0 ? Math.min(view.generatedAt, now) : now;
  let n = takeoversSinceBuilt(view, now)
    .filter((t) => t.at <= now)
    .at(-1)?.account;
  const real = view.realSwitch;
  if (real && Number.isFinite(real.at) && real.at > built && real.at <= now) n = real.account;
  return (
    (n === undefined ? undefined : view.accounts.find((a) => a.number === n)) ??
    pathStartAccount(view)
  );
}

/**
 * The accounts ahead in the order they serve, each from its takeover time after `now`, from the
 * current state (currentAccount) on: a takeover by the account already in use is no change and is
 * left out. The next line and the week chart's band and lanes all draw this one list.
 */
export function sequenceAhead(view: AllowanceView, now: number): { account: number; at: number }[] {
  let who = currentAccount(view, now)?.number;
  const out: { account: number; at: number }[] = [];
  for (const t of takeoversSinceBuilt(view, now)) {
    if (t.at <= now || t.account === who) continue;
    out.push(t);
    who = t.account;
  }
  return out;
}

/**
 * The next switch away from the account in use (currentAccount): the switch to the next line's
 * first account, else the first switch ahead by another account.
 */
export function nextSwitch(view: AllowanceView, now: number): AllowanceSwitch | undefined {
  const active = currentAccount(view, now)?.number;
  const ahead = switchesAhead(view, now);
  const first = sequenceAhead(view, now)[0];
  return (
    (first && ahead.find((t) => t.account === first.account)) ??
    ahead.find((t) => t.account !== active)
  );
}

/**
 * What the card says without a next switch: that there is too little data to forecast (no forecast
 * in the report, or in a pool counted in tokens under a day of ledger), else that none is ahead this week, or within the
 * shorter time the forecast reaches. null while a takeover is still ahead (an account taking over
 * again): a switch is coming then.
 */
function noSwitchText(view: AllowanceView, now: number): string | null {
  if (sequenceAhead(view, now).length > 0) return null;
  // The ledger's evidence is of tokens; a pool counted in percentages is forecast without them.
  const tooFewTokens =
    view.paceShare === undefined && (view.evidence === "none" || view.evidence === "window-only");
  if (tooFewTokens || view.switches === null || view.forecast.length === 0)
    return FORECAST_TEXT.noForecast;
  const hours = view.horizonHours;
  return hours === undefined || hours >= WEEK_HORIZON_HOURS
    ? FORECAST_TEXT.noSwitch
    : `${FORECAST_TEXT.noSwitchWithin} ${roughUntil(hours * HOUR_MS)}`;
}

/** The card's block without a next switch: `said`, then the speedometer, each where there is one. */
function quietBlock(said: string | null, speedo: PaneLine, c: AllowanceColors): PaneLine[] {
  const lines: PaneLine[] = said === null ? [] : [["  ", text(said, c)]];
  if (speedo.length === 0) return lines;
  const gauge: PaneLine = ["  ", ...speedo];
  return lines.length === 0 ? [gauge] : [...lines, [], gauge];
}

// ── B1 the alert headline ─────────────────────────────────────────────────────

/**
 * The headline: "<vendor> has nothing left now" while blockedNow, then the soonest alert (the
 * view's gaps): `!  <vendor> runs out in X, and stays out for Y.` in the alert's
 * colour (red when critical, amber when warn), `likely` and LIKELY_DOTS dots (pGap in tenths, lit
 * in that colour), then claudish's remedy, bold, on its own indented line. With more alerts, one
 * line counts them: `and <n> more this week, the longest <duration>`, dim, or red when any of them
 * is critical. Each wrapped at a word to `columns`. [] with neither, and no alert while the
 * forecast is held (forecastHeld).
 */
export function gapLines(
  view: AllowanceView,
  now: number,
  c: AllowanceColors,
  columns: number = Number.POSITIVE_INFINITY
): PaneLine[] {
  const out: PaneLine[] = [];
  if (view.blockedNow) {
    // The sentence wraps at a word after `╳ `; the ╳ stays a segment of its own (a legend mark).
    const said = flow(
      [],
      words(blockedNowText(view.vendor), (t) => strong(t, c.bad)),
      columns - 2,
      ""
    );
    said.forEach((l, i) => out.push(i === 0 ? [strong("╳", c.bad), " ", ...l] : ["  ", ...l]));
  }
  const [g, ...others] = [...drawnView(view, now).gaps].sort((a, b) => a.startAt - b.startAt);
  if (g !== undefined) {
    const color = g.level === "critical" ? c.bad : c.warn;
    const toStart = g.startAt - now;
    const lasts = gapMs(g, now);
    const span = lasts === null ? null : untilText(lasts);
    const head =
      toStart > 0
        ? `${view.vendor} runs out in ${untilText(toStart)}`
        : `${view.vendor} is out now`;
    const said = `${head}${span !== null && span !== "now" ? `, and stays out for ${span}` : ""}.`;
    const dots = Math.round(clamp01(g.pGap) * LIKELY_DOTS);
    const likely: PaneLine = [text("likely ", c)];
    if (dots > 0) likely.push({ text: "●".repeat(dots), color });
    if (dots < LIKELY_DOTS) likely.push({ text: "○".repeat(LIKELY_DOTS - dots), color: c.dim });
    const atoms = [...words(said, (t) => strong(t, color)), { gap: ["    "], body: likely }];
    // `!`, not `⚠`: OpenTUI draws `⚠` two cells wide and Bun measures one, so a full line lost a word.
    out.push(...flow([strong("!", color), "  "], atoms, columns, INDENT));
    if (g.remedy !== "")
      out.push(
        ...flow(
          [INDENT],
          words(g.remedy, (t) => heading(t, c)),
          columns,
          INDENT
        )
      );
  }
  if (others.length > 0) {
    const longest = Math.max(0, ...others.map((o) => gapMs(o, now) ?? 0));
    const color = others.some((o) => o.level === "critical") ? c.bad : c.dim;
    const said = `and ${others.length} more this week${longest > 0 ? `, the longest ${untilText(longest)}` : ""}`;
    out.push(
      ...flow(
        [INDENT],
        words(said, (t) => ({ text: t, color })),
        columns,
        INDENT
      )
    );
  }
  return out;
}

/** How long a gap lasts from `now` on, in ms; null when the report gives neither its end nor its hours. */
function gapMs(g: AllowanceView["gaps"][number], now: number): number | null {
  if (g.endAt !== null) return g.endAt - Math.max(now, g.startAt);
  return g.hours !== null && Number.isFinite(g.hours) ? g.hours * HOUR_MS : null;
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** A local time as `26 Dec 06:54`. */
function localTime(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/**
 * Why the panel has no forecast, in amber, wrapped to `columns`: the accounts' percentages are not
 * read lately, where the forecast comes from them; else the usage is unread, or the accounts' sizes
 * are not measured. [] with a forecast.
 */
export function heldForecastLines(
  view: AllowanceView,
  now: number,
  c: AllowanceColors,
  columns: number = Number.POSITIVE_INFINITY
): PaneLine[] {
  if (!forecastHeld(view, now)) return [];
  const said = heldText(view, now);
  return flow(
    [INDENT],
    words(said, (t) => ({ text: t, color: c.warn })),
    columns,
    INDENT
  );
}

function heldText(view: AllowanceView, now: number): string {
  if (percentagesUnread(view, now)) {
    const at = view.percentReadAt ?? null;
    return at === null
      ? "The accounts' percentages are not read yet; the forecast returns when they are."
      : `The accounts' percentages were last read ${localTime(at)}; the forecast returns when they are read again.`;
  }
  if (!usageUnread(view, now))
    return "The accounts' sizes are not measured yet; the forecast returns when they are.";
  const to = view.usageReadTo ?? null;
  return to === null
    ? "Claude Code's usage is not read yet; the forecast returns when it is."
    : `Claude Code's usage is read up to ${localTime(to)}; the forecast returns when the rest is read.`;
}

// ── B3 the NEXT SWITCH card ───────────────────────────────────────────────────

/** The card's three-row digits (the design's), one 4-cell glyph per character. */
export const BIG_DIGITS: Readonly<Record<string, readonly [string, string, string]>> = {
  "0": ["█▀▀█", "█  █", "█▄▄█"],
  "1": [" ▄█ ", "  █ ", " ▄█▄"],
  "2": ["▀▀▀█", "█▀▀▀", "█▄▄▄"],
  "3": ["▀▀▀█", " ▀▀█", "▄▄▄█"],
  "4": ["█  █", "▀▀▀█", "   █"],
  "5": ["█▀▀▀", "▀▀▀█", "▄▄▄█"],
  "6": ["█▀▀▀", "█▀▀█", "█▄▄█"],
  "7": ["▀▀▀█", "  █ ", " █  "],
  "8": ["█▀▀█", "█▀▀█", "█▄▄█"],
  "9": ["█▀▀█", "▀▀▀█", "▄▄▄█"],
  "-": ["    ", "▀▀▀ ", "    "],
};

/**
 * `label` as three rows of big digits, a space between glyphs: a digit or `-` as its BIG_DIGITS
 * glyph, a unit letter (`d`, `h`, `m`) small on the bottom row; anything else is skipped.
 */
export function bigDigits(label: string): [string, string, string] {
  const glyphs = [...label]
    .map((ch) => BIG_DIGITS[ch] ?? (/^[dhm]$/.test(ch) ? ([" ", " ", ch] as const) : undefined))
    .filter((g): g is readonly [string, string, string] => g !== undefined);
  return [0, 1, 2].map((r) => glyphs.map((g) => g[r]).join(" ")) as [string, string, string];
}

/**
 * A duration as the NEXT SWITCH card says it, rounded to what can be acted on: minutes under an
 * hour (`45m`), whole hours under a day (`11h`), then days and hours (`2d4h`, `4d`).
 */
export function roughUntil(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const min = Math.round(ms / MIN_MS);
  if (min < 60) return `${Math.max(1, min)}m`;
  const h = Math.round(ms / HOUR_MS);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${d}d` : `${d}d${h % 24}h`;
}

/** A switch's likely range as durations from now, `<soonest> – <latest>`, or one duration when they read the same. */
export function rangeText(s: AllowanceSwitch, now: number): string {
  const lo = roughUntil(s.soonest - now);
  const hi = roughUntil(s.latest - now);
  return lo === hi ? lo : `${lo} – ${hi}`;
}

/** The block glyphs by eighths of a row: blank to full. */
const EIGHTHS = " ▁▂▃▄▅▆▇█";
/** The card chart's height in rows of eighths (the design's two: 16 levels). */
export const CHART_ROWS = 2;

/** The past left of `now` on the card's chart: at least and at most these hours where the width allows. */
const PAST_MIN_HOURS = 6;
const PAST_MAX_HOURS = 24;

/**
 * The past's share of the card's chart, on the future's hours-per-column scale (the future then has
 * `axisCells − cells` columns over `end` hours): about a fifth of the chart, at least
 * PAST_MIN_HOURS where that takes no more than two fifths, and at most PAST_MAX_HOURS. `hours` is
 * what the `cells` columns cover. null where the chart is too narrow for a past.
 */
export function pastSpan(axisCells: number, end: number): { cells: number; hours: number } | null {
  const fifth = Math.round(axisCells / 5);
  if (fifth < 2 || !(end > 0)) return null;
  const perColOf = (cells: number) => end / Math.max(1, axisCells - cells - 1);
  let cells = Math.min(fifth, Math.max(1, Math.floor(PAST_MAX_HOURS / perColOf(fifth))));
  const forMin = Math.ceil(PAST_MIN_HOURS / perColOf(cells));
  if (cells * perColOf(cells) < PAST_MIN_HOURS && forMin <= Math.floor((axisCells * 2) / 5))
    cells = forMin;
  return { cells, hours: cells * perColOf(cells) };
}

/**
 * The allowance used over the last `hours`, one value per column of `cells`: column j covers the
 * hours from `now − (cells − j) × hours / cells` to the next column's start, and holds the largest
 * hour's use in it. An hour's use is every account's drop in remaining to that hour's point,
 * summed (a rise, a refill, is no use), so it counts every machine's use: the past beside a
 * forecast whose level came from the windows. null when nothing was used in the span, or there is
 * no history.
 */
export function pastUsageValues(
  history: readonly AllowanceHistory[] | null | undefined,
  now: number,
  hours: number,
  cells: number
): number[] | null {
  if (!history || cells < 1 || !(hours > 0)) return null;
  const used = new Map<number, number>();
  for (const h of history) {
    const points = h.points.filter((q) => q.at <= now).sort((x, y) => x.at - y.at);
    for (let k = 1; k < points.length; k++) {
      const drop = points[k - 1]!.remaining - points[k]!.remaining;
      if (drop > 0) used.set(points[k]!.at, (used.get(points[k]!.at) ?? 0) + drop);
    }
  }
  const perCol = (hours * HOUR_MS) / cells;
  const value = new Array<number>(cells).fill(0);
  for (const [at, v] of used) {
    const back = now - at;
    if (back < 0 || back >= hours * HOUR_MS) continue;
    const j = cells - 1 - Math.floor(back / perCol);
    value[j] = Math.max(value[j]!, v);
  }
  return Math.max(...value) > 0 ? value : null;
}

/**
 * This machine's tokens over the last `hours` from its ledger (the view's `pastUse`), in the columns
 * of pastUsageValues: the past beside a forecast whose level came from that ledger. An hour is
 * placed by its end, the current one by `now`, and counts what it has so far. A column is at least
 * one hour here: under that, an hourly series leaves columns no hour ends in. null when nothing was
 * used in the span, or there are no ledger hours.
 */
function ledgerUsageValues(
  pastUse: AllowanceView["pastUse"],
  now: number,
  hours: number,
  cells: number
): number[] | null {
  if (!pastUse || cells < 1 || !(hours > 0)) return null;
  const perCol = Math.max(HOUR_MS, (hours * HOUR_MS) / cells);
  const value = new Array<number>(cells).fill(0);
  pastUse.used.forEach((v, i) => {
    const start = pastUse.start + i * HOUR_MS;
    const back = now - Math.min(start + HOUR_MS, now);
    if (start >= now || back >= cells * perCol) return;
    const j = cells - 1 - Math.floor(back / perCol);
    value[j] = Math.max(value[j]!, v);
  });
  return Math.max(...value) > 0 ? value : null;
}

/**
 * Which columns of ledgerUsageValues cover an hour whose use is not known (the view's
 * `unknownUse`); null when none does.
 */
function unknownPastCells(
  view: AllowanceView,
  now: number,
  hours: number,
  cells: number
): boolean[] | null {
  if (!view.pastUse || cells < 1 || !(hours > 0)) return null;
  const perCol = Math.max(HOUR_MS, (hours * HOUR_MS) / cells);
  const unknown = new Array<boolean>(cells).fill(false);
  for (const span of view.unknownUse ?? []) {
    const oldest = now - cells * perCol;
    const first = span.from + Math.max(0, Math.floor((oldest - span.from) / HOUR_MS)) * HOUR_MS;
    for (let start = first; start < Math.min(span.to, now); start += HOUR_MS) {
      const back = now - Math.min(start + HOUR_MS, now);
      if (back < cells * perCol) unknown[cells - 1 - Math.floor(back / perCol)] = true;
    }
  }
  return unknown.includes(true) ? unknown : null;
}

/** A window's short label: `5h`, `7d`. */
const SPAN_LABEL = { "5h": "5h", week: "7d" } as const;

/** One account's line of the badge table: its number, and per window span, what is left and when it refills. */
type BadgeRow = {
  n: number;
  /** `open: false`: a 5-hour slot with no window open, drawn as a dim `∞` and no time. */
  windows: Partial<Record<"5h" | "week", { left: string; due: string; open?: false }>>;
};

/** Account `n` as a badge-table row: each window claudish sends, its whole percent left and the compact time to its refill (`6d6h`, `12m`; '' without a refill ahead). */
function badgeRow(view: AllowanceView, n: number, now: number): BadgeRow {
  const account = view.accounts.find((a) => a.number === n);
  const windows: BadgeRow["windows"] = {};
  for (const span of ["5h", "week"] as const) {
    const w = account?.windows.find((x) => x.span === span);
    // An account read with no 5-hour window open: `∞` in its slot, never a blank.
    if (w === undefined && span === "5h" && (account?.windows.length ?? 0) > 0) {
      windows[span] = { left: NO_WINDOW_MARK, due: "", open: false };
      continue;
    }
    if (w === undefined || !Number.isFinite(w.usedFraction)) continue;
    windows[span] = {
      left: `${Math.round((1 - clamp01(w.usedFraction)) * 100)}%`,
      due: w.resetAt !== null && w.resetAt > now ? untilText(w.resetAt - now).replace(" ", "") : "",
    };
  }
  return { n, windows };
}

/**
 * Badge-table rows as lines (the user's), aligned as a table: per row its number chip, ` <n> ` on
 * the solid profile colour in chip ink, bold, padded inside the chip to the widest number; then one
 * column per window span any row has, 5h then 7d, one plain space between two columns, the first
 * straight after the chip. A cell is a two-tone badge: ` <span> ` on the profile colour tinted by
 * tintSegment[0], straight into ` <NN%> <dur> ` tinted by tintSegment[1], each in the ink that reads
 * on its tint (badgeInk; dim first for a window not open), the percent right-aligned and the time
 * left-aligned to the column's widest (no time column when `time` is false or no row has one). A
 * row without the window leaves the cell blank, untinted.
 */
function badgeTable(
  _view: AllowanceView,
  rows: readonly BadgeRow[],
  time: boolean,
  c: AllowanceColors
): PaneLine[] {
  // By the user's call the rows carry the profile number only (the switch row names them).
  const names = rows.map((r) => `${r.n}`);
  const nameCells = Math.max(...names.map((s) => [...s].length));
  const columns = (["5h", "week"] as const)
    .filter((span) => rows.some((r) => r.windows[span] !== undefined))
    .map((span) => {
      const cellsOf = rows.map((r) => r.windows[span]).filter((w) => w !== undefined);
      const leftCells = Math.max(...cellsOf.map((w) => w.left.length));
      const dueCells = time ? Math.max(0, ...cellsOf.map((w) => w.due.length)) : 0;
      return {
        span,
        leftCells,
        dueCells,
        width: ` ${SPAN_LABEL[span]} `.length + 2 + leftCells + (dueCells > 0 ? 1 + dueCells : 0),
      };
    });
  return rows.map((r, i): PaneLine => {
    const hue = profileColor(r.n, c);
    const labelTint = tint(hue, c, c.tintSegment[0]);
    const valueTint = tint(hue, c, c.tintSegment[1]);
    const line: PaneLine = [
      {
        text: ` ${names[i]!.padEnd(nameCells)} `,
        color: profileChipInk(r.n, c),
        backgroundColor: hue,
        bold: true,
      },
    ];
    columns.forEach((col, k) => {
      if (k > 0) line.push(" ");
      const w = r.windows[col.span];
      if (w === undefined) {
        line.push(" ".repeat(col.width));
        return;
      }
      const value = `${w.left.padStart(col.leftCells)}${col.dueCells > 0 ? ` ${w.due.padEnd(col.dueCells)}` : ""}`;
      line.push(
        {
          text: ` ${SPAN_LABEL[col.span]} `,
          color: badgeInk(labelTint, c),
          backgroundColor: labelTint,
        },
        {
          text: ` ${value} `,
          color: badgeInk(valueTint, c, w.open === false ? c.dim : c.text),
          backgroundColor: valueTint,
        }
      );
    });
    return line;
  });
}

/**
 * The two badges beside the digits, the account in use's first (none without one), as one table
 * (badgeTable) fitted to `room` cells: whole, then without the time column, then without the next
 * account's windows, then without the account in use's (the names alone). Each drop applies to the
 * whole table, so the rows stay aligned. Never cut; names alone wider than `room`: no badges.
 */
function badgeLines(
  view: AllowanceView,
  from: AllowanceViewAccount | undefined,
  to: number,
  now: number,
  room: number,
  c: AllowanceColors
): PaneLine[] {
  const current = from !== undefined ? badgeRow(view, from.number, now) : undefined;
  const next = badgeRow(view, to, now);
  const bare = (r: BadgeRow): BadgeRow => ({ n: r.n, windows: {} });
  const stages = [
    { time: true, next: true, current: true },
    { time: false, next: true, current: true },
    { time: false, next: false, current: true },
    { time: false, next: false, current: false },
  ] as const;
  for (const st of stages) {
    const rows = [
      ...(current !== undefined ? [st.current ? current : bare(current)] : []),
      st.next ? next : bare(next),
    ];
    const lines = badgeTable(view, rows, st.time, c);
    if (lines.every((l) => cells(l) <= room)) return lines;
  }
  return [];
}

/** Account `n`'s name chip alone, as the badge table draws it: what decides the side column when nothing else is beside the digits. */
function nameChip(view: AllowanceView, n: number, c: AllowanceColors): PaneLine {
  return badgeTable(view, [{ n, windows: {} }], false, c)[0]!;
}

/**
 * The card's speedometer, as the band draws its pace (gaugePace): the G4 gauge (gaugeCells), a
 * space, the rate (rateCells, in the colour of the gauge's lit tip), then `safe <rate>` dim. [] while
 * the rate or the safe pace is missing, as the band then draws no gauge, or the forecast is held.
 */
export function speedometer(
  view: AllowanceView,
  c: AllowanceColors,
  now: number = view.generatedAt
): PaneSegment[] {
  const pace = gaugePace(drawnView(view, now));
  const { rate, safe } = pace;
  const gauge = gaugeCells(rate, safe, c);
  if (gauge.length === 0 || rate === null || safe === null) return [];
  return [
    ...gauge,
    { text: " " },
    ...rateCells(rate, safe, c),
    { text: "  " },
    dim(`safe ${rateValue(safe)}`, c),
  ];
}

/**
 * NEXT SWITCH (design B3), for nextSwitch: a frame in the next account's colour, CARD_MAX wide at
 * most (columns − INDENT), indented. Inside: `NEXT SWITCH  [in use] ━━━━━━━━━▶ [next]` (the
 * accounts' name chips, accountChip, or their number chips where the names do not fit; the first
 * left out without an account in use); then the time to the switch as three-row digits (`11h`,
 * `2d4h`) with, by the user's call, a side column beside them, one line per digit row: the account
 * in use's badge, the next account's (one aligned table, badgeTable, fitted by badgeLines), the
 * speedometer, then `switch in <dur>` and `likely <range>` under it, all from one column; all under
 * the digits where the speedometer does not fit beside; where the digits themselves do not fit,
 * one line `switch in <dur>  likely <range>` instead, the side under it. Then the chart, past →
 * now → future (hourlyChart). The design's speed marks and sentence need speed scenarios claudish
 * does not send; they are not drawn. Narrower than CARD_MIN: switchLine.
 *
 * Without a next switch: the frame in the colour of the account in use, its chips after the heading
 * with no arrow, noSwitchText (where it says anything) in place of the digits and the side column,
 * the speedometer (the big one where it fits, else the small one below), and the same chart.
 *
 * [] while the forecast is held: heldForecastLines says why.
 */
export function switchCardLines(
  view: AllowanceView,
  now: number,
  columns: number,
  c: AllowanceColors,
  opts: CardOptions = {}
): PaneLine[] {
  if (forecastHeld(view, now)) return [];
  const s = nextSwitch(view, now);
  const width = Math.min(CARD_MAX, columns - INDENT.length);
  if (width < CARD_MIN) return switchLine(view, s, now, columns, c, opts);
  const inner = width - 3;
  const from = currentAccount(view, now);
  // The frame is the next account's; without a switch ahead, the account in use's.
  const framed = s?.account ?? from?.number;
  const hue = framed === undefined ? c.dim : profileColor(framed, c);
  const side = (t: string) => unmarked({ text: t, color: hue });
  const out: PaneLine[] = [[INDENT, side(`┏${"━".repeat(width - 2)}┓`)]];
  const row = (body: PaneLine) => {
    if (cells(body) <= inner) out.push([INDENT, side("┃"), " ", ...padTo(body, inner), side("┃")]);
  };

  const handOff = (chip: (n: number) => PaneSegment[]): PaneLine => {
    const lead: PaneLine = [...cardHeading(c, opts), "   "];
    if (from === undefined) return s === undefined ? lead : [...lead, ...chip(s.account)];
    const held: PaneLine = [...lead, ...chip(from.number)];
    if (s === undefined) return held;
    return [...held, " ", { text: "━━━━━━━━━▶", color: hue }, " ", ...chip(s.account)];
  };
  // Each account a two-tone badge (the user's): its number chip, straight into its name on the
  // profile colour's first tint, in the ink that reads on it (badgeInk); the number chip alone
  // without a label, and for both where the names do not fit the card.
  const numberAndName = (n: number): PaneSegment[] => {
    const l = labelOf(view, n);
    const nameTint = tint(profileColor(n, c), c, c.tintSegment[0]);
    return [
      profileChip(n, c),
      ...(l !== null
        ? [
            {
              text: ` ${l} `,
              color: badgeInk(nameTint, c),
              backgroundColor: nameTint,
            },
          ]
        : []),
    ];
  };
  const named = handOff(numberAndName);
  row(cells(named) <= inner ? named : handOff((n) => [profileChip(n, c)]));
  row([]);

  // The side, both lines starting in one column: the band's speedometer (its pace gauge, the rate in
  // the gauge tip's colour, `safe …` dim; none without a rate and a safe pace) on the digits' bottom
  // row, then the usual time right under it, `usual: switch in <dur>` (none when the usual time is
  // not ahead). Without a speedometer, the usual line takes its place.
  // The block of digits and side lines, with the small speedometer or without it (`small`). Without
  // a next switch there are neither (quietBlock).
  const blockOf = (small: boolean): PaneLine[] => {
    const speedo = small ? speedometer(view, c, now) : [];
    if (s === undefined) return quietBlock(noSwitchText(view, now), speedo, c);
    const lines: PaneLine[] = [];
    // The big digits are the time to the switch (`11h`, `2d4h`), small `switch in` beside them;
    // the likely range is a line of the side column (`likely 6h – 4d`).
    const usualAt = Math.max(now, s.at);
    const big = bigDigits(roughUntil(usualAt - now));
    const digits: PaneLine[] = big.map((r, k) => [
      { text: r, color: hue },
      ...(k === 0 ? [" ", dim("switch in", c)] : []),
    ]);
    const digitCells = Math.max(...digits.map(cells));
    const usual: PaneLine =
      Number.isFinite(s.at) && s.at > now
        ? [dim("switch in ", c), heading(untilText(s.at - now), c)]
        : [];
    const likely: PaneLine = [dim("likely ", c), heading(rangeText(s, now), c)];
    const below = [speedo, usual, likely].filter((l) => l.length > 0);
    // The side's column: the design's 34 cells of digits, else just past them; neither fits, it
    // goes under. The speedometer and the usual line decide it (the badges give up parts to fit
    // it); with neither, the badges' names do.
    const deciding =
      below.length > 0
        ? below
        : [
            nameChip(view, s.account, c),
            ...(from !== undefined ? [nameChip(view, from.number, c)] : []),
          ];
    const decidingCells = Math.max(0, ...deciding.map(cells));
    const at =
      decidingCells === 0
        ? undefined
        : [Math.max(34, digitCells + 3), digitCells + 3].find(
            (n) => 2 + n + decidingCells <= inner
          );
    // One badge per digit row, the account in use's first, then the speedometer and the usual line.
    const badges = badgeLines(
      view,
      from,
      s.account,
      now,
      at !== undefined && 2 + digitCells <= inner ? inner - 2 - at : inner - 2,
      c
    );
    const sideLines = [...badges, ...below];
    if (2 + digitCells > inner) {
      lines.push([
        "  ",
        dim("switch in ", c),
        heading(roughUntil(usualAt - now), c),
        dim("  likely ", c),
        heading(rangeText(s, now), c),
      ]);
      for (const l of sideLines) lines.push(["  ", ...l]);
    } else if (at !== undefined) {
      digits.forEach((d, k) => {
        const l = sideLines[k];
        lines.push(["  ", ...(l !== undefined ? [...padTo(d, at), ...l] : d)]);
      });
      for (const l of sideLines.slice(digits.length)) lines.push(["  ", " ".repeat(at), ...l]);
    } else {
      for (const d of digits) lines.push(["  ", ...d]);
      if (sideLines.length > 0) {
        lines.push([]);
        for (const l of sideLines) lines.push(["  ", ...l]);
      }
    }
    return lines;
  };
  // On a wide card, the big speedometer at the top right, where the block leaves room without
  // squeezing it; then the small one gives way. Else the block with the small one.
  const dial = bigSpeedometer(view, c, now);
  const blockAt = out.length;
  const bigCells = Math.max(0, ...dial.map(cells));
  const bare = blockOf(false);
  const bareCells = Math.max(0, ...bare.map(cells));
  if (dial.length > 0 && bareCells + BIG_GAUGE_GAP + bigCells + BIG_GAUGE_MARGIN <= inner) {
    const rows = Math.max(bare.length, dial.length);
    for (let k = 0; k < rows; k++)
      row([...padTo(bare[k] ?? [], inner - bigCells - BIG_GAUGE_MARGIN), ...(dial[k] ?? [])]);
  } else {
    for (const l of blockOf(true)) row(l);
  }
  // With nothing between the heading and the chart, the one blank row above already parts them.
  if (out.length > blockAt) row([]);

  for (const l of hourlyChart(view, now, inner - 6, c)) row(l);
  out.push([INDENT, side(`┗${"━".repeat(width - 2)}┛`)]);
  return out;
}

/** The hours the card's hourly chart covers ahead: a week. */
export const HOURLY_CHART_HOURS = 168;

/**
 * The card's chart, past → now → future on one hours-per-column scale. Left of `now` (pastSpan:
 * about a fifth of it, 6 to 24 hours), the real use per hour over the recent past, dim: this
 * machine's ledger (ledgerUsageValues, the view's pastUse) where the forecast's level came from it,
 * else the drops in remaining (pastUsageValues, the view's history); none without usage, and the
 * axis then starts at `now`. A column of the ledger's past with an hour whose use is not known has
 * the dim NO_DATA_MARK in place of its bar, and is not in the scale. From `now`, what the drawn path serves per hour for the next 7 days
 * (view.hourly, from the one simulation run), each column as tall as the busiest hour it covers, in
 * the colour of the account the path serves most from in it (dim where it serves none), so a switch
 * is a colour change; empty without view.hourly. Then the axis: `−Nh`, `now`, and a tick per day.
 *
 * One height scale for both sides where both are the same quantity: beside a forecast in tokens,
 * this machine's tokens per hour; beside one in shares of an account (`inShares`) each side has its
 * own, since no figure turns one into the other. With the Claude pool's percentages on the panel,
 * the axis ends with whose tokens these are. The drops in remaining are not that quantity: they count
 * every machine and book a whole reading gap into one hour, and one such hour would flatten the
 * predicted ones to nothing.
 */
function hourlyChart(
  view: AllowanceView,
  now: number,
  axisCells: number,
  c: AllowanceColors
): PaneLine[] {
  const hourly = view.hourly ?? { start: now, served: [] };
  const end = HOURLY_CHART_HOURS;
  const span = pastSpan(axisCells, end);
  const known = !span
    ? null
    : view.pastUse === undefined
      ? pastUsageValues(view.history, now, span.hours, span.cells)
      : ledgerUsageValues(view.pastUse, now, span.hours, span.cells);
  const unknown = span ? unknownPastCells(view, now, span.hours, span.cells) : null;
  const past = unknown ? unknown.map((u, i) => (u ? 0 : (known?.[i] ?? 0))) : known;
  const pastCells = past && span ? span.cells : 0;
  const futureCells = Math.max(1, axisCells - pastCells);
  const perCol = end / futureCells;
  const value = new Array<number>(futureCells).fill(0);
  const byAccount = Array.from({ length: futureCells }, () => new Map<number, number>());
  const first = (hourly.start - now) / HOUR_MS;
  hourly.served.forEach((parts, j) => {
    const at = first + j;
    if (at + 1 <= 0 || at >= end) return;
    const i = Math.min(futureCells - 1, Math.max(0, Math.floor(Math.max(0, at) / perCol)));
    let total = 0;
    for (const p of parts) {
      total += p.amount;
      byAccount[i]!.set(p.account, (byAccount[i]!.get(p.account) ?? 0) + p.amount);
    }
    value[i] = Math.max(value[i]!, total);
  });
  const account = byAccount.map((m) => {
    let best: number | undefined;
    let most = 0;
    for (const [n, t] of m)
      if (t > most) {
        most = t;
        best = n;
      }
    return best;
  });
  const mixed = hourly.inShares === true && view.pastUse !== undefined;
  const pastPeak = Math.max(0, ...(past ?? []), ...(mixed ? [] : value));
  const peak = mixed ? Math.max(0, ...value) : pastPeak;
  // Any use draws at least the lowest block: rounded to blank, a small hour would read as an idle one.
  const levelOf = (v: number, of: number) =>
    of > 0 && v > 0 ? Math.max(1, Math.round((v / of) * CHART_ROWS * 8)) : 0;
  const out: PaneLine[] = [];
  for (let k = 0; k < CHART_ROWS; k++) {
    const floor = (CHART_ROWS - 1 - k) * 8;
    const glyph = (v: number, of: number) =>
      EIGHTHS[Math.max(0, Math.min(8, levelOf(v, of) - floor))]!;
    const segs: PaneSegment[] = [];
    const push = (text: string, color: string) => {
      const last = segs[segs.length - 1];
      if (last !== undefined && last.color === color) last.text += text;
      else segs.push({ text, color });
    };
    for (let i = 0; i < pastCells; i++) {
      push(unknown?.[i] && floor === 0 ? NO_DATA_MARK : glyph(past![i]!, pastPeak), c.dim);
    }
    for (let i = 0; i < futureCells; i++) {
      const n = account[i];
      push(glyph(value[i]!, peak), n === undefined ? c.dim : profileColor(n, c));
    }
    out.push(["  ", ...segs]);
  }
  const axis = Array.from({ length: axisCells + 4 }, () => "─");
  const put = (i: number, label: string) => {
    if (i < 0 || i + label.length > axis.length) return;
    if (axis.slice(Math.max(0, i - 1), i + label.length + 1).some((ch) => ch !== "─")) return;
    [...label].forEach((ch, k) => {
      axis[i + k] = ch;
    });
  };
  const col = (h: number) => pastCells + Math.round(Math.min(1, h / end) * (futureCells - 1));
  put(pastCells, "now");
  if (view.paceShare !== undefined && view.pastUse) {
    const whose = ` ${mixed ? "past: " : ""}${FORECAST_TEXT.thisMac}'s tokens`;
    put(axis.length - whose.length, whose);
  }
  for (let h = 24; h < end; h += 24) put(col(h), `${h / 24}d`);
  if (span && pastCells > 0) {
    const perPast = span.hours / span.cells;
    const back = [24, 12, 6, 3, 2, 1].find((h) => h <= span.hours + perPast / 2);
    if (back !== undefined) put(Math.max(0, pastCells - Math.round(back / perPast)), `−${back}h`);
  }
  out.push(["  ", dim(axis.join(""), c)]);
  return out;
}

/** The big speedometer's gauge: rows tall, and columns per small gauge cell. */
const BIG_GAUGE_ROWS = 3;
const BIG_GAUGE_CELL = 3;
/** The least room between the card's block and the big speedometer. */
const BIG_GAUGE_GAP = 4;
/** The room kept between the big speedometer and the card's right border. */
const BIG_GAUGE_MARGIN = 2;
/** The small gauge's glyphs, lowest first: a cell's height on the big gauge. */
const GAUGE_HEIGHTS = "▁▂▄▆█";

/** `label` in three rows: digits as BIG_DIGITS glyphs, anything else small on the bottom row. */
function bigText(label: string): [string, string, string] {
  const glyphs = [...label].map((ch) => BIG_DIGITS[ch] ?? ([" ", " ", ch] as const));
  return [0, 1, 2].map((r) => glyphs.map((g) => g[r]).join(" ")) as [string, string, string];
}

/**
 * The card's big speedometer, for a wide card's top right: the small speedometer's gauge (the same
 * cells, colours and lit cells, so the same step) drawn BIG_GAUGE_ROWS tall and BIG_GAUGE_CELL wide
 * per cell, the number beside it in big digits in the colour of the gauge's lit tip, and under them
 * `<rate> tok/h` in that colour, the verdict, then `· safe <rate>
 * · last 2 hours` dim, the rate's own span. [] when the small one draws nothing.
 */
export function bigSpeedometer(
  view: AllowanceView,
  c: AllowanceColors,
  now: number = view.generatedAt
): PaneLine[] {
  const pace = gaugePace(drawnView(view, now));
  const { rate, safe } = pace;
  const gauge = gaugeCells(rate, safe, c);
  if (gauge.length === 0 || rate === null || safe === null) return [];
  const tone = rateCells(rate, safe, c)[0]?.color ?? c.text;
  // The number alone in big digits; its scale letter and the unit go on the line under them.
  const value = rateValue(rate);
  const digits = bigText(/^[\d.]+/.exec(value)?.[0] ?? value);
  const out: PaneLine[] = [];
  for (let k = 0; k < BIG_GAUGE_ROWS; k++) {
    const floor = (BIG_GAUGE_ROWS - 1 - k) * 8;
    const cellsOf = gauge.map((g): PaneSegment => {
      const height = Math.round(
        ((GAUGE_HEIGHTS.indexOf(g.text) + 1) / GAUGE_HEIGHTS.length) * BIG_GAUGE_ROWS * 8
      );
      return {
        text: EIGHTHS[Math.max(0, Math.min(8, height - floor))]!.repeat(BIG_GAUGE_CELL),
        ...(g.color !== undefined ? { color: g.color } : {}),
        ...(g.bold === true ? { bold: true } : {}),
      };
    });
    out.push([...cellsOf, "  ", { text: digits[k]!, color: tone, bold: true }]);
  }
  // The rate with its unit, then its own span as SPEED labels it.
  const v = paceVerdict(rate, safe);
  out.push([
    { text: `${value} tok/h`, color: tone },
    dim(" · ", c),
    { text: v, color: verdictColor(v, c), bold: true },
    dim(` · safe ${rateValue(safe)} · ${SPEED_LABELS[pace.span]}`, c),
  ]);
  return out;
}

/** What the NEXT SWITCH card and its one-line form are told beyond the view. */
export type CardOptions = {
  /** automatic switching is off: the heading says so, and the numbers forecast when the account runs out */
  autoSwitchOff?: boolean;
};

/** `NEXT SWITCH`, or `NEXT SWITCH · auto-switch off`. */
function cardHeading(c: AllowanceColors, opts: CardOptions): PaneLine {
  return opts.autoSwitchOff === true
    ? [heading(FORECAST_TEXT.nextSwitch, c), dim(` · ${FORECAST_TEXT.autoSwitchOff}`, c)]
    : [heading(FORECAST_TEXT.nextSwitch, c)];
}

/**
 * NEXT SWITCH where no card fits: `NEXT SWITCH  [in use] ━▶ [next]  switch in <dur> · likely
 * <rangeText>`, wrapped at a piece to `columns`. Without a next switch: `NEXT SWITCH  [in use]`,
 * then noSwitchText where it says anything.
 */
function switchLine(
  view: AllowanceView,
  s: AllowanceSwitch | undefined,
  now: number,
  columns: number,
  c: AllowanceColors,
  opts: CardOptions = {}
): PaneLine[] {
  const from = currentAccount(view, now);
  const chipsOf = (chip: (n: number) => PaneSegment): PaneLine => {
    if (from === undefined) return s === undefined ? [] : [chip(s.account)];
    if (s === undefined) return [chip(from.number)];
    const arrow: PaneSegment = { text: "━▶", color: profileColor(s.account, c) };
    return [chip(from.number), " ", arrow, " ", chip(s.account)];
  };
  // The accounts' names where they fit the line, else their number chips.
  const named = chipsOf((n) => accountChip(view, n, c));
  const chips = cells(named) <= columns ? named : chipsOf((n) => profileChip(n, c));
  const none = s === undefined ? noSwitchText(view, now) : null;
  // The sentence stays whole where one line holds it, else it wraps at a word.
  const quiet: Atom[] =
    none === null
      ? []
      : cells([none]) <= columns
        ? [{ gap: ["  "], body: [text(none, c)] }]
        : words(none, (t) => text(t, c), ["  "]);
  // Separate pieces, so a narrow line wraps between them; the range itself never splits.
  const said: Atom[] =
    s === undefined
      ? quiet
      : [
          {
            gap: ["  "],
            body: [dim("switch in ", c), heading(roughUntil(Math.max(now, s.at) - now), c)],
          },
          { gap: [dim(" · ", c)], body: [dim("likely ", c)] },
          { gap: [], body: [heading(rangeText(s, now), c)] },
        ];
  const who: Atom[] = chips.length > 0 ? [{ gap: ["  "], body: chips }] : [];
  return flow(cardHeading(c, opts), [...who, ...said], columns, "");
}

/** Who used the accounts in one past cell of the week chart, as far as it can be told. */
type PastCell = {
  /** accounts this machine sent tokens to, with how many */
  here: Map<number, number>;
  /** accounts whose percentage fell while this machine sent them none */
  others: Set<number>;
  /** accounts whose percentage fell in hours not all of this machine's use is known of */
  unclear: Set<number>;
  /** this machine's use in it is not all known */
  unknown: boolean;
};

/**
 * The week chart's cells before `nowC`, from this machine's tokens by account (`use`) and the drops
 * in the accounts' percentages, which count every device. A drop is this machine's where it sent the
 * account tokens in an hour between the two readings: the percentage follows the use by minutes, so
 * it can fall in the hour after.
 */
function pastCellsOf(
  view: AllowanceView,
  use: NonNullable<AllowanceView["hereUse"]>,
  nowC: number,
  cellOf: (t: number) => number
): PastCell[] {
  const out = Array.from(
    { length: Math.max(0, nowC) },
    (): PastCell => ({ here: new Map(), others: new Set(), unclear: new Set(), unknown: false })
  );
  const hourAt = (i: number) => use.start + i * HOUR_MS;
  const unknownHour = (i: number) =>
    (use.noAccount[i] ?? 0) > 0 ||
    (view.unknownUse ?? []).some((s) => s.from < hourAt(i + 1) && s.to > hourAt(i));
  use.noAccount.forEach((_, i) => {
    const cell = out[cellOf(hourAt(i + 0.5))];
    if (cell && unknownHour(i)) cell.unknown = true;
  });
  for (const { account, used } of use.accounts)
    used.forEach((v, i) => {
      const cell = v > 0 ? out[cellOf(hourAt(i + 0.5))] : undefined;
      cell?.here.set(account, (cell.here.get(account) ?? 0) + v);
    });
  for (const { account, points } of view.history ?? []) {
    const used = use.accounts.find((a) => a.account === account)?.used ?? [];
    const read = [...points].sort((x, y) => x.at - y.at);
    read.forEach((q, k) => {
      const p = read[k - 1];
      const cell = out[cellOf(q.at)];
      if (!p || !cell || !(p.remaining > q.remaining)) return;
      const first = Math.floor((p.at - use.start) / HOUR_MS);
      const last = Math.floor((q.at - use.start) / HOUR_MS);
      const between = Array.from({ length: last - first + 1 }, (_, j) => first + j);
      if (between.some((i) => (used[i] ?? 0) > 0)) return;
      (between.some(unknownHour) ? cell.unclear : cell.others).add(account);
    });
  }
  return out;
}

// ── B4 the relay strip ────────────────────────────────────────────────────────

/** Monday 00:00 of `now`'s week, in local time. */
export function weekStart(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/**
 * The relay strip (design B4), what the data supports: RELAY_DAYS days starting a little before
 * now, the past the smaller part (at most a fifth of the strip and at most RELAY_PAST_MAX_HOURS),
 * the future the rest, one cell per RELAY_CELL_HOURS (the finest that fits), after a label
 * column of LABEL_CELLS, or RELAY_LABEL_MIN where that leaves no room. ONE x scale for every row.
 * Rows: `THIS WEEK`, with `NEXT` over next Monday where it fits; the day names at the cell of each
 * local midnight (initials where a name does not fit its day); `real ◀ ┃ ▶ predicted` at now; with a forecast
 * (switches not null) `in use` from now on, the account in use then each takeover (switchesAhead) as `▓` in its colour tinted by
 * tintFaded, ╳ in a gap; `switch`, each takeover ahead as `├─┼─┤` (soonest, usual, latest), dim and
 * never an account's colour (in one, the range reads as that account in use), where two would
 * share a cell only the earlier one (a later range is dropped whole);
 * then one lane per account, under its name (accountName, within the label column): `┃` at its weekly refills and `◆` at its 5-hour refills
 * claudish read (not projected), behind now `█` in its colour where this machine used it, `▂` where
 * its percentage fell without this machine's tokens (another device used it), `░` where that cannot
 * be told and `·` for no use (pastCellsOf); without the view's `hereUse`, `█` where its history (the
 * view's `history`, its last 24 h) shows allowance used in the cell and `·` where it shows none, `▓` where the takeovers
 * have it in use and `·` elsewhere ahead; an exhausted account (a window over 90 % used) a red `━`
 * from now to that window's refill where it is not in use, `bad` tinted by EXHAUSTED_TINTS (100 %,
 * over 95 %, over 90 %); and `−NN% lost` in the dim reddish `lost` colour, no fill, over the latest
 * run of cells after now and before its lostAt refill that carry no mark and where the takeovers do
 * not have it in use, shortened to `−NN%` when it does not fit, left out when neither does. The now
 * column is `┃` on every row from the third. The lane of the account in use is drawn on its tint
 * (onActiveRow), where a text colour that does not read there gives way to one that does.
 * Behind now the `active` row has the account this machine used most in the cell, and the `switch`
 * row `┼` where that is another one than before; `░` where its use is not known.
 * With `spend` (the auto-switch screen's animation frame), a light sweeps along the lane of the
 * account in use while it spends tokens (activeLight): its cells keep their glyphs and move toward
 * the light's colour under it, text only where that reads on the row's tint, an idle `·` is drawn as
 * the light; the label and the now line are never lit. Without `spend`, or while nothing is spent,
 * the strip is the same on every draw.
 * [] without an account, with nothing to place (no takeover, refill or history in the span), or
 * where even the coarsest cells do not fit.
 */
export function relayLines(
  given: AllowanceView,
  now: number,
  columns: number,
  c: AllowanceColors,
  spend?: { frame: number }
): PaneLine[] {
  // While the forecast is held: the refills, the history and the readings, with nothing predicted.
  const view = drawnView(given, now);
  if (view.accounts.length === 0) return [];
  const span = RELAY_DAYS * 24;
  const scale = [LABEL_CELLS, RELAY_LABEL_MIN]
    .map((labelCells) => ({
      labelCells,
      perDay: Math.min(RELAY_MAX_CELLS_PER_DAY, Math.floor((columns - labelCells) / RELAY_DAYS)),
    }))
    .find((o) => o.perDay >= RELAY_MIN_CELLS_PER_DAY);
  if (scale === undefined) return [];
  const { labelCells, perDay } = scale;
  const n = RELAY_DAYS * perDay;
  const hours = span / n;
  const cellMs = hours * HOUR_MS;
  // The past is the small part: at most a fifth of the strip and at most RELAY_PAST_MAX_HOURS, on
  // the cell grid; the future, the rest.
  const pastCells = Math.min(Math.floor(n / 5), Math.floor(RELAY_PAST_MAX_HOURS / hours));
  const start = Math.floor(now / cellMs) * cellMs - pastCells * cellMs;
  const end = start + n * cellMs;
  const cellOf = (t: number) => Math.floor((t - start) / cellMs);
  const tOf = (i: number) => start + (i + 0.5) * cellMs;
  const nowC = cellOf(now);
  const inSpan = (t: number) => t >= start && t < end;

  const ahead = switchesAhead(view, now);
  // Who serves when, ahead: the one sequence the next line draws too.
  const seq = sequenceAhead(view, now);
  const refills = view.refills.filter((r) => r.account !== null && inSpan(r.at));
  const history = (view.history ?? []).filter((h) =>
    h.points.some((p) => inSpan(p.at) && p.at <= now)
  );
  if (
    !ahead.some((s) => inSpan(s.at)) &&
    !seq.some((s) => inSpan(s.at)) &&
    refills.length === 0 &&
    history.length === 0
  )
    return [];

  const active = currentAccount(view, now)?.number ?? null;
  const light = activeLight(view, now, columns, c, spend);
  // Who is in use at a time ahead, from the takeovers. With no forecast (switches null) nobody is
  // predicted: the account in use now is not drawn as in use for the rest of the week.
  const forecast = view.switches !== null;
  const whoAt = (t: number) => {
    if (!forecast) return null;
    let w = active;
    for (const s of seq) if (t >= s.at) w = s.account;
    return w;
  };
  const inGap = (t: number) =>
    view.gaps.some((g) => t >= g.startAt && t < (g.endAt ?? Number.POSITIVE_INFINITY));
  // Who serves when, as stretches: an account's lane shows predicted use in every cell its stretch
  // touches, so one that serves for minutes (a nearly empty account) is not lost inside a cell.
  const stretches: { account: number; from: number; to: number }[] = [];
  if (forecast) {
    let who = active;
    let from = now;
    for (const s of seq) {
      if (who !== null) stretches.push({ account: who, from, to: s.at });
      who = s.account;
      from = s.at;
    }
    if (who !== null) stretches.push({ account: who, from, to: Number.POSITIVE_INFINITY });
  }
  const servesIn = (account: number, i: number) => {
    const lo = start + i * cellMs;
    const hi = lo + cellMs;
    return stretches.some(
      (r) => r.account === account && r.from < hi && r.to > lo && r.to > r.from
    );
  };
  // Who used what behind now, where this machine's use can be told from the other devices'.
  const told = view.hereUse ? pastCellsOf(view, view.hereUse, nowC, cellOf) : null;
  /** The account this machine used most in a past cell; null for none. */
  const hereMost = (i: number): number | null =>
    [...(told?.[i]?.here ?? [])].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
  const faded = (account: number) => tint(profileColor(account, c), c, c.tintFaded);
  const nowMark = () => unmarked(strong("┃", c.text));
  // A real cell claudish has no recorded history for: never blank, never the idle `·`.
  const noData = (): PaneSegment => ({ text: "░", color: c.track });
  const label = (l: PaneLine) => padTo(l, labelCells);
  const strip = (cell: (i: number) => PaneLine[number]): PaneLine[number][] =>
    Array.from({ length: n }, (_, i) => (i === nowC ? nowMark() : cell(i)));

  const out: PaneLine[] = [];
  // Day names at the cell of each local midnight in the strip (initials where a name does not fit
  // before the next), today's partial day named at the start where it fits; NEXT over next Monday.
  const midnights: number[] = [];
  for (let d = new Date(start); ; ) {
    d.setHours(24, 0, 0, 0);
    if (d.getTime() >= end) break;
    midnights.push(d.getTime());
  }
  const dayRow: string[] = Array.from({ length: n }, () => " ");
  const putDay = (at: number, room: number, day: string) => {
    const word = room > day.length ? day : room > 1 ? day.slice(0, 1) : "";
    [...word].forEach((ch, k) => {
      if (at + k < n) dayRow[at + k] = ch;
    });
  };
  const nameOf = (t: number) => DAYS[(new Date(t).getDay() + 6) % 7]!;
  const firstMid = midnights.length > 0 ? cellOf(midnights[0]!) : n;
  putDay(0, firstMid, nameOf(start));
  midnights.forEach((m, k) => {
    const at = cellOf(m);
    const next = k + 1 < midnights.length ? cellOf(midnights[k + 1]!) : n;
    putDay(at, next - at, nameOf(m));
  });
  const nextMonday = weekStart(now) + 7 * 24 * HOUR_MS;
  const nextAt = nextMonday < end ? cellOf(nextMonday) : -1;
  const weekRow: PaneLine = [heading("THIS WEEK", c)];
  if (nextAt > cells(weekRow) + 1 && nextAt + "NEXT".length <= n)
    weekRow.push(" ".repeat(nextAt - cells(weekRow)), dim("NEXT", c));
  out.push([...label([]), ...weekRow]);
  out.push([...label([]), text(dayRow.join("").trimEnd(), c)]);
  if (nowC >= 0 && nowC < n) {
    const real = "real ◀ ";
    const pred = " ▶ predicted";
    const head: PaneLine = [...label([])];
    head.push(
      ...(nowC >= real.length
        ? [" ".repeat(nowC - real.length), heading(real, c)]
        : [" ".repeat(nowC)])
    );
    head.push(nowMark());
    if (n - nowC - 1 >= pred.length) head.push(heading(pred, c));
    out.push(head);
  }

  if (forecast && (active !== null || seq.length > 0)) {
    // Each cell ahead shows the account that serves the most of it; a gap ╳ where none of the
    // sequence's legs needs the cell. Every leg of the sequence (the next line's) shows in at least
    // one cell: one the cells would not show, shorter than a cell or under a gap, takes the first
    // cell of its span not already given to another such leg, or the next free one after it.
    const band: (number | "gap" | null)[] = Array.from({ length: n }, () => null);
    for (let i = Math.max(0, nowC + 1); i < n; i++) {
      const lo = Math.max(now, start + i * cellMs);
      const hi = start + (i + 1) * cellMs;
      let best: number | null = null;
      let most = 0;
      for (const r of stretches) {
        const share = Math.min(hi, r.to) - Math.max(lo, r.from);
        if (share > most) {
          most = share;
          best = r.account;
        }
      }
      band[i] = inGap(tOf(i)) ? "gap" : best;
    }
    const forced = new Set<number>();
    for (const r of stretches) {
      if (!(r.to > r.from)) continue;
      const first = Math.max(nowC + 1, cellOf(r.from));
      const last = Math.min(n - 1, cellOf(Math.min(r.to, end) - 1));
      if (first > n - 1) continue;
      let shown = false;
      for (let i = first; i <= last; i++) if (band[i] === r.account) shown = true;
      if (shown) continue;
      let at = first;
      while (at < n && forced.has(at)) at++;
      if (at >= n) continue;
      band[at] = r.account;
      forced.add(at);
    }
    out.push([
      ...label([heading("active", c)]),
      ...strip((i) => {
        if (i < nowC) {
          const most = hereMost(i);
          if (most !== null) return { text: "█", color: profileColor(most, c) };
          return told === null || told[i]!.unknown ? noData() : dim("·", c);
        }
        const b = band[i];
        if (b === "gap") return strong("╳", c.bad);
        return b === null || b === undefined ? " " : { text: "▓", color: faded(b) };
      }),
    ]);
  }

  if (ahead.some((s) => inSpan(s.at))) {
    // The earliest switch's range first; a later one that would share a cell with a range kept is dropped whole.
    const spans: { lo: number; mid: number; hi: number; hue: string }[] = [];
    for (const s of ahead) {
      const mid = cellOf(s.at);
      if (mid < 0 || mid >= n) continue;
      const lo = Math.max(nowC + 1, Math.min(mid, cellOf(Math.max(now, s.soonest))));
      const hi = Math.min(n - 1, Math.max(mid, cellOf(s.latest)));
      if (spans.some((k) => lo <= k.hi && hi >= k.lo)) continue;
      // Neutral, never the next account's colour: a bracket in an account's colour reads as that
      // account in use over the whole likely range.
      spans.push({ lo, mid, hi, hue: c.dim });
    }
    const marks: (PaneSegment | null)[] = Array.from({ length: n }, () => null);
    for (const { lo, mid, hi, hue } of spans) {
      for (let i = lo; i <= hi; i++) marks[i] = { text: "─", color: hue };
      if (lo < mid) marks[lo] = { text: "├", color: hue };
      if (hi > mid) marks[hi] = { text: "┤", color: hue };
      marks[mid] = strong("┼", hue);
    }
    out.push([
      ...label([dim("switch", c)]),
      ...strip((i) => {
        if (i >= nowC) return marks[i] ?? " ";
        if (told === null) return noData();
        const most = hereMost(i);
        // The last account used before the cell: an idle stretch between two of them is no switch.
        let before: number | null = null;
        for (let k = i - 1; k >= 0 && before === null; k--) before = hereMost(k);
        if (most !== null && before !== null && most !== before) return strong("┼", c.dim);
        return most === null && told[i]!.unknown ? noData() : " ";
      }),
    ]);
  }
  out.push([...label([]), ...strip(() => " ")]);

  for (const a of view.accounts) {
    const hue = profileColor(a.number, c);
    const lane: (PaneLine[number] | null)[] = Array.from({ length: n }, () => null);
    for (const r of refills) {
      if (r.account !== a.number) continue;
      const i = cellOf(r.at);
      if (r.span === "week") lane[i] = strong("┃", hue);
      else if (r.span === "5h" && !r.projected && lane[i] === null) lane[i] = strong("◆", c.text);
    }
    // The past, as far as the account's history reaches: allowance used in a cell, or none.
    const used = new Set<number>();
    const points =
      (view.history ?? [])
        .find((h) => h.account === a.number)
        ?.points.filter((p) => p.at <= now)
        .sort((x, y) => x.at - y.at) ?? [];
    // The first cell the account's history reaches; before it claudish has no data.
    const recordedFrom = points.length > 0 ? Math.max(0, cellOf(points[0]!.at)) : null;
    points.forEach((q, k) => {
      const i = cellOf(q.at);
      if (i < 0 || i >= nowC) return;
      if (k > 0 && points[k - 1]!.remaining > q.remaining) used.add(i);
    });
    // Exhausted: the window nearest its switch-at, within 10 points of it, gets a red bar from now
    // to its refill, as strong as it is used against its switch-at (exhaustedTintOf). Refill marks
    // keep their cells.
    const spent = a.windows
      .flatMap((w) => {
        const k = exhaustedTintOf(w);
        return k !== null && w.resetAt !== null && w.resetAt > now ? [{ ...w, k }] : [];
      })
      .sort((x, y) => x.k - y.k || (y.resetAt ?? 0) - (x.resetAt ?? 0))[0];
    if (spent && spent.resetAt !== null) {
      const red = tint(c.bad, c, spent.k);
      const last = Math.min(n - 1, cellOf(spent.resetAt) - 1);
      // Where the takeovers have it in use, the lane shows that use instead.
      for (let i = nowC + 1; i <= last; i++)
        if (lane[i] === null && !servesIn(a.number, i)) lane[i] = strong("━", red);
    }
    // Exhausted ahead: where the trajectory has the account spent, from then to its refill, in the
    // same reds by how used the window then is against its switch-at; never over a cell where it
    // is in use. Every entry is a stop at the account's switch-at, so it is drawn whatever its share:
    // it cannot serve there. The entry names no window, so the account's lower switch-at is its scale.
    for (const e of view.exhausted ?? []) {
      if (e.account !== a.number || !(e.to > now)) continue;
      const k = exhaustedTintOf(e) ?? EXHAUSTED_TINTS[2];
      const red = tint(c.bad, c, k);
      const first = Math.max(nowC + 1, cellOf(e.from));
      const last = Math.min(n - 1, cellOf(e.to) - 1);
      for (let i = first; i <= last; i++)
        if (lane[i] === null && !servesIn(a.number, i)) lane[i] = strong("━", red);
    }
    // The tag over the unused stretch before the refill whose unused share is lost: the latest run
    // of cells ahead, before that refill, with no mark and the account not in use.
    const share =
      a.lostShare === null || !Number.isFinite(a.lostShare) ? 0 : Math.round(a.lostShare * 100);
    const lostAt = a.lostAt ?? null;
    if (share >= 1 && lostAt !== null && lostAt > now && inSpan(lostAt)) {
      const open = (i: number) => i > nowC && lane[i] === null && whoAt(tOf(i)) !== a.number;
      for (const tag of [`${MINUS}${share}% lost`, `${MINUS}${share}%`]) {
        const len = [...tag].length;
        let first = cellOf(lostAt) - len;
        while (
          first > nowC &&
          !Array.from({ length: len }, (_, k) => open(first + k)).every(Boolean)
        )
          first--;
        if (first <= nowC) continue;
        [...tag].forEach((ch, k) => {
          lane[first + k] = { text: ch, color: c.lost };
        });
        break;
      }
    } else if (share >= 1 && lostAt !== null && lostAt >= end) {
      // The refill is past the strip: the loss at the lane's right edge, with the time to it.
      const open = (i: number) => i > nowC && lane[i] === null && whoAt(tOf(i)) !== a.number;
      const due = `↻ in ${dueText(lostAt - now)}`;
      for (const tag of [
        `${MINUS}${share}% lost ${due}`,
        `${MINUS}${share}% ${due}`,
        `${MINUS}${share}%`,
      ]) {
        const len = [...tag].length;
        const first = n - len;
        if (first <= nowC) continue;
        if (!Array.from({ length: len }, (_, k) => open(first + k)).every(Boolean)) continue;
        [...tag].forEach((ch, k) => {
          lane[first + k] = { text: ch, color: c.lost };
        });
        break;
      }
    }
    // An account whose login must be renewed says so at its label's right, over its lane's first
    // cells; where the past is too short for it, right after the now line, so the line never splits it.
    const relogin = needsLogin(view, a.number) ? [...FORECAST_TEXT.logInAgain] : [];
    const reloginAt = relogin.length <= nowC ? 0 : nowC + 1;
    const tinted = (line: PaneLine) => (a.active === true ? onActiveRow(line, a.number, c) : line);
    const drawn = tinted([
      ...label(accountName(view, a.number, c, labelCells - 1)),
      ...strip((i) => {
        const k = i - reloginAt;
        if (k >= 0 && k < relogin.length) return { text: relogin[k]!, color: c.bad };
        if (lane[i] !== null) return lane[i]!;
        if (i < nowC && told !== null) {
          const cell = told[i]!;
          if (cell.here.has(a.number)) return { text: "█", color: hue };
          if (cell.others.has(a.number)) return { text: "▂", color: hue };
          if (cell.unclear.has(a.number)) return noData();
        }
        if (i < nowC)
          return told === null && used.has(i)
            ? unmarked({ text: "█", color: hue })
            : recordedFrom !== null && i >= recordedFrom
              ? dim("·", c)
              : noData();
        return servesIn(a.number, i) ? { text: "▓", color: faded(a.number) } : dim("·", c);
      }),
    ]);
    // The light over the account in use's lane: never on the label or the now line, and drawn
    // as the light itself only over an idle `·`.
    const nowX = labelCells + nowC;
    out.push(
      light !== null && a.number === light.account
        ? lightLine(drawn, light.head, light.color, c, {
            from: labelCells,
            skip: (_, x) => x === nowX,
            empty: (seg) => seg.text === "·" && seg.color === c.dim,
            adopt: adoptMarks,
          })
        : drawn
    );
  }

  return out;
}

/** A time ahead in whole days (`12d`), or whole hours under a day (`7h`). */
function dueText(ms: number): string {
  const h = Math.max(0, Math.round(ms / HOUR_MS));
  return h >= 24 ? `${Math.round(h / 24)}d` : `${h}h`;
}

/** Tokens with one decimal in G or M: `2.4G`, `350.0M`; plain under a million. */
function tokensShort(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}G`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  return `${Math.round(v)}`;
}

// ── B5 next ───────────────────────────────────────────────────────────────────

/**
 * `next  N in <dur> → M in <dur> → nothing in <dur>`: each takeover ahead (switchesAhead) by its
 * account's name (accountName) with its own leg's time (the first from now, each later one from the
 * takeover before it: how long the account before it serves), and the first gap ahead as a red `nothing`, in time
 * order, wrapped at an arrow to `columns` (a wrapped line starts with its arrow). [] with neither,
 * or while the forecast is held.
 */
export function nextLines(
  view: AllowanceView,
  now: number,
  c: AllowanceColors,
  columns: number = Number.POSITIVE_INFINITY
): PaneLine[] {
  if (forecastHeld(view, now)) return [];
  const steps: { at: number; to: PaneLine }[] = sequenceAhead(view, now).map((s) => ({
    at: s.at,
    to: [profileChip(s.account, c)],
  }));
  const gap = [...view.gaps]
    .filter((g) => g.startAt > now)
    .sort((a, b) => a.startAt - b.startAt)[0];
  if (gap !== undefined) steps.push({ at: gap.startAt, to: [strong("nothing", c.bad)] });
  if (steps.length === 0) return [];
  steps.sort((a, b) => a.at - b.at);
  const active = currentAccount(view, now)?.number;
  const start: PaneLine = [
    ...padTo([dim("next", c)], LABEL_CELLS),
    ...(active === undefined ? [] : [profileChip(active, c)]),
  ];
  // Each leg is its own time: the first from now, every later one on the account before it.
  const legText = (ms: number) => (ms < MIN_MS ? "<1m" : untilText(ms));
  const legOf = (s: { at: number }, i: number) =>
    legText(s.at - (i === 0 ? now : (steps[i - 1]?.at ?? now)));
  const step = (s: { at: number; to: PaneLine }, i: number): PaneLine => [
    dim(`${i === 0 && active === undefined ? "" : " "}━━ ${legOf(s, i)} ━━▶ `, c),
    ...s.to,
  ];
  const more = dim(" …", c);
  // One line: the farthest steps go first, and ` …` says some did.
  for (let shown = steps.length; shown >= 1; shown--) {
    const line: PaneLine = [...start];
    steps.slice(0, shown).forEach((s, i) => line.push(...step(s, i)));
    if (shown < steps.length) line.push(more);
    if (cells(line) <= columns) return [line];
  }
  return [[...start, ...(steps.length > 0 && cells([...start, more]) <= columns ? [more] : [])]];
}

// ── B6 speed ──────────────────────────────────────────────────────────────────

/**
 * The speed bar, 1.5× the safe pace wide (safe at two thirds): blue under SPEED_SLOW_SHARE of the
 * safe pace (where the verdict reads `slow`), green to it, amber to 1.25×, then red. The unlit cells keep their zone's colour
 * faintly, so the scale reads before the bar reaches it.
 */
function speedBar(rate: number, safe: number, width: number, c: AllowanceColors): PaneSegment[] {
  // At a safe pace of 0 any use is past the scale.
  const lit = safe > 0 ? clamp01(rate / (safe * 1.5)) : rate > 0 ? 1 : 0;
  const filled = Math.round(lit * width);
  return Array.from({ length: width }, (_, i): PaneSegment => {
    const pace = ((i + 0.5) / width) * 1.5;
    const zone = pace < SPEED_SLOW_SHARE ? c.slow : pace < 1 ? c.ok : pace < 1.25 ? c.warn : c.bad;
    return i < filled
      ? { text: "█", color: zone }
      : { text: "░", color: tint(zone, c, c.tintGauge) };
  });
}

/** SPEED's row labels: claudish's burn rates are decayed means with these half-lives (2 h short, 24 h long). */
export const SPEED_LABELS = {
  short: "last 2 hours",
  long: "last day",
  week: "last 7 days",
} as const;

/**
 * The week row's label: `last 7 days`, or the span the week rate really covers while the ledger is
 * younger than a week (`last 3.4 days`, from the report's `burn.weekHours`).
 */
export function weekLabel(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours) || hours >= 167.5)
    return SPEED_LABELS.week;
  return `last ${(Math.max(0, hours) / 24).toFixed(1)} days`;
}

/** This many missing days are named; more are counted. */
const NAMED_DAYS = 3;
const WEEK_DAYS = 7;

/** The hours of the last 7 days whose use is not known (the view's `unknownUse`), as spans. */
function unknownWeek(view: AllowanceView, now: number): { from: number; to: number }[] {
  const start = now - WEEK_DAYS * 24 * HOUR_MS;
  return (view.unknownUse ?? [])
    .map(({ from, to }) => ({ from: Math.max(from, start), to: Math.min(to, now) }))
    .filter(({ from, to }) => to > from);
}

/**
 * The local days the 7-day rate leaves out, for some or all of their hours: `No data for 23 Dec and
 * 26 Dec; the 7-day figure leaves them out.`, over NAMED_DAYS of them counted; null for none. Beside
 * the Claude pool's percentages, which have those days, it is this machine that lacks them.
 */
function noDataText(view: AllowanceView, now: number): string | null {
  const days = new Map<number, string>();
  for (const { from, to } of unknownWeek(view, now)) {
    for (const d = new Date(from); d.getTime() < to; d.setHours(24, 0, 0, 0)) {
      const key = new Date(d).setHours(0, 0, 0, 0);
      days.set(key, `${d.getDate()} ${MONTHS[d.getMonth()]}`);
    }
  }
  const named = [...days].sort(([a], [b]) => a - b).map(([, name]) => name);
  if (named.length === 0) return null;
  // The last 7 days touch eight local ones.
  const what =
    named.length > NAMED_DAYS
      ? `${Math.min(WEEK_DAYS, named.length)} of the last ${WEEK_DAYS} days`
      : [named.slice(0, -1).join(", "), named.at(-1)].filter((s) => s !== "").join(" and ");
  const whose = view.paceShare === undefined ? "" : " from this Mac";
  return `No data${whose} for ${what}; the 7-day figure leaves ${named.length === 1 ? "it" : "them"} out.`;
}

/** What follows the speed bar, widest first: each rung drops one more column (verdict, then `safe …`, then the unit). */
const SPEED_TAILS: readonly { unit: boolean; safe: boolean; verdict: boolean }[] = [
  { unit: true, safe: true, verdict: true },
  { unit: true, safe: true, verdict: false },
  { unit: true, safe: false, verdict: false },
  { unit: false, safe: false, verdict: false },
];

type SpeedRow = readonly [label: string, rate: number, week: boolean];

/** What SPEED draws, in tokens per hour: its rows and safe pace, and what it says besides. */
type Speed = {
  rows: SpeedRow[];
  safe: number | null;
  /** the last 2 hours, under rows they are not judged with */
  recent: number | null;
  notes: string[];
};

const known = (v: number | null | undefined): v is number =>
  v !== null && v !== undefined && Number.isFinite(v);

/** The unit after a value where there is room; with it the value takes SPEED_VALUE_CELLS before `safe`. */
const SPEED_UNIT = " tok/h";
const SPEED_VALUE_CELLS = 12;

/** The 7 days' row, labelled with the span its rate covers; none without the rate. */
function weekSpeedRow(view: AllowanceView, now: number): SpeedRow[] {
  // Hours with no data are missing from the rate, not from the span it is about.
  const unknownHours = unknownWeek(view, now).reduce((h, s) => h + (s.to - s.from) / HOUR_MS, 0);
  const { week, weekHours } = view.rate;
  const spanHours = typeof weekHours === "number" ? weekHours + unknownHours : weekHours;
  return known(week) ? [[weekLabel(spanHours), week, true]] : [];
}

/** SPEED of a pool only this machine spends: the last 2 hours, the day, the week. */
function tokenSpeed(view: AllowanceView, now: number, withWeek: boolean): Speed {
  const { short, long } = view.rate;
  const weekRow = withWeek ? weekSpeedRow(view, now) : [];
  const missing = weekRow.length > 0 ? noDataText(view, now) : null;
  return {
    rows: [
      ...(known(short) ? [[SPEED_LABELS.short, short, false] as const] : []),
      ...(known(long) ? [[SPEED_LABELS.long, long, false] as const] : []),
      ...weekRow,
    ],
    safe: safePaceOf(view),
    recent: null,
    notes: missing === null ? [] : [missing],
  };
}

/** From this share of the pool's week on, use the last readings may have missed is worth saying. */
const HIDDEN_USE_SAID = 0.05;

/**
 * SPEED of the Claude pool: this machine's day and week, against the pool's safe pace in this
 * machine's tokens (safePaceOf). The week is on the same side of it as the pool's own week, being
 * what that pace is measured with; the day need not be, and a note then says which way the
 * accounts went. The last 2 hours are not judged: a pace is safe over days.
 */
function sharedSpeed(
  view: AllowanceView,
  pool: NonNullable<AllowanceView["paceShare"]>,
  now: number,
  withWeek: boolean
): Speed {
  const { short, long } = view.rate;
  const safe = safePaceOf(view);
  const weekRow = withWeek ? weekSpeedRow(view, now) : [];
  const hidden = pool.hiddenUpTo ?? 0;
  const unseen =
    weekRow.length > 0 && hidden >= HIDDEN_USE_SAID ? poolPaceInTokens(view, hidden) : null;
  const missing = weekRow.length > 0 ? noDataText(view, now) : null;
  const notes: string[] = [];
  if (known(long) && known(safe) && known(pool.day) && known(pool.safe)) {
    const [poolOver, hereOver] = [pool.day > pool.safe, long > safe];
    if (poolOver && !hereOver) notes.push(FORECAST_TEXT.othersMore);
    if (hereOver && !poolOver) notes.push(FORECAST_TEXT.othersLess);
  }
  if (unseen !== null)
    notes.push(
      `The last 7 days may be up to ${rateValue(unseen)}${SPEED_UNIT} higher: claudish did not see all the use.`
    );
  if (missing !== null) notes.push(missing);
  return {
    rows: [...(known(long) ? [[SPEED_LABELS.long, long, false] as const] : []), ...weekRow],
    safe,
    recent: known(short) ? short : null,
    notes,
  };
}

/** `last 2 hours   8.2M tok/h`, dim: no bar and no verdict. */
function recentLine(rate: number | null, c: AllowanceColors): PaneLine[] {
  if (rate === null) return [];
  const label = padTo([dim(SPEED_LABELS.short, c)], LABEL_CELLS);
  return [[...label, dim(`${rateValue(rate)}${SPEED_UNIT}`, c)]];
}

/**
 * SPEED (design B6): tokens per hour against the safe pace. Of the Claude pool with its percentages
 * (`paceShare`), this machine's last day and last 7 days, and under them, dim, its last 2 hours
 * (sharedSpeed, recentLine). Else claudish's burn (tokenSpeed): its short burn (SPEED_LABELS.short),
 * its long burn (SPEED_LABELS.long) and the week.
 *
 * With a safe pace: a header `slow … safe│ … fast` over the bar (safe at two thirds), per row a bar,
 * the value, `safe …` and a verdict (paceVerdict: `slow` under SPEED_SLOW_SHARE × safe, where the bar
 * is blue, and in the warn colour since unused allowance is lost; `fine` from there to safe; `a bit
 * fast` over safe; `too fast` over TOO_FAST_OVER × safe), the week row ending with how many accounts
 * to add to keep the pace (weekPaceTag), when any. Under the rows, dim, each only when it applies:
 * whether the accounts emptied at another speed, how much the week may be
 * short of, and the days left out for want of data (noDataText). The bar is the graphic: it is SPEED_CELLS wide at most and keeps at least
 * SPEED_MIN, and where it would be narrower the rows drop the verdict, then `safe …`, then the unit
 * (SPEED_TAILS); the header drops `slow` and `fast` where they do not fit. Without a safe pace, or with
 * no use at a safe pace of 0, the values alone. [] with no rate at all.
 */
export function speedLines(
  given: AllowanceView,
  now: number,
  columns: number,
  c: AllowanceColors,
  opts: { week?: boolean } = {}
): PaneLine[] {
  const view = drawnView(given, now);
  // The week's is the first row a short screen drops (`opts.week: false`).
  const withWeek = opts.week !== false;
  const s = view.paceShare
    ? sharedSpeed(view, view.paceShare, now, withWeek)
    : tokenSpeed(view, now, withWeek);
  const { rows } = s;
  const last = recentLine(s.recent, c);
  if (rows.length === 0 && last.length === 0) {
    // The transcripts are read in turn, the percentages at once: say why the speed is not there yet.
    if (view.paceShare === undefined || !usageUnread(given, now)) return [];
    return [[...padTo([heading("SPEED", c)], LABEL_CELLS), dim(FORECAST_TEXT.speedUnread, c)]];
  }
  const note = (said: string): PaneLine[] =>
    cells([said]) <= columns
      ? [[dim(said, c)]]
      : flow(
          [],
          words(said, (t) => dim(t, c)),
          columns,
          ""
        );
  const notes = s.notes.flatMap(note);
  const value = (rate: number, withUnit: boolean): PaneLine => [
    heading(rateValue(rate), c),
    ...(withUnit ? [dim(SPEED_UNIT, c)] : []),
  ];
  const rowLabel = (label: string) => padTo([text(label, c)], LABEL_CELLS);
  const safe = known(s.safe) ? s.safe : null;
  // No use at a safe pace of 0 leaves nothing to judge.
  if (safe === null || !rows.some(([, rate]) => safe > 0 || rate > 0)) {
    return [
      [heading("SPEED", c)],
      ...rows.map(([label, rate]): PaneLine => [...rowLabel(label), ...value(rate, true)]),
      ...last,
      ...notes,
    ];
  }

  let need = weekPaceTag(view, now, c);
  const tagged = (line: PaneLine, week: boolean): PaneLine =>
    week && need.length > 0 ? [...line, "  ", ...need] : line;
  const verdict = (rate: number) => {
    const v = paceVerdict(rate, safe);
    return strong(v, verdictColor(v, c));
  };
  const tailOf = (rate: number, t: (typeof SPEED_TAILS)[number]): PaneLine => {
    const line: PaneLine = [
      "  ",
      ...(t.safe ? padTo(value(rate, t.unit), SPEED_VALUE_CELLS) : value(rate, t.unit)),
    ];
    if (t.safe) line.push(dim(`safe ${rateValue(safe)}${t.unit ? SPEED_UNIT : ""}`, c));
    if (t.verdict) line.push("  ", verdict(rate));
    return line;
  };
  const room = (t: (typeof SPEED_TAILS)[number]) =>
    columns -
    LABEL_CELLS -
    Math.max(...rows.map(([, rate, week]) => cells(tagged(tailOf(rate, t), week))));
  // The tag goes where even the narrowest row with it would not fit; the overview still says it.
  const narrowest = SPEED_TAILS[SPEED_TAILS.length - 1]!;
  if (need.length > 0 && room(narrowest) < SPEED_MIN) need = [];
  const tail = SPEED_TAILS.find((t) => room(t) >= SPEED_MIN) ?? narrowest;
  const bar = Math.max(SPEED_MIN, Math.min(SPEED_CELLS, room(tail)));

  const at = Math.round(bar * (2 / 3));
  const before = at - "safe".length;
  const after = bar - at - 1 - "fast".length;
  const out: PaneLine[] = [
    [
      ...padTo([heading("SPEED", c)], LABEL_CELLS),
      ...(before > "slow".length
        ? padTo([dim("slow", c)], before)
        : [" ".repeat(Math.max(0, before))]),
      dim("safe", c),
      heading("│", c),
      ...(after >= 1 ? [" ".repeat(after), dim("fast", c)] : []),
    ],
  ];
  for (const [label, rate, week] of rows) {
    out.push(
      tagged([...rowLabel(label), ...speedBar(rate, safe, bar, c), ...tailOf(rate, tail)], week)
    );
  }
  return [...out, ...last, ...notes];
}

/**
 * accountsNeededTag where it is drawn (the week row and the overview): only while the week's rate is
 * `a bit fast` or `too fast` against the safe pace (paceVerdict); [] without either rate, or while
 * the forecast is held.
 */
function weekPaceTag(view: AllowanceView, now: number, c: AllowanceColors): PaneSegment[] {
  const drawn = drawnView(view, now);
  // The pool's own figures: they say it also where this machine has no tokens to show.
  const { week, safe } = drawn.paceShare ?? { week: drawn.rate.week, safe: safePaceOf(drawn) };
  if (week === null || week === undefined || safe === null) return [];
  if (!Number.isFinite(week) || !Number.isFinite(safe)) return [];
  const v = paceVerdict(week, safe);
  return v === "a bit fast" || v === "too fast" ? accountsNeededTag(view, c) : [];
}

/** The most accounts the tag names: from this many on it reads `<n> or more`. */
export const ACCOUNTS_NEEDED_CAP = 20;

/**
 * How many more accounts the pace needs (the view's `accountsNeeded`), as a tag naming its span:
 * `(this week's pace needs 2 more accounts)`, `(the 5-hour pace needs 1 more account)`, `(this
 * week's pace needs 20 or more accounts)` at the cap; in the warn colour, the number bold. Nothing
 * when none is needed or claudish does not say. Drawn only through weekPaceTag.
 */
export function accountsNeededTag(view: AllowanceView, c: AllowanceColors): PaneSegment[] {
  const need = view.accountsNeeded;
  if (need === null || need === undefined || !Number.isFinite(need.add) || need.add < 1) return [];
  const n = Math.round(need.add);
  const span = need.at === "5h" ? "the 5-hour" : "this week's";
  const capped = n >= ACCOUNTS_NEEDED_CAP;
  return [
    { text: `(${span} pace needs `, color: c.warn },
    strong(capped ? `${ACCOUNTS_NEEDED_CAP} or more` : `${n}`, c.warn),
    {
      text: capped ? " accounts)" : ` more ${n === 1 ? "account" : "accounts"})`,
      color: c.warn,
    },
  ];
}

// ── B7 left now ───────────────────────────────────────────────────────────────

/** A duration with no spaces, as LEFT NOW draws it: `4d15h`, `2h52m`, `47m`. */
export function compactUntil(ms: number): string {
  return untilText(ms).replaceAll(" ", "");
}

/**
 * A refill a week window counts toward, always in days and hours (`4d4h`, `0d9h`, `0d<1h`), so a
 * column of them compares by its first digit: `0d9h` under `2d21h` reads as nine hours, not nine days.
 */
export function weekUntil(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const h = Math.floor(ms / 3_600_000);
  const d = Math.floor(h / 24);
  return h < 1 ? "0d<1h" : `${d}d${h % 24}h`;
}

/** What a 5H gauge says while no 5-hour window is open: none is used, and there is no refill yet. */
export const NO_WINDOW_MARK = NO_WINDOW;

/**
 * A 5H/7D gauge: METER_CELLS cells on their own background, lit for what is left (the meter's
 * colour: green from half, amber from a quarter, red below) or unlit (the track colour), with the
 * share left centred in them: bold on a lit cell, in `chipInk` where that reads on the meter's
 * colour (badgeInk), and the text colour on an unlit one, so it reads over both. No window open
 * (Claude opens the 5-hour window with a session's first request): the cells on the track colour
 * dimmed toward the page (`tintNoWindow`), `∞` centred in the dim colour.
 */
export function windowGauge(w: AllowanceWindow | undefined, c: AllowanceColors): PaneSegment[] {
  if (w === undefined) {
    const backgroundColor = tint(c.track, c, c.tintNoWindow);
    const at = Math.floor((METER_CELLS - 1) / 2);
    return Array.from({ length: METER_CELLS }, (_, i) => ({
      text: i === at ? NO_WINDOW_MARK : " ",
      color: c.dim,
      backgroundColor,
    }));
  }
  const left = 1 - clamp01(w.usedFraction);
  const lit = Math.round(left * METER_CELLS);
  const hue = eighthsColor(lit, c);
  const ink = badgeInk(hue, c, c.chipInk);
  const label = [...percent(left)];
  const start = Math.floor((METER_CELLS - label.length) / 2);
  return Array.from({ length: METER_CELLS }, (_, i): PaneSegment => {
    const ch = label[i - start] ?? " ";
    return i < lit
      ? { text: ch, color: ink, backgroundColor: hue, bold: true }
      : { text: ch, color: c.text, backgroundColor: c.track };
  });
}

/**
 * A LEFT NOW window cell: the gauge, then (with `note`) ` ↻<dur>` to its refill, compact. No window
 * open: the gauge alone, as there is no refill yet.
 */
function windowCell(
  w: AllowanceWindow | undefined,
  now: number,
  note: boolean,
  highlight: boolean,
  c: AllowanceColors
): PaneLine {
  const line: PaneLine = [...windowGauge(w, c)];
  if (note && w !== undefined && w.resetAt !== null) {
    const until = w.span === "week" ? weekUntil(w.resetAt - now) : compactUntil(w.resetAt - now);
    line.push(" ", dim("↻", c), highlight ? heading(until, c) : dim(until, c));
  }
  return line;
}

/** LEFT NOW's columns, widest first: each rung drops one whole column, never part of a value. */
const LEFT_RUNGS: readonly {
  apiPrice: boolean;
  switchAt: boolean;
  lost: boolean;
  note5: boolean;
  noteWeek: boolean;
  state: boolean;
}[] = [
  { apiPrice: true, switchAt: true, lost: true, note5: true, noteWeek: true, state: true },
  { apiPrice: false, switchAt: true, lost: true, note5: true, noteWeek: true, state: true },
  { apiPrice: false, switchAt: false, lost: true, note5: true, noteWeek: true, state: true },
  { apiPrice: false, switchAt: false, lost: false, note5: true, noteWeek: true, state: true },
  { apiPrice: false, switchAt: false, lost: false, note5: false, noteWeek: true, state: true },
  { apiPrice: false, switchAt: false, lost: false, note5: false, noteWeek: false, state: true },
  { apiPrice: false, switchAt: false, lost: false, note5: false, noteWeek: false, state: false },
];
/** The rung the compact panel starts from: the meters alone. */
const LEFT_METERS = 5;

/**
 * A switch-at fraction as a whole number of percent, without the sign: `90`. A window the view
 * carries no value for reads `100`: no switch-at is set there, so the vendor's own limit stops it.
 */
function switchAtNumber(v: number | undefined): string {
  return setValue(v) ? `${switchAtPercent(v)}` : "100";
}

/** THRESHOLD's 5-hour part for an account with no 5-hour window open. */
const NO_FIVE_HOUR_SWITCH_AT = "--";

/** Each part of a THRESHOLD cell is padded to this width, the width of `100`. */
const SWITCH_AT_PART_WIDTH = 3;

/** A switch-at value that is set: a finite fraction. */
function setValue(v: number | undefined): v is number {
  return v !== undefined && Number.isFinite(v);
}

/**
 * Account `n`'s THRESHOLD cell, `<5h>·<week>` in percent (`90·80`): per window the account's own
 * value (text colour, bold), else the pool's, else 100 (both dim: they follow the pool). null
 * without switch-at values.
 */
function switchAtCell(view: AllowanceView, n: number, c: AllowanceColors): PaneLine | null {
  const values = view.switchAt;
  if (values === undefined) return null;
  const own = values.accounts[n] ?? {};
  // An account read with no 5-hour window open has no 5-hour value in force: `--`, as its gauge
  // shows `∞`.
  const account = view.accounts.find((a) => a.number === n);
  const noFiveHour =
    account !== undefined &&
    account.windows.length > 0 &&
    !account.windows.some((w) => w.span === "5h");
  const part = (span: AllowanceSpan): PaneSegment => {
    if (span === "5h" && noFiveHour) return dim(NO_FIVE_HOUR_SWITCH_AT, c);
    const mine = own[span];
    if (setValue(mine)) return heading(switchAtNumber(mine), c);
    return dim(switchAtNumber(values.pool[span]), c);
  };
  // Aligned on the `·`: the 5-hour part right-aligned and the weekly part left-aligned, each
  // as wide as `100`, so `--·100` sits under `100·80`.
  const pad = (seg: PaneSegment, side: "start" | "end"): PaneSegment => ({
    ...seg,
    text:
      side === "start"
        ? seg.text.padStart(SWITCH_AT_PART_WIDTH)
        : seg.text.padEnd(SWITCH_AT_PART_WIDTH),
  });
  return [pad(part("5h"), "start"), dim("·", c), pad(part("week"), "end")];
}

/**
 * Account `a`'s UNUSED cell: the share its next refill throws away and ` ↻<dur>` to it (`12%
 * ↻4d0h`); a dim `–` when that rounds to nothing; `no reading` when claudish does not know.
 */
function unusedCell(a: AllowanceViewAccount, now: number, c: AllowanceColors): PaneLine {
  if (a.lostShare === null || !Number.isFinite(a.lostShare))
    return [dim(FORECAST_TEXT.noReading, c)];
  const share = percent(clamp01(a.lostShare));
  // A share that rounds to nothing is nothing lost: never `−0%` or `−0.0%`.
  if (/^0(\.0+)?%$/u.test(share)) return [dim("–", c)];
  const at = a.lostAt ?? null;
  return [
    { text: `${MINUS}${share}`, color: c.lost },
    ...(at !== null && at > now ? [" ", dim("↻", c), dim(weekUntil(at - now), c)] : []),
  ];
}

/**
 * Account `a`'s API $/WK cell: its last 7 days at the Claude API's prices (usdText), the priced
 * tokens alone when some have no catalog price; a dim `–` when nothing of it was priced.
 */
function apiPriceCell(a: AllowanceViewAccount, c: AllowanceColors): PaneLine {
  const price = a.apiPriceWeek;
  if (price === undefined || price.usd === null || !Number.isFinite(price.usd))
    return [dim("–", c)];
  return [text(usdText(Math.max(0, price.usd)), c)];
}

/**
 * A column of LEFT NOW about the accounts themselves, drawn after the name and state, before 5H:
 * its heading, and each account's value in the view's account order (`""` for none), dim or in
 * the text colour; `blank` (dim) where an account has none. A column every account leaves empty is
 * not drawn.
 */
export type AccountColumn = {
  head: string;
  cells: readonly string[];
  dim?: boolean;
  blank?: string;
};

/** The time left in its largest unit, rounded down: `2d`, `23h`, `59m`; never less than `1m`. */
function largestUnit(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/**
 * What LEFT NOW says beside account `a`'s name: `active` or `next`, and when its login ends, while
 * that is near (`active · ends in 2d`, `login ended`). A login to renew already says `log in again`.
 */
function accountState(
  a: AllowanceViewAccount,
  isNext: boolean,
  now: number,
  c: AllowanceColors
): PaneLine {
  const role = a.active === true ? heading("active", c) : isNext ? text("next", c) : null;
  if (a.loginEndsAt === undefined || a.relogin === true) return role === null ? [] : [role];
  const left = a.loginEndsAt - now;
  const ends: PaneSegment =
    left <= 0
      ? { text: FORECAST_TEXT.loginEnded, color: c.bad }
      : { text: `${FORECAST_TEXT.loginEndsIn} ${largestUnit(left)}`, color: c.warn };
  return role === null ? [ends] : [role, dim(" · ", c), ends];
}

/** LEFT NOW's columns as one layout draws them: the rung and the account column's width. */
type LeftGrid = { rung: (typeof LEFT_RUNGS)[number]; nameCells: number };

function leftNowWith(
  view: AllowanceView,
  now: number,
  c: AllowanceColors,
  g: LeftGrid,
  accountColumns: readonly AccountColumn[] = []
): PaneLine[] {
  const { rung, nameCells } = g;
  const lost = rung.lost && view.accounts.some((a) => a.lostShare !== null);
  const switchAt = rung.switchAt && view.switchAt !== undefined;
  // The forecast's next takeover where there is one; else the switching rule's pick, which has no time.
  const next = nextSwitch(view, now)?.account ?? view.nextAccount;
  const states = view.accounts.map((a) => accountState(a, a.number === next, now, c));
  const stateCells = Math.max(LEFT_STATE_CELLS, ...states.map((s) => cells(s) + 2));
  const first = nameCells + (rung.state ? stateCells : 0);
  // Every column after the account is as wide as its widest cell, heading included, plus two.
  const columns: { head: PaneLine; cells: PaneLine[] }[] = [
    ...accountColumns
      .filter((col) => col.cells.some((v) => v.trim() !== ""))
      .map((col) => ({
        head: [heading(col.head, c)],
        cells: view.accounts.map((_, i): PaneLine => {
          const value = col.cells[i]?.trim() ?? "";
          if (value === "") return col.blank === undefined ? [] : [dim(col.blank, c)];
          return [col.dim === true ? dim(value, c) : text(value, c)];
        }),
      })),
    {
      head: [heading(FORECAST_TEXT.left5h, c)],
      cells: view.accounts.map((a) =>
        a.relogin === true
          ? [{ text: FORECAST_TEXT.logInAgain, color: c.bad }]
          : a.windows.length === 0
            ? [dim(FORECAST_TEXT.noReading, c)]
            : windowCell(
                a.windows.find((w) => w.span === "5h"),
                now,
                rung.note5,
                a.active === true,
                c
              )
      ),
    },
    {
      head: [heading(FORECAST_TEXT.left7d, c)],
      cells: view.accounts.map((a) =>
        a.relogin === true || a.windows.length === 0
          ? []
          : windowCell(
              a.windows.find((w) => w.span === "week"),
              now,
              rung.noteWeek,
              false,
              c
            )
      ),
    },
  ];
  // USED/WK: the tokens each account served in the last 7 days, as recorded; `–` for none.
  if (rung.switchAt && view.accounts.some((a) => a.usedTokensWeek !== undefined))
    columns.push({
      head: [
        heading(
          view.paceShare === undefined ? FORECAST_TEXT.usedWeek : FORECAST_TEXT.usedWeekHere,
          c
        ),
      ],
      cells: view.accounts.map(
        (a): PaneLine =>
          a.usedTokensWeek === undefined || a.usedTokensWeek === 0
            ? [dim("–", c)]
            : [text(tokensShort(a.usedTokensWeek), c)]
      ),
    });
  // API $/WK: what each account's last 7 days would cost on the metered Claude API.
  if (rung.apiPrice && view.accounts.some((a) => a.apiPriceWeek !== undefined))
    columns.push({
      head: [heading(FORECAST_TEXT.apiPriceWeek, c)],
      cells: view.accounts.map((a) => apiPriceCell(a, c)),
    });
  if (switchAt)
    columns.push({
      head: [heading(FORECAST_TEXT.switchAt, c)],
      cells: view.accounts.map((a) => switchAtCell(view, a.number, c) ?? []),
    });
  if (lost)
    columns.push({
      head: [heading(FORECAST_TEXT.lostHead, c)],
      cells: view.accounts.map((a) => unusedCell(a, now, c)),
    });
  const widths = columns.map((col) => Math.max(cells(col.head), ...col.cells.map(cells)) + 2);
  const tail = (pick: (col: (typeof columns)[number]) => PaneLine): PaneLine =>
    columns.flatMap((col, j) =>
      j === columns.length - 1 ? pick(col) : padTo(pick(col), widths[j]!)
    );
  const head: PaneLine = [
    ...padTo([heading(FORECAST_TEXT.accountsHead, c)], first),
    ...tail((col) => col.head),
  ];
  const rows = view.accounts.map((a, i): PaneLine => {
    const row: PaneLine = [...padTo(accountName(view, a.number, c, nameCells - 2), nameCells)];
    if (rung.state) row.push(...padTo(states[i]!, stateCells));
    row.push(...tail((col) => col.cells[i] ?? []));
    return row;
  });
  // The active row's background runs to the widest row's last cell.
  const widest = Math.max(cells(head), ...rows.map(cells));
  return [
    head,
    ...rows.map((row, i) =>
      view.accounts[i]!.active === true
        ? onActiveRow(padTo(row, widest), view.accounts[i]!.number, c)
        : row
    ),
  ];
}

/**
 * LEFT NOW at the first rung from `from` whose every line fits `columns`, with the account column
 * as wide as the names ask (up to LEFT_NAME_MAX) and the terminal allows; null when none fits. The
 * account column narrows before a rung drops a column, down to the chip and LEFT_NAME_MIN_CHARS
 * characters of name (the chip alone on the meters-only rung). A line is measured as drawn.
 */
function leftNowLayout(
  view: AllowanceView,
  now: number,
  c: AllowanceColors,
  columns: number,
  from: number,
  accountColumns: readonly AccountColumn[] = []
): { lines: PaneLine[]; grid: LeftGrid } | null {
  if (view.accounts.length === 0) return null;
  const chip = Math.max(...view.accounts.map((a) => cells([profileChip(a.number, c)])));
  const named = Math.max(...view.accounts.map((a) => cells(accountName(view, a.number, c))));
  const ideal = Math.min(LEFT_NAME_MAX, named + 2);
  const rungs = LEFT_RUNGS.slice(from);
  for (const rung of rungs) {
    const least =
      rung === rungs[rungs.length - 1]
        ? Math.max(chip + 2, rung.state ? 0 : FORECAST_TEXT.accountsHead.length + 2)
        : Math.min(ideal, chip + 1 + LEFT_NAME_MIN_CHARS + 2);
    const wide = leftNowWith(view, now, c, { rung, nameCells: ideal }, accountColumns);
    const over = Math.max(...wide.map(cells)) - columns;
    if (over <= 0) return { lines: wide, grid: { rung, nameCells: ideal } };
    const nameCells = ideal - over;
    if (nameCells < least) continue;
    const lines = leftNowWith(view, now, c, { rung, nameCells }, accountColumns);
    if (lines.every((l) => cells(l) <= columns)) return { lines, grid: { rung, nameCells } };
  }
  // Not even the meters fit: the section is left out, never cut.
  return null;
}

/**
 * LEFT NOW (design B7): per account, its number chip and name (accountName, the name cut to its
 * column), its state (`active` for the account in use, bold; `next` for nextSwitch's; `ends in 2d`
 * beside either while its login ends soon, accountState), then each of
 * its 5-hour and week windows, headed `5H LEFT` and `7D LEFT` (the share left, never the share used,
 * which the account selector's 5H/7D show): an 8-cell meter of what is left (█ green from half, amber from a
 * quarter, red below; ░ dim, no background) and the share left, `12% left ↻ <dur>` (the active
 * account's 5-hour time in the text colour); nothing used, or no window open, is the full meter
 * alone. An account whose login must be renewed shows `log in again` across its windows; one
 * claudish has no reading for at all, `no reading`. With recorded use, a USED/WK
 * column (the tokens each account served in the last 7 days, `–` for none); once some account carries its Claude API price (apiPriceWeek), an `API $/WK` column
 * after it: what the account's last 7 days would cost on the metered Claude API (`$12.50`,
 * `$1,234`; tokens with no catalog price add nothing), a dim `–` where
 * nothing was priced. With switch-at values (view.switchAt), a
 * THRESHOLD column: each account's value in force per window, `90% · 100%`, its own value bold in
 * the text colour, one that follows the pool dim. Once claudish reports lost share for some account,
 * a LOST column: the share its next refill throws away as a loss, `−52%` in the dim reddish `lost`
 * colour (the text colour on the active row where `lost` does not read on its tint), with
 * `↻ <dur>` to that refill (lostAt); a dim `–` when it rounds to nothing; `no reading`
 * where unknown. Narrower than `columns`, whole columns go (LEFT_RUNGS): the API price column, the threshold column (USED/WK with it), the lost column, the 5-hour
 * text, the week text, the state; the meters stay. [] with no account.
 */
export function leftNowLines(
  view: AllowanceView,
  now: number,
  c: AllowanceColors,
  columns: number = Number.POSITIVE_INFINITY,
  accountColumns: readonly AccountColumn[] = []
): PaneLine[] {
  return leftNowLayout(drawnView(view, now), now, c, columns, 0, accountColumns)?.lines ?? [];
}

// ── B8 the legend ─────────────────────────────────────────────────────────────

/**
 * The marks among `lines` the legend explains: a segment whose text is exactly one of them. The
 * relay strip's now line and the card's frame look like `┃` and are not counted.
 */
export function drawnMarks(lines: readonly PaneLine[]): Set<LegendMark> {
  const known = new Set<string>(LEGEND.map(([m]) => m));
  const drawn = new Set<LegendMark>();
  for (const line of lines) {
    for (const part of line)
      if (typeof part !== "string" && !UNMARKED.has(part) && known.has(part.text))
        drawn.add(part.text as LegendMark);
  }
  return drawn;
}

/** The gap between two entries of one legend group, and between two groups on one line. */
const LEGEND_ITEM_GAP = "   ";
const LEGEND_GROUP_GAP = "      ";

/**
 * A mark's legend sample, segment for segment as the week chart draws it: `░`, `╳`, `━` at its
 * strongest red, `◆`, the switch window `├─┼─┤` (dim, `┼` bold, one segment per cell) and the lost
 * tag's `↻` in `lost` (the active lane's may take the text colour, onActiveRow). A mark the chart
 * draws in each account's own colour (`█`, `▂`, `▓`, `┃`) takes the same rule on the neutral text colour.
 */
function legendSample(mark: LegendMark, c: AllowanceColors): PaneSegment[] {
  switch (mark) {
    case "█":
      return [{ text: "█", color: c.text }];
    case "▂":
      return [{ text: "▂", color: c.text }];
    case "▓":
      return [{ text: "▓", color: tint(c.text, c, c.tintFaded) }];
    case "░":
      return [{ text: "░", color: c.track }];
    case "╳":
      return [strong("╳", c.bad)];
    case "━":
      return [strong("━", tint(c.bad, c, EXHAUSTED_TINTS[0]))];
    case "┃":
      return [strong("┃", c.text)];
    case "◆":
      return [strong("◆", c.text)];
    case "↻":
      return [{ text: "↻", color: c.lost }];
    case "┼":
      return [
        { text: "├", color: c.dim },
        { text: "─", color: c.dim },
        strong("┼", c.dim),
        { text: "─", color: c.dim },
        { text: "┤", color: c.dim },
      ];
  }
}

/**
 * The legend (design B8). The caller sets it apart with a blank line before it. Its first line
 * carries a dim `key` in the label column (LABEL_CELLS) and the entries start after it: each mark's
 * sample as the chart draws it (legendSample), one space, its words, dim. Entries keep LEGEND's
 * groups and order, LEGEND_ITEM_GAP between entries of a group and LEGEND_GROUP_GAP between groups.
 * Whole groups share a line while they fit `columns`; a group too wide for a line of its own wraps
 * at an entry onto lines no other group joins. Where the label column and the widest entry do not
 * fit, `key` takes a line of its own and the entries start at KEY_INDENT. An entry wider than a
 * whole line is left out, never cut. Only the marks in `drawn`; [] when none is drawn.
 */
export function legendLines(
  drawn: ReadonlySet<LegendMark>,
  c: AllowanceColors,
  columns: number = Number.POSITIVE_INFINITY
): PaneLine[] {
  const marks = LEGEND.filter(([mark]) => drawn.has(mark));
  if (marks.length === 0) return [];
  const entryOf = (mark: LegendMark, said: string): PaneLine => [
    ...legendSample(mark, c),
    " ",
    dim(said, c),
  ];
  const widest = Math.max(...marks.map(([mark, said]) => cells(entryOf(mark, said))));
  const inLabel = LABEL_CELLS + widest <= columns;
  const lead = inLabel ? LABEL_CELLS : KEY_INDENT.length;
  const room = columns - lead;
  // The entries that fit a line, by group, in LEGEND's order.
  const groups: PaneLine[][] = [];
  let groupOfLast: LegendGroup | null = null;
  for (const [mark, said, group] of marks) {
    const entry = entryOf(mark, said);
    if (cells(entry) > room) continue;
    if (group === groupOfLast) groups[groups.length - 1]!.push(entry);
    else groups.push([entry]);
    groupOfLast = group;
  }
  if (groups.length === 0) return [];
  const body = packLegendGroups(groups, room);
  const head = dim(FORECAST_TEXT.legendHead, c);
  const lines: PaneLine[] = body.map((line, i) =>
    i === 0 && inLabel ? [...padTo([head], lead), ...line] : [" ".repeat(lead), ...line]
  );
  return inLabel ? lines : [[head], ...lines];
}

/** A legend group's entries on one line, LEGEND_ITEM_GAP between them. */
function joinedEntries(entries: readonly PaneLine[]): PaneLine {
  return entries.flatMap((e, i) => (i === 0 ? e : [LEGEND_ITEM_GAP, ...e]));
}

/**
 * The legend's groups as lines of at most `room` cells: a whole group joins the line before it,
 * LEGEND_GROUP_GAP apart, where that line holds whole groups only and both fit; else it starts a
 * line; a group wider than `room` wraps at an entry onto lines of its own.
 */
function packLegendGroups(groups: readonly PaneLine[][], room: number): PaneLine[] {
  const body: { line: PaneLine; whole: boolean }[] = [];
  for (const entries of groups) {
    const whole = joinedEntries(entries);
    const cur = body[body.length - 1];
    if (cur?.whole && cells(cur.line) + LEGEND_GROUP_GAP.length + cells(whole) <= room) {
      cur.line.push(LEGEND_GROUP_GAP, ...whole);
      continue;
    }
    if (cells(whole) <= room) {
      body.push({ line: whole, whole: true });
      continue;
    }
    let row: PaneLine[] = [];
    for (const entry of entries) {
      if (row.length > 0 && cells(joinedEntries([...row, entry])) > room) {
        body.push({ line: joinedEntries(row), whole: false });
        row = [];
      }
      row.push(entry);
    }
    body.push({ line: joinedEntries(row), whole: false });
  }
  return body.map((b) => b.line);
}

/**
 * Entries in a grid of fixed columns: as many columns as fit `columns`, each as wide as its widest
 * entry (in cells as drawn), filled across, the first entry at the top left; every entry of a grid
 * column starts at the same cell. An entry wider than a whole line is left out, never cut.
 */
function gridLines(all: readonly PaneLine[], columns: number): PaneLine[] {
  const entries = all.filter((e) => KEY_INDENT.length + cells(e) <= columns);
  if (entries.length === 0) return [];
  const widths = entries.map(cells);
  for (let across = entries.length; across >= 1; across--) {
    const col = Array.from({ length: across }, (_, j) =>
      Math.max(0, ...widths.filter((_, i) => i % across === j))
    );
    const total =
      KEY_INDENT.length + col.reduce((sum, w) => sum + w, 0) + KEY_GAP.length * (across - 1);
    if (total > columns && across > 1) continue;
    const out: PaneLine[] = [];
    for (let start = 0; start < entries.length; start += across) {
      const row = entries.slice(start, start + across);
      const line: PaneLine = [KEY_INDENT];
      row.forEach((e, j) => {
        if (j > 0) line.push(KEY_GAP);
        line.push(...(j === row.length - 1 ? e : padTo(e, col[j]!)));
      });
      out.push(line);
    }
    return out;
  }
  return [];
}

/**
 * The account key: each labelled account's number on its profile chip and its label, dim, cut with
 * `…` at KEY_NAME_MAX, in number order, in a grid of fixed columns (gridLines). [] when no account
 * is labelled.
 */
export function profileKeyLines(
  view: AllowanceView,
  c: AllowanceColors,
  columns: number = Number.POSITIVE_INFINITY
): PaneLine[] {
  return gridLines(
    view.accounts
      .filter((a): a is typeof a & { label: string } => typeof a.label === "string")
      .sort((x, y) => x.number - y.number)
      .map((a) => {
        const chip = profileChip(a.number, c);
        // A name is cut to the cap, and further to what a whole line leaves beside its chip.
        const room = Math.min(KEY_NAME_MAX, columns - KEY_INDENT.length - cells([chip]) - 1);
        return room >= 2 || cells([a.label]) <= room
          ? [chip, " ", dim(fitText(a.label, room), c)]
          : [chip];
      }),
    columns
  );
}

/** Marks keyed only under their own section: a meter's `█` and `░` are not the strip's. */
const OWN_SECTION_ONLY: ReadonlySet<LegendMark> = new Set(["█", "▂", "░"]);

/** The section whose key explains each mark, where that section draws it. */
const MARK_SECTION: Record<LegendMark, PanelSection> = {
  "█": "relay",
  "▂": "relay",
  "▓": "relay",
  "░": "relay",
  "╳": "relay",
  "━": "relay",
  "┃": "relay",
  "◆": "relay",
  "┼": "relay",
  "↻": "relay",
};

type PanelSection = "header" | "card" | "relay" | "next" | "speed" | "left";

/**
 * The marks each section's key explains: a mark goes under the section that owns it where that
 * section draws it, else under the first section that draws it (never, for OWN_SECTION_ONLY).
 */
function keysBySection(
  sections: readonly { name: PanelSection; lines: PaneLine[] }[]
): Set<LegendMark>[] {
  const drawnIn = sections.map((s) => {
    const drawn = drawnMarks(s.lines);
    // LEFT NOW's `↻` before each refill time explains itself: no key under it.
    if (s.name === "left") drawn.delete("↻");
    return drawn;
  });
  const keys = sections.map(() => new Set<LegendMark>());
  for (const [mark] of LEGEND) {
    const owner = sections.findIndex(
      (s, i) => s.name === MARK_SECTION[mark] && drawnIn[i]!.has(mark)
    );
    const at =
      owner >= 0 || OWN_SECTION_ONLY.has(mark) ? owner : drawnIn.findIndex((d) => d.has(mark));
    if (at >= 0) keys[at]!.add(mark);
  }
  return keys;
}

// ── the panel ─────────────────────────────────────────────────────────────────

export type ForecastInput = {
  view: AllowanceView;
  now: number;
  /** the panel's body width */
  columns: number;
  c: AllowanceColors;
  /** the panel's own slice (the forecast) has not arrived yet */
  pending?: boolean;
  /** false leaves the relay strip out (an answer that must stay small); default true */
  relay?: boolean;
  /**
   * false leaves the account key out: a screen whose LEFT NOW is its account list names every
   * account there. Default true (the lines drawn for the mod keep it).
   */
  accountKey?: boolean;
  /**
   * false leaves out the line naming the session that switches for every session: a screen that
   * says it in its title. Default true (the lines drawn for the mod show it).
   */
  switcherLine?: boolean;
  /** automatic switching is off: NEXT SWITCH says `· auto-switch off` (the card still forecasts) */
  autoSwitchOff?: boolean;
  /** columns LEFT NOW draws after each account's name and state, before 5H (AccountColumn) */
  accountColumns?: readonly AccountColumn[];
  /**
   * the auto-switch screen's animation frame: while the account in use spends tokens, a light
   * sweeps across its week chart lane and its ACCOUNT row (activeLight); absent (the lines drawn
   * for the mod) draws no light
   */
  spend?: { frame: number };
};

/**
 * Who switches accounts for every session (the view's `switcher`), one dim line under the
 * headline: `auto-switch run by <session>` (`run by this session` for this process), the session
 * cut with `…` to `columns`. [] without an owner.
 */
export function switcherLines(
  view: AllowanceView,
  c: AllowanceColors,
  columns: number
): PaneLine[] {
  const sw = view.switcher;
  if (!sw) return [];
  const lead = `${INDENT}auto-switch run by `;
  const who = sw.self ? "this session" : sw.session;
  const room = columns - cells([lead]);
  if (room < 2) return [];
  return [[dim(`${lead}${fitText(who, room)}`, c)]];
}

/**
 * The panel for a report, in the v12 design's order less its "Now on" line: the headline (gapLines,
 * and a line while the panel's own slice is on its way), the NEXT SWITCH card, the relay strip,
 * `next`, SPEED, the pool's SWITCH AT line, LEFT NOW, a blank line between sections, then the legend: the profile key and the
 * marks drawn. Narrower than COMPACT_COLUMNS: the headline, NEXT SWITCH in one line, `next` and
 * LEFT NOW's meters only. A report that is not `ok` says only that not enough usage is recorded yet.
 * While the forecast is held, heldForecastLines says why in the headline and nothing predicted is
 * drawn: no card or `next`, the relay strip without a takeover, and SPEED without a safe pace, or no
 * SPEED while the usage is unread.
 */
export function forecastLines(input: ForecastInput): PaneLine[] {
  if (input.view.status !== "ok") return [[dim(FORECAST_TEXT.insufficient, input.c)]];
  const { blocks, accountKey } = panelBlocks(input);
  const relayAt = blocks.findIndex((b) => b.name === "relay");
  const out = blocks.map((b) =>
    // The account key sits under the relay strip's key, beside the rows it names; else at the end.
    b.name === "relay" && accountKey.length > 0 ? [...b.lines, [], ...accountKey] : b.lines
  );
  if (relayAt < 0 && accountKey.length > 0) out.push(accountKey);
  return out.flatMap((b, i) => (i === 0 ? b : [[], ...b]));
}

/** A page of the panel where it does not fit the terminal's height: one shown at a time. */
export type ForecastPage = {
  id: "overview" | "week" | "speed";
  title: string;
  lines: PaneLine[];
  /** The page for fewer rows: the overview with NEXT SWITCH on one line instead of the card. */
  short?: PaneLine[];
};

/**
 * The panel as pages, for a screen too short to draw it whole: `overview` (the headline, the NEXT
 * SWITCH card and `next`), `week` (the relay strip) and `speed`, each with its keys; a page with
 * nothing to draw is left out. `left` is LEFT NOW, and
 * `accountKey` the account key (empty with `accountKey: false`): the screen keeps both under every
 * page, as LEFT NOW is its account list. The same blocks {@link forecastLines} draws, grouped: no
 * second panel.
 */
export function forecastPages(input: ForecastInput): {
  pages: ForecastPage[];
  left: PaneLine[];
  accountKey: PaneLine[];
} {
  if (input.view.status !== "ok")
    return {
      pages: [
        { id: "overview", title: "overview", lines: [[dim(FORECAST_TEXT.insufficient, input.c)]] },
      ],
      left: [],
      accountKey: [],
    };
  const { blocks, accountKey } = panelBlocks(input);
  const of = (names: readonly PanelSection[]) =>
    blocks
      .filter((b) => names.includes(b.name))
      .flatMap((b, i) => (i === 0 ? b.lines : [[], ...b.lines]));
  const held = forecastHeld(input.view, input.now);
  const s = nextSwitch(input.view, input.now);
  const oneLine = switchLine(input.view, s, input.now, input.columns, input.c, {
    autoSwitchOff: input.autoSwitchOff,
  });
  const shortOverview = held
    ? of(["header"])
    : [
        ...of(["header"]),
        [],
        ...oneLine,
        ...(of(["next"]).length > 0 ? [[], ...of(["next"])] : []),
      ];
  // The overview also says how many accounts to add, which SPEED's week row says on a full panel.
  const tag = weekPaceTag(input.view, input.now, input.c);
  const needed: PaneLine[] =
    tag.length > 0 && cells([INDENT, ...tag]) <= input.columns ? [[INDENT, ...tag]] : [];
  const withNeeded = (lines: PaneLine[]) =>
    needed.length === 0 ? lines : lines.length === 0 ? needed : [...lines, [], ...needed];
  const pages: ForecastPage[] = [
    {
      id: "overview",
      title: "overview",
      lines: withNeeded(of(["header", "card", "next"])),
      short: withNeeded(of(["header"]).length > 0 ? shortOverview : shortOverview.slice(1)),
    },
    { id: "week", title: "this week", lines: of(["relay"]) },
    {
      id: "speed",
      title: "speed",
      lines: of(["speed"]),
      // Fewer rows: the 7-day row goes first.
      short: speedLines(input.view, input.now, input.columns, input.c, { week: false }),
    },
  ];
  return { pages: pages.filter((p) => p.lines.length > 0), left: of(["left"]), accountKey };
}

/**
 * While the last automatic switch was refused and none has gone through since (view.switchBlocked),
 * amber lines at the top of the panel: `auto-switch is blocked: <why>`, then what to do.
 * `relogin-required`: the target needs a new login, and its command. `locked`:
 * Claude Code was saving its login; claudish tries again. `other`: the refusal's own text. Each
 * line is cut with `…` to `columns`, never wrapped. [] when not blocked.
 */
export function switchBlockedLines(
  view: AllowanceView,
  c: AllowanceColors,
  columns: number
): PaneLine[] {
  const b = view.switchBlocked;
  if (!b) return [];
  const name = (n: number | null, fallback: string) =>
    (n === null ? null : labelOf(view, n)) ?? fallback;
  const login = (n: number | null) => {
    const label = n === null ? null : labelOf(view, n);
    return label === null ? "claudish login claude" : `claudish login claude ${shellWord(label)}`;
  };
  const said: { why: string; steps: string[] } =
    b.kind === "relogin-required"
      ? {
          why: `${name(b.to, "the next account")} needs a new login`,
          steps: [`Run: ${login(b.to)}`],
        }
      : b.kind === "locked"
        ? {
            why: "Claude Code was saving its login",
            steps: ["claudish tries again at its next check"],
          }
        : { why: b.reason.replace(/\s+/gu, " ").trim() || "no reason given", steps: [] };
  const room = columns - INDENT.length;
  if (room < 8) return [];
  const amber = (t: string): PaneSegment => ({ text: fitText(t, room), color: c.warn });
  return [
    [INDENT, amber(`${FORECAST_TEXT.switchBlocked}${said.why}`)],
    ...said.steps.map((t): PaneLine => [INDENT, amber(t)]),
  ];
}

/** The loading spinner's frames. */
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
/** How far the loading lanes' light moves per frame. */
const SWEEP_STEP = 2;

/**
 * The panel while its first forecast is on its way: a spinner (in each account's colour in turn)
 * and `step`, the refresh's real step, on the first line; then a skeleton of the screen: one lane
 * per account under its chip and name, a light sweeping across it in its own colour over a faint
 * track of that colour (each lane a little ahead of the one above), and the ACCOUNT rows with
 * their window cells as shimmering placeholders. `frame` moves the spinner and the light; nothing
 * else changes, and no number is invented. Narrower than COMPACT_COLUMNS, the spinner line alone.
 * Every line fits `columns`.
 */
export function loadingLines(o: {
  accounts: readonly { number: number; label: string }[];
  frame: number;
  columns: number;
  c: AllowanceColors;
  step: string;
}): PaneLine[] {
  const { accounts, frame, columns, c } = o;
  const f = Math.max(0, Math.floor(frame));
  const spinHue =
    accounts.length > 0
      ? profileColor(accounts[Math.floor(f / 4) % accounts.length]!.number, c)
      : c.text;
  const status: PaneLine = [
    INDENT,
    strong(SPINNER[f % SPINNER.length]!, spinHue),
    " ",
    dim(fitText(o.step, Math.max(1, columns - INDENT.length - 2)), c),
  ];
  const barCells = columns - LABEL_CELLS - 1;
  if (columns < COMPACT_COLUMNS || barCells < SWEEP_CELLS * 2 || accounts.length === 0)
    return [status];

  const name = (n: number, label: string): PaneLine => {
    const chip = profileChip(n, c);
    const room = LABEL_CELLS - cells([chip]) - 2;
    return padTo(
      [
        chip,
        " ",
        ...(room >= 2 ? [{ text: fitText(label, room), color: profileNameColor(n, c) }] : []),
      ],
      LABEL_CELLS
    );
  };
  const lane = (n: number, i: number): PaneLine => {
    const hue = profileColor(n, c);
    const track = tint(hue, c, 0.82);
    const head = sweepHead(f * SWEEP_STEP + i * 7, barCells);
    const out: PaneSegment[] = [];
    for (let x = 0; x < barCells; x++) {
      const k = sweepTintAt(head, x);
      const seg: PaneSegment =
        k === 0
          ? { text: "━", color: hue, bold: true }
          : k !== null
            ? { text: "━", color: tint(hue, c, k) }
            : { text: "─", color: track };
      const last = out[out.length - 1];
      if (last && last.color === seg.color && last.bold === seg.bold) last.text += seg.text;
      else out.push(seg);
    }
    return [...name(n, accounts[i]!.label), " ", ...out];
  };
  const placeholder = (i: number, k: number): PaneSegment[] => {
    const lit = (f + i * 2 + k * 5) % (METER_CELLS * 2);
    return Array.from({ length: METER_CELLS }, (_, x) =>
      x === lit || x === lit - 1
        ? { text: "▒", color: tint(c.text, c, 0.55) }
        : { text: "░", color: c.track }
    );
  };
  const gap = (n: number) => " ".repeat(n);
  return [
    status,
    [],
    ...accounts.map((a, i) => lane(a.number, i)),
    [],
    [
      ...padTo([heading(FORECAST_TEXT.accountsHead, c)], LABEL_CELLS),
      ...padTo([heading(FORECAST_TEXT.left5h, c)], METER_CELLS + 4),
      heading(FORECAST_TEXT.left7d, c),
    ],
    ...accounts.map(
      (a, i): PaneLine => [
        ...name(a.number, a.label),
        ...placeholder(i, 0),
        gap(4),
        ...placeholder(i, 1),
      ]
    ),
  ];
}

/** The panel's sections in order, each with the keys it owns, and the account key. */
function panelBlocks(input: ForecastInput): {
  blocks: { name: PanelSection; lines: PaneLine[] }[];
  accountKey: PaneLine[];
} {
  const { now, columns, c } = input;
  const view = drawnView(input.view, now);
  const header: PaneLine[] = [
    ...switchBlockedLines(view, c, columns),
    ...gapLines(view, now, c, columns),
    ...heldForecastLines(view, now, c, columns),
    ...(input.pending === true ? [[INDENT, dim(FORECAST_TEXT.pending, c)]] : []),
    ...(input.switcherLine === false ? [] : switcherLines(view, c, columns)),
  ];
  const compact = columns < COMPACT_COLUMNS;
  const left = leftNowLayout(
    view,
    now,
    c,
    columns,
    compact ? LEFT_METERS : 0,
    input.accountColumns
  );
  // The account in use's ACCOUNT row carries the same light as its lane, in the same cells.
  const light = activeLight(view, now, columns, c, input.spend);
  const lit = light === null ? -1 : view.accounts.findIndex((a) => a.number === light.account);
  if (left !== null && light !== null && lit >= 0 && left.lines[lit + 1] !== undefined)
    left.lines[lit + 1] = lightLine(left.lines[lit + 1]!, light.head, light.color, c, {
      adopt: adoptMarks,
    });
  const sections: { name: PanelSection; lines: PaneLine[] }[] = (
    compact
      ? [
          { name: "header" as const, lines: header },
          {
            name: "card" as const,
            lines: switchCardLines(view, now, columns, c, { autoSwitchOff: input.autoSwitchOff }),
          },
          { name: "next" as const, lines: nextLines(view, now, c, columns) },
          { name: "left" as const, lines: left?.lines ?? [] },
        ]
      : [
          { name: "header" as const, lines: header },
          {
            name: "card" as const,
            lines: switchCardLines(view, now, columns, c, { autoSwitchOff: input.autoSwitchOff }),
          },
          {
            name: "relay" as const,
            lines: input.relay === false ? [] : relayLines(view, now, columns, c, input.spend),
          },
          { name: "next" as const, lines: nextLines(view, now, c, columns) },
          { name: "speed" as const, lines: speedLines(view, now, columns, c) },
          { name: "left" as const, lines: left?.lines ?? [] },
        ]
  ).filter((s) => s.lines.length > 0);
  const keys = keysBySection(sections);
  const accountKey = input.accountKey === false ? [] : profileKeyLines(view, c, columns);
  // Each section's legend sits under it, one blank line below what it explains.
  const blocks = sections.map((s, i) => {
    const legend = legendLines(keys[i]!, c, columns);
    return { name: s.name, lines: legend.length > 0 ? [...s.lines, [], ...legend] : s.lines };
  });
  return { blocks, accountKey };
}

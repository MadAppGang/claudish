/** @jsxImportSource @opentui/react */
/**
 * The auto-switch screen of `claudish switch claude`: the allowance panel for
 * the Claude pool (`forecastLines`, the panel the Claude Code mod shows),
 * refreshed while it is open, under the selector's dialog title. It draws no
 * layout of its own: the panel's lines, the selector's cursor on LEFT NOW's
 * account rows, a notice line and the key hints.
 *
 * - Colours: the panel's lines are drawn with `tokens.allowance`, read at
 *   render time (`ALLOWANCE_LIGHT` on a light theme, else `ALLOWANCE_DARK`).
 * - `↑`/`↓` move the selected account. With LEFT NOW drawn, its row carries
 *   `▶`; without it the prompts name the account.
 * - `t` asks the default threshold, `s` the selected account's usage
 *   threshold, on the notice line: the 5 hours percent, then the 7 days'. Whatever is
 *   typed is checked on Enter: a whole number from 1 to 100 sets the window,
 *   an empty answer clears it, and anything else (`0`, `101`, `47.5`, a word)
 *   ends the question with {@link SWITCH_AT_REFUSAL} and nothing changes.
 *   `esc` ends the question with nothing changed.
 * - `⏎` returns `{ kind: "use" }` for the selected account: Claude Code's
 *   login moves to it now, and the screen opens again. On the account in use
 *   it does nothing, and its hint is not shown.
 * - `l`, offered while the selected account needs a login, returns `{ kind: "login" }` with its id;
 *   `g`, offered while more than one account does, returns `{ kind: "login-all" }`. The logins run
 *   with the screen closed, and the screen opens again.
 * - `a`, offered with `add`, returns `{ kind: "add" }`: a login to another
 *   account runs in its dialog, and the screen opens again.
 * - `f` returns `{ kind: "stop" }` while automatic switching is on (hint
 *   `stop`), `{ kind: "start" }` while it is not (`start`);
 *   the screen opens again with the new setting, so only `esc` or `q` (`{ kind: "back" }`)
 *   goes back to the selector. Ctrl+C returns `{ kind: "cancel" }`. Each waits for
 *   the refresh in flight (`Finishing the automatic switch…` while a switch runs).
 * - `u` asks for a fresh forecast. The panel otherwise draws the latest one stored
 *   (the switcher builds it every five minutes, `background-forecast.ts`); the title
 *   says how old it is (` · forecast 3m ago`, ` · forecast updating…` until the fresh one lands).
 * - The panel's tabs ({@link tabBar}): the forecast (one tab, or one per page when the terminal is
 *   too short for it whole), then the switch history (`historyLines`). `tab` / `shift+tab` and
 *   the digit keys move between them; `h` opens the history. The history shows the last 7 days,
 *   `d` 14 and back; `esc` or `q` there returns to the forecast, never out of the screen.
 * - While automatic switching is off and nothing else is to be said, the notice
 *   line says no account is switched on its own ({@link FOLLOW_OFF_NOTICE}).
 * - `c` copies what the screen shows as plain text ({@link screenText}: the title, the panel's
 *   lines with the cursor, the fields, the notice and the hints, built from the lines drawn,
 *   never read back from the terminal) through the selector's clipboard writer; the notice line
 *   says `copied N lines` (or why not) for {@link NOTICE_MS}, or until the next key.
 * - A failed action's line (`noticeFailed`, or a `pending` one not done) is whole, in the error
 *   colour, above an event or a failed refresh, and stays until the next key.
 * - Nothing here writes to a stream; the renderer owns the terminal.
 */

import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type {
  AutoSwitchAccount,
  AutoSwitchChoice,
  AutoSwitchFrame,
  AutoSwitchFrameResult,
  LiveFollowState,
  PendingSwitch,
  ScreenSwitchOutcome,
  SwitchAtAnswer,
} from "../accounts-cli/backend.js";
import { SPEND_FRAME_MS, isSpending } from "../allowance-panel/active-sweep.js";
import { type AllowanceColors, badgeInk } from "../allowance-panel/colors.js";
import {
  type AccountColumn,
  FORECAST_TEXT,
  type ForecastPage,
  forecastLines,
  forecastPages,
  leftNowLines,
  loadingLines,
} from "../allowance-panel/forecast.js";
import { type HistoryDays, type HistoryView, historyLines } from "../allowance-panel/history.js";
import { type PaneLine, lineCells, linesText } from "../allowance-panel/lines.js";
import { drawnView } from "../allowance-panel/usage-read.js";
import type { AllowanceView } from "../allowance-panel/view.js";
import { SWITCH_AT_REFUSAL } from "../auth/accounts/types.js";
import { displayWidth, truncate } from "../tui/viz/text.js";
import { tokens } from "../tui/viz/tokens.js";
import {
  FOLLOW_STOPPED_NOTICE,
  LIVE_SETTLING_NOTICE,
  NOTICE_MS,
  accountCount,
  followStatus,
  logoFor,
  usageNotRefreshed,
} from "./AccountPicker.js";
import { AllowancePanelView } from "./AllowancePanelView.js";
import { AlertBanner, alertLayout } from "./alert-banner.js";
import {
  Centred,
  DIALOG_FRAME_COLUMNS,
  Dialog,
  type Hint,
  Hints,
  LIST_GUTTER,
  Rule,
  TextRow,
  composeTitle,
  dialogCap,
  hintsWidth,
} from "./chrome.js";
import { writeClipboard } from "./clipboard.js";
import { FailedNotice, cutNoticeLines, failedNoticeLines } from "./failed-notice.js";
import { type FieldSpec, field, layoutFields } from "./field-layout.js";
import { FieldRows, cutFieldLine, fieldLines } from "./field-lines.js";
import { type LiveSource, startLiveRefresh } from "./live-refresh.js";
import { Wordmark } from "./wordmark.js";

export { SWITCH_AT_REFUSAL };
export type {
  AutoSwitchAccount,
  AutoSwitchChoice,
  AutoSwitchFrame,
  AutoSwitchFrameResult,
  SwitchAtAnswer,
} from "../accounts-cli/backend.js";

/**
 * The tab strip: each tab ` 1 overview ` on a fill of its own, the one shown in the page colour on
 * the text colour and bold, the others on the meter track's colour, dim where that reads there, else
 * in the text colour (badgeInk); then `tab next` dim. The keys live here and not in the hint row,
 * which is already as wide as the dialog.
 */
export function tabBar(titles: readonly string[], current: number, c: AllowanceColors): PaneLine {
  const line: PaneLine = [];
  titles.forEach((title, i) => {
    if (i > 0) line.push(" ");
    const said = ` ${i + 1} ${title} `;
    line.push(
      i === current
        ? { text: said, color: c.page, backgroundColor: c.text, bold: true }
        : { text: said, color: badgeInk(c.track, c, c.dim), backgroundColor: c.track }
    );
  });
  line.push("   ", { text: "tab", color: c.text, bold: true }, { text: " next", color: c.dim });
  return line;
}

/** The history's tab title, after the forecast's tabs. */
export const HISTORY_TAB = "history";

/** The forecast's one tab when it is drawn whole. */
export const FORECAST_TAB = "forecast";

/**
 * A page within `rows`: whole where it fits, else its short form (the overview's one-line NEXT
 * SWITCH) where that fits, else cut at its bottom, never ending on blank rows.
 */
export function pageLines(page: ForecastPage | undefined, rows: number): PaneLine[] {
  if (!page) return [];
  if (page.lines.length <= rows) return page.lines;
  if (page.short && page.short.length <= rows) return page.short;
  const cut = (page.short ?? page.lines).slice(0, rows);
  while (cut.length > 0 && cut[cut.length - 1]!.length === 0) cut.pop();
  return cut;
}

/** The account's own name, or "" when it has none or the name is its email. */
function aliasOf(a: AutoSwitchAccount): string {
  return a.alias !== undefined && a.alias.toLowerCase() !== (a.email ?? "").toLowerCase()
    ? a.alias
    : "";
}

/**
 * The ACCOUNT table's fields about the accounts ({@link layoutFields}), in column order after the
 * name and state: EMAIL, NAME (the account's own name, as the selector heads it; a dim `–` where
 * it has none), ORGANIZATION (dim), PLAN. Too wide, PLAN goes first, then ORGANIZATION, NAME, and
 * EMAIL last: the name column shows an account's own name when it has one, so its email is
 * otherwise not on screen. A field that is not a column is in the block under the table.
 */
export const AUTO_SWITCH_FIELDS: readonly FieldSpec<AutoSwitchAccount>[] = [
  field("EMAIL", (a: AutoSwitchAccount) => a.email ?? "", { dropOrder: 3 }),
  field("NAME", aliasOf, { dropOrder: 2, dim: true, blank: "–" }),
  field("ORGANIZATION", (a: AutoSwitchAccount) => a.orgName ?? "", { dropOrder: 1, dim: true }),
  field("PLAN", (a: AutoSwitchAccount) => a.plan ?? "", { dropOrder: 0 }),
];

/** Fields as the panel's account columns: each one's heading, every account's value, its style. */
function accountColumnsFor(
  fields: readonly FieldSpec<AutoSwitchAccount>[],
  accounts: readonly AutoSwitchAccount[]
): AccountColumn[] {
  return fields.map((f) => ({
    head: f.key,
    cells: accounts.map((a) => f.value(a)),
    dim: f.dim,
    ...(f.blank === undefined ? {} : { blank: f.blank }),
  }));
}

/** The fewest rows a page keeps while the selected account's fields take rows from it. */
const MIN_PAGE_ROWS = 3;

/**
 * The selected account's fields as `[label, value]`, as the field block lists them: each field's
 * label (`columnLabel` of its heading: `Email`, `Name`, `Organization`, `Plan`) and the account's
 * value; `fieldLines` leaves an empty one out.
 */
export function selectedFields(
  a: AutoSwitchAccount,
  fields: readonly FieldSpec<AutoSwitchAccount>[] = AUTO_SWITCH_FIELDS
): [label: string, value: string][] {
  return fields.map((f) => [f.label, f.value(a)]);
}

/**
 * The key hints, in order; `f` names what it does in the current state. `⏎` is left out while the
 * selected account is the one in use (`inUse`); `a` is offered with `add`, `l` with `login` and `g`
 * with `loginAll`.
 */
export function autoSwitchHints(
  follow: LiveFollowState | undefined,
  pinned = false,
  history = false,
  o: { inUse?: boolean; add?: boolean; login?: boolean; loginAll?: boolean } = {}
) {
  return [
    { key: "↑↓", label: "account" },
    ...(o.login === true ? [{ key: "l", label: "log in" }] : []),
    ...(o.loginAll === true ? [{ key: "g", label: "log in all" }] : []),
    ...(o.inUse === true ? [] : [{ key: "⏎", label: "use" }]),
    ...(o.add === true ? [{ key: "a", label: "add" }] : []),
    { key: "s", label: "threshold" },
    { key: "t", label: "default threshold" },
    { key: "f", label: follow === "on" ? "stop" : "start" },
    { key: "esc", label: "back" },
    // Last: a narrow footer cuts these first, never esc.
    ...(history ? [{ key: "h", label: "history" }] : []),
    { key: "u", label: "forecast" },
    { key: "[ ]", label: "priority" },
    ...(pinned ? [{ key: "r", label: "measured order" }] : []),
    { key: "c", label: "copy" },
  ];
}

/** The key hints of the history view: the other span, back to the forecast, and the copy. */
export function historyHints(days: HistoryDays) {
  return [
    { key: "d", label: days === 7 ? "14 days" : "7 days" },
    { key: "esc", label: "forecast" },
    { key: "c", label: "copy" },
  ];
}

/** The notice after `c` put the screen on the clipboard. */
export function copiedNotice(lines: number): string {
  return `copied ${lines} ${lines === 1 ? "line" : "lines"}`;
}

/** The notice when the clipboard did not take the copy (the selector's words). */
export const COPY_REFUSED = "Could not copy: the terminal did not take the clipboard write.";

/** What the screen shows, as the rows `c` copies; each part as it is drawn. */
export interface ScreenTextInput {
  /** The dialog's title row: the title and its status. */
  title: string;
  status: string;
  /** The dialog's width, which decides how the title row spaces them. */
  width: number;
  /** The panel's lines as drawn (the page shown, when paged). */
  lines: readonly PaneLine[];
  /** The panel line that carries the cursor. */
  marked?: number;
  /** The selected account's field lines shown under the panel. */
  fields: readonly (readonly { text: string }[])[];
  /** The notice line, or the question while one is asked. */
  notice: string;
  hints: readonly Hint[];
}

/**
 * The screen as plain text, one line per drawn row and no colour: the title row, the panel's
 * lines with the cursor's `▶ ` in their gutter, the fields, the notice and the key hints; a
 * notice that is empty is left out, and every line's trailing spaces are trimmed.
 */
export function screenText(o: ScreenTextInput): string {
  const rows: (readonly (string | { text: string })[])[] = [
    [composeTitle(o.title, o.status, o.width).trim()],
    ...o.lines.map((line, i) => [i === o.marked ? "▶ " : "  ", ...line]),
    ...o.fields.map((line) => ["  ", ...line]),
    ...(o.notice.trim() === "" ? [] : [["  ", o.notice]]),
    [o.hints.map((h) => `${h.key} ${h.label}`).join("  ")],
  ];
  return linesText(rows);
}

/** While the history is read from the usage store. */
export const HISTORY_LOADING = "Reading the switch history…";
/** With no usage store to read it from. */
export const HISTORY_UNAVAILABLE = "No switch history: the usage store could not be read.";

/** The key hints while automatic switching is on. */
export const AUTO_SWITCH_HINTS = autoSwitchHints("on");

/** The notice line while automatic switching is off: the panel's next switch will not happen by itself. */
export const FOLLOW_OFF_NOTICE = "Auto-switch is off: no account is switched automatically.";

/** The notice when the panel could not be drawn. */
export function panelNotDrawn(reason: string): string {
  return `Forecast not drawn: ${reason}`;
}

/** Who a switch-at question is about: all accounts, or one account by its label. */
export type SwitchAtTarget = { scope: "all" } | { scope: "account"; id: string; label: string };

/** The question for one window: `Default threshold, 5 hours %:`, `Usage threshold for <label>, 7 days %:`. */
export function switchAtPrompt(target: SwitchAtTarget, window: "5h" | "7d"): string {
  const who = target.scope === "all" ? "Default threshold" : `Usage threshold for ${target.label}`;
  return `${who}, ${window === "5h" ? "5 hours" : "7 days"} %:`;
}

/** The longest answer kept while typing: enough to show what was typed before it is refused. */
const ANSWER_MAX_CHARS = 16;

/** One answer: empty clears (`null`), 1-100 sets; anything else is refused (`undefined`). */
export function switchAtAnswer(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (!/^\d{1,3}$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= 1 && value <= 100 ? value : undefined;
}

/** The screen's status after the title: the account count and automatic switching. */
export function autoSwitchStatus(accounts: number, follow: LiveFollowState | undefined): string {
  return `${accountCount(accounts)}${accounts >= 2 ? followStatus(follow) : ""}`;
}

/** The index of the account list's header (LEFT NOW's, `ACCOUNT …`) among `lines`, or -1 when it is not drawn. */
export function leftNowHeaderAt(lines: readonly PaneLine[]): number {
  return lines.findIndex((line) => {
    const first = line[0];
    const text = typeof first === "string" ? first : first?.text;
    return text?.startsWith(FORECAST_TEXT.accountsHead) === true;
  });
}

export interface AutoSwitchScreenProps {
  title: string;
  live: LiveSource<AutoSwitchFrameResult> & {
    /** The switch history over the last `days` days on the panel's numbering; null without one. */
    history?(days: HistoryDays): Promise<HistoryView | null>;
  };
  /** The accounts before the first refresh. */
  accounts?: readonly AutoSwitchAccount[];
  /** Automatic switching when the screen opens. */
  follow?: LiveFollowState;
  /** A line shown when the screen opens: the result of the last change. */
  notice?: string;
  /** `notice` is a failure: drawn whole in the error colour until the next key. */
  noticeFailed?: boolean;
  /** The account the cursor starts on. */
  focusId?: string;
  /** The panel's clock; `Date.now` by default. */
  now?: () => number;
  /** A request asked of the session that switches; the screen shows its answer when it comes. */
  pending?: PendingSwitch;
  /** The account fields, as columns where they fit, else in the block; AUTO_SWITCH_FIELDS by default. */
  tableFields?: readonly FieldSpec<AutoSwitchAccount>[];
  /** How often the screen redraws between refreshes: the freshness mark and the countdowns (tests shorten it). */
  tickMs?: number;
  /** The loading animation's frame time, while the first forecast is on its way (tests shorten it). */
  frameMs?: number;
  /** The active sweep's frame time, while the account in use spends tokens (tests shorten it). */
  spendFrameMs?: number;
  /** How often the answer is read, and how long the screen waits for it (tests shorten both). */
  pollMs?: number;
  waitMs?: number;
  /** How often a switch committed between refreshes is looked for (tests shorten it). */
  switchPollMs?: number;
  /** Puts text on the clipboard; false when it did not take it. The selector's writer by default. */
  copy?: (text: string) => boolean;
  /** How long the copy's notice stays, in milliseconds; {@link NOTICE_MS} by default. */
  noticeMs?: number;
  /** Offers the `a` key, which returns `{ kind: "add" }`. */
  add?: boolean;
  /** How many accounts need a login, before the first refresh: more than one offers the `g` key. */
  loginsNeeded?: number;
  onDone: (choice: AutoSwitchChoice) => void;
}

/** How often the screen redraws between refreshes, so its clocks visibly move. */
export const SCREEN_TICK_MS = 1_000;

/** The loading animation's frame time: smooth, and no timer once the forecast is drawn. */
export const LOADING_FRAME_MS = 80;

/** The loading line when the refresh does not say which step it is at. */
export const LOADING_STEP = "Reading usage and building the forecast";

/**
 * After the title's status: how fresh the view is. ` · refreshing…` while a refresh is in flight,
 * else ` · updated 12s ago` from the last good one (`3m`, `1h` once past a minute, an hour); nothing
 * before the first.
 */
export function freshnessStatus(o: {
  refreshing: boolean;
  lastOkAt: number | null;
  now: number;
  /** The forecast shown is the early one, from the stored readings. */
  early?: boolean;
  /** When the forecast drawn was built: ` · forecast 3m ago` follows. */
  forecastAt?: number;
  /** A fresh forecast was asked for and has not landed: ` · forecast updating…` follows. */
  forecastUpdating?: boolean;
}): string {
  if (o.early === true) return " · last readings, refreshing…";
  const forecast =
    o.forecastUpdating === true
      ? " · forecast updating…"
      : o.forecastAt === undefined
        ? ""
        : ` · forecast ${agoText(o.now - o.forecastAt)} ago`;
  if (o.refreshing) return ` · refreshing…${forecast}`;
  if (o.lastOkAt === null) return forecast;
  return ` · updated ${agoText(o.now - o.lastOkAt)} ago${forecast}`;
}

/** `12s`, `3m`, `1h`: whole seconds under a minute, whole minutes under an hour. */
function agoText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
}

/** How often the screen looks for a switch committed between refreshes (a stat of the state). */
export const SWITCH_POLL_MS = 2_000;

/** How often a pending request's answer is read. */
export const PENDING_POLL_MS = 1_000;
/** How long the screen waits for it before saying the owner did not answer. */
export const PENDING_WAIT_MS = 120_000;

/**
 * The owner's answer to a request, as the notice says it: `<owner> switched to <name>.` (`turned
 * auto-switch on/off.`), `<owner> did not switch: <reason>`, `<owner> did not answer.`
 */
export function switchOutcomeText(
  p: Pick<PendingSwitch, "owner" | "kind" | "name">,
  o: ScreenSwitchOutcome | "timeout"
): string {
  if (o === "timeout" || o.outcome === "expired") return `${p.owner} did not answer.`;
  if (o.outcome === "done") {
    return p.kind === "use"
      ? `${p.owner} switched to ${p.name ?? "the account"}.`
      : `${p.owner} turned auto-switch ${p.kind === "follow-on" ? "on" : "off"}.`;
  }
  return `${p.owner} did not switch: ${o.reason ?? o.outcome}`;
}

/** The longest owner name the title's status shows before it is cut with `…`. */
const RUN_BY_MAX = 32;

/** After the title's status: who runs the switching for every session; nothing without an owner. */
export function switcherStatus(switcher: AllowanceView["switcher"] | undefined): string {
  if (!switcher) return "";
  return switcher.self
    ? " · run by this session"
    : ` · run by ${truncate(switcher.session, RUN_BY_MAX)}`;
}

interface Question {
  target: SwitchAtTarget;
  window: "5h" | "7d";
  /** The 5 hours answer, once given. */
  first?: number | null;
  draft: string;
}

export function AutoSwitchScreen({
  title,
  live,
  accounts: openingAccounts = [],
  follow: openingFollow,
  notice: openingNotice,
  noticeFailed = false,
  focusId,
  now = Date.now,
  pending,
  tableFields = AUTO_SWITCH_FIELDS,
  tickMs = SCREEN_TICK_MS,
  frameMs = LOADING_FRAME_MS,
  spendFrameMs = SPEND_FRAME_MS,
  pollMs = PENDING_POLL_MS,
  waitMs = PENDING_WAIT_MS,
  switchPollMs = SWITCH_POLL_MS,
  copy,
  noticeMs = NOTICE_MS,
  add = false,
  loginsNeeded: openingLoginsNeeded,
  onDone: done,
}: AutoSwitchScreenProps): ReactNode {
  const { width: termWidth, height: fullHeight } = useTerminalDimensions();
  const renderer = useRenderer();
  // The copy's notice; `seq` restarts its timer when the same text repeats.
  const [copied, setCopied] = useState<{ text: string; seq: number } | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), noticeMs);
    return () => clearTimeout(timer);
  }, [copied, noticeMs]);
  // The screen's text as last drawn, set at each render so a key reads what is on screen.
  const screenTextRef = useRef<() => string>(() => "");
  const copyScreen = () => {
    const text = screenTextRef.current();
    let ok = false;
    try {
      ok = copy ? copy(text) : writeClipboard(renderer, text);
    } catch {
      ok = false;
    }
    const n = text === "" ? 0 : text.split("\n").length;
    setCopied((p) => ({ text: ok ? copiedNotice(n) : COPY_REFUSED, seq: (p?.seq ?? 0) + 1 }));
  };
  const [frame, setFrame] = useState<AutoSwitchFrame | null>(null);
  // The banner's rows come off the terminal's: everything under it fits what is left.
  const banner = alertLayout(frame?.alert, termWidth, fullHeight);
  const termHeight = fullHeight - (banner?.rows ?? 0);
  const [failure, setFailure] = useState<string | null>(null);
  const [event, setEvent] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; failed: boolean } | null>(
    openingNotice === undefined ? null : { text: openingNotice, failed: noticeFailed }
  );
  // How fresh the view is, and a clock that redraws it every tickMs between refreshes: the title's
  // freshness mark and the panel's countdowns are computed from `now()` at each draw.
  const [refreshing, setRefreshing] = useState(false);
  const [lastOkAt, setLastOkAt] = useState<number | null>(null);
  // The forecast shown is the early one, from the stored readings, until the full refresh lands.
  const [early, setEarly] = useState(false);
  // When `u` asked for a fresh forecast; cleared once a frame drawn from a newer one lands.
  const [forecastAsked, setForecastAsked] = useState<number | null>(null);
  const forecastAskedRef = useRef<number | null>(null);
  const refreshNowRef = useRef<(() => void) | null>(null);
  // Refreshes asked at once for the fresh forecast after one landed without it; at most two.
  const forecastRetriesRef = useRef(0);
  // The history view (`h`): its span while open, and what was read for it.
  const [historyDays, setHistoryDays] = useState<HistoryDays | null>(null);
  const historyDaysRef = useRef<HistoryDays | null>(null);
  const [historyRead, setHistoryRead] = useState<HistoryView | null | "loading">("loading");
  const openHistory = (days: HistoryDays) => {
    historyDaysRef.current = days;
    setHistoryDays(days);
    setHistoryRead("loading");
    const read = live.history ? live.history(days) : Promise.resolve(null);
    void read
      .catch(() => null)
      .then((h) => {
        // A span changed or closed meanwhile keeps its own read.
        if (historyDaysRef.current === days) setHistoryRead(h);
      });
  };
  const closeHistory = () => {
    historyDaysRef.current = null;
    setHistoryDays(null);
  };
  const [, setTick] = useState(0);
  // The animation's frame: the loading skeleton until the first refresh lands, then the light
  // over the account in use's block while it spends tokens. Its timer runs only while one of
  // them moves.
  const [animationFrame, setAnimationFrame] = useState(0);
  // The refresh loop reads the clock through a ref, so it starts once per source.
  const nowRef = useRef(now);
  nowRef.current = now;
  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), tickMs);
    return () => clearInterval(timer);
  }, [tickMs]);

  // An action this session runs with the screen open: its line replaces the notice once it settles,
  // and the screen answers no key before that (`onDone` waits on it).
  const localRef = useRef<Promise<unknown> | null>(null);
  useEffect(() => {
    if (!pending?.local) return;
    let over = false;
    const settled = pending
      .outcome(pending.id)
      .then((answer) => {
        if (over || answer === null) return;
        setNotice({
          text: answer.notice ?? switchOutcomeText(pending, answer),
          failed: answer.outcome !== "done",
        });
      })
      .catch(() => {});
    localRef.current = settled;
    return () => {
      over = true;
    };
  }, [pending]);
  // A request asked of the session that switches: read its answer until it comes or the wait ends.
  // Keys stay usable meanwhile; the answer replaces the notice whenever it arrives.
  useEffect(() => {
    if (!pending || pending.local) return;
    let over = false;
    const started = Date.now();
    const poll = setInterval(() => {
      if (over) return;
      if (Date.now() - started >= waitMs) {
        over = true;
        clearInterval(poll);
        setNotice({ text: switchOutcomeText(pending, "timeout"), failed: true });
        return;
      }
      void pending
        .outcome(pending.id)
        .then((answer) => {
          if (over || answer === null) return;
          over = true;
          clearInterval(poll);
          setNotice({
            text: switchOutcomeText(pending, answer),
            failed: answer.outcome !== "done",
          });
        })
        .catch(() => {});
    }, pollMs);
    return () => {
      over = true;
      clearInterval(poll);
    };
  }, [pending, pollMs, waitMs]);
  // The question and the cursor are also kept in refs that each key updates at
  // once: keys that arrive in one read (`75⏎` pasted or typed fast) reach the
  // handler before React draws again, and must see each other's changes.
  const [question, setQuestionState] = useState<Question | null>(null);
  const questionRef = useRef<Question | null>(null);
  const setQuestion = (next: Question | null) => {
    questionRef.current = next;
    setQuestionState(next);
  };
  const [settling, setSettling] = useState<string | null>(null);
  const settlingRef = useRef(false);
  const accounts = frame ? frame.accounts : openingAccounts;
  // Loading: the first refresh has not landed. Spending: the forecast is drawn and its short rate
  // is above zero, so the light sweeps the account in use's block. Idle, the block stands still
  // and no timer runs.
  const loading = frame === null && failure === null;
  const spending =
    !loading &&
    historyDays === null &&
    isSpending(frame?.view ? drawnView(frame.view, now()).rate.short : null);
  const animating = loading || spending;
  const animationMs = loading ? frameMs : spendFrameMs;
  useEffect(() => {
    if (!animating) return;
    const timer = setInterval(() => setAnimationFrame((f) => f + 1), animationMs);
    return () => clearInterval(timer);
  }, [animating, animationMs]);
  const follow = frame ? frame.follow : openingFollow;
  const loginAll = ((frame ? frame.loginsNeeded : openingLoginsNeeded) ?? 0) > 1;
  const [cursor, setCursor] = useState(() =>
    Math.max(
      0,
      openingAccounts.findIndex((a) => a.id === focusId)
    )
  );
  const cursorRef = useRef(cursor);
  // The forecast's page shown while the panel does not fit the terminal's height. The last render's
  // tabs: how many, which one is shown, and the history's place (-1 without one), so a key can move
  // between them.
  const [page, setPage] = useState(0);
  const tabsRef = useRef({ count: 0, shown: 0, history: -1 });
  const moveCursor = (next: number) => {
    cursorRef.current = next;
    setCursor(next);
  };
  const cursorIdRef = useRef<string | undefined>(focusId ?? openingAccounts[0]?.id);
  cursorIdRef.current = accounts[cursor]?.id ?? cursorIdRef.current;
  // The panel lists the accounts in the screen's order, so its row `i` is account `i`.
  const inUseAt = (i: number) => frame?.view?.accounts[i]?.active === true;

  const onDone = (choice: AutoSwitchChoice) => {
    if (settlingRef.current) return;
    settlingRef.current = true;
    if (live.switching?.()) setSettling(LIVE_SETTLING_NOTICE);
    // An action run here ends first: no second one starts while it runs.
    const settle = Promise.all([
      live.settle ? live.settle() : Promise.resolve(),
      localRef.current ?? Promise.resolve(),
    ]);
    void settle.then(
      () => done(choice),
      () => done(choice)
    );
  };

  useEffect(() => {
    const handle = startLiveRefresh(
      live,
      (result) => {
        if (result.kind === "frame" && result.frame.early === true) {
          // Drawn at once, never counted as a refresh: the full one is asked for next.
          setFrame(result.frame);
          setEarly(true);
          return;
        }
        setRefreshing(false);
        setEarly(false);
        if (result.kind === "failed") {
          setFailure(usageNotRefreshed(result.reason));
          return;
        }
        if (result.kind !== "frame") return;
        const next = result.frame;
        const asked = forecastAskedRef.current;
        if (asked !== null && (next.forecastAt ?? 0) >= asked) {
          forecastAskedRef.current = null;
          setForecastAsked(null);
        }
        setFrame(next);
        setFailure(null);
        setLastOkAt(nowRef.current());
        if (next.event) setEvent(next.event);
        const at = Math.max(
          0,
          next.accounts.findIndex((a) => a.id === cursorIdRef.current)
        );
        cursorRef.current = at;
        setCursor(at);
      },
      {
        onStart: () => setRefreshing(true),
        // An early frame, one drawn right after a switch (its fresh forecast comes next), or one
        // drawn before the fresh forecast `u` asked for: the next at once.
        again: (r) =>
          r.kind === "frame" &&
          (r.frame.early === true ||
            r.frame.forecastWanted === true ||
            (forecastAskedRef.current !== null &&
              r.frame.panelFailure === undefined &&
              r.frame.view !== null &&
              (r.frame.forecastAt ?? 0) < forecastAskedRef.current &&
              forecastRetriesRef.current++ < 2)),
      }
    );
    refreshNowRef.current = handle.now;
    // A switch committed elsewhere between refreshes (another session's follow): refresh at once.
    const watch = live.switchSeen
      ? setInterval(() => {
          void live
            .switchSeen?.()
            .then((seen) => {
              if (seen) refreshNowRef.current?.();
            })
            .catch(() => {});
        }, switchPollMs)
      : null;
    return () => {
      if (watch) clearInterval(watch);
      refreshNowRef.current = null;
      handle();
    };
  }, [live, switchPollMs]);

  const plain = (key: { ctrl?: boolean; meta?: boolean; shift?: boolean }) =>
    !key.ctrl && !key.meta && !key.shift;

  useKeyboard((key) => {
    const name = key.name;
    if (settlingRef.current) return;
    if (key.ctrl && name === "c") {
      onDone({ kind: "cancel" });
      return;
    }
    const question = questionRef.current;
    if (question) {
      if (name === "escape") {
        setQuestion(null);
        return;
      }
      if (name === "return" || name === "enter") {
        const value = switchAtAnswer(question.draft);
        if (value === undefined) {
          setQuestion(null);
          setNotice({ text: SWITCH_AT_REFUSAL, failed: false });
          return;
        }
        if (question.window === "5h") {
          setQuestion({ ...question, window: "7d", first: value, draft: "" });
          return;
        }
        const change: SwitchAtAnswer = { "5h": question.first ?? null, "7d": value };
        setQuestion(null);
        const target = question.target;
        onDone(
          target.scope === "all"
            ? { kind: "switch-at", scope: "all", change }
            : { kind: "switch-at", scope: "account", id: target.id, change }
        );
        return;
      }
      if (name === "backspace") {
        setQuestion({ ...question, draft: question.draft.slice(0, -1) });
        return;
      }
      // Every printable character is taken and the answer is checked on Enter,
      // so `47.5` or a word is refused instead of being read as something else.
      const raw = key.raw;
      if (raw !== undefined && /^[\x20-\x7e]+$/.test(raw) && !key.ctrl && !key.meta) {
        setQuestion({
          ...question,
          draft: (question.draft + raw).slice(0, ANSWER_MAX_CHARS),
        });
      }
      return;
    }
    // Any key clears a failure, the copy and the tab keys included, which keep other notices.
    setNotice((n) => (n?.failed ? null : n));
    if (name === "c" && plain(key)) {
      copyScreen();
      return;
    }
    setCopied(null);
    const tabs = tabsRef.current;
    if (tabs.count > 1) {
      const n = Number(name);
      const to =
        name === "tab"
          ? (tabs.shown + (key.shift ? tabs.count - 1 : 1)) % tabs.count
          : /^[1-9]$/.test(name) && n <= tabs.count && plain(key)
            ? n - 1
            : null;
      if (to !== null) {
        if (to === tabs.history) {
          if (historyDaysRef.current === null) openHistory(7);
        } else {
          if (historyDaysRef.current !== null) closeHistory();
          setPage(to);
        }
        return;
      }
    }
    if (historyDaysRef.current !== null) {
      if (name === "escape" || (name === "q" && plain(key))) closeHistory();
      else if (name === "d" && plain(key)) openHistory(historyDaysRef.current === 7 ? 14 : 7);
      return;
    }
    setNotice(null);
    setEvent(null);
    if (name === "escape" || (name === "q" && plain(key))) {
      onDone({ kind: "back" });
      return;
    }
    if (name === "f" && plain(key)) {
      onDone(follow === "on" ? { kind: "stop" } : { kind: "start" });
      return;
    }
    // The priority order is the order shown: `[` / `]` move the selected account one place.
    const ch = key.raw ?? name;
    if ((ch === "[" || ch === "]") && !key.ctrl && !key.meta) {
      const at = cursorRef.current;
      const to = ch === "[" ? at - 1 : at + 1;
      if (to < 0 || to >= accounts.length) return;
      const order = accounts.map((a) => a.id);
      const moved = order[at]!;
      order[at] = order[to]!;
      order[to] = moved;
      onDone({ kind: "priority", order, focus: moved });
      return;
    }
    if (name === "h" && plain(key) && live.history) {
      openHistory(7);
      return;
    }
    if (name === "u" && plain(key)) {
      // A fresh forecast: built by the next refresh, which starts now unless one runs.
      if (!live.freshForecast || !frame?.view) return;
      forecastRetriesRef.current = 0;
      const at = nowRef.current();
      forecastAskedRef.current = at;
      setForecastAsked(at);
      live.freshForecast?.();
      refreshNowRef.current?.();
      return;
    }
    if (name === "r" && plain(key) && frame?.view?.priorityPinned === true) {
      onDone({ kind: "priority", order: null });
      return;
    }
    if (name === "return" || name === "enter") {
      const account = accounts[cursorRef.current];
      if (account && !inUseAt(cursorRef.current)) onDone({ kind: "use", id: account.id });
      return;
    }
    if (name === "a" && plain(key) && add) {
      onDone({ kind: "add" });
      return;
    }
    if (name === "l" && plain(key)) {
      const account = accounts[cursorRef.current];
      if (account?.needsLogin) onDone({ kind: "login", id: account.id });
      return;
    }
    if (name === "g" && plain(key)) {
      if (loginAll) onDone({ kind: "login-all" });
      return;
    }
    if (name === "t" && plain(key)) {
      setQuestion({ target: { scope: "all" }, window: "5h", draft: "" });
      return;
    }
    if (name === "s" && plain(key)) {
      const account = accounts[cursorRef.current];
      if (!account) return;
      setQuestion({
        target: { scope: "account", id: account.id, label: account.label },
        window: "5h",
        draft: "",
      });
      return;
    }
    if (name === "up" || name === "down") {
      const c = cursorRef.current;
      moveCursor(
        Math.min(Math.max(0, accounts.length - 1), Math.max(0, c + (name === "up" ? -1 : 1)))
      );
    }
  });

  const term = Number.isFinite(termWidth) ? Math.max(1, Math.floor(termWidth)) : 80;
  const cap = dialogCap(term);
  const columns = Math.max(1, cap - DIALOG_FRAME_COLUMNS - LIST_GUTTER);
  const c = tokens.allowance;
  const view = frame?.view ?? null;
  // Each field is a column of the account list where it fits, as in the selector; the selected
  // account's fields under the list are the ones that are not.
  const layout = view
    ? layoutFields(
        tableFields,
        accounts,
        Math.max(0, ...leftNowLines(view, now(), c).map(lineCells)),
        columns
      )
    : { columns: [], below: [...tableFields] };
  const chosen = accounts[cursor];
  const fields = view && chosen ? fieldLines(selectedFields(chosen, layout.below)) : [];
  // LEFT NOW is the screen's account list: it names every account, so no separate account key.
  const panelInput = {
    now: now(),
    columns,
    c,
    accountKey: false,
    // The title says who runs the switching.
    switcherLine: false,
    // NEXT SWITCH then says so; its numbers still forecast when the account runs out.
    autoSwitchOff: follow === "off",
    accountColumns: accountColumnsFor(layout.columns, accounts),
    // The light over the account in use's block, on this screen only: the lines drawn for the
    // mod have none.
    spend: { frame: animationFrame },
  };
  const historyOpen = historyDays !== null;
  const withHistory = live.history !== undefined;
  const forecastWhole: PaneLine[] = view
    ? forecastLines({ view, ...panelInput })
    : loading
      ? loadingLines({
          accounts: accounts.map((a, i) => ({ number: i + 1, label: a.label })),
          frame: animationFrame,
          columns,
          c,
          step: live.progress?.() ?? LOADING_STEP,
        })
      : [[{ text: FORECAST_TEXT.pending, color: c.dim }]];
  const historyWhole: PaneLine[] =
    historyRead === "loading"
      ? [[{ text: HISTORY_LOADING, color: c.dim }]]
      : historyRead === null
        ? [[{ text: HISTORY_UNAVAILABLE, color: c.dim }]]
        : historyLines(historyRead, columns, c);
  // Border, the panel, the rule, the notice and the hints; the tab strip and its blank row over
  // the panel when there is more than one tab. Taller than the terminal, the forecast is drawn one
  // page at a time, each page a tab, LEFT NOW (the account list) under every page. The tabs do not
  // change while the history is shown.
  const stripRows = withHistory ? 2 : 0;
  const frameRows = 2 + 1 + 1;
  const failedWhole =
    settling === null && copied === null && question === null && notice?.failed
      ? failedNoticeLines(notice.text, columns)
      : null;
  const paged =
    view !== null &&
    frameRows + (failedWhole?.length ?? 1) + stripRows + forecastWhole.length > termHeight;
  const { pages, left } = paged
    ? forecastPages({ view, ...panelInput })
    : { pages: [] as ForecastPage[], left: [] as PaneLine[] };
  const forecastTabs = paged ? pages.map((p) => p.title) : [FORECAST_TAB];
  const tabTitles = withHistory ? [...forecastTabs, HISTORY_TAB] : forecastTabs;
  const shown = Math.min(page, forecastTabs.length - 1);
  const tabShown = historyOpen && withHistory ? forecastTabs.length : shown;
  tabsRef.current = {
    count: tabTitles.length,
    shown: tabShown,
    history: withHistory ? forecastTabs.length : -1,
  };
  const strip: PaneLine[] = tabTitles.length > 1 ? [tabBar(tabTitles, tabShown, c), []] : [];
  // A failed action's line takes the rows the tab strip and the account list under a page leave:
  // the page or the history gives way to it.
  const failedLines = failedWhole
    ? cutNoticeLines(
        failedWhole,
        termHeight - frameRows - strip.length - (historyOpen ? 0 : left.length)
      )
    : null;
  const chromeRows = frameRows + (failedLines?.length ?? 1);
  // A page taller than the rows left gives way at its bottom, and whole to a failed action's line;
  // the bar, LEFT NOW, the notice and the hints keep their rows.
  const keyRows = left.length > 0 ? left.length + 1 : 0;
  // The fields that fit, the first ones first, under a rule; none when not even one fits.
  // While paged the page gives way to them, down to MIN_PAGE_ROWS.
  const pageRoom = termHeight - chromeRows - 2 - keyRows;
  const fieldsShown = historyOpen
    ? 0
    : Math.max(
        0,
        Math.min(
          fields.length,
          paged
            ? pageRoom - MIN_PAGE_ROWS - 1
            : termHeight - chromeRows - stripRows - forecastWhole.length - 1
        )
      );
  const fieldBlock = fieldsShown > 0 ? fieldsShown + 1 : 0;
  const pageRows = Math.max(failedLines ? 0 : 1, pageRoom - fieldBlock);
  const pageShown = paged ? pageLines(pages[shown], pageRows) : [];
  const body: PaneLine[] = historyOpen
    ? [...strip, ...historyWhole]
    : paged
      ? [...strip, ...pageShown, ...(left.length > 0 && pageShown.length > 0 ? [[]] : []), ...left]
      : [...strip, ...forecastWhole];
  // Over a failed action's line the panel is cut at its bottom, so the hints stay on the screen.
  const lines = failedLines ? body.slice(0, Math.max(0, termHeight - chromeRows)) : body;
  const headerAt = view && !historyOpen ? leftNowHeaderAt(lines) : -1;
  const marked = headerAt >= 0 ? headerAt + 1 + cursor : undefined;
  const status = `${autoSwitchStatus(accounts.length, follow)}${switcherStatus(view?.switcher)}`;
  const hints =
    historyDays !== null
      ? historyHints(historyDays)
      : autoSwitchHints(follow, view?.priorityPinned === true, live.history !== undefined, {
          inUse: inUseAt(cursor),
          add,
          login: chosen?.needsLogin === true,
          loginAll,
        });
  // The dialog keeps the width of the whole forecast, so switching tabs does not narrow it.
  const widest = Math.max(
    0,
    ...forecastWhole.map(lineCells),
    ...lines.map(lineCells),
    ...fields.slice(0, fieldsShown).map((l) => l.reduce((n, s) => n + displayWidth(s.text), 0))
  );
  const width = Math.min(
    cap,
    Math.max(
      widest + LIST_GUTTER,
      ...(failedLines ?? []).map((line) => displayWidth(line) + LIST_GUTTER),
      (banner?.width ?? 0) - DIALOG_FRAME_COLUMNS,
      hintsWidth(hints),
      displayWidth(title) + displayWidth(status) + 8,
      36
    ) + DIALOG_FRAME_COLUMNS
  );
  // The freshness mark goes last and only where the title still fits with it: it is the first
  // thing the title drops.
  const fresh = freshnessStatus({
    refreshing,
    lastOkAt,
    now: now(),
    early,
    ...(frame?.forecastAt !== undefined ? { forecastAt: frame.forecastAt } : {}),
    forecastUpdating: forecastAsked !== null,
  });
  const titled =
    fresh !== "" &&
    displayWidth(title) + displayWidth(status) + displayWidth(fresh) + 8 <=
      width - DIALOG_FRAME_COLUMNS
      ? `${status}${fresh}`
      : status;
  const noticeText =
    settling ??
    copied?.text ??
    (notice?.failed ? notice.text : undefined) ??
    event ??
    failure ??
    (frame?.panelFailure ? panelNotDrawn(frame.panelFailure) : undefined) ??
    notice?.text ??
    (follow === "stopped" ? FOLLOW_STOPPED_NOTICE : undefined) ??
    (follow === "off" ? FOLLOW_OFF_NOTICE : undefined);
  const fieldsDrawn = fields.slice(0, fieldsShown).map((l) => cutFieldLine(l, columns));
  screenTextRef.current = () =>
    screenText({
      title,
      status: titled,
      width,
      lines,
      ...(marked === undefined ? {} : { marked }),
      fields: fieldsDrawn,
      notice: question
        ? `${switchAtPrompt(question.target, question.window)} ${question.draft}`
        : (noticeText ?? ""),
      hints,
    });
  const dialogRows = chromeRows + lines.length + fieldBlock;
  // The logo only where the terminal has rows to spare after the whole dialog; never while paged.
  const logo = paged ? null : logoFor(termWidth, termHeight, dialogRows);

  return (
    <Centred width={termWidth} height={fullHeight}>
      {logo ? <Wordmark compact={logo === "compact"} /> : null}
      <AlertBanner layout={banner} width={width} />
      <Dialog title={title} status={titled} width={width} marginLeft={0}>
        <AllowancePanelView
          lines={lines}
          c={c}
          gutter
          {...(marked === undefined ? {} : { marked })}
        />
        {fieldsShown > 0 ? (
          <>
            <Rule />
            <FieldRows lines={fieldsDrawn} />
          </>
        ) : null}
        <Rule />
        {question ? (
          // The prompt gives way to the answer: OpenTUI cuts the prompt, never what is typed.
          <box height={1} flexShrink={0} flexDirection="row" paddingLeft={2}>
            <text wrapMode="none" truncate flexShrink={1} fg={tokens.subtle}>
              {`${switchAtPrompt(question.target, question.window)} `}
            </text>
            <text wrapMode="none" flexShrink={0}>
              <span fg={tokens.text}>{question.draft}</span>
              <span fg={tokens.accent}>▍</span>
            </text>
          </box>
        ) : failedLines ? (
          <FailedNotice lines={failedLines} />
        ) : (
          <TextRow text={noticeText ?? ""} color={tokens.subtle} />
        )}
        <Hints hints={hints} />
      </Dialog>
    </Centred>
  );
}

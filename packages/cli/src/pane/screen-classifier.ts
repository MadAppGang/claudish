/**
 * What Claude Code's screen says (architecture §2.6), with every marker taken from a
 * verbatim capture of Claude Code 2.1.290 in a headless magmux pane
 * (`ai-docs/reports/mcp-magmux-panes/phase2-captures.md`, fixtures in
 * `test-fixtures/screens/`).
 *
 * The screen is never the turn oracle — the transcript is (D3). The screen decides boot
 * readiness, names the dialogs that block boot, recognises the choice dialogs a turn can
 * block on, and supplies the degraded-mode answer and error rows. Every rule below is a
 * CLOSED list: an unrecognised layout reads as "not a dialog" (stay RUNNING, an honest
 * unknown), never as `blocked` (R3-H1).
 */

import { locateBox } from "./box-locate.js";
import type { SpanRun } from "./contract.js";
import type { GateDialogKind } from "./input-gate.js";
import { type ScreenState, boxTopRow, isBoxRule } from "./screen-model.js";

export type NamedDialog = "onboarding" | "trust" | "bypass" | "api_key";

export type BootReading =
  | { kind: "repl" } // input box: rule / line starting "❯" / rule, nothing typed
  | { kind: "dialog"; name: NamedDialog; text: string }
  | { kind: "choice"; text: string } // unnamed blocking screen, no input box
  | { kind: "booting" };

/**
 * The named first-run dialogs. They only NAME a dialog; whether boot is blocked is
 * decided by "no input box". 2.1.290 draws all of them on the primary screen.
 */
export const NAMED_DIALOGS: ReadonlyArray<{ name: NamedDialog; marker: string }> = [
  { name: "onboarding", marker: "Choose the text style" },
  { name: "trust", marker: "Is this a project you created or one you trust" },
  // 2.1.333 asks this of an `--add-dir` directory not yet trusted ("Adding a new directory:");
  // magmux files it under `select`.
  { name: "trust", marker: "Is this a directory you created or one you trust" },
  { name: "bypass", marker: "running in Bypass Permissions mode" },
  // Not recaptured on 2.1.290 (needs a foreign route with ANTHROPIC_API_KEY set);
  // verbatim 2.1.287 text from research-scratch/run-empty-config5-claudish-foreign.txt.
  { name: "api_key", marker: "Detected a custom API key in your environment" },
];

export type ChoiceDialogKind = "permission" | "plan" | "question";

/**
 * The choice dialogs a RUNNING turn can block on (R3-H1's closed list). Each header is
 * verbatim from a capture (2.1.290 where no version is named), and is matched against the
 * dialog region flattened into one string (`flatText`), so a header word-wrapped on a narrow
 * pane still matches. None of them has a `No, and tell Claude …(esc)` row any more. On 2.1.290
 * permission ends `3. No` / `Esc to cancel · Tab to amend`, plan approval has no No row at
 * all, AskUserQuestion ends `Enter to select · ↑/↓ to navigate · Esc to cancel`; 2.1.358 ends
 * it `↑/↓ to navigate · enter to select · esc to cancel`.
 */
export const CHOICE_DIALOGS: ReadonlyArray<{ kind: ChoiceDialogKind; header: RegExp }> = [
  { kind: "permission", header: /\bDo you want to proceed\?/ },
  {
    kind: "permission",
    // the file name is bounded so a flattened region never lets it span a whole dialog
    header: /\bDo you want to (create|make this edit to|overwrite|delete) .{1,300}?\?/,
  },
  { kind: "plan", header: /\bWould you like to proceed\?/ },
  // 2.1.290's footer, then 2.1.358's
  {
    kind: "question",
    header: /Enter to select · ↑\/↓ to navigate|↑\/↓ to navigate · enter to select/,
  },
];

/** A numbered option row, optionally under the `❯` cursor: `❯ 1. Yes`, `  2. Pear`. */
const NUMBERED_OPTION = /^\s*(❯\s*)?\d+\.\s+\S/;
const FIRST_OPTION = /^\s*(❯\s*)?1\.\s+\S/;

/** Footers of 2.1.290's selection dialogs (boot dialogs have no numbers). */
const SELECT_FOOTER = /Enter to (confirm|select)\b.*Esc to cancel/;

/**
 * The working row: glyph, a capitalised word ending in `…`, an optional `(…)`. On a narrow
 * pane the parenthesised tail can wrap, so a tail with no `)` on this row also matches.
 */
const WORKING_ROW = /^\s*[·✢✳✶✻✽*●∗]\s+[A-Z][\w'-]*…(\s+\((?:.*\)|[^)]*))?\s*$/;

/** Bullet of an assistant message block. */
const BULLET = /^⏺(\s|$)/;

/** Error rows. 2.1.290 renders an API error as a `⏺` row. */
const ERROR_ROW =
  /^⏺\s.*(API Error\b|Please run \/login|Not logged in|You've hit your|session limit)|^\s*⎿\s+API Error\b/;

/** Attribute bit magmux passes through for faint (placeholder / ghost text). */
export const ATTR_FAINT = 2;

export function screenText(s: ScreenState): string {
  const lines = [...s.lines];
  while (lines.length && !lines[lines.length - 1]?.trim()) lines.pop();
  return lines.join("\n");
}

/**
 * Rows joined with a space, whitespace runs collapsed: what a marker phrase is matched
 * against. Claude Code word-wraps dialog prose to the pane width and drops the space at
 * the wrap, so a phrase on one 160-column row can split across two at 80 columns.
 */
export function flatText(lines: readonly string[]): string {
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

/** Whitespace removed. Typed text and echoes wrap at a space (not drawn) or mid-word. */
function squash(s: string): string {
  return s.replace(/\s+/g, "");
}

/**
 * `line` as the history draws it: Claude Code renders a submitted line as markdown, so a PAIRED
 * inline mark (a code span, `**strong**`, `*emphasis*`, `~~strike~~`, `~strike~`) shows only
 * its content. An unpaired mark is drawn as typed: `*42` stays `*42`, `***` stays `***`.
 */
export function renderedInline(line: string): string {
  return line
    .replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, "$2")
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1")
    .replace(/\*(?=[^\s*])([^*]*?[^\s*])?\*/g, (m, inner: string | undefined) =>
      inner === undefined ? m : inner
    )
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/~(?=[^\s~])([^~]*?[^\s~])?~/g, (m, inner: string | undefined) =>
      inner === undefined ? m : inner
    );
}

/**
 * How many leading characters of a typed line identify it on screen: `min(40, cols − 4)`,
 * compared with whitespace removed and across wrapped rows (`echoAt`, `boxStartsWith`).
 */
export function echoHeadLength(cols: number): number {
  return Math.max(1, Math.min(40, cols - 4));
}

export function echoHead(line: string, cols: number): string {
  return line.slice(0, echoHeadLength(cols));
}

/** Characters of `line` whose cell is NOT faint. Columns are code-point indexes. */
function visibleText(line: string, spans: readonly SpanRun[] | undefined): string {
  if (!spans?.length) return line;
  const chars = Array.from(line);
  for (const [col, len, , , attr] of spans) {
    if ((attr & ATTR_FAINT) === 0) continue;
    for (let c = col; c < col + len && c < chars.length; c++) chars[c] = " ";
  }
  return chars.join("");
}

export interface InputBox {
  top: number; // row of the top rule
  bottom: number; // row of the bottom rule
  text: string; // typed text, placeholder (faint) cells excluded, trimmed
  menuOpen: boolean;
  menuItem: string | null;
}

/**
 * The box holds a line starting with `head`. `box.text` joins its rows with `\n`, and a
 * long line wraps at a space Claude Code does not draw, so both sides lose their whitespace.
 */
export function boxStartsWith(box: InputBox, head: string): boolean {
  return squash(box.text).startsWith(squash(head));
}

/**
 * Row `i` is the echo of the submitted `line` (its first `headLength` characters): `❯ ` with an
 * ASCII space (the box prompt is `❯` + NO-BREAK SPACE, so the box itself never matches),
 * followed by its two-space continuation rows when the echo wraps, compared with whitespace
 * removed. The echo is drawn markdown-rendered, so the line is compared as typed and as
 * rendered (`renderedInline`), never with a lone mark dropped: `Use value *42` and
 * `Use value 42` are two lines. A head with nothing left to compare never matches.
 * At 120 columns a prompt whose third word is a long path echoes as `❯ Use the Write tool
 * to create the file` alone, the path on the next row (`size-120x40-permission-…`).
 */
export function echoAt(
  lines: readonly string[],
  i: number,
  line: string,
  headLength = Number.POSITIVE_INFINITY
): boolean {
  const first = lines[i] ?? "";
  if (!first.startsWith("❯ ")) return false;
  const wants = [line, renderedInline(line)]
    .map((l) => squash(l.slice(0, headLength)))
    .filter((w) => w.length > 0);
  if (wants.length === 0) return false;
  const longest = Math.max(...wants.map((w) => w.length));
  let got = squash(first.slice(2));
  for (let j = i + 1; got.length < longest && j < lines.length; j++) {
    const row = lines[j] ?? "";
    if (!/^ {2}\S/.test(row)) break;
    got += squash(row);
  }
  return wants.some((w) => got.startsWith(w));
}

/** Some row is the echo of the submitted `line` (its first `headLength` characters). */
export function hasEcho(
  lines: readonly string[],
  line: string,
  headLength = Number.POSITIVE_INFINITY
): boolean {
  for (let i = 0; i < lines.length; i++) if (echoAt(lines, i, line, headLength)) return true;
  return false;
}

/** The echo starting at row `i` (`❯ ` and its two-space continuation rows), squashed; else null. */
function squashedEchoAt(lines: readonly string[], i: number): string | null {
  const first = lines[i] ?? "";
  if (!first.startsWith("❯ ")) return null;
  let got = squash(first.slice(2));
  for (let j = i + 1; j < lines.length; j++) {
    const row = lines[j] ?? "";
    if (!/^ {2}\S/.test(row)) break;
    got += squash(row);
  }
  return got;
}

/**
 * Row `i` is the echo of the pointer `line`: the WHOLE line as the history draws it (its
 * backticks rendered away, `renderedInline`), read across the echo's wrapped rows. Every
 * pointer starts with the same words and the same turn directory, so only the whole line, with
 * its own `turn-<n>.md` and the words after it, names the turn: an echo that quotes the path
 * (`Please explain …/turn-2.md.`, `…/turn-2.md.bak`) is another line.
 */
function pointerEchoAt(lines: readonly string[], i: number, line: string): boolean {
  return squashedEchoAt(lines, i)?.startsWith(squash(renderedInline(line))) ?? false;
}

/**
 * The LAST echo row above `end` of `line`, or -1: for a pointer line (a file delivery, its
 * `turnFile` given) the echo of the whole line (`pointerEchoAt`), for a typed line the echo of
 * its first `headLength` characters (`echoAt`).
 */
function echoRowOf(
  lines: readonly string[],
  end: number,
  line: string,
  turnFile: string | null,
  headLength = Number.POSITIVE_INFINITY
): number {
  const above = lines.slice(0, end);
  for (let i = end - 1; i >= 0; i--)
    if (turnFile === null ? echoAt(above, i, line, headLength) : pointerEchoAt(above, i, line))
      return i;
  return -1;
}

/**
 * The screen shows `line` as submitted: an echo row above the box. A pointer line (its
 * `turnFile` given) is known by its whole rendered line (`echoRowOf`). A typed line is known by its first
 * 40 characters on the echo row.
 */
export function lineSubmittedOnScreen(
  lines: readonly string[],
  line: string,
  turnFile: string | null
): boolean {
  if (turnFile === null) {
    const head = line.slice(0, 40);
    return lines.some((l) => l.startsWith(`❯ ${head}`));
  }
  return echoRowOf(lines, lines.length, line, turnFile) >= 0;
}

const MENU_ROW = /^\s{2}❯ \/\S|^\s{4}\/\S|^\s{4}[*+] \S/;

/**
 * The REPL input box, or null when none is drawn. `text` is built from the box rows'
 * cells minus faint styling, so the fresh-boot placeholder (`❯ Try "how does <filepath>
 * work?"`, attr 2) reads as empty while typed text (no span) does not (X-M14).
 */
export function inputBox(s: ScreenState): InputBox | null {
  const top = boxTopRow(s.lines, s.cols);
  if (top < 0) return null;
  const bottom = boxBottomRow(s, top);
  if (bottom < 0) return null;
  return { top, bottom, text: boxText(s, top, bottom), ...menuAbove(s.lines, top) };
}

function boxBottomRow(s: ScreenState, top: number): number {
  for (let i = top + 1; i < s.lines.length && i <= top + 40; i++)
    if (isBoxRule(s.lines[i], s.cols)) return i;
  return -1;
}

/** The box prompt is `❯` + NO-BREAK SPACE; continuation rows are indented two spaces. */
function boxText(s: ScreenState, top: number, bottom: number): string {
  const parts: string[] = [];
  for (let i = top + 1; i < bottom; i++) {
    const raw = visibleText(s.lines[i] ?? "", s.spans[i]);
    const body = i === top + 1 ? raw.replace(/^❯\s?/, "") : raw.replace(/^ {2}/, "");
    parts.push(body.replace(/\s+$/, ""));
  }
  return parts.join("\n").trim();
}

/**
 * Menus (`/` commands, `@` files and agents) are drawn directly above the top rule. `top`
 * is the box's top rule row (from `inputBox` or `locateBox`).
 */
export function menuAbove(
  lines: readonly string[],
  top: number
): { menuOpen: boolean; menuItem: string | null } {
  let menuOpen = false;
  let menuItem: string | null = null;
  for (let i = top - 1; i >= 0 && i >= top - 12; i--) {
    const l = lines[i] ?? "";
    if (!l.trim()) break;
    if (!MENU_ROW.test(l)) continue;
    menuOpen = true;
    menuItem = l.match(/^\s{2}❯ (\S+)/)?.[1] ?? menuItem;
  }
  return { menuOpen, menuItem };
}

/** Index of the last `⏺` block row, or -1. */
function lastBulletRow(lines: readonly string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) if (BULLET.test(lines[i] ?? "")) return i;
  return -1;
}

export interface ChoiceDialog {
  kind: ChoiceDialogKind;
  text: string;
}

/**
 * A choice dialog a turn is blocked on — the closed list of R3-H1. True only when ALL
 * hold: (a) a named header from CHOICE_DIALOGS is on screen, (b) no input box is drawn,
 * (c) a numbered `1.` option row sits below the last `⏺` block. Numbered prose with a
 * `No…` row above a running Bash fails (a) and (b); the working row fails all three.
 */
export function choiceDialog(s: ScreenState): ChoiceDialog | null {
  if (inputBox(s)) return null;
  const lines = s.lines;
  const start = lastBulletRow(lines) + 1;
  const below = lines.slice(start);
  const flat = flatText(below);
  const kind = CHOICE_DIALOGS.find((d) => d.header.test(flat))?.kind;
  if (!kind) return null;
  if (!below.some((l) => FIRST_OPTION.test(l))) return null;
  return { kind, text: below.filter((l) => l.trim()).join("\n") };
}

export function hasChoiceDialog(s: ScreenState): boolean {
  return choiceDialog(s) !== null;
}

/**
 * The words of the dialog magmux's input gate says is open: the non-empty rows below the
 * last `⏺` block (the whole screen at boot, where there is none). No header test and no box
 * test: the gate already decided a dialog is open, and only its text is read here
 * (architecture-v2 §6.3).
 */
export function dialogText(s: ScreenState): string {
  return s.lines
    .slice(lastBulletRow(s.lines) + 1)
    .filter((l) => l.trim())
    .join("\n");
}

/**
 * "Claude Code is working" — defence in depth only (never required by any rule, M20).
 * 2.1.290 shows no `esc to interrupt`; the working row is `✶ Simmering… (3s · ↓ 154 tokens)`,
 * and the finished row (`✻ Baked for 15s · done 12:08 PM`) has no `…`.
 */
export function isWorking(s: ScreenState): boolean {
  const top = boxTopRow(s.lines, s.cols);
  const region = top >= 0 ? s.lines.slice(0, top) : s.lines;
  return region.some((l) => WORKING_ROW.test(l));
}

/**
 * `isWorking` over the rows above the box located by the cursor (architecture-v2 §7.5);
 * null when no box is located, which settle corroboration reads as "no veto".
 */
export function workingAboveBox(s: ScreenState): boolean | null {
  const box = locateBox(s);
  return box ? s.lines.slice(0, box.top).some((l) => WORKING_ROW.test(l)) : null;
}

/** A Stop hook is running: `· Processing… (running Stop hook · 2s …)`. */
export function stopHookRunning(s: ScreenState): boolean {
  return s.lines.some((l) => /\(running Stop hook\b/.test(l));
}

export function transcriptSavingOff(s: ScreenState): boolean {
  return s.lines.some((l) => l.includes("Transcript saving is off"));
}

export function screenErrorRows(s: ScreenState): string[] {
  return s.lines.filter((l) => ERROR_ROW.test(l)).map((l) => l.trim());
}

function isToolHeader(lines: readonly string[], i: number): boolean {
  const l = lines[i] ?? "";
  if (/^⏺ [A-Z][A-Za-z0-9_:-]*\(/.test(l)) return true; // ⏺ Write(hello.txt), ⏺ Agent(fruit)
  if (/^⏺ Agent "[^"]*" (finished|failed)/.test(l)) return true;
  if (/^⏺ Background command /.test(l)) return true;
  if (/^⏺ User declined to answer questions/.test(l)) return true;
  // A Bash description row: the next non-empty row is its `⎿  $ command` row.
  for (let j = i + 1; j < lines.length && j <= i + 2; j++) {
    const n = lines[j] ?? "";
    if (!n.trim()) continue;
    return /^\s+⎿\s+\$ /.test(n);
  }
  return false;
}

const NON_ANSWER_ROW =
  /^\s+⎿|^\s{2}(Ran|Read|Searched|Wrote|Edited|Listed|Updated) \d+ |^\s*[·✢✳✶✻✽*●∗]\s|^\s*\(ctrl\+/;

/**
 * Degraded-mode answer (C4): the `⏺` prose rows after the LAST echo of `echo` and
 * their indented continuations, minus tool rows, sub-result rows (`  ⎿ …`), collapsed
 * tool summaries (`  Ran 1 shell command`), working/finished rows and error rows (L14).
 * A file delivery's echo (`turnFile` given) is found by its whole pointer line (`echoRowOf`), never by
 * the first characters every pointer of a session shares.
 */
export function screenAnswer(s: ScreenState, echo: string, turnFile: string | null = null): string {
  const lines = s.lines;
  const top = boxTopRow(lines, s.cols);
  const end = top >= 0 ? top : lines.length;
  const start = echoRowOf(lines, end, echo, turnFile, echoHeadLength(s.cols)) + 1;
  if (start <= 0) return "";
  const out: string[] = [];
  let inProse = false;
  for (let i = start; i < end; i++) {
    const row = answerRow(lines, i, inProse);
    inProse = row.inProse;
    if (row.text !== null) out.push(row.text);
  }
  return out.join("\n").trim();
}

/** One row of the degraded answer: its text (or null) and whether a prose block continues. */
function answerRow(
  lines: readonly string[],
  i: number,
  inProse: boolean
): { text: string | null; inProse: boolean } {
  const l = lines[i] ?? "";
  if (BULLET.test(l)) {
    const prose = !isToolHeader(lines, i) && !ERROR_ROW.test(l);
    return { text: prose ? l.replace(/^⏺\s?/, "") : null, inProse: prose };
  }
  if (!l.trim()) return { text: inProse ? "" : null, inProse };
  if (NON_ANSWER_ROW.test(l) || isToolHeader(lines, i)) return { text: null, inProse: false };
  if (inProse && /^ {2}/.test(l)) return { text: l.slice(2), inProse: true };
  return { text: null, inProse: false };
}

/**
 * The child's own `--agent` refusal. magmux's `exit.lastLine` truncates long lines
 * (`--agent 'zzz-not-real' not found. Avail…`, captured), so the agent list is optional
 * here; read the full line from the final screen when it is needed.
 */
export function agentRejectedLine(text: string): string | null {
  const m = text.match(/--agent '([^']+)' not found\.(?: Available agents:[^\n]*)?/);
  return m ? m[0] : null;
}

/** Matched against the flattened screen, so a marker wrapped on a narrow pane still names it. */
function namedDialog(flat: string): NamedDialog | null {
  for (const d of NAMED_DIALOGS) if (flat.includes(d.marker)) return d.name;
  return null;
}

/**
 * An unnamed static non-REPL screen with choice markers (M2). The footers are matched
 * against the flattened screen: at 40 columns the AskUserQuestion footer wraps as
 * `Enter to select · ↑/↓ to navigate · Esc` / `to cancel` (`size-40x24-ask-user-question`).
 */
function isUnnamedChoice(lines: readonly string[]): boolean {
  const numbered = lines.some((l) => NUMBERED_OPTION.test(l));
  const yesNo = lines.some((l) => /^\s*(❯\s*)?(\d+\.\s+)?(Yes|No)\b|\(esc\)/.test(l));
  if (numbered && yesNo) return true;
  const flat = flatText(lines);
  return /Press Enter to continue/.test(flat) || SELECT_FOOTER.test(flat);
}

/**
 * Names a screen that blocks boot, with no box test: whether boot is blocked is the input
 * gate's call (`input.ready` false, static), and this only says WHICH screen it is — a
 * named first-run dialog, an unnamed choice screen, or neither (architecture-v2 §6.2).
 */
export function nameBootScreen(s: ScreenState): Exclude<BootReading, { kind: "repl" }> {
  const named = namedDialog(flatText(s.lines));
  if (named) return { kind: "dialog", name: named, text: screenText(s) };
  if (isUnnamedChoice(s.lines)) return { kind: "choice", text: screenText(s) };
  return { kind: "booting" };
}

/** Gate reasons that carry no dialog kind: a static screen under one is named from its words. */
export const GATE_KINDLESS_REASONS: ReadonlySet<string> = new Set([
  "starting",
  "terminal_not_ready",
  "no_input_box",
]);

/** A dialog drawn at boot in place of the input box, as read from its rows. */
export interface BootDialog {
  /** the first non-blank row of the dialog region, trimmed */
  header: string;
  /** the dialog region's non-blank rows, right-trimmed, joined by "\n" */
  text: string;
  /** the labels of the option block holding the one `❯` row */
  options: string[];
  /** index in `options` of the `❯` row: the option Enter picks now */
  defaultIndex: number;
}

/**
 * The boot dialogs claudish answers with their default, a CLOSED list. An entry is the dialog's
 * header and its option labels as captured; it is added only with its captured screen in
 * `test-fixtures/screens/`. Every option on screen must match one of `options`, and the `❯`
 * row must match the first: the default claudish presses is the one that was read. Every
 * other boot dialog is a question for the caller: an access decision (workspace trust, bypass
 * permissions, an API key, an MCP server) must never be answered by claudish, and a dialog
 * nobody has read is treated as one.
 */
export const SAFE_BOOT_DIALOGS: ReadonlyArray<{
  name: string;
  header: RegExp;
  options: readonly RegExp[];
}> = [
  // An announcement of a new default; its `❯` row applies the announced default.
  {
    name: "autocompact_default",
    header: /^Autocompact now defaults to \d+k tokens\b/,
    options: [/^Apply \(all models\)$/, /^Apply \(.+ only\)$/, /^Keep \d+k$/],
  },
];

/** The one label of a dialog whose only choice is the footer `Press Enter to continue`. */
export const ENTER_ONLY_OPTION = "Enter";
const ENTER_FOOTER = /^\s*Press Enter to continue\b/;

/** An option row under the cursor: `❯ Apply`, ` ❯ No, exit`, never the box prompt (`❯` + NBSP). */
const SELECTED_ROW = /^\s*❯(?! )(\s|$)/;

/** An option label: the row with its cursor, its check mark and a leading `N.` removed. */
function optionLabel(row: string): string {
  return row
    .replace(/^\s*❯/, "")
    .replace(/^\s*✔/, "")
    .replace(/^\s*\d+\.\s+/, "")
    .replace(/\s*✔\s*$/, "")
    .trim();
}

/** The row after the leading `[claudish]` banner block, or 0 when the screen has none. */
function afterBanner(lines: readonly string[]): number {
  let i = 0;
  while (i < lines.length && !lines[i]?.trim()) i++;
  if (!lines[i]?.startsWith("[claudish]")) return 0;
  i++;
  while (i < lines.length && /^\s+\S/.test(lines[i] ?? "")) i++;
  return i;
}

/**
 * The boot dialog on screen: the region below the last full-width rule above its `❯` row
 * (else below the `[claudish]` banner), its header, and the option block that holds the ONE
 * `❯` row. A screen with no `❯` row whose choice is the footer `Press Enter to continue` reads
 * as a dialog with the one option `Enter`. null when no input-box-free screen shows either.
 */
export function readBootDialog(s: ScreenState): BootDialog | null {
  if (inputBox(s)) return null;
  const lines = s.lines;
  const selected: number[] = [];
  for (let i = 0; i < lines.length; i++) if (SELECTED_ROW.test(lines[i] ?? "")) selected.push(i);
  if (selected.length === 0) return readEnterOnlyDialog(lines);
  if (selected.length !== 1) return null;
  const cursor = selected[0] as number;
  let start = afterBanner(lines);
  for (let i = cursor - 1; i >= start; i--)
    if (isBoxRule(lines[i], s.cols)) {
      start = i + 1;
      break;
    }
  const region = lines.slice(start).map((l) => l.replace(/\s+$/, ""));
  const header = region.find((l) => l.trim())?.trim();
  if (!header) return null;
  let first = cursor;
  while (first - 1 >= start && lines[first - 1]?.trim()) first--;
  let last = cursor;
  while (last + 1 < lines.length && lines[last + 1]?.trim()) last++;
  const options = lines.slice(first, last + 1).map(optionLabel);
  if (options.some((o) => o === "")) return null;
  return {
    header,
    text: region.filter((l) => l.trim()).join("\n"),
    options,
    defaultIndex: cursor - first,
  };
}

/** A screen whose only choice marker is the `Press Enter to continue` footer. */
function readEnterOnlyDialog(lines: readonly string[]): BootDialog | null {
  if (!lines.some((l) => ENTER_FOOTER.test(l))) return null;
  const region = lines.slice(afterBanner(lines)).map((l) => l.replace(/\s+$/, ""));
  const header = region.find((l) => l.trim())?.trim();
  if (!header) return null;
  return {
    header,
    text: region.filter((l) => l.trim()).join("\n"),
    options: [ENTER_ONLY_OPTION],
    defaultIndex: 0,
  };
}

/** The rows a panel's footer can wrap onto: the longest one captured needs four at 28 columns. */
const FOOTER_ROWS_MAX = 4;

/**
 * A footer whose LAST item says Escape leaves the screen: `Esc to cancel` (Claude Code 2.1.290),
 * `esc to cancel`, `esc to close` or `esc to go back` (2.1.358). A running turn's
 * `esc to interrupt` and a sentence that mentions the key do not match, nor does a permission
 * dialog: `Esc to cancel · Tab to amend`, on 2.1.358 `tab to amend · esc to cancel`.
 */
const PANEL_FOOTER = /^(?!.*\btab to amend\b)(?:.*· )?esc to (?:cancel|close|go back)$/i;

/** The last block of non-empty rows, as one line; at most `FOOTER_ROWS_MAX` rows are read. */
function bottomRows(lines: readonly string[]): string {
  const last = lines.findLastIndex((l) => l.trim());
  let first = last;
  while (first > 0 && last - first + 1 < FOOTER_ROWS_MAX && lines[first - 1]?.trim()) first--;
  return last < 0 ? "" : flatText(lines.slice(first, last + 1));
}

/**
 * The footer of a panel or picker a slash command opened (`/cost`, `/config`, `/model`), or
 * null when Escape must not be sent to this screen: it has no such footer, it is a named
 * first-run dialog or a turn's choice dialog, or it is a choice that Enter confirms and the
 * input gate did not file it under `select` (`gateSaysSelect`). A choice screen under `select`
 * is a picker: `Enter to confirm · Esc to cancel` is the footer magmux names `select` by.
 */
export function dismissablePanel(s: ScreenState, gateSaysSelect: boolean): string | null {
  const footer = bottomRows(s.lines);
  if (!PANEL_FOOTER.test(footer) || choiceDialog(s) !== null) return null;
  const named = nameBootScreen(s).kind;
  if (named === "dialog") return null;
  if (!gateSaysSelect && (named === "choice" || /\benter to (confirm|select)\b/i.test(footer)))
    return null;
  return footer;
}

/** Every option matches one of the entry's patterns, and the `❯` row matches the first. */
function optionsMatch(dialog: BootDialog, patterns: readonly RegExp[]): boolean {
  const first = patterns[0];
  const chosen = dialog.options[dialog.defaultIndex];
  if (!first || chosen === undefined || !first.test(chosen)) return false;
  return dialog.options.every((o) => patterns.some((p) => p.test(o)));
}

/** `dialog` is null only on `proxy`, when no option block could be read. */
export type BootDialogClass =
  | { class: "safe"; name: string; dialog: BootDialog }
  | { class: "proxy"; dialog: BootDialog | null };

/**
 * Whether claudish may answer a static boot dialog with its default. Safe only when ALL hold:
 * the gate files it under `select` or under no dialog kind at all; no named first-run marker
 * is on screen; its header is on `SAFE_BOOT_DIALOGS`; and its options were read with one `❯`
 * default and match that entry's options. Anything else is the caller's to answer (`proxy`):
 * unknown is dangerous.
 */
export function classifyBootDialog(
  g: { reason: string | null; dialog: GateDialogKind | null },
  s: ScreenState
): BootDialogClass {
  const dialog = readBootDialog(s);
  const kindOk =
    g.dialog === "select" ||
    (g.dialog === null && (g.reason === null || GATE_KINDLESS_REASONS.has(g.reason)));
  if (!dialog || !kindOk || namedDialog(flatText(s.lines)) !== null)
    return { class: "proxy", dialog };
  const safe = SAFE_BOOT_DIALOGS.find(
    (d) => d.header.test(dialog.header) && optionsMatch(dialog, d.options)
  );
  return safe ? { class: "safe", name: safe.name, dialog } : { class: "proxy", dialog };
}

/**
 * Boot reading from the screen alone: alt and primary screens both read (2.1.290's dialogs
 * are on the primary one). PaneSession reads boot from magmux's input gate; this stays for
 * the boot canary and the fixture tests.
 */
export function readBoot(s: ScreenState): BootReading {
  const box = inputBox(s);
  const named = nameBootScreen(s);
  if (box && named.kind !== "dialog")
    return box.text === "" ? { kind: "repl" } : { kind: "booting" };
  return named;
}

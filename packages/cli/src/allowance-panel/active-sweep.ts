/**
 * The sweeping light: a bold head with a tail fading behind it, moving across a row of cells and
 * starting again. The loading skeleton draws its lanes with it, and the auto-switch screen lays it
 * over the block of the account in use (its week chart lane and its ACCOUNT row) while that
 * account spends tokens, faster as it spends faster against the safe pace.
 *
 * **Pure**: the head is a function of the frame number, the width and the rates, so the screen
 * owns the only clock (its animation frame) and the lines drawn for the mod, which pass no frame,
 * carry no light. Presentation only: it reads the view's short and safe rates and changes no data.
 */
import { type AllowanceColors, badgeInk, mix, tint } from "./colors.js";
import { type PaneLine, type PaneSegment, isGraphic, lineCells } from "./lines.js";

/** The light's length in cells, head included. */
export const SWEEP_CELLS = 8;

/** The screen's frame time while the account in use spends tokens. */
export const SPEND_FRAME_MS = 80;

/** Cells the light moves per frame at the safe pace, and its slowest and fastest. */
const STEP_AT_SAFE = 1.4;
const STEP_MIN = 0.3;
const STEP_MAX = 4;

/** How far the head over a real cell goes from the light's colour toward the text colour. */
const HEAD_GLOW = 0.35;

/** Is `rate` (tokens per hour) a rate that spends anything? */
export function isSpending(rate: number | null | undefined): rate is number {
  return typeof rate === "number" && Number.isFinite(rate) && rate > 0;
}

/**
 * How far the light moves per frame, in cells: STEP_AT_SAFE at the safe pace, in proportion to
 * the rate against it, within STEP_MIN..STEP_MAX: STEP_MAX for any use at a safe pace of 0.
 * Without a safe pace a spending rate moves at STEP_AT_SAFE. 0 while nothing is spent.
 */
export function spendStep(
  rate: number | null | undefined,
  safe: number | null | undefined
): number {
  if (!isSpending(rate)) return 0;
  const pace = typeof safe === "number" && Number.isFinite(safe) && safe >= 0 ? rate / safe : 1;
  return Math.min(STEP_MAX, Math.max(STEP_MIN, STEP_AT_SAFE * pace));
}

/**
 * The head's cell after `pos` cells of travel over `width` cells: it enters SWEEP_CELLS before
 * the first cell, so the tail comes in behind it, leaves SWEEP_CELLS after the last, and starts
 * again.
 */
export function sweepHead(pos: number, width: number): number {
  const span = Math.max(1, width) + SWEEP_CELLS * 2;
  return (Math.max(0, Math.floor(pos)) % span) - SWEEP_CELLS;
}

/**
 * The light at cell `x` with its head at `head`: 0 on the head, then how far the tail is moved
 * toward the page (0.25 for the two cells behind the head, 0.5 for the next three, 0.68 for the
 * last two); null outside the light.
 */
export function sweepTintAt(head: number, x: number): number | null {
  const d = head - x;
  if (d === 0) return 0;
  if (d < 0 || d >= SWEEP_CELLS) return null;
  return d < 3 ? 0.25 : d < 6 ? 0.5 : 0.68;
}

/**
 * The head over `width` cells at `frame` while `rate` is spent against the `safe` pace
 * (spendStep cells per frame); null while nothing is spent, so an idle block stands still.
 */
export function spendSweepHead(
  frame: number,
  rate: number | null | undefined,
  safe: number | null | undefined,
  width: number
): number | null {
  const step = spendStep(rate, safe);
  if (step === 0) return null;
  return sweepHead(Math.max(0, Math.floor(frame)) * step, width);
}

/**
 * `line` with the light laid over it, its head at cell `head` in `light`'s colour. Text and glyphs
 * keep their place: a lit cell only changes colour (toward the light, the head toward the text
 * colour too) and the head turns bold. Text on a background takes the lit colour only where it reads
 * there, else badgeInk's ink. A cell `empty` says holds nothing is drawn as the light
 * itself (`━`, the head bold in `light`, the tail tinted toward the page), as the loading lanes
 * are. Cells before `from`, those `skip` keeps, and blank cells are never lit. A segment the light
 * misses is kept as it is; `adopt` is told of every segment made from a lit one (`from` null for
 * a cell drawn as the light).
 */
export function lightLine(
  line: PaneLine,
  head: number,
  light: string,
  c: AllowanceColors,
  o: {
    from?: number;
    skip?: (seg: PaneSegment, x: number) => boolean;
    empty?: (seg: PaneSegment) => boolean;
    adopt?: (from: PaneSegment | null, to: PaneSegment) => void;
  } = {}
): PaneLine {
  const from = o.from ?? 0;
  const out: PaneLine = [];
  let x = 0;
  for (const part of line) {
    const seg: PaneSegment = typeof part === "string" ? { text: part } : part;
    const start = x;
    const chars = [...seg.text];
    const widths = chars.map((ch) => lineCells([ch]));
    x += widths.reduce((sum, w) => sum + w, 0);
    if (typeof part === "string" || o.skip?.(seg, start) === true) {
      out.push(part);
      continue;
    }
    let at = start;
    const lit = chars.map((ch, k) => {
      const cell = at;
      at += widths[k]!;
      return cell < from || ch.trim() === "" ? null : sweepTintAt(head, cell);
    });
    if (lit.every((k) => k === null)) {
      out.push(part);
      continue;
    }
    const empty = o.empty?.(seg) === true;
    const pieces = joinCells(chars.map((ch, k) => litCell(seg, ch, lit[k]!, empty, light, c)));
    for (const p of pieces) {
      o.adopt?.(p.drawn ? null : seg, p.seg);
      out.push(p.seg);
    }
  }
  return out;
}

/**
 * Cell `ch` of `seg` under the light at tint `t` (null: unlit, kept as it is). An `empty`
 * cell is drawn as the light itself (`drawn`); any other keeps its glyph and moves its colour
 * toward the light, the head also toward the text colour. On a background, text whose moved colour
 * does not read there takes badgeInk's ink; drawn marks (isGraphic) always take the moved colour. The
 * head is bold.
 */
function litCell(
  seg: PaneSegment,
  ch: string,
  t: number | null,
  empty: boolean,
  light: string,
  c: AllowanceColors
): { seg: PaneSegment; drawn: boolean } {
  if (t === null) return { seg: { ...seg, text: ch }, drawn: false };
  const head = t === 0 ? { bold: true as const } : {};
  if (empty)
    return {
      seg: { ...seg, text: "━", color: t === 0 ? light : tint(light, c, t), ...head },
      drawn: true,
    };
  const toward = t === 0 ? mix(light, c.text, HEAD_GLOW) : light;
  const mixed = mix(seg.color ?? c.text, toward, 1 - t);
  const color =
    seg.backgroundColor === undefined || isGraphic(seg.text)
      ? mixed
      : badgeInk(seg.backgroundColor, c, mixed);
  return { seg: { ...seg, text: ch, color, ...head }, drawn: false };
}

/** Neighbouring cells of one look (colour, bold, background, drawn or not) joined into one segment. */
function joinCells(
  cells: readonly { seg: PaneSegment; drawn: boolean }[]
): { seg: PaneSegment; drawn: boolean }[] {
  const out: { seg: PaneSegment; drawn: boolean }[] = [];
  for (const cell of cells) {
    const last = out[out.length - 1];
    const same =
      last !== undefined &&
      last.drawn === cell.drawn &&
      last.seg.color === cell.seg.color &&
      last.seg.bold === cell.seg.bold &&
      last.seg.backgroundColor === cell.seg.backgroundColor;
    if (same) last.seg.text += cell.seg.text;
    else out.push({ seg: { ...cell.seg }, drawn: cell.drawn });
  }
  return out;
}

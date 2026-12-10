/**
 * The compact wire form of rendered lines, as `allowance_status` answers them with `render`: each
 * distinct look once in `styles`, and each styled segment as `[text, styleIndex]`. A plain string,
 * or a segment with no look, travels as a plain string.
 */

import type { PaneLine, PaneSegment } from "./lines.js";

export type RenderedStyle = { fg?: string; bg?: string; bold?: true };

export type RenderedLines = {
  styles: RenderedStyle[];
  lines: (string | [text: string, style: number])[][];
};

function styleOf(seg: PaneSegment): RenderedStyle | null {
  const style: RenderedStyle = {};
  if (seg.color !== undefined) style.fg = seg.color;
  if (seg.backgroundColor !== undefined) style.bg = seg.backgroundColor;
  if (seg.bold === true) style.bold = true;
  return Object.keys(style).length === 0 ? null : style;
}

function keyOf(s: RenderedStyle): string {
  return `${s.fg ?? ""}|${s.bg ?? ""}|${s.bold === true ? "b" : ""}`;
}

/**
 * Lines → their wire form. Neighbouring runs of one look travel as one (a relay lane is mostly
 * runs of one cell), so a wide panel stays under the answer's byte budget; every cell keeps its
 * text and look.
 */
export function encodeLines(lines: readonly PaneLine[]): RenderedLines {
  const styles: RenderedStyle[] = [];
  const index = new Map<string, number>();
  const encoded = lines.map((line) => {
    const out: (string | [string, number])[] = [];
    for (const part of line) {
      const style = typeof part === "string" ? null : styleOf(part);
      const text = typeof part === "string" ? part : part.text;
      let item: string | [string, number] = text;
      if (style !== null) {
        const key = keyOf(style);
        let i = index.get(key);
        if (i === undefined) {
          i = styles.length;
          styles.push(style);
          index.set(key, i);
        }
        item = [text, i];
      }
      const last = out[out.length - 1];
      if (typeof item === "string" && typeof last === "string") out[out.length - 1] = last + item;
      else if (typeof item !== "string" && Array.isArray(last) && last[1] === item[1])
        out[out.length - 1] = [last[0] + item[0], item[1]];
      else out.push(item);
    }
    return out;
  });
  return { styles, lines: encoded };
}

/** The wire form → lines; a style index that is out of range leaves the text plain. */
export function decodeLines(r: RenderedLines): PaneLine[] {
  return r.lines.map((line) =>
    line.map((part) => {
      if (typeof part === "string") return part;
      const [text, i] = part;
      const style = r.styles[i];
      if (style === undefined) return text;
      const seg: PaneSegment = { text };
      if (style.fg !== undefined) seg.color = style.fg;
      if (style.bg !== undefined) seg.backgroundColor = style.bg;
      if (style.bold === true) seg.bold = true;
      return seg;
    })
  );
}

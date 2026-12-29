/**
 * How typed bytes are cut into writes, so that Claude Code reads a key as a key.
 *
 * Claude Code takes one read of 64 bytes or more for pasted text, with or without the paste marks:
 * an Enter in it is a new line, a tab is spaces, and any other control key is dropped (measured on
 * 2.1.358: 63 bytes that end with Enter submit, 64 do not). So a control key never travels with the
 * text around it. A bracketed paste is not cut: the control characters in it are text.
 */

/** The longest text of one write. */
const WRITE_CHARS = 8_192;
/** The most control keys of one write, well below a read taken for pasted text. */
const CONTROL_CHARS = 32;

const ESC = 0x1b;
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** Text in the order typed: keys, or a part of a bracketed paste with its marks. */
export interface TypedText {
  text: string;
  pasted: boolean;
}

/** One write; `control` when it holds control keys and nothing else. */
export interface KeyWrite {
  text: string;
  control: boolean;
}

/** The length of the longest end of `text` that `mark` begins with. */
function openMark(text: string, mark: string): number {
  for (let n = Math.min(mark.length - 1, text.length); n > 0; n--)
    if (mark.startsWith(text.slice(-n))) return n;
  return 0;
}

/** Tells typed keys from pasted text, over pieces cut anywhere. */
export class PasteMarks {
  private pasting = false;
  /** the end of the last piece, while the mark awaited may go on in the next */
  private tail = "";

  parts(piece: string): TypedText[] {
    const text = this.tail + piece;
    const out: TypedText[] = [];
    // what came before this piece was handed out with the last one
    const add = (from: number, to: number): void => {
      const part = text.slice(Math.max(from, this.tail.length), to);
      if (part) out.push({ text: part, pasted: this.pasting });
    };
    let at = 0;
    for (;;) {
      const mark = this.pasting ? PASTE_END : PASTE_START;
      const found = text.indexOf(mark, at);
      if (found < 0) {
        add(at, text.length);
        const rest = text.slice(at);
        this.tail = rest.slice(rest.length - openMark(rest, mark));
        return out;
      }
      // both marks belong to the paste
      const end = this.pasting ? found + mark.length : found;
      add(at, end);
      at = end;
      this.pasting = !this.pasting;
    }
  }
}

/** The length of the control key at `at`, with the Escape that makes it an option key; 0 = none. */
function controlKey(text: string, at: number): number {
  const isControl = (i: number): boolean => text.charCodeAt(i) < 0x20 && text.charCodeAt(i) !== ESC;
  if (isControl(at)) return 1;
  return text.charCodeAt(at) === ESC && isControl(at + 1) ? 2 : 0;
}

/** `text` in writes of bounded length, no surrogate pair cut in two. */
function bounded(text: string): KeyWrite[] {
  const out: KeyWrite[] = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(text.length, at + WRITE_CHARS);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    out.push({ text: text.slice(at, end), control: false });
    at = end;
  }
  return out;
}

/** The writes of `t`, in order. */
export function writesOf(t: TypedText): KeyWrite[] {
  if (t.pasted) return bounded(t.text);
  const out: KeyWrite[] = [];
  let from = 0;
  let at = 0;
  while (at < t.text.length) {
    let n = controlKey(t.text, at);
    if (n === 0) {
      at++;
      continue;
    }
    out.push(...bounded(t.text.slice(from, at)));
    from = at;
    while (n > 0 && at + n - from <= CONTROL_CHARS) {
      at += n;
      n = controlKey(t.text, at);
    }
    out.push({ text: t.text.slice(from, at), control: true });
    from = at;
  }
  out.push(...bounded(t.text.slice(from)));
  return out;
}

/**
 * What has to wait while an answer comes in, because a call that a model writes into its text can
 * begin there. The client must never get the text of a call that runs, and all other text soon.
 *
 * What a call can begin with comes from the same names as in `written-call-places.ts`. Once a call
 * is complete, that file says whether it is one.
 */

import {
  BETWEEN_CALLS,
  BLOCK_END,
  BLOCK_LINE,
  CALL_KEYS,
  CALL_TYPES,
  FUNCTION_END,
  LANGUAGE,
  LINE_END,
  LINE_REST,
  SPACES,
  STRING,
  TOKEN,
  type ToolOf,
  WRAPPERS,
  WRAPPER_END,
  endOf,
  endOfInline,
  endOfLine,
  isFirstOnLine,
  isWordless,
  placesOfCalls,
} from "./written-call-places.js";

/** No call begins there, one can begin there, or the place behind a complete one. */
type Start = "none" | "open" | number;

/** The whole word, or as much of it as the text has. */
function begun(word: string): string {
  const letters = word.replace(/[[\]|]/g, "\\$&").match(/\\?./g) ?? [];
  return letters.reduceRight((after, letter) => (after ? `${letter}(?:$|${after})` : letter), "");
}
const anyBegun = (words: string[]) => words.map(begun).join("|");

const WRAPPER_NAMES = [...WRAPPERS.map((name) => `<${name}>`), "[TOOL_REQUEST]"];
const WRAPPER = new RegExp(anyBegun(WRAPPER_NAMES), "iy");
const FUNCTION = new RegExp(`${begun("<function=")}(?:$|([^<>\\s]*)(?:$|>))`, "iy");
const PARAMETER = new RegExp(begun("<parameter="), "iy");
const LIST_NAME = new RegExp(`\\b${begun("functools[")}`, "y");
const TOKENS = new RegExp(
  `(?:(?:${TOKEN})[^\\S\\n]*)*(?:<(?:$|[|｜][^|｜<>\\n]{0,64}[|｜]?$)|${anyBegun(["<s>", "</s>", "[TOOL_CALLS]"])})?`,
  "y"
);
const FENCE = /(?:`+|~+)(?:$|(?<=`{3}|~{3})[^\S\n]*(?:$|j(?:$|s(?:$|o(?:$|n)))|(?=\s|[<{[])))/iy;
const MARK = new RegExp(`[<{[\`~]|\\b(?=${begun("functools[")})`, "g");
const PARAMETERS_END = new RegExp(
  `(</parameter>\\s*)?(?:</function>|(?=</tool_call>))|(</parameter>)(?=\\s*<(?:function=|(?:${WRAPPERS.join("|")})>))`,
  "gi"
);
/** A tag that is not complete yet. */
const HALF_TAG = /<[^<>\n]*$|\[[a-z_]*$/iy;
const HALF_END = new RegExp(
  `(?:${anyBegun([...["function", "parameter", ...WRAPPERS].map((name) => `</${name}>`), "[END_TOOL_REQUEST]"])})$`,
  "i"
);
const KEY = /"((?:[^"\\\n]|\\.)*)"\s*:\s*/y;
const HALF_KEY = /"(?:[^"\\\n]|\\.)*(?:\\?$|"\s*$)/y;
const HALF_STRING = /"(?:[^"\\\n]|\\.)*\\?$/y;
const COMMAS = /[\s,]*/y;
const SCALAR = /[^\s,{}[\]"]+/y;

/** The keys whose value is a call itself. */
const INNER_KEYS = new Set(["function", "tool_call", "function_call"]);
const MESSAGE_KEYS = new Set(["role", "content", "tool_calls", "function_call"]);

const OTHER_LANGUAGE = /^[^\S\n]*(?!json\b|functools\[)[a-z]/i;

/**
 * The code in the text, where the reader passes over all calls: blocks of another language, and
 * inline code that has its end on its line. The text is read once, as far as it is asked.
 */
class Code {
  /** Up to here the marks are read. */
  private readTo = 0;
  /** The marks of the block that is open there, and whether it is one of another language. */
  private fence = "";
  private isOther = false;
  /** The lengths of marks in this paragraph that have no partner yet. */
  private readonly alone = new Set<number>();

  /** Behind the code around this place, or undefined when there is none, or it is not sure yet. */
  endAround(place: number, text: string): number | undefined {
    while (this.readTo < place) {
      if (this.fence) {
        const end = this.endOfBlock(text);
        if (end === undefined || end > place)
          return this.isOther ? (end ?? text.length) : undefined;
        this.fence = "";
        this.readTo = end;
        continue;
      }
      const mark = /`+|~{3,}|\n[^\S\n]*\n/.exec(text.slice(this.readTo, place));
      if (!mark) this.readTo = place;
      else if (mark[0][0] === "\n") {
        this.alone.clear();
        this.readTo += mark.index + mark[0].length - 1;
      } else {
        const end = this.passMark(text, this.readTo + mark.index, mark[0][0]);
        if (end === undefined || end > place) return end;
        this.readTo = end;
      }
    }
    return undefined;
  }

  /** Behind this mark or its inline code. undefined: it needs more text. */
  private passMark(text: string, start: number, mark: string): number | undefined {
    let end = start;
    while (text[end] === mark) end++;
    if (end === text.length) return undefined;
    const length = end - start;
    if (length >= 3 && endOf(BLOCK_LINE, text, start) !== undefined) {
      const lineEnd = text.indexOf("\n", end);
      const rest = text.slice(end, lineEnd < 0 ? text.length : lineEnd);
      const isInline = mark === "`" && rest.includes(mark);
      const endsInline = this.alone.has(length) && !LANGUAGE.test(rest);
      if (!isInline && lineEnd < 0) return undefined;
      if (!isInline && !endsInline) {
        this.fence = text.slice(start, end);
        this.isOther = OTHER_LANGUAGE.test(rest);
        return lineEnd;
      }
    }
    if (mark !== "`") return end;
    if (this.alone.has(length)) {
      if (length < 3) this.alone.delete(length);
      return end;
    }
    const inlineEnd = endOfInline(text, end, length);
    if (inlineEnd === undefined && text.indexOf("\n", end) < 0) return undefined;
    if (inlineEnd === text.length) return undefined;
    if (inlineEnd === undefined) this.alone.add(length);
    return inlineEnd ?? end;
  }

  /** Behind the line that ends the block, once that line has its own end. */
  private endOfBlock(text: string): number | undefined {
    const closing = new RegExp(`\\n(?:[^\\S\\n]|>)*${this.fence}+[^\\S\\n]*(?=\\n)`, "g");
    closing.lastIndex = this.readTo;
    if (closing.test(text)) return closing.lastIndex;
    this.readTo = Math.max(this.readTo, text.lastIndexOf("\n"));
    return undefined;
  }
}

export class CallWatch {
  private text = "";
  private readonly code = new Code();
  /** Up to here the client may get the text. */
  private sent = 0;
  /** Shorter than this it is not worth looking again. That keeps the time linear. */
  private nextLook = 0;
  /** Where the reader saw calls, in how much of the text, and when it reads again. */
  private readonly seen = { starts: new Set<number>(), length: 0, next: 0 };
  /** Behind the calls that were passed last. */
  private passed = 0;
  /** Up to here the reader has said which calls run. */
  private complete = 0;

  private parameters = { from: 0, end: 0 };
  /** Behind each bracket that was read, or "none" when a broken string comes first. */
  private readonly jsonEnds = new Map<number, Start>();

  constructor(private readonly toolOf: ToolOf) {}

  /** Up to where the client may get this text, which is the last one with more behind it. */
  release(text: string): number {
    if (text.length < this.nextLook) return this.sent;
    this.text = text;
    this.parameters = { from: 0, end: 0 };
    const isCall = (at: number, end: number): boolean => {
      if (this.canRun(at, end)) return true;
      this.complete = end;
      return false;
    };
    let from = this.find(this.sent, isCall);
    while (from < text.length) {
      const codeEnd = this.code.endAround(from, text);
      if (codeEnd === undefined) break;
      from = this.find(codeEnd, isCall);
    }
    // Spaces, closing tags and control tokens before the first word may as well stand before a call.
    if (this.sent > 0 || !isWordless(text.slice(0, from).replace(HALF_END, ""))) this.sent = from;
    const waiting = text.length - this.sent;
    this.nextLook = waiting < 1000 ? 0 : text.length + waiting / 8;
    return this.sent;
  }

  /** The client has all of the text up to there. */
  skip(length: number): void {
    this.sent = length;
    this.nextLook = 0;
  }

  /** The first place from here on where a call can begin, or that this says it of. */
  private find(from: number, isCall: (at: number, end: number) => boolean): number {
    const { text } = this;
    MARK.lastIndex = from;
    for (let mark = MARK.exec(text); mark; mark = MARK.exec(text)) {
      const at = mark.index;
      this.passed = at + 1;
      // All tokens in a row stand before the same place.
      const first = endOf(TOKENS, text, at) ?? at;
      const end = at < this.complete ? this.complete : this.startOfLine(first);
      // Words behind the last of these calls hold for all of them on this line.
      const hasPassed = end === "none" && this.passed > at + 1;
      const behind = hasPassed ? Math.min(this.passed, endOfLine(text, at)) : 0;
      if (end === "open" || (end !== "none" && isCall(at, end))) return at;
      MARK.lastIndex = Math.max(at + 1, first, behind);
    }
    return text.length;
  }

  /**
   * Whether the reader sees a call there. It gets the text up to the next beginning of a call,
   * because the first half of that says nothing yet. So a no is final.
   */
  private canRun(at: number, end: number): boolean {
    const { text, seen } = this;
    const length = text.lastIndexOf("\n");
    if (length >= seen.next) {
      seen.next = (length * 9) / 8;
      const lines = text.slice(0, text.lastIndexOf("\n", this.find(end, () => false) - 1) + 1);
      seen.starts = new Set(placesOfCalls(lines, this.toolOf).map(({ start }) => start));
      seen.length = lines.length;
    }
    return (
      end > seen.length || seen.starts.has(at) || seen.starts.has(endOf(TOKENS, text, at) ?? at)
    );
  }

  /** Calls that share a line: behind the last one, once the line has its end. */
  private startOfLine(at: number): Start {
    const { text } = this;
    let next = at;
    if (next === text.length) return "open";
    for (let isFirst = true; ; isFirst = false) {
      const end = this.startOf(next, isFirst);
      if (typeof end !== "number") return end;
      this.passed = end;
      const lineEnd = endOf(LINE_REST, text, end) ?? end;
      if (this.isCut(lineEnd)) return "open";
      if (text[lineEnd] === "\n") return end;
      next = endOf(BETWEEN_CALLS, text, end) ?? end;
      if (this.isCut(next)) return "open";
    }
  }

  /** Whether the text ends here, or in a tag that begins here. */
  private isCut(at: number): boolean {
    return at === this.text.length || endOf(HALF_TAG, this.text, at) !== undefined;
  }

  private startOf(at: number, isFirst: boolean): Start {
    const { text } = this;
    const list = endOf(LIST_NAME, text, at);
    if (list !== undefined) return list === text.length ? "open" : this.listAt(list - 1, true, 0);
    if (text[at] === "<" || endOf(WRAPPER, text, at) !== undefined) return this.tagAt(at, 0);
    const isOnLine = isFirstOnLine(text, at);
    if (isFirst && !isOnLine) return "none";
    return (isOnLine ? this.blockAt(at) : undefined) ?? this.jsonAt(at, false, 0);
  }

  private tagAt(at: number, depth: number): Start {
    const { text } = this;
    const inside = endOf(WRAPPER, text, at);
    if (inside === text.length) return "open";
    if (inside) return depth > 1 ? "none" : this.callsIn(inside, WRAPPER_END, depth + 1);
    FUNCTION.lastIndex = at;
    const found = FUNCTION.exec(text);
    if (!found) return "none";
    const end = FUNCTION.lastIndex;
    if (end === text.length && text[end - 1] !== ">") return "open";
    if (!this.toolOf(found[1])) return "none";
    const body = endOf(SPACES, text, end) ?? end;
    if (body === text.length) return "open";
    const parameter = endOf(PARAMETER, text, body);
    if (parameter !== undefined) return this.endOfParameters(parameter);
    const last = text[body] === "{" ? this.endOfJson(body) : end;
    if (typeof last !== "number") return last;
    if (this.isCut(endOf(SPACES, text, last) ?? last)) return "open";
    return endOf(FUNCTION_END, text, last) ?? last;
  }

  private endOfParameters(from: number): Start {
    const { text, parameters } = this;
    // The functions before the same end are read once.
    if (from >= parameters.from && from < parameters.end) return parameters.end;
    PARAMETERS_END.lastIndex = from;
    for (let last = PARAMETERS_END.exec(text); last; last = PARAMETERS_END.exec(text)) {
      const end = PARAMETERS_END.lastIndex;
      const isClosed = last[1] || last[2];
      // Without its own closing tag the value can end here or still go on.
      if (!isClosed && endOf(LINE_END, text, end) !== undefined) return "open";
      if (isClosed) {
        this.parameters = { from, end };
        return end;
      }
      if (last[0] === "") PARAMETERS_END.lastIndex++;
    }
    return "open";
  }

  /** The calls in a tag or a block, with its end. */
  private callsIn(from: number, closing: RegExp, depth: number): Start {
    const { text } = this;
    const isTagged = depth > 0;
    let end: number | undefined;
    /** Behind the first calls that have their lines to themselves. */
    let firstLine: number | undefined;
    for (let next = endOf(SPACES, text, from) ?? from; ; ) {
      if (next === text.length || (end !== undefined && this.isCut(next))) return "open";
      const closed = end && endOf(closing, text, closing === BLOCK_END ? next : end);
      if (closed) return closed;
      const isTag = text[next] === "<" || endOf(WRAPPER, text, next) !== undefined;
      // Behind a call the fence ends a block around the tag.
      const block = isTagged && !isTag && end === undefined ? this.blockAt(next) : undefined;
      const part = isTag ? this.tagAt(next, depth) : (block ?? this.jsonAt(next, isTagged, 0));
      if (part === "open") return part;
      if (part === "none") {
        const isHalfFence = /^(?:`{1,2}|~{1,2})$/.test(text.slice(next, next + 3));
        return isHalfFence ? "open" : (firstLine ?? end ?? "none");
      }
      end = part;
      if (endOf(LINE_END, text, end) !== undefined) firstLine ??= end;
      next = endOf(BETWEEN_CALLS, text, end) ?? end;
    }
  }

  private blockAt(at: number): Start | undefined {
    const inside = endOf(FENCE, this.text, at);
    if (inside === undefined) return undefined;
    return inside === this.text.length ? "open" : this.callsIn(inside, BLOCK_END, 0);
  }

  private jsonAt(at: number, isTagged: boolean, depth: number): Start {
    if (this.text[at] === "[") return this.listAt(at, isTagged, depth);
    return this.text[at] === "{" ? this.objectAt(at, isTagged, depth) : "none";
  }

  private listAt(at: number, isTagged: boolean, depth: number): Start {
    const { text } = this;
    for (let next = at + 1, isEmpty = true; ; isEmpty = false) {
      next = endOf(COMMAS, text, next) ?? next;
      if (next === text.length) return "open";
      if (text[next] === "]" && !isEmpty) return next + 1;
      const end = text[next] === "{" ? this.objectAt(next, isTagged, depth + 1) : "none";
      if (typeof end !== "number") return end;
      next = end;
    }
  }

  /** An object that is a call, or a message that holds calls. */
  private objectAt(at: number, isTagged: boolean, depth: number): Start {
    const { text } = this;
    // More objects are never around the name of a tool.
    if (depth > 3) return this.endOfJson(at);
    for (let next = at + 1; ; ) {
      next = endOf(COMMAS, text, next) ?? next;
      if (next === text.length) return "open";
      if (text[next] === "}") return next + 1;
      KEY.lastIndex = next;
      const key = KEY.exec(text)?.[1];
      if (key === undefined) return endOf(HALF_KEY, text, next) === undefined ? "none" : "open";
      if (!isTagged && !CALL_KEYS.has(key) && !MESSAGE_KEYS.has(key)) return "none";
      const end = this.valueOf(key, KEY.lastIndex, isTagged, depth);
      if (typeof end !== "number") return end;
      next = end;
    }
  }

  private valueOf(key: string, at: number, isTagged: boolean, depth: number): Start {
    const { text } = this;
    const first = text[at];
    if (first === undefined) return "open";
    if (first === "{" && INNER_KEYS.has(key)) return this.objectAt(at, isTagged, depth + 1);
    if (first === "[" && key === "tool_calls") return this.listAt(at, isTagged, depth + 1);
    if (first === "{" || first === "[") return this.endOfJson(at);
    const end = endOf(first === '"' ? STRING : SCALAR, text, at);
    if (end === undefined) return endOf(HALF_STRING, text, at) === undefined ? "none" : "open";
    if (first !== '"') return end === text.length ? "open" : end;
    const value = text.slice(at + 1, end - 1);
    if ((key === "name" || key === "tool") && !this.toolOf(value)) return "none";
    if (key === "type" && !CALL_TYPES.includes(value)) return "none";
    return key === "content" && value !== "" && !isTagged ? "none" : end;
  }

  /** Any object or list. What is in it is read once for all: a string that is broken ends none. */
  private endOfJson(at: number): Start {
    const { text, jsonEnds } = this;
    const known = jsonEnds.get(at);
    if (known !== undefined) return known;
    const marks = /["{}[\]]/g;
    marks.lastIndex = at;
    const open: number[] = [];
    for (let mark = marks.exec(text); mark; mark = marks.exec(text)) {
      if (mark[0] === '"') {
        const end = endOf(STRING, text, mark.index);
        if (end === undefined) {
          if (endOf(HALF_STRING, text, mark.index) !== undefined) return "open";
          for (const start of open) jsonEnds.set(start, "none");
          return "none";
        }
        marks.lastIndex = end;
      } else if (mark[0] === "{" || mark[0] === "[") open.push(mark.index);
      else {
        jsonEnds.set(open.pop() ?? at, marks.lastIndex);
        if (open.length === 0) return marks.lastIndex;
      }
    }
    return "open";
  }
}

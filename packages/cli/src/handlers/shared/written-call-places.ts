/**
 * Where a call that a model wrote into its text may stand.
 *
 * The words around a call can warn against it, and a call inside of something else is a part of
 * that. So a call counts only when it stands apart, and in doubt it is text:
 *
 * - Nothing between two brackets or two tags is a call, whatever else is there. A list of nothing
 *   but calls, and a tag that only says that calls follow, are still calls. A bracket or another
 *   form of a call that was cut off reaches to the next empty line.
 * - JSON without tags has its lines to itself, or shares them only with other calls.
 * - Tags can have words before them on their line, but none behind them. A function whose value has
 *   no end takes all that follows, so it has to begin its line.
 * - A code block counts when it is JSON or has no named language, and holds nothing but calls.
 * - Nothing in inline code is a call, and the definition of a tool is none.
 *
 * Every form is read at its place, up to its own end: JSON to the bracket that closes it, a function
 * in tags to the end of its last value.
 */

type Fields = Record<string, unknown>;

export interface WrittenCall {
  name: string;
  arguments: Fields;
  form: "function" | "tool_call" | "json";
}

/** A part of the text that is nothing but calls. */
export interface Place {
  start: number;
  end: number;
  calls: WrittenCall[];
  /** Tags say that it is a call, so words can stand before it. */
  hasTags: boolean;
  /**
   * Nothing in the value of a parameter is escaped, so a closing tag that comes later can be the
   * real end of a value: any closing tag when the value has none of its own, also one of a wrapper
   * when that is what ends it, else only the whole end of a function, or one more parameter.
   */
  endsAt?: "wrapper" | "tag" | "function";
  /** Where a value begins that nothing closes before the next call. */
  openValue?: number;
  /** What ends that value is the tag of a function that does not run. */
  isBeforeOther?: boolean;
}

/** A complete call, complete JSON or a code block. Nothing in it is the partner of a mark outside. */
interface Part {
  start: number;
  end: number;
}

/** What begins at a mark: a place of calls, or else where the text goes on behind it. */
type Reading = Place | number;

/** Takes a name as the model wrote it, and gives the name of the tool when there is one. */
export type ToolOf = (name: string) => string | undefined;

/** Tags that only say that calls follow. */
export const WRAPPERS = [
  ...["tool_call", "tool_calls", "function_call", "function_calls"],
  ...["tools", "toolcall"],
];
const WRAPPER = WRAPPERS.join("|");
/** In these also an object with a name alone, or with a key that is not known, is a call. */
const CALL_TAGS = new Set(["tool_call", "toolcall", "[tool_request]"]);
/** The end of these, or of a part of a function. */
const CLOSING = `</(?:function|parameter|${WRAPPER})>|\\[END_TOOL_REQUEST\\]`;
/** What a chat template puts around calls is no word. */
export const TOKEN = "<[|｜][^|｜<>\\n]{1,64}[|｜]>|</?s>|\\[TOOL_CALLS\\]";
const LINE_START = new RegExp(`(?<=^(?:[^\\S\\n]|${TOKEN})*)`, "my");
/** A closing tag or a closing bracket too many is no word either. */
const REST_OF_LINE = `[^\\S\\n]*[}\\]]?(?:[^\\S\\n]|${CLOSING}|${TOKEN})*`;
export const LINE_REST = new RegExp(REST_OF_LINE, "iy");
export const LINE_END = new RegExp(`${REST_OF_LINE}(?:\\n|$)`, "iy");
export const BETWEEN_CALLS = new RegExp(`(?:[\\s,]|${TOKEN})*`, "y");
const WORDLESS = new RegExp(`^(?:[\\s,}\\]]|${CLOSING}|${TOKEN})*$`, "i");
export const WRAPPER_END = new RegExp(
  `\\s*[}\\]]?\\s*(?:</(?:${WRAPPER})>|\\[END_TOOL_REQUEST\\])`,
  "iy"
);
export const FUNCTION_END = /\s*(?:<\/function>|(?=<\/tool_call>))/iy;
const PARAMETER = /<parameter=/iy;
/** In front of a list this word says that calls follow. */
const LIST_NAME = /(?<=\bfunctools)(?=\[)/y;
export const SPACES = /\s*/y;
export const STRING = /"(?:[^"\\\n]|\\.)*"/y;
/** What makes a function tag something else than a call without arguments. */
const OTHER_BODY = /[{[]|<(?!function=|tool_call>)/iy;

const BLOCK_START = /(`{3,}|~{3,})[^\S\n]*(?:json)?\s*/iy;
/** A fence with a language in front of the end begins another block. */
export const BLOCK_END = /(`{3,}|~{3,})(?![`~]|[^\S\n]*[a-z])/iy;
/** Where a block can begin: a mark of a list or a quote makes it a part of that. */
export const BLOCK_LINE =
  /(?<=(?:^|<parameter=[^<>\s]*>)(?:[^\S\n]|<[|｜][^|｜<>\n]{1,64}[|｜]>|[-*+>]|\d+[.)])*)/imy;
/** A fence in the text of a call, with what stands behind it on the line. */
const FENCE_LINE = /(?:^|>)[^\S\n]*(`{3,}|~{3,})([^\n]*)/gm;
/** A fence that can end a block. */
const BARE_FENCE = /(?:`{3,}|~{3,})[^\S\n]*(?:\n|$)/y;
/** What stands behind a fence that opens a block. Behind one that ends it, words can follow. */
export const LANGUAGE = /^(?:\w[\w+-]*|\s*json)\s*$/i;

const ARGUMENT_KEYS = ["arguments", "input", "parameters", "tool_input"];
/** In more brackets than this that hold no JSON, none is looked for. It keeps the time linear. */
const MOST_BROKEN = 4;
export const CALL_KEYS = new Set([
  ...["name", "tool", "type", "id", "call_id", "index", "function", "tool_call"],
  ...ARGUMENT_KEYS,
]);
export const CALL_TYPES: unknown[] = [
  undefined,
  "tool_use",
  "tool_call",
  "function",
  "function_call",
];

/** Behind the pattern when it fits at this place. The pattern is sticky. */
export function endOf(pattern: RegExp, text: string, at: number): number | undefined {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : undefined;
}

/** The places of the calls that run, in their order. */
export function placesOfCalls(text: string, toolOf: ToolOf): Place[] {
  const parts = new PlaceReader(text, (name) => name).findParts();
  return standingApart(text, new PlaceReader(text, toolOf, parts).readAll());
}

/** Whether the text has the tag of a function, or complete JSON, with the name of a tool. */
export function namesCall(text: string, toolOf: ToolOf): boolean {
  const ends = endsOfBrackets(text, []);
  const names = /<function=([^<>\s]*)>|"(?:name|tool)"\s*:\s*"([^"\\]*)"|\{/gi;
  let bracket = -1;
  for (const { 0: found, 1: inTag, 2: inJson, index } of text.matchAll(names)) {
    if (found === "{") bracket = index;
    else if (toolOf(inTag ?? inJson) && (inTag || ends.get(bracket) !== undefined)) return true;
  }
  return false;
}

/** Whether this text between calls says nothing. */
export function isWordless(text: string): boolean {
  return WORDLESS.test(text);
}

/** The places that share their lines only with each other, but for words before a tag. */
function standingApart(text: string, places: Place[]): Place[] {
  const isTogether = (one: Place, next: Place) =>
    endOf(BETWEEN_CALLS, text, one.end) === next.start &&
    /,|^[^\n]*$/.test(text.slice(one.end, next.start));
  const apart: Place[] = [];
  for (let from = 0; from < places.length; ) {
    let to = from + 1;
    while (to < places.length && isTogether(places[to - 1], places[to])) to++;
    const group = places.slice(from, to);
    from = to;
    const { end, isBeforeOther } = places[to - 1];
    if (!isBeforeOther && endOf(LINE_END, text, end) === undefined) continue;
    if (isFirstOnLine(text, group[0].start)) apart.push(...group);
    else if (group.every(({ openValue }) => openValue === undefined)) {
      const first = group.findIndex(({ hasTags }) => hasTags);
      if (first >= 0) apart.push(...group.slice(first));
    }
  }
  return apart;
}

export function isFirstOnLine(text: string, start: number): boolean {
  return endOf(LINE_START, text, start) !== undefined;
}

class PlaceReader {
  private readonly places: Place[] = [];
  private readonly brackets: Map<number, number | undefined>;
  private readonly tags: Tags;
  /** Marks of inline code in this paragraph, by their length, with how many places are before. */
  private readonly inline = new Map<number, number>();
  private lastMarks = 0;
  /** The end of the last value that nothing closes. */
  private valueEnd = -1;
  /** How many wrappers are around the place that is read. */
  private depth = 0;

  constructor(
    private readonly text: string,
    private readonly toolOf: ToolOf,
    parts: Part[] = []
  ) {
    this.brackets = endsOfBrackets(text, parts);
    this.tags = new Tags(text, parts);
  }

  /** The parts of the text, whatever they stand in. */
  findParts(): Part[] {
    const { text, brackets } = this;
    const parts: Part[] = [];
    const marks = /[{[]|<function=|`{3,}|~{3,}/gi;
    /** The ends of the brackets around this place that hold no JSON. */
    const broken: number[] = [];
    for (let mark = marks.exec(text); mark; mark = marks.exec(text)) {
      const start = mark.index;
      const isBracket = mark[0] === "{" || mark[0] === "[";
      while (broken[broken.length - 1] <= start) broken.pop();
      const isTooDeep = broken.length >= MOST_BROKEN;
      let end: number | undefined;
      if (isBracket) {
        const closedAt = isTooDeep ? undefined : brackets.get(start);
        if (closedAt !== undefined && parseJson(text.slice(start, closedAt)) === undefined)
          broken.push(closedAt);
        else end = closedAt;
      } else if (mark[0][0] === "<") {
        const tag = isTooDeep ? undefined : this.tags.at(start);
        const call = tag && this.readFunction(tag);
        if (typeof call === "object" && call.openValue === undefined) end = call.end;
      } else end = endOfOtherBlock(text, start, marks.lastIndex);
      if (end === undefined) continue;
      const functionEnd = end === text.length ? endOfOuterFunction(text, start) : undefined;
      parts.push({ start, end: functionEnd ?? end });
      if (functionEnd !== undefined) break;
      marks.lastIndex = end;
    }
    return parts;
  }

  readAll(): Place[] {
    const { text, places } = this;
    const marks = /[<{[`~]/g;
    /** The last sign of each kind that a value goes on up to there. */
    const strays = { wrapper: -1, tag: -1, function: -1, fence: -1 };
    /** Behind the last call there are no words up to here. */
    let wordlessTo = 0;
    /** Whether the parameters that follow belong to a function that is no call. */
    let isInOther = false;
    for (let mark = marks.exec(text); mark; mark = marks.exec(text)) {
      const start = mark.index;
      const found = this.read(start);
      if (typeof found === "number") {
        marks.lastIndex = found;
        if (endOf(BARE_FENCE, text, start) && isFirstOnLine(text, start)) strays.fence = start;
        if (found === text.length && endOfOuterFunction(text, start) !== undefined)
          strays.function = start;
        if (endOf(/<\/(?:parameter|function)>/iy, text, start)) strays.wrapper = strays.tag = start;
        // Directly behind a call it is the end of that.
        else if (endOf(WRAPPER_END, text, start)) {
          const from = Math.max(wordlessTo, places[places.length - 1]?.end ?? 0);
          if (isWordless(text.slice(from, start))) wordlessTo = found;
          else strays.wrapper = start;
        }
        if (endOf(/<\/parameter>\s*<\/function>/iy, text, start)) strays.function = start;
        if (endOf(/<function=/iy, text, start)) {
          isInOther = true;
          const last = places[places.length - 1];
          if (last?.openValue !== undefined && last.end === start) last.isBeforeOther = true;
        } else if (!isInOther && endOf(PARAMETER, text, start)) strays.function = start;
        continue;
      }
      isInOther = false;
      if (found.openValue === undefined) {
        marks.lastIndex = found.end;
        if (start >= this.valueEnd) places.push(found);
      } else {
        // What begins in such a value can go on around the next call.
        marks.lastIndex = found.openValue;
        if (start < this.valueEnd || !this.isBeginning(start)) continue;
        places.push(found);
        this.valueEnd = found.end;
      }
    }
    // A place before such a tag can be a part of the value that ends there.
    let unclear = -1;
    return places.filter(({ start, end, endsAt }) => {
      if (endsAt) unclear = Math.max(unclear, strays[endsAt]);
      // The tag that ends the value can be an example in a block that ends behind it.
      if (endsAt && strays.fence >= end && endsInBlock(text.slice(start, end)))
        unclear = Math.max(unclear, strays.fence);
      return start > unclear;
    });
  }

  /** Whether nothing but other calls stands before this place on its line. */
  private isBeginning(start: number): boolean {
    const last = this.places[this.places.length - 1];
    return (
      isFirstOnLine(this.text, start) ||
      (last && endOf(BETWEEN_CALLS, this.text, last.end) === start)
    );
  }

  private read(start: number): Reading {
    const mark = this.text[start];
    if (mark === "<" || this.tags.at(start)) return this.readTag(start);
    if (mark === "{" || mark === "[") return this.readJson(start, false);
    return this.readMarks(start, mark);
  }

  /** Backticks or waves: a block, or the marks of inline code. */
  private readMarks(start: number, mark: string): Reading {
    const { text, inline } = this;
    let end = start + 1;
    while (text[end] === mark) end++;
    const length = end - start;
    this.moveInline(start);

    const isBacktick = mark === "`";
    const lineEnd = endOf(/[^\n`]*/y, text, end) ?? end;
    const endsInline = isBacktick && inline.has(length) && !LANGUAGE.test(text.slice(end, lineEnd));
    if (length >= 3 && !endsInline) {
      const block = isFirstOnLine(text, start) ? this.readBlock(start) : undefined;
      const blockEnd = block ?? endOfOtherBlock(text, start, end);
      if (blockEnd !== undefined) {
        inline.clear();
        return blockEnd;
      }
    }
    if (!isBacktick) return end;
    const inlineEnd = inline.has(length) ? undefined : endOfInline(text, end, length);
    if (inlineEnd === undefined) this.passInline(length);
    return inlineEnd ?? end;
  }

  /** Inline code does not reach over an empty line. */
  private moveInline(to: number): void {
    if (/\n[^\S\n]*\n/.test(this.text.slice(this.lastMarks, to))) this.inline.clear();
    this.lastMarks = to;
  }

  /** What stands between two equal marks is code, also over a line end. */
  private passInline(length: number): void {
    const before = this.inline.get(length);
    if (before === undefined) this.inline.set(length, this.places.length);
    else {
      this.places.splice(before);
      // Longer marks can be fences too, so which two belong together is not clear.
      if (length < 3) this.inline.delete(length);
    }
  }

  /** undefined: something in the block is no call. */
  private readBlock(start: number): Place | undefined {
    const { text } = this;
    BLOCK_START.lastIndex = start;
    const fence = BLOCK_START.exec(text)?.[1] ?? "";
    const { calls, end, endsAt, openValue } = this.readCalls(BLOCK_START.lastIndex);
    if (calls.length === 0) return undefined;
    // Such a value takes the fence that ends the block, and the calls behind it.
    if (openValue !== undefined && (end < text.length || text.includes(fence, openValue)))
      return undefined;
    BLOCK_END.lastIndex = endOf(BETWEEN_CALLS, text, end) ?? end;
    const isCut = BLOCK_END.lastIndex === text.length;
    if (!isCut && !BLOCK_END.exec(text)?.[1].startsWith(fence)) return undefined;
    const blockEnd = isCut ? text.length : BLOCK_END.lastIndex;
    return { start, end: blockEnd, calls, hasTags: false, endsAt, openValue };
  }

  /** The calls from this place on, up to the first thing that is none. */
  private readCalls(from: number, wrapper?: string): Place {
    const { text } = this;
    const all: Place = { start: from, end: from, calls: [], hasTags: true };
    for (let at = endOf(SPACES, text, from) ?? from; all.openValue === undefined; ) {
      let part: Reading | undefined;
      if (text[at] === "<" || this.tags.at(at)) part = this.readTag(at);
      else if (text[at] === "{" || text[at] === "[")
        part = this.readJson(at, wrapper !== undefined && CALL_TAGS.has(wrapper));
      // Behind a call the fence ends a block around the wrapper.
      else if (wrapper && all.calls.length === 0 && endOf(BLOCK_START, text, at))
        part = this.readBlock(at);
      if (part === undefined || typeof part === "number") return all;
      all.calls.push(...part.calls);
      if (part.endsAt === "wrapper" || all.endsAt === undefined || all.endsAt === "function")
        all.endsAt = part.endsAt ?? all.endsAt;
      all.openValue = part.openValue;
      all.end = part.end;
      at = endOf(BETWEEN_CALLS, text, all.end) ?? all.end;
    }
    return all;
  }

  private readTag(start: number): Reading {
    const { text } = this;
    const tag = this.tags.at(start);
    if (!tag) return start + 1;
    const { kind, end, closedAt } = tag;
    const call = tag.isWrapper ? this.readWrapper(tag) : this.readFunction(tag);
    if (call) return call;
    if (closedAt !== undefined) return closedAt;
    const isOtherCall = kind === "function" || kind === "tool_call";
    return isOtherCall && isFirstOnLine(text, start) ? endOfParagraph(text, end) : end;
  }

  /** undefined: it holds something that is no call. */
  private readWrapper(tag: Tag): Place | undefined {
    if (this.depth > 1) return undefined;
    this.depth++;
    const all = this.readCalls(tag.end, tag.kind);
    this.depth--;
    if (all.calls.length === 0) return undefined;
    const end = endOf(WRAPPER_END, this.text, all.end);
    if (end === undefined && (tag.closedAt ?? 0) > all.end) return undefined;
    return { ...all, start: tag.start, end: end ?? all.end };
  }

  /** undefined: it is no call, or its end is not clear. */
  private readFunction(tag: Tag): Reading | undefined {
    const { text } = this;
    const name = tag.kind === "function" && tag.name && this.toolOf(tag.name);
    if (!name) return undefined;
    const call: WrittenCall = { name, arguments: {}, form: "function" };
    const { start } = tag;
    const body = endOf(SPACES, text, tag.end) ?? tag.end;

    const read = this.tags.readParameters(body);
    if (read) {
      call.arguments = read.values;
      const end = endOf(FUNCTION_END, text, read.end);
      const place: Place = { start, end: end ?? read.end, calls: [call], hasTags: true };
      if (read.isClosed) return { ...place, endsAt: "function" };
      const isInWrapper = endOf(WRAPPER_END, text, read.end) !== undefined;
      const openValue = end === undefined ? body + 1 : undefined;
      return { ...place, endsAt: isInWrapper ? "wrapper" : "tag", openValue };
    }
    // The call behind a value whose end is not clear can be a part of it.
    if (tag.closedAt !== undefined && endOf(PARAMETER, text, body))
      return endOfLine(text, tag.closedAt);
    if (text[body] === "{" && this.brackets.get(body) !== undefined)
      return this.readJsonFunction(tag, call, body);
    const end = endOf(FUNCTION_END, text, tag.end);
    if (end !== undefined) return { start, end, calls: [call], hasTags: true };
    // Without anything in it the tag can as well be a word, so it has its line to itself.
    const isAlone =
      tag.closedAt === undefined &&
      isFirstOnLine(text, start) &&
      endOf(LINE_END, text, tag.end) !== undefined &&
      endOf(OTHER_BODY, text, body) === undefined;
    return isAlone ? { start, end: tag.end, calls: [call], hasTags: false } : undefined;
  }

  /** The JSON in the tag of a function is its arguments, or a call itself. */
  private readJsonFunction(tag: Tag, call: WrittenCall, body: number): Place | undefined {
    const { text } = this;
    const json = this.readJson(body, true);
    const jsonEnd = this.brackets.get(body) ?? body;
    const end = endOf(FUNCTION_END, text, jsonEnd);
    const place: Place = { start: tag.start, end: end ?? jsonEnd, calls: [call], hasTags: true };
    const args = parseJson(text.slice(body, jsonEnd));
    if (isArguments(args)) {
      call.arguments = args;
      return end === undefined ? undefined : place;
    }
    const isClear = end !== undefined || isFirstOnLine(text, tag.start);
    return typeof json !== "number" && isClear ? { ...place, calls: json.calls } : undefined;
  }

  /** One call, or a list of nothing but calls. */
  private readJson(start: number, isTagged: boolean): Reading {
    const { text, brackets } = this;
    const end = brackets.get(start);
    if (end === undefined) {
      if (!brackets.has(start)) return start + 1;
      const isJson = isFirstOnLine(text, start);
      return this.endOfOpened(start, isJson ? endOfParagraph(text, start) : endOfLine(text, start));
    }
    const value = parseJson(text.slice(start, end));
    const hasTags = endOf(LIST_NAME, text, start) !== undefined;
    const calls: WrittenCall[] = [];
    for (const entry of entriesOf(value)) {
      const call = this.callOf(entry, isTagged || hasTags);
      if (!call) return this.endOfOpened(start, end);
      calls.push(call);
    }
    if (calls.length === 0) return end;
    return { start: hasTags ? start - "functools".length : start, end, calls, hasTags };
  }

  /** Behind all that opens in this part, also when its end is behind the end of the part. */
  private endOfOpened(start: number, end: number): number {
    let last = end;
    for (let at = start; at < last; at++) {
      const isTag = this.text[at] === "<";
      last = Math.max(last, (isTag ? this.tags.at(at)?.closedAt : this.brackets.get(at)) ?? 0);
    }
    return last;
  }

  private callOf(value: unknown, isTagged: boolean): WrittenCall | undefined {
    if (!isObject(value)) return undefined;
    const inner = innerOf(value);
    const keys = Object.keys({ ...value, ...inner });
    // A tag says that a call is meant, also when it has a key that is not known.
    if (!isTagged && !keys.every((key) => CALL_KEYS.has(key))) return undefined;
    if (!CALL_TYPES.includes(value.type) || !CALL_TYPES.includes(inner.type)) return undefined;
    const { arguments: first, input, parameters } = inner;
    const own = first ?? input ?? value.tool_input;
    // Only the definition of a tool has these.
    if (hasSchema(inner) || (keys.includes("description") && own === undefined)) return undefined;
    const given = own ?? parameters ?? (isTagged ? {} : undefined);
    const args = typeof given === "string" ? parseJson(given || "{}") : given;
    const name = inner.name ?? value.tool;
    const tool = typeof name === "string" ? this.toolOf(name) : undefined;
    if (!tool || !isObject(args)) return undefined;
    return { name: tool, arguments: args, form: isTagged ? "tool_call" : "json" };
  }
}

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** undefined: it is not well formed. */
function parseJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** Whether the JSON in the tag of a function can be its arguments: no other call, no definition. */
function isArguments(value: unknown): value is Fields {
  if (!isObject(value) || isSchema(value) || hasSchema(value)) return false;
  const all = { ...value, ...innerOf(value) };
  return !("name" in all || "tool" in all) || !ARGUMENT_KEYS.some((key) => key in all);
}

/** What has to be a call each: also what a message of the model holds, when it holds only calls. */
function entriesOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!isObject(value)) return [value];
  const { role, content, ...message } = value;
  if (Object.keys(message).length === 1 && (content ?? "") === "") {
    if (Array.isArray(message.tool_calls)) return message.tool_calls;
    if (message.function_call) return [message.function_call];
  }
  return [value];
}

/** The object that holds the call itself, when this one is only something around it. */
function innerOf(value: Fields): Fields {
  return [value.function, value.tool_call].find(isObject) ?? value;
}

function hasSchema({ parameters, input_schema, inputSchema }: Fields): boolean {
  return [parameters, input_schema, inputSchema].some(isSchema);
}

/** "parameters" is a name for arguments, and for what the definition of a tool allows. */
function isSchema(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { type, properties } = value;
  if (type === undefined) {
    if (!isObject(properties)) return false;
    return Object.values(properties).every((one) => isObject(one) && one.type !== undefined);
  }
  if (typeof type !== "string" || type.toLowerCase() !== "object") return false;
  const isMarked = ["properties", "additionalProperties", "required"].some((key) => key in value);
  return isMarked || Object.keys(value).length === 1;
}

/**
 * Behind a block that is no call: at a line with nothing but marks, not fewer than in front, or at
 * the end of the text. undefined: these marks open no block.
 */
function endOfOtherBlock(text: string, start: number, marksEnd: number): number | undefined {
  const mark = text[start];
  if (endOf(BLOCK_LINE, text, start) === undefined) return undefined;
  const lineEnd = endOfLine(text, marksEnd);
  if (mark === "`" && text.slice(marksEnd, lineEnd).includes(mark)) return undefined;
  const closing = new RegExp(`\\n(?:[^\\S\\n]|>)*(${mark}+)[^\\S\\n]*(?=\\n|$)`, "g");
  closing.lastIndex = lineEnd;
  for (let found = closing.exec(text); found; found = closing.exec(text)) {
    if (found[1].length >= marksEnd - start) return closing.lastIndex;
  }
  return text.length;
}

/** Where a function ends behind this place that began before it: in a block that has no end. */
function endOfOuterFunction(text: string, from: number): number | undefined {
  const tags = /<function=|<\/parameter>\s*<\/function>/gi;
  tags.lastIndex = from;
  let depth = 0;
  for (let tag = tags.exec(text); tag; tag = tags.exec(text)) {
    if (tag[0][1] !== "/") depth++;
    else if (depth-- === 0) return tag.index;
  }
  return undefined;
}

/** Whether a block is still open where the text of a call ends. */
function endsInBlock(call: string): boolean {
  let open: string | undefined;
  for (const [, marks, rest] of call.matchAll(FENCE_LINE)) {
    if (open === undefined) open = rest.includes("`") ? undefined : marks;
    else if (marks.startsWith(open) && /^\s*(?:<\/|$)/.test(rest)) open = undefined;
  }
  return open !== undefined;
}

/** Behind the next marks of this length on the line. */
export function endOfInline(text: string, from: number, length: number): number | undefined {
  const marks = /`+|\n/g;
  marks.lastIndex = from;
  for (let found = marks.exec(text); found && found[0] !== "\n"; found = marks.exec(text)) {
    if (found[0].length === length) return marks.lastIndex;
  }
  return undefined;
}

export function endOfLine(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end < 0 ? text.length : end;
}

/** The next empty line. */
function endOfParagraph(text: string, from: number): number {
  const empty = /\n[^\S\n]*\n/g;
  empty.lastIndex = from;
  return empty.exec(text)?.index ?? text.length;
}

/** What is open at a place, for each part and for the text outside of all parts. */
class OpenMarks<T> {
  private readonly outside = new Map<string, T[]>();
  private inPart = new Map<string, T[]>();
  private next = 0;

  constructor(private readonly parts: Part[]) {}

  /** What is open where this place is. The places come in their order. */
  at(place: number): Map<string, T[]> {
    const { parts } = this;
    for (; parts[this.next]?.end <= place; this.next++) this.inPart = new Map();
    return parts[this.next]?.start <= place ? this.inPart : this.outside;
  }

  /** Whether a mark from the last place to this end is in one part, or outside of all. */
  isWhole(place: number, end: number): boolean {
    const part = this.parts[this.next];
    return part === undefined || end <= (part.start <= place ? part.end : part.start);
  }
}

function addTo<T>(open: Map<string, T[]>, kind: string, one: T): void {
  const same = open.get(kind);
  if (same) same.push(one);
  else open.set(kind, [one]);
}

/**
 * Behind the partner of each opening bracket, or undefined when it has none. Each kind is counted
 * for itself, so a bracket too many of one kind does not end the other. A quote begins a string only
 * in an open bracket, and the string ends on its line.
 */
function endsOfBrackets(text: string, parts: Part[]): Map<number, number | undefined> {
  const ends = new Map<number, number | undefined>();
  const openMarks = new OpenMarks<number>(parts);
  // A bracket alone in quotes is a word.
  const marks = /\\.|"[{[]"|["{}[\]]/g;
  for (let mark = marks.exec(text); mark; mark = marks.exec(text)) {
    const { 0: found, index } = mark;
    const open = openMarks.at(index);
    if (found === "{" || found === "[") {
      addTo(open, found === "{" ? "}" : "]", index);
      ends.set(index, undefined);
    } else if (found[0] === '"') {
      if (open.get("}")?.length || open.get("]")?.length)
        marks.lastIndex = endOf(STRING, text, index) ?? index + 1;
    } else {
      const start = open.get(found)?.pop();
      if (start !== undefined) ends.set(start, index + 1);
    }
  }
  return ends;
}

/** Marks that close another one than their name says. */
const OPENING = new Map([
  ["-->", "<!--"],
  ["[end_tool_request]", "[tool_request]"],
]);

interface Tag {
  kind: string;
  /** Behind the "=". */
  name?: string;
  start: number;
  end: number;
  /** Behind its closing tag. */
  closedAt?: number;
  /** A closing tag whose opening tag is there. */
  isPartner?: boolean;
  isWrapper: boolean;
}

interface Parameters {
  values: Fields;
  end: number;
  isClosed: boolean;
}

/** All tags of the text, and the values of functions in them. The text is read once for all. */
class Tags {
  private readonly openers = new Map<number, Tag>();
  /** The tags that calls are made of. */
  private readonly ofCalls: Tag[] = [];
  private readonly indexAt = new Map<number, number>();

  constructor(
    private readonly text: string,
    parts: Part[]
  ) {
    const openMarks = new OpenMarks<Tag>(parts);
    const all =
      /<(\/?[\p{L}_｜][\p{L}\p{N}_:.｜-]*)(?:=([^<>\s]*)|\s[^<>]*)?>|<!--|-->|\[(?:END_)?TOOL_REQUEST\]/giu;
    const isWrapper = new RegExp(`^(?:${WRAPPER})$`);
    const isCallEnd = new RegExp(`^/(?:function|parameter|${WRAPPER})$`);
    for (let mark = all.exec(text); mark; mark = all.exec(text)) {
      const { 0: found, 1: word = found, 2: name, index: start } = mark;
      const open = openMarks.at(start);
      if (!openMarks.isWhole(start, start + found.length)) {
        all.lastIndex = start + 1;
        continue;
      }
      const kind = word.toLowerCase();
      // A control token.
      if (kind === "s" || kind === "/s") continue;
      const isBare = found.length === kind.length + 2;
      const opening = OPENING.get(kind) ?? (kind[0] === "/" ? kind.slice(1) : undefined);
      const end = start + found.length;
      const tag: Tag = {
        kind,
        name,
        start,
        end,
        isWrapper: (isBare && isWrapper.test(kind)) || kind === "[tool_request]",
      };
      const isOfFunction = /^(?:function|parameter)$/.test(kind) && name !== undefined;
      const isEnd = isBare && isCallEnd.test(kind);
      if (isOfFunction || tag.isWrapper || isEnd) {
        this.indexAt.set(start, this.ofCalls.length);
        this.ofCalls.push(tag);
      }
      if (opening !== undefined) {
        const opener = open.get(opening)?.pop();
        if (opener) {
          opener.closedAt = end;
          tag.isPartner = true;
        }
      } else {
        this.openers.set(start, tag);
        addTo(open, kind, tag);
      }
    }
  }

  /** The opening tag at this place. */
  at(start: number): Tag | undefined {
    return this.openers.get(start);
  }

  /**
   * The parameters from this place on. Either each value has its closing tag, but for the last one
   * before the end of the function, or none has. undefined: there is none, or it is not clear where
   * a value ends.
   */
  readParameters(start: number): Parameters | undefined {
    const { ofCalls } = this;
    const first = this.indexAt.get(start);
    if (first === undefined || ofCalls[first].kind !== "parameter") return undefined;
    const values: Fields = {};
    for (let parameter = first; ; ) {
      const closing = this.closingOf(parameter);
      if (closing === undefined) {
        const isLast = parameter === first || this.isEndOfLine(parameter + 1);
        return isLast ? this.readOpen(parameter, values) : undefined;
      }
      if (!this.addValue(values, parameter, ofCalls[closing].start)) return undefined;
      parameter = closing + 1;
      if (ofCalls[parameter]?.kind !== "parameter")
        return { values, end: ofCalls[closing].end, isClosed: true };
    }
  }

  /** Whether this tag ends a function, and nothing follows on its line. */
  private isEndOfLine(tag: number): boolean {
    const { kind, end } = this.ofCalls[tag] ?? {};
    return kind === "/function" && endOf(LINE_END, this.text, end) !== undefined;
  }

  /** Spaces and line ends around a value are none of it. false: the parameter has no name. */
  private addValue(values: Fields, parameter: number, end: number): boolean {
    const { name, end: start } = this.ofCalls[parameter];
    if (!name) return false;
    values[name] = this.text.slice(start, end).trim();
    return true;
  }

  /**
   * A closing tag in front of words is a part of the value. Then only the end of the function, or its
   * next parameter, shows where the value ends. With two closing tags in a row it is not clear which
   * one is a part of the value, and with a function tag in it whose tags follow.
   */
  private closingOf(parameter: number): number | undefined {
    const { ofCalls, text } = this;
    let hasClosingTag = false;
    for (let i = parameter + 1; i < ofCalls.length; i++) {
      const { kind, end } = ofCalls[i];
      if (kind === "parameter" || kind === "function") return undefined;
      if (kind !== "/parameter") continue;
      const next = ofCalls[i + 1];
      const isNextToNext = endOf(SPACES, text, end) === (next?.start ?? text.length);
      if (!isNextToNext) hasClosingTag = true;
      else if (next?.kind === "/parameter") return undefined;
      else {
        const isEnd = next?.kind === "/function" || next?.kind === "parameter";
        return !hasClosingTag || isEnd ? i : undefined;
      }
    }
    return undefined;
  }

  /** Whether this closes a wrapper that was never opened, and words follow it. */
  private isInValue(tag: number): boolean {
    const { kind, end, isPartner } = this.ofCalls[tag] ?? {};
    if (end === undefined || isPartner || !/^\/(?!(?:function|parameter)$)/.test(kind ?? ""))
      return false;
    return !isWordless(this.text.slice(end, this.ofCalls[tag + 1]?.start));
  }

  /** Each value ends at the next tag. Another call begins on a line of its own. */
  private readOpen(first: number, values: Fields): Parameters | undefined {
    const { ofCalls, text } = this;
    let next = first;
    while (ofCalls[next]?.kind === "parameter") {
      const last = next++;
      if (this.isInValue(next)) next++;
      if (!this.addValue(values, last, ofCalls[next]?.start ?? text.length)) return undefined;
    }
    if (this.isInValue(next - 1) && ofCalls[next]?.kind[0] === "/") return undefined;
    for (let i = next; i < ofCalls.length && ofCalls[i].kind !== "function"; i++) {
      if (ofCalls[i].kind === "/parameter") return undefined;
    }
    const end = ofCalls[next]?.start ?? text.length;
    const isCall = ofCalls[next] !== undefined && ofCalls[next].kind[0] !== "/";
    return isCall && !isFirstOnLine(text, end) ? undefined : { values, end, isClosed: false };
  }
}

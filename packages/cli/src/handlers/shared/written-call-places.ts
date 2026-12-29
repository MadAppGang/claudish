/**
 * Where a call that a model wrote into its text may stand.
 *
 * The words around a call can warn against it, and a call inside of something else is a part of
 * that. So a call counts only when it stands apart, and in doubt it is text:
 *
 * - Nothing in other JSON, well formed or not, or in an unknown function is a call. A list of
 *   nothing but calls is still calls.
 * - JSON without tags has its lines to itself, or shares them only with other calls.
 * - Tags can have words before them on their line, but none behind them. A function whose value has
 *   no closing tag takes all that follows, so it has to begin its line.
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
   * real end of a value: any closing tag when the value has none of its own, else only the whole end
   * of a function.
   */
  endsAt?: "tag" | "function";
  /** Where a value begins that nothing closes before the next call. */
  openValue?: number;
}

/** What begins at a mark: a place of calls, or else where the text goes on behind it. */
type Reading = Place | number;

const BLOCK_START = /```[^\S\n]*(?:json)?\s*/iy;
/** A fence with a language in front of the end begins another block. */
const BLOCK_END = /````*(?![^\S\n]*[a-z])|$/iy;
/** What stands behind a fence that opens a block. Behind one that ends it, words can follow. */
const LANGUAGE = /^(?:\w[\w+-]*|\s*json)\s*$/i;
const TOOL_CALL = /<tool_call>\s*/iy;
const TOOL_CALL_END = /\s*<\/tool_call>/iy;
const FUNCTION = /<function=([^<>\s]{0,256})>/iy;
const FUNCTION_END = /\s*(?:<\/function>(?:\s*<\/tool_call>)?|<\/tool_call>)/iy;
const PARAMETER = /<parameter=/iy;
const SPACES = /\s*/y;
const BETWEEN_CALLS = /[\s,]*/y;
/** A closing tag too many is no word. */
const LINE_END = /(?:[^\S\n]|<\/(?:function|parameter|tool_call)>)*(?:\n|$)/iy;
/** Other brackets are prose or code. */
const JSON_START = /\{\s*(?:"(?:[^"\\\n]|\\.)*"\s*:|\})|\[\s*(?:["{[\]\d]|-\d|true|false|null)/y;

const ARGUMENT_KEYS = ["arguments", "input", "parameters", "tool_input"];
const CALL_KEYS = new Set([
  ...["name", "tool", "type", "id", "call_id", "index", "function", "tool_call"],
  ...ARGUMENT_KEYS,
]);
const CALL_TYPES: unknown[] = [undefined, "tool_use", "tool_call", "function", "function_call"];

/** Behind the pattern when it fits at this place. The pattern is sticky. */
function endOf(pattern: RegExp, text: string, at: number): number | undefined {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : undefined;
}

/**
 * The places of the calls that run, in their order. `toolOf` takes a name as the model wrote it and
 * gives the name of the tool, or undefined when there is none.
 */
export function placesOfCalls(text: string, toolOf: ToolOf): Place[] {
  return standingApart(text, new PlaceReader(text, toolOf).readAll());
}

type ToolOf = (name: string) => string | undefined;

/** The places that share their lines only with each other, but for words before a tag. */
function standingApart(text: string, places: Place[]): Place[] {
  const isTogether = (one: Place, next: Place) => {
    const between = text.slice(one.end, next.start);
    return /^[\s,]*$/.test(between) && (between.includes(",") || !between.includes("\n"));
  };
  const apart: Place[] = [];
  for (let from = 0; from < places.length; ) {
    let to = from + 1;
    while (to < places.length && isTogether(places[to - 1], places[to])) to++;
    const group = places.slice(from, to);
    from = to;
    if (endOf(LINE_END, text, places[to - 1].end) === undefined) continue;
    if (isFirstOnLine(text, group[0].start)) apart.push(...group);
    else if (group.every(({ endsAt }) => endsAt !== "tag")) {
      const first = group.findIndex(({ hasTags }) => hasTags);
      if (first >= 0) apart.push(...group.slice(first));
    }
  }
  return apart;
}

function isFirstOnLine(text: string, start: number): boolean {
  let at = start;
  while (at > 0 && text[at - 1] !== "\n" && text[at - 1].trim() === "") at--;
  return at === 0 || text[at - 1] === "\n";
}

class PlaceReader {
  private readonly places: Place[] = [];
  /** Marks of inline code in this paragraph, by their length, with how many places are before. */
  private readonly inline = new Map<number, number>();
  private lastMarks = 0;
  /** The end of the last value that nothing closes. */
  private valueEnd = -1;
  private allTags?: Tags;

  constructor(
    private readonly text: string,
    private readonly toolOf: ToolOf
  ) {}

  readAll(): Place[] {
    const { text, places } = this;
    const marks = /[<{[`~]/g;
    /** The last closing tag of each kind that belongs to no call. */
    const strays = { tag: -1, function: -1 };
    for (let mark = marks.exec(text); mark; mark = marks.exec(text)) {
      const start = mark.index;
      const found = this.read(start);
      if (typeof found !== "number") {
        marks.lastIndex = found.end;
        if (start < this.valueEnd) continue;
        places.push(found);
        if (found.openValue === undefined) continue;
        // What begins in such a value can go on around the next call.
        marks.lastIndex = found.openValue;
        this.valueEnd = found.end;
        continue;
      }
      marks.lastIndex = found;
      if (endOf(/<\/(?:parameter|function)>/iy, text, start)) strays.tag = start;
      if (endOf(/<\/parameter>\s*<\/function>/iy, text, start)) strays.function = start;
    }
    // A place before such a tag can be a part of the value that ends there.
    let unclear = -1;
    return places.filter(({ start, endsAt }) => {
      if (endsAt) unclear = Math.max(unclear, strays[endsAt]);
      return start > unclear;
    });
  }

  private read(start: number): Reading {
    const mark = this.text[start];
    if (mark === "<") return start < this.valueEnd ? start + 1 : this.readTags(start);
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
    const lineEnd = endOf(isBacktick ? /[^\n`]*/y : /[^\n]*/y, text, end) ?? end;
    const endsInline = isBacktick && inline.has(length) && !LANGUAGE.test(text.slice(end, lineEnd));
    if (length >= 3 && !endsInline && isFirstOnLine(text, start)) {
      const block = isBacktick && length === 3 ? this.readBlock(start) : undefined;
      if (block || text[lineEnd] !== "`") {
        inline.clear();
        return block ?? endOfOtherBlock(text, mark, length, lineEnd);
      }
    }
    if (isBacktick) this.passInline(length);
    return end;
  }

  /** Inline code does not reach over an empty line. */
  private moveInline(to: number): void {
    if (/\n[^\S\n]*\n/.test(this.text.slice(this.lastMarks, to))) this.inline.clear();
    this.lastMarks = to;
  }

  /** What stands between two equal marks is code. */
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
    const block: Place = { start, end: start, calls: [], hasTags: false };
    for (let at = endOf(BLOCK_START, text, start) ?? text.length; ; ) {
      const end = endOf(BLOCK_END, text, at);
      if (end !== undefined) return block.calls.length > 0 ? { ...block, end } : undefined;
      const part = text[at] === "<" ? this.readTags(at) : this.readJson(at, false);
      if (typeof part === "number") return undefined;
      // Such a value takes the fence that ends the block, and the calls behind it.
      const { openValue } = part;
      if (openValue !== undefined && (part.end < text.length || text.includes("```", openValue)))
        return undefined;
      block.calls.push(...part.calls);
      if (block.endsAt !== "tag") block.endsAt = part.endsAt ?? block.endsAt;
      at = endOf(BETWEEN_CALLS, text, part.end) ?? part.end;
    }
  }

  /** <tool_call> around JSON or a function, or a function alone. */
  private readTags(start: number): Reading {
    const { text } = this;
    const body = endOf(TOOL_CALL, text, start) ?? start;
    if (text[body] === "<") return this.readFunction(start, body);
    const calls: WrittenCall[] = [];
    let end = body;
    for (let at = body; text[at] === "{" || text[at] === "["; ) {
      const part = this.readJson(at, true);
      if (typeof part === "number") {
        if (calls.length === 0) return part;
        break;
      }
      calls.push(...part.calls);
      end = part.end;
      at = endOf(BETWEEN_CALLS, text, end) ?? end;
    }
    if (calls.length === 0) return body;
    return { start, end: endOf(TOOL_CALL_END, text, end) ?? end, calls, hasTags: true };
  }

  private readFunction(start: number, tag: number): Reading {
    const { text } = this;
    this.allTags ??= new Tags(text);
    const ownEnd = this.allTags.endOfFunction(tag);
    FUNCTION.lastIndex = tag;
    const name = FUNCTION.exec(text)?.[1];
    if (name === undefined) {
      // A parameter outside of a function belongs to a tool that nobody has.
      const isParameter = endOf(PARAMETER, text, tag) !== undefined;
      return isParameter ? (ownEnd ?? text.length) : Math.max(tag, start + 1);
    }
    const tagEnd = FUNCTION.lastIndex;
    const body = endOf(SPACES, text, tagEnd) ?? tagEnd;
    const tool = this.toolOf(name);
    const call: WrittenCall | undefined =
      tool === undefined ? undefined : { name: tool, arguments: {}, form: "function" };
    const place = call && this.readCall(start, call, tagEnd, body);
    if (place && (place.endsAt !== "tag" || this.isBeginning(start))) return place;
    if (ownEnd !== undefined) return ownEnd;
    if (!call) return "<{[".includes(text[body] ?? " ") ? text.length : tagEnd;
    // Behind the tags of an example its line goes on. Else a value goes on, to an unclear end.
    if (endOf(PARAMETER, text, body)) return place ? body + "<parameter=".length : text.length;
    // Without anything in it the tag can as well be a word, so it has its line to itself.
    const isAlone =
      text[body] !== "{" &&
      isFirstOnLine(text, start) &&
      endOf(LINE_END, text, tagEnd) !== undefined;
    return isAlone ? { start, end: tagEnd, calls: [call], hasTags: false } : tagEnd;
  }

  /** Whether nothing but other calls stands before this place on its line. */
  private isBeginning(start: number): boolean {
    let at = start;
    while (at > 0 && /[\s,]/.test(this.text[at - 1])) at--;
    const last = this.places[this.places.length - 1];
    return isFirstOnLine(this.text, start) || at === last?.end;
  }

  /** The call of a function whose end is clear. */
  private readCall(
    start: number,
    call: WrittenCall,
    tagEnd: number,
    body: number
  ): Place | undefined {
    const { text } = this;
    const place: Place = { start, end: tagEnd, calls: [call], hasTags: true };
    const read = this.allTags?.readParameters(body);
    if (read) {
      call.arguments = read.values;
      const end = endOf(FUNCTION_END, text, read.end) ?? read.end;
      if (read.isClosed) return { ...place, end, endsAt: "function" };
      const openValue = end === read.end ? body + "<parameter=".length : undefined;
      return { ...place, end, endsAt: "tag", openValue };
    }
    let end = tagEnd;
    if (text[body] === "{") {
      const json = this.readJson(body, true);
      end = typeof json === "number" ? json : json.end;
      const args = parseJson(text.slice(body, end));
      if (typeof json !== "number") place.calls = json.calls;
      else if (isArguments(args)) call.arguments = args;
      else return undefined;
    }
    const closed = endOf(FUNCTION_END, text, end);
    return closed === undefined ? undefined : { ...place, end: closed };
  }

  /** One call, or a list of nothing but calls. */
  private readJson(start: number, isTagged: boolean): Reading {
    const { text } = this;
    if (endOf(JSON_START, text, start) === undefined) return start + 1;
    const end = endOfBrackets(text, start);
    const value = parseJson(text.slice(start, end));
    const calls: WrittenCall[] = [];
    for (const entry of Array.isArray(value) ? value : [value]) {
      const call = this.callOf(entry, isTagged);
      if (!call) return end;
      calls.push(call);
    }
    return calls.length > 0 ? { start, end, calls, hasTags: false } : end;
  }

  private callOf(value: unknown, isTagged: boolean): WrittenCall | undefined {
    if (!isObject(value)) return undefined;
    const inner = innerOf(value);
    const keys = Object.keys({ ...value, ...inner });
    // A tag says that a call is meant, also when it has a key that is not known.
    if (!isTagged && !keys.every((key) => CALL_KEYS.has(key))) return undefined;
    if (!CALL_TYPES.includes(value.type) || !CALL_TYPES.includes(inner.type)) return undefined;
    // Only the definition of a tool has these.
    if (keys.includes("description") || hasSchema(inner)) return undefined;
    const { arguments: first, input, parameters } = inner;
    const given = first ?? input ?? parameters ?? value.tool_input ?? (isTagged ? {} : undefined);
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

/** Behind a block that is no call: at a line with nothing but marks, not fewer than in front. */
function endOfOtherBlock(text: string, mark: string, length: number, from: number): number {
  const closing = new RegExp(`\\n[^\\S\\n]*(${mark}+)[^\\S\\n]*(?=\\n|$)`, "g");
  closing.lastIndex = from;
  for (let found = closing.exec(text); found; found = closing.exec(text)) {
    if (found[1].length >= length) return closing.lastIndex;
  }
  return text.length;
}

interface Tag {
  kind: string;
  /** Behind the "=". */
  name: string;
  start: number;
  end: number;
  /** Whether nothing but spaces is between it and the next tag, or the end of the text. */
  isNextToNext: boolean;
}

interface Parameters {
  values: Fields;
  end: number;
  isClosed: boolean;
}

/** The tags of functions. The text is read once for all of them. */
class Tags {
  private readonly tags: Tag[];
  private readonly indexAt: Map<number, number>;
  private readonly functionEnds = new Map<number, number>();

  constructor(private readonly text: string) {
    const found = [
      ...text.matchAll(/<(\/?(?:function|parameter|tool_call))(?:=([^<>\s]{0,256}))?>/gi),
    ];
    this.tags = found.map(({ 0: tag, 1: kind, 2: name = "", index }, i) => ({
      kind: kind.toLowerCase(),
      name,
      start: index,
      end: index + tag.length,
      isNextToNext:
        text.slice(index + tag.length, found[i + 1]?.index ?? text.length).trim() === "",
    }));
    this.indexAt = new Map(this.tags.map(({ start }, i) => [start, i]));
    const open: number[] = [];
    for (const { kind, start, end } of this.tags) {
      // A parameter outside of a function stands in one whose tag is missing.
      if (kind === "function" || (kind === "parameter" && open.length === 0)) open.push(start);
      if (kind !== "/function") continue;
      const opened = open.pop();
      if (opened !== undefined) this.functionEnds.set(opened, end);
    }
  }

  /** Behind the closing tag that belongs to the function tag at this place. */
  endOfFunction(start: number): number | undefined {
    return this.functionEnds.get(start);
  }

  /**
   * The parameters from this place on. Either each value has its closing tag or none has. undefined:
   * there is none, or it is not clear where a value ends.
   */
  readParameters(start: number): Parameters | undefined {
    const first = this.indexAt.get(start);
    if (first === undefined || this.tags[first].kind !== "parameter") return undefined;
    const values: Fields = {};
    for (let parameter = first; ; ) {
      const closing = this.closingOf(parameter);
      if (closing === undefined) return parameter === first ? this.readOpen(first) : undefined;
      if (!this.addValue(values, parameter, this.tags[closing].start)) return undefined;
      parameter = closing + 1;
      if (this.tags[parameter]?.kind !== "parameter")
        return { values, end: this.tags[closing].end, isClosed: true };
    }
  }

  /** Spaces and line ends around a value are none of it. false: the parameter has no name. */
  private addValue(values: Fields, parameter: number, end: number): boolean {
    const { name, end: start } = this.tags[parameter];
    values[name] = this.text.slice(start, end).trim();
    return name !== "";
  }

  /**
   * A closing tag in front of words is a part of the value. Then only the end of the function, or its
   * next parameter, shows where the value ends. With two closing tags in a row it is not clear which
   * one is a part of the value, and with a function tag in it whose tags follow.
   */
  private closingOf(parameter: number): number | undefined {
    let hasClosingTag = false;
    for (let i = parameter + 1; i < this.tags.length; i++) {
      const { kind, isNextToNext } = this.tags[i];
      if (kind === "parameter" || kind === "function") return undefined;
      if (kind !== "/parameter") continue;
      const next = this.tags[i + 1]?.kind;
      if (!isNextToNext) hasClosingTag = true;
      else if (next === "/parameter") return undefined;
      else return !hasClosingTag || next === "/function" || next === "parameter" ? i : undefined;
    }
    return undefined;
  }

  /** Each value ends at the next tag. Another call begins on a line of its own. */
  private readOpen(first: number): Parameters | undefined {
    const { tags, text } = this;
    const values: Fields = {};
    let next = first;
    while (tags[next]?.kind === "parameter") {
      if (!this.addValue(values, next, tags[next + 1]?.start ?? text.length)) return undefined;
      next++;
    }
    for (let i = next; i < tags.length && tags[i].kind !== "function"; i++) {
      if (tags[i].kind === "/parameter") return undefined;
    }
    const end = tags[next]?.start ?? text.length;
    const isCall = tags[next]?.kind === "function" || tags[next]?.kind === "tool_call";
    return isCall && !isFirstOnLine(text, end) ? undefined : { values, end, isClosed: false };
  }
}

/** Behind the bracket that closes the one at this place, or the end of the text when none does. */
function endOfBrackets(text: string, start: number): number {
  let depth = 0;
  for (let at = start; at < text.length; at++) {
    const letter = text[at];
    if (letter === '"') at = endOfString(text, at + 1);
    else if (letter === "{" || letter === "[") depth++;
    else if ((letter === "}" || letter === "]") && --depth === 0) return at + 1;
  }
  return text.length;
}

/** The place of the closing quote, or the end of the text. */
function endOfString(text: string, from: number): number {
  let at = from;
  while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
  return Math.min(at, text.length);
}

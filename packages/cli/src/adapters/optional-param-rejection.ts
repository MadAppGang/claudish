/**
 * What an upstream 4xx says about one optional request field.
 *
 * claudish sends some fields without knowing that the upstream takes them.
 * Withholding them would fail silently: the caller's stop_sequences would stop
 * working and nothing would say so. Sending them fails loudly, and the handler
 * then drops the field the error names and sends the request again.
 *
 * Two answers are kept apart, because only one of them holds for the next
 * request. "field": the upstream does not know or does not take the field.
 * "value": it does not take this value, or not next to another field. An
 * unclear complaint is "value".
 *
 * The reading is narrow on purpose. A field counts as named only in a field
 * position (quoted, at the start of a clause, after a colon or after a word such
 * as "parameter"), because "stop" is also an ordinary word, and only with a
 * complaint in the same clause. A missed refusal is an error the user sees; a
 * wrong one drops a parameter the model accepts.
 *
 * The wordings are examples of what such upstreams write. No provider promises
 * to keep them.
 */

export type Refusal = "field" | "value";

/** The names one field has on the different wires. */
const SAME_FIELD: readonly (readonly string[])[] = [
  ["top_p", "topP"],
  ["stop", "stop_sequences", "stopSequences"],
];
const TOOL_CHOICE = [
  "tool_choice",
  "toolChoice",
  "toolConfig",
  "tool_config",
  "functionCallingConfig",
] as const;

/** Every name of the field `field`, itself included. */
export const namesOf = (field: string): readonly string[] =>
  [...SAME_FIELD, TOOL_CHOICE].find((names) => names.includes(field)) ?? [field];

// ─── Reading the body ───────────────────────────────────────────────────────

/** One message of an error, and the fields its object names beside it. */
interface ErrorMessage {
  text: string;
  paths: string[];
}

const MESSAGE_KEYS = new Set([
  "message",
  "msg",
  "detail",
  "error",
  "errors",
  "error_message",
  "description",
  // A gateway's copy of the provider's own error, as text or as JSON in a string.
  "raw",
]);
/** Under these an error repeats the request: the caller's data, not a complaint. */
const ECHO_KEYS = new Set(["input", "request", "body", "messages"]);

// The body is the upstream's, so its size and depth are too.
const MAX_MESSAGE_LENGTH = 8192;
const MAX_DEPTH = 12;
const MAX_OBJECTS = 200;

/** The JSON object or array in `text`; undefined when it is no JSON, null when it is broken JSON. */
function parseObject(text: string): object | null | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // "[E1] unknown parameter" is a sentence; '{"error":' is a body cut off.
    return /^\s*[[{]\s*["[{]/.test(text) ? null : undefined;
  }
}

function structuredPaths(node: Record<string, unknown>): string[] {
  const loc = Array.isArray(node.loc)
    ? node.loc.filter((v) => typeof v === "string" || typeof v === "number").join(".")
    : "";
  return [node.param, node.field, loc].filter(
    (v): v is string => typeof v === "string" && v !== ""
  );
}

/** The messages of a JSON body; its other strings when it has none. Never its keys. */
function messagesIn(root: object, parseAgain: boolean): ErrorMessage[] {
  const messages: ErrorMessage[] = [];
  const strings: ErrorMessage[] = [];
  let objects = 0;
  const visit = (node: Record<string, unknown>, depth: number): void => {
    if (depth > MAX_DEPTH || ++objects > MAX_OBJECTS) return;
    const texts: string[] = [];
    for (const [key, value] of Object.entries(node)) {
      if (ECHO_KEYS.has(key)) continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === "string") {
          if (!MESSAGE_KEYS.has(key)) {
            strings.push({ text: item.slice(0, MAX_MESSAGE_LENGTH), paths: [] });
            continue;
          }
          const inner = parseAgain ? parseObject(item) : undefined;
          if (inner) messages.push(...messagesIn(inner, false));
          else if (inner === undefined) texts.push(item.slice(0, MAX_MESSAGE_LENGTH));
        } else if (item !== null && typeof item === "object") {
          visit(item, depth + 1);
        }
      }
    }
    const paths = structuredPaths(node);
    // A code such as "unsupported_parameter" is a complaint in words.
    const code = typeof node.code === "string" ? node.code.slice(0, 200).replace(/_/g, " ") : "";
    if (texts.length > 0 || (code && paths.length > 0)) {
      messages.push({ text: [...texts, code].join("\n"), paths });
    }
  };
  visit({ root }, 0);
  return messages.length > 0 ? messages : strings;
}

/** What the body says; nothing when it cannot be read, so nothing is repaired then. */
function readError(errorText: string): ErrorMessage[] {
  const text = errorText.replace(/^\s*data:\s*/, "");
  const body = parseObject(text);
  if (body === undefined) return [{ text: text.slice(0, MAX_MESSAGE_LENGTH), paths: [] }];
  return body ? messagesIn(body, true) : [];
}

/** The sentences and field names of an error, without JSON keys and lists of what is accepted. */
export function errorSentences(errorText: string): string {
  return readError(errorText)
    .flatMap(({ text, paths }) => [...clausesOf(text), ...paths])
    .join("\n");
}

// ─── Finding the field ──────────────────────────────────────────────────────

/** Under these a name is the caller's own data, not a field of the request. */
const DATA_ROOTS = new Set(["messages", "contents", "input", "tools", "properties"]);

/** The field a path such as generation_config.top_p ends on. */
function fieldOfPath(path: string): string | undefined {
  const segments = path.split(/[.[\]/]+/).filter((s) => s !== "" && !/^\d+$/.test(s));
  const field = segments.pop();
  return segments.some((segment) => DATA_ROOTS.has(segment)) ? undefined : field;
}

const NOUN = "(?:parameter|param|argument|field|property|key|input)";
/** Between a "not" and its "supported": "not an accepted", "not yet", "not currently". */
const NOT = "(?:\\bnot|n't|\\bno longer)\\s+(?:(?:an?|yet|\\w{1,12}ly)\\s+)?";
/** The rest of a clause from here on lists what IS accepted. */
const ACCEPTED_LIST = new RegExp(
  "\\b(?<!" +
    NOT +
    ")(?:supported|allowed|valid|accepted|permitted|available|known|expected)" +
    "(?:\\s+(?:request\\s+)?(?:" +
    NOUN +
    "|properties|name|value|option)s?\\b|\\s*(?:are|is)?\\s*:)" +
    "|\\b(?:expected|must be)\\s+(?:one|any)\\s+of\\b|\\bdid you mean\\b",
  "i"
);

const clausesOf = (text: string): string[] =>
  text
    .replace(/\\(["'\x60])/g, "$1")
    .replace(/\bstop sequences?\b/gi, "stop_sequences")
    .split(/(?<=[.!?])\s+|[;\n]+/)
    .map((clause) => clause.slice(0, ACCEPTED_LIST.exec(clause)?.index ?? undefined).trim());

/** Before a bare name: the clause or a colon, with earlier items of the same list. */
const STARTS_LIST =
  /(?:^|:)\s*(?:[\w.'"\x60]+\s*,\s*|(?:and|or)\s+|(?!(?:and|or)\s)[\w.'"\x60]+\s+(?=(?:and|or)\s))*$/i;
/** Before a bare name: a word for a field, then only words that join the two. */
const AFTER_NOUN = new RegExp(
  "\\b" +
    NOUN +
    "s?\\b(?:[^A-Za-z0-9_]|\\b(?:supplied|provided|given|named|name|is|was|of|in|the|for|body|request|json)\\b){0,6}$",
  "i"
);
const AFTER_VERB = /\b(?:support|supports|allow|allows|accept|accepts)\s+(?:the\s+)?$/i;
const BEFORE_NOUN = new RegExp("^\\s+" + NOUN + "\\b", "i");
/** After a bare name: something that treats it as a name, so "stop retrying" is none. */
const AFTER_NAME =
  /^\s*(?:$|[:,.=)(]|(?:and|or|is|are|was|must|should|cannot|can|may|does|has|needs|exceeds|not|with|for|in|at|parameter|argument|field|property|value)\b)/i;
/** How much of a clause around a name is read: enough for a list of names. */
const REACH = 300;

/**
 * Where a clause names the field: the text after each place, and whether the
 * place is a field position. A quoted name always stands in one.
 */
function placesOf(
  clause: string,
  names: readonly string[]
): { name: string; after: string; inPosition: boolean }[] {
  const tokens = clause.matchAll(
    /(['"\x60])([A-Za-z_][\w.[\]/-]*)\1|(?<![\w.'"\x60[\]-])[A-Za-z_]\w*(?:\.\w+|\[\d+\])*(?![\w'"\x60-])/g
  );
  return [...tokens].flatMap((match) => {
    const name = fieldOfPath(match[2] ?? match[0]) ?? "";
    if (!names.includes(name)) return [];
    const end = match.index + match[0].length;
    const after = clause.slice(end, end + REACH);
    if (match[2]) return [{ name: "", after, inPosition: true }];
    const cut = match.index > REACH ? "\0" : "";
    const before = cut + clause.slice(Math.max(0, match.index - REACH), match.index);
    const inPosition =
      AFTER_NAME.test(after) &&
      (STARTS_LIST.test(before) ||
        AFTER_NOUN.test(before) ||
        AFTER_VERB.test(before) ||
        BEFORE_NOUN.test(after));
    return [{ name, after, inPosition }];
  });
}

// ─── Reading the complaint ──────────────────────────────────────────────────

const FIELD_COMPLAINT = new RegExp(
  "\\bunsupported\\b|\\bunknown\\b(?! (?:error|model)\\b)|\\bunrecogni[sz]ed\\b|\\bunexpected\\b(?! (?:error|token|end)\\b)|" +
    NOT +
    "(?:supported|permitted|allowed|recogni[sz]ed)\\b|\\b(?:does not|doesn't|do not|don't) support\\b|\\bextra (?:inputs|fields)\\b|\\b(?:cannot find|no such) field\\b",
  "i"
);

/** Says that a value is meant, whatever field complaint stands beside it. */
const VALUE_NAMED =
  /\bunsupported value\b|\bonly the default\b|\bsupports?\s+(?:the\s+)?(?:values?\b|-?\d|(?:true|false|null)\b)|\b(?:the|this|that|given|provided|unexpected|unknown|unrecogni[sz]ed)\s+value\b|\bvalue\s+['"\x60]?-?\d|\b(?:unsupported|unexpected|unknown)\s+(?:type|format|range|length|number)\b/i;
/** Says that the field is refused only next to something else; "with this model" does not. */
const CONDITION =
  /\b(?:when|while|if|unless|together|combined|combination|both|alongside|simultaneously)\b|\bwith\s+(?!(?:(?:this|the|these|that|your|our)\s+)?(?:[\w-]+\s+)?(?:models?|endpoint|api|requests?|providers?|deployment|version|engine|status|code|error)\b|['"\x60]?[a-z][\w./:-]*\d)/i;
/** Says that a value is out of bounds. */
const LIMIT =
  /\b(?:must|should|cannot|can't|may not|at most|at least|above|below|outside|out of|too|only|invalid|illegal|incorrect|wrong|needs?|requires?|expect(?:s|ed)?|exceeds?|maximum|minimum|range|less|greater|larger|smaller|deprecated)\b/i;

function refusalInMessage(
  { text, paths }: ErrorMessage,
  names: readonly string[]
): Refusal | undefined {
  // A condition can stand in another sentence than the refusal.
  const valueMeant = VALUE_NAMED.test(text) || CONDITION.test(text);
  const clauses = clausesOf(text);
  let found: Refusal | undefined;
  for (const clause of clauses) {
    const places = placesOf(clause, names);
    const inPosition = places.filter((place) => place.inPosition);
    if (inPosition.length > 0 && FIELD_COMPLAINT.test(clause)) {
      // "'top_p' does not support 'x'" and "top_p=0.4 is not supported".
      const value = inPosition.some(({ after }) => /^\s*=|\bsupport\s+['"\x60]/i.test(after));
      if (!valueMeant && !value) return "field";
      found = "value";
    }
    // Only a bare "stop" is also an ordinary word: it needs its position here too.
    const meant = places.some(({ name, inPosition }) => inPosition || name !== "stop");
    if (meant && LIMIT.test(clause)) found = "value";
  }
  if (!found && paths.some((path) => names.includes(fieldOfPath(path) ?? ""))) {
    // The body itself says which field is meant, so any complaint is about it.
    if (clauses.some((clause) => FIELD_COMPLAINT.test(clause))) {
      return valueMeant ? "value" : "field";
    }
    if (clauses.some((clause) => LIMIT.test(clause))) return "value";
  }
  return found;
}

/** What the error says about `field`; undefined when it does not refuse it. */
export function refusalOf(errorText: string, field: string): Refusal | undefined {
  const names = namesOf(field);
  const found = readError(errorText).map((message) => refusalInMessage(message, names));
  return found.includes("field") ? "field" : found.find((refusal) => refusal !== undefined);
}

/**
 * Whether the error is about the caller's tool choice. That field is never
 * dropped: without it the model could answer with text, or call another tool,
 * and nothing would say so. No other field is dropped for such an error either.
 */
export function namesToolChoice(errorText: string): boolean {
  const named = (text: string) =>
    TOOL_CHOICE.some((name) =>
      new RegExp("(?<![A-Za-z0-9_])" + name + "(?![A-Za-z0-9_])").test(text)
    );
  return readError(errorText).some(
    ({ text, paths }) => paths.some(named) || clausesOf(text).some(named)
  );
}

/**
 * The subset of candidates this error body refuses, in the given order; empty
 * when it refuses none of them or is about the tool choice.
 */
export function rejectedOptionalParams(errorText: string, candidates: readonly string[]): string[] {
  if (!errorText || namesToolChoice(errorText)) return [];
  return candidates.filter((param) => refusalOf(errorText, param) !== undefined);
}

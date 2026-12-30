/**
 * Content of a Claude request that the wire has no type for.
 *
 * Every converter handles a closed list of block types and drops, or writes as
 * JSON, whatever is outside it. The rule for that content is applied here once,
 * on the Claude request, before any converter reads it. Code mode builds its
 * input from the same request and never sees the converted messages, so a rule
 * inside the converters would not reach it.
 *
 * Pure functions: what one request loses is returned to the caller, never kept,
 * because one adapter serves overlapping requests.
 */

/** What one wire does with the parts of a Claude message; the adapter answers it. */
export interface ClaudeContentPolicy {
  /**
   * Roles and block types claudish does not know. `keep`: the wire takes
   * Claude's own message shape, so they are sent as they came. `text`: they are
   * sent as their readable text.
   */
  unknown: "keep" | "text";
  /** The image sources the wire can express. `note`: none, a note stands in for the image. */
  image: "any" | "base64" | "note";
  /**
   * Thinking blocks of earlier assistant messages. `beside-content`: carried
   * only by a message that also holds text or a tool call.
   */
  thinking: "sent" | "beside-content" | "not-carried";
}

/** Chat Completions, the default of every converter that states nothing else. */
export const CHAT_CONTENT_POLICY: ClaudeContentPolicy = {
  unknown: "text",
  image: "any",
  thinking: "beside-content",
};

/** True for an image by URL and for one by file id. */
export const IMAGE_DATA_ONLY_NOTE = "[image omitted: this connection takes an image only as data]";
/** What stands in for an image or a document the model does not take. */
export const unacceptedInputNote = (kind: "image" | "document") =>
  `[${kind} omitted: this model does not accept ${kind} input]`;
const NOTHING_SENT_NOTE = "[The message sent here has no content this model can read.]";
export const LOST_RESULT_NOTE = "[tool result omitted: its content has no readable text]";

const textBlock = (text: string) => ({ type: "text", text });
const isEmptyText = (block: any) => block?.type === "text" && block.text === "";
/** An image that holds its own bytes; an older client omits the type of a base64 source. */
const hasImageData = (block: any): boolean =>
  (block.source?.type ?? "base64") === "base64" &&
  typeof block.source?.data === "string" &&
  block.source.data !== "";
/** The content of a tool result, one image or document object given alone as a list of one. */
export const resultContentOf = (content: any): any =>
  content?.type === "image" || content?.type === "document" ? [content] : content;
/** A document whose bytes are a PDF, the only kind a converter sends as a file. */
export const isPdf = (block: any): boolean =>
  block?.type === "document" &&
  block.source?.type === "base64" &&
  block.source.media_type === "application/pdf" &&
  typeof block.source.data === "string" &&
  block.source.data !== "";

/** The block types the converters read in a message, and inside a tool result. */
const MESSAGE_BLOCKS = new Set([
  "text",
  "image",
  "document",
  "thinking",
  "tool_use",
  "tool_result",
]);
const RESULT_BLOCKS = new Set(["text", "image", "document"]);
const SOURCE_BLOCKS = new Set(["text", "image"]);

/** The text of an unknown block. A search result opens with its title and source. */
function readableTextOf(block: any): string {
  const text = ownTextOf(block);
  if (block?.type !== "search_result") return text;
  return [block.title, block.source, text]
    .filter((line) => typeof line === "string" && line !== "")
    .join("\n");
}

/** A block's own `text`, or the text its `content` holds. */
function ownTextOf(block: any): string {
  if (typeof block?.text === "string") return block.text;
  if (typeof block?.content === "string") return block.content;
  if (!Array.isArray(block?.content)) return "";
  return block.content
    .map((item: any) => (item?.type === "text" && typeof item.text === "string" ? item.text : ""))
    .filter((text: string) => text !== "")
    .join("\n");
}

/** A document as text, or a PDF as it is where the connection takes files; else a note. */
function sendableDocument(block: any, rules: Rules, removed: string[]): any[] {
  const { source } = block;
  if (source?.type === "text" && typeof source.data === "string") {
    return source.data === "" ? [] : [textBlock(source.data)];
  }
  if (source?.type === "content") {
    const { content } = source;
    const inner = typeof content === "string" ? [textBlock(content)] : content;
    const sent = Array.isArray(inner) ? sendableBlocks(inner, SOURCE_BLOCKS, rules, removed) : [];
    if (sent.length > 0) return sent;
  }
  return isPdf(block) && rules.acceptsFiles()
    ? [block]
    : [textBlock(unacceptedInputNote("document"))];
}

/** What decides the form of one request's content. */
interface Rules {
  policy: ClaudeContentPolicy;
  /** Asked only for a PDF. */
  acceptsFiles: () => boolean;
}

/** `blocks` as the wire can carry them; the type of each block it loses goes to `removed`. */
function sendableBlocks(
  blocks: any[],
  known: ReadonlySet<string>,
  rules: Rules,
  removed: string[]
): any[] {
  let changed = false;
  const out: any[] = [];
  for (const block of blocks) {
    const sent = sendableBlock(block, known, rules, removed);
    if (sent.length !== 1 || sent[0] !== block) changed = true;
    out.push(...sent);
  }
  return changed ? out : blocks;
}

/** What goes out for one block: usually one block, none when it is lost. */
function sendableBlock(
  block: any,
  known: ReadonlySet<string>,
  rules: Rules,
  removed: string[]
): any[] {
  const { policy } = rules;
  if (isEmptyText(block)) return [];
  if (policy.image === "note" && block?.type === "image") {
    return [textBlock(unacceptedInputNote("image"))];
  }
  if (policy.image === "base64" && block?.type === "image" && !hasImageData(block)) {
    return [textBlock(IMAGE_DATA_ONLY_NOTE)];
  }
  if (block?.type === "tool_result" && known.has("tool_result")) {
    return [sendableResult(block, rules, removed)];
  }
  if (policy.unknown !== "keep" && block?.type === "document" && known.has("document")) {
    return sendableDocument(block, rules, removed);
  }
  if (policy.unknown === "keep" || known.has(block?.type)) return [block];
  const text = readableTextOf(block);
  if (text.trim() !== "") return [textBlock(text)];
  // Never its JSON: an unknown block can hold base64.
  removed.push(typeof block?.type === "string" ? block.type : "unknown");
  return [];
}

/**
 * A tool result is never removed, because its call needs an answer. One whose
 * content was all lost says so. One that was empty from the start stays empty:
 * with no `content` field in Claude's own shape, as an empty array for a
 * converter.
 */
function sendableResult(result: any, rules: Rules, removed: string[]): any {
  const { policy } = rules;
  const content = policy.unknown === "keep" ? result.content : resultContentOf(result.content);
  if (content !== undefined && !Array.isArray(content)) return result;
  const items = content ?? [];
  const sent = sendableBlocks(items, RESULT_BLOCKS, rules, removed);
  if (sent.length > 0) return sent === result.content ? result : { ...result, content: sent };
  if (!items.every(isEmptyText)) return { ...result, content: LOST_RESULT_NOTE };
  if (policy.unknown === "text") return sent === content ? result : { ...result, content: sent };
  if (!("content" in result)) return result;
  const { content: _empty, ...rest } = result;
  return rest;
}

/**
 * `messages` with only content the wire can carry, and the type of each block
 * that was removed.
 *
 * - Empty text is removed on every wire, and so is a message left with nothing.
 * - An unknown block becomes its readable text; one without any is removed.
 * - An image the wire cannot express becomes a note the model reads.
 * - Outside Claude's own shape a text document becomes its text, a PDF stays
 *   where the connection `acceptsFiles` (asked once, only for a PDF), and any
 *   other document becomes a note.
 * - A placeholder stands for a last message left with nothing, where without it
 *   the request would be empty or end on an assistant message, which asks the
 *   model to continue it.
 *
 * The same array is returned when nothing changes; the messages given are not
 * mutated.
 */
export function sendableContent(
  messages: any[],
  policy: ClaudeContentPolicy,
  acceptsFiles: () => boolean = () => false
): { messages: any[]; removed: string[] } {
  const removed: string[] = [];
  if (!Array.isArray(messages)) return { messages, removed };
  let filesAnswer: boolean | undefined;
  const rules: Rules = {
    policy,
    acceptsFiles: () => {
      filesAnswer ??= acceptsFiles();
      return filesAnswer;
    },
  };
  let changed = false;
  const out: any[] = [];
  for (const message of messages) {
    const content = Array.isArray(message?.content)
      ? sendableBlocks(message.content, MESSAGE_BLOCKS, rules, removed)
      : message?.content;
    if (content === "" || (Array.isArray(content) && content.length === 0)) {
      changed = true;
    } else if (content === message?.content) {
      out.push(message);
    } else {
      changed = true;
      out.push({ ...message, content });
    }
  }
  const endsOnAssistant = out.length === 0 || out.at(-1)?.role === "assistant";
  if (changed && endsOnAssistant && messages.at(-1)?.role !== "assistant") {
    out.push({ role: "user", content: [textBlock(NOTHING_SENT_NOTE)] });
  }
  return { messages: changed ? out : messages, removed };
}

/** The number of thinking blocks in `content`. */
export function thinkingBlocksIn(content: unknown): number {
  return Array.isArray(content) ? content.filter((b: any) => b?.type === "thinking").length : 0;
}

/** How many thinking blocks of `messages` the wire does not carry. */
export function thinkingNotCarried(messages: any[], policy: ClaudeContentPolicy): number {
  if (policy.thinking === "sent" || !Array.isArray(messages)) return 0;
  let count = 0;
  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    const carried =
      policy.thinking === "beside-content" &&
      Array.isArray(message.content) &&
      message.content.some((b: any) => b?.type === "text" || b?.type === "tool_use");
    if (!carried) count += thinkingBlocksIn(message.content);
  }
  return count;
}

/** A block type is a short identifier; anything else in that field could be content. */
const TYPE_NAME = /^[\w-]{1,64}$/;

/**
 * The log line for what one request did not send, `not sent: thinking x2,
 * something_new x1`: types and counts, never content. Undefined when `types`
 * is empty.
 */
export function notSentLine(types: readonly string[]): string | undefined {
  if (types.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const type of types) {
    const name = TYPE_NAME.test(type) ? type : "unknown";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return `not sent: ${[...counts].map(([name, count]) => `${name} x${count}`).join(", ")}`;
}

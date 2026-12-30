/**
 * Tool calls and their results as a converted wire can state them.
 *
 * Claude's messages say more about a tool result than the other wires have
 * fields for. What they cannot express is put into the messages the converters
 * read, once for all of them.
 *
 * The output is for `convertMessages` only and never replaces the request's own
 * messages. Code mode reads those: it states a failure in its own way, and it
 * recognizes some results by how their text starts.
 */

/** Before the text of a failed result; only Claude's own shape has an error flag. */
export const FAILED_PREFIX = "[Tool error] ";
const NO_TEXT = "The call failed and returned no text.";

/** The text of a failed tool result: `text` marked as a failure, or a sentence when it is blank. */
export function failedResultText(text: string): string {
  return FAILED_PREFIX + (text.trim() === "" ? NO_TEXT : text);
}

const isText = (block: any) => block?.type === "text" && typeof block.text === "string";

/** The content of a failed result, marked at its start. Images and files stay as they are. */
function failedContent(content: unknown): unknown {
  if (content === undefined || content === null) return failedResultText("");
  if (typeof content === "string") return failedResultText(content);
  if (!Array.isArray(content)) return failedResultText(JSON.stringify(content));
  const first = content.findIndex((block) => isText(block) && block.text.trim() !== "");
  if (first >= 0) {
    return content.map((block, i) =>
      i === first ? { ...block, text: failedResultText(block.text) } : block
    );
  }
  const others = content.filter((block) => !isText(block));
  if (others.length === 0) return failedResultText("");
  return [{ type: "text", text: failedResultText("") }, ...others];
}

/**
 * `messages` for a converter whose wire has no error flag on a tool result: a
 * failed result says so in its text.
 *
 * The same array is returned when nothing changes; the messages given are not
 * mutated.
 */
export function toolRoundsForConverter(messages: any[]): any[] {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((message) => {
    if (message?.role !== "user" || !Array.isArray(message.content)) return message;
    const isFailed = (block: any) => block?.type === "tool_result" && block.is_error === true;
    if (!message.content.some(isFailed)) return message;
    changed = true;
    const content = message.content.map((block: any) =>
      isFailed(block) ? { ...block, content: failedContent(block.content) } : block
    );
    return { ...message, content };
  });
  return changed ? out : messages;
}

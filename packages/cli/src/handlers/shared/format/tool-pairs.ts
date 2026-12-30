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

import { log } from "../../../logger.js";
import { missingResultText } from "./openai-messages.js";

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

const MOVED_RESULTS = "[The tool result sent here is shown after its call.]";

/** A `tool_result` that answers no call, as user text. Its images and files keep their own blocks. */
function looseResult(result: any): any[] {
  const content = result.content ?? "";
  const blocks = Array.isArray(content) ? content : [];
  const text = Array.isArray(content)
    ? blocks
        .filter(isText)
        .map((block) => block.text)
        .join("\n")
    : typeof content === "string"
      ? content
      : JSON.stringify(content);
  return [
    { type: "text", text: `[Tool Result]: ${text}` },
    ...blocks.filter((block) => !isText(block)),
  ];
}

interface ToolCall {
  id: string;
  name: string;
  result?: any;
}

/**
 * The calls of each assistant message, with the result that answers each one,
 * and the set of results that answer a call.
 *
 * An id can name a call in more than one round, so a result belongs to the
 * nearest call before it with its id. The first result answers the call.
 */
function pairCalls(messages: any[]): { calls: Map<number, ToolCall[]>; answers: Set<any> } {
  const calls = new Map<number, ToolCall[]>();
  const answers = new Set<any>();
  const nearest = new Map<string, ToolCall[]>();
  messages.forEach((message, index) => {
    if (!Array.isArray(message?.content)) return;
    if (message.role === "assistant") {
      const own: ToolCall[] = message.content
        .filter((block: any) => block?.type === "tool_use")
        .map((block: any) => ({ id: block.id, name: block.name }));
      if (own.length > 0) calls.set(index, own);
      for (const { id } of own) {
        nearest.set(
          id,
          own.filter((call) => call.id === id)
        );
      }
    } else if (message.role === "user") {
      for (const block of message.content) {
        if (block?.type !== "tool_result") continue;
        const call = nearest.get(block.tool_use_id)?.find((c) => c.result === undefined);
        if (!call) continue;
        call.result = block;
        answers.add(block);
      }
    }
  });
  return { calls, answers };
}

/** `messages` with the results of every call in the user turn right after it, in call order. */
function pairedRounds(messages: any[]): any[] {
  const { calls, answers } = pairCalls(messages);
  const out: any[] = [];
  let standIns = 0;
  let loose = 0;
  let results: any[] = [];
  messages.forEach((message, index) => {
    if (message?.role === "user") {
      const blocks: any[] = Array.isArray(message.content)
        ? message.content
        : [{ type: "text", text: message.content }];
      const rest = blocks.flatMap((block) => {
        if (block?.type !== "tool_result") return [block];
        if (answers.has(block)) return [];
        loose++;
        return looseResult(block);
      });
      const content = [...results, ...rest];
      results = [];
      if (content.length === blocks.length && content.every((block, i) => block === blocks[i])) {
        out.push(message);
      } else if (content.length > 0) {
        out.push({ ...message, content });
      } else if (out.at(-1)?.role !== "user" && messages[index + 1]?.role !== "user") {
        // Without a turn here two assistant messages would meet, or the request
        // would end on one, which asks the model to continue it.
        out.push({ ...message, content: [{ type: "text", text: MOVED_RESULTS }] });
      }
      return;
    }
    if (results.length > 0) {
      out.push({ role: "user", content: results });
      results = [];
    }
    out.push(message);
    // Nothing after the last message says that its calls went unanswered.
    if (index === messages.length - 1) return;
    results = (calls.get(index) ?? []).map((call) => {
      if (call.result) return call.result;
      standIns++;
      return { type: "tool_result", tool_use_id: call.id, content: missingResultText(call.name) };
    });
  });
  if (standIns + loose > 0) {
    log(`[ToolPairs] calls without a result: ${standIns}, results that answer no call: ${loose}`);
  }
  return out.length === messages.length && out.every((m, i) => m === messages[i]) ? messages : out;
}

/** `messages` with every failed result marked as failed in its text. */
function markedFailures(messages: any[]): any[] {
  const isFailed = (block: any) => block?.type === "tool_result" && block.is_error === true;
  let changed = false;
  const out = messages.map((message) => {
    if (message?.role !== "user" || !Array.isArray(message.content)) return message;
    if (!message.content.some(isFailed)) return message;
    changed = true;
    const content = message.content.map((block: any) =>
      isFailed(block) ? { ...block, content: failedContent(block.content) } : block
    );
    return { ...message, content };
  });
  return changed ? out : messages;
}

/**
 * `messages` for a converter whose wire is not Claude's own shape.
 *
 * A failed result says so in its text. Every call is answered in the user turn
 * right after it, in call order: a result that came later is moved there, and a
 * call without one gets a sentence that says so, except in the last message. A
 * result that answers no call of these messages, or a second one for a call,
 * becomes user text where it stands.
 *
 * The same array is returned when nothing changes; the messages given are not
 * mutated.
 */
export function toolRoundsForConverter(messages: any[]): any[] {
  if (!Array.isArray(messages)) return messages;
  return pairedRounds(markedFailures(messages));
}

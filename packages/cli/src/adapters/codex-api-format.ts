/**
 * CodexAPIFormat — Layer 1 wire format for the OpenAI Responses API (Codex models).
 *
 * The Codex Responses API is a distinct wire format from Chat Completions:
 * - Uses 'input' instead of 'messages'
 * - Uses 'instructions' instead of 'system' messages
 * - Uses 'max_output_tokens' instead of 'max_tokens'
 * - Tools are flattened (no 'function' wrapper)
 * - SSE events use different event names (response.output_text.delta etc.)
 *
 * This format handles Codex models only. All other OpenAI models use OpenAIAPIFormat.
 */

import { BaseAPIFormat, type AdapterResult, matchesModelFamily } from "./base-api-format.js";
import { mapToolChoiceToResponsesAPI } from "../handlers/shared/format/openai-tools.js";
import { carriedSignaturesOf } from "../handlers/shared/format/openai-messages.js";
import { PERSISTENCE_NOTE_TEXT } from "../handlers/shared/persistence-note.js";
import { codexReasoningReplayEnabled } from "../handlers/shared/thinking-signature.js";
import { log } from "../logger.js";
import type { StreamFormat } from "../providers/transport/types.js";

type ResponsesInputItem = { type?: string; role?: string; content?: unknown };

function opensUserTurn(item: ResponsesInputItem): boolean {
  return (
    item.type === "message" &&
    item.role === "user" &&
    Array.isArray(item.content) &&
    item.content.some(
      (part: { type: string; text?: string }) =>
        part.type !== "input_text" ||
        (typeof part.text === "string" &&
          part.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim() !== "")
    )
  );
}

function liftPersistenceNote(instructions: unknown, items: ResponsesInputItem[]) {
  if (process.env.CLAUDISH_CODEX_TURN_NOTE === "0" || typeof instructions !== "string") return;
  const segments = instructions.split("\n\n");
  const last = segments.length - 1;
  // The proxy appends persistence after serving; also accept the reverse order.
  const index = segments[last].startsWith("[claudish] You are serving this session as ")
    ? last - 1
    : last;
  if (segments[index] !== PERSISTENCE_NOTE_TEXT) return;

  const note = {
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text: PERSISTENCE_NOTE_TEXT }],
  };
  // Insert after every opening (after any tool outputs, not between call and
  // output). One moving copy would invalidate the previous turn's cached
  // prefix every time the conversation gains a new turn.
  const input = items.flatMap((item) => (opensUserTurn(item) ? [item, note] : [item]));
  if (input.length === items.length) return;

  segments.splice(index, 1);
  return { instructions: segments.join("\n\n"), input };
}

/**
 * The `reasoning.effort` every Codex payload carried before #1302, and still
 * the value sent when CLAUDISH_CODEX_EFFORT is unset, empty or unusable.
 */
export const DEFAULT_CODEX_EFFORT = "medium";

/**
 * Levels the Responses API spells for `reasoning.effort`. Which of them a
 * given backend model ACCEPTS is not known from this list: a level outside a
 * model's range is the backend's to refuse. Measured 30/11 on gpt-6.1-terra
 * (#1302): `none` `low` `medium` `high` accepted (200, effort echoed back),
 * `minimal` refused with 400 `unsupported_value`; `xhigh` and `max` are only
 * LISTED as supported in that 400 body, not sent. Measure a model before
 * setting a level for it on the fleet.
 */
export const CODEX_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * #1302 — the `reasoning.effort` a Codex payload carries, from
 * CLAUDISH_CODEX_EFFORT. Re-read per request, like CLAUDISH_GLM54_EFFORT: the
 * fleet moves this during a quota crunch.
 *
 * Two forms:
 * - a bare level (`low`) applies to every Codex model;
 * - a comma list of `model=level` (`gpt-6.1-terra=low,*=medium`) picks per
 *   model. The model is matched exactly, case-insensitive, on the name
 *   without its provider prefix; `*` is the fallback entry.
 *
 * Anything unusable (an unknown level, an entry without `=`, no entry for this
 * model) falls back to DEFAULT_CODEX_EFFORT, so the variable can never disarm
 * the payload or invent a level the backend has not been shown to accept.
 */
export function resolveCodexEffort(
  model: string,
  raw: string | undefined = process.env.CLAUDISH_CODEX_EFFORT
): string {
  const value = (raw || "").trim().toLowerCase();
  if (!value) return DEFAULT_CODEX_EFFORT;

  if (!value.includes("=")) {
    if (CODEX_EFFORTS.has(value)) return value;
    log(`[CodexAPIFormat] Unrecognized CLAUDISH_CODEX_EFFORT='${value}', using '${DEFAULT_CODEX_EFFORT}'`);
    return DEFAULT_CODEX_EFFORT;
  }

  const wanted = model.trim().toLowerCase();
  let fallback: string | null = null;
  for (const entry of value.split(",")) {
    const eq = entry.indexOf("=");
    if (eq < 0) {
      if (entry.trim()) log(`[CodexAPIFormat] CLAUDISH_CODEX_EFFORT entry '${entry.trim()}' has no '=', ignored`);
      continue;
    }
    const key = entry.slice(0, eq).trim();
    const level = entry.slice(eq + 1).trim();
    if (!CODEX_EFFORTS.has(level)) {
      log(`[CodexAPIFormat] CLAUDISH_CODEX_EFFORT entry '${entry.trim()}' has an unknown level, ignored`);
      continue;
    }
    if (key === wanted) return level;
    if (key === "*" && fallback === null) fallback = level;
  }
  return fallback ?? DEFAULT_CODEX_EFFORT;
}

/**
 * Normalize model name for ChatGPT backend API.
 *
 * The ChatGPT backend accepts most model names directly. This function only
 * strips provider prefixes to avoid passing "cx@gpt-5" or "openai/gpt-5" style
 * names to the API.
 *
 * @param modelId - Original model name (e.g., "gpt-4.5", "cx@gpt-4.5", "openai/gpt-5-codex")
 * @returns Normalized model name for the ChatGPT backend
 */
export function normalizeCodexModel(modelId: string | undefined): string {
  if (!modelId) return "gpt-5.2";

  // Strip provider prefix if present (e.g., "cx@gpt-4.5" → "gpt-4.5", "openai/gpt-5-codex" → "gpt-5-codex")
  const strippedModel = modelId.includes("@")
    ? modelId.split("@").pop()!
    : modelId.includes("/")
      ? modelId.split("/").pop()!
      : modelId;

  return strippedModel.trim();
}

/**
 * #1208 — the `reasoning` items one converted assistant message replays, or
 * null when it replays none.
 *
 * The lane sends `store: false`, so the backend keeps no reasoning between two
 * requests of a session: a reasoning item that is not handed back in the next
 * `input` is reasoning the model no longer has, and every turn of a tool loop
 * restarts from the visible text and the tool results alone. The item rides
 * the client's own history — the parser wrote `encrypted_content` under the
 * carried namespace of a thinking block's `signature`, the client echoes that
 * block back, and `carriedSignaturesOf` hands the blob to this adapter.
 *
 * Only a CARRIED signature is replay material. Nothing else is read: a MiniMax
 * digest, a genuine Anthropic signature, an absent one and DeepSeek-style
 * `reasoning_content` each belong to another lane's contract.
 *
 * Shape: `summary` is empty (the lane never carries the summary back: #1819
 * sends it to the client as a `thinking` block, and nothing here reads a
 * non-carried one) and there is no `id`, by the rule `buildPayload` applies
 * to every item: the wire is stateless, and an item named by a server-side
 * identity was never stored.
 * The backend's answer to this shape is NOT measured — see the PR for what is
 * read on the hub after deployment.
 */
export function replayedReasoningItems(message: unknown): Record<string, unknown>[] | null {
  if (!codexReasoningReplayEnabled()) return null;
  if (!message || typeof message !== "object") return null;
  if ((message as { role?: unknown }).role !== "assistant") return null;
  const blobs = carriedSignaturesOf(message);
  if (blobs.length === 0) return null;
  return blobs.map((encrypted_content) => ({ type: "reasoning", summary: [], encrypted_content }));
}

/**
 * #1208 — how many `reasoning` items an outbound Responses payload replays
 * WITH their `encrypted_content`. The lane's `REASONING` marker prints it as
 * `replayed=`: `encrypted` says what the backend gave, this says what was sent
 * back, and the two together are the measurement read on the hub after
 * deployment.
 */
export function countReplayedReasoningItems(payload: unknown): number {
  const input = (payload as { input?: unknown } | null | undefined)?.input;
  if (!Array.isArray(input)) return 0;
  let count = 0;
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as { type?: unknown; encrypted_content?: unknown };
    if (candidate.type !== "reasoning") continue;
    if (typeof candidate.encrypted_content === "string" && candidate.encrypted_content.length > 0) {
      count++;
    }
  }
  return count;
}

export class CodexAPIFormat extends BaseAPIFormat {
  constructor(modelId: string) {
    super(modelId);
  }

  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    return {
      cleanedText: textContent,
      extractedToolCalls: [],
      wasTransformed: false,
    };
  }

  shouldHandle(modelId: string): boolean {
    return matchesModelFamily(modelId, "codex");
  }

  getName(): string {
    return "CodexAPIFormat";
  }

  override getStreamFormat(): StreamFormat {
    return "openai-responses-sse";
  }

  override buildPayload(claudeRequest: any, messages: any[], tools: any[]): any {
    const convertedMessages = this.convertMessagesToResponsesAPI(messages);
    const normalizedModel = normalizeCodexModel(this.modelId);

    // Strip IDs from message items (stateless mode doesn't support server-side state)
    const strippedMessages = convertedMessages.map((item: any) => {
      const { id, ...rest } = item;
      return rest;
    });

    const payload: any = {
      model: normalizedModel,
      input: strippedMessages,
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: {
        effort: resolveCodexEffort(normalizedModel),
        summary: "auto",
      },
      text: {
        verbosity: "medium",
      },
    };

    if (claudeRequest.system) {
      // `instructions` is a string on the Responses API. Claude Code sends
      // `system` as an ARRAY of text blocks, and assigning it raw shipped
      // [object Object] upstream — silently ignored (no 4xx ever surfaced), so
      // the lane ran without its system prompt. Every other adapter (Gemini,
      // Ollama) already flattens; Codex was the one that did not.
      payload.instructions = Array.isArray(claudeRequest.system)
        ? claudeRequest.system.map((i: any) => i.text || i).join("\n\n")
        : claudeRequest.system;
      const turnNote = liftPersistenceNote(payload.instructions, strippedMessages);
      if (turnNote) {
        payload.instructions = turnNote.instructions;
        payload.input = turnNote.input;
      }
    }

    if (claudeRequest.max_tokens) {
      // Codex API doesn't support max_tokens - use default
      // payload.max_tokens = Math.max(16, claudeRequest.max_tokens);
    }

    if (tools.length > 0) {
      // Responses normalizes absent strict to strict mode. Bash then echoes all
      // five fields as required, so the model fills in run_in_background.
      const defaultNonStrict = process.env.CLAUDISH_CODEX_TOOL_STRICT_FALSE !== "0";
      payload.tools = tools.map((tool: any) => {
        if (tool.type !== "function") return tool;
        if (tool.function) {
          // A client may set strict inside `function` (Chat Completions) or on the envelope.
          const own = [tool.function, tool].find((level) => Object.hasOwn(level, "strict"));
          return {
            type: "function",
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
            ...(defaultNonStrict ? { strict: own ? own.strict : false } : {}),
          };
        }
        return defaultNonStrict && !Object.hasOwn(tool, "strict")
          ? { ...tool, strict: false }
          : tool;
      });

      // The Responses API spells tool_choice as Chat Completions does, except
      // that the function form is flat. Gated on there being tools, for the
      // same reason Gemini is.
      const toolChoice = mapToolChoiceToResponsesAPI(claudeRequest.tool_choice);
      if (toolChoice !== undefined) {
        payload.tool_choice = toolChoice;
      }
    }

    return payload;
  }

  // ─── Private helpers ───────────────────────────────────────────────

  /**
   * Convert Chat Completions format messages to Responses API format.
   * System messages go to 'instructions' field (handled by buildPayload).
   */
  private convertMessagesToResponsesAPI(messages: any[]): any[] {
    const result: any[] = [];
    for (const msg of messages) {
      const start = result.length;
      this.appendResponseItemsFor(msg, result);
      // #1208: the reasoning an assistant turn replays goes BEFORE the items of
      // that turn, and only when the turn produced at least one — a reasoning
      // item must be followed by the item it preceded; alone, it is an orphan.
      const replayed = replayedReasoningItems(msg);
      if (replayed && result.length > start) result.splice(start, 0, ...replayed);
    }

    return result;
  }

  /** The Responses items of ONE Chat Completions message, appended to `result`. */
  private appendResponseItemsFor(msg: any, result: any[]): void {
    if (msg.role === "system") return; // Goes to instructions field

    if (msg.role === "tool") {
      result.push({
        type: "function_call_output",
        call_id: msg.tool_call_id,
        output: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
      });
      return;
    }

    if (msg.role === "assistant" && msg.tool_calls) {
      if (msg.content) {
        const textContent =
          typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
        if (textContent) {
          result.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: textContent }],
          });
        }
      }
      for (const toolCall of msg.tool_calls) {
        if (toolCall.type === "function") {
          result.push({
            type: "function_call",
            call_id: toolCall.id,
            name: toolCall.function.name,
            arguments: toolCall.function.arguments,
            status: "completed",
          });
        }
      }
      return;
    }

    if (typeof msg.content === "string") {
      result.push({
        type: "message",
        role: msg.role,
        content: [
          {
            type: msg.role === "user" ? "input_text" : "output_text",
            text: msg.content,
          },
        ],
      });
      return;
    }

    if (Array.isArray(msg.content)) {
      const convertedContent = msg.content.map((block: any) => {
        if (block.type === "text") {
          return {
            type: msg.role === "user" ? "input_text" : "output_text",
            text: block.text,
          };
        }
        if (block.type === "image_url") {
          const imageUrl =
            typeof block.image_url === "string"
              ? block.image_url
              : block.image_url?.url || block.image_url;
          return { type: "input_image", image_url: imageUrl };
        }
        return block;
      });
      result.push({ type: "message", role: msg.role, content: convertedContent });
      return;
    }

    if (msg.role) {
      result.push({ type: "message", ...msg });
    } else {
      result.push(msg);
    }
  }
}

// Backward-compatible alias
/** @deprecated Use CodexAPIFormat */
export { CodexAPIFormat as CodexAdapter };

/**
 * OllamaAPIFormat — Layer 1 wire format for Ollama's native `/api/chat`.
 *
 * - Message content is always a string. The wire takes images in a field of
 *   their own, which this format does not fill: a note stands in for one.
 * - Tools are declared as functions. A call holds its arguments as an object and
 *   has no id, so a result is a `tool` message that names the tool, and only the
 *   order says which of two calls of one tool it answers.
 * - The output limit and the sampling controls go into `options`. The wire has no
 *   `tool_choice`.
 */

import {
  type ClaudeContentPolicy,
  unacceptedInputNote,
} from "../handlers/shared/format/claude-content.js";
import type { StreamFormat } from "../providers/transport/types.js";
import {
  type AdapterResult,
  BaseAPIFormat,
  type ControlPointers,
  stopSequencesOf,
} from "./base-api-format.js";

/** A block as text; one that is not text becomes a note, never its data. */
function textOf(block: any): string {
  if (block?.type === "text") return block.text;
  if (block?.type === "image" || block?.type === "document") return unacceptedInputNote(block.type);
  return "[content omitted: this connection takes text only]";
}

function resultTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(textOf).join("\n");
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

export class OllamaAPIFormat extends BaseAPIFormat {
  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    return {
      cleanedText: textContent,
      extractedToolCalls: [],
      wasTransformed: false,
    };
  }

  shouldHandle(_modelId: string): boolean {
    return false; // Not auto-selected; always explicitly passed
  }

  getName(): string {
    return "OllamaAPIFormat";
  }

  /** Message content is a plain string, and earlier reasoning is not sent back. */
  override claudeContentPolicy(): ClaudeContentPolicy {
    return { ...super.claudeContentPolicy(), image: "note", thinking: "not-carried" };
  }

  /**
   * Maps each block; the order of calls and results is the caller's.
   * System message is prepended as first message.
   */
  override convertMessages(claudeRequest: any, _filterFn?: any): any[] {
    const messages: any[] = [];

    // System message
    if (claudeRequest.system) {
      const content = Array.isArray(claudeRequest.system)
        ? claudeRequest.system.map((i: any) => i.text || i).join("\n\n")
        : claudeRequest.system;
      messages.push({ role: "system", content });
    }

    if (claudeRequest.messages) {
      // The tool of the latest call with an id: an id can be used again in a later turn.
      const toolNames = new Map<string, string>();
      for (const msg of claudeRequest.messages) {
        if (msg.role === "user") {
          messages.push(...this.processUserMessage(msg, toolNames));
        } else if (msg.role === "assistant") {
          messages.push(this.processAssistantMessage(msg, toolNames));
        }
      }
    }

    // An assistant message that held only thinking has nothing for this wire.
    return messages.filter((m) => m.role !== "assistant" || m.content !== "" || m.tool_calls);
  }

  override controlPointers(): ControlPointers {
    return { top_p: "/options/top_p", stop_sequences: "/options/stop" };
  }

  /**
   * Build Ollama native format payload.
   */
  override buildPayload(claudeRequest: any, messages: any[], tools: any[]): any {
    const options: Record<string, number | string[]> = {};
    if (typeof claudeRequest.max_tokens === "number") {
      options.num_predict = claudeRequest.max_tokens;
    }
    if (typeof claudeRequest.temperature === "number") {
      options.temperature = claudeRequest.temperature;
    }
    if (typeof claudeRequest.top_p === "number") options.top_p = claudeRequest.top_p;
    const stop = stopSequencesOf(claudeRequest);
    if (stop.length > 0) options.stop = stop;
    return {
      model: this.modelId,
      messages,
      ...(tools.length > 0 && { tools }),
      ...(Object.keys(options).length > 0 && { options }),
      stream: true,
    };
  }

  override getStreamFormat(): StreamFormat {
    return "ollama-jsonl";
  }

  override getContextWindow(): number {
    return 0; // Unknown — OllamaCloud doesn't report context window
  }

  override supportsVision(): boolean {
    return false;
  }

  // ─── Private helpers ───────────────────────────────────────────────

  /** The turn's results as `tool` messages, then the rest of it as one user message. */
  private processUserMessage(msg: any, toolNames: Map<string, string>): any[] {
    if (!Array.isArray(msg.content)) return [{ role: "user", content: msg.content }];
    const results: any[] = [];
    const textParts: string[] = [];
    for (const block of msg.content) {
      if (block.type !== "tool_result") {
        textParts.push(textOf(block));
        continue;
      }
      const content = resultTextOf(block.content);
      const toolName = toolNames.get(block.tool_use_id);
      if (toolName === undefined) textParts.push(`[Tool Result]: ${content}`);
      else results.push({ role: "tool", tool_name: toolName, content });
    }
    if (textParts.length > 0) results.push({ role: "user", content: textParts.join("\n\n") });
    return results;
  }

  private processAssistantMessage(msg: any, toolNames: Map<string, string>): any {
    if (!Array.isArray(msg.content)) return { role: "assistant", content: msg.content };
    const strings: string[] = [];
    const toolCalls: any[] = [];
    for (const block of msg.content) {
      if (block.type === "text") {
        strings.push(block.text);
      } else if (block.type === "tool_use") {
        toolNames.set(block.id, block.name);
        toolCalls.push({ function: { name: block.name, arguments: block.input ?? {} } });
      }
    }
    return {
      role: "assistant",
      content: strings.join("\n"),
      ...(toolCalls.length > 0 && { tool_calls: toolCalls }),
    };
  }
}

// Backward-compatible alias
/** @deprecated Use OllamaAPIFormat */
export { OllamaAPIFormat as OllamaCloudAdapter };

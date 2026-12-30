/**
 * LocalModelAdapter — adapter for local OpenAI-compatible providers.
 *
 * Wraps a model-specific adapter (Qwen, DeepSeek, etc.) and adds
 * local-model-specific behaviors:
 * - System prompt guidance (tool calling, conversation handling), naming only the request's tools
 * - Model-family sampling parameters (Qwen, DeepSeek, Llama, Mistral)
 * - The client's max_tokens unchanged, 8192 when it sends none
 * - Qwen /no_think toggle
 * - Strip cloud-only thinking params
 * - MLX simple format for message conversion
 */

import type { ClaudeContentPolicy } from "../handlers/shared/format/claude-content.js";
import { mapToolChoiceToOpenAI } from "../handlers/shared/format/openai-tools.js";
import { log } from "../logger.js";
import type { StreamFormat } from "../providers/transport/types.js";
import { type AdapterResult, BaseAPIFormat } from "./base-api-format.js";
import { resolveModelDialect } from "./dialect-manager.js";

interface SamplingParams {
  temperature: number;
  top_p: number;
  top_k: number;
  min_p: number;
  repetition_penalty: number;
}

export class LocalModelAdapter extends BaseAPIFormat {
  private innerAdapter: BaseAPIFormat;
  private providerName: string;

  constructor(modelId: string, providerName: string) {
    super(modelId);
    this.providerName = providerName;

    this.innerAdapter = resolveModelDialect(modelId);
  }

  // ─── Text processing delegates to inner adapter ───────────────────

  processTextContent(textContent: string, accumulatedText: string): AdapterResult {
    return this.innerAdapter.processTextContent(textContent, accumulatedText);
  }

  shouldHandle(_modelId: string): boolean {
    return true; // Always used explicitly
  }

  getName(): string {
    return `LocalModelAdapter(${this.innerAdapter.getName()})`;
  }

  override reset(): void {
    super.reset();
    this.innerAdapter.reset();
  }

  supportsVision(): boolean {
    return true;
  }

  // ─── Message conversion with system prompt guidance ─────────────────

  /** The simple format `mlx` gets is plain strings: no place for an image or earlier reasoning. */
  override claudeContentPolicy(): ClaudeContentPolicy {
    const policy = super.claudeContentPolicy();
    return this.providerName === "mlx"
      ? { ...policy, image: "note", thinking: "not-carried" }
      : policy;
  }

  override convertMessages(claudeRequest: any, filterIdentityFn?: (s: string) => string): any[] {
    const useSimpleFormat = this.providerName === "mlx";
    const { convertMessagesToOpenAI } = require("../handlers/shared/openai-compat.js");
    const messages = convertMessagesToOpenAI(
      claudeRequest,
      this.modelId,
      filterIdentityFn,
      useSimpleFormat
    );

    // Add guidance to system prompt for local models
    if (messages.length > 0 && messages[0].role === "system") {
      messages[0].content += this.buildSystemGuidance(
        (claudeRequest.tools ?? []).map((tool: { name: string }) => tool.name)
      );
    }

    // Qwen /no_think toggle
    if (this.modelId.toLowerCase().includes("qwen") && process.env.CLAUDISH_QWEN_NO_THINK === "1") {
      if (messages.length > 0 && messages[0].role === "system") {
        messages[0].content = `/no_think\n\n${messages[0].content}`;
        log(`[${this.getName()}] Added /no_think to disable Qwen thinking mode`);
      }
    }

    return messages;
  }

  // ─── Tool conversion ─────────────────────────────────────────────────

  override convertTools(claudeRequest: any, summarize = false): any[] {
    const { convertToolsToOpenAI } = require("../handlers/shared/openai-compat.js");
    return convertToolsToOpenAI(claudeRequest, summarize);
  }

  // ─── Payload with model-family sampling params ──────────────────────

  override buildPayload(claudeRequest: any, messages: any[], tools: any[]): any {
    const sampling = this.getSamplingParams();
    const maxTokens = claudeRequest.max_tokens ?? 8192;

    log(
      `[${this.getName()}] Sampling: temp=${sampling.temperature}, top_p=${sampling.top_p}, top_k=${sampling.top_k}, max_tokens=${maxTokens}`
    );

    const payload: any = {
      model: this.modelId,
      messages,
      temperature: sampling.temperature,
      top_p: sampling.top_p,
      top_k: sampling.top_k,
      min_p: sampling.min_p,
      repetition_penalty: sampling.repetition_penalty > 1 ? sampling.repetition_penalty : undefined,
      stream: true,
      max_tokens: maxTokens,
      tools: tools.length > 0 ? tools : undefined,
      stream_options: { include_usage: true },
    };

    // The tools.length guard is this adapter's own: a local relay handed a
    // tool_choice with no tools to choose from rejects the whole request.
    if (tools.length > 0) {
      const toolChoice = mapToolChoiceToOpenAI(claudeRequest.tool_choice);
      if (toolChoice !== undefined) {
        payload.tool_choice = toolChoice;
      }
    }

    // AFTER the literal above, so an explicit caller `top_p` wins over the
    // family default this adapter picked. The default is a guess about the
    // model; the request is a statement about this turn.
    this.applyOpenAISamplingParams(payload, claudeRequest);

    return payload;
  }

  // ─── Request post-processing ────────────────────────────────────────

  protected override prepareRequestCommon(request: any, originalRequest: any): any {
    // Delegate to inner adapter (Qwen tool name encoding, etc.). The inner
    // adapter's template encodes the names into ITS bindings; this adapter's
    // template then runs over an already-encoded payload and changes nothing.
    // `getToolNameMap()` below merges both, so there is no eager copy here —
    // copying into this instance's bindings would also mean mutating a map the
    // previous request's parser may still be holding.
    this.innerAdapter.prepareRequest(request, originalRequest);

    // Strip cloud-only thinking params that local providers don't understand
    delete request.enable_thinking;
    delete request.thinking_budget;
    delete request.thinking;

    return request;
  }

  override setResponseWireFormat(format: StreamFormat | undefined): void {
    // The inner adapter runs its own prepareRequest template (above) and
    // encodes into its own bindings, so it needs the same answer to "can this
    // response be decoded". Load-bearing here: a local provider can serve this
    // adapter over `ollama-jsonl`, whose parser takes no decode map, while the
    // inner dialect's own `getStreamFormat()` still says "openai-sse".
    super.setResponseWireFormat(format);
    this.innerAdapter.setResponseWireFormat(format);
  }

  override getToolNameMap(): Map<string, string> {
    const map = new Map(super.getToolNameMap());
    for (const [k, v] of this.innerAdapter.getToolNameMap()) {
      map.set(k, v);
    }
    return map;
  }

  override getContextWindow(): number {
    return 32768; // Default — overridden by provider's dynamic context window fetch
  }

  // ─── Model-family sampling parameters ───────────────────────────────

  private getSamplingParams(): SamplingParams {
    const id = this.modelId.toLowerCase();

    if (id.includes("qwen")) {
      // Qwen3 Instruct recommended settings
      return { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0.0, repetition_penalty: 1.05 };
    }
    if (id.includes("deepseek")) {
      return { temperature: 0.6, top_p: 0.95, top_k: 40, min_p: 0.0, repetition_penalty: 1.0 };
    }
    if (id.includes("llama")) {
      return { temperature: 0.7, top_p: 0.9, top_k: 40, min_p: 0.05, repetition_penalty: 1.1 };
    }
    if (id.includes("mistral")) {
      return { temperature: 0.7, top_p: 0.9, top_k: 50, min_p: 0.0, repetition_penalty: 1.0 };
    }
    // Generic defaults
    return { temperature: 0.7, top_p: 0.9, top_k: 40, min_p: 0.0, repetition_penalty: 1.0 };
  }

  // ─── System prompt guidance ─────────────────────────────────────────

  /**
   * A line that names a tool is written only when the request carries that tool:
   * a model told about an absent tool may call it.
   */
  private buildSystemGuidance(toolNames: string[]): string {
    const present = (...names: string[]) => names.filter((name) => toolNames.includes(name));
    // Claude Code's subagent tool is "Agent" in current versions, "Task" in older ones.
    const subagentTools = present("Task", "Agent");
    const subagentPhrase = subagentTools.includes("Task") ? "a Task/agent" : "an Agent";
    const subagentResults =
      subagentTools.length > 0
        ? `
- When you receive results from ${subagentPhrase} you called, SYNTHESIZE those results and continue fulfilling the user's original request.`
        : "";
    const fileSearchResults =
      present("Glob", "Read").length === 2
        ? `
- If you called a Glob/Search and got files, READ important files next, then ANALYZE, then SUGGEST improvements.`
        : "";

    let guidance = `

IMPORTANT INSTRUCTIONS FOR THIS MODEL:

1. OUTPUT BEHAVIOR:
- NEVER output your internal reasoning, thinking process, or chain-of-thought as visible text.
- Only output your final response, actions, or tool calls.
- Do NOT ramble or speculate about what the user might want.

2. CONVERSATION HANDLING:
- Always look back at the ORIGINAL user request in the conversation history.${subagentResults}
- Do NOT ask "What would you like help with?" if there's already a user request in the conversation.
- Only ask for clarification if the FIRST user message in the conversation is unclear.
- After calling tools or agents, continue with the next step - don't restart or ask what to do.

3. CRITICAL - AFTER TOOL RESULTS:
- When you see tool results (like file lists, search results, or command output), ALWAYS continue working.
- Analyze the results and take the next action toward completing the user's request.
- If the user asked for "evaluation and suggestions", you MUST provide analysis and recommendations after seeing the data.
- NEVER stop after just calling one tool - continue until you've fully addressed the user's request.${fileSearchResults}`;

    if (toolNames.length > 0) {
      const isQwen = this.modelId.toLowerCase().includes("qwen");

      if (isQwen) {
        guidance += `

4. TOOL CALLING FORMAT (CRITICAL FOR QWEN):
You MUST use proper OpenAI-style function calling. Do NOT output tool calls as XML text.
When you want to call a tool, use the API's tool_calls mechanism, NOT text like <function=...>.
The tool calls must be structured JSON in the API response, not XML in your text output.

If you cannot use structured tool_calls, format as JSON:
{"name": "tool_name", "arguments": {"param1": "value1", "param2": "value2"}}

5. TOOL PARAMETER REQUIREMENTS:`;
      } else {
        guidance += `

4. TOOL CALLING REQUIREMENTS:`;
      }

      const parameterRules: [names: string[], rule: string][] = [
        [
          subagentTools,
          'always include "description" (3-5 words), "prompt" (detailed instructions), and "subagent_type"',
        ],
        [present("Bash"), 'always include "command" and "description"'],
        [present("Read", "Write", "Edit"), 'always include the full "file_path"'],
        [present("Grep", "Glob"), 'always include "pattern"'],
      ];
      const parameterLines = parameterRules
        .filter(([names]) => names.length > 0)
        .map(([names, rule]) => `\n- For ${names.join("/")}: ${rule}`)
        .join("");

      guidance += `
- When calling tools, you MUST include ALL required parameters. Incomplete tool calls will fail.${parameterLines}
- Ensure your tool call JSON is complete with all required fields before submitting.`;
    }

    return guidance;
  }
}

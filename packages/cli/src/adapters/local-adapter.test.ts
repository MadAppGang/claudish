import { describe, expect, test } from "bun:test";
import { LocalModelAdapter } from "./local-adapter.js";

const SYSTEM = "You are a helpful assistant.";
const GENERIC_MODEL = "some-local-model";
const QWEN_MODEL = "qwen3-coder";
const GUIDED_TOOLS = ["Task", "Bash", "Read", "Write", "Edit", "Grep", "Glob"];

function request(toolNames: string[], extra: Record<string, unknown> = {}) {
  return {
    model: GENERIC_MODEL,
    system: SYSTEM,
    messages: [{ role: "user", content: "hello" }],
    tools: toolNames.map((name) => ({
      name,
      description: "a tool",
      input_schema: { type: "object", properties: {} },
    })),
    ...extra,
  };
}

function guidanceFor(claudeRequest: unknown, modelId = GENERIC_MODEL): string {
  const messages = new LocalModelAdapter(modelId, "ollama").convertMessages(claudeRequest);
  expect(messages[0].role).toBe("system");
  expect(messages[0].content.startsWith(SYSTEM)).toBe(true);
  return messages[0].content.slice(SYSTEM.length);
}

/** Guided tool names the text mentions as whole words; the prose also writes Read as READ. */
function namedTools(guidance: string): string[] {
  return GUIDED_TOOLS.filter((name) =>
    new RegExp(`\\b(?:${name}|${name.toUpperCase()})\\b`).test(guidance)
  );
}

function maxTokensFor(extra: Record<string, unknown>): number {
  const adapter = new LocalModelAdapter(GENERIC_MODEL, "ollama");
  const claudeRequest = request([], extra);
  return adapter.buildPayload(claudeRequest, adapter.convertMessages(claudeRequest), []).max_tokens;
}

describe("LocalModelAdapter max_tokens", () => {
  test("a small client value is sent unchanged", () => {
    expect(maxTokensFor({ max_tokens: 20 })).toBe(20);
  });

  test("a large client value is sent unchanged", () => {
    expect(maxTokensFor({ max_tokens: 100000 })).toBe(100000);
  });

  test("an absent value becomes 8192", () => {
    expect(maxTokensFor({})).toBe(8192);
  });
});

describe("LocalModelAdapter system guidance names only the request's tools", () => {
  test("no tools field: no tool is named", () => {
    expect(namedTools(guidanceFor(request([], { tools: undefined })))).toEqual([]);
  });

  test("an empty tools list: no tool is named", () => {
    expect(namedTools(guidanceFor(request([])))).toEqual([]);
  });

  for (const modelId of [GENERIC_MODEL, QWEN_MODEL]) {
    test(`only calc: no Claude Code tool is named (${modelId})`, () => {
      expect(namedTools(guidanceFor(request(["calc"]), modelId))).toEqual([]);
    });
  }

  test("Read and Bash: both are named, and no absent tool is", () => {
    expect(namedTools(guidanceFor(request(["Read", "Bash"])))).toEqual(["Bash", "Read"]);
  });
});

const COMMON_GUIDANCE = `

IMPORTANT INSTRUCTIONS FOR THIS MODEL:

1. OUTPUT BEHAVIOR:
- NEVER output your internal reasoning, thinking process, or chain-of-thought as visible text.
- Only output your final response, actions, or tool calls.
- Do NOT ramble or speculate about what the user might want.

2. CONVERSATION HANDLING:
- Always look back at the ORIGINAL user request in the conversation history.
- When you receive results from a Task/agent you called, SYNTHESIZE those results and continue fulfilling the user's original request.
- Do NOT ask "What would you like help with?" if there's already a user request in the conversation.
- Only ask for clarification if the FIRST user message in the conversation is unclear.
- After calling tools or agents, continue with the next step - don't restart or ask what to do.

3. CRITICAL - AFTER TOOL RESULTS:
- When you see tool results (like file lists, search results, or command output), ALWAYS continue working.
- Analyze the results and take the next action toward completing the user's request.
- If the user asked for "evaluation and suggestions", you MUST provide analysis and recommendations after seeing the data.
- NEVER stop after just calling one tool - continue until you've fully addressed the user's request.
- If you called a Glob/Search and got files, READ important files next, then ANALYZE, then SUGGEST improvements.`;

const GENERIC_TOOL_HEADING = `

4. TOOL CALLING REQUIREMENTS:`;

const QWEN_TOOL_HEADING = `

4. TOOL CALLING FORMAT (CRITICAL FOR QWEN):
You MUST use proper OpenAI-style function calling. Do NOT output tool calls as XML text.
When you want to call a tool, use the API's tool_calls mechanism, NOT text like <function=...>.
The tool calls must be structured JSON in the API response, not XML in your text output.

If you cannot use structured tool_calls, format as JSON:
{"name": "tool_name", "arguments": {"param1": "value1", "param2": "value2"}}

5. TOOL PARAMETER REQUIREMENTS:`;

const TOOL_RULES = `
- When calling tools, you MUST include ALL required parameters. Incomplete tool calls will fail.
- For Task: always include "description" (3-5 words), "prompt" (detailed instructions), and "subagent_type"
- For Bash: always include "command" and "description"
- For Read/Write/Edit: always include the full "file_path"
- For Grep/Glob: always include "pattern"
- Ensure your tool call JSON is complete with all required fields before submitting.`;

describe("LocalModelAdapter system guidance for the subagent tool", () => {
  for (const modelId of [GENERIC_MODEL, QWEN_MODEL]) {
    test(`Agent without Task: the subagent lines name Agent (${modelId})`, () => {
      const guidance = guidanceFor(request(["Agent"]), modelId);
      expect(guidance).toMatch(/When you receive results from .*\bAgent\b.*SYNTHESIZE/);
      expect(guidance).toContain(
        '- For Agent: always include "description" (3-5 words), "prompt" (detailed instructions), and "subagent_type"'
      );
      expect(namedTools(guidance)).toEqual([]);
    });
  }

  test("Task without Agent: the subagent lines keep their text", () => {
    const guidance = guidanceFor(request(["Task"]));
    expect(guidance).toContain(
      "- When you receive results from a Task/agent you called, SYNTHESIZE"
    );
    expect(guidance).toContain(
      '- For Task: always include "description" (3-5 words), "prompt" (detailed instructions), and "subagent_type"'
    );
    expect(guidance).not.toMatch(/\bAgent\b/);
  });
});

describe("LocalModelAdapter system guidance for the full Claude Code tool set", () => {
  test("a generic model gets the whole text", () => {
    expect(guidanceFor(request(GUIDED_TOOLS))).toBe(
      COMMON_GUIDANCE + GENERIC_TOOL_HEADING + TOOL_RULES
    );
  });

  test("a Qwen model gets the whole text with its own tool-call format section", () => {
    expect(guidanceFor(request(GUIDED_TOOLS), QWEN_MODEL)).toBe(
      COMMON_GUIDANCE + QWEN_TOOL_HEADING + TOOL_RULES
    );
  });
});

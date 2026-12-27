import { describe, expect, test } from "bun:test";
import { toolReferencesAsText } from "./tool-reference-text.js";

describe("toolReferencesAsText", () => {
  test("renders declared and undeclared references while preserving text and input", () => {
    const messages = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "x",
            content: [
              { type: "text", text: "Found tools:" },
              { type: "tool_reference", tool_name: "CronList" },
              { type: "tool_reference", tool_name: "Missing" },
            ],
          },
        ],
      },
    ];
    messages[0].content.push({
      type: "text",
      tool_use_id: "keep",
      content: [{ type: "text", text: "after" }],
    });
    const before = JSON.stringify(messages);
    const result = toolReferencesAsText(messages, new Set(["CronList"]));
    expect(result[0].content[0].content).toEqual([
      { type: "text", text: "Found tools:" },
      { type: "text", text: "Loaded: CronList. It is in your tool list now." },
      { type: "text", text: "Not loaded: Missing. It is not in your tool list." },
    ]);
    expect(result[0].content[1]).toBe(messages[0].content[1]);
    expect(JSON.stringify(messages)).toBe(before);
  });

  test("preserves plain message and tool-result content", () => {
    const plain = { role: "user", content: "hello" };
    const result = { role: "user", content: [{ type: "tool_result", content: "plain" }] };
    expect(toolReferencesAsText([plain], new Set())[0]).toBe(plain);
    expect(toolReferencesAsText([result], new Set())[0].content[0]).toBe(result.content[0]);
  });

  test("leaves non-user messages alone and drops nameless references", () => {
    const assistant = { role: "assistant", content: [{ type: "tool_reference", tool_name: "X" }] };
    const user = {
      role: "user",
      content: [
        {
          type: "tool_result",
          content: [{ type: "tool_reference" }, { type: "tool_reference", tool_name: "" }],
        },
      ],
    };
    expect(toolReferencesAsText([assistant], new Set())[0]).toBe(assistant);
    expect(toolReferencesAsText([user], new Set())[0].content[0].content).toEqual([]);
  });
});

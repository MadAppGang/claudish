/**
 * The startup notice printed when a real ANTHROPIC_API_KEY is hidden from the
 * spawned Claude Code. It says nothing about image descriptions: with the key
 * hidden they are signed with Claude Code's login.
 */

import { describe, expect, test } from "bun:test";
import { hiddenAnthropicKeyNotice } from "./claude-runner.js";
import type { ClaudishConfig } from "./types.js";

const config = {} as ClaudishConfig;

describe("hiddenAnthropicKeyNotice", () => {
  test("keeps the API billing advice on a classifier-only launch", () => {
    expect(hiddenAnthropicKeyNotice(config, false)).toContain("--anthropic-api-billing");
  });

  test.each([false, true])("does not mention image descriptions (native role: %p)", (native) => {
    expect(hiddenAnthropicKeyNotice(config, native)).not.toContain("image descriptions");
  });
});

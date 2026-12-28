import { describe, expect, test } from "bun:test";
import {
  CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY,
  convertOpenAIRequestToAnthropic,
  readClientChatTemplateReasoningEffort,
} from "./openai-request-to-anthropic.js";

/**
 * #1872 — a client's `chat_template_kwargs.reasoning_effort` is NOT a thinking
 * BUDGET: it is the engine's own depth knob, to be handed back unchanged. Until
 * this fix the ingress read `enable_thinking` and the top-level
 * `reasoning_effort` only, so the field was dropped at the ingress edge and the
 * measured local engine (a chat template with no `enable_thinking`, reading
 * `reasoning_effort` from low to xhigh, `none` answering 400) kept its medium
 * default no matter what the client asked.
 *
 * The carriage is the Hono Context, not the converted body — that body is what
 * the native lane serializes and what the capture writes, so its keys and its
 * bytes are exactly today's. These pins cover the CONVERTER half (what it must
 * NOT change) and the read/validate half; the route → handler hand-off and the
 * outbound write are pinned at the route by
 * `proxy-server-openai-ingress-reasoning-effort.test.ts` (R1-R10).
 */
describe("#1872 — the client's chat_template_kwargs.reasoning_effort is read, validated, never folded into a budget", () => {
  const base = { model: "swift-1.5-27b", messages: [{ role: "user", content: "hi" }] };

  test("a known value is read back unchanged", () => {
    expect(
      readClientChatTemplateReasoningEffort({
        ...base,
        chat_template_kwargs: { reasoning_effort: "low" },
      })
    ).toBe("low");
  });

  test("the depth knob is not a budget: no thinking block, no budget raising, no new body key", () => {
    // The #435 ladder maps the TOP-LEVEL `reasoning_effort` (OpenAI's own
    // budget knob) onto budget_tokens. `chat_template_kwargs.reasoning_effort`
    // is a different field for a different engine: folding it into that ladder
    // would silently turn the client's depth ask into an Anthropic budget.
    const body = { ...base, chat_template_kwargs: { reasoning_effort: "high" } };
    const out = convertOpenAIRequestToAnthropic(body);
    expect(readClientChatTemplateReasoningEffort(body)).toBe("high");
    expect(out.thinking).toBeUndefined();
    expect(out.max_tokens).toBe(16_384); // untouched placeholder (#2069), no budget raising
    expect(out.reasoning_effort).toBeUndefined();
    expect(out.chat_template_kwargs).toBeUndefined();
    // The converted body must stay byte-identical to today's: the carriage is
    // the Context, so ANY new enumerable key here would land in a native
    // upstream body and in the capture.
    expect(Object.keys(out)).toEqual(Object.keys(convertOpenAIRequestToAnthropic(base)));
    expect(JSON.stringify(out)).toBe(JSON.stringify(convertOpenAIRequestToAnthropic(base)));
  });

  test("an unknown value is dropped (never thrown, never carried)", () => {
    for (const bad of ["ultra", "", "LOW", " low ", 42, null, { level: "low" }, ["low"]]) {
      expect(
        readClientChatTemplateReasoningEffort({
          ...base,
          chat_template_kwargs: { reasoning_effort: bad },
        })
      ).toBeUndefined();
      const out = convertOpenAIRequestToAnthropic({
        ...base,
        chat_template_kwargs: { reasoning_effort: bad },
      });
      expect(out.thinking).toBeUndefined();
      expect(Object.keys(out)).toEqual(Object.keys(convertOpenAIRequestToAnthropic(base)));
    }
  });

  test("a hostile `__proto__` token is not an accepted level", () => {
    // The accepted set is a Set, not a plain object lookup: `constructor` or
    // `__proto__` must not read back as a carried level.
    for (const bad of ["__proto__", "constructor", "toString"]) {
      expect(
        readClientChatTemplateReasoningEffort({
          ...base,
          chat_template_kwargs: { reasoning_effort: bad },
        })
      ).toBeUndefined();
    }
  });

  test("a thinking-OFF ask still produces the disabled block, and the depth knob is read beside it", () => {
    const body = {
      ...base,
      enable_thinking: false,
      chat_template_kwargs: { reasoning_effort: "low" },
    };
    const out = convertOpenAIRequestToAnthropic(body);
    expect(out.thinking).toEqual({ type: "disabled" });
    expect(readClientChatTemplateReasoningEffort(body)).toBe("low");
  });

  test("the vLLM spelling of thinking off does not swallow the depth knob either", () => {
    const body = {
      ...base,
      chat_template_kwargs: { enable_thinking: false, reasoning_effort: "low" },
    };
    const out = convertOpenAIRequestToAnthropic(body);
    expect(out.thinking).toEqual({ type: "disabled" });
    expect(readClientChatTemplateReasoningEffort(body)).toBe("low");
  });

  test("the top-level OpenAI reasoning_effort keeps its #435 meaning — the two fields are independent", () => {
    const body = {
      ...base,
      reasoning_effort: "low",
      chat_template_kwargs: { reasoning_effort: "xhigh" },
    };
    const out = convertOpenAIRequestToAnthropic(body);
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 8000 });
    expect(readClientChatTemplateReasoningEffort(body)).toBe("xhigh");
  });

  test("no knob → nothing to carry, and the context key is a plain string", () => {
    expect(readClientChatTemplateReasoningEffort(base)).toBeUndefined();
    expect(
      readClientChatTemplateReasoningEffort({
        ...base,
        chat_template_kwargs: { enable_thinking: true },
      })
    ).toBeUndefined();
    expect(typeof CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY).toBe("string");
  });
});

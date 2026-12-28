import { describe, expect, test } from "bun:test";
import {
  CLIENT_OPENAI_TOOLS,
  OPENAI_INGRESS_DEFAULT_MAX_TOKENS,
  clientToolStrict,
  convertOpenAIRequestToAnthropic,
  openAIIngressDefaultMaxTokens,
  readClientTools,
} from "./openai-request-to-anthropic.js";

describe("convertOpenAIRequestToAnthropic", () => {
  test("passes model + stream through and defaults max_tokens", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "glm-5.2",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(out.model).toBe("glm-5.2");
    expect(out.stream).toBeUndefined();
    expect(out.max_tokens).toBe(16_384); // Anthropic requires it; OpenAI doesn't send it (#2069)
  });

  test("preserves stream:true", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "glm-5.2",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(out.stream).toBe(true);
  });

  test("maps max_completion_tokens (o1+) when max_tokens absent", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "o1",
      max_completion_tokens: 2048,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(out.max_tokens).toBe(2048);
  });

  test("system + developer messages collapse into top-level system string", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "developer", content: "Use metric." },
        { role: "user", content: "hi" },
      ],
    });
    expect(out.system).toBe("Be brief.\n\nUse metric.");
    expect(out.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "hi" }] });
  });

  // Semantic Kernel ITextGenerationService serializes a plain prompt string as a
  // SINGLE system message — before this degradation the converted body carried an
  // empty `messages` array and the upstream answered 400 "No user query found in
  // messages." (measured 2026-10-15, Qwen lane, facade + hub identical).
  test("system-only conversation degrades to a user turn, not an empty body", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "qwen3.6-35b-a3b",
      messages: [{ role: "system", content: "Summarize the French revolution." }],
    });
    expect(out.system).toBeUndefined();
    expect(out.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Summarize the French revolution." }] },
    ]);
  });

  test("multiple system-only messages join into the synthesized user turn", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [
        { role: "system", content: "Part one." },
        { role: "developer", content: "Part two." },
      ],
    });
    expect(out.system).toBeUndefined();
    expect(out.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Part one.\n\nPart two." }] },
    ]);
  });

  test("user string content → text block", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [{ role: "user", content: "hello world" }],
    });
    expect(out.messages[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "hello world" }],
    });
  });

  test("user multimodal parts → text + image blocks", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this?" },
            { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
          ],
        },
      ],
    });
    const block = out.messages[0].content;
    expect(block[0]).toEqual({ type: "text", text: "what is this?" });
    expect(block[1]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "QUJD" },
    });
  });

  test("image_url http URL → url source", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }],
        },
      ],
    });
    expect(out.messages[0].content[0]).toEqual({
      type: "image",
      source: { type: "url", url: "https://x/y.png" },
    });
  });

  test("assistant tool_calls → tool_use blocks with parsed input", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [
        { role: "user", content: "list files" },
        {
          role: "assistant",
          content: "Running it.",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "list", arguments: '{"path": "/tmp"}' },
            },
          ],
        },
      ],
    });
    const asst = out.messages[1];
    expect(asst.role).toBe("assistant");
    // text block first, then tool_use
    expect(asst.content[0]).toEqual({ type: "text", text: "Running it." });
    expect(asst.content[1]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "list",
      input: { path: "/tmp" },
    });
  });

  test("assistant reasoning_content round-trips as a thinking block", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [
        { role: "user", content: "x" },
        { role: "assistant", reasoning_content: "deducing...", content: "done" },
      ],
    });
    const asst = out.messages[1].content;
    expect(asst[0]).toEqual({ type: "thinking", thinking: "deducing..." });
    expect(asst[1]).toEqual({ type: "text", text: "done" });
  });

  test("tool role → user/tool_result keyed by tool_call_id", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [
        { role: "user", content: "x" },
        { role: "tool", tool_call_id: "call_1", content: "[\"a\",\"b\"]" },
      ],
    });
    expect(out.messages[1]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call_1", content: '["a","b"]' }],
    });
  });

  test("malformed tool arguments parse to {} (never throws)", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [
        { role: "user", content: "x" },
        {
          role: "assistant",
          tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{broken" } }],
        },
      ],
    });
    expect(out.messages[1].content[0]).toEqual({ type: "tool_use", id: "c1", name: "f", input: {} });
  });

  test("function tools → Anthropic tool definitions (input_schema)", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [{ role: "user", content: "x" }],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        },
      ],
    });
    expect(out.tools[0]).toEqual({
      name: "get_weather",
      description: "Get weather",
      input_schema: { type: "object", properties: { city: { type: "string" } } },
    });
  });

  test("strict tool sets additionalProperties:false", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [{ role: "user", content: "x" }],
      tools: [
        {
          type: "function",
          strict: true,
          function: { name: "f", parameters: { type: "object", properties: {} } },
        },
      ],
    });
    expect(out.tools[0].input_schema.additionalProperties).toBe(false);
  });

  test("tool_choice variants map correctly", () => {
    const cases: [any, any][] = [
      ["auto", { type: "auto" }],
      ["none", { type: "none" }],
      ["required", { type: "any" }],
      [{ type: "function", function: { name: "f" } }, { type: "tool", name: "f" }],
    ];
    for (const [input, expected] of cases) {
      const out = convertOpenAIRequestToAnthropic({
        model: "m",
        messages: [{ role: "user", content: "x" }],
        tool_choice: input,
      });
      expect(out.tool_choice).toEqual(expected);
    }
  });

  test("stop + user + sampling params map", () => {
    const out = convertOpenAIRequestToAnthropic({
      model: "m",
      messages: [{ role: "user", content: "x" }],
      temperature: 0.5,
      top_p: 0.9,
      stop: ["END", "STOP"],
      user: "u123",
    });
    expect(out.temperature).toBe(0.5);
    expect(out.top_p).toBe(0.9);
    expect(out.stop_sequences).toEqual(["END", "STOP"]);
    expect(out.metadata).toEqual({ user_id: "u123" });
  });

  test("does not mutate the input", () => {
    const input = {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "f", parameters: {} } }],
    };
    const snapshot = JSON.parse(JSON.stringify(input));
    convertOpenAIRequestToAnthropic(input);
    expect(input).toEqual(snapshot);
  });

  test("handles empty/degenerate input without throwing", () => {
    expect(() => convertOpenAIRequestToAnthropic({})).not.toThrow();
    expect(() => convertOpenAIRequestToAnthropic(null)).not.toThrow();
    expect(() => convertOpenAIRequestToAnthropic(undefined)).not.toThrow();
    const out = convertOpenAIRequestToAnthropic({});
    expect(out.messages).toEqual([]);
    expect(out.max_tokens).toBe(16_384);
  });
});

describe("#2069 — a request that sends no cap: the ceiling is 16384; a client cap is never touched", () => {
  const base = { model: "glm-5.3", messages: [{ role: "user", content: "hi" }] };

  test("no cap sent → 16384 — the 4096 that cut 3.5 % of a bot's answers is gone", () => {
    expect(OPENAI_INGRESS_DEFAULT_MAX_TOKENS).toBe(16_384);
    expect(convertOpenAIRequestToAnthropic(base).max_tokens).toBe(16_384);
  });

  test("a client cap is the client's: verbatim below, at, or above the default, under either spelling", () => {
    for (const cap of [1, 1500, 4096, 16_384, 32_000, 64_000, 1_000_000]) {
      expect(convertOpenAIRequestToAnthropic({ ...base, max_tokens: cap }).max_tokens).toBe(cap);
      expect(
        convertOpenAIRequestToAnthropic({ ...base, max_completion_tokens: cap }).max_tokens
      ).toBe(cap);
    }
    // `max_tokens` wins when a client sends both.
    expect(
      convertOpenAIRequestToAnthropic({ ...base, max_tokens: 1500, max_completion_tokens: 9000 })
        .max_tokens
    ).toBe(1500);
  });

  test("a cap that is not a number is no cap: the default applies, never a NaN or a string on the wire", () => {
    for (const bad of [null, undefined, "4096", true, {}, []]) {
      expect(
        convertOpenAIRequestToAnthropic({ ...base, max_tokens: bad, max_completion_tokens: bad })
          .max_tokens
      ).toBe(16_384);
    }
  });

  test("the knob: a positive whole number replaces the default; blank, absent or any other spelling is the constant", () => {
    const knob = (value: string | undefined) =>
      openAIIngressDefaultMaxTokens({ CLAUDISH_OPENAI_INGRESS_MAX_TOKENS: value });
    expect(knob(undefined)).toBe(16_384);
    expect(knob("")).toBe(16_384);
    expect(knob("   ")).toBe(16_384);
    expect(knob("4096")).toBe(4096);
    expect(knob(" 8192 ")).toBe(8192);
    expect(knob("1")).toBe(1);
    for (const bad of ["abc", "0", "-5", "1.5", "4_096", "Infinity", "4096 tokens"]) {
      expect(knob(bad)).toBe(16_384);
    }
  });

  test("read per request off the environment: 4096 gives back the earlier numbers, whole", () => {
    const saved = process.env.CLAUDISH_OPENAI_INGRESS_MAX_TOKENS;
    try {
      // biome-ignore lint/performance/noDelete: UNSET is the state under test — an assignment would store a string
      delete process.env.CLAUDISH_OPENAI_INGRESS_MAX_TOKENS;
      expect(convertOpenAIRequestToAnthropic(base).max_tokens).toBe(16_384);

      process.env.CLAUDISH_OPENAI_INGRESS_MAX_TOKENS = "4096";
      expect(convertOpenAIRequestToAnthropic(base).max_tokens).toBe(4096);
      // The pre-#2069 ladder, unchanged: a budget at or above the placeholder
      // raised it to budget + 1; a smaller one left it alone.
      for (const [effort, cap] of [
        ["minimal", 4096],
        ["low", 8001],
        ["medium", 24001],
        ["high", 32001],
      ] as const) {
        expect(
          convertOpenAIRequestToAnthropic({ ...base, reasoning_effort: effort }).max_tokens
        ).toBe(cap);
      }
      // The stream:false caller (/compact) reads the same number.
      expect(convertOpenAIRequestToAnthropic({ ...base, stream: false }).max_tokens).toBe(4096);

      // biome-ignore lint/performance/noDelete: UNSET is the state under test — an assignment would store a string
      delete process.env.CLAUDISH_OPENAI_INGRESS_MAX_TOKENS;
      expect(convertOpenAIRequestToAnthropic(base).max_tokens).toBe(16_384);
    } finally {
      // biome-ignore lint/performance/noDelete: a variable that was UNSET returns to UNSET
      if (saved === undefined) delete process.env.CLAUDISH_OPENAI_INGRESS_MAX_TOKENS;
      else process.env.CLAUDISH_OPENAI_INGRESS_MAX_TOKENS = saved;
    }
  });

  test("the #435 mapping beside the new number: budgets under 16384 leave the cap, 'medium' and 'high' raise it by one", () => {
    const on = convertOpenAIRequestToAnthropic({ ...base, enable_thinking: true });
    expect(on.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(on.max_tokens).toBe(16_384);

    for (const [effort, budget] of [
      ["minimal", 2000],
      ["low", 8000],
    ] as const) {
      const out = convertOpenAIRequestToAnthropic({ ...base, reasoning_effort: effort });
      expect(out.thinking).toEqual({ type: "enabled", budget_tokens: budget });
      expect(out.max_tokens).toBe(16_384);
    }

    for (const [effort, budget] of [
      ["medium", 24000],
      ["high", 32000],
    ] as const) {
      const out = convertOpenAIRequestToAnthropic({ ...base, reasoning_effort: effort });
      expect(out.thinking).toEqual({ type: "enabled", budget_tokens: budget });
      expect(out.max_tokens).toBe(budget + 1);
    }
  });

  test("the input is never written: a no-cap request leaves the client's body as it came", () => {
    const input = { ...base };
    const snapshot = JSON.stringify(input);
    convertOpenAIRequestToAnthropic(input);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(Object.hasOwn(input, "max_tokens")).toBe(false);
  });
});

describe("#435 — request-side thinking controls reach the Anthropic `thinking` object", () => {
  const base = { model: "glm-5.3", messages: [{ role: "user", content: "hi" }] };

  test("enable_thinking:false → {type:'disabled'} — the shape GLM forwards verbatim (37→3 probe)", () => {
    const out = convertOpenAIRequestToAnthropic({ ...base, enable_thinking: false });
    expect(out.thinking).toEqual({ type: "disabled" });
  });

  test("chat_template_kwargs.enable_thinking:false → same disabled block (vLLM spelling)", () => {
    const out = convertOpenAIRequestToAnthropic({ ...base, chat_template_kwargs: { enable_thinking: false } });
    expect(out.thinking).toEqual({ type: "disabled" });
  });

  test("top-level enable_thinking wins over chat_template_kwargs when both present", () => {
    const out = convertOpenAIRequestToAnthropic({
      ...base,
      enable_thinking: false,
      chat_template_kwargs: { enable_thinking: true },
    });
    expect(out.thinking).toEqual({ type: "disabled" });
  });

  test("enable_thinking:true → enabled block with a legal default budget (native lane needs ≥1024)", () => {
    const out = convertOpenAIRequestToAnthropic({ ...base, enable_thinking: true });
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
  });

  test("reasoning_effort maps onto budget_tokens — the exact inverse of openai-api-format's ladder", () => {
    for (const [effort, budget] of [["minimal", 2000], ["low", 8000], ["medium", 24000], ["high", 32000]] as const) {
      const out = convertOpenAIRequestToAnthropic({ ...base, reasoning_effort: effort });
      expect(out.thinking).toEqual({ type: "enabled", budget_tokens: budget });
    }
  });

  test("a defaulted max_tokens rises to fit the effort budget — our placeholder must not invert 'high' into 'minimal'", () => {
    const out = convertOpenAIRequestToAnthropic({ ...base, reasoning_effort: "high" });
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 32000 });
    expect(out.max_tokens).toBe(32001); // budget < max_tokens holds on every wire
    // A small effort still inside the placeholder leaves it untouched (16384
    // since #2069; at a 4096 knob it rises to budget + 1 — pinned there).
    const small = convertOpenAIRequestToAnthropic({ ...base, reasoning_effort: "minimal" });
    expect(small.max_tokens).toBe(16_384);
  });

  test("enable_thinking:true + reasoning_effort — the effort sizes the budget", () => {
    const out = convertOpenAIRequestToAnthropic({ ...base, enable_thinking: true, reasoning_effort: "low" });
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 8000 });
  });

  test("budget clamps to max_tokens - 1 (Qwen requires budget < max_tokens)", () => {
    const out = convertOpenAIRequestToAnthropic({ ...base, reasoning_effort: "high", max_tokens: 2000 });
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 1999 });
  });

  test("no room for a legal enabled block (max_tokens ≤ 1024) → thinking left unset, dialect policy decides", () => {
    const out = convertOpenAIRequestToAnthropic({ ...base, enable_thinking: true, max_tokens: 500 });
    expect(out.thinking).toBeUndefined();
  });

  test("unknown reasoning_effort value is ignored — no partial mapping", () => {
    const out = convertOpenAIRequestToAnthropic({ ...base, reasoning_effort: "ultra" });
    expect(out.thinking).toBeUndefined();
  });

  test("no thinking controls → no thinking field (pre-#435 behavior unchanged)", () => {
    const out = convertOpenAIRequestToAnthropic({ ...base });
    expect(out.thinking).toBeUndefined();
  });
});

describe("#2027 — the strict a client wrote on its tools, carried for the Responses wire", () => {
  const parameters = { type: "object", properties: { command: { type: "string" } }, required: ["command"] };
  const tool = (name: string) => ({ type: "function", function: { name, description: "d", parameters } });
  const clientTools = [
    tool("a"),
    { type: "function", function: { name: "b", description: "d", parameters, strict: true } },
    { ...tool("c"), strict: false },
    { type: "function", strict: true, function: { name: "d", description: "d", parameters, strict: false } },
    { type: "function", function: { name: "e", description: "d", parameters, strict: null } },
    { name: "legacy", parameters, strict: true },
  ];

  test("the Anthropic shape has no room for it: the converted body carries no strict", () => {
    const out = convertOpenAIRequestToAnthropic({ model: "m", messages: [], tools: clientTools });
    expect(out.tools.map((t: any) => Object.keys(t).sort())).toEqual(
      clientTools.map(() => ["description", "input_schema", "name"])
    );
    // A strict tool leaves one trace, and it is not one a reader can tell from
    // a schema the client closed itself.
    expect(out.tools.map((t: any) => t.input_schema.additionalProperties)).toEqual([
      undefined,
      false,
      undefined,
      false,
      undefined,
      false,
    ]);
    expect(Object.getOwnPropertySymbols(out)).toEqual([]);
    expect(JSON.stringify(out)).not.toContain("strict");
  });

  test("the hand-off key is not a string: whatever serializes a body cannot write it", () => {
    expect(typeof CLIENT_OPENAI_TOOLS).toBe("symbol");
    const body: Record<PropertyKey, unknown> = { model: "m" };
    body[CLIENT_OPENAI_TOOLS] = clientTools;
    expect(JSON.stringify(body)).toBe('{"model":"m"}');
    expect(Object.keys(body)).toEqual(["model"]);
  });

  test("readClientTools carries the client's tools verbatim, and nothing when it declares none", () => {
    expect(readClientTools({ tools: clientTools })).toBe(clientTools);
    expect(readClientTools({ tools: [] })).toBeUndefined();
    expect(readClientTools({})).toBeUndefined();
    expect(readClientTools({ tools: "Bash" })).toBeUndefined();
  });

  test("clientToolStrict reads the client's explicit value by name, inside function first, by presence", () => {
    expect(clientToolStrict(clientTools, "a")).toEqual({ has: false });
    expect(clientToolStrict(clientTools, "b")).toEqual({ has: true, value: true });
    expect(clientToolStrict(clientTools, "c")).toEqual({ has: true, value: false });
    expect(clientToolStrict(clientTools, "d")).toEqual({ has: true, value: false });
    expect(clientToolStrict(clientTools, "e")).toEqual({ has: true, value: null });
    expect(clientToolStrict(clientTools, "legacy")).toEqual({ has: true, value: true });
    expect(clientToolStrict(clientTools, "never_declared")).toEqual({ has: false });
  });

  test("nothing carried reads as no explicit value: a lost key, a non-array, a nameless tool", () => {
    expect(clientToolStrict(undefined, "a")).toEqual({ has: false });
    expect(clientToolStrict("Bash", "a")).toEqual({ has: false });
    expect(clientToolStrict([{ type: "function", function: { parameters } }], "a")).toEqual({ has: false });
  });
});

/**
 * OpenAI → Anthropic request conversion.
 *
 * The mirror of `openai-messages.ts` (which goes Anthropic → OpenAI for upstream
 * providers). This module sits at the *ingress* edge: an OpenAI-compatible
 * client (sk-agent, any `AsyncOpenAI` consumer) POSTs to `/v1/chat/completions`,
 * and we translate its body into the Anthropic shape that the rest of the
 * pipeline (`getHandlerForRequest` → `ComposedHandler.handle`) already speaks.
 * Reusing that pipeline is the whole point: the OpenAI client inherits the
 * routing cascade, budget failover, accounting, and leak policy for free.
 *
 * References the mapping logic of the dormant `transform.ts` primitives
 * (`sanitizeRoot`, `mapTools`, `mapToolChoice`, `transformMessages`) for
 * consistency, but is self-contained and tested — those primitives were never
 * wired to a live path and coupling a new critical client surface to untested
 * internals is the wrong risk.
 *
 * Never throws: a malformed OpenAI body degrades to a best-effort Anthropic
 * body rather than killing the request (never-hang priority).
 */

import { log } from "../../../logger.js";

/** Anthropic image source. */
function imageSourceFromImageUrl(url: string): any {
  // data:[<mediatype>][;base64],<data>
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (m) {
    return {
      type: "base64",
      media_type: m[1] || "image/png",
      data: m[3] ?? "",
    };
  }
  // Plain URL — Anthropic accepts a `url` source for URL-reachable images.
  return { type: "url", url };
}

/** Parse a tool-call arguments payload (OpenAI sends it stringified). Never throws. */
function parseArguments(raw: unknown): any {
  if (raw == null) return {};
  if (typeof raw === "object") return raw;
  if (typeof raw !== "string") return {};
  try {
    return JSON.parse(raw);
  } catch {
    // Partial/malformed JSON (rare, but a streaming accumulator could land here).
    return {};
  }
}

/** Convert an OpenAI content part (or string) to Anthropic content blocks. */
function openAIContentToBlocks(content: any): any[] {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];

  const blocks: any[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part) blocks.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    if (part.type === "text") {
      if (part.text) blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image_url" && part.image_url?.url) {
      blocks.push({ type: "image", source: imageSourceFromImageUrl(part.image_url.url) });
    } else if (part.type === "input_text" && part.text) {
      // Some newer OpenAI reasoning schemas use input_text.
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "input_image" && part.image_url) {
      blocks.push({ type: "image", source: imageSourceFromImageUrl(part.image_url) });
    }
    // Unknown part types are dropped rather than corrupting the Anthropic body.
  }
  return blocks;
}

/** Extract flat text from an OpenAI message content (for system extraction). */
function extractText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p: any) => (typeof p === "string" ? p : p?.text ?? ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Map an OpenAI tool_choice to the Anthropic tool_choice shape. */
function mapToolChoice(tc: any): any | undefined {
  if (tc == null) return undefined;
  if (typeof tc === "string") {
    if (tc === "none") return { type: "none" };
    if (tc === "required") return { type: "any" };
    return { type: "auto" }; // "auto" and unknown → auto
  }
  if (typeof tc === "object") {
    // OpenAI: {type:"function", function:{name}} — also handle legacy function_call.
    const name = tc.function?.name ?? tc.name;
    if (name) return { type: "tool", name };
  }
  return undefined;
}

/** Map OpenAI function tools to Anthropic tool definitions. */
function mapTools(tools: any[] | undefined): any[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const out: any[] = [];
  for (const t of tools) {
    const fn = t?.function ?? (t?.type === "function" ? t : null);
    // Legacy `functions[]` entries (no wrapper) — tolerate.
    const def = fn ?? t;
    if (!def?.name) continue;
    const tool: any = {
      name: def.name,
      description: def.description ?? "",
      input_schema: def.parameters ?? { type: "object", properties: {} },
    };
    if (def.strict === true || t?.strict === true) {
      tool.input_schema = { ...tool.input_schema, additionalProperties: false };
    }
    out.push(tool);
  }
  return out.length ? out : undefined;
}

/**
 * #2027 — the client's own tool definitions of an OpenAI-ingress request,
 * handed to an adapter BESIDE its transform copy of the body. The Anthropic
 * tool shape has no room for a function tool's `strict`, so `mapTools` drops
 * it; the Responses wire needs it back (#2028 sends an absent `strict` as
 * `false`, which turned an explicitly strict tool into a lax one on that
 * ingress — measured 27/12 on main).
 *
 * A Symbol key, on purpose: never enumerated, never written by
 * `JSON.stringify` — it cannot reach an upstream wire, and an adapter that
 * does not read it (every lane but Responses) never sees it. Its absence means
 * "nothing carried" and is the earlier reading.
 */
export const CLIENT_OPENAI_TOOLS = Symbol("claudish.clientOpenAITools");

/**
 * #2027 — the `strict` a client wrote on its tools (`/v1/chat/completions`).
 * Same carriage as #1872 and #1993, for the same reason: the converted
 * (Anthropic) body has no room for it. The route puts the client's `tools` in
 * the Hono Context under this key; ComposedHandler hands them to the adapter
 * beside the body ({@link CLIENT_OPENAI_TOOLS}).
 */
export const CLIENT_TOOLS_CONTEXT_KEY = "claudishClientTools";

/**
 * #2027 — the client's `tools` to carry, read off the ORIGINAL OpenAI body;
 * `undefined` when it declares none (the route then sets no Context key).
 */
export function readClientTools(openai: { tools?: unknown }): unknown[] | undefined {
  return Array.isArray(openai?.tools) && openai.tools.length > 0 ? openai.tools : undefined;
}

/**
 * The explicit `strict` the client wrote for the tool named `name`, read from
 * {@link CLIENT_OPENAI_TOOLS}: inside `function` first, else on the envelope,
 * BY PRESENCE — the order and the rule the Responses adapter applies to a tool
 * that carries it. `has` is false when the client wrote none, when no tool of
 * that name is found, or when nothing was carried.
 */
export function clientToolStrict(
  clientTools: unknown,
  name: string
): { has: boolean; value?: unknown } {
  if (!Array.isArray(clientTools)) return { has: false };
  for (const t of clientTools) {
    // Same tolerance as `mapTools`: a wrapped tool, a flat function tool, or a
    // legacy `functions[]` entry.
    const fn = t?.function ?? (t?.type === "function" ? t : null);
    const def = fn ?? t;
    if (def?.name !== name) continue;
    const own = [fn, t].find((level) => level && Object.hasOwn(level, "strict"));
    return own ? { has: true, value: own.strict } : { has: false };
  }
  return { has: false };
}

/**
 * #1872 — the value a client wrote under `chat_template_kwargs.reasoning_effort`
 * is the endpoint's OWN depth knob, not OpenAI's budget knob. The converter
 * below must not fold it into the #435 `thinking` budget ladder (it would size
 * an Anthropic `budget_tokens` out of a depth ask), and it must not drop it
 * either (measured 22/12: the local engine reads this field alone, so through
 * the hub `reasoning_effort: low` cost 296 output tokens where the engine alone
 * spent 117). ComposedHandler writes it back verbatim, on the OpenAI wire of a
 * custom endpoint only (composed-handler.ts, step 5a-ter).
 *
 * CARRIAGE: nothing is attached to the converted body — that object IS what the
 * native lane serializes to api.anthropic.com and what the capture writes. The
 * route puts the client's verbatim value in the Hono Context (proxy-server.ts,
 * `/v1/chat/completions`, right after the conversion) under this exported
 * CONTEXT KEY, and ComposedHandler reads it there, on the OpenAI wire of a
 * custom endpoint only (composed-handler.ts, step 5a-ter). The converted body
 * keeps exactly today's shape and bytes, for every lane, and the cascade may
 * clone it freely.
 */
export const CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY =
  "claudishClientChatTemplateReasoningEffort";

/**
 * #1872 — the tokens carried, exactly as spelled. The union of the two effort
 * tables this fork already owns: the #435 budget ladder below
 * (`effortBudget`) and the #667 depth ladder (`EFFORT_TARGET_LADDER`,
 * composed-handler.ts). Anything else is "unknown": dropped with a log line,
 * never thrown, never refused — the engine's own default applies. The client's
 * string is carried verbatim, so `HIGH` is unknown too: the knob is the
 * engine's, its levels are lowercase, and rewriting a client's value is how a
 * proxy starts answering a question nobody asked.
 */
export const CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_LEVELS: ReadonlySet<string> = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * #1872 — read the client's `chat_template_kwargs.reasoning_effort` off the
 * ORIGINAL OpenAI body (the converted body carries nothing of it). Returns the
 * value to write, or `undefined` when there is nothing to carry.
 */
export function readClientChatTemplateReasoningEffort(openai: {
  chat_template_kwargs?: { reasoning_effort?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}): string | undefined {
  const raw = openai?.chat_template_kwargs?.reasoning_effort;
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_LEVELS.has(raw)) {
    return raw;
  }
  log(
    `[Effort] unrecognized chat_template_kwargs.reasoning_effort ${JSON.stringify(raw)?.slice(0, 64)} dropped at the OpenAI ingress — serving without it (#1872)`
  );
  return undefined;
}

/**
 * #1993 — the client's `response_format` (OpenAI structured outputs). The
 * Anthropic request shape has no such field, so the converter below writes
 * nothing of it; the route puts it in the Hono Context under this key and
 * ComposedHandler writes it back verbatim, on the OpenAI wire of a custom
 * endpoint only (composed-handler.ts, step 5a-quater). Same carriage as #1872,
 * for the same reason: the converted body keeps today's shape and bytes.
 */
export const CLIENT_RESPONSE_FORMAT_CONTEXT_KEY = "claudishClientResponseFormat";

const CLIENT_RESPONSE_FORMAT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "json_object",
  "json_schema",
]);

/**
 * #1993 — the line a serving lane writes when it was asked for a
 * `response_format` and does not send it. One wording for every lane.
 * It speaks of THIS attempt (#1999): a later cascade step may carry the field.
 */
export function responseFormatNotSentLine(provider: string, wire: string): string {
  return `[ResponseFormat] response_format not sent to ${provider} (wire ${wire}; only a custom endpoint on the OpenAI wire takes it) — this attempt goes without it (#1993)`;
}

/**
 * #1993 — read the client's `response_format` off the ORIGINAL OpenAI body.
 * Returns the object to write, or `undefined` when there is nothing to carry
 * (absent, `null`, or not one of the three OpenAI shapes — the last is logged).
 * Only the `type` is checked: the schema inside is the engine's to judge.
 */
export function readClientResponseFormat(openai: {
  response_format?: unknown;
  [key: string]: unknown;
}): Record<string, unknown> | undefined {
  const raw = openai?.response_format;
  if (raw === undefined || raw === null) return undefined;
  const type = (raw as { type?: unknown }).type;
  if (typeof type === "string" && CLIENT_RESPONSE_FORMAT_TYPES.has(type)) {
    return raw as Record<string, unknown>;
  }
  // The value is the client's own data: the line names its JS type, never its
  // content (#1999). An object also names the JS type of its `type` field, so
  // a malformed shape is readable (`object, type: string`) without echoing a
  // single character of the client's value.
  const rawType = typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? `, type: ${typeof (raw as { type?: unknown }).type}`
    : "";
  log(
    `[ResponseFormat] response_format dropped at the OpenAI ingress — not an object of type text, json_object or json_schema (got ${typeof raw}${rawType}) — serving without it (#1993)`,
    true
  );
  return undefined;
}

/**
 * #2069 — the `max_tokens` this ingress writes when a `/v1/chat/completions`
 * request sends no cap (`max_tokens`, `max_completion_tokens`).
 *
 * On the OpenAI wire an absent cap means "answer up to the model's limit". The
 * Anthropic shape requires the field, and until #2069 the placeholder that
 * filled it was 4096 — which became the cut: the issue reads 113 of 3 217
 * answers of one bot (3.5 %) ending on `stop_reason: max_tokens` in the hub
 * ledger, 24/12 → 28/12 12:20Z (the issue's measure, not this module's).
 *
 * 16 384 is a CEILING, not a purchase: a model stops at its own answer. A cap
 * the client sent is never touched — the two branches that read it come first.
 * The issue named 32 000 as the order of magnitude (Claude Code's default);
 * 16 384 is the value the Hermes bot's side answered "suits when the model has
 * no known limit" (relayed by the coordinator, 28/12 15:51Z) — 4× the 4096 it
 * replaces, and the knob below puts any other number back.
 *
 * What bounds it downstream, and what does not:
 *  - `ComposedHandler` (step 4) clamps `max_tokens` on every wire it serves,
 *    before the body reaches the wire adapter: to the endpoint's declared `maxOutputTokens`
 *    (#431), and to the room a declared `contextLimit` leaves after the prompt
 *    (#441 — vLLM counts prompt + output and refuses rather than trims).
 *  - The native Anthropic lane does not pass through that clamp: the value
 *    written here is the value api.anthropic.com receives.
 *  - No per-model output limit is read on the serving path — the slim catalog
 *    carries `contextWindow` only (`SlimModelEntry`) — so there is no table
 *    here to consult. The limit the proxy KNOWS is the one its operator
 *    declared on the endpoint.
 */
export const OPENAI_INGRESS_DEFAULT_MAX_TOKENS = 16_384;

/**
 * #2069 — the ingress default for THIS request: the knob when it names a
 * positive whole number, else {@link OPENAI_INGRESS_DEFAULT_MAX_TOKENS}.
 * Unset, blank, or any other spelling (a word, `0`, a fraction) is the
 * constant — never a thrown error, never a NaN on a wire.
 *
 * Read PER REQUEST, so `CLAUDISH_OPENAI_INGRESS_MAX_TOKENS=4096` gives back
 * the number that left before #2069 without a restart (a compose-deployed
 * container still needs a recreate to see a new value, #310).
 */
export function openAIIngressDefaultMaxTokens(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = (env.CLAUDISH_OPENAI_INGRESS_MAX_TOKENS ?? "").trim();
  if (!raw) return OPENAI_INGRESS_DEFAULT_MAX_TOKENS;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : OPENAI_INGRESS_DEFAULT_MAX_TOKENS;
}

/**
 * Convert an OpenAI `/v1/chat/completions` request body to the Anthropic
 * `/v1/messages` request shape. Returns a fresh object; the input is untouched.
 */
export function convertOpenAIRequestToAnthropic(openai: any): any {
  const src = openai ?? {};
  const out: any = {};

  // Model + stream pass straight through — `getHandlerForRequest` does all
  // provider/role resolution on the model string.
  out.model = src.model;
  if (src.stream === true) out.stream = true;

  // System / developer messages → top-level `system` (Anthropic takes one string).
  const systemParts: string[] = [];
  const transformed: any[] = [];
  for (const msg of Array.isArray(src.messages) ? src.messages : []) {
    if (!msg) continue;
    if (msg.role === "system" || msg.role === "developer") {
      const t = extractText(msg.content);
      if (t) systemParts.push(t);
      continue;
    }

    if (msg.role === "tool" || msg.role === "function") {
      // OpenAI tool result → Anthropic user/tool_result block.
      transformed.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: msg.tool_call_id ?? msg.name ?? "unknown",
            content: msg.content ?? "",
          },
        ],
      });
      continue;
    }

    if (msg.role === "assistant") {
      const blocks: any[] = [];
      // Round-trip reasoning_content (DeepSeek/GLM emit it) as a thinking block.
      if (msg.reasoning_content) {
        blocks.push({ type: "thinking", thinking: msg.reasoning_content });
      }
      const contentBlocks = openAIContentToBlocks(msg.content);
      blocks.push(...contentBlocks);
      // tool_calls / function_call → tool_use blocks.
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      for (let i = 0; i < calls.length; i++) {
        const tc = calls[i];
        const fn = tc?.function;
        if (!fn?.name) continue;
        blocks.push({
          type: "tool_use",
          id: tc.id ?? `call_${i}`,
          name: fn.name,
          input: parseArguments(fn.arguments),
        });
      }
      if (msg.function_call?.name) {
        blocks.push({
          type: "tool_use",
          id: msg.function_call.id ?? "call_legacy",
          name: msg.function_call.name,
          input: parseArguments(msg.function_call.arguments),
        });
      }
      // Anthropic requires non-empty content on assistant turns; a bare tool call
      // with no text is still valid (tool_use blocks count).
      transformed.push({ role: "assistant", content: blocks.length ? blocks : "" });
      continue;
    }

    // user (and any unknown role treated as user-ish): content parts → blocks.
    if (msg.role === "user") {
      const blocks = openAIContentToBlocks(msg.content);
      transformed.push({ role: "user", content: blocks.length ? blocks : "" });
      continue;
    }

    // Unknown role — pass through as-is (best-effort).
    transformed.push({ role: msg.role, content: msg.content ?? "" });
  }

  // A conversation holding ONLY system/developer messages — Semantic Kernel's
  // ITextGenerationService serializes a plain prompt string exactly this way —
  // would leave `messages` empty, and the upstream rejects the degenerate body
  // ("No user query found in messages.", measured on the Qwen lane 2026-10-15,
  // relayed verbatim to the client as a 400) while api.openai.com, vLLM direct
  // and OpenRouter all answer it. Drop-in parity: the prompt rides as the user
  // turn (system stays unset — no duplicated text). A body with NO message at
  // all still forwards empty and fails upstream, same as api.openai.com.
  if (systemParts.length) {
    if (transformed.length) {
      out.system = systemParts.join("\n\n");
    } else {
      transformed.push({
        role: "user",
        content: [{ type: "text", text: systemParts.join("\n\n") }],
      });
    }
  }
  out.messages = transformed;

  // Sampling / stop params.
  let maxTokensDefaulted = false;
  if (typeof src.max_tokens === "number") {
    out.max_tokens = src.max_tokens;
  } else if (typeof src.max_completion_tokens === "number") {
    // o1+/reasoning models use max_completion_tokens.
    out.max_tokens = src.max_completion_tokens;
  } else {
    // Anthropic requires max_tokens; OpenAI doesn't send it — and absent there
    // means "up to the model's limit". The placeholder is a ceiling, not a
    // cut (#2069): 4096 here truncated 3.5 % of one bot's answers.
    out.max_tokens = openAIIngressDefaultMaxTokens();
    maxTokensDefaulted = true;
  }
  if (typeof src.temperature === "number") out.temperature = src.temperature;
  if (typeof src.top_p === "number") out.top_p = src.top_p;
  if (src.stop !== undefined) {
    out.stop_sequences = Array.isArray(src.stop) ? src.stop : [src.stop];
  }
  if (src.user) out.metadata = { ...(out.metadata ?? {}), user_id: src.user };

  // #435 — request-side thinking controls. vLLM-style `enable_thinking` (top
  // level or under `chat_template_kwargs`) and OpenAI's `reasoning_effort` were
  // silently DROPPED here, so the reasoning decision fell to the served
  // dialect's policy (CLAUDISH_GLM_THINKING passthrough by default = GLM thinks;
  // CLAUDISH_QWEN_THINKING disabled) — the client's ask never reached
  // `prepareRequest`. Mapping them onto the house `thinking` object is the seam
  // every dialect already consults (`originalRequest.thinking`).
  //
  // Shapes and their downstream fate (measured/probed conventions):
  //  - {type:"disabled"} — GLM openai wire forwards it verbatim (the 37→3 token
  //    probe shape, 2026-08-20); Qwen anthropic wire accepts it natively.
  //  - {type:"enabled", budget_tokens} — GLM reduces to its binary
  //    {type:"enabled"}; Qwen maps to enable_thinking + thinking_budget under
  //    `passthrough`; o1/o3 converts back to reasoning_effort (the effort ladder
  //    below is the exact inverse of openai-api-format's budget→effort map, so
  //    the round trip is stable).
  //  - The enabled block always carries a budget ≥ 1024 and < max_tokens: the
  //    native Anthropic lane requires budget_tokens ≥ 1024, Qwen requires
  //    budget < max_tokens, and the ingress default is 16384 (#2069) unless
  //    the operator names another number. When there is no room for a legal
  //    block (tiny max_tokens), the mapping is
  //    skipped entirely — a logged-none no-op beats an invalid body or silently
  //    inverting the client's ask.
  const enableThinking =
    typeof src.enable_thinking === "boolean"
      ? src.enable_thinking
      : typeof src.chat_template_kwargs?.enable_thinking === "boolean"
        ? src.chat_template_kwargs.enable_thinking
        : undefined;
  const effortBudget: Record<string, number> = {
    minimal: 2_000,
    low: 8_000,
    medium: 24_000,
    high: 32_000,
  };
  const fromEffort =
    typeof src.reasoning_effort === "string"
      ? effortBudget[src.reasoning_effort.toLowerCase()]
      : undefined;
  if (enableThinking !== undefined || fromEffort !== undefined) {
    if (enableThinking === false) {
      out.thinking = { type: "disabled" };
    } else {
      let budget = fromEffort ?? 2_048;
      if (maxTokensDefaulted) {
        // The ceiling is OUR placeholder, not the client's — clamping an
        // explicit "high" (32000) to 4095 would invert the ask downstream
        // (o1/o3 remap 4095 back to "minimal"). Raise the placeholder to fit.
        // At the #2069 default (16384) "minimal" (2000) and "low" (8000) fit
        // under the ceiling untouched; "medium" (24000) and "high" (32000)
        // raise it, to 24001 / 32001. At a smaller knob every rung whose
        // budget is ≥ the knob raises it (at 4096: low/medium/high →
        // 8001/24001/32001; minimal, 2000, stays).
        if (budget >= out.max_tokens) out.max_tokens = budget + 1;
      } else {
        // A CLIENT-sent max_tokens is their ceiling: clamp into it (Qwen
        // requires budget < max_tokens), or drop the mapping when no legal
        // block fits — never fail the body, never silently invert.
        budget = Math.min(budget, out.max_tokens - 1);
        if (budget < 1_024) budget = 0;
      }
      if (budget >= 1_024) {
        out.thinking = { type: "enabled", budget_tokens: budget };
      }
    }
  }

  // Tools + tool_choice.
  const tools = mapTools(src.tools);
  if (tools) out.tools = tools;
  const tc = mapToolChoice(src.tool_choice ?? src.function_call);
  if (tc) out.tool_choice = tc;

  return out;
}

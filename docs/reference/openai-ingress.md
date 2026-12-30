# OpenAI-Compatible Ingress (`/v1/chat/completions`)

Decision layer: the path-scoped rule `.claude/rules/proxy-internals.md` § "OpenAI-Compatible Ingress" (moved verbatim out of `CLAUDE.md` by #1317). This file holds the translation detail.

Anthropic is the **native** ingress (`/v1/messages`). `POST /v1/chat/completions` is a **translated**
ingress: an OpenAI-format request is converted to Anthropic shape, run through the **same** routing
pipeline (`getHandlerForRequest` → `ComposedHandler.handle`), and the response translated back to
OpenAI wire shape. Everything the Anthropic path earns — routing cascade, budget failover,
accounting, leak policy — the OpenAI path inherits for free. A consumer flips onto the hub by
changing `base_url` alone.

## Request converter

`handlers/shared/format/openai-request-to-anthropic.ts`:

| OpenAI | Anthropic |
|---|---|
| `system` / `developer` role | top-level `system` field |
| `user` (string, or parts incl. `image_url`) | content blocks |
| assistant `tool_calls` | `tool_use` blocks |
| assistant `reasoning_content` | `thinking` blocks |
| `tool` role | `tool_result` |
| function tools | `input_schema` |
| `tool_choice` | mapped |
| `enable_thinking` / `chat_template_kwargs.enable_thinking` / `reasoning_effort` | `thinking` object — see #435 below |
| `response_format` | *(no Anthropic field)* — carried to a custom OpenAI-wire endpoint, see #1993 below |
| *(absent)* `max_tokens` | defaulted to 16 384 (#2069) — Anthropic requires it, OpenAI does not; see #2069 below |

## Request-side thinking controls (#435)

vLLM-style `enable_thinking` (top level, or under `chat_template_kwargs`) and OpenAI's
`reasoning_effort` were **silently dropped** by the converter until #435: the reasoning decision
fell to the served dialect's policy (`CLAUDISH_GLM_THINKING` passthrough by default = GLM thinks;
`CLAUDISH_QWEN_THINKING` disabled) and the client's ask never reached `prepareRequest`. They now
map onto the house `thinking` object — the seam every dialect already consults
(`originalRequest.thinking`):

| Client field | Mapped shape |
|---|---|
| `enable_thinking: false` | `{type: "disabled"}` |
| `enable_thinking: true` | `{type: "enabled", budget_tokens: 2048}` |
| `reasoning_effort: minimal/low/medium/high` | `{type: "enabled", budget_tokens: 2000/8000/24000/32000}` |

- Top-level `enable_thinking` wins over the `chat_template_kwargs` spelling; an unknown
  `reasoning_effort` value is ignored (no partial mapping); no controls → no `thinking` field
  (pre-#435 behavior).
- The effort ladder is the exact inverse of `openai-api-format.ts`'s budget→effort map, so an
  o1/o3 round trip (`reasoning_effort` in, budget back out) is stable.
- **Budget legality**: an enabled block always carries `budget_tokens ≥ 1024` (native Anthropic
  floor) and `< max_tokens` (Qwen requirement). Against a **client-sent** `max_tokens` the budget
  clamps into it; against **our placeholder** (16 384 since #2069, see below) it instead *raises*
  the placeholder to `budget + 1` when the budget is at or above it — clamping "high" (32000) to
  4095 would invert the ask to "minimal" downstream.
  No room for a legal block (tiny `max_tokens`) → the mapping is skipped; dialect policy decides.

**Downstream fates** (dialect `prepareRequest`): GLM openai wire forwards `{type:"disabled"}`
verbatim and reduces an enabled block to its binary `{type:"enabled"}`; Qwen maps to
`enable_thinking` + `thinking_budget` (openai wire) or keeps the native object (anthropic wire);
o1/o3 remaps budget → `reasoning_effort`. `#435` also fixed the Qwen openai-wire passthrough,
which mapped *any* `originalRequest.thinking` to `enable_thinking: true` — inverting an explicit
disabled ask.

### The outbound writer: which client controls actually reach the endpoint (#783)

The ingress half above is necessary but not sufficient — a `{type:"disabled"}` block still has to
reach the endpoint *in the form that endpoint reads*. Until #783 no code wrote vLLM's form
(`chat_template_kwargs.enable_thinking`): a model served by an endpoint with **no dialect** —
`swift-1.5-27b` on `vllm-myia`, whose id matches no model family — had the block silently dropped,
and the engine's template default (**thinking ON**) applied. Measured symptom: a client asking for
no reasoning received 135 chars of it, blocking 6 sk-agent agents on web2.

`composed-handler.ts` step 5a-bis now writes the off-switch, **last**, on the OpenAI wire:

- The predicate is **"the ask would otherwise be LOST"**, never "the client asked". If the payload
  already carries a form its endpoint reads — top-level `enable_thinking` (Qwen/DashScope), the
  binary `thinking` object (GLM, MiniMax), or an operator-supplied `chat_template_kwargs.
  enable_thinking` from the endpoint's extra payload fields — the adapter keeps **full ownership**
  and nothing is added. Two spellings of one intent on the same wire is how a contradiction is
  born (the 2026-08-19 `reasoning_effort` + `thinking_budget` 400).
- Sibling `chat_template_kwargs` keys are preserved, so `effortTarget`'s
  `reasoning_effort` (#667) survives alongside it.
- **Strict-schema backends are skipped** (`omitReasoningContent`, the Mistral `422
  extra_forbidden` family): they reject unknown top-level fields, and a reasoning preference is
  never worth failing a turn over.
- The Anthropic wire is untouched — there the block *is* the native form.

Pins: `composed-handler-thinking-off.test.ts` (8 cases: the mapping, sibling preservation, the
three ownership owners — top-level switch, binary `thinking`, operator-pinned
`chat_template_kwargs` — no-ask/enabled no-op, strict-schema skip, anthropic wire). Each
ownership disjunct has its own pin **and its own red under mutation**: removing
`payload.thinking !== undefined` turns AC3b red — and that disjunct is what excludes the two
reachable non-vLLM OpenAI-wire targets, **DeepSeek** (its dialect writes
`request.thinking={type:"disabled"}` for a client off-switch, `deepseek-model-dialect.ts`) and
**OpenRouter** (its format passes `claudeRequest.thinking` through verbatim), including every
DeepSeek PAYG substitution the cascade's last step makes. An operator-pinned
`chat_template_kwargs.enable_thinking` wins over a contradicting client ask — the #667 "what the
operator armed is not clobbered downstream" doctrine; note a `false`-valued fixture cannot pin
this (the rewrite is idempotent) — the pin carries `true` on purpose. `#667`'s AC4 pin was
narrowed to what it actually asks — no `reasoning_effort` on a disabled block — since the object
itself may now legitimately carry `enable_thinking`.

### The depth knob itself (#1872): the client's `chat_template_kwargs.reasoning_effort`

Two fields share a NAME and mean different things. The **top-level** `reasoning_effort` is
OpenAI's own budget knob and keeps its #435 mapping onto the house `thinking` block. The one
nested under `chat_template_kwargs` is the **engine's** depth setting: the measured local
`medium` engine (22/12) changed model the day before, its chat template has **no
`enable_thinking`**, and it reads `reasoning_effort` (`low`…`xhigh`; `none` answers 400). Until
this fix the ingress read `enable_thinking` and the top-level `reasoning_effort` only, so the
nested field was dropped at the edge and the engine served its `medium` default whatever the
client asked. Measured 22/12 04:00–04:40Z, output tokens direct vs through the hub: nothing
316/264 · `enable_thinking:false` 240/282 · `reasoning_effort:low` **117/296** — through the
proxy the depth ask had no effect, while #783's `enable_thinking:false` is a switch this engine
does not read.

- **Carriage is the Hono Context, not the converted body.** The converter writes nothing of it
  into `out`: that body is what the native lane serializes (`JSON.stringify` in the native
  handler) and what the capture writes, so adding a house-only key there would leak a field into
  an Anthropic upstream body. The route sets
  `CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY` after conversion, and
  `ComposedHandler`'s step **5a-ter** reads it. The cascade may clone the converted body freely.
- **Accepted tokens are the union of this fork's two effort tables** — #435's `effortBudget`
  and #667's `EFFORT_TARGET_LADDER`: `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, exactly
  as spelled. Anything else is "unknown": dropped with a debug log, never thrown, never a 400
  written by us, and the engine's own default applies. Case is part of the token (`HIGH` is not a
  level the engine names) — rewriting a client's value is how a proxy starts answering a question
  nobody asked. A `__proto__`/`constructor` token is not accepted either (a `Set`, not an object
  lookup).
- **The write-back is verbatim, never the #667 ladder.** `high` stays `high`, `max` stays `max`,
  and `minimal` (unknown to #667) is carried too. #667 reads `output_config.effort`, a field the
  OpenAI ingress never emits, so the two writers cannot meet on this ingress: an endpoint that
  arms `effortTarget` for its native clients does not distort an OpenAI client's depth ask.
- **The gate is the LANE, then #783's guards — never the wire alone, never "the key is
  set".** The route sets the key for whatever model the request routes to, so keying on it
  alone would hand a top-level `chat_template_kwargs` to an `anthropic-sse` endpoint. The
  wire alone is no gate either: a built-in provider (`oai@gpt-4o`, `or@…`, `gc@…`, `glm@…`)
  speaks `openai-sse` too, and the issue's stop condition forbids changing anything sent to a
  provider other than an `openai-sse` **custom** endpoint (review of 22/12 measured the first
  version leaking there). 5a-ter therefore runs only when the handler carries
  `reasoningEffortKnob` — the object the custom-endpoint loader creates on its three
  OpenAI-wire sites (`openai` simple and complex, `litellm`), whether or not `reasoningEffortOff`
  is set, and that no built-in provider receives — **and** inside **#783's exact guard**
  (`openai-sse` **and not** `omitReasoningContent`), so nothing is written where #783 is
  silent — a strict-schema backend gets no second unknown field, and a dialect that encodes
  its own off-switch (Qwen's top-level `enable_thinking`, GLM/MiniMax's `thinking` object)
  keeps full ownership. The gate is read on each handler's own options, so a cascade step
  judged after a custom endpoint's attempt is judged by its own lane (read in the code; the
  route pin R17 replays the direct request; the cascade case is read in the code — no
  constructor outside the custom-endpoint loader passes the knob). Each conjunct is pinned on
  its own — drop it and exactly one pin goes red: the lane → R17, the wire → R18 (a complex
  `openai`-transport endpoint that takes the knob and declares `streamFormat: "anthropic-sse"`),
  the strict-schema skip → R16; and keying the lane on the option's VALUE instead of the knob
  object → R1 + R2. A `chat_template_kwargs.reasoning_effort` already on the body is
  never overwritten.
- **`reasoningEffortOff: "<level>"` (per endpoint, opt-in)** — the level THIS engine reads as
  "no reasoning". When the client asks thinking off (either spelling) and #783 actually wrote its
  switch, the outbound body carries BOTH `enable_thinking: false` AND
  `chat_template_kwargs.reasoning_effort: <level>`. An explicit client value wins over the
  option; a value already on the body wins over both. Independent of `effortTarget`, and a
  dialect whose off-switch was skipped by #783 does NOT get the level either — that is the skip
  semantics, not a widening of #783. With neither option nor explicit field the outbound bytes
  are today's.

Pins: `openai-ingress-reasoning-effort-1872.test.ts` (read/validate, no budget folding, no new
body key), `proxy-server-openai-ingress-reasoning-effort.test.ts` (route level R1–R18, the real
`/v1/chat/completions` route with the outbound body read at the intercepted proxy→engine leg;
**R17 is the lane's stop condition**: the built-in `oai@gpt-4o` is served by its real profile
and host, and receives no `chat_template_kwargs` — its bytes are those of the same request
without the field; **R18 holds the wire conjunct** once the lane gate is there) and the
`reasoningEffortOff plumbing` pins of `custom-endpoints-loader.test.ts` (three OpenAI-wire
sites; the anthropic sites take no such option). Not armed on any endpoint by this change — an
operator declares `reasoningEffortOff` on the seat that owns the engine.

**Still open on this path**: `swift-1.5-27b-no-thinking` answering **403 "not served on this
proxy"** (symptom 2 of #783) is a *routing/catalog* question, not a translation one — that id must
be checked against the catalog and the inbound-key allowlist (§7.6) on the seat that serves it.

**Measured on the real lane (2026-10-11)**, probe proxy → hub `/v1/messages` → sonnet nominal
`gc@glm-5.3`, prompt `"Reponds exactement: ok"`, `max_tokens: 200`: no controls → **36 completion
tokens, 131 chars of `reasoning_content`**; `enable_thinking: false` → **3 completion tokens,
reasoning absent** — the 37→3 shape of the 2026-08-20 probe of record, end to end through the
ingress. Pins: `openai-request-to-anthropic.test.ts` (mapping matrix),
`qwen-model-dialect.test.ts` + `glm-model-dialect.test.ts` (dialect ends).

### A model that refuses thinking-off reasons anyway — the limit and the remedy (#1867)

`k3.1-pro` rejects `thinking.type: "disabled"` with a 400 (#1551), so `KimiModelDialect`
(`adapters/kimi-model-dialect.ts`) rewrites the ask to `{type: "enabled", budget_tokens: 2048}` —
the ingress's default for `enable_thinking: true` with no effort level — or drops the field when
`max_tokens` leaves no legal budget. That kept the rung; it assumed the provider honours the
budget. It does not: on a request that asked for no reasoning, `k3.1-pro` reasons past 2 048
tokens and may spend the whole output on reasoning, returning an **empty answer with HTTP 200**.

Measured on the hub's own `k3.1-pro` responses (usage ledger + capture share, read-only;
window 2026-12-21T22:48:45Z → 2026-12-22T20:26:40Z): 16 357 final ledger rows carry
`model_served: k3.1-pro`; **66** of them were rewritten (captured `thinking.type: "disabled"` —
the capture is taken before `KimiModelDialect.prepareRequest`, so every request that asked for
no reasoning appears as such; they are the complete population of rewritten requests in the
window). On those 66:

- **46 of 66 (69.7 %) returned neither text nor a tool call**, in two shapes:
  - **the cap was reached** — 8 (12.1 %) end on `max_tokens` with no text and no tool call; the
    whole output went to reasoning (17 128–36 742 reasoning chars; `max_tokens` 4 096, 6 400 or
    8 000). On this ingress the client sees `finish_reason: "length"` and `content: null` — the
    shape described in §Response translators below;
  - **`end_turn` with `output_tokens: 0`** — 38 (57.6 %) end `end_turn` after a thinking block
    only, no text, no tool call, and the provider's own usage reports `output_tokens: 0` (at
    `message_start` and `message_delta`), after 413–26 566 reasoning chars (median 7 030). Here
    **nothing marks the failure**: HTTP 200, `finish_reason: "stop"` (`end_turn` mapped), no
    text in `content`. A caller that checks only the status takes it for an answer.
- **The 2 048 budget is not a ceiling.** Estimated reasoning exceeds it on 20 of 66 (30.3 %),
  reaches ≈ 9 380 (4.6 × the budget; estimate = emitted thinking chars ÷ 3.917, calibrated on
  the 19 rows that ended on `max_tokens` with the whole output spent on reasoning), and the cap
  is hit with `max_tokens` at 2 ×–4 × the budget — never near a small `max_tokens`. Among the
  58 rewritten answers that did not hit the cap, 12 still exceeded 2 048.
- **Not the rewrite alone**: 2 requests that carried no `thinking` field also ran to the cap on
  reasoning only, and 1 ended `end_turn` with `output_tokens: 0`. A reasoning model asked for a
  depth it ignores is the same limit on any lane that passes the ask through.

**One client, so one client's rate.** The 66 are a single client's traffic — one device, one
session, 66 of 16 357 `k3.1-pro` responses (0.4 %) — **sk-agent** on `myia-ai-01:roo-extensions`
(its tier-2 `review_pr` with a thinking-off entry, the reporter of
[roo-extensions#5514](https://github.com/jsboige/roo-extensions/issues/5514); requested ids
`claude-sonnet-5-5` 21 · `glm-5.4` 18 · `glm-5.3-flash` 18 · `glm-5.3` 9, non-streaming, no
Claude Code entrypoint). That is why it is not read as a fleet rate: the control columns read in
the same window — `sdk-ts` + `sdk-cli` (census, 1 220 rows) and a 362-row `claude-vscode` sample
— sent `thinking: {type: "adaptive"}` and had **0** empty answers.

**The remedy, today: `x-claudish-no-failover: 1`** (§Failover notices above, #1839). The nominal
serves the request or it is refused — a walled nominal is refused locally as a 429 with the
labeled `[No-failover refusal]` text — so the caller knows no answer came from the model it
chose and applies its own fallback. A caller whose thinking-off matters on a rung that refuses
it cannot tell from a 200: no status and no `finish_reason` separates the `end_turn` shape from
a genuine short answer — only `output_tokens: 0` and the missing text do. The proxy does not
skip a step that cannot honour thinking-off by itself (#431's step-skip covers `context`,
`busy`, `media`, `content` only): with one client at 0.4 % of the rung's responses, the header
is the answer — the question is reopened if a second client shows the signature, or if this one
cannot send a header.

## A tool's `strict` (#2027)

The Anthropic tool shape has no `strict`, so the converter drops it. #2028 sends `strict: false`
on every Responses function tool that carries none, so a tool a client had marked strict left lax
(measured 27/12 on `60f04e2a7`). Same carriage as the two fields below: the route puts the
client's `tools` in the Hono Context (`CLIENT_TOOLS_CONTEXT_KEY`), `ComposedHandler` hands them to
the adapter beside the body under a Symbol key (`CLIENT_OPENAI_TOOLS` — never serialized), and the
Responses adapter uses the value the client wrote for a rebuilt tool that carries none of its own:
inside `function` first, else on the envelope, by presence. No other wire changes, and
`CLAUDISH_CODEX_TOOL_STRICT_FALSE=0` still writes the legacy wire. Pins:
`proxy-server-codex-tool-strict-route.test.ts` (both ingresses; the native lane carries no trace).

## Structured outputs: `response_format` (#1993)

Until #1993 the converter never read `response_format`: a `json_schema` ask was answered in free
text, HTTP 200, with no log line. The Anthropic request shape has no such field, so it travels
like #1872's depth knob: the route reads it off the original OpenAI body, puts it in the Hono
Context (`CLIENT_RESPONSE_FORMAT_CONTEXT_KEY`), and `ComposedHandler`'s step **5a-quater** writes
it back. The converted body is unchanged.

| Lane that serves the attempt | `response_format` |
|---|---|
| Custom endpoint on the OpenAI wire (`openai` simple or complex, `litellm`) | written verbatim |
| Any other wire (Anthropic, native lane included; Codex Responses, Gemini, Ollama) | not sent, one `[ResponseFormat]` console line |
| Built-in provider on the OpenAI wire (`oai@`, `or@`, `glm@`, `gc@`, `ds@`, …) | not sent, one `[ResponseFormat]` console line |

- **The answer is never refused.** Where the field is not sent, the request is served and THAT
  ATTEMPT answers unconstrained — a later cascade step may carry the field (#1999); the console
  line is the only trace of it, and there is no schema emulation on the other wires.
- **Built-in providers are left out by #1872's lane gate**, although some of them accept the
  field: sending it to one of them is a separate decision, per provider.
- **Strict-schema endpoints (`omitReasoningContent`) receive it**: it is a standard OpenAI field,
  not a house extension like `chat_template_kwargs`.
- **Shape**: an object whose `type` is `text`, `json_object` or `json_schema`. Anything else is
  dropped with one console line; absent or `null` is silent. The schema itself is not validated
  here — the engine judges it.
- **Cascade and fallback**: judged per attempt, on the handler that serves. A walk from the local
  engine onto an Anthropic-wire step does not carry the field.
- **Native lane**: a `claude-*` id served natively goes through `NativeHandler`, not the pipeline;
  it writes the same console line before the upstream call.
- **Relay**: a sidecar forwards the raw OpenAI body to the hub's same route, so it needs nothing.

**With `tools`** (#1999; measured 25/12 on the hub at `e498b4cc5`, `swift-1.5-27b`, not streamed
unless said; the schema was in no prompt):

| Call | n | Result |
|---|---|---|
| `response_format` json_schema, no `tools` | 9 | 9 valid against the schema |
| same, `stream: true` | 1 | reassembled text valid |
| `tools` + `response_format`, first turn, default tool choice | 1 | `finish_reason: tool_calls`, with free text beside the call |
| `tools` + `response_format`, turn after the tool result | 3 | 3 valid |
| `tools` + `tool_choice: "none"` + `response_format` | 3 | 3 free text, `finish_reason: stop`, no tool call |

The last row is not a conversion loss: the proxy puts `tools`, `tool_choice: "none"` and
`response_format` on the engine wire together (route test in
`proxy-server-openai-ingress-response-format.test.ts`).

**The layer is the engine, measured directly** (30/12, ai-01 — the engine the hub reaches at
`http://192.168.0.47:5002/v1`, `swift-1.5-27b`, `max_tokens` 2048, the same body, NO proxy in the
path: the call went to the engine with the key this seat's own claudish config holds):

| Call | n | Result |
|---|---|---|
| `response_format` json_schema, no `tools` (the control) | 3 | **3 valid** against the schema, `finish_reason: stop` |
| `tools` + `tool_choice: "none"` + `response_format` | 3 | **0 valid**: free text (`Checking whether 17 is prime — I'll look it up now.`), `finish_reason: stop`, no tool call |
| `tools` (default tool choice) + `response_format` | 3 | 3 `finish_reason: tool_calls` — a turn that ends in a tool call is not the final answer |

The constraint reaches the engine and the engine does not hold the answer to it on that shape: the
proxy loses nothing. A caller that needs the schema on such a turn omits `tools`. A turn that ends
in a tool call is not the final answer, and the text beside the call is not held to the schema.

⚠ Measured on the same engine the same day: `chat_template_kwargs.reasoning_effort: "disabled"` is
refused with HTTP 400 (`Unsupported reasoning_effort: disabled. Expected one of: low, medium,
high, xhigh`) — the engine's own spelling for "no thinking" is not the house one (#1872).

**Thinking and the schema** (measured 25/12 on the local engine behind `swift-1.5-27b`, thinking
left on, `max_tokens` 4096, one primality question): the schema constrains the answer only.
`reasoning_content` stays free prose of the same order as without the field, and `content`
conforms, streamed (reassembled deltas) and not — 4 calls of 4 direct to the engine and 4 of 4
through this proxy; the same 4 calls through the proxy without the change: 0 of 4. The client's
value is therefore sent as is, whatever the thinking setting.

Pins: `proxy-server-openai-ingress-response-format.test.ts` (route level: verbatim write, shape,
each excluded lane, native lane included, cascade walk, relay forward).

## An absent `max_tokens` is a ceiling, not a cut (#2069)

On the OpenAI wire an absent cap means "answer up to the model's limit". The Anthropic shape
requires the field, and the converter filled it with **4096** — which became the cut: the issue
reads **113 of 3 217 answers (3.5 %) of one bot ending on `stop_reason: max_tokens`** in the hub
ledger, 24/12 → 28/12 12:20Z (the issue's measure). Since #2069 the placeholder is **16 384** —
4× the 4 096 it replaces; the issue named 32 000 as the order of magnitude, and 16 384 is the
value the Hermes bot's side answered "suits when the model has no known limit" (relayed by the
coordinator, 28/12 15:51Z). It is read per request: `CLAUDISH_OPENAI_INGRESS_MAX_TOKENS=4096`
gives back the earlier number and `=32000` the issue's example (any spelling that is not a positive
whole number is the constant; a compose-deployed container reads a new value at its next recreate,
#310).

| Request / endpoint | The number that leaves |
|---|---|
| client sent `max_tokens` (or `max_completion_tokens`) | the client's, verbatim — below, at or above 16 384 |
| no cap sent, endpoint declares no bound | 16 384 |
| no cap sent, endpoint declares `maxOutputTokens` (#431) | the endpoint's number (e.g. 8192) |
| no cap sent, endpoint declares `contextLimit` (#441) with a long prompt | the room left after the prompt — `contextLimit − est − max(2048, est/64)` (measured in the pin: 8 353 against 262 144, prompt of 999 400 chars) |
| no cap sent, `CLAUDISH_OPENAI_INGRESS_MAX_TOKENS` set | the knob's number |

- **The bounds are the ones that already existed, downstream and per request.** `ComposedHandler`
  (step 4) clamps `max_tokens` on every wire it serves, before the body reaches the wire adapter:
  `maxOutputTokens`
  (#431, static) and `contextLimit` (#441, the remainder after the prompt estimate — vLLM counts
  prompt + output and refuses rather than trims). The native Anthropic lane does **not** pass
  through that clamp: there the converted number is what api.anthropic.com receives.
- **No per-model output limit is read**: the slim catalog carries `contextWindow` only, so there
  is no table to consult at conversion; "a limit the proxy knows" means a limit its operator
  declared on the endpoint. A per-model limit (a native Claude 3.x at 4096/8192, a provider's own
  ceiling) is not in this change — an upstream that validates `max_tokens` against its own limit
  may refuse 16 384 where 4 096 passed. The knob is the retreat (4096, or any other number);
  watch `max_tokens` 400s after the hub recreate.
- **The #435 thinking mapping was read before the number moved**: with a defaulted cap the effort
  budget at or above it still raises the cap by one (`medium` 24 000 → 24 001, `high` 32 000 →
  32 001); `minimal`/`low` (2 000/8 000) now leave 16 384 untouched, where 4 096 let `low` and
  `medium` raise the placeholder to `budget + 1` (`minimal` already fitted).

Pins: `proxy-server-openai-ingress-max-tokens-2069.test.ts` (route level: the number read in the
outbound body for each row, native lane included; mutants m1/m2/m3 — 4096 back, no #431 clamp,
no #441 clamp — in its header) and the `#2069` describe of
`openai-request-to-anthropic.test.ts` (unit: default, client caps, verbatim, knob, per-request
env read, effort ladder).

## Response translators

`handlers/shared/anthropic-to-openai.ts`:

- `anthropicMessageToChatCompletion` — non-streaming: collected message → `chat.completion` JSON,
  computes `total_tokens`.
- `createOpenAIChatStreamFromAnthropic` — streaming: Anthropic SSE → `chat.completion.chunk` SSE,
  terminated by `data: [DONE]`.

`thinking` blocks surface as `reasoning_content` (the OpenAI extension DeepSeek and GLM use).
`stop_reason` maps to `finish_reason`: `end_turn`/`stop_sequence` → `stop`, `tool_use` →
`tool_calls`, `max_tokens` → `length`.

**`prompt_tokens` is the WHOLE prompt — uncached input plus both cache counters** (#1578 C,
2026-12-08). On the Anthropic wire a prompt is split across `input_tokens` (the uncached part),
`cache_creation_input_tokens` and `cache_read_input_tokens`; `mapUsage` sums the three, on both
translators. Copying `input_tokens` alone reported only the uncached remainder — and exactly `0`
on a turn served entirely from cache, which an Epita seat reported as `prompt_tokens: 0` on
`k3.1-pro`. The cached share travels beside it, in `prompt_tokens_details.cached_tokens`
(= `cache_read_input_tokens`; a cache write is not a read): it is how an OpenAI client reads its
own cache on every provider. It is absent when the usage carries no such counter. Measured on the hub's `k3.1-pro` response captures of 2026-12-07 (archive
`captures-2026-12-07.7z`, 2 822 streams, 2 816 of them completed, between 20:44Z and midnight):
**93.4 % of the prompt volume sat in the cache counters**, 2 795 carried a split, **14 ended
with `input_tokens: 0`** (cache-read 323 to 153 662), and the provider moves the split between
frames — 323 uncached at `message_start`, 0 + 323 cached at `message_delta`. Neither the relay
nor the parser: a capture is the translated stream taken at the hub, and it already holds the
split. The same defect under-reported every cache-enabled provider on this ingress, each by its
own cache share. Pins: `anthropic-to-openai.test.ts` (#1578 C), mutation-checked; the
non-streaming pin replays the trimmed capture through the production collector. A live probe of
the fix needs a served model — on 2026-12-08 `kc@k3.1-pro` answered 429 (weekly limit) on both
the hub and a sidecar path, and a `ds@deepseek-flash` control carried its `prompt_tokens`
unchanged through both.

**A reasoning model can spend the whole `max_tokens` budget before any text** (measured
2026-10-22, RSM condensation probe): `/v1/chat/completions` with `model: "claude-sonnet-5-5"`
served by the GLM lane at `max_tokens: 2000` returned **no text with `finish_reason: "length"`**
after 25.6 s: `reasoning_content` is billed out of the same `max_tokens` as `content`, and the
reasoning consumed it all before a text block started. On the JSON (non-streaming) response,
`choices[0].message.content` is then **`null`**; on the streaming response no `content` delta
arrives. A consumer that reads only `content` gets no answer and no error, and one that calls
a string method on it throws. Mitigations: raise `max_tokens`, or send `enable_thinking: false`
or `reasoning_effort` (mapped per #435; honored by the DeepSeek dialect under `passthrough`
since #612). Alternatively, use `/v1/messages`: it shares the same budget, but exhaustion is
*visible* there (a `thinking` block plus `stop_reason: "max_tokens"`).

**Never-hang holds on this path**: a malformed stream degrades to a single terminal chunk plus
`[DONE]` rather than stalling the consumer.

## Failover notices (#229)

On this route a failover notice is **never** written into the
content. It is set as the `x-claudish-failover-notice` response header, whose value is base64 of the
UTF-8 notice text (header values are single-line ASCII; the notice is multi-line markdown). It is
present on both the streaming and the non-streaming response, and a relay passes it through from the hub.
On the streaming path it is present on **every** substituted response, whether or not the request
names a session (#1840): the per-session, per-step dedup belongs to the in-content banner of
`/v1/messages` only. The recovery note stays per-session (once, no budget unit spent) and is never
sent to an anonymous header (#1578 A).

Why: the notices exist for an agent in the loop, which recalibrates when told its model changed
(#126). A programmatic consumer cannot, and for it a notice in the content IS the answer. Measured
on 2026-09-23: a code-review step whose entire content was the recovery notice over an empty model
output, so an empty-output guard never fired. The route is the default channel
(`noticePolicyForIngress` in `handlers/shared/failover-stream-notice.ts`), chosen by an explicit
contract rather than the user-agent, which drifts with client versions. `/v1/messages` keeps the
in-content notice for the Claude Code agent loop; a programmatic client on `/v1/messages` asks for
the header channel with `x-claudish-notice: header` (#1875) — same header, same content-untouched
rule, streamed or not; any other value or its absence changes nothing.

Route-level pins: `proxy-server-openai-notice.test.ts` (header present, content byte-clean, inert
when nothing is armed) and `proxy-server-notice-header-channel.test.ts` (#1875, `/v1/messages`
opt-in).

A request carrying `x-claudish-no-failover: 1` is never substituted on this route either (#1839): its
nominal answers, or the request is refused — a walled nominal is refused locally as a 429 whose OpenAI
`error.message` is the labeled `[No-failover refusal]` text, with no `x-claudish-failover-notice`. Detail:
`docs/reference/budget-failover.md` §One-shot overload walk; pin: `proxy-server-no-failover-route.test.ts`.

## Relay behavior

`relay.ts` is **path-aware**: a sidecar forwards to the SAME route the client hit, so an OpenAI
request on a sidecar reaches the hub's `/v1/chat/completions` in NOMINAL mode. That preserves the
whole resilience model rather than special-casing one ingress. The deep liveness probe stays on
`/v1/messages`.

## Out of scope (for now)

`/v1/models` discovery · OpenAI web-search tool interception · per-role thinking policy on the
OpenAI path.


---

# Migrated verbatim from the repo-level `CLAUDE.md` (#445 A1, 2026-10-12)

## OpenAI-Compatible Ingress (v7.2+)

`/v1/messages` is the **native** ingress; `POST /v1/chat/completions` is a **translated** one — converted to Anthropic shape, run through the **same** `getHandlerForRequest` → `ComposedHandler.handle` pipeline, then translated back. An OpenAI client (sk-agent, any `AsyncOpenAI` consumer) therefore inherits the routing cascade, budget failover, accounting and leak policy for free, by changing `base_url` alone.

- **Never-hang holds here too**: a malformed stream degrades to a single terminal chunk + `data: [DONE]`. `thinking` blocks surface as `reasoning_content`; `stop_reason` maps to `finish_reason`.
- **Request-side thinking controls are mapped (#435)** — `enable_thinking` (top level or under `chat_template_kwargs`) and `reasoning_effort` land on the house `thinking` object: `false` → `{type:"disabled"}`, `true` → enabled with a 2048 default budget, effort → the inverse of `openai-api-format`'s budget ladder (2000/8000/24000/32000). An enabled block is always legal (≥1024, `< max_tokens`): against a client-sent `max_tokens` it clamps; against our own 4096 placeholder it *raises* the placeholder — clamping "high" to 4095 would invert the ask to "minimal" downstream. Same fix closes the Qwen openai-wire passthrough, which mapped *any* `originalRequest.thinking` to `enable_thinking: true` — the exact inversion of a disabled ask. Measured end-to-end on gc@glm-5.3 via the hub (2026-10-11): 36→3 completion tokens, reasoning gone.
- **A failover notice never rides the content here (#229)** — it arrives in the `x-claudish-failover-notice` response header (base64 of the UTF-8 text), on both the streaming and JSON responses, and the relay passes it through. `/v1/messages` keeps the in-content block 0 for the Claude Code agent loop. The gate is the route (`noticePolicyForIngress`), never a user-agent: a programmatic consumer reading a notice as its answer is how an empty model output passed a code review on 2026-09-23.
- **The relay is path-aware** — a sidecar forwards to the *same* route the client hit, so an OpenAI request reaches the hub's `/v1/chat/completions` in NOMINAL mode and the resilience model is preserved. The deep liveness probe stays on `/v1/messages`.
- Out of scope for now: `/v1/models` discovery, OpenAI web-search interception, per-role thinking policy on this path. Detail: `docs/reference/openai-ingress.md`.

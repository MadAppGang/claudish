---
paths:
  - "**/packages/cli/src/**"
---

# Proxy pipeline rules: adapter, web-search interception, OpenAI ingress, channel mode

Path-scoped rule of this repo (`.claude/rules/`, `paths:` frontmatter): Claude Code loads it when it reads or edits a file under `packages/cli/src`, not on every turn the way `CLAUDE.md` does. The thinning pass of #1317 moved the four sections below here **verbatim**; they read exactly as they did under `CLAUDE.md`. The narratives, measurements and incidents behind each rule stay in the `docs/` files each section names.

## Adapter Pipeline (v5.14.0+)

`ComposedHandler = FormatConverter (explicit adapter) + ModelTranslator (auto-selected by model id) + ProviderTransport`

- **L1 FormatConverter** (`adapters/api-format.ts`) — wire format: OpenAI, AnthropicPassthrough, Gemini, Codex, OllamaCloud, LiteLLM. Message/tool conversion: `handlers/shared/format/openai-messages.ts`.
- **L2 ModelTranslator** (`adapters/model-dialect.ts`) — model dialect (context windows, thinking→reasoning_effort, vision rules): GLM, Grok, MiniMax, DeepSeek, Qwen, Codex.
- **L3 ProviderTransport** (`providers/transport/types.ts`) — auth, endpoints, headers, rate limits; aggregators (LiteLLM, OpenRouter) may override the stream format to `openai-sse`.

**Stream parser selection — 3-tier priority, in this order**: `transport.overrideStreamFormat()` → `modelAdapter.getStreamFormat()` → `providerAdapter.getStreamFormat()`. Parsers in `handlers/shared/stream-parsers/`: `openai-sse` (most providers), `anthropic-sse` (MiniMax/Kimi direct), `gemini-sse`, `ollama-jsonl`, `openai-responses-sse` (Codex).

- **`x-claudish-served-model` names the concrete that served (#1128)** — value = the exact string the capture records (composed: `bareModelName`; native: post-pin `payload.model`), both ingresses; **omitted when unknown — never guessed** (synthetic answers, refusals, transport fallback). Any NEW response rebuild on a serving path must carry it across (`carryServedModelHeader`, the #229 pattern).
- **Add a provider**: one entry in `PROVIDER_PROFILES` (`providers/provider-profiles.ts`).
- **Add a model**: a ModelTranslator adapter, registered in `adapters/dialect-manager.ts`.
- **Verify wiring**: `claudish --probe <model>` prints the full composition.

## Web Search Interception (v7.1+)

Provider web-search tool calls (`web_search`, `brave_web_search`, `tavily_search`) and GLM `<searchWeb>` tags are dispositioned **three ways** — a bare forward fails on non-Anthropic providers, but a tool the client declared under that exact name is the client's to serve.

- **Three lanes, in order**: (1) client declared a web tool under the **provider's exact name** (`web_search`) → **forward verbatim** (#498). (2) `WebSearch` declared, not the exact name → **remap** to a synthetic tool_use. (3) Nothing web-capable declared → suppress and inject as text + `end_turn`. The loop must never stall either way; both names declared → lane 1; the `<searchWeb>` TAG path keeps lanes 2/3.
- **On the Z.AI wire, `server_tool_use` comes with two siblings** (whole-input `content_block_start`, assistant-side `tool_result`) — both suppressed, or the following deltas/stops desync. Regression: `format-translation.test.ts` ("Chantier D").
- **Any frame the parser drops takes its `event:` line and blank separator with it (S4-a)**: `event:` lines are held until the data line is adjudicated; an orphan delta/stop is dropped whole. Synthetic tails preserve an upstream `stop_reason` and never emit a second terminal pair. Pins: `anthropic-sse-s4a.test.ts`.

Backend fallback chain (SearXNG → direct HTTP → error text), retries, size caps: `docs/reference/web-search-interception.md`.

## OpenAI-Compatible Ingress (v7.2+)

`/v1/messages` is the **native** ingress; `POST /v1/chat/completions` is a **translated** one — converted to Anthropic shape, run through the **same** `getHandlerForRequest` → `ComposedHandler.handle` pipeline, then translated back. An OpenAI client inherits the routing cascade, budget failover, accounting and leak policy for free, by changing `base_url` alone. Detail: `docs/reference/openai-ingress.md`.

- **Never-hang holds here too**: a malformed stream degrades to a single terminal chunk + `data: [DONE]` (block and stop-reason mapping: reference §Response translators).
- **A failover notice never rides the content here (#229)** — it arrives in the `x-claudish-failover-notice` response header (base64 UTF-8), streaming and JSON alike. The default gate is the route (`noticePolicyForIngress`), never a user-agent; any client on either route asks for this channel with `x-claudish-notice: header` (#1875). `/v1/messages` keeps the in-content block 0 for the Claude Code agent loop by default.
- **Request-side thinking controls are mapped (#435)** — `enable_thinking` / `reasoning_effort` land on the house `thinking` object, always as a legal block (budget rules: reference §Request-side thinking controls).
- **`content: null` + `finish_reason:"length"` is a reasoning model that spent `max_tokens` before any text** — no error is raised. Raise the budget, send `enable_thinking:false` (#435), or use `/v1/messages`.
- **`usage.prompt_tokens` on the way out is the WHOLE prompt** (#1578 C) — `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`, both translators; `input_tokens` alone is the uncached remainder, and `0` on a fully cached turn. The cached share is `prompt_tokens_details.cached_tokens`. Detail: reference §Response translators.
- **The relay is path-aware** — a sidecar forwards to the same route the client hit; the deep liveness probe stays on `/v1/messages`.

## Channel Mode (MCP, v6.4.0+)

Async model sessions with push notifications, on the low-level `Server` class declaring `experimental: { 'claude/channel': {} }`. 13 tools, gated by `CLAUDISH_MCP_TOOLS` (`all` default · `low-level` · `agentic` · `channel`). Wire contract pinned by `channel-wire-format.test.ts`.

- **`meta` keys must match `[a-zA-Z0-9_]+`** — Claude Code **silently drops** keys with hyphens or other characters. Keep new `extraMeta` keys underscore-only.
- **Emitting a correct frame is not enough.** Rendering is gated client-side: CC ≥ v2.1.80; Anthropic auth via claude.ai or Console key; an **interactive** session (`-p` mode drops frames silently); the server declared in `.mcp.json` / `~/.claude.json` (**`--mcp-config` is not consulted**); and the server **named in `--channels`** or `--dangerously-load-development-channels`.
- `CLAUDISH_CHANNEL_TRACE=1` (+ `CLAUDISH_CHANNEL_TRACE_FILE` when the host swallows stderr) traces producer → bridge → wire, so a server-side drop is distinguishable from client-side gating. Off by default.

Full contract, launch commands, diagnostics: `docs/reference/channel-mode.md`. Tests: `bun test --cwd . ./packages/cli/src/channel/*.test.ts` (win32 counts and skip classes in that reference).

## Persistence Note (#1751)

Gate `CLAUDISH_PERSISTENCE_NOTE_MODELS` (env only, **off** by default, read per request): when the CONCRETE that serves an attempt matches a listed pattern, a constant operator note is appended LAST to `system` (Responses wire: ONE `developer` item, last in `input`, #2027) — an INSTRUCTION, the one exception to "notices state facts, never instructions". Own module `handlers/shared/persistence-note.ts` — never `buildServingNoteForRequest`.

- **Matched on the served concrete — never a role, never the requested id**: a cascade step, a walk target, a #681 jump nominal and a #1490 machine nominal are compared like a nominal.
- **Lifetime = the #747 pattern** (mutate-before / restore-on-failure), plus the #431 skip: a skip answers 200, so the note is taken back before the next attempt reads the body — ONE restore for both notes (#1773): the skipped step's serving note goes with it.
- **Never in the client's answer** — not a content block, a banner, a stream or a notice header.
- **Activating it on the hub is a drained recreate**, announced on `global` first.

Pattern forms, bounds, known limits: `docs/reference/budget-failover.md` § Persistence note (#1751).

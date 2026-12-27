# Proxy pipeline notes — non-streaming, inline system messages, capture, debugging

**Deferred from `CLAUDE.md`.** The hard constraints stay as one-liners in `CLAUDE.md`; this file holds the reasoning, the regression-test inventory, and the step-by-step workflows.

## Non-streaming (`stream: false`) support

Claude Code's agentic loop always sends `stream: true`, but **`/compact` (context condensation) and any non-streaming Anthropic API caller send `stream: false`** and expect a single JSON `message` body (`Content-Type: application/json`), NOT SSE. Returning SSE to such a client surfaces as `"API Error: API returned an empty or malformed response (HTTP 200) — check for a proxy or gateway intercepting the request"` and **blocks the affected operation** (a session that can't compact eventually overflows and the agent stalls — a never-hang-priority violation).

Every adapter's `buildPayload` hardcodes `stream: true` (the proxy always drives the upstream provider in streaming mode), and the whole translation pipeline emits Claude SSE. To serve non-streaming clients, `ComposedHandler.handle()` buffers the already-translated SSE back into one Anthropic message via `collectAnthropicSseToMessage()` (`handlers/shared/collect-sse-message.ts`):

- The trigger mirrors `request-logger.ts`'s `stream` definition exactly: `wantsStreaming = payload?.stream === true`. Anything else → buffer to JSON.
- `NativeHandler` (Anthropic-direct/Opus) already honored `stream: false` natively — that is why `/compact` worked on Opus but failed on every proxied/composed model. This closes the same gap for ComposedHandler (and therefore FallbackHandler, which delegates to it).
- The collector **never throws** (never-hang-priority): a broken/empty stream degrades to a well-formed message with an empty text block. It reuses the full pipeline (all stream formats, web-tool interception, empty-response classification) verbatim — it just collapses the SSE into a message at the end.
- Regression tests: `handlers/shared/collect-sse-message.test.ts` (text, tool_use, mixed thinking/text order, empty body, malformed lines, unparseable tool JSON).

## Inline system message handling

Claude Code v2.1.153+ injects `role: "system"` messages inline (e.g. system-reminders). Anthropic-compatible providers (Z.AI, MiniMax, Kimi) reject these — only "user"/"assistant" accepted. The role is changed and the position is kept, because one of these messages carries what the user typed while the turn was running:

- `handlers/shared/format/inline-system.ts` (Anthropic wire): folded into the user turn just before it, or emitted as a user turn of its own. The one exception is a system message at index 0, which is ours (a fallback notice) and joins the top-level `system` field.
- `handlers/shared/format/openai-messages.ts` (OpenAI and Codex wires): held, then folded into the next user turn, so that it never splits a tool call from its result.

## What the proxy changes in a request, compared with a direct call

Measured on 2026-12-26 (#2010) by replaying six recorded client requests on seven lanes with a stubbed network. On the **native Anthropic lane** the system prompt, the messages and the tools leave exactly as the client sent them. On the other lanes:

| Difference between what the client sent and what the provider receives | Lanes | Why it stays |
|---|---|---|
| The client's billing line is removed from `system` | all non-native | its per-turn hash broke prefix caching |
| Inline `role: "system"` messages become user turns, in place | all non-native | several providers reject the role |
| The opener « You are Claude Code, Anthropic's official CLI » becomes « This is Claude Code, an AI-powered CLI tool » (`filterIdentity`) | OpenAI-shaped, Gemini | the model answers as itself |
| Tool arguments are re-encoded as a JSON string | OpenAI, Codex | wire format |
| `format: "uri"` is removed from tool schemas | all non-native | wire compatibility |
| `thinking` and `output_config.effort` are replaced by the operator's setting | per lane | operator lever (#1302, `CLAUDISH_QWEN_THINKING`, `CLAUDISH_GLM_THINKING`) |
| Past `thinking` blocks are not replayed | MiniMax, Kimi, default settings | documented chain (#295, #324) |
| `context_management` and `cache_control` are not forwarded | all non-native | Anthropic-only fields |
| A constant persistence note ends `system`, or follows each real user message as a `developer` item on Responses | models listed in `CLAUDISH_PERSISTENCE_NOTE_MODELS` | #1751 / #2027 — turn guidance; on Responses `CLAUDISH_CODEX_TURN_NOTE=0` keeps it in `instructions` |
| Function tools without their own `strict` get `strict: false`; an explicit value is kept, wrapped or flat | Responses | #2027 — prevents optional fields becoming required; `CLAUDISH_CODEX_TOOL_STRICT_FALSE=0` restores the previous wire |

Tool names and descriptions are unchanged everywhere. **The proxy adds nothing at the top of the system prompt**: a middleware that empties a block must not leave a trace of it, and no line about the model's identity is added. `proxy-server-system-prompt-route.test.ts` compares the whole system text on the OpenAI-shaped, Anthropic-shaped, Codex and native wires, so any text added at the top turns it red.

One known gap: on MiniMax and Kimi, a tool loaded by `ToolSearch` reads `[unsupported tool references omitted]` (#2011).

## Diagnostic body capture

Set `CLAUDISH_CAPTURE_DIR` env var to enable full request body capture for offline reproduction of hangs or malformed responses. Disabled by default (no-op when unset). Files written as JSON with metadata (timestamp, source IP, model, PID, machine header).

In the Docker deployment, `CLAUDISH_CAPTURE_DIR=/captures` is bind-mounted to `D:\claudish-captures` on the host, so captures persist across container recreates. Compacted nightly to 7z, then backed up to GDrive (see `capture-retention.md` memory). Capture format and analysis: `docs/reference/traffic-analysis.md`.

## Debug logging

Debug logging is behind the `--debug` flag and outputs to the `logs/` directory. It's disabled by default.

Keep full debug logging (including empty chunks, raw deltas) in log files — needed to understand real model streaming behavior. Suppress noise at the registration/initialization level (e.g., conditional middleware), not at the streaming data level.

### Raw SSE capture (v5.14.0+)

When `--debug` is active, both stream parsers log raw SSE events:

- `[SSE:openai] {...}` — every OpenAI SSE data line
- `[SSE:anthropic] {...}` — every Anthropic SSE data line

These are greppable and extractable into test fixtures for regression testing.

## Debugging failed model translations

When a model produces wrong output (0 bytes, garbled, wrong format), use this workflow:

### 1. Reproduce with --debug

```bash
claudish --model minimax-m2.5 --debug "say hello"
# Debug log written to logs/claudish_YYYY-MM-DD_HH-MM-SS.log
```

### 2. Verify wiring with --probe

```bash
claudish --probe minimax-m2.5
# Shows: transport, format adapter, model translator, stream format, overrides
```

### 3. Analyze the debug log

Use the `/debug-logs` slash command in Claude Code:

```
/debug-logs logs/claudish_2026-03-17_09-41-32.log
```

This command:

1. Reads the log and counts text chunks, tool calls, HTTP errors, fallback chains
2. Diagnoses the failure mode (no SSE content, text but 0 stdout, wrong parser, etc.)
3. Extracts SSE fixtures from `[SSE:*]` lines using `test-fixtures/extract-sse-from-log.ts`
4. Adds a regression test to `format-translation.test.ts`
5. Runs tests to confirm the regression is captured

### 4. Extract fixtures manually (alternative)

```bash
bun run packages/cli/src/test-fixtures/extract-sse-from-log.ts logs/claudish_*.log
# Creates: test-fixtures/sse-responses/<model>-<format>-turn<N>.sse
```

### 5. Run format translation tests

```bash
bun test packages/cli/src/format-translation.test.ts
```

## Format translation test harness

`packages/cli/src/format-translation.test.ts` — SSE replay tests for the full translation pipeline.

**Fixture-based**: Each `.sse` file in `test-fixtures/sse-responses/` is a captured SSE stream from a real provider response. Tests replay fixtures through the stream parser and assert correct Claude SSE output.

**Helpers**: `parseClaudeSseStream()`, `extractText()`, `extractToolNames()`, `extractStopReason()`, `fixtureToResponse()`

**Adding regression tests**: After extracting fixtures from a debug log, add a `describe("Regression: <model>")` block. Template is at the bottom of the test file.

---

## `omitReasoningContent` and the structural no-op on the OpenAI wire

Merged from `CLAUDE.md` on 2026-08-23. Source: `810aeb4`, `7681f11`.

`omitReasoningContent` is an optional custom-endpoint field (default `false`) that drops
`reasoning_content` from outbound assistant messages. Set it for backends that validate their request
body strictly.

**Why it has to exist at all.** The OpenAI-format converter emits `reasoning_content` whenever a
thinking block is present in history (`processAssistantMessage`, gated on `hasThinking`) —
**independent of any opt-in** — because the consumers disagree with each other:

| Backend | Requirement |
|---|---|
| DeepSeek | *Requires* it echoed back; a thinking-mode conversation whose recent assistant messages lack the field is rejected with HTTP 400. |
| Kimi K2.5 | Requires it from turn 2 onward, without opting into `preserveThinkingInHistory()`. |
| GLM | Ignores it. |
| Mistral | Rejects it: `HTTP 422 extra_forbidden` on `body.messages[N].assistant.reasoning_content`, failing **every** turn of a real thinking-mode session. |

**Why the existing strip cannot handle it.** `ComposedHandler` filters `type:"thinking"` blocks out of
message content arrays — but that strip runs *after* `convertMessages`, by which point the OpenAI
conversion has already flattened content to a string and hoisted the reasoning into a sibling scalar.
On the OpenAI wire the block filter is a **structural no-op**: it can never reach the field. Hence a
separate pass, `stripReasoningContent()` in `openai-messages.ts`, applied to the *converted* messages.

### Production incident, 2026-08-20

Mistral was promoted to step 0 of the sonnet cascade while the GLM nominal was walled, so 100% of
sonnet traffic hit it: **28 of 32 requests failed (87%)**. Compounding it, the hub image predated
`6bd6f7a`, so the non-quota 422 surfaced to clients instead of failing forward to the next step, and
the fleet stalled.

Two independent causes, each necessary: the field should not have been sent, **and** a sick
intermediate step should have degraded rather than blocked. Interactive sessions had to be resumed by
hand on each machine — a 422 is a hard 4xx and Claude Code does not auto-retry it; only scheduled
agents self-recovered.

Measured the same day: Mistral's `zai-glm-5-2` emits **no** reasoning traces at all (0 thinking
blocks, 0 `reasoning_content` in its SSE) — it reasons in plain text inside the answer. So nothing is
lost by stripping, and that step is `degraded`, not `lateral`: a non-thinking GLM 5.2 standing in for
a thinking nominal.

---

## Old-reasoning trim (#1877)

A client sends its whole context back on every request, thinking blocks included. On the OpenAI
wire the converter turns each block into `reasoning_content` on an assistant message, so the
provider re-reads reasoning from earlier turns on every turn. Two measures (#1877 comments):
**14–22 % of a request** on 18 captures of the hub's GLM requests (19→22/12); on the compaction
band of 11 sessions of the po-2027 corpus (`glm-5.3-flash`), median 13,0 %, aggregate 14,5 %,
6 of 11 requests ≥ 10 %. GLM ignores the field (table above), so there those tokens are paid for
nothing.

**Gate — `CLAUDISH_OLD_REASONING_TRIM=<share>:<keep>`** (env only, OFF by default, read per
request; example `0.15:8` — the hub's ids state a 1 000 000-token window and clients there
compact near 300 k, so a share of 0.7 would never engage; share strictly between 0 and 1, keep
at least 1 — anything else is inert, announced once without being echoed). Unset or empty is the
body sent without the module, byte for byte. Own module: `handlers/shared/old-reasoning-trim.ts`,
called from `ComposedHandler.handle()` right after `adapter.convertMessages` — the same place as
the `schema strip`, for the same reason: only the converted messages carry the field.

**List — `CLAUDISH_OLD_REASONING_TRIM_MODELS`**, served concretes in the #1751 pattern grammar
(unset or empty = `glm*,qwen*`). A **never-list wins over any pattern** (AC4): `claude*`
(native), `deepseek*` (its echo is required, #1208), `minimax*` (the #295 chain), `kimi*`,
`moonshot*`, `codex*`, `gpt-*` each need their own proof. The matcher is also wired only on the
**OpenAI wire**: the `zai` profile is Anthropic-compatible, where the history thinking strip
already removes old blocks, and a dialect with `preserveThinkingInHistory()` is never handed here.

**The cut is a point in the assistant sequence, and it only moves forward.** Past `<share>` of the
window, the reasoning of assistant messages numbered below `min(|A| − <keep>, B)` is left out —
the field stays present and **empty** (AC5), a message that never carried it is never given one —
and the rest of the message is untouched. `B` is the human boundary, read on the **incoming
Anthropic request** where it is not ambiguous: the last `user` message that carries no
`tool_result` block (`anthropicHumanBoundary`). A system reminder or an image beside a tool
result is a `user` message on the converted wire, never a human turn. A cut message carries the
same bytes on every later request, so the cached prefix is not rewritten between steps; the
stored point is exactly what the wire carried (a step that would remove nothing is not taken),
so **nothing after the current human turn is cut, ever** (AC3 — the current loop keeps its
reasoning however long it is).

**Steps.** The trigger is measured on the **incoming** request, which only grows in an append-only
conversation — "passes the threshold again" is not observable there, so the pace is a request
count: at least `MIN_REQUESTS_BETWEEN_CUTS` (10) requests of that conversation between two moves
(a first cut owes no dwell; a step only happens when the point would strictly move). That is the
value AC2 pins: ten growing requests past the share change the prefix at most once.

**Window precedence** mirrors the context guard's (#674): stated (`getStatedContextLimit`) →
derived (`derivedContextLimit`, the engine's own probe) → declared (`contextLimit`) → the model
catalog's. Measured 22/12: the catalog gives **1 000 000** tokens to `glm-5.3-flash`, `glm-5.3`,
`qwen3.8-max`, `qwen3.6-plus` (absent: `glm-5.2`, `glm-5`, `glm-4.6`, `qwen3-coder-next`) — so
`0.15:8` engages at **150 000** clamp-estimated tokens on those ids (`0.7:8` would wait for
700 000, past the compaction our clients do near 300 k); the operator picks `<share>` knowingly.
A model whose window nothing states is never trimmed and says so once per process.

**State** is keyed by the session id the client sends (`extractSessionKey`, `metadata.user_id`)
**and** by the conversation inside it (#1914): a digest of the first `user` message of the
incoming request (`anthropicConversationDigest` — the text as is, else each `text` block's text
and the type of every other block, sha256 cut to 16 hex; an image or a tool result is never
hashed). A sub-agent shares its parent's id (#317) and opens with its own brief, so the two
never read or write each other's cut point — each earns its own. Neither half alone holds: the
session id alone shares a cut between parent and sub-agent, the conversation alone between two
sessions opened with the same message. Bounded at 256 conversations (oldest dropped, and its
next cut is a superset — never a restored prefix). Under one key the conversation only grows: a
request with **fewer** messages than the one that earned the cut is a compaction, and the stored
cut is dropped, so the conversation that grows from there is cut at its own point; a
conversation that fell under the share loses its cut as well. A request without either half is
left untouched. Known limits: a compaction that still presents the same opening and fewer
messages is caught by the message count alone (Claude Code's own compaction rewrites the first
message too, which changes the key anyway); a forked sub-agent replaying the parent's whole
history under the same opening shares the parent's key (benign — the cut is a superset); two
sub-agents with byte-identical briefs share one key; an under-the-share request of the same
conversation (a truncated auxiliary request with the same opening) drops the state, costing at
most one earlier step and one `[ReasoningTrim]` line; the line still names `session=` only, so a
sub-agent's step reads like its parent's.

**Accounting.** One `[ReasoningTrim]` line per step (AC7): `model= session= estTokensBefore=
window= share= removedChars= messages= cut=<point>/<assistants>` — the clamp estimate, never
request content. `input_tokens` is what the provider counted after the cut (AC6): nothing to do,
the client delays its own compaction. Mutation proved on the seat (AC8): `MIN_REQUESTS_BETWEEN_CUTS
= 0` turns AC2 red (S1 and S2), restored value green.

**Session scope (#1955) — `CLAUDISH_OLD_REASONING_TRIM_SESSIONS`**, env only, unset by default,
read per request: a comma-separated list of the session ids the trim applies to (the
`session_id` of the client's `metadata.user_id`, `extractSessionKey`). **Unset, empty or blank =
every session, exactly as before this knob existed** — "" is what compose injects for an unset
name (#310), so "empty" must never read as "nobody". Set, only the listed sessions are trimmed;
a request of another session, or without a session id, is sent as when the gate is off. Ids are
compared **exactly**, case-sensitively, entries' surrounding spaces dropped — never a glob, never
a prefix: a pattern would name sessions the operator did not list. A sub-agent shares its
parent's id (#317), so the sub-agents of a listed session are in the scope. The scope NARROWS the
gate, never widens it: model list, never-list and wire still apply, and it is not a state key —
the cut point stays per session AND conversation (#1914).

**Why the scope is by session and not by machine and workspace.** Measured on myia-po-2024 on
23/12: its client sends `x-claudish-machine: myia-po-2024` and **no `x-claudish-workspace`**
(header names only, read from the client settings by a script), so a `machine:workspace` scope
would select nothing on the very lane the trial proposes, and a machine-only scope would take
every workspace of that machine. The session id is present, exact, and already read here.

**Before switching it on** (#1877's own condition, carried by #1955): the hub's env is fixed at
create (#310), so arming is a drained recreate announced on `global` first. Then one non-student
session, 24 h against its own 24 h before: compactions per 100 main-thread requests
(`scripts/compaction-census.py --per-session`), cache-read share, turns ending without a tool
call (`scripts/turn-end-census.py`), plus the `[ReasoningTrim]` lines. The session, the request
floor and the stop conditions are written in #1955, before the measure.
**The two ledger-readable figures have their own instrument**: `scripts/trim-trial-census.py`
reads the hub's usage ledger (one file per UTC day, instead of the capture corpus's 313 905
files) for ONE session and prints the request counts, the served concretes, the cache-read
share, the ended turns and the floor. Two figures it does NOT answer, and says so: the
condensations (no request body in the ledger — `compaction-census.py` on the corpus) and the
FULL session id (the ledger publishes 8 chars; the switch compares the full id exactly, so a
pasted `session8` scopes NOTHING and the trial would measure an unscoped run).
Three reading rules the trial depends on, each printed in the instrument's own output: the
**denominator is the PROVEN main thread** (`subagent: false`; the ledger's `true` and its `null`
= "no proof, never guessed" are counted beside it, never inside the floor — a null is not a main
turn); a **missing input counter leaves the share** (a null is unknown, not 0, and a share over
nothing prints `n/a` / JSON null); and a **day of the window with no file is named**, an
unreadable line counted, so a half-covered window never reads complete. Under the floor the exit
code is **3** (0 = met, 2 = a bad argument), in text and JSON alike, and `--min-req < 1` is
refused. **Not checked here** (read them on the seat and in the container): whether the trim
actually ran — the `[ReasoningTrim]` lines, the image the hub is running and the effective scope
of `CLAUDISH_OLD_REASONING_TRIM_SESSIONS`. A custom `--models` that names a never-trimmed
concrete (`deepseek*`, `kimi*`…) does not widen the subset: the code's never-list wins.
Revert = unset the gate, or empty the session list, same gesture. Tests:
`handlers/shared/old-reasoning-trim.test.ts` (unit),
`handlers/composed-handler-reasoning-trim.test.ts` (the cut on the wire) and
`handlers/composed-handler-reasoning-trim-sessions.test.ts` (the scope on the wire).

---

## Effort mapping onto an endpoint's own depth knob (#667)

Claude Code sends its thinking level as `output_config.effort`
(`low | medium | high | xhigh | max`) next to `thinking: {type: "adaptive"}`. Before #667 the field
was read in exactly one place (`minimax-model-dialect.ts`, to overwrite it under an operator
`effort:<level>` policy) — every OpenAI-wire route dropped it, so the local vLLM engine serving the
haiku role (Swift) applied its own default instead of the level the user picked.

The fix is per-endpoint and declarative: `effortTarget` on the custom-endpoint schema
(`config-schema.ts`), threaded by `custom-endpoints-loader.ts` into `ComposedHandlerOptions`, applied
in `ComposedHandler` after the adapters' `prepareRequest` (last writer before the wire), OpenAI wire
only. Only target today: vLLM's **top-level** `chat_template_kwargs.reasoning_effort` (levels
`low | medium | xhigh`; the engine applies `medium` when the field is absent) — never under
`extra_body`, existing `chat_template_kwargs` keys preserved.

**The fixed, monotonic ladder** (`EFFORT_TARGET_LADDER`, 5 client levels → the target's 3):

| Client `output_config.effort` | Wire `chat_template_kwargs.reasoning_effort` |
|---|---|
| `low` | `low` |
| `medium` | `medium` |
| `high` | `xhigh` |
| `xhigh` | `xhigh` |
| `max` | `xhigh` |

`high` lands on `xhigh`, not `medium`, on purpose: `medium` is what the engine applies when NOT
asked, so mapping the client's explicit `high` onto it would make the most common client level
(haiku-5-5 sends `high` by default) a no-op — and the target ladder has no `high`, so the next step
up is the only faithful direction. `max` clamps to the top. Monotone: a higher client level never
maps lower.

Behavior rules: absent client effort → nothing written (the engine's own default keeps applying);
unknown or malformed value → dropped with a `[Effort] … dropped` debug log, never thrown, request
served; every mapped request logs one greppable line
`[Effort] <client level> -> chat_template_kwargs.reasoning_effort=<value> (<endpoint>)`. Opt-in:
an endpoint without `effortTarget` sends exactly what it sends today. Pins:
`composed-handler-effort-mapping.test.ts` (AC1 inert-by-default, AC2 top-level + siblings, AC3 one
assertion per level, AC4 absent-stays-absent, AC5 never-throw).

---

## Responses overload after `response.created`

The OpenAI Responses backend can acknowledge a request with `response.created` and then emit
`server_is_overloaded` before any text or tool block. This shape bypasses the start-of-stream peek:
`response.created` deliberately classifies the stream as healthy because a later error may follow
client-visible output. It must instead be retried inside `openai-responses-sse.ts`, where the parser
can prove that `nextBlockIndex === 0` and therefore reissue the request without duplicating output.

Use the patient overload budget (5/10/20/40/80/150 seconds plus jitter), not the two quick retries
used for isolated `server_error`. If all six attempts fail, the parser still emits a complete terminal
Anthropic stream with the API error; it must never leave the client hanging. Regression coverage lives
in `openai-responses-sse.test.ts` for both recovery and bounded exhaustion.

A rejected `reader.read()` is a separate failure channel from a provider SSE `error` event. A socket
close before the first client-visible text or tool block uses the fast transparent retry budget
(1/3 seconds plus jitter). Once a block has been emitted, retrying could duplicate text or execute a
tool twice, so the parser preserves partial output and emits a friendly terminal interruption with
`message_stop` instead. Exhausted retries terminate the same way. Runtime-specific diagnostics such
as Bun's `pass verbose: true` advice remain in proxy logs and never become conversation content. This
does not add a whole-stream timeout: healthy long responses remain unrestricted after headers.

---

## Admission census over declared context windows (#565)

Measured 2026-10-20: a 1 205-message `/compact` turn (~1.1M estimated tokens, 4.4 MB body) reached the
hub on the haiku role, the nominal (MiniMax) answered `400 Input too large`, and the client surfaced
provider jargon — the diagnosing lane spent a thread hunting a remap that did not exist. Every lane in
the fleet has a window an order of magnitude smaller, so the request was doomed before it left.

`handleWithCascade` now runs `decideContextAdmission(payload, windows)` **before the loop and before
any handler exists**, in both ingresses (`/v1/messages` and the translated `/v1/chat/completions`):

- **Census**: the nominal target plus every cascade step's provider is looked up in the runtime
  registry that `loadCustomEndpoints` populates with declared `contextLimit`s. Only DECLARED bounds
  count — a provider that declares nothing is not assumed unbounded, it is invisible, and a path with
  **any** undeclared candidate falls open to today's behaviour (every built-in provider, today). The
  census refuses only when EVERY candidate declares a window and the request clears the largest. The
  largest declared window is the one weighed: a 32k step on the path must not refuse a prompt a 262k
  sibling can take (`K22`). A `role:<r>` delegation step is weighed as its target's **whole path** —
  the target's nominal plus its own steps, recursively (acyclic at load) — never as the concrete its
  `target` was last refreshed to (`K26`/`K26b`). The refusal text says "no DECLARED window", never "no
  candidate can serve".
- **Why any undeclared candidate stands it down** (hub 2026-10-22): the first cut weighed the declared
  SUBSET, and called omitting a `role:` step "fail-open by construction". It was not — an omitted
  candidate can only *remove* a window that might have taken the request. On the haiku path
  `MiniMax (nothing) > vllm-myia (262 144) > role:sonnet > ds@deepseek-flash (nothing)`, swift alone
  refused every request over 262k — a CoursIA-2 session's `/compact` at ~270k included, so the session
  could never condense its way out — while the nominal and the PAYG terminator could have served it
  (`K25`). The trade-off is accepted: on a mixed path an oversized request pays one doomed round-trip
  again, and the #79 recovery turn still answers it.
- **Native nominal**: a bare (non-`@`, non-`/`) nominal is the native lane, whose 1M window declares
  nothing — it is an undeclared candidate like any other, so a smaller substitute step never vetoes the
  model the client actually named (`K24`).
- **Estimate**: `estimateClampTokens`, the media-aware #441 estimator (a 1 MB screenshot scores ~1.6k,
  not ~750k). For a refusal an inflated estimate is a false refusal, so the `/4` overflow estimator is
  the wrong instrument here.
- **Margin**: the refusal must clear the largest window by `contextLimitMarginTokens(est)` — a request
  merely NEAR a window belongs to the #441 clamp and the learned cap.
- **Answer**: the #79 recoverable turn (`buildOverflowRecoveryStream` / `buildOverflowRecoveryMessage`),
  HTTP 200 with the real `input_tokens`, so the client's own compaction fires. A bare 400 would
  reproduce the `/compact` retry loop #79 closed. The wording must never match `isQuotaExhaustion`
  (pinned) — a context refusal is not a wall and must not arm a cascade.

Kill switch `CLAUDISH_CONTEXT_ADMISSION=0` (read per request, compose-injected). Pins:
`handlers/shared/context-admission.test.ts` (decision, wording, knob) and `K20/K20b/K20c/K22/K23/K24` in
`proxy-server-step-skip-route.test.ts`, each with a mutation proof (`n1`–`n4`); `K20c` runs the
translated OpenAI ingress end-to-end (a run, not a reading).

Boundary note: #441's "the clamp stands down when the prompt leaves no output budget" stays reachable
only in the band `window − margin − 4096 < est ≤ window + margin`; above it the admission census has
already answered. `K15` case 5 was moved into that band.

## Exact counting at the wall (#674)

Measured 2026-10-25, from inside the hub container against the shipping vLLM (`swift-1.5-27b`,
window 262 144): `POST {root}/tokenize` → `200 {"count":…, "max_model_len": 262144}`. The
`{model, messages}` shape is accepted and the chat template is applied **server-side** — `hello
world` counts 12 tokens as messages against 2 as a raw prompt, so the `prompt` shape would
under-count every real request. `/v1/tokenize` is a 404 on the same engine; the transport derives
the root URL by stripping the completions suffixes and a trailing `/v1`
(`OpenAIProviderTransport.tokenizeUrl`).

Why a probe at all: the engine admits on the **prompt alone** (reqN=11724, prompt 262 126 of 262
144, served with `output_tokens: 18`; reqN=931, prompt 262 145, `400 Input too large`), and the
`/4` estimate spans **0.57–3.18×** of the real count over 1 111 served responses (p50 ×1.068, p95
×1.118, p99 ×1.196). Consequences measured the same day: a cap learned from one refusal
short-circuited served prompts (the [cap, window) band, closed by #676's corroboration), while
`est ≥ window` almost never fired on genuinely over-window prompts (their estimate tops out near
242k) — each paying one doomed round-trip before #431 skipped it.

The rule that replaces both: **in the band, the estimate may only NOMINATE; the engine's own
count decides.**

- Band: `est >= window / CLAUDISH_EXACT_COUNT_BAND` (default 1.15, clamped to [1, 2]; 262 144 →
  nominates from 227 952). One-sided because below it even the worst measured over-count cannot
  reach the window; at/above the window the probe replaces the estimate's old refusal.
- Probe: `ProviderTransport.countPromptTokens(messages)` — optional capability, implemented on the
  OpenAI transport only. Bounded (`AbortSignal.timeout(3s)`), never through the concurrency
  limiter (the probe never enters the generation queue), never throws. A 404/405 memorises the
  URL **for the process** (`tokenizeUnsupportedUrls`, module-level — the proxy rebuilds
  transports), so a non-vLLM endpoint pays exactly one probe, then behaves as if the capability
  were absent.
- Decision (derived-window branch of `ComposedHandler.handle`, both ingresses share it):
  `exact >= window` → the #79 recoverable turn locally, `exact` in the text ("exact count from
  the provider's tokenizer", no `~`) and in the `x-claudish-step-skip` detail (`est=… exact=…
  cap=…`) — zero upstream calls; `exact < window` → upstream decides, even when `est >= window`
  (the ×3.18 over-count direction pre-#674 refused on the estimate alone). Probe null → exactly
  the pre-#674 behavior.
- `max_model_len` from the probe is **advisory**: logged when it disagrees with the derived
  window, never written into the learned-cap store (a refusal-stated `statedLimit` stays the
  only persisted window statement, #676).
- Kill switch `CLAUDISH_EXACT_COUNT=0` (read per request): no probe, no band.

Pins: `handlers/shared/exact-count.test.ts` (band math, strict parse, kill switch),
`composed-handler.test.ts` "#674 exact counting" (5 dispatch pins — refuse-locally, fits-under,
null-probe, below-band no-probe, kill switch) and "#739 exact counting on the LEARNED-cap branch"
(4 pins — refuse-locally with `exact=` in the marker, fits is served, below-band no-probe,
typed-literal never arms), `openai.test.ts` "countPromptTokens" (root URL,
`{model, messages}` body, signal present, process-wide 404 memo across TWO transport instances,
never throws, unreadable count → null, empty messages → no fetch), `proxy-server-step-skip-route.test.ts`
`K31a–K31d` (live route, both ingresses: marker `exact=`/`cap=`, zero upstream calls, fits is
served, one 404 for the process, `[DONE]`-terminated on the OpenAI wire).

Boundary: the learned-cap branch keeps #676's corroboration (`stated ?? derived ?? declared`) —
exact counting arms on **both** measured branches: the derived-window branch, and (since #739) the
learned-cap branch when the request is over the learned cap but a MEASURED window (`stated ??
derived`) sits above the clamp estimate, i.e. exactly the `[cap, window)` band where the cap alone
may not refuse. Wiring it into the learned branch was necessary because that branch is an `else if`
ahead of the derived one: the FIRST learned cap shadows the derived branch and took the tokenizer
down with it (measured 29/10 on the haiku/swift lane — 118 of 122 context skips were provably
post-400, `exact=` appeared zero times). A hand-typed `contextLimit` still arms **nothing** and
never refuses locally (a stale literal must not veto what the engine serves). The probe is one
extra round-trip per banded request on an endpoint that has a tokenizer — deliberately not cached
beyond the 404 memo, because the prompt differs every time; paying a ~1 ms local tokenize to avoid
a full prefill that 400s is the trade #739 measured.

## Upstream request compression (#909)

The proxy gzips **request bodies** toward providers whose ingress decodes them — the WAN-constrained direction (fleet-measured p50 ≈ 864 KB, max 1.18 MB). Claude Code itself sends gzipped large requests to api.anthropic.com in production (anthropics/claude-code#103218), which is why the **Anthropic native lane** is the only lane carrying the capability today. The **response path is never gzipped** — never-hang rules own that side entirely.

- Capability is per-transport (`ProviderTransport.requestCompression: "gzip"`), set only on probed lanes (matrix on #909, recorded before any flip). A transport without the field can never emit `content-encoding: gzip` — pinned by wire tests in `handlers/shared/upstream-compression.test.ts` (stub-fetch, #604 rules), with mutation-proven pins at both call sites (`ComposedHandler.doFetch` + the 401-auth retry that rebuilds headers, and the native fetch).
- Size floor `CLAUDISH_UPSTREAM_COMPRESS_MIN_BYTES` (default 16384): below it the body goes out plain — small turns pay no gzip tax. A **no-gain guard** sends the plain body when gzip would not shrink it (incompressible payloads: base64 media).
- Kill switch `CLAUDISH_UPSTREAM_COMPRESS=0`, read **per request**; `""` (the compose `${VAR:-}` trap) means unset, i.e. enabled. Both names ride docker-compose `environment:` (compose-env-coverage gate).
- Countability: every compression emits `[UpstreamCompress] <provider> <model> in=<n>B wire=<m>B (<p>%) ms=<n.n>` via logStderr — the per-provider saving is greppable in docker logs (AC-4's week-of-hub-traffic measurement reads these lines; `bytes_in` in captures keeps the pre-compression size, #763). `ms=` is the `gzipSync` CPU cost on the same call (hub p50 ≈ 8 ms for ~900 KB bodies), so the report reads a COST beside the byte gain; it is appended last so the older shape still matches, and the pins refuse a hardcoded value as well as one measured outside the call.
- Failure semantics: a gzip error degrades to the plain body — compression can never stall or fail a turn.

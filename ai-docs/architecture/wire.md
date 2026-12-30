# The wire reader: every request from the connection's `wire`

> How claudish decides the API, URL, output-limit field, reasoning encoding, mode and speed of
> a request: from the catalog's per-connection `wire` and the route registry, never from a
> model name. Read before touching `providers/connection-*.ts`, `providers/wire-*.ts`,
> `providers/declared-wire.ts`, `ComposedHandler` step 5w, an adapter's token or reasoning
> fields, or the advisor's Claude call.

Spec: Models Index `ai-docs/claudish-wire-requirements.md` (R1–R13) and
`ai-docs/claudish-catalog-3.7.0.md`. Plan and gap counts: `ai-docs/reports/wire-reader-plan-20261012.md`.

## Why it exists

Catalog 3.7.0 (live 2026-10-08) changed what the model-level `tokenParam` and `endpoints` mean:
they now describe the model OWNER's direct connection only. claudish 10.4.1 applied the
model-level field to every chat body on every host, so GPT and Grok chat requests to gateways
carried `max_output_tokens` (a Responses-only field): about 150 chat connections on generation
`g-20261012101007285-7770c36e`; `fireworks@qwen3.8-max` answered 400. Before that, months of
regressions came from name rules (`requiresResponsesApi`, `includes("codex")`, OpenCode family
lists, effort ladders by `gpt-5.x`) being falsified by each new model release.

## The pipeline

1. **Data** (`all-models-cache.ts`, `catalog-client.ts`). The refresh reads the slim model pages,
   the plans, and `queryModels?catalog=routes&generationId=<same>`; a different generationId
   restarts the whole refresh once. `reconcileWires` then judges each mapped connection of a
   3.7.0 generation on its own, opt-in connections included, and the rest of the generation loads.
   One connection must not keep the whole catalog stale: rejecting the generation for it left every
   model on the previous one, or on none. The outcome, by reason:
   - **Missing route profile** (`missing-profile`): the connection is DROPPED from its entry. Its
     route binding names no endpoint and no credential silo, so nothing could be sent. The entry
     itself stays, with its other connections.
   - **Missing or malformed wire** (`missing-wire`), **no base URL** for a known wire's `api` on its
     profile (`no-base-url`), or a known wire whose `api` claudish does not implement
     (`unknown-api`): the wire is DEMOTED to `{ status: "unknown", evidence }`, evidence kept, and
     the request takes the `unknown` path: try-in-turn (`TryInTurnHandler`).
   - **Registry of another generation**: the whole registry is refused (`null`); it describes other
     connections.

   One debug-log line counts the dropped and the demoted and names the first few model/route
   binding pairs with their reasons. A profile `apis` key outside `WIRE_APIS` does not fail
   `isRouteRegistry`; no request reads it. What claudish writes to disk is readable by older
   builds, whose readers reject the whole file for any of the cases above: the refresh writes the
   reconciled rows, and every registry it writes (the inline `routeRegistry` and the `.routes.json`
   sidecar) goes through `sanitizeRouteRegistry`, which removes the unknown API keys. Reads are
   memoized by mtime and size: the request path reads the 2.7 MB file per request.
2. **Connection** (`connection-resolver.ts`). The provider's exact route binding plus the exact
   wire id; never a family or sibling. It carries the wire, the registry profile, the model's
   VENDOR (catalog `provider`) and the owner's direct-connection wire.
3. **Handler** (`wire-handler.ts`, from `createHandlerForProvider` before any profile). Adapter by
   `wire.api`, URL from the registry (a user base-URL override is kept and logged), the provider's
   own transport only for auth and identity headers (Codex keeps its credential-decided host:
   OAuth → chatgpt.com, API key → api.openai.com).
4. **Request** (`ComposedHandler` step 5w → `wire-request.ts`). After every adapter has run, every
   field any of them may have emitted for the limit, reasoning, mode or speed is removed, then the
   wire's values are written at their RFC 6901 pointers.

## Decisions (Jack, 2026-10-12) and where they diverge from the backend spec

| Topic | Backend spec | claudish |
|---|---|---|
| Effort not in `effort.values` | refuse | clamp to the nearest published value, ties up |
| `tokenParam` / `reasoning` `unknown` | send nothing | try the owner's direct-connection value when it is on the SAME API; drop exactly those borrowed fields on the 400 that names them (§ Refused fields) |
| `wire.status: unknown`, or model not published for the provider | APIs in fixed order | same (`TryInTurnHandler`): advance only on 404/405/protocol-400, remember the winner per generation |
| No catalog | wait or fail | local providers only; catalog providers wait, then refuse per request (below). On the bundled recommended list a hop is built from its bundled connection; an explicit spec with no bundled connection is refused, and a routed hop with none tries in turn. A handler built from the list is tagged and rebuilt once a catalog file exists |
| Pro / speed | `--mode`, `--speed` suggested | `model+pro`, `model#fast`; Claude Code `/fast` is a non-explicit `fast` (below) |

`not_applicable` is an ANSWER, never borrowed over (Codex found the shaper treating it like
`unknown`). Mode and speed are never borrowed: they carry entitlement and price.

One field is written with no catalog publication at all: on a `gemini` wire,
`generationConfig.thinkingConfig.includeThoughts: true` beside a reasoning field the wire wrote
(`requestThoughtSummaries`), and never beside `thinkingBudget: 0`. Without it the Gemini API
sends no byte while the model reasons. Measured on `g@gemini-3.8-flash` at effort `high`,
2026-11-17, one prompt: 34.6 s from the request to `Response status: 200` without the flag,
3.6 s with it, the reasoning then streaming for 52 s. It goes through the borrowed list, so a
400 that names it is resent without it. Vertex is not covered: the catalog publishes no
Vertex connection, so no wire shapes its request (and the test project has no
billing) or on the OpenCode `gemini` connections.
The one source that may decide speed where the catalog says `unknown` is the account's OWN
dynamic models catalog — entitlement evidence for that credential, not a value borrowed from
another connection (step 5s, § Speed). It never overrides an answer.

## Output limit

The request's own `max_tokens` is sent unchanged, at the wire's `tokenParam`. When the request
has none (MCP `run_prompt` and `compare_models` send none), only an API that REQUIRES a limit
gets one: the Messages API (`anthropic-messages`) receives the catalog's `maxOutputTokens` for
the connection's model (`ResolvedConnection.maxOutputTokens`, written by step 5w through
`WireChoices.catalogMaxOutputTokens`). Chat Completions, Responses and Gemini are left to the
upstream's own default. The slim catalog publishes the ceiling per model, not per connection.

An unknown ceiling follows the same rule as an unknown `tokenParam` in the table above: send
nothing, never a pinned number. `[Wire]` logs "the catalog publishes no maxOutputTokens: none
sent". The adapter's old `max_tokens || 4096` capped every Messages connection (`minimax-m3`
via `minimax` and `opencode`, `qwen3.8-max` via `opencode`) at 4096 output tokens wherever no
wire overwrote it. With no wire the adapter now fills from the same catalog field
(`lookupModelMaxOutputTokens`), or leaves the field out. On generation
`g-20261016053727894-8a743761` 6 of 58 Messages connections had no model `maxOutputTokens`, `minimax-m3` among them.

## Recommended effort

models-index publishes `data.recommendations.efforts[modelId][taskType] = {effort, basis,
sendableOn, ...}` on `?catalog=recommended` (2.3.0). The value is a canonical level (`low` …
`max`). `getRecommendedModels` writes it, normalised, to
`~/.claudish/cloud-models-catalog-v3.efforts.json` (`providers/effort-recommendations.ts`) for the
generation it read, before the `top100` fetch, so a `top100` failure cannot lose it.

**claudish does not choose a task type.** The agent that calls the claudish MCP tools already
knows its task, so it chooses (Jack, 2026-10-22):

1. `list_models` appends the newest generation's table: a row per canonical model id, a column
   per task type.
2. The caller maps its task to a column and takes the cell for each model it runs. The models
   can come from the user or be fixed by the task; the lookup is the same.
3. It passes one effort per model: `team` `efforts: {"<model>": "<level>"}` (keys exactly as in
   `models`), `create_session` `effort`, `run_prompt` `effort`.
4. `team` and `create_session` turn it into flags of the child (`childFlagsWithEffort`,
   `child-effort-flags.ts`), chosen from the model spec left after the provider strip:
   - A native Claude model gets Claude Code's `--effort`, and models mapped in the same session
     get the level pinned: `--effort-override <level> --effort <level>` after `claude_flags`.
     `NativeHandler` forwards the request unchanged, so only `--effort` acts there. A role
     mapping (`--model-haiku`, a profile, the environment) comes before the start model, so a
     request can reach another handler, where the pin sets the level. The last `--effort-override` wins; an `--effort` in
     `claude_flags` is removed. Claude Code takes `low`, `medium`, `high`, `xhigh` and `max` and
     ignores another level with only a warning, so claudish refuses it (`invalid_args:`) before
     anything starts. `CLAUDE_CODE_EFFORT_LEVEL` in the environment outranks `--effort`.
   - Any other model, a `+` chain that starts with a Claude name included, gets
     `--effort-override <level>` after `claude_flags`, so it wins. The child's proxy pins that
     level on every request.

   `run_prompt` sends `output_config.effort`, the field Claude Code
   sends, and step 5w maps it onto the connection's published levels.

A model with no entry keeps Claude Code's own effort, which is the behaviour from before.

A call with NO effort at all, while one of its models has a row, starts nothing and answers
`needs_effort:` with those rows (`effortClarification`, `mcp-server.ts`). A native Claude model is
never asked. `efforts: {}` or
`effort: "default"` keeps Claude Code's own level on purpose. Measured why (bench
`recommended-effort` run9, 2026-10-23): with exact model ids the calling agent went straight
to `team` / `create_session` in 16/16 sessions, never opened the `claudish-usage` skill (0/8
with the new skill) and passed no effort; the `efforts` parameter description alone did not
change that (run2, 0/6). When the user named only a family, it read `list_models` and matched
the table 8/8. `list_models` names no provider: its old Access line (`oai@gpt-6.1-sol`) was
copied into calls and bypassed routing (2 of 3 run9 failures). On a
bare Claude name `run_prompt` ignores the effort: its print path never reaches step 5w.

Rejected (built and removed on 2026-10-22): a task classifier inside the proxy that labelled
each user turn with one call to a lightweight model, plus `--task`, MCP `task_type` and plan-mode
and slash-command rules. It added about 1.7 s (median, 10 calls on `cx@gpt-6-luna`) before the
first request of every unlabelled turn, and it needed demotion rules, a timeout and user-set
effort detection. It guessed a fact that the calling agent already had. The work is kept in the
gitignored session `dev-feature-recommended-effort-20261021-101332-a05a`, under
`backup-before-rework-*`.

### No effort on a connection that carries the effort in the model id

The task-type rule above has one exception. On a connection with a `modelIdEffort` map (Devin,
Antigravity: each level is its own model id), a request that names the base (`dv@claude-opus-5-5`,
`ag@gemini-4-carbon`) and carries NO effort still needs a level, because the id is the level. The
user sees and types the base; claudish decides what is sent (Jack, 2026-11-12), in
`chooseConnectionModelId` (`providers/model-id-effort-choice.ts`), the one function every Devin and
Antigravity path calls:

1. The user's effort always wins: the `--effort` pin, else the effort Claude Code sends
   (`output_config.effort`, `thinking.budget_tokens`; reasoning off is `none`, which sends `off`).
2. With none, the table's `default` task type for the connection's CANONICAL model id (the catalog
   entry's `modelId`, never the wire id), when that cell's `sendableOn` names this connection: the
   same `routeId`, `routeProfileId` and `externalModelId`, with `encoding: "model_id_switch"`. A
   cell for another connection, another encoding or a wire-id key does not count. The cell comes
   from the table of the SAME generation as the catalog the connection was read from
   (`ModelIdEffortConnection.catalogGenerationId`): `lookupModelEfforts(modelId, generationId)`,
   or the bundled list's own table when the connection came from the bundled list. A sidecar that
   lacks that generation is a miss, never the newest other generation (which is what
   `currentEffortRecommendations` falls back to for display), so a refresh or an evicted
   generation cannot change the level with another publication's recommendation.
3. Else `medium`.

The level then maps through the connection's `values`: the exact level, else the next higher listed
level, else the highest. The provider server's own default (Devin `is_default_model_in_family`,
Antigravity `defaultAgentModelId`) and the catalog's `modelIdEffort.default` no longer decide for a
mapped base; `readModelIdEffort` keeps a string `default` as published. The account still decides
entitlement: an id its dynamic models catalog does not list (or a speed premium, or an id Antigravity
declares unselectable) is never sent, and the provider's existing resolution answers instead. A map
with no `values` (only `off`) leaves a no-effort request to that existing resolution too. A served
base requested with no effort is sent as itself, unless Antigravity declares it unselectable; then
the map decides as above. Until the backend publishes the `default` column,
step 3 is the common case.

## Speed: `#<speed>`, Claude Code's `/fast`, and the Codex service tier

**Two inputs.** A `#<speed>` marker is EXPLICIT: a connection that does not offer it refuses the
request with what it does offer. Claude Code's `/fast` arrives as `speed: "fast"` in the
`/v1/messages` body (`wireChoicesFromClaudeRequest`) and is NOT explicit: a connection without the
tier gets a `[Wire]` note and the request at standard speed. A marker overrides `/fast`.

**`/fast` is never billed per token.** Claude Code keeps `fastMode` in the user's settings, so once
the gates below are open it arrives on every request of every later session, for whatever model
the user runs. 5w therefore DEFERS a non-explicit speed to 5f, after signing, and applies it only
when the request bills as a subscription: `signedBilling(binding).subscription`, the same
derivation the hop label and the cost updates use — the signing arm (`arm === "oauth"`) for
`openai-codex`, the fixed `SUBSCRIPTION_PROVIDERS` category for every other provider. On a metered
request (`oai@` with a key, `cx@` on its api-key arm) it is dropped, with one stderr line per model
per process (`noticeFastIgnored`) when the connection would have sent a tier. `control.access` is
NOT the check: it says whether the account may get the value (`entitlement`) or which credits it
draws (`usage-credits`), and `open` — OpenAI's `priority` on a metered key — still costs more per
token. An explicit `#fast` is applied at 5w on any connection: the user named it.

**Claude Code's gates (2.1.310, read from the bundle).** It sends `speed: "fast"` only when the
provider is `firstParty` (no `CLAUDE_CODE_USE_*`; `ANTHROPIC_BASE_URL` does not matter), the org's
fast-mode status is enabled, and the model passes the `fast_mode` capability (true only for names
containing `opus-4-8` / `opus-5`). In pure proxy mode the org status is fetched with claudish's
placeholder credential and the main model is named `cx@…`, so neither holds.
`applyProxyFastModeGates` (`fast-mode-gates.ts`, called next to `applyProxyPlaceholderAuth` only) sets
`CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK=1` — Claude Code then marks the org enabled without fetching —
and PREPENDS a bare `fast_mode` to `CLAUDE_CODE_MODEL_CAPABILITIES` (`;`-separated
`pattern=cap,cap`; no `=` means every model; later entries win, so a user's `x=-fast_mode` still
turns it off). `CLAUDISH_FAST_MODE_GATES` records what claudish set; the monitor and native-auth
branches and the MCP `run_prompt` print child (`claudeCodePrintEnv`) remove exactly that
(`scrubInheritedFastModeGates`), because both vars leak into processes
a proxied session starts and must never skip a real account's org check.

**Codex (step 5s).** Every `codex-subscription` connection is `speed: unknown` in the catalog, but
`GET /backend-api/codex/models` lists per model the tiers the account may request
(`service_tiers: [{id: "priority", name: "Fast"}]`), and Codex sends the tier `id` at top-level
`service_tier` (codex-cli 0.164.0's Responses request struct has no other speed field). For an
`openai-codex` connection whose catalog speed is `unknown`, 5w DEFERS the speed choice; 5s, after
the request is signed (discovery needs the binding) and before code mode (5d, so both code-mode
shapes carry it), asks `getCodexModelInfo` and `decideCodexSpeed` (`codex-service-tier.ts`):
`fast` is the tier the account names "Fast" (matched by id or name, never a pinned id). Not
offered → explicit refuses, `/fast` notes. On the api-key arm no account can be asked: `/fast` is
dropped as above, and `#fast` is refused because no subscription account signed the request.
A non-explicit tier joins the borrowed fields, which are dropped on the 400 that names them
(§ Refused fields); a `service_tier` from `--model-params` is never overwritten or dropped. The first speed
request of a process may wait up to 2 s for `/models` (code mode's prefetch runs later, at 5d). A
catalog `supported`, `rejected` or `not_applicable` speed is applied by 5w as before; when
the backend publishes Codex speed, 5s goes dormant on its own. Measured (one A/B pair,
`ai-docs/reports/codex-fast-mode-service-tier-20261028.md`): `priority` streamed about 2× faster, but
the response's own `service_tier` reads `default` with or without it, so verify by timing, never
by that field.

## Refused fields

Some fields go out without knowing that the upstream takes them: `top_p`, the stop sequences, and
the borrowed fields above. On any 4xx that refuses one, `ComposedHandler` drops it and sends the
request again. One function reads the error for the sampling controls: `refusalOf`
(`adapters/optional-param-rejection.ts`); `BaseAPIFormat.recoverFromRejection` uses it too.

- **It reads messages, never JSON keys:** the strings under `message`, `msg`, `detail`, `error`,
  `errors`, `error_message`, `description` and `raw` (OpenRouter's `metadata.raw` holds the provider's
  own error) at any depth, alone or in an array, with the structured name beside them (`param`,
  `field`, the last item of `loc`) and a `code` such as `unsupported_parameter`. A message that is JSON is parsed once more, a leading `data: ` is skipped,
  and a body with none of these keys gives its string values. A body that is no JSON is read as it is.
  The keys matter: `type` stands in almost every error body and is also the last segment of
  `/thinking/type`, so "prompt is too long" read as raw JSON cost a request its reasoning.
- **An echoed request is not read:** nothing under `input`, `request`, `body` or `messages`.
- **It is bounded and never throws:** the first 8 KB of each message, 12 levels, 200 objects. An
  exception here would leave the handler, and the routing chain would try its next hop, perhaps a
  metered one. A body that cannot be read means no repair, and the client gets the error.
- **A field complaint counts only in a field position** (quoted, first in a clause, after a colon or
  after a word such as "parameter") of the same clause. A clause with a limit ("must be", "maximum",
  "only") counts for a name anywhere in it. A bare `stop` always needs the position, because it is also
  an ordinary word. "Stop sequences", with a space, is a name of the field.
- **A list of what is accepted names nothing**, for the borrowed fields and the tool choice too.
- **Field or value.** "Unsupported parameter", "unknown", "not supported", "not currently supported",
  "extra inputs" refuse the FIELD. A limit, "unsupported value" and "only the default" refuse the
  VALUE, and so does a condition in any sentence of the message ("It cannot be used when
  `temperature` is set"). "With this model" and "with gpt-5.6" are no condition. Unclear means value.
  Both are dropped from this request; only a refused field is remembered.

The order for one 4xx: the code-mode lite shape goes classic; then every optional field the error
names, sampling controls and borrowed fields (by their own name) together; then
`recoverBorrowedWireFields`, a borrowed field by its parent's name, or all of them when the error
names none (never when it repeats a field already dropped, under any wire's name for it); then the
adapters' own repair (Grok effort). Before this order a refusal of `topP` removed
the borrowed `includeThoughts`, kept `topP`, and spent the only resend.

**A resend's own 4xx is read in the same way.** Each round removes at least one field, and the lite
shape and the adapters' repair happen once per request, so it ends. The client gets the last provider
error. All resends share the request's one deadline.

**`tool_choice` is never dropped and never remembered.** Without it the model can answer with text or
call another tool, and nothing says so. An error that names it (`tool_choice`, `toolChoice`,
`toolConfig`, `tool_config`, `functionCallingConfig`) also drops no sampling control and no borrowed
field, starts no repair by an adapter, and goes to the client.

**The memory** (`handlers/shared/refused-controls.ts`) holds `top_p` and the stop sequences only. It is
in the process and never on disk, so a new process asks again.

- *Key:* `routeId`, `routeProfileId`, the wire id and the API, because `TryInTurnHandler` tries several
  APIs on one route. A custom endpoint, a local server and a dynamic subscription have no route
  binding; their provider name, address, model and API stand for it. The address is never logged.
- *Use:* step 5x, after the wire (5w) and before `--model-params` (5a), which stays the user's last
  word. A field left out is named in the debug log: `controls refused earlier by this connection`.
- *Not kept:* a borrowed field. It costs one resend per request until the catalog publishes the
  connection's own field.
- *Stated limit:* `openai-codex` has one key for its two hosts. A field the ChatGPT backend refuses is
  also left out on the api-key credential for the rest of the process.

Tests: `optional-param-rejection.test.ts` (the wordings, each in every body form),
`refused-controls.test.ts` (counts, keys, order, the field on each wire), `resend-deadline.test.ts`.

## Traps

- **Older claudish erases the registry.** Releases before 10.5.0 rewrite
  `cloud-models-catalog-v3.json` on every refresh without `routeRegistry` (measured 2026-10-14:
  an installed 10.4.1 in another session replaced the cache with a newer generation). The
  registry therefore also lives in a sidecar, `cloud-models-catalog-v3.routes.json`, attached on
  read when its generation matches; when it does not, `ensureRouteRegistryReady` fetches only
  `catalog=routes` for the cache's generation (1.4 s live, against 9.3 s for a full refresh).
- **The first run after an upgrade.** The old cache has no registry; the refresh that writes it
  measured 9.3 s, and the request path first waited 5 s and refused. The proxy caches handlers
  per model, so the refusal stuck for the whole session (`--probe gpt-6-sol` refused cx@, oai@ and
  zen@ while grok-4.7, built after the refresh, answered). Now: 30 s wait, then
  `CatalogPendingHandler`, which rebuilds per request and refuses only while the catalog is still
  missing. Never return a cached refusal for a transient state.
- **`+` is ALSO the route-chain separator** (`team` spawns `zgo@x+mm@y+or@z`). `parseModelChain`
  attaches a segment that is only a mode word to the spec before it; real chain elements always
  contain `@`. `-pro` (102 ids) and `-fast` (22) are real model ids; `>>` and `|` are shell
  operators (an unquoted `>>fast` silently redirects to a file). `#` is literal mid-word in bash
  and default zsh; with zsh `extendedglob` it fails loudly ("no matches found").
- **Markers travel per request** (`wireMarkerContext`, AsyncLocalStorage), never in a cached
  handler or a body: the native passthrough forwards the body verbatim.
- **A name gate one layer down.** Removing the dialect choice left two: the shared message
  converter added the Grok tool prompt for any id containing "grok", and the Gemini
  thought-signature middleware re-filtered itself by name after being selected from data. Both
  now read the connection's vendor (`setUpstreamVendor`, `alwaysHandle`). Search for the NAME
  check at every layer, not just the selector.
- **Codex's reasoning summary.** The wire does not publish `reasoning.summary`; the shaper drops
  the whole `reasoning` object. Claude Code's visible thinking needs it, so the Codex transport
  restores `summary: "auto"` where reasoning was sent.
- **Kimi Code `k3`.** Its `disable` is served by K2.8 Preview (`served_model_changes`). Reasoning
  stays on and the log says why, unless `--accept-served-model` (env
  `CLAUDISH_ACCEPT_SERVED_MODEL=1`) names the swap.

## Off-catalog requests

- **Custom endpoints** declare their wire (`config-schema.ts` `CustomEndpointWireSchema`); the
  documented default is the transport's API, `max_tokens` (`max_output_tokens` on Responses), no
  reasoning. They go through step 5w like a catalog connection (`declared-wire.ts`). LiteLLM and
  OpenRouter/Poe models the catalog does not publish get the same default.
- **Dynamic subscriptions** (`gk@`, `ag@`, `dv@`) publish no wire; the account decides what they
  serve. Only `gk@` names a dialect, explicitly in its profile (Grok effort with learn-on-400).
  The Gemini dialect writes no `thinkingConfig` of its own: step 5w writes the wire's effort path,
  and a wire with none sends no reasoning field. Only the Antigravity handler keeps the model-name
  rule (`thinkingFromModelName`): `thinkingLevel` for `gemini-3` names, else `thinkingBudget`,
  capped below a Claude model's `max_tokens`.
  Nothing picks a dialect by model name any more; `dialect-manager.ts` serves local models only.
  One model quirk no wire field describes stays, keyed on the catalog VENDOR: a `minimax` model
  on any connection gets the MiniMax dialect for its temperature clamp (its reasoning fields are
  overwritten by step 5w). Dropping it with the name dialects was caught in test review.
- **The advisor** builds no request of its own for a routed panel member or collector: each runs
  through the chain startup built for it, so `ComposedHandler` step 5w shapes it from the
  connection's `wire` like any main request (`advisor.md`, "Panel routing and billing"). The
  advisor sends only an Anthropic-shaped `{model, system, messages, max_tokens: 2048, stream:
  false}` into that chain. The one hand-built request is a Claude member's call to the fixed
  `https://api.anthropic.com/v1/messages`: on an API-key arm it is shaped by the `anthropic`
  connection's wire when the catalog publishes one; on the Claude Code login arm it is the
  S0-measured body, with no wire shaping (`claudeAdvisorRequestInit`,
  `handlers/native-handler-advisor.ts`). There is no cold-catalog endpoint table any more.
- **Discovery** (`model-discovery.ts`) lists models from the registry base + `/models` for a
  catalog-routed provider (OpenCode moved Zen to `opencode.ai/inference/v1` on 2026-10-12);
  a user base-URL override keeps the definition's path.
- **Vision** with a connection reads the catalog's `inputModalities` / `supportsVision`; unknown
  sends the image the user attached. A non-empty `inputModalities` wins over `supportsVision`
  (`lookupModelAcceptsImages`), so one wrong list turns vision off: `kimi-k3.1-pro` published
  `["video"]` on generation `g-20261106161559322-fc9a35c1` with `supportsVision: true`, and every
  image to `kc@k3.1-pro` was removed. An absent list falls back to `supportsVision`.
- **A model that takes no images** gets `[image omitted: this model does not accept image input]`
  in place of each image part (`replaceUnsupportedParts`, `ComposedHandler.handle`), never a
  deletion: deleting emptied the user message that the chat-completions converter builds from a
  tool_result's images, and Kimi answered 400 "the message at position N with role 'user' must
  not be empty". The block runs on the converted messages, after `convertMessages` and before
  `buildPayload`, so it sees chat-completions `image_url` parts (the Responses wire too: its
  `input_image` is written later, in `CodexAPIFormat.buildPayload`) and Anthropic `image` parts,
  including those nested in a `tool_result`. The Gemini wire builds `parts`, which the block does
  not read; on 2026-11-07 its only non-vision connections were speech models.
  `composed-handler-vision-strip.test.ts` pins each wire.

## Verification on record

- 1770 mapped connections on generation `g-20261012101007285-7770c36e`: every one carries a wire,
  every known API has a base URL, the registry covers every claudish route binding.
- Intercepted end-to-end capture of 19 connections, each body exactly the wire's
  (`ai-docs/sessions/…/p3-capture.ts`, gitignored).
- Live `--probe` (2026-10-12): every funded hop answered — `oai@gpt-6-sol` on `/v1/responses`,
  `zengo@grok-4.7` on Responses, `kc@` on `api.kimi.ai`, `oc@` on `ollama.com/v1` with plain ids,
  `qtoken@` on the qwencloud host, `fireworks@qwen3.8-max` with `max_tokens`. Zen and Together
  answered 402 (account funds).
- `providers/no-name-rules.test.ts` scans every non-test source file (NUL-safe: `devin.ts` and
  `grok-effort-support.ts` contain NUL bytes) for the removed identifiers.

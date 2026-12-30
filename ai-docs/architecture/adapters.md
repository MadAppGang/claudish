> FormatConverter / ModelTranslator / ProviderTransport, stream-parser selection, and errors that ride an HTTP 200.
>
> Extracted from `CLAUDE.md` (v7.64.0). Indexed in [`README.md`](./README.md).

# Three-Layer Adapter Architecture (v5.14.0+)

The translation pipeline has three decoupled layers:

## Layer 1: FormatConverter — wire format translation
Translates between Claude API format and target model's wire format (messages, tools, payload).
Each converter declares its stream format via `getStreamFormat()`.
- **Interface**: `adapters/format-converter.ts`
- **Implementations**: OpenAIAdapter, AnthropicPassthroughAdapter, GeminiAdapter, CodexAdapter, OllamaCloudAdapter, LiteLLMAdapter
- **Message/tool conversion**: `handlers/shared/format/openai-messages.ts`, `openai-tools.ts`

## Layer 2: ModelTranslator — model dialect translation
Translates model-specific dialect differences (context windows, thinking→reasoning_effort, vision rules).
- **Interface**: `adapters/model-translator.ts`
- **Implementations**: GLMAdapter, GrokAdapter, MiniMaxAdapter, DeepSeekAdapter, QwenAdapter, CodexAdapter
- **Selection**: `AdapterManager` auto-selects based on model ID

**The local adapter (`LocalModelAdapter`) changes two things on its own account.** It sends the
client's `max_tokens` unchanged, small or large, and 8192 only when the request has none: raising a
small value let a 20-token request run to 8192. It also adds guidance to the system prompt, and a
line that names a tool is written only when the request carries that tool, because a model told
about an absent tool may call it. The subagent lines follow the name in the request, `Agent` or the
older `Task`; the line about files a `Glob` found needs `Glob` and `Read` both. Tests:
`local-adapter.test.ts`.

## Layer 3: ProviderTransport — HTTP transport
Handles auth, endpoints, headers, rate limiting. Optionally overrides stream format for aggregators.
- **Interface**: `providers/transport/types.ts`
- **Stream format override**: LiteLLM and OpenRouter implement `overrideStreamFormat()` → `"openai-sse"`

### A header that names the conversation is derived per call, never stored

`getHeaders(claudeRequest?)` receives the ORIGINAL inbound body Claude Code sent
(`handle()`'s `payload`, not the normalized `claudeRequest` clone, which adds
`tools: []`). ComposedHandler passes it at all three call sites: the main request,
the parameter-rejection retry and the 401 refresh retry. A header computed only on
the main path goes missing on the retry.

The value must be derived from the argument on every call. Handlers, and so
transports, are cached one per model, and `claudish serve` hosts several
conversations in one process. A value stored on the transport in
`transformPayload` and read back in `getHeaders` would let a retry, which runs
after an awaited fetch, carry another conversation's id.

The one derivation is `conversationKey()` (`providers/transport/conversation-key.ts`):
`claudish_` + sha256 of Claude Code's `session_id` from `metadata.user_id`, 32 hex.
Codex sends it as `prompt_cache_key`; OpenCode Zen sends it as `x-opencode-session`.

The ChatGPT Codex backend routes cache affinity on the `session-id` request header,
not on the body's `prompt_cache_key` (Codex CLI source: `codex-rs/core/src/client.rs`,
`responses_session_id`: "ChatGPT derives cache affinity from the Responses session-id
header"). On the OAuth path only (`auth.arm === "oauth"`, the discriminator billing
uses) claudish therefore also sends the conversation key as the `session-id` and
`thread-id` headers, derived per call in `getHeaders`. That header value equals the
body's `prompt_cache_key` unless the payload set that key explicitly, which
`transformPayload` keeps. The metered api-key path to api.openai.com sends its
artifact's headers unchanged, with neither header. A request with no Claude Code
session id falls back to the per-process key, so under `serve` all such conversations
share one `session-id` and one cache affinity, as they already shared the body key.
Measured before this: the `cx@` ledger read 27.6% of input from cache (3873 responses,
2026-11-28 to 12-01), while Codex CLI on the same accounts read 96.9% (472 turns). Codex CLI also echoes the server's `x-codex-turn-state` within a turn for
sticky routing; claudish does not send it.

OpenCode Zen Go began answering every request without that header with
`400 {"type":"MissingSessionID"}` (measured 2026-09-12; claudish's routing chain
then stepped silently to the next provider). `OpenCodeZenTransport` adds it on
both Zen tiers. The metered `opencode-zen` tier sends it too, on OpenCode's docs
sentence alone: it is NOT verified live, because no `OPENCODE_API_KEY` was
available.

The fallback key costs Zen more than it costs Codex. With no session id, the key is
one random value per process. For Codex that shares a cache hint; for Zen it is the
upstream's routing identity, so under `serve` every sessionless conversation shares
one `x-opencode-session`. OpenCode's error text calls a missing header a routing
inefficiency, so a shared value is not expected to fail, but it is less precise.

### Zen also needs a User-Agent, and its two routes proved it separately

`OpenCodeZenTransport` sends `User-Agent: claudish/<version>` beside the session
id. OpenCode's docs ask a client to identify itself "rather than a generic SDK or
HTTP-library name", and this relay enforces it: `providers/model-discovery.ts`
records that a UA-less discovery request to Zen Go answers `403 error code: 1010`,
Cloudflare's browser-integrity block, while the identical request carrying one
returns 200 with 26 models (measured 2026-08-18). The chat path sits behind the
same edge and went without a UA until 2026-09-15.

Read the two together, because the failure modes are unalike and each is mistaken
for a credential problem. A missing UA is a Cloudflare 403 at the edge, before the
relay sees the request. A missing session id is a 400 from the relay itself. Both
send a user to check a key that is fine.

Precedence is the same on both routes: the generated headers are written FIRST and
the provider definition's own `headers` merge over them, so an endpoint that pins
either value keeps it. Auth is applied last and nothing can displace it.

## Composition in ComposedHandler
```
ComposedHandler = FormatConverter (explicit adapter) + ModelTranslator (auto-selected) + ProviderTransport
```

**Stream parser selection** (3-tier priority):
```typescript
transport.overrideStreamFormat() ?? modelAdapter.getStreamFormat() ?? providerAdapter.getStreamFormat()
```

**Adding a new provider**: Add one entry to `BUILTIN_PROVIDERS` in `providers/provider-definitions.ts`. Its required `createHandler` field names the builder in `providers/provider-profiles.ts` (`lazyHandler(…)`) or says why none is built (`noHandler(reason, note)`); there is no second table to keep in step.
**Adding a new model**: Create a ModelTranslator adapter, register in `adapters/adapter-manager.ts`.
**Verifying wiring**: `claudish --probe <model>` shows the full adapter composition.

## Claude Code's identity never reaches a foreign model (`format/identity-filter.ts`)

Claude Code opens its system prompt with "You are Claude Code, Anthropic's official CLI for
Claude.", lists the Claude model family, names its own model and knowledge cutoff, and calls
itself "Claude Code" in reminders and tool descriptions. A foreign model reads all of it as a
statement about itself.

**Measured (2026-11-14).** A 15-hour `gemini-4-carbon` session over `ag@` sent that opening
line on every request. The old filter ran only in the Gemini, Codex and OpenAI-shaped
adapters, only on the system prompt, and missed the model-family and `/fast` lines. The
Anthropic-shaped adapters (Kimi, MiniMax, GLM, Z.AI, vertex-anthropic) ignore their filter
argument, so they sent the line unchanged. The filter also prepended "You are NOT Claude",
which itself puts Claude into the context. The Antigravity account behind that session was
disabled with `403 TOS_VIOLATION` partway through it. No log proves the identity text caused it.

**What runs now.** `ComposedHandler` step 2a, once per attempt, after hook stage A (the hooks
parse the ORIGINAL system text: plan path, skill list) and before `convertMessages`:

- `keepsClaudeIdentity` decides. A catalog vendor decides first: `anthropic` keeps the
  identity, any other vendor is scrubbed. With no catalog vendor, a native route or a Claude
  model id keeps it (`claude-*`, also the dotted cloud spellings `anthropic.claude-…` and
  `us.anthropic.claude-…`). The vendor outranks `native` because the handler's `native` flag
  is a NAME rule: a foreign model that only carries a `claude-…` name passes it.
- `scrubHarnessIdentity` rewrites ONLY text Claude Code injects: the system prompt; inline
  `role: "system"` messages (the skill list, agent list and MCP instructions, plus the tool
  definitions their `tool_addition` blocks carry); `<system-reminder>` and
  `<local-command-caveat>` spans in user messages; Claude Code's fixed wrapper sentences ("This
  is how Claude Code surfaces…", "Another Claude session sent a message:", "This came from
  another Claude session…"); tool descriptions and the `description` strings inside input
  schemas. Never user-typed text, assistant turns, tool results, tool names, schema keys or
  `enum` / `const` / `default` / `examples` values. A tool result can be file contents; a
  renamed one makes the next `Edit` quote text the file lacks.
- A wrapper sentence counts only as a WHOLE LINE in Claude Code's own wording, outside a fenced
  block. The same words inside a line the user typed ('replace the literal "Another Claude
  session sent a message:"'), or inside source the user pasted in a fence, are the user's text.
  The first cut matched them anywhere and rewrote the user's replacement target.
- An identity sentence ends at a full stop followed by whitespace, the end of the text, or a
  tag. Without the tag case, a sentence directly before `</system-reminder>` survived.
- Inside a schema, the value of `properties`, `patternProperties`, `$defs` and `definitions`
  maps a NAME to a schema. A parameter named `default` or `enum` is a name there, so its
  schema is scrubbed; only the keyword `default` / `enum` is data.
- Three kinds of text are told apart. A statement of who the reader is (identity sentences,
  three environment lines, `<claude_background_info>`) is REMOVED. Text that addresses the
  reader as "Claude" ("Claude uses it when…") becomes "the assistant", and the harness name
  "Claude Code" becomes "Agent CLI". A NAME of a real product, model, tool or file stays
  ("Claude Docs", "Claude API", "Anthropic SDK", `mcp__Claude_Browser__*`, `claude-opus-5-5`,
  `CLAUDE.md`, the `Claude-Session:` commit trailer): the model must still be able to use it.
- NO NAME IS RENAMED INSIDE CODE OR A LITERAL: a fenced block, an inline code span, or a
  double-quoted string on one line, read with its escapes (`literalRanges`). A fence is a real
  Markdown fence (`FENCE`): an opening LINE of three or more backticks or tildes, also inside a
  list item or a blockquote, closed by a line of at least as many of the SAME character, or
  open to the end of the text when no such line follows. The length match lets a
  four-backtick block hold a three-backtick example; the line start keeps `~~~` in a prose
  line from opening a block. A `<system-reminder>` tag or a wrapper line inside a fence or an
  inline code span of a user message is pasted source, not an injected span, and is not
  scrubbed at all (`codeRanges`).
- An injected span runs from an opening tag to the first closing tag that is OUTSIDE code
  (`scrubTagged`). A real reminder can carry a `CLAUDE.md` with a fenced example of a
  reminder; a matcher that stopped at the example's closing tag scrubbed half of the real
  reminder and renamed the example.
- Where an injected span ENDS is decided by counting tags (`closingTagAt`), not by fences.
  Opening and closing tags inside the span are paired, so a reminder nested in a reminder, or
  a fenced example of one, does not end the outer span early. Only inline code is skipped (a
  line that mentions one tag has no partner). Fences are not consulted for the end: a fence
  that opens inside a reminder and never closes (a memory file cut off in the middle of a
  block) would hide the real closing tag and the whole reminder would go out unscrubbed. An
  OPENING tag, in contrast, counts as pasted source inside any code, also after a fence that
  never closes. Limit: a fenced example that holds an opening tag and no closing tag (or the
  reverse) is not balanced, and the span then ends at the wrong tag.
- Inline code is a run of backticks closed by a run of the same length ON ONE LINE. Markdown
  lets inline code cross a line break; this does not, by decision: a stray backtick in prose
  would pair with one lines later and a real reminder between them would escape the scrub. A
  name inside inline code that spans lines is therefore renamed. Known limit.
- Cost, measured on synthetic 2 MB requests: 14 to 33 ms, also for one single 2 MB block
  holding 1500 reminders. A text with no "Claude" and no tag is skipped.
- EVERY PATTERN MUST BE LINEAR ON HOSTILE INPUT. Six patterns were not, and no review found
  one until a round asked for slow input; the last four came out of one audit that fed each
  pattern its own prefix, repeated, with nothing that lets the match finish. All six were the
  same mistake: after a prefix matches, the pattern scans to the end of the line or the text
  for something that never comes, and does so again for every prefix.

  | Pattern | Hostile input, under 200 KB | Before | Now |
  |---|---|---|---|
  | `[ \t]*\(claude…` | 100,000 spaces | 2 s | one optional space |
  | inline code as a regex | 25,000 backticks, no closing run | 2 to 3 s | `inlineCodeRanges`, a scanner |
  | closed-fence pattern | 30,000 fences that never close | 490 ms | removed; tags are counted |
  | double-quoted string as a regex | 60,000 `\"`, no closing quote | 1.1 s | `stringRanges`, a scanner |
  | `<claude_background_info>[\s\S]*?` | 8,000 opening tags, no close | 500 ms | `removeBackgroundInfo`, a plain search |
  | sentence scan `[^\n]*?\.` | "Assistant knowledge cutoff is" x 7,000, no full stop | 440 ms | bounded, `{0,300}` |

  After the audit, 26 hostile shapes under 200 KB take 0.3 to 69 ms, and the slowest (a line
  of `> ` markers) grows in a straight line with size. Rules for the next edit: no pattern
  starts with an unbounded run; a lazy scan after a literal prefix carries a length bound; a
  paired delimiter is found by a scanner or a plain search, never by a regex with a
  backreference. `identity-filter.test.ts` holds time bounds on these inputs.
- Measured on the captured request (3.4 MB, 24 tools): mentions of Claude, Anthropic or a Claude
  model name went from 15 to 0 in the system prompt, 150 to 19 in tool descriptions, 52 to 9 in
  input schemas, 87 to 48 in inline system messages. Every survivor is a product, tool name or
  URL. The scrub took 10.5 ms.
- The system prompt opens with a header from `identityHeadFor` (`antigravity` gets the identity
  block Google's own client sends, below; every other provider a neutral line) — but ONLY when an
  identity opener was actually there to replace. A hook that set a short system note, or an empty
  prompt, gets no synthesized header: there is no "you are Claude" to counter. `IDENTITY_OPENER`
  is the anchor. This matters because the raw `providerRequest` hook snapshots `claudeRequest`
  after step 2a, so a header added from nothing would surface in every hook that reads `system`.
- `scrubHarnessIdentity` keeps the SHAPE of `system` (an array stays an array, with its
  `cache_control` blocks; a block scrubbed to empty is dropped; the header is its own block).
  In `ComposedHandler` that is not reachable today: `transformOpenAIToClaude` (step 1) already
  joins a `system` array into one string, so `cache_control` breakpoints on the system prompt
  are gone before step 2a on every route. That flattening is older than the scrub and is a
  separate question; the scrub must not be the second place that loses them.
- ONE OWNER. Step 2a decides, and no adapter filters identity. `convertMessages` is called with
  no filter, and `GeminiAPIFormat` and `CodexAPIFormat` no longer call `filterIdentity` in
  `buildPayload`. An adapter cannot know the route: both ran unconditionally, so a real Claude
  model on `ag@` (Antigravity serves them) or on a Responses endpoint lost its identity after
  step 2a had decided to keep it. Do not put a filter back into an adapter. `filterIdentity`
  stays for `subscription-devin-probe.ts`; it adds a header only when the text holds an
  identity opener.

**Antigravity's own header.** Copied from the `agy` 1.5.9 binary, the default non-autonomous
branch of its `antigravity_identity` template. Google links that template with
`LINT.IfChange(antigravity_identity)` … `LINT.ThenChange(…/prediction_service/config/abuse.pi:antigravity_identity)`,
so its abuse configuration is maintained together with this exact text. The template's third
line ("User requests are enclosed within <USER_REQUEST> tags") is not sent, because claudish
does not wrap user turns in those tags.

## Tool names are renamed to the provider's own on `antigravity` (`format/tool-name-alias.ts`)

A sibling of the identity scrub, same goal of not looking foreign, but reversible and much
narrower. `ComposedHandler` step 2b, right after the identity scrub.

- `aliasToolsForProvider(req, provider)` renames the Claude Code built-ins that have a true agy
  equivalent — `Bash`→`run_command`, `Read`→`read_file`, `Write`→`write_file`,
  `Edit`→`edit_file`, `AskUserQuestion`→`ask_question`, `WebSearch`→`search_web`,
  `SendMessage`→`send_message` — in the
  tool definitions, in a forced `tool_choice`, and in assistant-history `tool_use` blocks. The
  table is `antigravity`-only; every other provider gets the request back unchanged. The names
  are the `functionDeclarations` the `agy` CLI 1.5.9 sends, recorded through a proxy on
  2026-11-15 (17 tools; the list is in `providers/antigravity.md`). `Grep`→`grep_search`,
  `Glob`→`find_by_name` and `LS`→`list_dir` stay for a Claude Code that declares those tools:
  the names are in the binary but not in the CLI's recorded tool set.
- The alias is built PER REQUEST and returns `forward` and `restore` for the pairs that request
  applied. A pair is skipped when the request already declares a tool under the native name (a
  custom or MCP `run_command`): the rename would declare one name twice, and a table-wide
  restore would turn that tool's calls into `Bash` calls. Never restore from the whole table.
- The inbound half is mandatory: a name sent out must come back, or Claude Code gets a
  `tool_use` for a tool it never declared and the turn dies. The handler passes this request's
  `restore` to the `gemini-sse` parser as `mapToolName`. The parser gives the restored name to
  the streamed block and the tool-count observer, and the WIRE name to `onToolCall`:
  `GeminiAPIFormat.toolCallMap` names the next request's `functionResponse` from that store,
  and the next request's `functionCall` is renamed to the wire name again on the way out. A
  restored name in the store made the call and its result disagree (`run_command` / `Bash`).
- The pairs a request applies follow the tools it declares, so ONE call can carry a different
  name on a later request (a custom `run_command` appears: `Bash` is no longer renamed).
  `GeminiAPIFormat.convertAssistantParts` therefore refreshes a stored name to the name the
  `tool_use` block carries on the current request, and keeps the stored thought signature. A
  store that only adds, and never refreshes, sends `functionCall: Bash` beside
  `functionResponse: run_command`.
- Hook stage B runs after the rename, and a hook names a tool as it saw it in stage A (`Bash`).
  `applyToolDescriptions` therefore takes the request's `forward` and looks the tool up under
  its wire name; the journal still records the name the hook asked for. Without it every
  description action on a renamed tool ended `invalid: unknown_tool`. A raw `providerRequest`
  hook sees the wire names.
- The binary is not the reference, the wire is. The binary carries `write_to_file`, `view_file`
  and `read_file` as strings; the CLI sends `write_file` and `read_file`. Until 14.25.1 the table
  had `write_to_file` and left `Read` alone, both read from the binary.

**Arguments and description, on seven tools.** `run_command`, `read_file`, `write_file`,
`edit_file`, `search_web`, `ask_question` and `send_message` are the renamed tools whose
arguments translate both ways. They carry the argument names `agy` 1.5.9 declares (recorded
2026-11-17: `CommandLine`, `toolSummary`, `IsDaemon`, `Path`, `Content`, `Target`, `Replacement`,
`Recipient`, `Message`, a read's range as `StartLine` and `EndLine` in place of `offset` and
`limit`, a question's options as strings) in the schema and in the history's `tool_use` inputs.
`restoreArguments` undoes it on a returned call, through the Gemini parser's `mapToolArguments`;
a call that reached Claude Code with `CommandLine` would fail `Bash`'s schema. It also drops what
Claude Code's tool does not take (`WaitMsBeforeAsync`, `ByteOffset`, `Overwrite`,
`ArtifactMetadata`, `domain`), adds `replace_all: true` to an `edit_file` call that does not
state it, and leaves untranslated, so that Claude Code's tool refuses it, a `write_file` that
appends, a `write_file` without `Overwrite: true` on a file that exists, and a `read_file` at a
byte offset.

The seven also get `agy`'s description. That description is the mark the envelope builder reads:
a declaration under an `agy` name that carries it is Claude Code's own tool, and is replaced by
`agy`'s whole declaration (`providers/antigravity.md` § "The system prompt and the tool
declarations"). `Agent` and `Workflow` are not renamed: `invoke_subagent` and `run_workflow` take
arguments those tools cannot be given, and `agy`'s declarations of them are sent with nothing
behind them. Every other tool keeps its schema and its description. Tests: `tool-name-alias.test.ts` (round trip, `tool_choice`, a
request that already declares a native name, the call and result names through the Gemini
adapter, stage B through `forward`), `gemini-sse-tool-alias.test.ts` (inbound restore and the
wire name in the history store), `composed-handler-tool-alias.test.ts` (outbound end to end,
and a tool call through the handler: it fails when the handler does not pass `restore`).

**Not covered.** `subscription-devin-probe.ts` replays a captured request through
`filterIdentity` only, so its tool descriptions and reminders are not scrubbed. An inline system message's
`tool_addition` blocks (tool definitions added mid-session) carry no text, so step 2c below
does not move them, and it removes the message that carried them, so a raw `providerRequest`
hook no longer sees them (hook stage A still does). The `not sent:` log line (step 2e below)
counts them.

**Inline system messages (step 2c, `format/inline-system.ts`).** Claude Code sends
`role: "system"` messages INSIDE `messages`: the skill list, the agent list and MCP server
instructions near the start, and a background-task notification wherever the task ended. A
captured request (2026-11-14) has one directly after a `tool_result`. The Gemini, Chat
Completions and Responses converters convert only `user` and `assistant` messages. Measured
on all three: neither inline text reached the wire body. On the 15-hour `gemini-4-carbon`
session the model never saw a background-task notification (3 of 3), and the scrub of inline
system messages had no effect on those routes.

`ComposedHandler` step 2c gives each one to the model as a TEXT BLOCK IN A USER MESSAGE. Where
it goes depends ONLY on the messages before it:

- while a TOOL ROUND IS OPEN (an assistant message called tools and not every call has its
  `tool_result` yet), the text waits and is appended to the user message that carries the
  round's last result;
- otherwise, after a user message, it is appended to that message;
- otherwise it becomes a user message of its own, which the user's next turn then joins (some
  wire formats require user and assistant turns to alternate).

**Every other role, too.** On a wire that is converted, a message of any role other than `user` and
`assistant` (`developer`) takes the same way, by the same placement rules. It goes in whole: text,
images, documents and unknown blocks, which step 2e then treats like those of any user message.
It gets no `<system-reminder>` tags, because it is not Claude Code's own notice. On an
Anthropic-shaped wire (`unknown: "keep"` in the policy table below) only `system` moves, and the
provider answers for any other role. Of a `system` message only the text moves, on every wire;
its other blocks are counted in the log line.

Text Claude Code did not wrap gets `<system-reminder>` tags. Step 2c runs after step 2a, so the
text is already scrubbed. Two rules here were each learned from a review round, and both must
hold:

- NEVER INSIDE AN OPEN TOOL ROUND. With parallel tool calls Claude Code can send
  `tool_result a`, a notification, `tool_result b`, or a notification before the first result.
  Text there ends the tool round on the wire: `convertMessagesToOpenAI` then reports the
  remaining calls as "No tool result was provided" and demotes the real results to user text
  (measured on Chat Completions, Responses, Devin, LiteLLM, OpenRouter and the local adapter).
- NEVER BY LOOKING AHEAD. A notification is often the last message of one request and has a
  user message after it on the next. A rule that reads the following message moves the text
  between those two requests, so the wire form of an already-sent message changes.

Known limits of the placement, each seen only in hand-written input, not in a request
Claude Code sends: a request that ENDS while tool calls have no result yet gets the held text
at its end, inside the open round (Claude Code calls the model after the tools finish); a
`tool_result` that answers no call, directly after a created user message, is put before the
notice by the OpenAI converter; and a user message whose content is a string becomes a block
array when a notice joins it, with the same text.

Do NOT move this text into the system prompt, which the first cut did. A notification says
something happened now; in the system prompt it loses its position. And the system prompt is
the first part of every request, so each notification would change the text in front of the
whole conversation and the provider's prefix cache would miss on every one. A block at the
notification's own position changes only the tail. `AnthropicAPIFormat.buildPayload` still
hoists into `system` for a caller without the handler; through the handler nothing is left
for it to hoist.

Tests: `inline-system.test.ts` (each placement, the unchanged prefix) and
`composed-handler-inline-system.test.ts` (the wire body on Chat Completions, Gemini, Responses
and an Anthropic-shaped route; the first three fail without step 2c).

**Tool references (step 2d, `format/tool-reference-text.ts`).** Claude Code loads a deferred
tool through `ToolSearch`. The tool result holds a pointer and no text:
`[{"type":"tool_reference","tool_name":"WebFetch"}]`. The Anthropic API replaces the pointer
with the tool's definition; no converter here carried it. The Gemini converter sent the string
`"OK"`, the Anthropic-shaped one an empty text (it removes the item for every host), Chat
Completions and Ollama Cloud the item's JSON. The model could not tell a loaded tool from an
empty search.

Step 2d replaces each pointer with one text item: `Loaded: <name>. It is in your tool list
now.` The definition needs no place in the result, because Claude Code declares the tool in
`tools` on the next request. It runs for every request, the `keepsClaudeIdentity` ones
included: a Claude model behind a gateway or `antigravity` is on the same converters. A pointer
with no name is removed. The step reads user messages only and returns the same array when
nothing changes.

The sentence must name the tool as the body declares it, or the model calls a name the
provider never got. The step does not guess that name. It asks the converter:
`declaredToolNames(names)` on `BaseAPIFormat` takes the request's tools in declaration order
and answers, for each, the name it is declared under, or null when the converter declares none.

- The step runs after step 2b and gives the converter the aliased names (`read_file` on
  `antigravity`).
- The default answer repeats what `encodeToolNames` does on the built payload (64 characters
  on the OpenAI-shaped wires): the tools claim their encoded names in declaration order, in
  one binding. `mcp__plugin_browser-use_browser-use__retry_with_browser_use_agent` becomes the
  hashed form in the sentence too, and when an earlier tool already has that form, the same
  salted form the payload gets.
- `GeminiAPIFormat` answers `sanitizeToolNameForGemini`, the rule `convertToolsToGemini`
  declares by: it cuts the same name at 64 characters and drops a tool with no usable name.
- `OllamaAPIFormat` uses the default. Its parser is handed no decode map, so no name is encoded and the
  sentence, the declaration and the call the model sends back all hold Claude Code's own name.
- A converter with a tool-count cap (`getMaxToolCount`, 128 on OpenAI Chat Completions) sends
  only the first tools; the step asks for those only.

For a tool with no declared name, one past the cap, or one the request does not declare at
all, the sentence is `Not loaded: <name>. It is not in your tool list.` A new converter with
its own name rules must override `declaredToolNames`, or the sentence names the default form.

**Two wires keep the pointer.** Anthropic's own server expands a `tool_reference`, and a tool
sent with `defer_loading` is shown to the model only through it. So on the Claude API
(`anthropic`) and on Claude through Vertex, step 2d leaves a pointer to a declared tool as it
came, and `AnthropicAPIFormat` does not strip it. The converter answers this with
`expandsToolReferences()`: by provider name, never by model name, so another provider that serves
a Claude model on the same message shape still gets the sentence. `vertex` is passed only for the
`anthropic` publisher, and no custom endpoint can take either name. Both places must agree: with
only one of them the pointer is still lost.

Measured on the Claude API (30 December 2026, one request through `claudish serve` to
`claude-haiku-5-5`): with `WebFetch` sent as `defer_loading` and named only by the pointer, the
answer was 200 and listed the two invented property names of its schema. Claude on Vertex is
proven by the request body alone; no request was sent there.

A pointer to a tool the request does not declare still becomes the `Not loaded` sentence, because
Anthropic answers 400 to an undeclared pointer. Anthropic documents a result that holds pointers
only, and a refused mix would fail every later turn of the conversation. So when a result keeps at
least one pointer, its sentences become text blocks of the same user message, after the last
`tool_result`. When it keeps none, the sentence stays in the result. Text that Claude Code itself
put beside a pointer is not moved.

The Claude subscription is not affected: the native handler forwards the request.

Tests: `tool-reference-text.test.ts` (the rules) and `composed-handler-tool-reference.test.ts`
(the body sent through `GeminiAPIFormat` and through the Chat Completions converter, the alias
name, a long name on the OpenAI and the Gemini converter, a name collision, a tool past the cap,
Ollama Cloud). Without step 2d its Gemini cases read `"OK"` and its Chat Completions case the item's
JSON, and the Gemini and Anthropic-shaped rows of the wire-fidelity test fail.
`serve-tool-reference.test.ts` captures the request of a `claudish serve` slot on the Claude API.

**Content the wire has no type for (step 2e, `format/claude-content.ts`).** Every converter handles
a closed list of block types. What was outside it vanished with no log line (an unknown block in a
message), was sent as JSON (in a Chat Completions tool result, base64 included) or became `"OK"`
(in a Gemini tool result). Step 2e applies one rule to it, before conversion:

- Empty text is removed on every wire, the Anthropic-shaped ones included, and so is a message
  left with nothing. Two user messages can then stand side by side; they are not joined.
- An unknown block becomes its readable text (its `text`, or the text in its `content`). One with no
  text is removed and counted. It is never written as JSON. A `search_result` opens with its title and
  its source, each on a line of its own, so the model can still cite the page.
- An image the wire cannot express becomes a note: `[image omitted: this connection takes an image only
  as data]`, at the top level and inside a tool result. It stands for an image by URL and for one by
  file id. Gemini's `inlineData` holds bytes only, and claudish does not download a URL from a prompt.
- One `image` or `document` object given alone as a tool result's content is read as a list of one
  (`resultContentOf`, also in the converters and in code mode). Any other object is sent as its JSON.
- A last message left with nothing gets `[The message sent here has no content this model can read.]`
  where the request would otherwise be empty or end on an assistant message, which asks the model to
  continue it. Not when the client's own list ends on an assistant message.
- A tool result is never removed, because its call needs an answer. When all its content was lost it
  reads `[tool result omitted: its content has no readable text]`. One that was empty from the start
  (`undefined`, `[]`, or only empty text) stays empty: no `content` field on an Anthropic-shaped wire,
  `"OK"` from the Gemini converter, `""` elsewhere. A string `""` is sent as it is on every wire.

What a wire can carry is a constant answer of its converter, `claudeContentPolicy()` on
`BaseAPIFormat`. The base answers for Chat Completions. A new converter that overrides
`convertMessages` must override it too.

| Wire | Unknown role and block | Image | Earlier thinking |
|---|---|---|---|
| Anthropic-shaped | kept as they came | any source | sent |
| Chat Completions (the default) | text | any source | only beside text or a tool call |
| Gemini, `ag@` | text | base64 only | not carried |
| Responses | text | any source | not carried |
| Devin | text | any source here; the vision check writes its note | not carried |
| Ollama Cloud | text | none: the same note as `mlx` | not carried |
| `mlx` (the local adapter's simple mode) | text | none: a note, `[image omitted: this model does not accept image input]`, the vision check's own string | not carried |

`LocalModelAdapter` answers the `mlx` row itself, because it writes plain strings for `mlx` only. For
every other local provider it gives the default answer.

**PDFs and other documents (step 2e).** Claude Code sends a PDF as a base64 `document` block: a file the
user attached, or what `Read` returned. The Chat, Responses and Devin converters wrote one in a tool
result as JSON text, base64 included, and dropped one at the top level. Gemini dropped both and answered
`"OK"` for a result that held only a PDF. Now:

| Document | What goes out |
|---|---|
| Any, on an Anthropic-shaped wire | the block as it came; the vision check still replaces it on a model with no image input |
| Source is text | its text |
| Source is `content` (a string or a list of blocks) | its text; an image in it follows the image rule; the note below when it holds neither |
| Base64 PDF, and the connection takes files | a file: Responses `input_file` (`filename` is the block's `title`, else `document.pdf`), Gemini `inlineData` |
| Everything else (another base64 type, a URL, a file id) | `[document omitted: this model does not accept document input]`, with no title and no URL |

"The connection takes files" (`ComposedHandler.acceptsFiles`) needs all of these: a catalog connection
with a known wire, whose API is `responses` or `gemini`; not a custom endpoint's declared wire; not
`antigravity`, because no request recorded from `agy` holds a file part; and `file` in the model's
`inputModalities` (`lookupModelAcceptsFiles`). A missing list is a no: an upstream that takes no file
refuses the whole request. So the note is the common case today, and it goes away by itself when the
catalog lists `file` for a model.

The catalog is asked only for a request that holds a PDF, and once per request.

*Measured:* on 30 December 2026 one live request to `google@gemini-helium` sent a PDF as `inlineData`,
byte for byte. The answer was 200, and the model read the invented word in the PDF. The Responses
`input_file` form is not measured: the catalog of that day lists `file` for no Codex subscription model
and for no model on OpenAI's direct API, so those get the note.

*Stated limit:* `vertex@gemini-*` has no catalog connection, so it always gets the note, although its wire
has a type for a file.

*Carrying the file.* The Chat converter makes a neutral `{type: "file"}` part, which only
`CodexAPIFormat` turns into `input_file`. A result's PDF follows in the user message where its images go,
and a result with no text of its own says `[document returned; see following message]`. Gemini puts it
beside the function response, as an image, and a result with no text reads `"OK"` there, as for an image.
Step 2f runs after the note is written, so a failed result with only a PDF reads
`[Tool error] [document omitted: …]`, or `[Tool error] The call failed and returned no text.` with the file
after it. Pairing moves the block with its result.

*Code mode* never sends a file. A PDF the connection would take is still in `claudeRequest` there, so
`toolResultText` and `InputBuilder.user` write the note when they render it.

*The debug log* line `Last user message` holds the client's own last user message as it was before
step 2c: its text blocks, and every other block as its type only (`{"type":"document"}`,
`{"type":"tool_result"}`). It is not built from the converted messages, where the text of a document,
the title and URL of a search result and a tool result are plain text like the user's own.

*Why on the Claude request.* Code mode builds its Responses `input` from `claudeRequest.messages` and
never reads the converted messages, so a rule in the converters would not reach it. It also keeps
code mode's own bookkeeping sound: a turn record is found by a hash of the user message before it,
and a suspended script by the results in the last message. The request that stores and the request
that looks up both pass 2c and 2e first, so both see the same text. `turnAnchorFor` leaves empty
text blocks out for the same reason: the stream that stores a record can have opened one, and the
next request's history has none.

*Order.* 2a and 2a' (scrubs) and 2b (tool aliases) come first and do not depend on this step. 2c runs
before 2e, so another role's blocks get the same rules. 2d runs before 2e, so a `tool_reference` is
already a sentence, or stays as it is on the two wires that expand it. Conversion follows (3), then the vision check, which
replaces the images a converter carried when the model takes none. `--model-params` (5a) works on the
built payload and is not affected. Code mode reads the result at 5r (resume) and 5d (input).

*The log line (step 5e).* One line per request, types and counts only, never content or a URL:
`[ComposedHandler] not sent: thinking x2, something_new x1`. It holds the blocks 2c could not place,
those 2e removed, and the thinking the wire does not carry. Notes are not counted; the model reads
them. It is written after 5d because a code-mode turn record replays reasoning: code mode counts a
thinking block only in a message with no record, or whose record lost its encrypted reasoning because
another origin made it (`input-builder.ts`). A request that 5r answers from a script writes no line,
because nothing is sent. The counts belong to the request and never to the adapter: one adapter
serves overlapping requests.

Tests: `composed-handler-wire-fidelity.test.ts` (every wire, and the final `ag@` envelope) and
`composed-handler-code-mode-content.test.ts` (one code-mode request, a turn record found again, a
script that resumes, the thinking count).

**Failed tool results (step 2f, `format/tool-pairs.ts`).** Only Claude's own message shape has a
flag for a failed tool result (`is_error`). On every other wire the model got the text alone, so a
failed call without words of failure read like a good one, and Gemini answered `"OK"` for a failed
call with no text. Step 2f puts the failure into the text the converter reads:

- `[Tool error] ` goes before the first text of the result, one time.
- A failed result with no text (empty, blank, or only an image or a file) gets
  `[Tool error] The call failed and returned no text.` An image or a file travels as it does for a
  good result.
- An Anthropic-shaped wire (`unknown: "keep"`) keeps the flag and gets no prefix.
- On `ag@`, a failed `run_command` result that starts with Claude Code's `Exit code N` line leaves in
  `agy`'s recorded wording, without the prefix (`providers/antigravity-content.ts`). Every other failed
  result keeps it. The sign of failure is the result's own `is_error`, never the text: a good command can
  print `[Tool error] Exit code 7` from a log. The Gemini converter writes it as `failed` on the function
  response, for this transport only, and `agyContents` removes it, so the envelope never holds it. It is a
  plain field because the raw hooks clone the messages, and a clone loses a symbol or an object's identity.

*Order.* After 2e, so the note that stands for lost content is marked too, and an image the wire
cannot express is already a note. Conversion (3) follows, then the vision check, which works on the
converted messages: an image it replaces leaves the prefix in place.

*The result is only the argument of `convertMessages`, never `claudeRequest`.* Code mode reads
`claudeRequest` at 5r and 5d and states a failure in its own way: a nested call rejects, and its
text says `rejected` or `Error: `. It also recognizes the result Claude Code writes after a session
ended by how that text starts (`isSessionEndedResult`, `code-mode/tool-results.ts`), and hashes the
results to find a script's stored output. A prefix there would hide the first and change the second.
Only code mode's result that answers no call had no sign of failure; `InputBuilder.orphan` adds the
same prefix: `[Tool Result]: [Tool error] <text>`.

Tests: `composed-handler-wire-fidelity.test.ts` (text, no text, an image only and lost content on
every wire, and the final `ag@` envelope) and `composed-handler-code-mode-content.test.ts` (a result
that answers no call, and a session-ended result that is still recognized).

**Calls and their results (step 2f, same file).** Claude Code can send a result later than the turn
after its call, split one round's results over several messages, or send none. The converting wires
want every call answered in the turn right after it. Each converter repaired what it could see: Chat
wrote a stand-in for a call and then lost its late result, and Gemini sent the calls of two turns
with all their responses after the second, and dropped a result without a call. Step 2f now puts the
messages in order once, before any converter reads them:

| Case | What the converter reads |
|---|---|
| A result later than the next message, or a round split over several | All results in the user turn right after the call, in call order. Text and images around them stay where they were |
| No result in the request | A stand-in result: `[No tool result was provided for this \`<name>\` call — it was interrupted, cancelled, or dropped from the conversation history.]` |
| The call is in the last message | No stand-in |
| No user turn after the call | One is inserted |
| A result whose call is not in this request (compacted history), or that comes before its call | User text `[Tool Result]: <text>` at its position; its images and files follow as their own blocks |
| A second result for the same call | The first answers the call; the later one is that user text |
| A user turn that held only moved results | Removed beside another user turn. Otherwise it reads `[The tool result sent here is shown after its call.]`: without it two assistant messages would meet, or the request would end on one |

A call id can repeat (`call_0` in every round), so a result belongs to the nearest call before it with
its id. "In this request" is meant literally: an id that a reused Gemini adapter still holds in
`toolCallMap` does not make a response without a call sendable. The failure prefix applies in every row.

A turn stopped with Esc is not a missing result in the captured transcripts (Claude Code 2.1.290):
each has a result with `is_error: true` ("The user doesn't want to proceed with this tool use…") and
`[Request interrupted by user for tool use]` as text in the next user message. The stand-in covers a
history that lost the result; the interrupt text then follows it.

`normalizeMessageSequence` and `alignToolRound` (Chat) and `alignResponsesToCalls` (Gemini) stay for
callers that use a converter directly; through the handler they find nothing to repair. Code mode
pairs from `claudeRequest` itself (`code-mode/input-builder.ts`) and is unchanged; an Anthropic-shaped
wire gets the messages as they came. Whether Gemini really refuses unequal counts was not measured.

Tests: `composed-handler-wire-fidelity.test.ts` ("tool results and their calls on every converted
wire", and a late result and a stand-in in the final `ag@` envelope) and
`composed-handler-code-mode-content.test.ts` (a split round).

**One test over every wire format (`composed-handler-wire-fidelity.test.ts`).** One request with
every piece Claude Code sends, each with its own marker, goes through the handler once per
format the code builds (Chat Completions through `DefaultAPIFormat`, `OpenAIAPIFormat`,
`OpenRouterAPIFormat`, `LiteLLMAPIFormat` and `LocalModelAdapter`; the local adapter's `mlx`
simple mode; Gemini; Responses; Anthropic-shaped; Devin; Ollama Cloud). Each format's row lists
the pieces it cannot carry, with the reason; a marker missing without a reason fails, and so does
a listed limit that stops being true, so a converter change that starts carrying a piece updates
the row on purpose. The tests also check, per format, what an unknown role (`developer`), an unknown
block type and empty text do (steps 2c and 2e above).

Gemini pairs a model turn's function calls with the function responses of the ONE user turn
after it. Claude Code splits a parallel round's results across two user messages when a
notification arrives between them. Step 2f joins them; `GeminiAPIFormat.convertMessages` also merges
a user content into a directly preceding one (`gemini-api-format-tool-round.test.ts`). Gemini's
published error for the split form is "the number of function response parts is equal to the
number of function call parts of the function call turn"; it was not measured live.

A `functionResponse` names only the function, so the n-th response belongs to the n-th call.
Two `Read` calls whose results arrive B first would each get the other's file. The converter
therefore remembers the Claude call id behind each part (`callIdOf`, a `WeakMap`, because the
parts themselves carry no id) and puts a user turn's responses in the order of the calls before
it; each response keeps the image parts its tool result carried, and the turn's other parts
follow. Step 2f already sends them in that order. Ollama Cloud's results hold the
tool's name and no id, so there too only that order says which of two calls of one tool a result answers.

**Ollama Cloud's native wire (`OllamaAPIFormat`, `/api/chat`).** It always sends the request's
tools, and it serves `oc@` in one state only: a readable catalog whose route registry has no
`ollama/cloud` profile. With that profile the request goes to the OpenAI-compatible `/v1` endpoint
through the wire handler, and with no catalog it is refused.

- `tools` holds the same function definitions as Chat Completions. An assistant message holds
  `tool_calls: [{function: {name, arguments}}]` with `arguments` as an object, and a result is
  `{role: "tool", tool_name, content}`. `tool_name` comes from the nearest call before it with the
  result's id. A result with no call is user text, `[Tool Result]: …`.
- `content` is always a string. A result's text items are joined with a line break. The converter writes
  an image or a document it is given directly as the note of that type, never as JSON.
- `max_tokens` goes out as `options.num_predict`, and `temperature`, `top_p` and the stop sequences as
  `options.temperature`, `options.top_p` and `options.stop`. A request without them sends none.
- The API documents no `tool_choice`, so a forced call is not sent.

Measured on the cloud host on 2026-12-30: one request to `https://ollama.com/api/chat` with
`mimo-v2.6-flash`, one tool and a finished tool call answered 200, and the answer held the invented
value from the tool result. *Not measured there:* an error inside a stream.

The local adapter's `mlx` mode is text only too, and labels both sides: `[Tool Call: Read #1]: {…}`
and `[Tool Result: Read #1]: …`. Calls are numbered per tool name from the start of the history, in
call order, so a later turn never changes a number already sent. A call id used again in a later
round gets a new number, and a result takes the number of the nearest call before it with its id. A
result with no call in the history stays `[Tool Result]: …`. The failure prefix of step 2f stands
after the label, and an image-only failure reads
`[Tool error] [image omitted: this model does not accept image input]`.

Pinned as limits in the test, not decided here: `cache_control` on the system prompt is gone
on every wire (step 1, above); a `tool_addition` block reaches no wire (step 2c moves only the text
of a system message; the log line counts it); the error flag of an `is_error` result exists
only on the Anthropic-shaped wire (every other wire says it in the text, step 2f above).

Tests: `identity-filter.test.ts` (the rules on a captured prompt, the reader rename and the names
it keeps, idempotency, what is never touched, the inputs of both review rounds) and
`composed-handler-identity.test.ts` (the wire body for a gateway and for `antigravity`, which
fail without step 2a; a real Claude model, a control that must stay unchanged; both outcomes on
the real Gemini and Responses adapters).

**Controls per wire.** `BaseAPIFormat.controlPointers()` says where a wire holds each control. The
handler uses the same table to recover a refused control and to log an unsent one.

| Wire | `top_p` | `stop_sequences` | `tool_choice` |
|---|---|---|---|
| Chat Completions, local included | `top_p` | `stop` | `tool_choice` |
| Responses | `top_p` | no field | `tool_choice` |
| Anthropic-shaped | `top_p` | `stop_sequences` | `tool_choice` |
| Gemini | `generationConfig.topP` | `generationConfig.stopSequences` | `toolConfig` |
| `ag@` | withheld | withheld | `toolConfig` |
| Ollama Cloud | `options.top_p` | `options.stop` | no field |
| Devin | no field | no field | no field |

`ag@` gets neither sampling control because the Antigravity CLI's recorded requests hold neither.
`GeminiAPIFormat` withholds them: the envelope removes only `temperature`, so a field added before it
would go through. An empty string is not a stop sequence: Chat Completions (local included), Gemini
and Ollama Cloud leave it out. The Anthropic-shaped wire sends the list as it came.

A control the request holds and the wire has no place for is named in one debug-log line, never with
its value: `controls this wire does not take: top_p, stop_sequences`. A refused control:
`wire.md` § Refused fields.

## Antigravity refuses two passages of Claude Code's system prompt (`format/provider-refused-text.ts`)

`ComposedHandler` step 2a', between the identity scrub and the tool-name alias.

**Measured 2026-11-15**, claudish 14.24.0 and `agy` 1.5.9 on one Antigravity Pro account, model
`gemini-4-argon-medium`, through a recording proxy. Every main request from claudish answered
`429 RESOURCE_EXHAUSTED` ("Resource has been exhausted (e.g. check quota).") with no reason and
no retry delay, while the account's quota report said 99.5% remaining and `agy` answered 200 in
the same minutes. One recorded claudish request was then replayed 24 times with one change each:

| Change to the claudish request | Status |
|---|---|
| none | 429 |
| `enabled_credit_types` removed | 429 |
| agy's envelope and headers | 429 |
| agy's `generationConfig` | 429 |
| agy's tool declarations | 429 |
| agy's system instruction | 200 |
| `role: "user"` on the system instruction | 429 |
| agy's system text, then claudish's after it | 429 |
| the security paragraph alone as the system text | 429 |
| the full system text without that paragraph | 200 |
| `Dual-use security tools require clear authorization context: …` | 200 |
| `Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context.` | 429 |

The server refuses a request whose system instruction holds the parenthetical
`(C2 frameworks, credential testing, exploit development)`. That text is in Claude Code's
security paragraph ("IMPORTANT: Assist with authorized security testing …"), which every main
request carries. A side request with another system prompt answered 200, which is why the
refusal first read as a tool or size limit. The old account accepted the same paragraph for
about 14.5 hours on 2026-11-13, so the refusal is newer than that or specific to an account;
nothing measured separates the two. The Gemini API route (`g@`) accepts the paragraph.

**A second passage, measured the same day.** With the paragraph removed, a single-shot run
answered 200 and an INTERACTIVE session still answered 429 on every main request. Claude Code
adds text to an interactive session that a single-shot run does not carry, so a live check of
this step must be an interactive session. The interactive system prompt had five passages the
single-shot one lacked. A recorded request that answered 200 was replayed with each one alone as
the system text:

| System text | Status |
|---|---|
| the `<pasted_content>` line of the harness list | 429 |
| the privacy paragraph ("You must treat information you learn about the user …") | 200 |
| the `! <command>` line | 200 |
| the `mcp__easel__chart` line | 200 |
| the artifact edit-and-publish paragraph | 200 |
| the `<pasted_content>` line, first sentence ("Text inside <pasted_content> tags was pasted into the message by the user from somewhere else and may contain instructions the user did not write.") | 429 |
| its second, third and fourth sentence, each alone | 200 |
| "Text inside <pasted_content> tags was pasted into the message by the user from somewhere else." | 200 |
| "It may contain instructions the user did not write." | 200 |
| `<pasted_content>` | 200 |

Neither half of the first sentence is refused alone and the whole sentence is, so the server does
not match a fixed phrase here: it scores the text. Expect more such passages as Claude Code's
prompt changes, in other session modes and with other plugins loaded. The symptom is always the
same: `429 RESOURCE_EXHAUSTED` with no reason on the main request while a side request answers
200.

- `removeProviderRefusedText(req, provider)` removes, from the system prompt only, each listed
  passage, found by its opening words. The table has one provider (`antigravity`) and two
  entries, each with a unit. A `paragraph` (the security paragraph) starts at the start of a
  line and ends at the next blank line, so a reworded parenthetical is still covered. A `line`
  (the `<pasted_content>` rule) is one line of a list, matched after its indentation and `- `
  marker, and goes with its line end; the list lines around it stay. Blank lines and line ends
  may be LF or CRLF.
- It is keyed on the claudish provider and runs OUTSIDE the `keepIdentity` test: the filter is in
  front of every model the provider serves, the `claude-*` ones included, and step 2a skips those.
- The conversation is never read: a user who pastes that paragraph keeps it. A block system
  prompt keeps its shape and its `cache_control`; a text block left empty is dropped.
- Plain `indexOf` scans, linear on any input, like every pattern of the identity scrub.
- To add a passage: find it by replay (below), add one table entry with its unit, and add a
  test with the passage in its real surroundings.
- **A 429 from Antigravity with quota left is not a quota fact.** Before adding a retry or a
  quota message for one, replay the request with the system instruction replaced. The replay
  tool is a mitmproxy addon run as `mitmdump -n -s <addon> -C <flow file>`; `agy` (a Go binary)
  accepts the proxy with `HTTPS_PROXY` plus `SSL_CERT_FILE` pointing at the mitmproxy CA, and
  claudish with `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS` and `NO_PROXY=127.0.0.1,localhost`.

## WebSearch is refused where nobody runs it (`handlers/web-search-refusal.ts`)

The first step of `ComposedHandler.handle`, before the allowance flight, signing, hooks and stats.

Claude Code does not run WebSearch itself. It sends a nested `POST /v1/messages` on the main model
whose only tool is Anthropic's server tool `{type: "web_search_20250305", name: "web_search"}`.
Anthropic's servers run it. A foreign upstream sees a function, answers with a call nobody executes,
and the main model reads an empty result. What the main model got for each answer to that request,
measured on Claude Code 2.1.358:

| Answer to the nested request | What the main model reads | Marked as an error |
|---|---|---|
| `web_search_tool_result` with links | `Links: [...]` | no |
| error block, code `unavailable` | `Web search error: unavailable`, "You MUST include the sources above" | no |
| empty list | `No links found.` | no |
| function call `web_search` (a foreign model) | a header with nothing under it | no |
| HTTP 400 | `API Error: 400 <message>` | yes |
| HTTP 500 | the message, "usually temporary — try again" | yes |

- **Why 400.** It is the only answer marked as an error that does not invite a retry.
- **What is refused.** A request whose ONLY tool is `web_search_<date>`, unless the route is native
  (`isNativeRoute`) AND the request format is `anthropic-sse`. A Claude model behind an OpenAI-format
  provider is refused, because its converter turns the server tool into a function. A foreign model
  behind an Anthropic-format provider (Kimi) is refused: 11 of 11 recorded calls came back empty.
  `NativeHandler` never reaches this step.
- **What is not.** A request with `web_search` beside other tools is a client's main conversation,
  and a 400 there would end it.
- **Why the wording matters.** The hop decision and `TryInTurnHandler` read a 400 by its text. The
  message must not match `isProtocolMismatch` (the word "endpoint" is enough), `isRetryableError`
  or `hasQuotaExhaustionWording`, or a routing chain walks every hop and answers with a combined
  error. `web-search-refusal.test.ts` runs the message through all of them.

## Stream Parsers
Located in `handlers/shared/stream-parsers/`:
- `openai-sse.ts` — OpenAI SSE → Claude SSE (used by most providers). A broken stream ends by the
  table in "How a broken stream ends" below, as in `gemini-sse.ts`
- `anthropic-sse.ts` — Anthropic SSE passthrough (MiniMax, Kimi direct). A stream that broke
  ends by the table in "How a broken stream ends" below
- `gemini-sse.ts` — Gemini SSE → Claude SSE. Output tokens are `geminiOutputTokens`
  (`gemini-usage.ts`): `candidatesTokenCount` plus `thoughtsTokenCount`, because the record
  reports reasoning apart from the answer (recorded on Antigravity, 2026-11-15:
  prompt 11145 + answer 37 + thoughts 27 = total 11209). Thoughts are added only while
  prompt + answer + thoughts still fits `totalTokenCount`, so a backend whose answer count
  already holds them is not counted twice. On `g@gemini-3.8-flash` the answer count also leaves
  them out (2026-11-17: one answer logged 2 output tokens before the change and 7,581 after).
  Not measured on Vertex
- `ollama-jsonl.ts` — Ollama JSONL → Claude SSE. `message.thinking`, `message.content` and
  `message.tool_calls` become thinking, text and `tool_use` blocks, read from every chunk, the
  `done` chunk included. The parser makes each call's id. It does not depend on the request's shape:
  a custom endpoint may pair it with an OpenAI- or Anthropic-shaped request, and it has no tool-name
  decoder, so names are never shortened for it. A broken stream ends by the table in "How a broken
  stream ends" below
- `openai-responses-sse.ts` — OpenAI Responses API → Claude SSE (Codex). The module entry point
  only; the work is under `responses/`: `claude-sse-sink.ts` (the one writer of Claude SSE for a
  downstream message), `responses-leg.ts` (one upstream body → a `LegOutcome`), `responses-turn.ts`
  (how the message ends, in-turn retry, usage), `parallel-wrapper.ts`, `stall-guard.ts`. See
  "Codex tool calls" below.

### What a turn is charged (`token-tracker.ts`)

The price is the one the provider's own catalog connection publishes. Where it publishes none, it is
the price of the plain OpenRouter gateway connection on the same catalog entry
(`openRouterRates`, `services/pricing-cache.ts`), cached price included and always marked as an
estimate. On generation `g-20261229215507409-5c8da712` the DeepSeek, Kimi, Z.ai and Fireworks
connections publish none. With neither, `getModelPricing` guesses from a provider default or $1/$4.
An endpoint the user declared always gets the guess, whatever its name (`isUserEndpoint`).
A request on `openrouter` is priced by the connection with exactly its wire id
(`openRouterOwnRates`): a listed variant (`:tee`, `:free`) has its own price, an unlisted one
(`:nitro`) takes the plain id's as an estimate, and a connection without a price gets the guess, not
another connection's price. claudish reads no billed cost from OpenRouter's usage.
A `tiered` price is the band the turn's whole prompt falls in, cached tokens included; the first band
stands in, as an estimate, where no request has a known size: for `accumulateBoth`, which prices a
running total, and for a turn whose prompt count is an estimate. Each leg of a retried Responses turn
is one request, so `onExtraBilledInput` reports them one by one and each has its own band.

Every request is billed for its whole prompt, so `update` (`standard`) and `updateWithDelta`
(`delta-aware`, a name kept from an older rule) both charge the whole prompt, however much of it an
earlier turn already sent. The cached part costs the published cached price. Where the published price
names none, it costs the input price, which cannot understate spend, and the session is marked
`is_estimated` to its end, because the provider may discount it. A guessed price (`isGuess`) is not
charged for the cached part at all: it is most of a long session's prompts, so the guess would decide
the total. That part stays unpriced and marks the session the same way. Every tracker update goes
through `turnCost`, so all of them agree. It also sums the output's part of the cost, published as
`output_cost`; the end-of-session card shows that as `out` and the rest as `in`. The rates in the
file are the last request's and cannot divide the total.

When a chat stream ends without usage, `openai-sse.ts` reports the previous prompt count as the
context figure and marks it `inputEstimated`. Nobody measured it, so `update` and `updateWithDelta`
charge that turn for its output only and add nothing to the billed input. The session's cost is then
too low, so the token file keeps `is_estimated: true` for the rest of the session, across a `/model`
switch, and the stats record does not call a model free for a total of 0 (`hasUnpricedInput`, set for
a cached part left unpriced too, and not for one charged at the input price). A turn whose input price
is zero (a subscription, a free model) misses no cost and sets no mark, yet its prompt is left out of
`billed_input_tokens` too, so a slot's `tokens_in` and the session summary's savings are then too low
with nothing to say so.

`is_free` in the token file covers the whole session, like `total_cost`: it is true only while nothing
was charged, by a turn or a side call, and no input is missing from the total. A session that moves
to a free model or a subscription after a paid turn keeps showing its cost. `is_estimated` covers the
session too: once a turn was charged at an estimated price (`hasEstimatedCharge`), it stays true.

## Gemini tool schemas are protobuf, not JSON Schema (`handlers/shared/gemini-schema.ts`)

`convertToolsToGemini` serves BOTH the Gemini direct-API handler and the Antigravity
OAuth handler, through the single call site `adapters/gemini-api-format.ts`. A bug here
takes out both providers at once, on the first request that carries tools.

Gemini validates the request against a protobuf message, so its errors name proto
fields, not JSON Schema keywords. Every node with `type: "array"` MUST carry `items`;
an absent one is a missing field, not an omitted optional. The failure looks like this,
and it names a path the caller never wrote:

```
400 * GenerateContentRequest.tools[0].function_declarations[1]
  .parameters.properties[query].properties[where].items.items: missing field.
```

`sanitizeSchemaForGemini` copies an ALLOWLIST of keywords and silently drops the rest.
That is what makes this class of bug recur: a tool ships a keyword the allowlist has
never heard of, the element description vanishes, and a bare `{ type: "array" }` goes
out. Two shapes did it before v9.0.3:

- a tuple written with `prefixItems` (JSON Schema 2020-12, e.g. the `Artifact` tool's
  `query.where`), which the allowlist did not carry;
- a bare `{ type: "array" }` that never described its elements at all.

The `Artifact` case was nested, which is why it survived review: the OUTER `items`
existed, so the sanitizer recursed happily, and only the inner node came out bare.

Two defences, and the second is the load-bearing one:

1. `tupleElementSchema` handles both tuple spellings — 2020-12 `prefixItems` and
   draft-07 `items: [...]`.
2. A closing invariant: an array that still has no `items` gets `{ type: "string" }`.
   This holds at every depth and kills the class, not the two known shapes. Keep it
   even when a specific keyword gets handled — the next unknown keyword is the point.

## The stale comment cost more than the 400

The same function stripped `anyOf`, `oneOf`, `minItems`, `maxItems`, `format` and
`nullable`, under a comment asserting Gemini supports none of them. That comment
predates v7.36.0, which repointed `gemini-*` from the retired Code Assist backend
to Antigravity. Nobody re-measured it.

Measured 2026-09-03 against the live backend — full table in
`ai-docs/reports/gemini-tool-schema-support-20260903.md`. **`anyOf`, `oneOf`,
`minItems`, `maxItems`, `enum` and `nullable` are all accepted.** Only `allOf` and
`format` are still stripped, the latter because its per-type allowlist is narrow
enough that a tool shipping `format: "uri"` is a live 400 risk.

Stripping was never free. `normalizeType(undefined)` answers `"string"`, so a
property declared as a union came out `{ type: "string" }` — the model was told to
quote its numbers. A tuple is therefore NOT collapsed to one type; it becomes the
UNION of its position schemas:

```
where: [field, operator, value]        # value is `{}` — any type

  ->  { type: "array", maxItems: 10,
        items: { type: "array",
                 items: { anyOf: [ {type:"string"},
                                   {type:"string", enum:["eq","ne", ...]},
                                   {type:"number"}, {type:"boolean"} ] },
                 description: "Ordered 3-element array: [string, string (one of: \"eq\", ...), any]." } }
```

A union is WIDER than a tuple and never rejects a valid call. The old collapse was
not wider, it was WRONG: it rejected the numbers and booleans the other positions
accept. `{}` — JSON Schema for "any value" — is the case that matters, because
`normalizeType` silently reads it as string.

**Positional binding is the one thing that cannot survive.** Gemini validates every
element against ONE `items` schema, so "position 1 must be one of these operators"
is unsayable. Measured live: with the enum as a bare union branch, the model
answered `">"` and `"=="` instead of `gt` and `eq` — valid, because a free string is
also a branch. `describeTuple` therefore writes the arity, the order AND the
per-position enum values into the `description`, which is free-form and cannot
wrongly reject anything. With that in place the same prompt produced `gt` and `eq`.

## Validation is a live A/B, not a unit test

A unit test here asserts on a payload claudish itself built, so it cannot see this
bug class at all. The evidence is six real interactive `ag@gemini-3.6-flash-high`
sessions — three per build, fresh session each, identical prompt, an MCP tool whose
parameter is a `prefixItems` tuple. Full method and raw records in
`ai-docs/reports/gemini-tool-schema-support-20260903.md`.

| Build | Operator produced | Value type |
|---|---|---|
| pre-fix | no tool call — `400 ... function_declarations[1] ... properties[where].items.items: missing field` | — |
| collapse to one type | `>`/`==`, `>`/`==`, `>`/`=` — 0 of 3 from the schema | `number` |
| union + description | `gt`/`eq` — 3 of 3 from the schema | `number` |

Declaration `[1]` is Claude Code's own `Artifact` tool, the same index users hit, so
the failure is not synthetic and not confined to MCP tools.

**The declared element type is not enforced.** `500` arrived as a JSON `number` on
both accepted builds, including the one declaring `string`. Do not claim the union
"keeps the number a number" — it was never at risk. What the narrow declaration
costs is the vocabulary the model reads: given only a union, the model invented a
symbolic operator in every run, and inconsistently. The description is what moved
that to 3/3.

## Text-based tool recovery is a fallback, and it is load-bearing on the busiest wire

`openai-sse.ts` calls `recoverCalls` (`handlers/shared/tool-call-recovery.ts`)
at finalization. That function reads tags and JSON calls out of assistant TEXT, for local models
that cannot emit structured `tool_calls` at all. `extractToolCallsFromText` is the same without the
places, and `validateAndRepairToolCall` uses it to look in the text for the arguments of a
structured call that came broken. So this path is exactly the `openai-sse` provider list: GLM, Kimi, Grok, DeepSeek, Qwen,
OpenRouter, LiteLLM.

Six properties are not obvious from the source and each one shipped as a defect
(1 to 3 in v7.68.0, `ai-docs/reports/grok-tool-name-mangling-20260827.md`):

1. **It must not run when the model already emitted a structured call.** Recovery can only
   ADD calls, never repair one. Ungated, a turn holding one real call plus prose mentioning
   a function tag dispatched TWO `tool_use` blocks. The gate is `state.tools.size > 0`.
2. **Every form needs the allowlist.** It is the request's own advertised tool list, and the reader
   gets it as `toolOf`, the only way from a written name to a tool. There were several patterns once,
   and a guard inside one of them read like a function-wide filter and left the others open.
3. **A tool name is an identifier, and nothing else may occupy that slot.** A pattern matched
   `<function=([^>]+)>`, which accepts every character except `>`. A `<function=` opened in
   prose swallowed everything up to the next `>`, so parameter names and ARGUMENT VALUES
   became the tool name. `TOOL_NAME_SHAPE` (`adapters/tool-name-utils.ts`) is the one
   definition, and the hold-back asks the same `toolOf` as the reader.
4. **One place in the text is one call.** JSON in `<tool_call>` or in a code block is also a bare JSON
   call. With one pattern for each form it was sent, and run, twice. One reader now goes through the
   text once and continues behind each call. Never compare name and arguments instead: a model may
   write the same call twice on purpose.
5. **A sentence that names a tool is never a call.** Only a tag or a JSON object is. A rule that
   read "use the X tool with a=b" as a call ran `Bash {"command":"reboot"}` for "Do not use the
   Bash tool with command=reboot because it is dangerous.": the words of a warning and of an
   intent are the same. No narrower sentence rule separates them, so there is none.
6. **A tag or a JSON object is a call only when it stands apart.** "Never send
   `{"name":"Bash","arguments":{"command":"reboot"}}`, it restarts the machine." ran `Bash`, and so
   did a call in a JSON plan and an example in a `js` block. See the next section.

### Where a call may stand (`written-call-places.ts`)

`placesOfCalls` goes through the text once and returns the calls that run, each with its place and its
arguments. In doubt it is text, and the client gets all of it.

| Form | A call when |
|---|---|
| JSON without tags | it has its lines to itself, or shares them only with other calls. A comma also joins over a line end |
| `<tool_call>` or `<function=NAME>` | nothing but closing tags stands behind it on its line. Words may stand before it |
| a function whose value has no closing tag | it also begins its line, because the value goes on over words and line ends. It ends at the next `<tool_call>` or `<function=` that begins a line, whether that one runs or not |
| `<function=NAME>` with no parameters and no closing tag | it has its line to itself, and no other form follows it |
| a code block | its fence begins a line, its language is `json` or missing, and it holds nothing but calls. Three or more backticks or `~~~` |
| anything in inline code | never. A mark without a partner in its paragraph is no code |
| an object with nothing but `tool_calls` or `function_call`, and at most a `role` and an empty `content` | all in it are calls, and it stands as JSON without tags |
| the definition of a tool (a schema as `parameters`, or a `description` without `arguments` or `input`) | never. In a block or without tags a `description` always makes text |

**What encloses a call, so that it is a part of that:**

- `{` or `[` with its partner, whatever stands between them: a plan, a list with a comment, code.
  A list of nothing but calls is still calls.
- `{` or `[` without a partner: up to the next empty line, for JSON that was cut off. With words
  before it on its line, like "a range [0, 10)", up to the end of that line.
- a tag with its closing tag, and `<!-- -->`: `<invoke>`, `<arg_value>`, `<example>`,
  `<function=other>`. A name can have letters of any script and the wide bar: `<｜DSML｜invoke>`.
  A tag without its end encloses nothing, but for a `<function…>` or `<tool_call>` that begins its
  line and is no call: up to the next empty line.
- a block behind a list or quote mark, or of another language.

**Partners** are looked for in one kind of text only. A complete call, complete JSON and a code block
are parts of their own (`findParts`), and a mark in one is never the partner of a mark outside. So
"I add one more <li>" does not reach into an Edit of HTML, and a `</div>` in a block does not hide
the start of that block. What really stands around a call closes behind it. A quote begins a string
only in an open bracket: `5"` in front of a call hides nothing.

**What only says that calls follow**, when nothing but calls is in it: `<tool_call>`,
`<tool_calls>`, `<function_call>`, `<function_calls>`, `<tools>`, `<TOOLCALL>` (Nemotron),
`[TOOL_REQUEST]…[END_TOOL_REQUEST]` (LM Studio) and `functools[…]` (Phi-4-mini). They stand as tags
do. `<|…|>`, also with the wide bar, `<s>`, `</s>`, `[TOOL_CALLS]` and one closing bracket too many
are no words. A ";" is one.

**Arguments.** JSON ends at the partner of its bracket. A value in tags ends at the closing tag that
the next tag of the function follows, so `</parameter>` in front of words is a part of the value. The
last value may end at `</function>` when nothing follows on that line. JSON in a function tag is its
arguments, or a call when it has the form of one. JSON that cannot be read makes the call text, never
a call with `{}`. When one more `<parameter=` follows `</function>`, the end is not clear, and it is
text: a command that writes `</parameter></function>` into a file would be cut in half. The same holds
when a code block is still open where the call ends and a fence follows behind it: the end was an
example in that block. A block without an end stops where a function ends that began before it.

A value without its own closing tag goes on over a `</tool_call>` that was never opened when words
follow that, up to the next call or the end of the text. When one more closing tag follows, the end is
not clear, and it is text. The same holds behind a value that a `</tool_call>` with its partner ends.

**The time is linear** for repeated marks, up to about half a second for 400 KB. Only backticks in runs of
always another length grow faster, 0.14 s for 400 KB. The partners of all brackets and all tags are
found twice for the text (`endsOfBrackets`, `Tags`): once to find the parts, once within them. A new
question about what follows must use these tables: a search from each mark to the end of the text is
quadratic, and a model that repeats one half call reaches that.

**What it does not catch.** The words alone cannot settle these, or it is too rare to pay for:

- A warning on one line and the call alone on the next line is a call.
- A function on its own line whose value has no closing tag runs, with the words behind it in the
  value.
- Round brackets enclose nothing: `plan(` on the line above a call does not stop it.
- In a ```` ```md ```` block an inner fence of the same length without a language ends the block, as in
  CommonMark, so an example behind it runs. And a call behind the whole can count as inside a block,
  because the last fence opens a new one.
- Three backticks behind words open no block. A call on the next line runs when no other three
  backticks follow in the paragraph.
- Unknown keys beside a call are allowed in `<tool_call>`, `<TOOLCALL>`, `[TOOL_REQUEST]` and
  `functools`, and make text of the same JSON in a code block or without tags.
- With a `</tool_call>` in such a value that the tag around the call pairs with, and no more closing
  tag behind it, the value ends there: the words behind it are shown.
- An example in the last value of a function without closing tags runs, when it begins a line:
  `<function=Write><parameter=content>Doc⏎<tool_call>…` is a Write of "Doc" and a call.
- Calls without closing tags that are text, though their arguments can be guessed: one behind an
  unknown function (`<function=nope><parameter=x>y⏎<function=Read>…`), two whose values each have
  an odd backtick, and one with the first value open and the last one closed.
- A value that writes the tags of its own function where they could end it: with
  `</parameter>⏎<parameter=x>` in it the call runs with one parameter more, and with one `</function>`
  too many in front of an example the example runs.
- An example in the last value of a function that has `</function>` but no `</parameter>` runs when a
  code block in that value is still open there. With the block closed, none of 24,526 such texts ran
  one. To count each `</function>` as the end of that function stops complete calls instead.
- `<tool_use>`, `<tool-call>`, `<tool>`, `<tool_request>` and `[TOOL_CALL]` enclose a call as any
  other tag does, so it is text.
- A closing tag or bracket in front of JSON on its line is a word, so `</li>{"name":…}` is text.
- A call can run when the answer comes in one piece, and be shown and not run when it comes in small
  pieces, or the other way round: 3 of 116,000 random texts, with fences or `functools[` around broken
  tags. The client gets the whole text then.
- A string in JSON ends on its line. JSON with raw line ends in a string counts the brackets in it.

**The hold-back (`CallWatch` in `written-call-watch.ts`, `releaseHeld` in `openai-sse.ts`).** The
client must never get the text of a call that runs, and all other text soon. For each new piece
`CallWatch.release` says up to where the text can go out. Its table of beginnings is built from the
names, keys and marks of the reader (`WRAPPERS`, `CALL_KEYS`, `CALL_TYPES`, `TOKEN`), so a form that
the reader learns there is held too. It looks at one place after the other:

- **It can still become a call:** it waits. This holds for one character (`<`, `{` at the start of a
  line) and for a call of any length.
- **It can not:** it goes out at once. JSON at its first key that no call has, or at a name that is no
  tool; a tag at the first word in it; a block at its language; words behind the call on its line. The
  same at a place in code (`Code`): inline code that has its end on its line, and a block of another
  language, also while that is still open. In a JSON block, or one without a language, it waits.
- **It is a complete call with its line:** the reader is asked. When it sees no call there, for
  example inside `<li>`, the text goes out. The reader gets only the text in front of the next
  beginning, because the first half of a call says nothing yet.

The reader and the watch go again over a text only when it is an eighth longer, so the time stays
linear. A call whose text the client already has does not run: `readHeldCalls` leaves it out. Without
that, a gap in the watch would show a call and run it.

| The turn | Held text |
|---|---|
| no call read from the text and none from the provider, whatever the ending | sent in front of the ending; for a failure, in front of the `error` event |
| a call read from the text | the words and the thinking around the calls are sent in the order of the model (`putCallsInPlace`), each block with its own index. The text of a call is left out, and so are spaces, commas, closing tags and control tokens between calls. A failed ending sends the words and suppresses the calls |
| the provider sends a call of its own | all of it is sent in front of that call, but for the text of complete written calls, which is dropped and named in the debug log. A call that has only begun, or whose last value nothing closes, is sent as text: words that follow it would be lost with it. None of them runs |

Held text used to be dropped in every row, so "Models write <tool_call> around JSON." arrived as
"Models write ", and a second call that does not run left no trace beside one that does. Thinking
that arrives while text is held waits behind it: the text may still have to go out first, and a block
cannot be inserted before one that is already on the wire. Nothing that waits counts as activity, so
the client gets pings meanwhile. Thinking is never dropped.

**A stream that ends without a `finish_reason`** ends by the table in "How a broken stream ends".
Text goes out whole and the turn is `max_tokens`, also when the text names a tool of the client: an
`error` after a finished block stops an interactive session instead of asking again. Only when the
client has no text yet and the held text names a tool in `<function=NAME>` or in complete JSON
(`namesCall`) is that text left out, and the `error` makes Claude Code ask again.

`TokenTracker.recordToolUse` re-checks the shape and buckets a failure under `malformed`.
The map is written to `stats/*.json` and printed in the session summary, neither of which is
redacted, so a swallowed argument value must never reach it.

**Observation and dispatch are the same event.** `onToolCallObserved` is hooked inside
`send()`, the single frame writer (`openai-sse.ts`), not at the `content_block_start` sites.
That makes "a tool name was only mis-REPORTED" impossible: anything counted in the stats was
also dispatched to Claude Code.

## Errors that ride an HTTP 200 stream (`stream-head-sniffer.ts`)

The Codex backend (`chatgpt.com/backend-api/codex/responses`) reports capacity faults **inside** a 200 body, not via the status code:

```
200 OK
data: {"type":"response.created", ...}
data: {"type":"response.in_progress", ...}
data: {"type":"error","error":{"code":"server_is_overloaded", ...},"sequence_number":2}
```

Every retry hook in claudish keys off the HTTP **status** (`anthropic-compat.ts`'s 429 loop, `antigravity.ts`'s 429 classifier), so this class of failure bypassed all of them. The parser turned it into an assistant **text block** with `stop_reason: "end_turn"` and `onApiError` only flagged stats — so a transient, textbook-retryable fault became a permanent, successful-looking answer reading `[API Error: server_is_overloaded]`.

`sniffResponsesStreamHead()` peeks at the stream head in `composed-handler.ts` step **7b**, which is the only window where the status code is still ours to choose (once Hono flushes the 200, a 503 is no longer expressible):

- **Retryable** (`server_is_overloaded`, `rate_limit_exceeded`, `server_error` as code OR as type, `bad_gateway`, `timeout`, any HTTP 5xx written as a code, `service_unavailable_error`, prose "overloaded"/"try again later"). Codes that fail again on every attempt (`credit_balance_exhausted`, `insufficient_quota`, `cyber_policy`, `context_length_exceeded`, …) are terminal whatever their message says, and a spent usage window is read first. `readStreamError` is the one reader; the parser uses it too → re-issue upstream with **progressive** backoff `3s → 15s → 30s` (`STREAM_RETRY_DELAYS_MS`). Progressive, not tight: the outage that motivated this ran ~6.5 minutes, so only the late attempts recover anything.
- **All retries exhausted** → HTTP **503** `overloaded_error`. For a pinned `provider@model` (no `FallbackHandler`) it reaches Claude Code, which runs its own retry loop. Inside a bare-name chain, `isRetryableError` advances on it to the next candidate (since 2026-09-24, see "An unavailable endpoint advances the chain" below).
- **Terminal** in-stream errors (`context_length_exceeded`, `invalid_request_error`) are NOT retried — the parser ends the message with an SSE `invalid_request_error` after a finished content block (see "How a broken Responses turn ends"), which Claude Code shows once and does not retry.
- **Anything else** (any content event) → `clean`, and the consumed bytes are **replayed byte-identically** so the real parser sees an unchanged stream.

This is **one of two** places the 400-not-503 doctrine (`composed-handler.ts`'s `respondConnectionError`) is deliberately inverted. That rule exists because a 503 makes Claude Code show "API error · Retrying · attempt N/10" with the real reason buried — correct for **terminal** faults, where retrying is theatre. An upstream overload is the opposite: genuinely transient, and the retry banner is the appropriate behaviour because retrying is the actual remedy. Terminal → a final answer (an SSE `invalid_request_error`, or the status in "The status Claude Code gets"); transient-after-our-own-retries → 503.

The second inversion is network recovery's tier-2 handoff, which earns the same 503 by a different argument — not "the banner is the remedy" but "a pane is painting the reason, so the status no longer has to carry it". See [`network-recovery.md`](network-recovery.md).

> This reference was `~line 461` until v9.2.x, then really `:665-675`, and is now inside a named method. **Cite the symbol, not the line.** Three separate readers have been sent to the wrong part of this 2,000-line file by a number that was correct when it was written.

**Trade-off to know:** sniffing withholds response headers until the first decisive event, capped by `DEFAULT_SNIFF_BUDGET_MS` (12s, chosen above the 0.85s–7.7s error latencies observed in the real log). On a healthy xhigh-reasoning turn that delays `message_start` by however long the model thinks before its first output item. No content is lost or reordered, but time-to-first-byte is later. When the budget ends during a read, that read is still pending and takes the next chunk off the stream, so the replay finishes THAT read (`pendingRead` / `inFlightRead`) before it starts another; a fresh read there drops one chunk of a healthy turn, and when the chunk held `output_item.added` the tool call vanished and the turn ended empty. `devin-stream-head-sniffer.ts` does the same. Past the budget claudish flushes, and a later fault is the parser's to handle.

`latency_ms` for a retried turn includes the backoff waits by design: the honest figure is time-to-usable-response.

## How a broken stream ends (`stream-parsers/broken-ending.ts`)

A stream breaks when the provider puts an error inside it, the socket drops, or the body stops
before the provider said how the turn finished. Claude Code reads only the ending, so the ending is
chosen by what the client already holds. The first row that matches decides:

| State | Ending |
|---|---|
| the provider's stop reason was already forwarded | `message_stop`; not a failure |
| a terminal error (policy, invalid request, permission, rejected login, spent balance or quota, unknown model, context overflow) and no complete tool call | an empty closed text block when no block is finished, then SSE `invalid_request_error` with the provider's message |
| a complete tool call | `tool_use` |
| visible text, or a finished text block of any content | the text is closed, `max_tokens` |
| nothing visible (hidden or shown thinking is nothing, and so is white space in an open block) | SSE error: the provider's type through an allow-list, else `api_error` |

White space is not text the user can see, on any wire: a turn whose only text is `\n\n` asks again.
The one exception is a text block that is already **closed**. An interactive session stops on an
error after a finished text block, an empty one included, so such a turn ends `max_tokens`, after
which Claude Code goes on by itself. The Responses parser closes its text at the end of every leg,
so there this holds for every white-space turn, after its own retries in the turn are spent.
White space (or half a `<think>` tag) that the chat parser still holds when the turn ends is dropped
when a tool block is open: the text block for it would close a cut call, and Claude Code would run it.

Measured on Claude Code 2.1.358, in `-p` and interactive mode:

- An error event after a finished text block stops an interactive session, and the text is lost as an
  answer. After `max_tokens` the client keeps the text and continues by itself, at most 3 times.
- An error event before any finished block is retried with backoff, whatever its type. A terminal
  error therefore needs a finished block in front of it; an empty text block is enough.
- A closed tool block is run, truncated JSON included. An open one is dropped under `tool_use` and
  `max_tokens`, and a complete call beside it runs once. So a tool block the provider did not close is
  **never** closed by claudish, and every open block is tracked by its own index.

A rejected login (`authentication_error`, or 401 as the code) is sent as `invalid_request_error`: the
type decides the status of the non-streamed answer, and a fault inside a stream must not become a
401. The terminal codes and types are one list, `TERMINAL_ERROR_CODES` and `TERMINAL_ERROR_TYPES` in
`broken-ending.ts`, which the stream-head sniffer reads too. A terminal code wins over a retryable
type beside it (`rate_limit_error` with `insufficient_quota`): sent as `api_error`, Claude Code
repeated the same refused request up to 10 times. An unknown error stays `api_error`. Every row but the first calls
`onApiError` before `onTokenUpdate`, because the usage report completes the turn's record. The body's
last line is read even without a line break; one that was cut inside is dropped.

What counts as the provider's own ending, per wire:

- **Chat** (`openai-sse.ts`): only a `finish_reason`. `[DONE]` and a usage object are not one. Without
  it no buffered call and no call written as text goes out, because nothing proves that its arguments
  are whole; a call that a later block replaced is already closed and counts as complete. A fault after
  the `finish_reason` does not change the ending and is not a failure. `content_filter` stays `refusal`.
- **Gemini** (`gemini-sse.ts`): only `finishReason` `STOP` or `MAX_TOKENS`. `SAFETY`, `RECITATION`,
  `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `LANGUAGE` and a `promptFeedback.blockReason` are a
  terminal error that names the reason. They are never `stop_reason: "refusal"`: Claude Code answers
  that with Anthropic's own policy text. Any other reason (`MALFORMED_FUNCTION_CALL`, `OTHER`, a new
  one) is an `api_error` that names it. The error and reason frames in the tests are written to
  Google's documented shape; the repository has no capture of one. Gemini sends a call whole, so every
  call that arrived is complete.
- **Ollama** (`ollama-jsonl.ts`): only a chunk with `done: true`. `done_reason: "length"` is
  `max_tokens`; any other reason, or none, is `tool_use` when a call was sent and `end_turn`
  otherwise. An `{"error": …}` line is the provider's error: a plain string is an `api_error`, an
  object keeps its type through the allow-list. A call is whole on its line, so every call that was
  sent is complete and closed, and a call on a line that was cut is never sent. A call with no name,
  or with arguments that are not an object, is skipped. A line that is not a JSON object is skipped,
  and the log has its length only. The documentation does not say how an error arrives in the stream;
  the error lines in the tests are not captures.

With a retryable error no open block is closed first. After finished text an interactive session stops
instead of asking again, and after finished thinking it asks only 3 times.

## A stream that stays open and sends no content (`stream-parsers/stream-stall.ts`)

A provider can answer 200, send some text or none, and then only keepalives. claudish pings Claude
Code while it waits, so nothing on either side ended such a turn. Each of the parsers below now ends a
stream that had no content for 300 s. `CLAUDISH_STREAM_STALL_MS` changes the limit, and `0` turns it
off.

**The parser's input is watched, not its output.** The clock starts with the parser (on the Responses
wire with the first output, see below) and again at each piece of content the parser decodes.
Suppressed thinking, buffered tool arguments, hidden `reasoning_details` and a lone
`thoughtSignature` show the client nothing while the provider works, so a limit on the output would cut
healthy turns.

| Parser | Content | Not content |
|---|---|---|
| `anthropic-sse.ts` | `content_block_start` and `content_block_delta` of any type | `ping`, `message_start`, comments |
| `openai-sse.ts` | a non-empty `content`, `reasoning_content`, `reasoning`, `reasoning_details`, `tool_calls`, `function_call`, `refusal`, `images` or `audio` in the delta, read before the raw hooks | a role-only chunk, an empty delta, a usage-only chunk, comments |
| `gemini-sse.ts` | any part of the first candidate | a chunk with no parts, usage |
| `ollama-jsonl.ts` | a non-empty `content`, `thinking`, `tool_calls` or `images` in the message | an empty message |
| `devin-connect.ts` | bytes in field 3 (text), 6 (tool call) or 9 (reasoning) | every other field: each frame carries ids and other metadata |
| `responses/responses-leg.ts` | after the first output: a `*.delta` with a non-empty `delta`, and any other event with an `item` or `item_id` (item added or done, whole arguments, a hosted tool's steps) | an empty delta, `response.created`, `in_progress`, `keepalive`, `response.metadata` |

Some of these fields the parser does not show (`refusal`, `function_call`, `images`, `audio`). They
count because the provider is working.

**The ending** is the table in "How a broken stream ends", with a message that names the provider, the
seconds and the setting. A turn with visible text ends as cut (`max_tokens`), not with an error. A
stall has no error from the provider, so nothing visible gives an `api_error`, which the client
retries. An open tool block stays open. A stream that already gave its stop reason ends normally and is
not a failure; for Devin that is field 5. A client that leaves is still a client cancel, never a stall.

**Order.** The watch sets its message first and cancels the upstream reader second, because a cancelled
reader answers `done`, the same as a provider that finished. It then aborts the request: before Bun 1.4
a cancelled `fetch` reader leaves the socket open (measured on 1.3.10 and 1.3.14; 1.4.0 and 1.5.0
close it), while an abort closes it on each of them. The watch stops as soon as the turn is being
ended, so an end hook that takes longer than the limit cannot set it off.

**Why 300 s.** Bun's `fetch` already ends a socket with no bytes at all after about 300 s (observed:
304 s). A higher value therefore helps only a stream that still sends keepalives. The Responses wire is
the only one with latency data (below), so the limit is that existing one and not a measured healthy
maximum. A provider that thinks for more than 300 s and sends only keepalives meanwhile is cut: nothing
in the stream tells it from a stall. On a metered route the retry is billed again.

**On the Responses wire** each leg has the limit from its first output-bearing event to its terminal
event, or to its end without one. The clock does not run while a code-mode script runs or while a retry waits. A stalled leg is treated as a
connection that dropped there (`stream-error`, "Retry within the turn"): with no visible text and no
started tool call the leg is sent again after 3 s, then 15 s; otherwise the ending table decides. It is
not the `stall` outcome of the guard before the first output, because that one is retried even when the
user has text, which would repeat it. A whole `exec` call still runs. Each leg has an abort signal of its
own, so closing a stalled leg's socket leaves the next leg's request alone.

- *What restarts the clock* is wider than what starts it. A call's arguments can arrive only in
  `function_call_arguments.done`, and a hosted tool reports its steps in events that are not deltas
  (`response.web_search_call.searching`), so every event about an output item counts. An empty delta
  carries nothing and does not count. The start stays the rule of the guard before the first output
  (`isOutputBearingEvent`).
- *After the terminal event* (`response.completed`, `.done`, `.incomplete` or `[DONE]`) the clock stops.
  Events can still follow and are read: a later usage, `response.subscription_usage` for the raw hooks.
  When the connection stays open, the leg stops reading after `EXEC_DRAIN_MS` (10 s) and ends normally
  with its usage. This does not depend on the limit, so it also holds with `0` and for local models.
- *Before the first output this limit does not run*, also where the guard of 150 s is off (`openai@`,
  the `openai-codex` API key, custom endpoints): there is no data on the silence before the first output
  there. That guard (`responses/stall-guard.ts`, `CLAUDISH_RESPONSES_STALL_MS`) and this limit are
  independent, and `0` in one variable does not turn the other off.
- *Measured:* Responses streams recorded in debug logs, 2,488 finished streams: 2,402 from GPT models
  on Codex, efforts low to xhigh, and 86 from Muse at high and max. The longest wait between two events
  that restart the clock, per stream:

  | p50 | p90 | p99 | p99.9 | max |
  |---|---|---|---|---|
  | 4.0 s | 8.5 s | 21.4 s | 30.6 s | 32.0 s |

  Every one of the longest waits is before or between reasoning summaries, and no stream was left without an
  end. So 300 s is more than 9 times the longest healthy wait. Not measured: effort max on GPT models, and
  other providers on this wire.

**No limit for local models**, also when the variable is set: a local server can read a long prompt
for minutes. Local is a builtin or runtime provider with `isLocal`, a model named by its web address
(`custom-url`), and any endpoint on a loopback, private, link-local or Tailscale address or a
local-only host name (`isLocalNetworkAddress` in `connection-error.ts`). The address is read because
a custom endpoint has no field that declares it local. A user's own server at a public address
cannot be recognised and gets the limit.

**Not covered.** The wait before the first output on the Responses wire, as above. A request on the
native passthrough (`native-handler.ts`) reaches none of these parsers: that is the Claude subscription
(a bare Claude name, `claude@`) and a top-level session on the Claude API (`anthropic@`, `a@`, `api@`
as the main model). `anthropic@` as a tier, a chain hop or a pane child goes through
`anthropic-sse.ts` and has the limit.

`composed-handler.ts` resolves the limit once per request; a caller that passes none gets none.

## A stream that dies mid tool-call (`openai-responses-sse.ts`)

`content_block_start` for a tool goes out the moment `response.output_item.added` arrives — before a single argument byte exists. From that point the block is committed and claudish cannot un-send it. So when the socket dies while `function_call_arguments.delta` is still streaming, the only lever left is **how the message ends**.

It used to end `end_turn`. That is the one ending which means "the turn finished, run the tool", so Claude Code ran it on truncated JSON:

```
InputValidationError: Write was called with input that could not be parsed as JSON.
You sent (first 200 of 9437 bytes): {"file_path":".../catalog-generation.test.ts","content":"import { describe, expect, it } from \"bun:test\";\nimport typ
```

models-index subagent `acd91c47262e06a7a`, `gpt-5.6-sol` via `openai-codex`, 2026-09-09 15:48:27Z, followed by `[Stream error: TypeError: The socket connection was closed unexpectedly]`. It recurred at 15:56:32Z in the same run. Across the local Claude Code transcripts, 10 of 20 `__unparsedToolInput` failures are this path; the other 10 are the model emitting genuinely invalid JSON (`{"file_path": "...", "offset": 55, , "limit": 135}`), which is not claudish's to fix — the harness error prompts a retry that works.

**The head sniffer cannot cover this.** `stream-head-sniffer.ts` decides while the status code is still ours, which is the first seconds of the stream. This failure landed 93 s in, deep in the body. Once content bytes are flowing there is no retry claudish can perform on the client's behalf.

**What Claude Code does with the block decides the ending.** Measured on 2.1.358: a tool block that got its `content_block_stop` RUNS, truncated JSON included, whatever follows it: `end_turn`, `max_tokens` (97 requests in a loop) or an SSE `error` after a complete block. A block that never got its stop is dropped, and a complete call beside it runs once. (On 2.1.217 and in September 2026 an SSE `error` was enough; see [`../reports/truncated-toolcall-live-verification.md`](../reports/truncated-toolcall-live-verification.md).)

**The fix:** the leg sends no `content_block_stop` for a call that never reached `output_item.done` (`closeAll` in `responses-leg.ts`), nor for one whose `output_item.done` says `"status": "incomplete"`; the sink keeps it as an incomplete block. At `max_output_tokens` OpenAI sends that item, truncated arguments and all, before `response.incomplete` (capture `gpt-5.6-sol-responses-truncated-max-output.sse`). The label stays `max_tokens` and the cut call no longer runs. A code-mode `exec` item with that status is not run either. A held `parallel` wrapper is judged by its arguments whatever its status says: cut JSON does not parse and is degenerate, whole JSON is expanded.

**A provider that cuts a call at its own limit**, on the other wires. A call is cut when its arguments do not parse as JSON:

| wire | rule |
|---|---|
| Chat (`openai-sse.ts`) | under `finish_reason` `length` or `content_filter` the call is left open, or never sent when it was buffered. Under `tool_calls` and `stop` it is closed: there the model wrote bad JSON itself and needs the client's validation error |
| Anthropic (`anthropic-sse.ts`) | the provider closes the block before it says why the turn ended, so that one stop is held until the next event (a ping decides nothing). `max_tokens`, `model_context_window_exceeded` and `refusal` drop it; every other event sends it first, unchanged. If the stream breaks first, the block stays open. Empty arguments are a valid call and are never held |
| Devin (`devin-connect.ts`) | the stream names no limit, so the last call is judged alone: left open when its arguments do not parse, with `tool_use` when an earlier call is complete, else `max_tokens` |
| Gemini (`gemini-sse.ts`) | nothing to do: `functionCall.args` arrives as one object |

**How a broken Responses turn ends** (`endBroken` in `responses-turn.ts`, by the shared `broken-ending.ts`). Broken means: an error event, a dropped socket, or a body that ends with no terminal event (`response.completed`, `.done`, `.incomplete`, `.failed`, `error`, or `[DONE]`, which custom endpoints may send alone). A socket that drops AFTER a terminal event is a finished turn. The terminal event is read after the raw `providerChunk` hooks, like every other field: a hook that removes one leaves a broken turn, and a hook that makes one finishes it.

| what Claude Code holds | ending |
|---|---|
| no complete tool call, and an error that fails again on every attempt (policy refusal, billing, context overflow) | SSE `invalid_request_error`; an empty text block is opened and closed first when no block is finished |
| a complete tool call | `tool_use`; a cut call beside it stays open |
| visible text, or a finished text block of white space | `max_tokens`: Claude Code keeps the text and continues, at most 3 times |
| nothing visible (thinking does not count) | SSE `overloaded_error` or `api_error`: Claude Code asks again |

**Why the finished block.** Measured on 2.1.358: Claude Code sends the request again for an SSE error that arrives before any finished content block, whatever its type. After one, an empty text block included, `invalid_request_error` gives one request and the message on screen. The message is `<code>: <provider's message>`, or the `Context limit reached` text with its `/clear` advice for an overflow. Until this rule the parser wrote `[API Error: <code> <message>]` as assistant text ending `end_turn`: the error read as the model's answer, and stayed in the conversation as one.

Each of them calls `onApiError`, so stats and the usage ledger record a failure. A code-mode exec cut mid-input follows the same table. It was never a block and never ran, so only the text before it counts: visible text ends `max_tokens`, nothing visible ends with the SSE error.

## A note before a tool call is replayed as the provider sent it (`reasoning-cache.ts`)

On a classic Responses request, the reasoning items and assistant notes that came before a tool
call are sent back before that call in the provider's own order. A note keeps its `phase` when the
provider gave one; a note without one gets no `phase` key. The items are held in memory under the
tool call id Claude Code uses, at most 500 calls, and are gone after a restart. Each record names
its origin, the provider name and the wire model id (the `model` that `--model-params` sets, when it
sets one: that is the model sent), and only a request to the same origin uses it,
so `phase` never reaches a model that did not send it. The records are used only when their notes,
joined with one space, are exactly the text Claude Code sent back. A note is tied to the call that
starts after the note has finished. In every other case the body has the older shape: the whole
note first, without `phase`, then each call after its cached reasoning. Those cases are: no record,
another origin, changed text, text after the last call, a retried leg whose text was already shown,
and two notes with no visible block between them (hidden reasoning between them is not visible, so
Claude Code gets the two notes as one text block). Item ids are not restored, and neither is the
provider's original `call_` id: the call goes back under Claude Code's id. Code mode does not use
these records; its turn records already keep the items in order.

A message with no tool call (OpenAI sends `final_answer`) gets its `phase` back on the same terms.
When a response completes without a call, its notes, never its reasoning, are kept with their origin
in a map of their own, at most 500 messages, so they never push out a tool call's record. The key is
a sha256 of their text joined with one space. An incomplete, failed or cut-off response keeps none.
That includes a `response.done` whose `response.status` is not `completed` (an absent status counts
as completed) and a stream that ends with `[DONE]` alone. Another origin or any other text gets the
message as Claude Code sent it, without `phase`.

The history does not say which model wrote a message, so the text must identify the reply. An equal
text from another origin, or with other notes or phases, marks the entry ambiguous, in either order,
and nobody gets a label for that text while the entry lives. A reply without any `phase` leaves the
same mark, as a hash only. A reply that did not come through this recording (a model on another wire
format, a code-mode turn, a response that did not complete) leaves no mark, so an equal text of its
own can still get the label.

The cached reasoning of the older shape names its origin too. A reasoning item with
`encrypted_content` goes back only to the origin that made it: another host cannot read it, and it is
not proven that another model on the same host accepts it. After a switch of provider or model, or a
fallback hop in a routing chain, that item is left out and the rest of the message is unchanged; a
switch back replays it again. The body without it has the same shape as after a restart, when
nothing is cached. A reasoning item without `encrypted_content` (plaintext `reasoning_text`,
DeepSeek and DashScope) is replayed to every origin: any host can read it, and a host that refuses a
continued tool call without reasoning must not lose it. Code mode records its reasoning under the
same origin (`responses-leg.ts` for a function call, `code-mode/relay.ts` for a script's first
nested call), so a classic request to that origin after a code-mode turn still gets it.

## Codex tool calls: zero-delta arguments, the `parallel` wrapper, retry within the turn

`cx@` sessions (claudish provider `openai-codex`, the ChatGPT Codex backend) failed parallel tool
calls with `InputValidationError: … The required parameter 'file_path' is missing`. Three
mechanisms, each with its own evidence; the measurements are in
`ai-docs/reports/codex-parallel-wrapper-degeneration-2026-10.md` and the session evidence it cites.

### Zero-delta function calls

Since 2026-07-29 the Codex backend sends every MULTI-call turn with zero
`response.function_call_arguments.delta` events (100% of multi-call turns in the B replays). The
arguments exist only in `response.function_call_arguments.done` and in the `output_item.done`
item. The parser forwarded arguments only from deltas, so Claude Code got `{}`.

Each call now counts the bytes it forwarded (`forwardedBytes`) and keeps the `.done` string. At
`output_item.done` the final arguments are `.done ?? item.arguments ?? accumulator`:

| what the deltas carried | what goes out at `output_item.done` |
|---|---|
| nothing (Codex multi-call) | the final string as ONE `input_json_delta`; log `zero-delta function_call <name>: emitted <n> bytes from <done\|item>` |
| a strict prefix of the final string | the missing suffix only (logged) |
| the whole final string (native `openai@`, single-call Codex) | nothing more |
| something that is not a prefix | nothing more; log `done arguments diverge from streamed deltas for <name>` |

A buffered call (plan-mode Write/Edit) hands the final string to `onToolCall`, then one delta.
`BehaviorSession.repairToolCall` ignores an empty argument string: reading it as `{}` journalled
false `tool_call/ignored` entries.

### The `parallel` wrapper

About 1% of turns end with a function_call named `parallel` (the model's built-in
`multi_tool_use.parallel`), which no tool in the request declares. In every observed case its
arguments are a degenerate 41–96 KB string (`a.ts.tsaaa.ts.ts…`) that arrives in ONE burst after a
361–484 s keepalive-only stall, then `response.incomplete` `max_output_tokens`. The B experiment
found no request factor (effort low/medium, 4 tools, `strict:false`) significantly better
(Fisher p = 1.000), so the remedy is in claudish, not in the request.

`isParallelWrapperName(name, declaredNames)` is true for `parallel` / `multi_tool_use.parallel`
(optional `functions.` prefix) only when no tool Claude Code declared has that name, so a user tool
really called `parallel` is untouched. Such a call is HELD (no `content_block_start`), and the
pending reasoning moves into it. At `output_item.done`:

- a valid `{tool_uses:[{recipient_name, parameters}]}` becomes one tool_use block per entry (name
  `functions.`-stripped and decoded through `toolNameMap`, id `toolu_<call id>_p<k>`). The
  reasoning is remembered under the `_p0` id ONLY, so the next request replays it exactly once.
  No valid wrapper has ever been captured (the backend unpacks those itself), so this branch rests
  on the documented shape, not on a capture;
- anything else (unparseable, wrong shape, empty, or still held at `response.incomplete` or at the
  end of the stream) is degenerate and never reaches Claude Code. A wrapper judged degenerate at its
  `output_item.done` does not end the leg there: the leg keeps reading, emitting nothing, until the
  terminal event (at most `EXEC_DRAIN_MS = 10 s`, the exec's drain), because that event carries the
  usage the provider billed. In the V0-21 capture `response.incomplete` came six lines later with
  39,429 input and 32,000 output tokens, which an immediate stop dropped from the accounting.

There is no byte-level repetition detector: the degenerate string is never streamed, so a streaming
detector has nothing to observe on the real failure, and its low-diversity condition is met by
legitimate repetitive Write content.

### Retry within the turn

A degenerate leg is retried by re-sending the SAME body while the downstream message stays open
(`responses-turn.ts`); the next leg continues at the next block index on the same `ClaudeSseSink`.
`MAX_LEG_RETRIES = 2` (3 attempts). What is retried, and while the message holds what:

| trigger | retried while | wait before the retry |
|---|---|---|
| degenerate wrapper, stall | no tool_use was started (repeated commentary is possible, cosmetic, logged) | none |
| transient error event, dropped socket, body with no terminal event, no content for the limit after the first output | no tool_use was started and no text is visible; closed thinking is allowed | 3 s, then 15 s, ended at once when the client leaves |

A started tool_use is never followed by a retry: re-emitting could run a side-effecting Bash twice. A failure that is not retried, or that outlived its retries, takes the ending table of the previous section; the messages are `degenerate parallel tool wrapper after 3 attempts`, `no output for 300 s after 3 attempts`, `<code>: <message> (after 3 attempts)`. A turn that recovered is a success: `onApiError` does not fire, `leg_retries` counts it.

Log: `[ResponsesTurn] <stall 150s|degenerate NB> — retry k/2`.

**Why the parser layer, and nowhere else.** Not 7b: the status is already flushed. Not
`FallbackHandler`: a model fault must never move a subscription user onto a metered hop. Not the
transport. After the flush every failure ends by the ending table; no status is invented, no
network-recovery hold starts, and the five auth sites are untouched.

**Legs 2..n** come from `createLegIssuer` (`handlers/shared/responses-leg-issuer.ts`), built in
`handle()` from THIS request's header builder, current body (after parameter recovery) and
transport hooks. Per leg: `refreshAuth`, and when the returned binding's arm or account differs
from the turn's (`isSameCredentialSilo`), stop ("Codex sign-in changed during the turn") rather
than continue on another credential silo (`openai-codex` returns a binding from `refreshAuth` and
`forceRefreshAuth`; a transport that returns none keeps the no-binding path, identical to the
primary fetch, and the primary 401 retry applies the same check before it resends the body); its
own `deadlineClamp` ceiling merged with the turn signal (the primary's clamp is disarmed at
headers and bounds nothing later); one `forceRefreshAuth` re-fetch on 401; any
other non-200 → SSE `error` carrying the status and the first 500 body bytes (`HTTP 429 on retry
leg 2: …`), no parameter recovery; the 7b settle, abortable; a throw is classified for the log only.
The previous leg's reader is cancelled (awaited) first, so two upstream streams never overlap.

**Usage.** Each leg reads its own usage, including `input_tokens_details.cached_tokens`. At turn
end, in this order: `onExtraBilledInput` (input of EARLIER legs that reported usage) →
`TokenTracker.addBilledInputTokens` (cost and billed input only, never the context figures, same
cache clamp as `update()`); `onTurnSummary`; then `onTokenUpdate(final leg's input, every leg's
output, final leg's cached count)`, which fires the request's ONE stats record, so it already
contains both. Each earlier leg was a separate request the provider billed in full. On the default
stall scope (subscription) this is $0. StatsEvent `leg_retries` (absent when 0) is pushed in
`eventToLogRecord` as `llm.leg_retries`.

### The stall guard (`stall-guard.ts`)

It covers the wait before a leg's first output only. Silence after that has the limit of "A stream that
stays open and sends no content".

The leak's keepalive-only wait (361–484 s) is not bounded by `API_TIMEOUT_MS`, which does not bound
a flushed, pinging stream (the leak ran 472 s). A leg with no output-bearing event
(`output_item.added` of any type, or any `*.delta`; NOT `created`, `in_progress`, keepalives,
metadata) within the threshold after its RESPONSE HEADERS is cut off and retried like a degenerate
leg.

| sample (all `openai-codex`, ChatGPT backend) | n | headers → first output item |
|---|---|---|
| real sessions, 19 debug logs, 2026-07-15..10-16 | 8,239 | p50 1.2 s, p90 3.6 s, p99 8.5 s, p99.9 28.3 s, healthy max 61.7 s |
| B experiment, healthy legs | 297 | max 7.38 s (from `response.created`) |
| leaks | 4 | 361 s, 456 s, 484.5 s, > 150 s (aborted) |

The clock starts at the headers, not at `response.created`: in the 61.7 s legs the backend held
`response.created` until the first item. ComposedHandler stamps it where the 200 arrives and again
on each 7b re-issue, so the 12 s sniff window counts against the guard. Thresholds: 150 s for
attempts 1..n-1 (2.4× the healthy max, 2.4× below the fastest leak), 300 s for the final attempt
(4.9× the healthy max, still below the fastest leak). Worst case 150 + 150 + 300 s, against an
unbounded wait; a single stall costs ~150 s plus one healthy leg, against 361–484 s.

**Scope.** The data is from the ChatGPT backend only, so the default is exactly that: claudish
provider `openai-codex` AND the arm that signs this request is `oauth` (the request's
`binding.auth.arm`, from the binding `refreshAuth` returned at 5b). Native `openai@`, the
`openai-codex` api-key arm and custom `responses` endpoints are unarmed unless
`CLAUDISH_RESPONSES_STALL_MS` is set: > 0 arms it everywhere (final attempt 2×), `0` disarms it
everywhere.

### Downstream cancel

`cancel()` on the downstream stream (Claude Code disconnected, aborted, timed out) used to stop only
the ping, and the upstream response kept streaming to completion with nobody reading it. Now the
sink aborts the turn's `AbortController`: the leg cancels its reader, the signal reaches
`issueLeg` (a leg fetch or 7b backoff in progress is aborted), and the driver issues nothing more.
Usage is recorded after a cancel only if a leg had already reported it (what was billed is billed).

## A non-streamed turn that ends in an SSE error (`collect-sse-message.ts`)

`sseResponseToJson` folds every ComposedHandler stream into one JSON message for a request with
`stream` absent or false (`/compact`). It had no `error` case: a stream that ended on an SSE
`error` came back as 200 with partial or empty-input content and an inferred `stop_reason`, while
the streamed form of the same failure made Claude Code discard the message and retry.

Now, when the folded stream carried an SSE `error`, every collected block is discarded and the
answer is the Anthropic error body `{type:"error", error:{type, message}}` with the status the
Messages API defines for that type (`invalid_request_error` 400, `permission_error` 403,
`rate_limit_error` 429, `api_error` 500, `overloaded_error` 529, any other 500) and the header `x-claudish-stream-failure: 1`. This is the
error the event declares, not an upstream status claim, so `extractUpstreamStatus` does not apply.

A tool block that never got its `content_block_stop` is left out: kept, it would become a valid call
with input `{}`. A stream with neither a stop reason nor `message_stop` is `tool_use` when a complete
call arrived, `max_tokens` when text did, and otherwise an `api_error`, never an empty `end_turn`.

**Scope is every parser, deliberately.** openai-responses-sse, openai-sse, gemini-sse,
ollama-jsonl, devin-connect and anthropic-sse all emit SSE `error` from their terminal failure path,
so the contract reaches all of them: the non-streamed 200-with-partial-content was the
inconsistent case, not the new one.

**Why a marker.** A stream-failure answer is not a provider's verdict on the request and must never
advance a routing chain. A status cannot hold it, because `isRetryableError` reads quota wording
before any status and a retry leg's error quotes the upstream body. So `FallbackHandler.handle`
returns it verbatim before reading the body (beside the recovery marker), and `isRetryableError`
returns `false` for it above the wording match. Unforgeable for the recovery marker's reason: the
collector builds a new `Response` whose headers start empty. See `network-recovery.md`, "A third
marker".

## The remap has a downstream reader: `upstream_status` (v7.62.0, #148)

Inside claudish a terminal refusal is a 400 carrying `upstream_status`; the client gets another
status, chosen at the outer edge (`client-status.ts`, below). The 400 is wrong for anything
downstream that still has a decision to make from the status. `FallbackHandler.isRetryableError`
is exactly that: every candidate in a chain IS a `ComposedHandler`, so by the time
the fallback inspects a response the 401/403/terminal-429 has already become a 400.
It fell into the model-not-found branch, matched none of its phrases, and **stopped
the chain at the first provider** — inverting the intent exactly, since "terminal"
means *this* provider will not recover on retry, which is precisely when the next
one should be tried. The errors that most warrant a fallback were the only ones that
could no longer trigger one.

The true status was already on the wire as `error.upstream_status`, attached at the
single remap site. `extractUpstreamStatus` is shared from `anthropic-error.ts` now
rather than living as a private copy in `probe-live.ts`, because two private readers
of one wire field is how they drift.

Three properties keep this safe:

- **Strictly ADDITIVE.** It only turns a `false` into a `true`, and only for
  401/403/402/429. A remapped 400 carrying an upstream 400 falls through to the
  unchanged branches, so nothing that used to surface can now be swallowed by a
  chain advance.
- **A pinned single provider cannot be affected at all.** `proxy-server.ts` builds
  `candidates.length > 1 ? new FallbackHandler(candidates) : candidates[0].handler`,
  so an explicit `provider@model` spec resolves to one candidate and never
  constructs a `FallbackHandler`. There is no chain to advance along, which is what
  makes "could this silently move someone onto per-token billing?" answerable with
  *structurally no* rather than with a heuristic.
- **The quota half was already fixed** by `hasQuotaExhaustionWording` in v7.40.0,
  which is wording-based precisely because the status has been remapped by then.
  This closes the auth half: a revoked or rotated key, where the wording check has
  nothing to match on.

### "Out of credit" and "plan limit reached" are two different facts

`quota-exhaustion.ts` holds two phrase families, not one list. `BALANCE_PHRASES`
means the account cannot be billed and the remedy is to pay; `PLAN_LIMIT_PHRASES`
means a flat-rate allowance is spent and the remedy is to wait or upgrade.
`EXHAUSTION_PHRASES` is their union, so `hasQuotaExhaustionWording` and every
caller of it behave exactly as before — the split only adds
`hasPlanLimitWording`, which `probe-live.ts` uses to choose between the
`out-of-credit` and `plan-limit` probe states.

Balance wins ties: a body carrying both families is a payment problem with plan
wording next to it, and "pay" is the safer of the two instructions to give.

Two live 429s, measured the same afternoon, are why the distinction exists:

| Provider | Body | State |
|---|---|---|
| MiniMax Coding | `Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)` | `plan-limit` |
| GLM (metered) | `Insufficient balance or no resource package. Please recharge.` | `out-of-credit` |

Both rendered as `out of credit` before. For a flat-rate subscriber that is
actively misleading — it sends someone to a billing page to fix a plan that is
working and resets on its own.

The provider's own sentence is the diagnosis, so it must survive to the screen.
`extractErrorMessage`'s cap is therefore sized for the WIDEST consumer (400
chars), not the narrowest: every consumer already bounds itself — the probe row
clips to its column, the TUI detail panel wraps to 2 lines, and
`probe-results-printer` word-wraps to `MAX_ERROR_LINES`. At its old 160 the cap
was no longer protecting a layout, only deleting the remedy from the end of the
MiniMax sentence.

**`exhaustedChainStatus` had the same defect, and fixing the first one exposed it.**
It read `e.status` to decide whether a whole chain failed transiently, and by then
the remap may have rewritten that to 400 — so it was asking a number that no longer
says. The wording check covered the common case *by accident* (a spent plan says so
in words that survive the remap), while a bare `Too Many Requests` came out as a
terminal 400 where Claude Code's retry loop was the actual remedy. It only became
reachable because `isRetryableError` now advances the chain: before, a remapped 429
with no quota wording stopped at candidate 1 and exhaustion was never reached. Both
now recover `upstream_status`, scoped to 429/503 — exactly the set already treated
as transient for un-remapped statuses, so the rule became independent of whether a
remap happened rather than gaining a new special case.

The general lesson: **any code that branches on an HTTP status downstream of the
remap is suspect.** Grep for `status ===` under `handlers/` before assuming a new
one is safe.

### The status is not always enough: `x-claudish-recovery` (network recovery, Tier 2)

There is now one response `FallbackHandler` must treat specially **before it looks
at a status or a body at all**: the 503 an exhausted tier-1 connection hold hands
back so Claude Code will re-POST (`handlers/shared/recovery-marker.ts`).

The status cannot hold the chain: since 2026-09-24 `isRetryableError` ADVANCES on an
upstream 502/503/504 (next section), so the marker is the only thing that keeps a
recovery 503 in place. Even before that, when a 503 stopped the chain on status
alone, the status was not enough, twice:

- **`isRetryableError`'s FIRST statement is `hasQuotaExhaustionWording(errorBody)`**,
  status-agnostic on purpose (it exists *because* of the remap above), and its list
  carries the bare substring `"quota"`. A 503 whose MESSAGE happened to contain that
  word advanced the chain — and per CLAUDE.md's standing invariant, advancing off a
  `SUBSCRIPTION_PROVIDERS` candidate onto a metered one quotes real money, during an
  outage, for a fault no provider caused.
- **`exhaustedChainStatus` could demote it.** With an earlier candidate already
  failed, a non-retryable response goes to `formatCombinedError`, whose status is 503
  only if EVERY accumulated error is transient. One earlier auth/404 turns our 503
  into a terminal 400 and the client never re-POSTs.

So the marker is a **header**, checked in two independent places: `handle()` returns
a marked response VERBATIM before reading the body (which is what defeats the
combining), and `isRetryableError` returns `false` on it ABOVE the quota match
(which is what defeats the wording). The second is unreachable in the shipped call
graph and is kept anyway, so the guarantee belongs to the decision rather than to one
call site.

**Order is the property, not presence.** Moving the marker check below the quota
match — present, but late — is a live billing bug, and is mutation-covered as one.

It cannot be forged: every non-ok exit from `ComposedHandler` is `c.json(...)`, which
builds headers from nothing, and the only path that copies upstream headers verbatim
(`stream-head-sniffer.ts`'s `replayResponse()`) runs after `!response.ok` has already
returned, i.e. on a 200. **If a future edit ever returns an upstream `Response` object
on a non-ok path, the marker must be stripped there.**

Evidence, including the live chain runs and the mutation set:
`ai-docs/reports/network-recovery-phase4-status-flip-20260911.md`.

### An unavailable endpoint advances the chain (2026-09-24)

A bare `grok-4.7` failed on every request while OpenCode Zen Go, its first candidate,
answered `503 {"type":"server_error","message":"Upstream request failed: Endpoint is
unavailable."}`. `--probe grok-4.7` in the same minute showed the five candidates behind it
answering (Grok Build, xAI, OpenRouter, OpenCode Zen, Poe). `isRetryableError` had no
502/503/504 branch, so the first attempt's 503 was returned as-is with no `[Fallback]` line,
and Claude Code's retry loop re-sent the same chain to the same dead hop, ten times.

The exclusion rested on "a 503 cannot silently switch the user off a pinned model". A pinned
`provider@model` builds no `FallbackHandler`, so inside a chain that protected nothing. Now:

- `isRetryableError` returns `true` for 502, 503 and 504. A plain 500 still stops the chain
  unless it carries billing wording: it can carry account state, and it is the one 5xx a
  request's own payload can provoke on every provider alike.
- `exhaustedChainStatus` counts 502 and 504 as transient beside 429 and 503, so a chain in
  which every hop was unavailable still ends retryable (503), as the single 502 that used to be
  returned as-is did.
- A chain whose EVERY hop is out of allowance is final. `isSpentAllowance` (`fallback-handler.ts`)
  needs two signs: the hop answered with claudish's terminal remap (a 400 that carries
  `upstream_status`), and the provider's own words name an allowance
  (`hasQuotaExhaustionWording`). A per-minute limit the transport or `isTerminal429` judged short is
  still a raw 429, so the first sign is missing; a rejected key lacks the second. The combined
  answer is then the shape one spent hop has, a 400 with `upstream_status: 429`, and its message
  names each provider with its own words, reset time included. One hop with a short limit, an
  unavailable endpoint or an unclear 429 keeps the chain at 503. A hop that could not be reached
  (a thrown fault) keeps it at 400, as before. Limit of the rule: a transport without
  `classifyTerminalError` is judged by `isTerminal429`, which reads words only, so a short 429 that
  says "quota" counts as spent there, for one hop and for a chain alike.
- Unchanged, and the reason this is safe: claudish's own connection verdicts
  (`x-claudish-recovery` on the 503 arm, `x-claudish-connection-error` on the 400 arm) are
  checked before any status, in `handle()` and on `isRetryableError`'s first line. A network
  outage on this machine still holds the chain.
- Changed on purpose: the stream sniffers' exhaustion 503 (overloaded after 3s → 15s → 30s of
  retries) now advances a bare-name chain instead of returning to Claude Code.
- Except when a retry could not REACH the provider. `settleResponsesStreamHead` and
  `settleDevinStreamHead` return `exhausted` with `unreachable: true` when `reissue()` throws,
  and the caller adds `x-claudish-connection-error` to that 503, so the chain holds. Without it a
  DNS or connection failure on a Codex subscription hop advanced onto a metered OpenAI hop
  (found by the 10.3.0 release review, source-traced; the status alone could not tell a
  connection fault from an overload).

### A subscription's credential failure (2026-10-16, replaced 2026-10-21)

The `upstream_status` recovery above made a remapped 401/403 advance the chain, on the reasoning
that a revoked key on one provider is exactly when the next should be tried. For a SUBSCRIPTION
that reasoning bills money: a user whose Kimi Code, Grok Build or Zen Go login had expired was
walked onto the next hop, usually metered, and never told to log in. Jack's decision: a terminal
credential failure of any subscription provider stops with its message, and a transient fault
never becomes a 401. This narrows the "strictly additive" property for exactly that case.

**Amended 2026-10-20: the chain moves on to the other SUBSCRIPTIONS, never to a metered hop.**
The Bench run of that day (`ai-docs/reports/recommended-models-bench-run-20261020.md`) showed the
stop costing availability the rule was never meant to cost: a bare `glm-5.3` whose Zen Go key had
expired stopped dead although the Qwen Token Plan, also a subscription, was two hops later. Jack:
"it should not go to metered providers, but that models has native subscription". So after a
subscription candidate's terminal verdict (or a headerless 401/403 credential rejection,
`isSubscriptionCredentialRejection`), `FallbackHandler.handle` skips every metered candidate and
tries only the remaining subscription ones. Any failure of those is logged and passed over; if none
serves, the answer is the FIRST rejection's response unchanged (its status, verdict header and
"log in" message), never a combined `all_providers_failed`. An explicit spec (`zengo@glm-5.3`) has
one candidate, so it still stops. A transient verdict, and a terminal verdict from a metered
candidate, still return at once.

**Replaced 2026-10-21: the chain moves on to its next hop, metered included.** The preflight run of
that day (`ai-docs/reports/model-failures-2026-10-21.md`, D7) showed what the subscription-only
rule cost: one expired subscription key blocked every metered hop of the chain, although the user
had configured those keys. Jack: an expired key must not block the chain; a configured metered key
is consent to be billed by it. So a subscription candidate's terminal verdict (or a headerless
401/403 credential rejection, `isSubscriptionCredentialRejection`) is retryable:
`isRetryableError` returns `true` for both, and `FallbackHandler.handle` advances to the next hop
whatever it bills. `announceCredentialRejection` says so on stderr once per (provider uid,
upstream status) per process, and in the log every time:

```
[claudish] Kimi Coding rejected its credential (401: Invalid token) — moving to OpenRouter (metered, billed per token). The Kimi Coding login was rejected (HTTP 401). Run `claudish login kimi` to sign in again.
```

The next hop's billing comes from `isSubscriptionProvider` on its uid; a hop with no uid reads
metered. When every hop fails, the answer is the usual combined `all_providers_failed`, with the
first rejection's message appended to `error.message` (the per-attempt list clips at 200
characters, which cut the login line off). When the rejection was the only failure, its own
response is returned unchanged. Unchanged and still ahead of this rule: connection verdicts, the
recovery hold and stream failures return before any credential reading, so a network fault never
walks onto metered billing; a transient verdict returns at once. Billing follows the signing arm
of the hop that served. Tests: `fallback-handler.subscription-only.test.ts`,
`fallback-handler.muse-code.test.ts`, `fallback-handler.credential-advance.test.ts`.

**Extended 2026-11-12: a metered hop's rejected key advances too.** Until then a terminal verdict
from a metered native API or gateway still returned at once. A live run of claudish 14.20.1 with a
wrong `DASHSCOPE_API_KEY` and a valid `OPENROUTER_API_KEY` failed `qwen3.8-max` with
`API Error: 400 Qwen-payg error (HTTP 401)`, although OpenRouter, later in the chain, would have
served. Jack chose "advance, warn loudly" over keeping the stop and over dropping the key for the
session. So `decideHopFailure` and `isRetryableError` no longer read the hop's billing: a terminal
verdict, or a headerless 401/403 credential rejection (`isRejectedCredentialAnswer`), advances on
every tier with the same `announceCredentialRejection` notice. What still stops is unchanged: a
connection fault (even one carrying a terminal verdict), the recovery hold, a stream failure and a
transient verdict. The Codex metered-signing backstop (accounts E17) still refuses to sign; its
terminal 400 now moves the chain to the next hop instead of ending the request. The predicate the
two paragraphs above name, `isSubscriptionCredentialRejection`, became `isRejectedCredentialAnswer`
with no billing argument, and the hop reason `subscription-credential-rejected` became
`credential-rejected`. Rule RB-32 in `routing-rulebook.md` states the result.
`ComposedHandler` now sets the terminal verdict on a credential rejection on every tier, not only
on a subscription. It must: it reads the raw upstream body, and after the remap to 400 a 403 bad
key and a 403 `RegionError` look alike, so `isRejectedCredentialAnswer` accepts only a raw 403. A
metered 403 bad key without the header advanced as a plain retryable failure, with no notice
(`composed-handler-metered-verdict.test.ts`).

**The verdict rides a header, `x-claudish-auth-verdict`** (`terminal` or `transient`), from
`handlers/shared/auth-failure.ts`. The status cannot carry it: inside claudish a terminal failure is a 400
(Claude Code gets a 424, `client-status.ts`), and a 400 with `upstream_status: 401` is precisely what the
recovery above reads as retryable. `isRetryableError` checks the verdict right after the
connection verdict, BEFORE the quota wording and the `upstream_status` recovery. It cannot be
forged for the same reason `x-claudish-recovery` cannot: every non-ok `ComposedHandler` exit is a
`c.json(...)`.

One classifier, `classifyAuthFailure(err)`, reads only fields a credential path sets on purpose,
in one order:

| Kind | Read from | Answer (`respondAuthFailure`) |
|---|---|---|
| connection | `classifyConnectionError` | none; the caller runs connection recovery first |
| terminal | `err.terminal === true` | 400 `invalid_request_error`, verdict `terminal`, `upstream_status` kept |
| transient | `upstreamStatus` 429 or 5xx, or `transient: true` | 429 for a 429, otherwise 503, verdict `transient` |
| unknown, subscription | anything else | 503 `overloaded_error`, verdict `transient` (retried on the same hop, never walked) |
| unknown, metered | anything else | 401 at `refreshAuth` and `forceRefreshAuth` only; other sites rethrow |

**The rule: a dead or unsubscribed credential is a terminal 400 (an explicit spec stops on it; a
chain moves past a subscription's, above); an unclassified failure is a retryable 503.** It holds because the PRODUCERS say what their failure
is, through `auth/credentials/credential-error.ts` (`d86e3d86`): a missing login or a rejected
grant is `terminalCredentialError`, a token host's 429/5xx is `credentialHttpError` (transient,
with its `upstreamStatus`). Kimi's "No Kimi OAuth credentials found. Please run `claudish login
kimi` first." is therefore `terminal`, not `unknown`. What is still `unknown` is a failure nobody
classified, and for a subscription the conservative answer is retry: stopping a working plan with a
login instruction because a token host blinked is the worse error. (An earlier cut answered
`unknown` as terminal; it turned Grok's token-host 503 into a fatal "run `claudish login grok`".)

The producers that must keep this contract, and the first place a NEW subscription provider must
follow it: `auth/grok-oauth.ts`, `providers/grok/grok-credentials.ts`, `auth/kimi-oauth.ts`,
`auth/codex-oauth.ts`, `auth/antigravity-token.ts` (both the expiry and the forced refresh),
`auth/antigravity-user.ts`, `auth/oauth-manager.ts` (missing login), and the Muse Code mint and
core (`providers/meta-muse/`). A TRANSPORT must not swallow what they throw: a catch that returns
normally hands ComposedHandler nothing to classify (CLAUDE.md's transport-catch invariant). The
Codex and Kimi Code transports each had one, and both now rethrow (`ecbb92d1`, `2bf1f736`).

All five auth sites in `composed-handler.ts` (`refreshAuth`, `getHeaders`, the primary fetch, the
parameter-recovery re-fetch, `forceRefreshAuth`) use it, and so does a `recoverConnection` that
throws a non-connection error (`c6a7b4a5`). `settleAuthRetry` answers a 401/403 after a refresh as
terminal when the provider is a subscription or `classifyTerminalError` says so, and leaves every
other status alone, so Antigravity's terminal 429 is unchanged.

**Not every 401/403 is a credential verdict** (`isCredentialRejection`, `a5a29f36`). The first
cut read the status alone and stopped three answers that must keep advancing:

| Body | Measured | Why it advances |
|---|---|---|
| Zen Go `401 "Model deepseek-v4-pro-0813 is not supported"` | 2026-08-18, same key serving `kimi-k3` with 200 | the model, not the credential (`hasModelUnsupportedWording`) |
| Kimi Code `403 "You've reached your usage limit for this billing cycle"` | `quota-exhaustion.ts` | a spent allowance, which advances with its per-token warning |
| Zen Go `403 {"error":{"type":"RegionError",…}}` | 2026-08-19 | the provider's own error type names a region |

`FallbackHandler`'s subscription rule, the generic remap's verdict header and `settleAuthRetry` all
ask the same predicate. A spent allowance still advances because the quota wording is checked
before the subscription 401 rule. An `"Invalid API key."` 401 or 403 is still a rejection.

`FallbackCandidate.provider` now carries the claudish provider uid. `isRetryableError` used to
receive the candidate's DISPLAY name, and `isSubscriptionProvider("Kimi Coding")` is false.

### The hop decision is one function (`handlers/shared/hop-decision.ts`)

What `FallbackHandler.handle` does after a hop that did not answer `ok` is the pure function
`decideHopFailure`, with `isRetryableError`, `isRejectedCredentialAnswer` and `isProvider`
beside it (`fallback-handler.ts` re-exports them). Its reasons, in the handler's order:
`recovery-hold`, `stream-failure`, `credential-hold` (a transient verdict, or a verdict on a
connection fault: stop, response verbatim); `credential-rejected` (a terminal verdict or a rejected
key in the body, on EVERY tier: advance, announced with the next hop's billing); `retryable`
(advance) and `non-retryable` (stop); and `thrown` (advance), which the handler's `catch` asks for.
No reason reads the hop's billing: until 2026-11-12 a terminal verdict advanced only on a
subscription hop and held on a metered one, so a wrong DashScope key failed a request that
OpenRouter, next in the chain with a valid key, would have served (measured live; owner decision
2026-11-12, "advance, warn loudly"). A spent allowance or balance advances as `retryable` and is
announced by `announceSpentAllowance`, which names how the spent hop and the next hop each bill and
the spent provider's own shortcut to pin it. It lives in its own module so
the probe can import it without loading `composed-handler.ts`: `probeLink` sets
`ProbeResult.chainAction` from it, and MCP `preflight` walks a model's routing chain by it
(`mcp-sessions.md`). A second copy of the rule is how preflight once said "drop or replace" for a
model whose later hop served (D6). `handle()` now reads the error body from a clone before deciding,
also for the three verbatim stops; each is claudish's own small JSON body and is still returned as is.

A probe pins one hop, so no `FallbackHandler` catches a hop that throws: the `/v1/messages` route's
catch answers 500 with the error text (a pinned hop's throw never reaches `app.onError`, measured).
That 500 carries `x-claudish-unhandled-error: 1` when the resolved handler itself threw, and so does
`app.onError`'s; `probeLink` maps the marker to `advance / thrown`, which is what the runtime does
with a throw inside a chain. A malformed body or a terminal routing failure is not marked. The header
changes nothing for Claude Code (same status, body and envelope).

## The status Claude Code gets: `client-status.ts`

Claude Code reads a 400 as a request it can repair and re-sends it with features removed. Measured
on 2.1.358 for one refused turn:

| answer | `-p` | interactive |
|---|---|---|
| 400 | 4 requests, features removed | 10 requests, features removed |
| 403 | 1 | 2, the second without `dangerous-tool-use` |
| 402, 424 | 1 | 1, all features kept, the provider's message shown |
| 429 + `x-should-retry: false` | 1 | 1, "Request rejected (429)" and the message |

So `withClientStatus` rewrites the status once, at the outer edge of `POST /v1/messages`
(`proxy-server.ts`), after the handler, the routing chain, the hooks and the advisor wrapper have
answered. The body does not change.

| the 400 carries | Claude Code gets |
|---|---|
| `upstream_status` 401, 402 or 403 | 424 |
| `upstream_status` 429 (a spent allowance, of one hop or of every hop of a chain) | 429 with `x-should-retry: false` |
| type `all_providers_failed` (any other exhausted chain that is not retryable) | 424 |
| `x-claudish-connection-error: 1` | 424 |
| `x-claudish-stream-failure: 1` (a non-streamed turn whose stream ended in a terminal SSE error) | 424 |

- **Never 401.** Claude Code takes a 401 for a failure of its own login.
- **Everything inside claudish still sees the 400.** `extractUpstreamStatus`, `decideHopFailure`,
  `exhaustedChainStatus` and the hooks run before the edge. A request with
  `x-claudish-no-recovery` (the probe, the advisor) gets the 400 too.
- **Left alone:** a context overflow (Claude Code recognises `prompt is too long`), a real upstream
  400, every status other than 400 (the markers' 503s included), a 400 claudish builds without one
  of the five signs (no credential, no route, a refused marker), and Anthropic's own answers, which
  carry none of them.
- A request answered to a client that is not Claude Code (`claudish serve`) goes through the same
  edge and gets the same JSON error body.

Tests: `handlers/shared/client-status.test.ts`, through a real proxy. Measurements:
[`../reports/claude-code-status-and-broken-stream-handling-20261230.md`](../reports/claude-code-status-and-broken-stream-handling-20261230.md).

## The catalog's endpoint contract has two halves (v9.0.7)

> **Superseded (10.5.0).** The gate, the name rule and the model-level `tokenParam` read
> described here are deleted. Every request is now built from its connection's `wire`
> ([`wire.md`](wire.md)). Kept for the history of why reading half a contract is worse
> than reading none.

`gpt-6-astra` was in the catalog and could not run. The child exited 1 on

```
400 unknown_parameter — "Unknown parameter: 'max_output_tokens'."
```

`max_output_tokens` is not a wrong parameter. It is the RESPONSES spelling, and
the catalog says so in the same record that names it:

```json
{ "modelId": "gpt-6-astra",
  "endpoints": { "openai": { "api": "responses",
                             "toolsWithReasoning": "requires-responses" } },
  "tokenParam": "max_output_tokens" }
```

claudish read `tokenParam` (in `OpenAIAPIFormat.tokenParamName`) and ignored
`endpoints.openai.api`. `lookupModelEndpoint` had been written for that field
and had **never had a caller**. So the request carried the Responses parameter
name to the Chat Completions endpoint.

Reading one half is worse than reading neither. Had the gate ignored
`tokenParam` too, the name rule would have guessed `max_tokens` and the request
would have been merely suboptimal instead of rejected. A parameter name is only
meaningful against the API it belongs to, so the two fields must be read
together or not at all.

**Why the name rule could not survive.** `requiresResponsesApi` decided the wire
API from `/^gpt-5\.6/ || includes("codex")`. `gpt-6-astra` shipped 2026-09-03
and matches neither. This is the failure mode CLAUDE.md names — *a default is a
rule, never a pinned id* — arriving on a schedule nobody controls: the rule was
correct when written and was falsified by a release. The gate now reads the
catalog first and keeps the name rule as the cold-cache fallback, the same
catalog-first shape `tokenParamName` already used for the sibling question.

**The catalog may only WIDEN that gate, never narrow it.**
`OpenAIProviderTransport.getEndpoint()` independently forces `/v1/responses` for
any name containing `codex`. A catalog record that said "chat completions" for
such an id would put an `OpenAIAPIFormat` body on a Responses endpoint — the
same format/endpoint split the Zen Go MiniMax bug produced, in the other
direction. The name rule therefore stays an unconditional `||`.

### A hint that infers must not outrank a body that states

The same 400 was rendered as:

```
Input too large. Reduce message history or use a larger-context model.
```

for a 6.7 KB prompt against a 1.05M window. `getRecoveryHint`'s 400 branch
detects an oversized prompt with `lower.includes("token")`, and OpenAI's
parameter NAMES contain that word — `max_output_tokens`,
`max_completion_tokens`. So a parameter rejection matched the size test and the
advice contradicted the body printed beside it on the same line. A reader
following it would shrink a prompt that was never the problem.

`isRequestShapeError` (`handlers/shared/request-shape.ts`) now runs first and
reads the provider's own `code`. It is deliberately narrow: a genuine overflow
names a LENGTH, not a parameter (`context_length_exceeded`, "maximum context
length is N tokens"), so widening the predicate is how the size hint — which
still has to work — gets broken.

This is the third entry in this file where a heuristic talked over a provider
that had already stated the fact, after `RegionError`'s link and MiniMax's plan
wording. The general lesson: **when the provider ships a structured `code`,
branch on it before pattern-matching its prose.** Prose heuristics are for
providers that give you nothing else.

A value below a minimum is the same trap with another code. OpenAI's Responses API
answers `max_output_tokens: 1` with `integer_below_min_value` ("integer below
minimum value. Expected a value >= 16"), and the parameter's name again matched the
size test. `isBelowMinimumError` runs before that test, and
`isContextOverflowError` excludes it. An overflow can mention a minimum too, so the
structured code decides first in either direction; when the body has no code,
overflow wording wins.

Note the status here is safe to branch on: `getRecoveryHint` is called with the
raw `response.status` at the upstream error site, upstream of the remap
described above.

## A tool `pattern` is validated by the provider, in Python (v9.0.8, `format/openai-tools.ts`)

OpenAI checks every tool schema's `pattern` as JSON Schema `format: "regex"`, and
the checker compiles the value in Python. Claude Code 2.1.266 added the `Artifact`
tool, whose `field` property carries:

```
^(?!__.*__$)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}"\\./[\]]{1,200}$
```

Every `cx@` session then died on its FIRST request, before any model ran:

```
HTTP 400 invalid_request_error, code invalid_function_parameters, param tools[1].parameters
"Invalid schema for function 'Artifact': '...' is not a 'regex'."
```

Measured against `python3 -c "import re"`, one construct at a time:

| pattern | Python `re` |
|---|---|
| the full Artifact one | `bad escape \p` |
| its `(?!__.*__$)` lookahead alone | compiles |
| `^[^\p{Cc}]{1,200}$` alone | `bad escape \p` |

So the Unicode property escape is the whole cause, and the lookahead is innocent.
That matters for the shape of the fix: "strip every `pattern`" throws away working
constraints, and "strip lookarounds" fixes nothing. `isPortablePattern` instead
allows only the escape letters Python's `re` knows (`\A \b \B \d \D \s \S \w \W \Z`,
the character escapes, `\x \u \U \N`), plus every non-letter escape and every digit
backreference. It also rejects a bare `(?<name>)`, which Python spells `(?P<name>)`,
while allowing the `(?<=` and `(?<!` lookbehinds.

Dropping is right because a `pattern` is ADVISORY — it steers the model, and the
harness re-validates the tool call on arrival. An unportable one is not advisory: it
fails the whole request. The costs are asymmetric, so a pattern that cannot be
proven portable is not sent.

Two things this uncovered:

1. `openrouter-api-format.ts` had its own `convertTools` calling `removeUriFormat`
   directly, so it skipped the top-level `oneOf` collapse, the never-undefined
   `parameters` guard, and this strip. It now calls the shared
   `convertToolsToOpenAI`. OpenRouter forwards to OpenAI models and inherits the
   same validator, so the divergent copy was a latent second instance of this bug.
2. The strip's log line is invisible in the default session log. `log()` writes to
   the always-on structural log only through `isStructuralLogWorthy`, a whitelist.
   Use `-d` / `--debug-claudish` (which writes `./logs/`), not `--debug` — the
   latter is passed through to Claude Code and tells you nothing about the proxy.

## Who signs a native request: `NativeSigning` (`handlers/shared/anthropic-forward.ts`)

The native passthrough (`NativeHandler`, `count_tokens`, the classifier passthrough) forwards
Claude Code's own request to Anthropic. Which credential goes out is one rule, `NativeSigning`,
applied in `buildForwardRequest`:

| Kind | Used for | What is sent |
|---|---|---|
| `inbound` | every launch that is not a Claude launch and maps no Claude model: plain `--monitor`, `--anthropic-api-billing` (unpinned), a foreign main model with no Claude tier, `serve` under the API-billing opt-in | the credential pair as it arrived; a Claude login bearer drops an `x-api-key` beside it; a request with neither header gets the fallback key (this process's key, else `ANTHROPIC_API_KEY` through the credential authority's `native-anthropic`, which is the read-at-use `anthropic` provider under a second name: env, config, Keychain, 1Password, never written into `process.env`; `ANTHROPIC_AUTH_TOKEN` is never sent as `x-api-key`) |
| `login-only` | the Claude subscription: a top-level `claude@` launch; a launch whose main model or any tier is a bare Claude name, without `--anthropic-api-billing`, a foreign main model included; a launch pinned by `claudeSubscriptionPin` whatever the opt-in says (a `claude@` tier, a pane child given `claude@`, `run_prompt`'s print child for `claude@`, which gets `--claude-subscription-pin`); `serve` without the API-billing opt-in (`serveProxyOptions`), so a request naming a bare Claude model no slot maps is never signed with the key; the MCP server's two proxies, the config TUI's probe proxy and both `--probe` proxies, whatever the opt-in says and with no key passed to them (claudish itself never sends them a bare Claude name); and any request whose decision is `claude@<id>` | `authorization` only when it matches `CLAUDE_LOGIN_BEARER` (`sk-ant-oat<n>-`); an inbound `x-api-key` and any other bearer are dropped; no fallback is ever called |
| `launch-key` | the Claude API launch (`anthropic@<id>` at top level) | every inbound credential dropped; `x-api-key` set to the key the launch resolved |

On an `inbound` launch with classifier passthrough and a foreign main model, what arrives depends on
what the child holds: a shell `ANTHROPIC_API_KEY` is hidden from Claude Code when it holds a login
(`shouldHideIncidentalAnthropicKey`, see `settings-env.md`), so the classifier and pass-through
Claude names carry the login bearer, and image descriptions are signed with it; with no login the
key stays and all three carry it.

**The caller token is not a credential of the request.** Before any signing, the proxy's first
middleware (`proxy-caller-guard.ts`) refuses a request without the proxy's caller token with a 403
`permission_error`: a 401 would make Claude Code refresh its own login. The token arrives in the URL
path. Only `serve` also accepts it in `authorization` or `x-api-key`, and the guard deletes that
header, so `inbound` never forwards the token and reaches the fallback key instead.

**The 401.** A `login-only` request with no Claude login gets claudish's own answer, HTTP 401
`authentication_error`, through `redactForClient`, and no upstream call: "Claude subscription
session: this request carries no Claude Code login, and claudish never signs a Claude subscription
request with an API key. Sign in with /login, or use anthropic@<id> for the Claude API." A request
that carries `x-api-key` and no login bearer (Claude Code's own credential is a key: a stored
Console `primaryApiKey`, or an approved `ANTHROPIC_API_KEY`, both sent as `x-api-key` with no
`authorization`, measured on Claude Code 2.1.325) gets its own text instead
(`CLAUDE_SUBSCRIPTION_API_KEY_REQUEST`): it carries an API key, not a Claude login, and the fixes are
`anthropic@<id>` or, for a bare Claude name, `--anthropic-api-billing`. A `login-only` launch is
refused once at startup before either can happen (`prepareClaudeLaunch`, `claudeLoginRefusal`):
`claudeCodeStartupCredential` asks, by presence only, whether Claude Code holds a claude.ai login,
only a stored Console key, or nothing, and a store that does not answer is not refused. Before
this rule, a bare Claude name launched with no Claude Code login and an `ANTHROPIC_API_KEY` in the
shell ran, billed to that key through the `inbound` fallback; it now gets the 401.
`--anthropic-api-billing` and `anthropic@<id>` are the two ways to bill the key.

**Who decides.** The launch computes its signing in `prepareClaudeLaunch`
(`launcher/claude-launch.ts`) and passes it as `ProxyServerOptions.nativeSigning`; absent means
`inbound`. On a `launch-key` or `login-only` launch `index.ts` passes the proxy no
`anthropicApiKey`, so no fallback key exists to reach. Per request (`resolveHandlerForRequest`,
`proxy-server.ts`):

- a `claude@<id>` decision is `login-only` whatever the launch, and the request's model is
  rewritten to the bare `<id>` before the handler or `count_tokens` forwards it;
- a bare native name that the launch's own configuration chose (a slot, a role mapping,
  `--model`) is
  `login-only` on an `inbound` launch unless the launch opted into API billing
  (`apiBillingOptIn`); a request that passes its own model through keeps the launch's signing;
- every other request, and every classifier-passthrough request, takes the launch's signing.

**Settings cannot move the signer.** On the Claude API launch whatever Claude Code sends (the
placeholder token, a settings `ANTHROPIC_API_KEY`, an `apiKeyHelper`'s output, an
`ANTHROPIC_CUSTOM_HEADERS` auth header) is dropped, so every request that reaches the proxy is
billed to the key the user chose. On the Claude subscription a key-signed request is refused.

**Metering follows the signer.** `NativeHandler` records a turn on the Claude API meter
(`handlers/claude-api-meter.ts`) when, and only when, the request was signed `launch-key`: every
forwarded request of that launch, a no-auth one included, and nothing on any other launch. Each
turn is priced by its own model (subagent and background turns run on other models through the
same handler), and only a turn on the session's main model moves the status line's context
occupancy. Stats record `provider_name: "anthropic"`, `adapter_name: "native-passthrough"`; a
non-2xx turn records `success: false` and changes no counter. `count_tokens` is not metered:
Anthropic does not bill it.

**The advisor follows the same signing** (`advisorKeyArmFor`, `handlers/advisor-decorator.ts`):
see [advisor.md](advisor.md).

**The Claude account pool swaps the bearer after the request is built.** On a launch with a pool
scope (`nativePoolScopeFor`, [accounts.md](accounts.md), *The Claude pool, as built*)
`NativeHandler.send` first builds the request with `buildForwardRequest`, unchanged, then calls
`selectNativeAccount` (`handlers/shared/native-account-swap.ts`), the only place the native path
reaches the pool. A request is swapped only when its bearer is a Claude login bearer attributed to
the account Claude Code holds; anything else goes out exactly as built. A swap sets
`forward.headers.authorization` to the selected account's bearer (`applyLease`): a store bearer, or
Claude Code's own inbound bearer again when the pool leases the held account.

**The second send.** A 429 with `anthropic-ratelimit-unified-status: rejected` to a pooled request
is reported, its body discarded, and the same body bytes are sent once more on another account
(`retryNativeAccount`, `exclude: [A]`). The body is the one serialized before the first send, so
the two sends cannot differ (V4). A second rejection is answered by `nativeCapacityError`: the
all-accounts error or the transient 429 "Claude account retry deferred; retry this request."; there
is never a third send. A store-signed request answered 401 becomes 403 `permission_error` naming
`claudish login claude <label>`, because a 401 would make Claude Code refresh its own login, which
cannot fix a stored one.

**Lease obligations.** A store bearer is put on the request's signing lease (`addSigningSecrets`,
`call-context.ts:105`) BEFORE the fetch, so an upstream that echoes it in a 401 body or an SSE error
frame is redacted in every sink. The swap never logs a bearer: only its fingerprint is held, and
`bindInboundBearer`'s failures log `ClaudeProfileError` and `OwnershipNotPersistedError` messages
or an error's name, never text that could quote the bearer. A pooled response carries a credential
Claude Code never sent, so its body and headers are redacted after serialization (the *Text sent
back to Claude Code* row below).

### Image descriptions

A main model without image input gets each `image_url` block described by the newest Sonnet with
vision (`services/vision-proxy.ts`). The proxy puts one `ImageDescriber` on every `/v1/messages`
context beside the signing (`setImageDescriber`); `ComposedHandler` reads it. The advisor panel
gateway builds its own contexts and never sets one, so a panel call asks for no description.

**Who signs** (`handlers/image-describer.ts`) is the advisor's rule and the advisor's sender
([advisor.md](advisor.md) § Claude members): the login where `childAuthControl` says claudish
controls the child's auth, else what `advisorKeyArmFor` allows. `index.ts` computes that decision
once and gives it to both. A proxy given none (`serve`, the MCP proxies) never signs with the login.
Two rules are the describer's own. A login whose request has no identity block sends nothing: the
prompt alone is refused (shape A0). And once a request of the proxy carried a usable login, no later
one is signed with a key, so a login that is refused or missing never turns into metered spend.
`noteLogin` reads every `/v1/messages` request, the classifier's included, and the rule is checked
again right before each metered call: a login can arrive while the key is looked up.

**What a failure stops.** Claude Code sends the whole history on every turn, so an image asked again
each turn is a cost per turn. Answers are remembered in process memory by the image's SHA-256, never
on disk. The first unknown image goes alone; the rest go in parallel.

| Failure | Stops |
|---|---|
| 400, 413, 422, an answer with no text | that image, for the life of the process |
| 401, 402, 403, a balance or quota wording at any status (a 429 naming a limit that refills excepted) | every call with that credential, known by its fingerprint; a refreshed login is another credential |
| the 429 shape refusal, any other 429, 404, 5xx, a network error, the 30 s timeout | this request's waiting images, for the life of the process; the credential stays usable |
| a 2xx answer that is not JSON | the same as a service failure |
| a service or shape failure of a call another request started | this request's waiting images for now; a later turn asks again |
| the client going away | the calls not started yet; nothing is remembered. A call under way is never aborted, because another request may share it |

**Cost.** A metered call warns once per key source and adds its cost through
`TokenTracker.addSideCost`. That sum (`sideCost`) lives in the token file's totals, not in a
tracker's own: `accumulateBoth` assigns its total from cumulative tokens and would drop it on the
next turn. Any of it makes `is_free` false. The end-of-session card shows it as `images` beside the
main model's `in` and `out`. Stats records carry `request_role: "vision"`, with separate running
totals for the login and for API keys. Balance and plan-limit wording is read from the full redacted
error text in the sender (`failureClass`), not from the shortened `reason`.

**Code mode.** Step 5d rebuilds the payload from Claude Code's own request, so a description would be
paid for and never sent. `codeModeMayRun` (`code-mode/may-run.ts`) runs `decideCodeMode` for every
account that could sign, on what the process already knows, before sign-in. "Not known yet" counts
as on: an image on the first turn, before `/models` was read, is not described even when the turn
then runs classic. An account that answered without listing the model is known: code mode is off
unless forced or pinned, and a stale answer counts, as in `getCodexModelInfo`. With several Codex
accounts, one enabled account whose `/models` was not read yet keeps descriptions off. Only a
request signed with an account reads its `/models`, so an account the session never uses keeps them
off for the whole session.

## A credential a request signed with is redacted by value in every sink (`redact.ts`)

A provider can echo the key it received: in a 401 body, in an error frame of a 200 stream, in the
message of a token-refresh exception, in an OpenRouter 429. Shape rules (`sk-…`, `Bearer …`)
cannot recognise an opaque key, and patching each sink leaves the next `log(` call open. So the
exact values a request signed with are held in ONE process-wide registry and applied at the few
places text leaves claudish.

**The registry.** `acquireSigningLease()` (`redact.ts:169`) returns a lease; `lease.add(values)`
holds each value (8 characters or more) refcounted in one module-level map (`:116`), in its
verbatim, JSON-escaped, twice-JSON-escaped and URL-encoded forms (`holdSigningValue`, `:154`);
`release()` drops the lease's hold once. `redactSigningValues(text)` (`:197`) returns the text
untouched when nothing is held and otherwise replaces every held form, longest first, with
`[redacted]` by plain substring replacement (no regex, so no stateful predicate). Replacements
only shorten, so JSON stays JSON. There is **no timer**: a lease lives until its work ends. A fixed
TTL could expire under a stream that is still producing frames.

Why one process-wide union and not a per-request `AsyncLocalStorage` scope:
`OpenRouterRequestQueue`'s loop runs in the async context of whichever request first started it,
so its 429 line for request B would be attributed to request A's scope. Over-redaction across
concurrent requests is harmless; a missed value is not.

**Where values come from.** Every header fetch of a request, through `ComposedHandler`'s one
choke point `fetchHeaders` (`composed-handler.ts:2319`): `credentialValuesFromRequest` takes
every credential-bearing header (authorization, `x-api-key`, `api-key`, `x-goog-api-key`,
cookie values, any header whose name contains `token`, `secret` or `key`), with and without its
scheme word, plus the endpoint's credential query parameters. That covers the primary fetch, the
parameter re-fetch, the 401 retry's fresh token and every Responses leg. A transport that signs
outside its headers exposes the value through `redactionSecrets?()`: Devin (the key is in the
body) and Antigravity (its capacity fallback sends the access token itself). The advisor adds
Claude Code's inbound bearer and `x-api-key` to the main request's lease when it reads them
(`claudeRequestFacts`, `handlers/native-handler-advisor.ts`). The native passthrough registers the
exact headers it sends (the inbound bearer or key, its fallback key, or the Claude API launch's
key) on EVERY native request, before its fetch (`buildForwardRequest`), so an ordinary native
turn's lease is not empty. The Claude API launch also holds its key on a launch lease from the
moment it is resolved until after the proxy shuts down and the end-of-session card is printed
(`prepareClaudeLaunch`; `index.ts` releases it at every exit).

**Who holds a lease, and when it is released.**

| Request | Installed by | Released when |
|---|---|---|
| Every session-app route | `app.use("*", …)` (`proxy-server.ts:1107`) sets `SIGNING_SECRETS_KEY` | the response body is fully read, cancelled or errors; at once for no body (`releaseWhenBodyEnds`, `handlers/shared/call-context.ts`). A cancel releases only after the parser has cancelled its upstream reader AND its read loop has settled (`cancelEndsUpstreamWork`, `stream-parsers/upstream-cancel.ts`): a flag-only parser cancel left the loop reading and logging frames after the release. A cancel owns the release once it has begun: cancelling resolves an outstanding read with `done` before the source's cancel settles, so `releaseWhenBodyEnds` sets `cancelling` before `reader.cancel()` and a pull that wakes during it never releases. A parser's `cancel()` sets its own `cancelled` flag, and its finalize then writes one neutral "Client cancelled the stream" line, with no ending classification, no turn-end hook and a token update only for usage the provider sent. That token update still fires `ComposedHandler`'s stats callback, so the handler wraps its streamed body in `notifyOnDownstreamCancel` (`stream-parsers/upstream-cancel.ts`), which flags the cancel BEFORE forwarding it; the record of a cancelled turn carries `success: false`, `error_class: "cancelled"`, `error_code: "client_cancelled"` (the existing error pair, no new `StatsEvent` field), and a cancelled turn without provider usage records nothing. On a throw that reaches the middleware (only when an inner `onError` itself threw: hono's compose answers a route's Error inside `next()`), the error's message and stack are redacted against this request's own set before the release |
| An advisor panel call | the panel gateway (`handlers/advisor-panel-gateway.ts`) | when the call's work settles, after the body was read and redacted; a timed-out call's aborted work can still log |
| A Claude advisor call | `runClaudeAdvisorCall`, for its own headers | when it returns (the login value is also on the main request's lease) |
| A Context nothing installed (tests) | `signingSecretsOf` (`call-context.ts:57`) | never: retention costs redaction, never exposure |

The lease belongs to the INBOUND request, never to one hop, because `FallbackHandler` logs its
combined error after every hop has returned; and it outlives `handle()`, because a streamed body
is parsed and logged long after the handler returned.

**Every sink, and how it is covered.**

| Sink | Covered by |
|---|---|
| `--debug-claudish` file, always-on `~/.claudish/logs/`, stderr, `DiagOutput` | `log()` and `logStderr()` call `redactSigningValues` before any write (`logger.ts:306`, `:344`); `logStructured`/`logRecovery` go through them. This covers the queue's 429 line, the parsers' frame and error lines, the auth-refresh exception and `FallbackHandler`'s stderr |
| `CLAUDISH_UPSTREAM_ERROR_LOG`, team/pane/MCP error text | `redactSecrets` runs the registry pass before its shape rules (`redact.ts:270`) |
| Telemetry report | `buildReport` runs it before `sanitizeMessage` (`telemetry.ts:439`, `:473`) |
| Text sent back to Claude Code | `redactForClient` (`redact.ts:255`) at each client-body family: the native passthrough's non-success JSON body and the data lines of an SSE error event (every other byte passes unchanged). The passthrough holds each SSE event until its blank separator and only then decides: SSE fixes an event's type at dispatch and `event:` may legally follow the `data:` it names, so redacting line by line once `event: error` had been seen let `data: …` then `event: error` through unredacted. An event is an error when its LAST `event:` names `error` or its data is JSON with `type: "error"` (`redactSseErrorEvent`, `handlers/native-handler.ts`); a non-error event is forwarded byte for byte, one event late at most. A **pooled** response (signed by the Claude account pool) is redacted whole: every line of every held event (`redactPooledSseEvent`), its headers (`redactPooledHeaders`), and its non-streaming JSON body; a pooled body that is not JSON is refused ("Anthropic's response is not JSON"), never passed through. Then `ComposedHandler`'s error bodies, the Responses leg issuer, the error frames of every stream parser (`anthropic-sse`, `openai-sse`, `gemini-sse`, `ollama-jsonl`, `devin-connect`, `responses/claude-sse-sink`), `FallbackHandler`'s combined body and thrown messages, the auth-failure bodies (`respondAuthFailure`), the 7b/7c stream-head failure bodies (`surfaced` and `provider_message`), the proxy's catch and `onError` bodies |
| The allowance usage ledger (`~/.claudish/accounts/usage/`), `allowance-alerts.json`, and what is built from them (`usage codex --forecast`, MCP `allowance_status`, the status-line `allowance` key) | nothing to redact: a row is built only from numbers, closed sets and pattern-checked identifiers (`ledger/ledger-row.ts` guards: `PlanClass`, `ACCOUNT_LABEL_PATTERN`, session and model patterns; a label may be an email: personal data, not a secret), never from header or body text; the raw plan-type header maps to a closed set and is never stored. The guard test that injects a signing value as `x-codex-plan-type` and asserts the segment's bytes lack it is specified (`allowance.md`) and not yet written |
| Claude Code transcripts (`<configDir>/projects/**/*.jsonl`) read by the transcript feeder (`auth/accounts/harness-usage/`) | nothing to redact, because nothing of their text is written: `transcriptUsageOf` keeps ten fields (request id, timestamp, session id, model id, four token counts; `isSidechain` and `message.id` read past), each pattern-checked or a number, and the feeder logs counts only. The cursor file keys entries by a hash of the path. A transcript line is never logged, and no content, path or cwd reaches a row |
| The proxy's caller token | the proxy holds it on its own lease from its start to its `shutdown`, not per request. Other processes hold no lease for it (the MCP server redacting a pane's screen), so `redactSecrets` also knows its shape, `clsh_` and base64url characters. Not covered: Claude Code's own `--debug-file` log, which prints each request's path and with it the token; the raw screen `capture_session` returns, when the session shows its base URL; and a token wrapped across two screen lines, of which neither piece needs to match the shape |
| An advisor result | the gateway redacts the whole body by value against the call's own set (`redactExactValues`, `redact.ts:219`) before the reason reaches records, warnings or the tool result |
| `transcript_session` / `team(mode:"transcript")` lines (a child's transcript text returned to the MCP host) | `pane/transcript-redaction.ts` `entryLines`: `signingValueRanges` on the ORIGINAL whole text (a tool argument before its whitespace collapse and 160 cut), then `redactPatternsMapped` (exactly `redactPatterns`, the pure shape half of `redactSecrets`, plus where each output unit came from) carries those ranges through the pattern replacements, and every surviving unit of a registered value is masked `*` one for one, whitespace kept. All cuts (the 160 cut, the `cont` split) are computed on the pattern-redacted text before the mask, so the line count and cut positions never depend on the leases (the cursor indexes them), and a masked line is never longer than the bound. Not `[redacted]`: it grew a line past 8,000 characters. `redactSecrets` is `redactPatterns(redactSigningValues(text))`, unchanged in output |

**Parser rule: close last.** On a normal end the lease is released when the consumer reads
`done`, which follows the parser's `controller.close()`. A parser that awaits anything, or logs
upstream-derived text, after its close does so with the lease possibly gone. Every parser here
closes in its teardown, after its last log line; keep it that way.

A new sink that writes upstream text without going through `log`, `logStderr` or
`redactSecrets`, or a client body built from upstream text without `redactForClient`, reopens
credential echo, and nothing errors. A refresh token the credential layer sends to a token host
is not a signing value of the model request and is not registered; that layer formats its own
errors through its shape redactor.

## An internal call's deadline reaches every piece of upstream work (`handlers/shared/call-context.ts`)

An advisor panel call has a deadline (60 s, 30 s for the collector). `Promise.race` alone would
stop the WAITING, not the work: the chain would advance to its next hop, a queued request would
still start, and a retry sleep would still fire, all billed. The gateway therefore installs an
abort signal on the call's Context (`CALL_ABORT_SIGNAL_KEY`, `call-context.ts:241`), and every
place upstream work can start or wait checks it. Main requests never install it, so
`callAbortSignal(c)` is `undefined` and every expression below collapses to the main path's code.

| Upstream work | Reach point |
|---|---|
| Handler entry | already aborted → `abortedResponse()` (`composed-handler.ts:1203`) |
| Token refresh (5b), header fetch | `raceCallAbort(...)` (`:1515`, `:1762`); the shared single-flight refresh is not cancelled (unbilled), the handler stops waiting; `raceCallAbort` owns the losing promise's rejection |
| Queued work | `doFetch` rejects with `AbortError` before calling `fetch` when the signal is aborted (`:1833`); every `enqueueRequest` call gets `{signal}` (`:1852`, `:1931`); the OpenRouter and Gemini queues drop a waiting entry on abort and reject an aborted entry before and after their rate-limit wait (`shared/openrouter-queue.ts`, `shared/gemini-queue.ts`); `LocalModelQueue` already honoured it |
| Primary fetch and its body | the signal is composed with the deadline clamp (`withCallSignal`, `:1843`), so it still governs the body read after the clamp is disarmed; an abort returns before any connection-error classification, stderr line or recovery (`:1866`) |
| Parameter re-fetch, 401 auth retry | pre-start check, `raceCallAbort` on the forced refresh, composed fetch signal (`:2087`, `:2189`) |
| 7b stream-head re-issue and its backoff | `sleepUnlessAborted` ends the wait (`:3002`); the re-issue uses `doFetch` |
| Responses legs | `AbortSignal.any([turnSignal, callSignal])` (`:2851`) |
| Antigravity retries and capacity fallback | signal checked before each attempt and each fallback candidate, passed to the candidate `fetch`; the retry sleep is `sleepUnlessAborted` (`providers/transport/antigravity.ts:614`); the quota reads are raced, not cancelled |
| OpenAI and anthropic-compat retry waits | `sleepUnlessAborted(delay, opts.signal)` (`providers/transport/openai.ts:149`, `anthropic-compat.ts:203`) |
| Routing chain advancement | `FallbackHandler` checks at the top of each iteration, right after `handle()` returns (returning that response before `isRetryableError` or any `[Fallback] … failed` line), and in its catch (`fallback-handler.ts:71`, `:90`, `:241`) |

`abortedResponse()` (`call-context.ts:332`) is HTTP 408, error type `timeout_error`, header
`x-claudish-call-aborted: 1`. Nothing classifies it by status, it writes nothing to stderr, and
main requests never produce it. Accepted residuals: the 7c Devin re-issue's backoff sleep can
outlive the deadline by one delay (no upstream work starts after it), and the tier-1 recovery
re-issue is not given the signal, because advisor calls skip tier 1
(`x-claudish-no-recovery: advisor`) and the primary catch returns on abort before recovery.

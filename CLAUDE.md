# Claudish - Development Notes

CLI proxy that runs Claude Code against non-Anthropic models.

Engineering rationale lives in `ai-docs/architecture/` — **read the relevant file before editing
that area**; it records measurements the source cannot show you. Filenames below are relative to
that directory, whose `README.md` is the full index. Parked work with explicit trigger conditions
lives in `ROADMAP.md`.

## Where the rationale lives — all files below are in `ai-docs/architecture/`

- `routing.md` — `provider@model` syntax, every provider prefix, why MCP tools remove an unrequested `provider@` (`user_required_provider`) and refuse a bare name outside the recommended list (`unknown_model` / `not_recommended`, `user_required_model`), catalog-gathered route candidates and their tier order, `defaultProvider` as the fallback position, the derived picker provider list, `SUBSCRIPTION_PROVIDERS`, local models; a Claude model's two routes, the Claude subscription (`claude@`, a bare Claude name) and the Claude API (`anthropic@`/`a@`/`api@`), and the display-only comparison routes `--probe` lists for a bare Claude name
- `routing-rulebook.md` — the numbered routing rules (RB-1 to RB-31), each with the files it polices and the test that tells its cases apart. The release routing review (`bun run review:routing`) reads it. Read before changing how any setup builds a chain
- `wire.md` — every request built from the connection's catalog `wire` + route registry (no model-name rules anywhere); clamp / borrow-and-drop / try-in-turn; the first-run refusal trap; `+pro` vs the `+` chain separator; custom endpoints' declared wire; recommended effort (the efforts sidecar, shown by MCP `list_models`; a call with no effort answers `needs_effort`; the calling agent passes one effort per model); speed: `#<speed>`, Claude Code `/fast` and its two launch gates, the Codex `service_tier` from the account's `/models` (step 5s); read before touching `connection-*.ts`, `wire-*.ts`, step 5w, or any limit/reasoning field
- `adapters.md` — Layers 1–3, stream parsers, error classification and retry, the 400 remap, why Gemini tool schemas need `items` on every array; Codex zero-delta tool calls, the `parallel` wrapper, the Responses leg/turn split with in-turn retry and the 150 s stall guard, and the non-streamed SSE-error contract (`x-claudish-stream-failure`); the signing-value registry (exact-value redaction of the credentials a request signed with, its leases and the sink table) and an internal call's abort signal and every reach point; why `safeguard_results` is removed from every response a `NativeHandler` did not produce (`safeguards-strip.ts`); who signs a native request (`NativeSigning`: `inbound`, `login-only` and its 401, `launch-key`) and the Claude API meter; the identity scrub (step 2a: which injected text loses Claude Code's identity, which never changes, the real-Claude exception, Antigravity's own header), the system-prompt passages Antigravity's server answers 429 to (step 2a', with the replay measurement), the `antigravity` tool-name alias (step 2b), inline system messages kept at their position (step 2c) and a `ToolSearch` result's `tool_reference` sent as a sentence (step 2d). Read before adding any log or client-body sink of upstream text, or touching `anthropic-forward.ts`, `native-handler.ts`, `safeguards-strip.ts`, `identity-filter.ts`, `provider-refused-text.ts`, `tool-name-alias.ts`, `inline-system.ts` or `tool-reference-text.ts`
- `code-mode.md` — `--code-mode` for `openai-codex`: one `exec` tool running JavaScript in a QuickJS sandbox, nested calls relayed as `tool_use` blocks; the decision order, lite/classic shapes and the lite → classic fallback, step 5r resume and tombstones, the input builder, store byte caps, and the sandbox limits (a 32 MiB heap limit does NOT bound wasm memory). Read before editing `code-mode/`, step 5d/5r, or the leg parser's exec handling
- `network-recovery.md` — the two-tier connection hold: the DERIVED deadline (`API_TIMEOUT_MS`, not a
  watchdog), why tier 2 answers 503 and never 429, why the banner is magmux's `overlay` and never a
  pane of ours (closing a pane wedged Claude Code), the five auth sites
- `hooks.md` — the hook system (`hooks/`): closed actions and severity, the unsafe raw tier and its
  transactional containment, the response seam and opt-in buffering, cross-process injection through
  the owner-created inbox, the `SETTLING` hold and turn chains, the interactive driver, and the
  harness-conformance supervisor with its plan-mode measurement. Read before editing `hooks/`, a stream
  parser's raw tap, or the settle path. User guide: `docs/advanced/hooks.md`
- `advisor.md` — `--advisor` for any main model: independent of `--monitor`, decorator on the routed handler, ids by tool name, retained session state, stub paths S1-S10 and the record fields, Claude Code's gates; panel routing through `planAdvisorModel` + `buildAdvisorChains` before the port (no lazy path), the advisor handler set, the never-served panel gateway, stickiness, and the Claude rule (login only where `childAuthControl` says claudish controls the child's auth, S0 request shape, the 429 "Error" shape refusal, the key arm that follows the native signing: none on the Claude subscription, the launch key on the Claude API launch); read before editing advisor, decorator, panel gateway, `planAdvisorModel`/`buildAdvisorChains`, monitor-launch or native-auth code
- `settings-env.md` — a settings `env` block overwrites the environment claudish gives Claude Code; why a proxy-auth launch is marked host-managed and withholds first-party trust, and why a launch that keeps the user's login is not; the two Claude launches (the Claude API child holds only claudish's placeholder token under the host marker alone, measured on Claude Code 2.1.323; the Claude subscription launch is refused when a settings layer would hand it an API key); read before changing the child's environment or `launcher/claude-launch.ts`
- `providers/devin.md`, `providers/grok-subscription.md`, `providers/antigravity.md`, `providers/qwen-alibaba.md` — one per reverse-engineered provider
- `providers/meta-muse-code.md`: `muse@` on a Muse Code subscription and its metered sibling `meta@`: the mint
  as entitlement evidence (per process, on 401, 30-min TTL), the Muse Keychain item read only by an
  `interactive-launch` or TUI role and never killed, the borrowed 0600 copy team/MCP slots sign with,
  the contributor guard and its removal trigger (backend M3). Read before editing `meta-muse/`,
  `prompt-role.ts` or `content-use.ts`
- `headless-vs-interactive.md` — `-p` is not interactive-minus-a-TTY; an UNKNOWN `--agent` name is
  silently unvalidated under `--input-format stream-json` (a VALID one is applied correctly); why magmux,
  and the one `-p` the MCP server does start (`run_prompt` on a Claude model)
- `pane-session.md` — MCP and CLI `team` slots and `create_session` as interactive Claude Code in
  headless magmux panes: transcript turn oracle, the magmux ≥ 0.17.0 input gate bound to the
  pane's own transcript (one gated send per prompt, readiness and dialogs from `list` `input`, the
  box located by the cursor, no width cap), settle on `turn_duration` (32 s quiet path gated
  on Stop hooks), prompt delivery by file with read coverage, boot dialogs never accepted, the pane
  watcher and identity-checked reap, socket traps, one level of nesting (`CLAUDISH_PANE_CHILD` kept,
  the nested refusal), replay panes (read-only `claude --resume`, the allowlisted environment, box
  before dialog), the frozen mod contract v1, the session registry read as telemetry (and why no
  in-child mod or argv prompt). Read before editing `pane/` (`pane/replay-pane.ts` and
  `pane/pane-reap.ts` included), team spawn or MCP session spawn
- `view-transport.md` — sessions as native herdr items: one magmux per session and only its
  read-only `.view` socket published (`--view-sock`, the two-socket check), the local view socket
  `claudish.view.v1` (ops, roles, what a viewer may never do), the two-stage change gate (no timers
  while idle), view claims (only Claude Code holds a view, 10 s TTL; a local viewer only watches), replays
  shared across servers under a kernel `flock` handed to magmux at fd 3, claudish opening nothing
  in herdr terminal (the Claude Code mod shows sessions; `claudish view` by hand in any pane),
  herdr 0.9.5 answering one request per connection, the Herdr.app mod, and the `HERDR_*`/`HC_*`
  strip. Read before editing `view/`, `herdr/`,
  `pane/view-contract.ts`, `pane/view-socket.ts`, the magmux argv or floor, or
  `isStrippedFromChildEnv`
- `custom-endpoints.md`, `predefined-endpoints.md` — user config; the 25-vendor bundled catalog
- `onepassword.md` — secret resolution, the four denial causes, the handshake lock, route pinning
- `keychain.md` — the macOS Keychain backend: enumerate-for-presence vs read-for-value, read-at-use keys (`vaultKeyReadAtUse`, never written into `process.env`; the Claude API), the `security` traps, the Providers-tab write/delete
- `credential-files.md` — a long-lived process follows its credential FILE: stat-and-reload on change, the four disk states and why "unreadable" never signs a user out, compare-and-set on the refresh-token lineage so a refresh cannot undo a login. Read before touching `credential-file.ts`, a file-backed OAuth login (`grok-oauth.ts`, `kimi-oauth.ts`, `devin-credentials.ts`) or adding one
- `accounts.md` — multi-subscription account pools (Codex pool on the request path; Phase 2a shipped in v14.5.0, Phase 2b gated on D8; the Claude pool and `switch claude`, Phases 3 and 4, built; the account verbs `login|add|remove|switch|usage|stats` over one capability table, the `not supported` line, verb-or-prompt, exit codes): HTTP quota rotation and the transient 429 when retry is spent, the three availability projections, the fail-closed account list, availability from configuration never stored material, no metered fall-through, the refresh gate that never runs unlocked, decisions 1–13; the Claude pool as built (the owner rule and its two layers, `commitOwnership`, the item binding, which launches pool, inbound attribution, the unreadable list forwarded unpooled, the swap and its one retry, the harness field, adoption and the `add`/`login`/row verbs); switching Claude Code's login (the steps and their caps, the crash and recovery table, the accepted gaps; `oauthAccount` in Claude Code's config file, the kept blocks, the success rule, `checking Claude Code's login` when the two records disagree, `log in again` only for a rejected stored login; the second writer, `approvedAccountMoves`; refused switches and `switchBlocked`); Claude Code's OAuth facts as of 2.1.332 (locks replaced after 60 s and 15 s) and Claude Code as a black box (data facts only, never its binary; the nightly probe); the rollback of a switch whose read-back is not T; the legacy Codex file move into the Keychain (MTL-372); row ids in `accounts-validation.md`. Read before editing `auth/accounts/`, `claude-code-credentials.ts`, `claude-code-facts.ts`, the Codex credential or transport, the refresh lock, or the native handler's account swap
- `allowance.md` — the allowance model on the Codex pool: the usage ledger (numbers, closed sets,
  pattern-checked ids only), the pure `allowance/` module and its enforced purity, the one `Strategy`
  interface (`sticky` default, opt-in `ebr` / `lookahead`), every adversarial trace with its figures,
  the tournament gate no strategy has passed yet, gap alerts and their measured budgets, and why
  alerts under `lookahead` simulate `ebr`; the SQLite usage store derived from the ledger
  (`usage/usage.db`: incremental sync, one origin per day, rebuild and recovery, its readers and
  why the model's load is not one), the 5-minute background forecast in the switcher-lease holder
  and the switch history. Read before editing `auth/accounts/allowance/`, `ledger/`,
  `usage-store/`, `allowance-service.ts` or the pool's `rank` hook
- `mcp-sessions.md` — the 20-tool MCP surface and its four groups, the 4-tool nested mode, sessions
  on panes (`send_input` queueing, `capture_session`, `resize_session`, `scroll_session`,
  `transcript_session` (the transcript as text lines: cursor, byte caps, `final`), `replay_session`
  and `close_replay` (a finished session's real interface, read only), the on-disk session records
  and who reads them), `run_prompt`'s Claude Code print path, progress keepalive
- `team-capture.md` — why `team`'s exit 0 proves nothing, and why a slot's answer is every
  assistant message of its turn, from the transcript, starting after the task file was read
- `team-lifecycle.md` — why no slot is ever killed on a timer, why `run` returns once every
  prompt is accepted (≤ 120 s) and not when the slots finish, idle time as information, why
  `outputSize` reads 0 on a RUNNING slot and what to read instead, the run registry by `run_id`,
  and the team record ended exactly once
- `picker.md` — the OpenTUI model picker: a dialog, not a dashboard; the provider list first
  with nothing prefetched; why an empty list must say WHY; the Claude subscription and Claude API
  rows, with one readiness rule (`pickerProviderReady`) and one billing label (`displayBillingOf`)
  for every picker; the no-terminal gate; capture and compiled-binary traps. Read before editing
  `picker/` or `selectModel`
- `model-lineup.md`: listing entries (`--model devin@`, `'or@*'`) and the model lineup handed to
  Claude Code as `modelPicker`: why `/model` never reads `GET /v1/models`, the measured `/model`
  facts (verbatim ids, no validation probe, Enter writes `settings.json` and `s` does not,
  `--settings` beats a user `modelPicker`), gate M0 on the kept login, R1 to R21 as built, the
  settings base-URL refusal, and the restore at exit (canonical ledger key, compare-and-set,
  launcher-or-child liveness, crash sweep). Read before editing `launcher/model-lineup.ts`,
  `launcher/model-setting-restore.ts`, `parseModelFlags`, `decideModelListings`, or the lineup
  branch of `proxy-server.ts`
- `context-window.md`, `theming.md`, `debugging.md`, `testing.md`

Evidence behind them: `ai-docs/reports/`. Evals: `ai-docs/benches/`. User-facing site: `docs/`.

## Thesaurus — one name per concept

Every agent and the main thread use these words, in code, comments, commit messages, docs and
conversation. A concept with two names reads as two concepts. The "Never write" column is the
negative case: if you are about to type one of those words, stop and use the left column.
`AGENTS.md` is a symlink to this file, so Codex reads the same list.

**Catalog and data**

| Use | Never write | Means |
|---|---|---|
| cloud models catalog | "catalog" alone when the kind matters; "Firebase catalog" | the hosted models-index metadata, keyed by canonical model id, read with no credential |
| bundled recommended list | offline catalog, fallback catalog, embedded list, bundled catalog | the release-generated subset of the cloud models catalog shipped inside claudish: the five recommendation tiers and their efforts, with only vendor-own connections. Read only when no catalog file exists and the backend is settled as unreachable; the one exception is the `--advisor` plan, which reads it inside `withBundledListScope` while the backend is still `contacted` |
| dynamic models catalog | roster, account roster, live roster, served set | the models a provider's discovery endpoint returns for ONE credential, persisted and bound to it: one file per claudish provider under `~/.claudish/dynamic-models-catalog/`, keyed by an HMAC of the credential identity. A list up to 5 min old may deny; an older one, up to 72 h, may only add or confirm |
| membership | roster, plan roster, included models | the models a subscription plan publishes (`subscriptionPlanIds`); coverage, not access |
| entitlement | membership, coverage (when you mean access) | what one account may actually call; only its dynamic models catalog or a live request proves it |
| generation | revision, snapshot, catalog version | one immutable catalog publication (`generationId`); every read of one refresh is pinned to it |
| canonical model id | model name, catalog name | the catalog record's `modelId` (`kimi-k3`) |
| wire id | provider name for the model, external name | the exact string sent to a provider (`externalModelId`: `k3`, `MiniMax-M3`) |
| moving pointer | alias, latest alias | an id that redirects over time (`~moonshotai/kimi-latest`); send it only when the user asked for "latest" |
| route binding | provider id, route alone | the `(routeId, routeProfileId)` pair; it names one endpoint and one credential silo |
| route variant | effort model, model preset | a preset entry of a base model (`routeVariant`, e.g. `kimi-k3-256k`, context=256k) |
| connection | aggregator row, provider row | one mapped way to call a model: an `aggregators[]` entry with `routeStatus: "mapped"` |
| input modality, output modality | capability (for what goes in or out) | what a model accepts and produces: text, image, audio, video, file |
| chat model | text model, LLM | text among its input modalities AND among its output modalities; other modalities on either side never exclude one (`in: [file,image,text]` is a chat model, `in: [audio]` is not) |
| type | shape, kind, variant (for a discriminator) | the field that says how to read the rest of an object: `pricing.type` is `flat`, `tiered`, `free` or `unavailable`. The catalog spelled it `shape` until the cutover on generation `g-20260921062451697-f490edba`; claudish reads `type` only, with no alias |
| route candidate | option, hop (before filtering), chain entry | one `(provider, wire id)` pair gathered for a model, BEFORE the credential and availability filters. A candidate is a proposal; a hop is what survived |
| tier | class, category, rank, level | a provider's routing class: `subscription`, `dynamic-subscription`, `native`, `gateway`, `fallback`. Ordering is by tier first, and only then by vendor and price — except that the two subscription tiers count as one, so a vendor's own dynamic subscription leads another vendor's catalog subscription (`gk@` before `zengo@` for `grok-4.x`) |
| vendor claim | namespace claim, pattern match, native claim | a dynamic subscription becoming a candidate for a catalog chat model whose vendor is its own route's vendor. It exists so the availability filter can ASK the account; it is never evidence that the account is served. Namespace claims no longer exist: besides catalog connections, candidates come only from the vendor claim and the account's own list (an account-listed candidate) |
| recommendation tier | category, bucket, tier (alone, on a recommendation) | the backend's curated list a model is recommended in: `flagship`, `cost_efficient`, `lightweight`, `luxury`, `subscription`. The projected field is `recommendationTier`; a value claudish does not know is skipped. Bare "tier" is the routing class above |

**Providers and routing**

| Use | Never write | Means |
|---|---|---|
| claudish provider | provider (when ambiguous), vendor | an entry in `BUILTIN_PROVIDERS` (`openai-codex`, `qwen-token-plan`) |
| vendor | provider (for the model's maker) | the company that makes the model; the catalog's `provider` field |
| provider shortcut | prefix | `cx` in `cx@gpt-6-astra`. "Prefix" already means three other things in `provider-definitions.ts` |
| model spec | model string | `provider@model`, explicit on argv |
| listing entry | provider flag, list flag, empty spec, `provider@` spec | a `--model` value that is a provider shortcut, `@` and no model (`devin@`), or `*` after the `@` (`'or@*'`): it names a claudish provider whose models go into Claude Code's `/model`, and never starts the session |
| model lineup | roster, model list, picker list (for `/model`) | the claudish rows one launch hands Claude Code as its `modelPicker` setting, built once at launch from its listing entries (`ModelLineup`, `launcher/model-lineup.ts`) and fixed for the session. A launch has one only when it has a listing entry |
| bare name | unprefixed model | a model with no `provider@`; routing chooses its provider |
| routing chain | fallback chain | the ordered, credential-filtered candidates for one request |
| fallback | (the whole chain) | only the last-resort `defaultProvider` hop |
| subscription | plan (as a billing category) | claudish's flat-rate category (`SUBSCRIPTION_PROVIDERS`); "plan" is the vendor's product name |
| dynamic subscription | client subscription | a subscription whose models the account's own discovery decides (Antigravity, SuperGrok, Devin) |
| account list | roster (for a list of accounts), membership (for accounts) | the accounts registered for one claudish provider in `subscriptionAccounts`; a list of CREDENTIALS, never a list of models |
| native API | direct API | the vendor's own metered endpoint (the `direct-api` profile) |
| Claude subscription | Claude login route, Max route, native route (as a product name) | the user's own Claude Code login, served by the native passthrough (`native-anthropic`); specs: a bare Claude name, `claude@<id>`. Never signed with an Anthropic API key |
| Claude API | direct Claude, Claude key route, Anthropic API (as a product name, for the route) | Anthropic's metered API on the user's Anthropic API key; claudish provider `anthropic` (route binding `anthropic/direct-api`); specs `anthropic@<id>`, `a@<id>`, `api@<id>` |
| gateway | aggregator (as a tier) | a metered service reselling many vendors: OpenRouter, Together, Fireworks, Poe, Vertex |
| metered | pay-as-you-go, PAYG | billed per token. PAYG survives only in the names `qwen-payg` and "Alibaba PAYG" |
| probe pick | probe model, test model | the first model Test All tries on a provider |

**Harness and runtime**

| Use | Never write | Means |
|---|---|---|
| harness | host | Claude Code driving the session; "host" is the MCP host that spawns the server |
| foreign model | external model | any model not native to the harness; a local Ollama model is foreign too |
| picker | selector | the interactive model chooser (`PICKER_ORDER`), although the file is `model-selector.ts` |
| hydrate | resolve (for writing a secret into the environment) | resolving fetches a secret from 1Password; hydrating writes it into `process.env` |
| stream format | wire format | the SSE dialect one parser consumes; wire format is a converter's whole encoding |

**Negative cases, in context**

- Wrong: "the account's roster lacks the model." Right: "the account's dynamic models catalog lacks the model."
- Wrong: "the plan's roster has 31 models." Right: "the plan's membership has 31 models."
- Wrong: "fall back to the Kimi alias." Right: "send the exact wire id `moonshotai/kimi-k3`, not the moving pointer."
- Wrong: "the provider `qwen`" when you mean the Alibaba Token Plan. Right: "the claudish provider `qwen-token-plan`" or "the vendor `qwen`".
- Wrong: "the fallback chain." Right: "the routing chain", whose last hop is the fallback.

**Static values** (provider names, shortcuts, credential names, hosts) are copied from the backend contract: models-index `ai-docs/alibaba-provider-changes.md` and the binding fixture. A rename REMOVES the old name: no alias, no shim, no deprecation notice. Wire names the backend has not renamed yet (`rosterCoverage`) are quoted verbatim, never adopted as prose.

## Invariants — each of these fails SILENTLY

- A builtin provider builds its handler from the REQUIRED `createHandler` field of its `BUILTIN_PROVIDERS` entry (`ProviderDefinition`, `providers/provider-definitions.ts`): a `lazyHandler(…)` builder, or `noHandler(reason, note)` stating why none is built here (`virtual`, `local`, `dedicated-handler`, `renamed-at-runtime`, `unimplemented`). There is no second handler table. Keep the field required and never give it a default: `createHandlerForProvider` (`provider-profiles.ts`) returns null for a provider with no factory, and the request falls through to OpenRouter with no error. `tier` is required the same way on every table that feeds routing (`TieredProviderDefinition`).
- `apiKeyEnvVar` stays `""` for `devin`, `antigravity`, `grok-subscription` — non-empty means the handler is never built and the model falls through to OpenRouter.
- Never hardcode a provider's models, a plan's membership, context windows, `maxOutputTokens`, or pricing. Discover live; a default is a rule, never a pinned id. The one exception is the bundled recommended list: written only by `generate:bundled-list` at the version bump, never edited by hand, read as a catalog only through the default path of `readAllModelsCache`, and never outranking a catalog file of any age. Two readers take its recommendations and efforts directly, each only when that catalog is the bundled list: `bundledRecommendedModelsDoc` (MCP `list_models` and the model-choice check, behind `bundledListActive()`) and `bundledEffortRecommendations` (behind a bundled catalog snapshot).
- A readiness or freshness reader uses `readDiskCatalog`, never `readAllModelsCache`: the bundled recommended list would make a readiness wait return at once and the catalog would never refresh.
- Only the refresh writes catalog reachability (`catalog-reachability.ts`). A caller's wait that times out never marks it `unreachable`, or a slow backend routes new users from the bundled recommended list.
- A cache holding a chain or handler built from the bundled recommended list tags the entry (`bundledTaggedCache`) and rebuilds it once a disk catalog exists. An untagged entry keeps the bundled chain for the life of the process after the backend has come back.
- A catalog `wire.speed` answer (`supported`, `rejected`, `not_applicable`) always wins. Only `unknown` may be decided by live evidence, and only by the account's OWN dynamic models catalog (step 5s, Codex `service_tiers`) — never by a sibling or owner connection. `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK` is set in pure proxy mode ONLY; under real Anthropic credentials it would skip the user's own org policy, so the native branches scrub what claudish set (`wire.md` § Speed).
- Terminal errors are remapped to 400, so any `status ===` under `handlers/` is suspect — recover the real one with `extractUpstreamStatus`.
- Read `C.*` / `tokens.*` at RENDER time; a module-level `const` snapshots the dark palette before detection runs.
- A provider absent from `SUBSCRIPTION_PROVIDERS` quotes flat-rate users a per-token price and accrues fictional spend.
- `openai-codex` bills by the CREDENTIAL that signed, never by its name, so it is in `CREDENTIAL_DECIDED_PROVIDERS` and must never also be in `SUBSCRIPTION_PROVIDERS` — the name check short-circuits the probe. The probe is installed only as a side effect of importing `auth/credentials/authority.ts`; unregistered, `cx@` silently reports metered (safe as money, but it also suppresses the `routing-rules.ts:413` cost warning). The probe and the transport's `poolConfigured()` read the account registry's non-throwing `mayHaveConfiguredAccounts` (unknown configuration → subscription); sign-time availability (`hasConfiguredAccounts`) instead THROWS on a cold unreadable account list. Never probe with `CodexOAuth.hasCredentials()`, `hasOAuthCredentials` or `describeSourceSync`. `recordSignedArm` is written only by `signRequest`, from the accepted `auth.arm`; once a request has signed OAuth its `requireOAuth` latch stays set for every later sign of that request.
- What makes an arm the SUBSCRIPTION arm is `RequestAuth.arm === "oauth"`, set by the credential half itself — never "the composite returned an artifact". `CompositeCredentialProvider` falls through to the api-key half, which ALWAYS returns an object (`{headers:{}}` even with no key), so a truthiness test on the cached artifact labels every metered request SUB and accrues $0. Absent `arm` ⇒ metered. This shipped once and three reviewers read it as correct.
- A subscription's candidates come from a catalog connection, a vendor claim, or the account's own dynamic models catalog. The account's list adds a candidate only where the catalog publishes no connection of that provider for the model (a catalog connection wins), and published plan membership still excludes it (`excluded-by-membership`). So Devin re-serving `kimi-k3` gets a candidate, and the Alibaba Token Plan never gets one for a model outside its membership.
- `gk@` is the Grok SUBSCRIPTION; `grok@`/`xai@` is the metered `x-ai`. `moonshot-cn@` is a different service from `moonshot@`.
- A bare Claude name (`claude-opus-5`, `opus`, `internal`) must never reach `route()`: `native-anthropic` has no credential store, so the credential filter drops it and the chain degrades to OpenRouter. Check `nativeRouteFor()` (`providers/native-route.ts`) FIRST, as the proxy does — `preflight` and the TUI probe once didn't and told agents to drop their own subscription's models. Native routes also cannot be probed from outside a session (the handler forwards the inbound Claude Code header); report them as a third outcome, never as success or failure.
- A new `ClaudishProfileConfig` field MUST be added to `loadConfig`'s allowlist in `profile-config.ts`; otherwise it survives on disk until the first global save and is then dropped. Bit `onepasswordEnvironments`, then `keychain`.
- A new `AccountIdentity` field (`auth/accounts/types.ts`) MUST also be added to `AccountIdentitySchema` (`config-schema.ts`). `z.object` drops a key it does not list: the field is written to the account list, then missing from every row the registry reads back. `orgName`, `planName`, `rateLimitTier` and even `organizationUuid` were lost this way, and `usage claude` showed no organization and no plan. `identity-schema.test.ts` is typed against `Required<AccountIdentity>`, so a new field breaks compilation until it is listed there.
- The usage store's `MIGRATIONS` (`usage-store/usage-store.ts`) are append-only: a change is a new entry, never an edit of a shipped one. An edited entry leaves every existing `usage.db` at the old schema with the same version, a query on the changed table throws, and every reader falls back to the ledger (the switch history says it cannot read the store) with nothing logged as a failure. A new ledger row kind the store should hold also needs its case in `addRow`; without it the row is consumed and dropped.
- A new `StatsEvent` field MUST also be pushed in `eventToLogRecord` — `stats-otlp.ts` is a HAND-WRITTEN attribute allowlist, so a field wired only into the interface and `stats.ts` is typed, buffered to `~/.claudish/stats-buffer.json`, and never sent. Nothing errors; the number is just missing from every dashboard, a quarter later. `stats-otlp.test.ts`'s table is `satisfies Record<OptionalStatsKey, …>`, so adding the field breaks compilation until it is listed there too — keep that.
- A connection failure can arrive wearing an AUTH status code, at FIVE sites in `composed-handler.ts` (`refreshAuth`, `forceRefreshAuth`, the parameter-recovery re-fetch, `getHeaders`, the primary fetch). 401 is retryable to `FallbackHandler`, so answering it for a network fault walks a subscription user onto metered billing mid-outage; an unclassified THROW is the same bug one layer out (`{status: 0}` + an unconditional advance, with no cost warning). Classify first or rethrow unchanged — never invent a status. `getHeaders()` is the non-obvious one: for `gk@` it is the request's first network touch, and refresh-conditional, so it is rare rather than safe. A TRANSPORT's own `refreshAuth` catch that returns normally is the same bug one layer earlier: `openai-codex.ts` swallowed an unreachable token host and fell through to the metered api-key path.
- Anything that renders a TUI to **stderr** must `setStderrQuiet(true)` for as long as it owns the screen, and release it in a `finally`. `logStderr` writes there too, so the two interleave inside one frame: the TUI repaints its own cells over part of the line and the surviving fragments read as a layout bug. `--probe` hit this — the tell was a stray `[c`, the head of `[claudish] `, left in a failed row. The message is not lost; `logStderr` always writes the debug log as well.
- An `--advisor` panel or collector handler comes ONLY from the advisor handler set (`createHandlerSet({requestRole: "advisor"})`, built at startup in `advisor-startup.ts`), and `requestRole` must stay in `sharedOpts`' `Pick` (`provider-profiles.ts`). A panel handler taken from the session set, or a profile-built one that lost `requestRole`, writes the status-line token file, so the main status line silently shows the panel model and its counts; `CLAUDISH_TOKEN_FILE` outranks the port, so no port change isolates it.
- Claude Code's inbound bearer may sign a Claude advisor call only on a launch where `childAuthControl` (`claude-runner.ts`) says claudish controls the child's auth, and it reaches exactly two functions, each posting to a fixed Anthropic URL and taking no URL: `runClaudeAdvisorCall` (`ANTHROPIC_MESSAGES_URL`), and `fetchClaudeProfile` (`CLAUDE_OAUTH_PROFILE_URL`), reached only through `bindInboundBearer` on a launch with a native pool scope (`nativePoolScopeFor`) and at least one `native-anthropic` account row. The request cannot prove provenance (the `oauth-2025-04-20` beta is client-declared, S0), so do NOT gate the login on a header. A bearer logged, put into an internal request (the panel gateway's request carries no auth header), sent to a configurable URL, or used on an uncontrolled launch is a credential leak or a user's own token billed as a subscription, and nothing reports it. A bearer that cannot sign is never moved to a metered key silently: the call warns. The inbound bearer is not the only Claude Code token that reaches `fetchClaudeProfile`: the access token read from Claude Code's login item does too, from `accountOfItem` (`auth/claude-code-credentials.ts`) and `ClaudeAccountImport.readLogin`, only under an item grant (`add|login|switch|usage claude`). One more token reaches `fetchClaudeProfile`: the usage read (`repairIdentity` in `accounts-cli/backends/claude-usage-read.ts`, wired in `pool-claude.ts`) reads the profile of a row missing its plan name or organization name with the SAME token that reads that row's usage (the row's own stored login, or the item token for the row the item's login is), one request, no retry, inside the usage deadline. Whatever a profile read returns is saved onto a row only when it is that row's login (`fillClaudeIdentity`, `saveProfileIdentity`). That item token also reaches `fetchClaudeUsage` (`auth/claude-oauth.ts`, a `GET` to the fixed `CLAUDE_OAUTH_USAGE_URL`, no URL parameter, no refresh, no retry), only from `readClaudeUsages` (`accounts-cli/backends/claude-usage-read.ts`) under a read grant made in `pool-claude.ts` for `usage claude` and the account selector, and only for the row that item's login is (account and organization, `findClaudeRow`); a row claudish holds reads with its own stored login (`pool.ownAccessToken`), and any other row's usage is unavailable.
- Every credential a request signed with is registered on that request's signing lease (`fetchHeaders`, `redactionSecrets?()`, the advisor's inbound bearer) and redacted by value in `log`, `logStderr`, `redactSecrets`, telemetry and `redactForClient`. A new sink that writes upstream text without going through `log`/`logStderr`/`redactSecrets`, or a body sent to Claude Code built from upstream text without `redactForClient`, reopens credential echo (a provider quoting the key it rejected), and nothing errors. A lease is released when the protected work ends (body done, cancelled or errored), never on a timer: a TTL expires under a stream that is still logging. See `adapters.md`.
- `safeguard_results` reaches Claude Code only from a `NativeHandler`. Claude Code runs an auto-mode tool call on a `not_flagged` verdict and checks nothing but the field's shape, so a new decorator, stream parser or response path that sits OUTSIDE `withSafeguardResultsStrip` at the `/v1/messages` call site, or a handler other than `NativeHandler` that the strip is taught to skip, lets a foreign provider approve its own model's actions. Nothing errors and no test of that route fails. Nativeness comes from `resolved.native`, which routing sets before it decorates the handler: `instanceof NativeHandler` at the call site is false for `claude-opus-5#fast` (`WireMarkerHandler`), and the strip then removes Anthropic's real verdict. The strip reads SSE by the CLIENT's line rules (bare `\r`, a leading U+FEFF on every line), not `SseSplitter`'s; each difference was a working forgery. See `adapters.md`.
- A `route binding` names one endpoint AND one credential silo. A provider that owns neither does not belong in `CATALOG_ROUTE_BINDINGS`, even when its name matches the `routeId`: since `routingProvidersForRoute` returns every provider bound to a route, a placeholder listed there becomes a route candidate and `--probe` prints a hop no key can ever satisfy. A name that only READS catalog data through a route (a vendor slug such as `moonshotai` for the Kimi picker list) goes in `LOOKUP_ONLY_ROUTE_BINDINGS`, which the lookups consult and routing never does; a test pins that table's members. Do NOT fix that by filtering `reason: "virtual"` out of the gatherer — `native-anthropic` is virtual and genuinely routable through the native passthrough, so that filter takes `claude-*` away from anyone holding an `ANTHROPIC_API_KEY`.
- `CLAUDISH_PANE_CHILD` must never be scrubbed from Claude Code's env: `scrubChildEnv` deletes only `PANE_LAUNCH_VARS` (`CLAUDISH_PANE_ENV`, `CLAUDISH_PANE_CWD`). The flag is how a claudish or claudish MCP server started inside a session knows it is one level deep; scrubbing it silently re-enables `create_session` inside `create_session`, with no error. See `pane-session.md` § One level of nesting.
- A file-backed OAuth credential held in memory goes through `CredentialFileState` (`auth/credential-file.ts`); a refresh writes back only through `saveRefreshed`; an unreadable file never signs a process out. A constructor that reads the file, or a refresh that writes it directly, brings back D1 (an old process keeps a revoked token after a new login) or walks a subscription user onto a metered hop on one torn read. See `credential-files.md`.
- Only a pane's read-only `magmux-<id>.view` path is ever published to a client (a `ViewItem`, a local-transport reply or event, the feed file), and only after the two-socket check in `pane/view-socket.ts` (control `capabilities.viewSocket` equals `viewSockPathOf`, and a dial answers `readOnly: true`). The control socket `magmux-<id>.sock` is never published: magmux's unix socket has no read-only mode, so any client holding that path can `send`, `input`, `resize` and `close_pane` the session, and nothing refuses it. Never pass `--view-op`. See `view-transport.md`.
- `HERDR_*` (every key, a prefix) and the five `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, `HC_SCOPE`, `HC_SESSION`, `HC_SOCKET` must never reach a pane child or `run_prompt`'s print child: `isStrippedFromChildEnv` (`pane/pane-launch.ts`) withholds them through `MULTIPLEXER_IDENTITY_PREFIXES` / `MULTIPLEXER_IDENTITY_VARS`. Inherited, Claude Code inside runs the user's herdr hook against them and reports its own session into the CALLER's herdr pane, newer than the caller's own report; nothing errors. `CLAUDISH_PANE_CHILD` stays out of both sets. See `view-transport.md` § FR9.
- Claude Code's login item is reached only through a grant from `grantClaudeCodeItemAccess` (`auth/claude-code-credentials.ts`), called only from `accounts-cli/backends/pool-claude.ts`. A write is one `add-generic-password -U` over the item the grant names: on stdin up to `ITEM_LINE_LIMIT`, above it the same command in argv (`-X <hex>`), as Claude Code does. Never another operation, never a new item; the writer is never killed and its argv is never logged. On Linux the item is the file `<config dir>/.credentials.json`, replaced by a rename, never created; the grant checks the real `HOME` and the test markers at the grant and again before every read and write (`loginFileAllowed`), and dropping that check lets a test replace a user's real login. A `security` call made without a grant, or a test or scratch script without a throwing `setKeychainTestDeps` installed first, can write the user's real login. See `keychain.md` § Claude Code's login item.
- Claude Code's config file (`claudeCodeGlobalConfigPath`: a non-empty legacy `.config.json`, else `.claude.json` in `CLAUDE_CONFIG_DIR` or the home directory) has exactly two ACCOUNT writers, both in `auth/claude-code-config-file.ts`, and each touches one top-level key. Workspace trust (`ensureWorkDirTrust`, `mcp-session/work-dir-trust.ts`) is a third writer of the same file under the same `<file>.lock` contract: it adds `projects[<dir>].hasTrustDialogAccepted` and rewrites the whole JSON, so it reformats the file. `writeClaudeCodeOauthAccount` replaces the `oauthAccount` value: at a switch once the item reads back as T's (and puts H's kept block back when that switch rolls back), in the already-active repair, or in recovery of a completed switch; it takes `<file>.lock` after Claude Code's credential locks and never refreshes a token. `addClaudeCodeApprovedAccountMoves` only ADDS `"<key>": true` entries to `approvedAccountMoves` (never removes or changes one), run by `syncApprovedAccountMoves` before a switch while automatic switching is on (the pairs decided under the config lock from the account list read there, and decided again before the rename, a change withdrawing the write; a failed read skips; the 5 s deadline is checked by the clock after the first read, at the lock and before the rename); Claude Code's binary is never read, so a Claude Code that does not read that key ignores it; it takes only `<file>.lock`, refuses a missing file, and re-parses its splice before writing; any failure is a debug line and Claude Code's own dialog stays. claudish never reads Claude Code's code (no JavaScript taken from its binary, no string search of it, no hash allow-list): the lock folders, their order and stale ages, and the item's and the config file's keys are data facts in `claude-code-facts.ts`, proven by the nightly black-box probe (`scripts/claude-facts-latest.ts`) watching the real binary, and claudish still takes Claude Code's three credential locks for every item write, because it writes the item on Claude Code's behalf. Both write under `<file>.lock`, keep every other byte, read the file once under the lock and use those bytes for the parse, the copy aside and a compare just before the rename that aborts on any difference (Claude Code's unlocked fallback writer), refuse a file that exists but cannot be read, remove a stale lock and release their own only while it is the folder they judged or made (device, inode, mtime), and copy a file that does not parse aside, never overwriting it unread. Tests of either use a scratch HOME and CLAUDE_CONFIG_DIR (or an explicit scratch path): a test without them, or a reader handed no env (`confirmClaudeCodeAccount`, the account-moves sync in `pool-claude.ts`), reads or writes the user's real `~/.claude.json`, and nothing errors. See `accounts.md` § Claude Code's config file.
- Claude Code use sizes an account only inside its login item's read interval (`readIntervals`, from `harness-cursor.json`) and on closed days marked as read in full (`readDays`, the `harness-read` row that ends a day's hourly file). Only a feeder run that read everything moves an interval, the model gets an interval only together with the ledger rows it speaks for, and a day is compacted only once it is inside every known item's interval. Break any of the three and accounts are sized too small, or a day's use is lost for good, and nothing errors: the panel shows a wrong safe pace and switch time. See `allowance.md` § The Claude pool's rows.
- claudish signs from its store or refreshes a Claude account only when `claudeOwnership` says `claudish`; `unknown` (unreadable state, an open handoff, no owner) is treated as held, and ownership changes only through `commitOwnership`. Refreshing the account in Claude Code's item rotates its refresh token under Claude Code and logs the user out, with no error on either side. See `accounts.md` § The owner rule.
- The switching order (the soonest weekly refill first, refills within `REFILL_TIE_MS` a tie broken by the priority order) is decided only in `switchOrderCompare` (`auth/accounts/policy.ts`). The proxy's selection, the follow's `nextFollowTarget`, the follow child's and the proxy trigger's return check (`ranksBefore`), the MCP switch rule and the forecast's `sticky` fill all call it, so the auto-switch screen's "next" strip is what the follow will do. A second comparison anywhere else (a priority index, a sort by reset) shows one order on the screen and switches by another, and nothing errors. See `allowance.md` § The one switching rule.

## Commands

- `bun run build` — CLI and macOS bridge bundles. `bun run dev` — development mode.
- `bun run test` — the essential tier of `packages/cli`, then macos-bridge and
  `scripts/*.test.ts`. `bun run --cwd packages/cli test --tier full` runs every file of the
  package; `bun run --cwd packages/cli test src/x.test.ts` runs just that file. `bun run test:safe` — same,
  guarded against touching the real config. A run waits for a free machine-wide test slot
  (`CLAUDISH_TEST_SLOTS`, default 2; `testing.md` § Test slots), as do `ci-tests.ts --run` and
  `test:macos`.
- `bun run test:macos` — the macOS gate (`scripts/test-macos.ts`), on the ESSENTIAL tier: idle,
  pane and rest through `ci-tests.ts --tier essential` (sliced: idle 3, pane 6, rest 8),
  macos-bridge, `scripts/*.test.ts`, the Claude Code boot canary (`scripts/boot-canary.ts` on
  the Claude Code `.github/claude-code.version` pins, fetched with `npm pack`; the only
  Claude Code boot check) and `antigravity-fetch.test.ts`, each under the Bun its
  test.yml job pins, fetched with `bunx`, after `build:cli`. `--full` runs everything: the full
  tier of idle, pane and rest, plus the blind hook tests and hooks-loading's `src/hooks/s1-probe/`
  under release.yml's Bun `latest`. The pane suites run against `.github/magmux.env`'s magmux, downloaded with `gh`
  (signed in), checked against the pinned sum and version, first on PATH; the Mac's own magmux is
  never used. Needs network. `--dry-run` prints what it would fetch and run, and fetches nothing.
- `bun run review:routing` — the routing rulebook review (`scripts/routing-review.ts`): a
  `git archive` export of `--ref` (default `HEAD`; uncommitted edits are never reviewed), agent
  files removed, read by `claude -p --safe-mode` on your own Claude Code login. Exit 0 PASS, 1
  FAIL or unreadable, 2 usage; prints the `result.json` path. `--dry-run` prints the argv and
  starts nothing. A paid model call: run it on the release commit, or on a routing branch.
- Tiers: `packages/cli/scripts/test-tiers.json` lists at most 3 essential files per slow category
  (`pane/`, `mcp-session/`, `mcp-blackbox/`, `team*`, `recovery-contract/`, `hooks/`); every
  other file of those is weekly, and any other file measured at `heavySeconds` (2 s) or more is
  weekly unless `pinned` lists it (the silent-invariant guards). Pull requests run the essential
  tier of `idle` and `rest` on Linux (`macOnly` files are skipped there); `pane` runs on a PR
  nowhere. The weekly tier (every file the essential tier leaves out) runs on the owner's second
  Mac, m1 (`ssh m1`), in 7 nightly parts, one a night at 03:00, never on the Mac you work on: `scripts/weekly-macos-tests.ts` (`test:macos --part
  <k>/7`) under launchd, installed on m1 with `bun scripts/install-weekly-macos-tests.ts`
  (`--uninstall`). Each part writes m1's `~/Library/Logs/claudish-weekly-tests/part<k>.json`; a red
  part also writes `RED-<date>-part<k>.json` (date, part, commit, failing tests, log) for triage
  and a notification. `weekly-tests.yml` runs the `idle` and `rest` groups of the github tier on
  Linux on Sunday 11:00 UTC, without their `macOnly` files. The github tier is the essential
  files plus every weekly file measured under `githubMaxSeconds` or not measured yet; weekly
  files measured at `githubMaxSeconds` or more run only on this Mac. The tier does not cap a
  job's wall time: the target is every GitHub job under 50 s. Promoting a test: `testing.md`.
- `bun run typecheck`, `bun run lint`, `bun run format`
- `claudish --probe <model>` shows the adapter composition; `--debug` writes a log to `logs/`.
- Model syntax is `provider@model[:concurrency]` (`google@gemini-2.0-flash`, `ollama@llama3.2:3`); a bare name routes by a matching user routing rule, else by the chain gathered from the cloud models catalog and the accounts' dynamic models catalogs. Prefix meanings: `routing.md`.

## Commit messages

**The subject line is the release note.** `git cliff` copies it verbatim into `CHANGELOG.md`
and the GitHub Release (`cliff.toml`), and `claudish update` shows that text to users under
"What's New" (`update-command.ts`). Write it for a user scanning a list of changes. The same
rule covers PR titles and tag messages.

**Subject: `type(scope): verb object [condition]`**, at most 72 characters.

- `type` picks the changelog section: `feat` new capability, `fix` defect repaired, `perf`,
  `refactor` (no behaviour change), `docs`, `test`, `chore`. `chore: bump version` is skipped.
  Add `!` and a `BREAKING CHANGE:` footer when users lose something they relied on.
- `scope` is the component or provider: `picker`, `probe`, `routing`, `catalog`, `discovery`,
  `effort`, `errors`, `adapters`, `mcp`, `team`, `release`, or a provider name (`devin`,
  `ollama`). Required on `feat` and `fix`.
- Imperative verb, lowercase: add, remove, fix, send, resolve, read, reject, map, show, hide.
- Name the concrete thing: the function, flag, field, endpoint, provider, model id or HTTP status.
  A `fix` states the defect's symptom or condition.
- One change per commit. A subject that needs "and" is two commits.

**Never write:** metaphor or personification ("lowest rung", "off switch", "tearing its own
rows", "ask Devin", "in Devin's own spelling"); a principle instead of a change ("a model is
offered when something says it works"); grab bags ("and three release-review findings",
"misc fixes", "address review"); words that need the body to decode ("properly", "correctly",
"handle", "improve", "clean up").

**Body**, wrapped at 72, plain paragraphs in this order, each only when it applies: the problem
as observed (exact error text, status code, measured numbers); the cause (file and function);
what the code does now; the verification (the test that fails without the fix, or the live
measurement). The thesaurus applies. No narrative or rhetorical framing.

| Was (v10.1.1) | Write |
|---|---|
| ask Devin about swe-1.7 in Devin's own spelling | `fix(devin): route bare swe-1.7-style names to Devin, not OpenRouter` |
| minimal effort is the lowest rung, not the off switch | `fix(effort): map minimal to the lowest advertised effort level` |
| a model is offered when something says it works, never when nothing does | `fix(discovery): list only models with published chat capability` |
| show the provider's own error, not claudish's guess about it | `fix(probe): show the provider's error message instead of a derived hint` |
| stop the probe tearing its own rows, and drop a hop no key can satisfy | `fix(probe): suppress stderr log lines while the probe TUI is drawn` + `fix(routing): remove the qwen route binding that has no endpoint` |
| ask an older Ollama daemon for capabilities it lists only in /api/show | `fix(ollama): use the /api/show capability fallback in picker discovery` |
| keep what a provider says about its own models, and three release-review findings | `fix(picker): pass provider-reported capability to the chat filter`, plus one commit per finding |

## Releasing

**CI/CD publishes — do NOT run `npm publish`.** `release.yml` fires on the `v*` tag push,
generates `CHANGELOG.md` with `git cliff`, and publishes over OIDC. It runs NO test suite, so
the tag is the gate: everything must be green before it leaves the machine.

**The release gate has three parts, all green before the tag:** `bun run test:macos` (the
essential tier) on the release commit; `ssh m1 '~/.bun/bin/bun
~/Library/Caches/claudish-weekly-tests/repo/scripts/weekly-macos-tests.ts --check'`: every
one of the 7 nightly parts green within the last 7 days; and `bun run review:routing` on the
release commit, a PASS verdict. No GitHub workflow installs, downloads or runs Claude Code
(`scripts/no-claude-code-in-ci.test.ts`); it runs only on this Mac. No GitHub workflow runs the macOS
suites (`scripts/test-tier-workflows.test.ts` fails on a macOS runner). A part
missing, red or older than 7 days is run by hand on m1 (the same script with `--part
<k>`), one part at a time and never beside another heavy run: two concurrent runs on this Mac
fail pane tests on 5 s timeouts. A red run stops the tag even when the cause is machine load:
rerun once the Mac is quiet.

**Commit the version bump LAST**: once the PR's CI is green, re-check `git ls-remote --tags
origin`, commit the bump and push it, wait for THAT commit's PR CI to finish green, then merge
and tag the merge commit. A bump made early goes stale when main releases during review; the PR
then conflicts, and GitHub starts no pull_request workflow for a conflicting PR, with no error
shown.

Bump TWO files by hand — `package.json` and `packages/cli/package.json` (what npm publishes;
a stale value fails the publish) — then run
`bun run --cwd packages/cli scripts/generate-version.ts`. `packages/cli/src/version.ts` is
GENERATED from `packages/cli/package.json` and says so in its header; editing it by hand is
silently overwritten by the next `build`.

After `generate-version.ts`, run `bun run --cwd packages/cli generate:bundled-list` and commit
`packages/cli/src/providers/bundled-recommended-list.json` in the bump PR. It reads the production
backend, so it is a bump step: neither `build` nor `release.yml` makes that call. Any failure exits
1 and writes nothing; stop the bump and read the error. Only the generator writes that file, never
a hand edit.

**Never `git push --tags`.** Local `v7.8.2` diverges from origin's, so `--tags` exits
non-zero on every release — after the new tag has already landed. It reports failure over
success, which is the one outcome an automated release cannot recover from. Push the
explicit ref, which touches nothing else:

```
git tag -a v9.2.0 -F <message-file> <merge-sha>   # -F, not -m: backticks in -m are command substitution
git push origin refs/tags/v9.2.0
```

Re-check `git ls-remote --tags origin refs/tags/vX.Y.Z` IMMEDIATELY before tagging, not once
at preflight — a concurrent release burns the number in that gap, and the losing rebase
silently drops the now-empty bump commit.

**From a worktree** you cannot `git checkout main` (the primary checkout holds it). Open a PR
and merge it, or `git push origin HEAD:main` after `git rebase origin/main`. Either way, tag
the MERGE COMMIT, never the branch head CI did not validate. After any rebase merge, verify
`git show origin/main:packages/cli/package.json | grep version` really carries your bump.

## Linear tickets

Planning lives in Linear only: project **Claudish** (`P-MTL-73`), team **MAG Tools** (`MTL-`). The
milestones are delivery waves (`Wave 0 — Now, no blocker` … `Wave 5 — Low priority`); the order and
the dependencies are in the project document "Claudish delivery flow". Every open GitHub issue has
exactly one Linear ticket that links it.

- **Start a task:** find its ticket (search the project, and the GitHub issue's mirror). If there is
  none, create one in the Claudish project with a milestone, a priority and the evidence. Then set it
  **In Progress** before the first edit. An In Progress ticket is how parallel sessions see that the
  work is taken; work with no ticket is invisible and gets done twice.
- **While working:** record what changes the plan on the ticket: a narrowed cause, a new blocker
  (`blocks` / `blockedBy`, not prose), a split-out follow-up as its own ticket.
- **Finish a task:** set the ticket **Done** only after the fix is merged and verified, with a
  comment naming the commit or PR and the verification. Stopped or obsolete work goes to
  **Canceled** with the reason, never left In Progress. A ticket that tracks a GitHub issue closes
  together with that issue.

Session procedure (merge rule, release gates, shared environments, the user's standing rules): `.claude/orchestrator/workbook.md`.

## Session artifacts

`ai-docs/` is TRACKED; `ai-docs/sessions/{task-slug}-{YYYYMMDD-HHMMSS}-{hash}/` is GITIGNORED and
does not survive a fresh clone or `git worktree remove`. Work there — scratch notes, raw runs,
probe scripts — rather than `/tmp`, but put anything meant to outlive the session somewhere
tracked: `ai-docs/reports/` for findings, `ai-docs/benches/` for evals, `ai-docs/architecture/`
for rationale. Three write-ups already died this way.

## Learned Preferences

### Tools & Commands
<!-- learned: 2026-03-28 session: 03cd7cc5 source: repeated_pattern -->
- Use `bun` for all package management and scripts (`bun run build`, `bun test`, etc.) — not npm or yarn
<!-- learned: 2026-04-06 session: df311293 source: repeated_pattern -->
<!-- revised: 2026-07-26 — root cause was a missing Ollama embedding model, not mnemex itself -->
- Prefer mnemex AST lookups over grep for symbol/caller questions: `mnemex --agent symbol|callers|callees "Name"`
- Semantic search is `mnemex --agent search "concept"` — NOT `map`, which ignores its argument entirely and always dumps the same PageRank overview
- `search` needs Ollama serving `nomic-embed-text` — without it embeddings are zero-length, so search is useless and `status` panics with a lance divide-by-zero. Fix: `ollama pull nomic-embed-text` → `rm -rf .mnemex/vectors` → `mnemex index`

### Workflow
<!-- learned: 2026-04-06 session: df311293 source: explicit_rule -->
- Don't run claudish directly in main bash — use dedicated MCP sessions (`create_session`) or `/delegate`
<!-- learned: 2026-09-02 source: near_miss -->
- NEVER `git stash` from a worktree. The stash stack is shared with the main checkout and
  every sibling worktree, and concurrent sessions push and pop it. A bare push/pop pair is
  not symmetric: another session can push between yours, so your `pop` takes THEIR work and
  buries yours where nobody is looking. Both trees then look plausible and neither errors.
  Set work aside with a temporary WIP commit, or copy the file out and back. To revert a
  file for a mutation test, copy it — do not use git.
- Deep rationale goes in `ai-docs/architecture/`, not here. Add it there and name the trigger in the list above.

## Code Search

Added by the `code-search` plugin.

### The tool surface

| Tool | Present | Takes |
|---|---|---|
| `code_search` | always | `query` (free-form), `intent`, `scope` |
| `find_dependencies`, `find_dependents`, `call_tree`, `find_implementations`, `impact` | only when the configured engine genuinely supports that operation | `symbol`, `depth` / `max_depth`, `scope` |
| `Read`, `Grep`, `Glob` | always | — |

**Read the tool list; never assume a structural tool exists.** Absence means the configured
engine cannot answer that class of question at all — not that it would be slower or
approximate. Say so in the report and answer with what is present.

`code_search` infers intent from the query, so write the real question. Pass `intent` only to
override an inference you have watched go wrong. Every response names the capability that
served it — read that field.

### Routing

| The request is about | Route to |
|---|---|
| meaning, behaviour or a flow | `code_search` |
| the shape of the system, or a **named** symbol and what touches it | `code_search`, then the structural tools |
| an exact literal, an occurrence count, or a filename pattern | `Grep` / `Glob` |

Text search is the correct tool for the third row — that is routing, not a fallback. The rule
is to name the method behind each finding, never to avoid a tool.

### Discipline

- Search before reading. Three or more files in one investigation means one ranked query first.
- Read only the line ranges returned, and re-resolve them before acting — edits move them.
- Never rank-truncate a result set; narrow with `scope` instead.
- An error and an empty result look alike and mean opposite things. Establish which you have.
- Centrality is tiers, not a threshold. Absent centrality means unknown, not low.

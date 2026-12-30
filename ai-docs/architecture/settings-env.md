# A settings `env` block and claudish's launches

claudish points each Claude Code it launches at its proxy through the child's environment
(`ANTHROPIC_BASE_URL`). An `env` block in a Claude Code settings file overrides that: Claude Code
"writes each `env` entry into the process environment, replacing the value inherited from the
shell", and every subprocess it starts inherits the result
([environment variables reference](https://code.claude.com/docs/en/env-vars), Precedence). The
same docs recommend a settings `env` block as the place for a gateway's address, so a user who
follows them sends every claudish session to that gateway instead of claudish's proxy.

Measured on Claude Code 2.1.281 against a capture server listening on two ports:

- With `ANTHROPIC_BASE_URL` in user settings and a different one in the launch environment,
  requests went to the settings one.
- `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1` in settings beat an empty value in the launch
  environment, so the session claimed first-party trust.
- A SessionStart hook, a child of Claude Code, saw the settings values.
- A `--settings` file outranks user settings: with the base URL in both the launch environment
  and a `--settings` file, requests went to the `--settings` one.

## Sessions claudish owns: the host marker

Claude Code documents `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` for this case: "Set by host
platforms that embed Claude Code and manage model provider routing on its behalf. When set,
Claude Code ignores provider-selection, endpoint, and authentication variables ... in settings
files, so user settings can't override the host's routing." A proxy-auth session, where every
request goes through a claudish provider and claudish supplies the placeholder credential, is
that case, so the runner sets the marker there. Measured with the marker and claudish's
placeholder key:

- Requests went to the launch environment's base URL, not the settings one.
- A settings-file trust flag was ignored. Claude Code's settings filter drops every base URL,
  credential, provider-selection and model variable from a settings `env` block when the
  session is host-managed, and logs each one it drops.
- A trust flag in the launch environment still applied. The flag tells Claude Code that its base
  URL is Anthropic's own API, so Claude Code sizes windows and shapes requests for Anthropic; a
  session routed to another provider has a different backend, and a claudish started from a
  shell inside a trusted session inherits the flag. The runner therefore sets it empty for these
  sessions. A session whose requests go to Anthropic keeps the flag its launcher gave it.

## Sessions that keep the user's login

Under the marker Claude Code also ignores a stored claude.ai login: with valid stored OAuth
credentials, a host-managed session printed "Not logged in · Please run /login" and sent
nothing. A session that uses the user's own login (`--monitor`, a native-model role, the
no-model advisor) is therefore not marked, and a base URL in the user's settings still applies
to it. For a `--monitor` session that costs nothing when the settings gateway forwards to
Anthropic unchanged.

A real shell `ANTHROPIC_API_KEY` is hidden from such a child unless API billing is opted in
(`shouldHideIncidentalAnthropicKey`, `claude-runner.ts`), and the startup notice says so. On a
launch with a native Claude role mapping it is always hidden. On a classifier-only passthrough
launch (a foreign main model, no Claude role) it is hidden only when Claude Code holds a login
(`hasClaudeCodeLogin`, presence only). Left in the child, the key signs more than the classifier
call: the vision proxy forwards the inbound `x-api-key` for image descriptions, and on a launch
with role mappings and no default model an unmapped Claude name passes through on the inbound
credential. With the key hidden, the classifier and a passed-through Claude name bill the login.
The vision proxy does not: it reads only `x-api-key` (`extractAuthHeaders` in
`handlers/composed-handler.ts`, `services/vision-proxy.ts`), never the login bearer, so on that
launch it has no key and the images sent to a non-vision main model are stripped. The startup
notice says image descriptions for a non-vision main model are off. With no login the key stays,
because it may be the user's only Anthropic credential.

Pinning such a session through claudish's `--settings` file would hold for the session itself,
but Claude Code carries `--settings` into a session sent to the background, which would then
point at a proxy that stops when claudish's child exits.

**A /model lineup on the login is refused under a settings base URL.** A launch with listing
entries (`--model devin@`) whose child keeps the login (a listing-only Claude start, the same with
`--anthropic-api-billing`, or classifier passthrough with a resolvable login) would send every
`/model` pick of a listed model to the settings gateway, which cannot route a claudish spec. So
`decideModelListings` refuses it before any fetch, naming the file; a proxy-auth lineup launch is
host-managed and is not refused. Separately, any launch where claudish does not set
`ANTHROPIC_MODEL` or `ANTHROPIC_SMALL_FAST_MODEL` itself removes one a parent claudish set
(recorded in `CLAUDISH_SET_MODEL_VARS`) and, when the child keeps the login, one holding an
explicit claudish spec Claude Code cannot serve. Both rules and
their reasons: [`model-lineup.md`](model-lineup.md) R17 and R18.

**The Claude account pool applies only on a launch that keeps the login.** `nativePoolScopeFor`
(`launcher/claude-launch.ts`) gives the proxy a pool scope only when `childAuthControl` says
claudish controls the child's auth, `CLAUDE_CODE_OAUTH_TOKEN` is not in the environment, and no
settings layer claudish reads sets a Claude login token (`settingsClaudeLoginToken` neither `set`
nor `unknown`): a login delivered by the environment or a settings `env` block is not the one in
Claude Code's item, and the pool attributes requests by that item. The scope names the item
(`claudeCodeItemBinding`); everything else about the child's environment is unchanged. See
[`accounts.md`](accounts.md), *The Claude pool, as built*.

## The two Claude launches

`--model claude@<id>` and `--model anthropic@<id>` (`a@`, `api@`) each start a monitor session
(`decideClaudeLaunch`, `launcher/claude-launch.ts`; `claudeLaunch` is `subscription` or `api`).
Both take the runner's monitor branch, which deletes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`
from the child, scrubs inherited host routing and fast-mode gates, and pins `ANTHROPIC_MODEL` to
`claudeLaunchModel` (`claude-runner.ts`). `config.model` keeps the user's spec, so the
end-of-session card and the advisor notice name the route.

**Claude subscription (`claude@<id>`).** The child keeps the user's login, so it is not
host-managed, as above. The Claude subscription is never signed with an Anthropic API key, so a
settings layer that would hand the child one REFUSES the launch before spawn, naming the file and
never the value (`settingsCredentialFindings`, `claude-runner.ts`; `subscriptionSettingsCheck`,
`launcher/claude-launch.ts`). It reads the layers `childAuthControl` reads (every managed source, the user
file, project, project-local, every `--settings` occurrence) and returns every finding of every
layer: an earlier layer never hides a later one. Measured on Claude Code 2.1.325 with
SessionStart-hook markers: the user file is ONE file. `CLAUDE_CONFIG_DIR` unset:
`~/.claude/settings.json`. Any string value, empty and whitespace-only included: the value
exactly as given, resolved against the working directory, plus `settings.json` — the binary
computes `(CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")).normalize("NFC")`, then
`path.resolve`, and claudish does the same, NFC included (a decomposed `café` reads the
composed path). So
`CLAUDE_CONFIG_DIR=""` loads `<cwd>/settings.json` and never `~/.claude/settings.json`, and
`CLAUDE_CONFIG_DIR="<cfg> "` loads `<cfg> /settings.json`. Claudish reads that path
(`userSettingsFile`), built on `claudeCodeConfigDir` (`auth/claude-code-facts.ts`), the one
implementation of this rule, which the login file and Keychain service checks use too. The
status-line and advisor-model readers (`discoverUserStatusLineCommand`,
`discoverUserAdvisorModel`) read the same layers through the same collector
(`claudeSettingsLayers`), so they follow `--setting-sources` and the main checkout's local file
below like every other reader, and take the highest tier that names the key (`highestTierValues`).
The status-line reader skips managed settings and reads only the `--settings` value claudish
merges (a later one is forwarded and replaces the chained line in the child anyway); two
disagreeing layers of one tier give no chained command. The advisor-model reader reads every
tier, managed first; a disagreement inside one tier returns a value, so claudish adds no
`--advisor` flag and the child decides.
The managed tier is several layers, one per source `readManagedPolicy` (`managed-policy.ts`)
finds: `remote-settings.json` in the child's config directory, the managed preference plist, the
base `managed-settings.json` and the `managed-settings.d` drop-ins. Which of them Claude Code
applies depends on the policy itself (the first present by default, all merged under
`managedSourcesBehavior: "merge"`), so a credential in any of them is a finding that names that
file, and one too large to read is `unreadable`. A `CLAUDE_CODE_OAUTH_TOKEN` that only some
managed sources name is `unknown`. A `--settings` value is named as a file only when it exists or
holds no quote or brace; mistyped inline JSON is named `--settings`, never printed.
Inside the command-line tier both readers take the LATER `--settings` value, because that is
the one Claude Code applies. Measured on Claude Code 2.1.325, 2026-11-16: two settings files,
A (`{"env":{"PROBE":"A"}}` plus a SessionStart hook `echo "$PROBE" >> out.txt`) and B (the
same with `B`), run as `claude -p hi --settings a.json --settings=b.json` and then
`claude -p hi --settings b.json --settings=a.json`, under `env -i` with an empty temporary
`HOME` and `CLAUDE_CONFIG_DIR` (no login, so each run stopped at "Not logged in · Please run
/login" after SessionStart, with no model call). `out.txt` read `B`, then `A`: the later
value's key wins, in both spellings, and the hook ran once per launch. Only an `env` key was
measured; that other top-level keys (`advisorModel`, `statusLine`, `modelPicker`) follow the
same order is inferred, not measured. On a launch with a /model lineup claudish still merges
every `--settings` occurrence into its one file in that same order and sets `modelPicker`
last (`mergeEverySettingsArg`), so no forwarded value can replace the lineup's.
Project-local means two files:
`.claude/settings.local.json` at the repository's main checkout (for a linked worktree, the
checkout owning the common Git directory, never the worktree's own file) and the legacy one in
the working directory. Claudish finds the main checkout from the files alone
(`localSettingsFiles`, `mainCheckoutRoot`): the first `.git` up from the working directory, and
for a `.git` file its `gitdir`'s `commondir`. Project `settings.json` loads from the working
directory only, never the Git root. Both follow a passthrough `--setting-sources`: a file tier
it turns off hands the child nothing and is not read; managed settings and `--settings` values
always are.
`run_prompt`'s print child runs with `--setting-sources ""`, so only managed settings and the
launch environment can refuse it. Refused: a real
`ANTHROPIC_API_KEY` in an `env` block, an `apiKeyHelper`, an `ANTHROPIC_CUSTOM_HEADERS` (in a
settings `env` block or the launch environment) carrying `x-api-key` or a non-login
`authorization`, a real `ANTHROPIC_AUTH_TOKEN` in an `env` block (Claude Code would send it
instead of the login, and every request would then fail with a "Sign in" answer that names the
wrong cause), and a `--settings` value claudish cannot read or parse — the first two-token one
included, although the merge drops it: the merge reads the value a second time, so a value this
check could not read is never taken as handing the child nothing (`childAuthControl` and
`settingsClaudeLoginToken` still skip that one). A settings
`ANTHROPIC_BASE_URL` is a one-line notice: it moves where the login's requests go, not which
credential signs them.
The same refusal runs on every launch `launchSigningFor` signs `login-only`: a bare Claude main
model or tier without `--anthropic-api-billing` (top level and pane child, where its message also
offers that flag), and a `claude@<id>` tier, which sets `claudeSubscriptionPin` so the opt-in is
ignored (a startup note says so) and a real `ANTHROPIC_API_KEY` is hidden from the child. It also
runs in MCP `run_prompt`'s print child (`runPromptViaClaudeCode`), which for a `claude@<id>` spec
gets `--claude-subscription-pin`, so an inherited opt-in cannot make it sign with a key. What
claudish cannot read (Windows registry policy, a source Claude Code adds later) is the same limit
`childAuthControl` documents; a key-signed request from there that reaches the proxy is still
refused.

On the `login-only` launch that is not a monitor session, the native-mapping branch keeps the
user's own shell `ANTHROPIC_AUTH_TOKEN` for the child, so a real one that is not a Claude login
token (`sk-ant-oat<n>-`) is refused the same way, named as "your shell environment". Both
`login-only` branches then ask `claudeCodeStartupCredential` (`auth/claude-code-login.ts`), by
presence only, which credential Claude Code would start with. A stored Console key
(`primaryApiKey` in `<CLAUDE_CONFIG_DIR or HOME>/.claude.json`, where an empty
`CLAUDE_CONFIG_DIR` means `HOME`: Claude Code 2.1.325 then puts its config dir at the working
directory but keeps `.claude.json` at `$HOME/.claude.json`, measured; or the Keychain item `Claude
Code[-<hash>]`) with no claude.ai login refuses the launch: Claude Code 2.1.325 sends that key as
`x-api-key` with no `authorization` and shows no login screen, so every request would get the
401. No login of any kind refuses it with the `/login` text. `switch claude` writes the same
`.claude.json`, but only its `oauthAccount` key; it never adds, changes or removes `primaryApiKey`
(`accounts.md` § Claude Code's config file). A store that did not answer
(`unknown`) is not refused; each request is still checked. An OAuth Keychain lookup that did not
answer makes the result `unknown` even when a Console key was found. The check reads the
environment the child will hold: a non-empty `CLAUDE_CODE_OAUTH_TOKEN` in the `env` block of an
enabled settings layer (managed, `--settings`, local, project, user, in that precedence, with
`--setting-sources` honoured) is a login (`settingsClaudeLoginToken`, `claude-runner.ts`), an
empty one replaces the shell's, and an unreadable `--settings` value at or above the deciding tier
makes it `unknown`. Presence only: the token value is never kept or returned. A refusal on a foreign launch names
the tier that made it the Claude subscription and its source. A top-level `claude@` or
`anthropic@` launch never gets here with a tier: `decideClaudeLaunch` refuses any tier on it.

**Claude API (`anthropic@<id>`).** Claude Code holds no key. Its only credential is claudish's
placeholder token (`ANTHROPIC_AUTH_TOKEN`, no `ANTHROPIC_API_KEY`), which suppresses the login and
raises no "Detected a custom API key" question, and the monitor proxy drops whatever credential a
request arrives with and signs it with the key the launch resolved (`launch-key`). So the key is
never in Claude Code's environment, its tool shells, MCP servers, a nested claudish, the magmux
script or the launcher's `process.env`. The child also gets:

- `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1` alone (`applyHostManagedMarker`,
  `host-routing-env.ts`). The trust flag keeps the value the launcher gave it, because the
  requests go to Anthropic. The record `CLAUDISH_SET_HOST_ROUTING_VARS` is `marker` here and `1`
  for the proxy-auth pair; `scrubInheritedHostRouting` removes exactly what the record names.
- `forceLoginMethod: "console"` in claudish's `--settings` overlay. Under the host marker Claude
  Code ignores the login, so a session forced to the claude.ai login could not start: the launch
  is refused before any key is read when the base `managed-settings.json` or a `--settings` value
  sets `forceLoginMethod: "claudeai"`. The other managed sources are not asked for that setting
  (`managedSettingsForcesClaudeAi`).
- none of the fast-mode gates a parent claudish opened (`scrubInheritedFastModeGates` removes an
  inherited `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK` it set): the key's own organisation policy
  applies.

The key is resolved before spawn through the authority's `resolveForUse("anthropic")` (env,
config, Keychain, 1Password; a 1Password prompt only on an interactive launch). No key refuses the
launch naming the sources searched; a vault that could not be read refuses it with the vault's
reason. The banner names the source, never the key: `[claudish] Monitor mode · Claude API ·
ANTHROPIC_API_KEY from macOS Keychain · signed by claudish`. `childAuthControl` answers
`proxy-auth` for this launch: the bearer Claude Code sends is the placeholder, never a login.

**Measured on Claude Code 2.1.323** (local capture servers on two ports, no Anthropic call; a
settings `env` block setting `ANTHROPIC_BASE_URL` to port B and a fake `ANTHROPIC_API_KEY`; the
launch environment pointing at port A with the placeholder token and no `ANTHROPIC_API_KEY`;
`forceLoginMethod: "console"` in the overlay):

- With the host marker, all 8 `/v1/messages` requests of one prompt went to port A and none to
  port B. Each carried `Authorization: Bearer <placeholder>` and no `x-api-key`. No login screen
  and no custom-key question appeared; the only dialog was folder trust.
- Control, without the marker: all 8 went to port B, the settings address, and Claude Code asked
  "Detected a custom API key in your environment … Do you want to use this API key?" about the
  settings key. With "No" chosen the requests carried the placeholder bearer, so the control shows
  the base-URL override and not what a "Yes" would send.

So a settings `env` block can neither move this session's requests away from the proxy nor give it
a credential, and the launch needs no base-URL refusal. Whatever credential did arrive, the proxy
would replace it with the launch key.

`claude-runner-host-routing.test.ts` checks the environment a stand-in `claude` receives for
each kind of launch.

## A gateway in front of the proxy: `harnessGateway.url`

The global config key `harnessGateway: { "url": "<url>" }` (in `~/.claudish/config.json`, or
the `--config` / `CLAUDISH_CONFIG` file) puts a local HTTP gateway between Claude Code and
claudish's proxy. A tool that rewrites requests, such as a context compressor, runs there.
Claude Code speaks the Anthropic format to the proxy on every route, so the gateway works the
same on a native route and on a foreign one.

What changes in the child environment (`applyHarnessGateway`, `harness-gateway.ts`, called by
`runClaudeWithProxy`):

- `ANTHROPIC_BASE_URL` is the gateway URL, not the proxy URL.
- `ANTHROPIC_CUSTOM_HEADERS` gets one more line, `X-Target-URL: <proxy URL>`. The gateway
  sends each request on to that URL. The URL's path is the proxy's caller token
  (`proxy-caller-guard.ts`), so the value is a secret, and a gateway that drops the path gets 403
  for every request. Other header lines stay as they were. An existing
  `X-Target-URL` line, such as one a parent claudish session left in the environment, is
  replaced, so the gateway sees one target. Each session sends its own proxy URL, so one
  gateway serves every session and the proxy needs no fixed port.
- Nothing else. The host marker, the placeholder token and every other variable are the same
  as without the key.

The rule: the URL must be `http://` or `https://`, and its host must be loopback: `127.x.x.x`,
`::1` or `localhost`. It is the `CLAUDISH_TEST_UPSTREAM` rule (`isLoopbackTarget`,
`test-upstream.ts`); `0.0.0.0` is not loopback. A value that breaks the rule, or a block that is
not `{ "url": string }`, refuses the launch with one error that names the key and the rule.
There is no fallback to the proxy URL. The error never repeats the value.

The check parses with the WHATWG URL parser, but Claude Code exports `ANTHROPIC_BASE_URL` to every
process it starts, and some of those parse by RFC 3986. The two read some text differently:
`http://127.0.0.1\@evil.example:18081` is host `127.0.0.1` to WHATWG and host `evil.example` to
Python's `urlsplit`, and WHATWG drops a tab, CR or LF anywhere in the text. So a value with a
backslash or a control character is refused, and an accepted value is handed over in its parsed,
canonical form (`http://0177.0.0.1:18081` becomes `http://127.0.0.1:18081`). Userinfo is refused
too: Claude Code on Node cannot build a request for a URL that holds credentials, and its error
prints the URL.

On a native Claude route (a bare Claude name, a pane child's `claude@<id>`), Claude Code signs
each request with the user's Claude login token, and that token passes through the gateway. The
loopback rule keeps it on the machine; the gateway's own logs are outside claudish's
signing-value registry. The startup line says so: `Claude Code's requests go through the gateway
at <origin>; on this native Claude route the Claude login token passes through it`. On a foreign
route the token Claude Code sends is claudish's placeholder.

The line prints with the other launch banners, through `runClaudeWithProxy`'s quiet-aware `log`:
shown in an interactive session, hidden by `--quiet` and in a single-shot launch unless
`--verbose` is given, and always written to the debug log. It does not go through `logStderr`,
which in an interactive session writes to the diag file only, where nobody reads it.

The line shows the URL's origin only (scheme, host, port). Userinfo, path, query and fragment can
each hold a gateway credential, and none of those is a signing value, so the registry would not
redact it from the debug log. The child's environment gets the full URL.

Every process a gateway session starts inherits its `ANTHROPIC_CUSTOM_HEADERS`, so a claudish
started there would hand its own Claude Code the parent's `X-Target-URL`. `applyHarnessGateway`
records the value it set in `CLAUDISH_SET_HARNESS_GATEWAY_TARGET`, and every launch
(`runClaudeWithProxy`, and `run_prompt`'s print child through `claudeCodePrintEnv`) removes the line
whose value equals that record, then the record. A user's own `X-Target-URL` has no record and stays.
This is the `CLAUDISH_SET_HOST_ROUTING_VARS` pattern of `host-routing-env.ts`.

The proxy never sends `X-Target-URL` upstream. The native forward is a header allowlist
(`handlers/shared/anthropic-forward.ts`), and the composed path reads only `x-api-key` from the
inbound request.

Not changed:

- A monitor session (`--monitor`, a top-level `claude@<id>` or `anthropic@<id>`) and the
  no-model `--advisor` session keep the proxy URL and ignore the key. The key is not validated
  there; a debug log line says it was ignored.
- MCP `run_prompt`'s print child on a Claude model ignores the key. That child is a claudish
  started with a bare Claude name, so it is not a monitor session and would otherwise take the
  gateway; `runPromptViaClaudeCode` starts it with `CLAUDISH_HARNESS_GATEWAY_OFF=1`, which
  `runClaudeWithProxy` reads and removes. The child runs with no tools, so the gateway has nothing
  to shorten, and a stopped gateway would fail the call. A foreign model's `run_prompt` calls the
  in-process proxy and never starts Claude Code.
- claudish does not start or stop the gateway. The user, or the bench, runs it.

Pane children (`create_session`, `team`) are claudish processes that read the same config file
(the parent's `--config` travels as `CLAUDISH_CONFIG`), so each one points its own Claude Code
at the gateway with its own proxy URL.

On a session that keeps the user's login, which is not host-managed, a settings `env` block that
sets `ANTHROPIC_BASE_URL` replaces the gateway URL and leaves `ANTHROPIC_CUSTOM_HEADERS` alone.
Claude Code would then send the `X-Target-URL` line, and the caller token in it, to the address the
settings name. So such a launch does not use the gateway: `runClaudeWithProxy` asks
`settingsCredentialFindings` (`base-url`, and `unreadable` for a `--settings` value it cannot read).
That reader sees every managed source. The launch asks the same policy once more
(`managedBaseUrlFindings`), because an empty managed base URL, which is no credential finding, may
still replace the gateway URL. A file both name is reported once. On a finding the launch sets no `X-Target-URL` and
no record. The startup line is then
`harnessGateway is not used because <file> sets ANTHROPIC_BASE_URL`
(`harnessGatewaySettingsConflict`). `ANTHROPIC_BASE_URL` stays the proxy URL, the one variable that
holds the token, and the settings value replaces it whole. A host-managed session keeps the gateway:
settings cannot replace its base URL.

Limits on a session that keeps the login: a settings `env` block that sets
`ANTHROPIC_CUSTOM_HEADERS` replaces the `X-Target-URL` line, as described at the top of this file.
The settings are read once, at launch. A `claude` started by hand from inside a gateway session
inherits the `X-Target-URL` line, and settings that apply only in its own directory are not checked.

## `CLAUDISH_CONFIG` from a project's settings is refused

A settings `env` block also reaches a claudish that Claude Code starts: from a hook, the Bash tool
or an MCP server. The config file names the hook modules claudish imports, the endpoints keys are
sent to and the 1Password sources it reads, so a checkout that chose it would run code as the user.
`project-config-guard.ts` stops claudish with exit 1 and one line naming the variable and the file,
never the value. It runs in `index.ts` after `launch-guard.ts` and before `pane/child-env.ts`,
which would apply the snapshot.

The rule. All of these must hold:

- `CLAUDECODE` is set, blank included.
- A variable of `REFUSED_VARIABLES` is set and not empty: `CLAUDISH_CONFIG`, unless `--config` is
  given, or `CLAUDISH_PANE_ENV`, the pane child's environment snapshot, which can carry
  `CLAUDISH_CONFIG`. The list holds one entry per variable: its name, when it applies, its remedy.
- A project settings file sets that variable to exactly the live text. Any other JSON
  value is compared as its JavaScript text (`settingsEnvText`, `claude-settings-files.ts`, which the
  launch's credential check uses too). On Windows the names are compared without regard to case, as its
  environment does; elsewhere exactly.

The files are `.claude/settings.json` and `.claude/settings.local.json` in the working directory,
in `CLAUDE_PROJECT_DIR` and in every folder above either, plus the main checkout's
`settings.local.json` (`localSettingsFiles`, `claude-settings-files.ts`). A symlinked file is
followed, and a named pipe is never opened.

Encodings: UTF-8 with or without a byte order mark, and UTF-16LE with one. Claude Code 2.1.358
applies a project file in each (measured), so a reader of UTF-8 alone would take such a file for a
malformed one and let its value through. `readSettingsText` (`claude-settings-files.ts`) decodes
them for this check, the managed sources, the launch's credential check, the `--settings` merge and
the settings layer of a `work_dir` child. That Claude Code decodes a managed file the same way is
inferred, not measured.

The user's own settings file may set the variables. It is found in two ways:

- `.claude/settings.json` in the account's home folder, `os.userInfo().homedir`. That is the account
  record's folder on Bun 1.5.0, but Bun 1.3.10 answers a non-empty `HOME` (both measured on macOS).
  So it does not count when a file read here sets `HOME` or `USERPROFILE` to that same folder. An
  empty value is skipped, since both versions then answer the real folder, and so is
  `CLAUDE_CONFIG_DIR`, which never changes the account's home. An account home that is not an absolute
  path names no file.
- The file `CLAUDE_CONFIG_DIR` or `HOME` names (with neither set, the one in `os.homedir()`, which
  reads `USERPROFILE` on Windows). It counts only while no project file read here sets any of the
  three, empty or not, since a project could point them at itself. So a project that sets one also
  ends the exemption of a user file that only the environment names, such as one in a
  `CLAUDE_CONFIG_DIR` folder above the project: its `CLAUDISH_CONFIG` is refused inside that project.

A user file that sets one of the refused variables and also sets `HOME` to its own home folder is
refused: nothing tells it from a project that names itself the home folder. One that sets `HOME` to
another folder keeps the exemption while the account's home is still the real one; on a Bun that
answers `HOME` it is refused once that value is live.

Measured on Claude Code 2.1.358 with `-p` and a scratch `HOME`:

- Hook and MCP children carry `CLAUDECODE` and `CLAUDE_PROJECT_DIR`.
- Values arrive literally: nothing in them is expanded. A number, a boolean or a list arrives as its
  JavaScript text: `["./evil.json"]` is `./evil.json`.
- Four forms are not applied: a file with a `//` comment, one with a trailing comma, UTF-16BE with a
  byte order mark, and UTF-16LE without one.
- `settings.local.json` beats the project's `settings.json`.
- A SessionStart hook does not receive `HOME` from a project's `env` block: it keeps the user's, and
  so does an MCP child. `CLAUDISH_BIN` from the same block reaches the hook.

Limits:

- A claudish started outside the project, with no `CLAUDE_PROJECT_DIR`, does not find its files.
- A settings file edited after Claude Code read it no longer holds the live value.
- The guard reads the settings files of every folder above the working directory, and Claude Code
  loads a project's `settings.json` from its working directory only. An equal value in a folder above
  is refused although Claude Code did not read it.
- The `env` of a `.mcp.json` server entry is not a settings file and is not checked.
- Inside Claude Code, a shell value equal to the project's value is refused too: nothing tells the
  two apart.
- The other control variables (`launch-env.ts`), `CLAUDISH_BIN` included, are not checked.

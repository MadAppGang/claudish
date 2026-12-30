# MCP Server Mode

**Use any claudish model as a tool inside Claude Code.**

Claudish isn't just a CLI. It's also an MCP server that exposes external AI models as tools.

Claude can call Grok, GPT-5, or Gemini mid-conversation to get a second opinion, or delegate a task to another model as a full async session that it polls and answers with `send_input`.

The server exposes **20 tools** across four groups: low-level (3), agentic (4), session (12), and debug (1).

### Requirements for `team` and sessions

Every `team` slot and every `create_session` session is a real, interactive Claude Code session
running your model, inside its own headless [magmux](magmux.md) pane. That needs:

- **magmux 0.18.0 or newer.** It is bundled with the npm package on macOS and Linux; otherwise
  install it with `brew install MadAppGang/tap/magmux`. Without it, `team(mode:"run")`,
  `create_session` and the CLI's `claudish team` / `--team` refuse with
  `Error: magmux_unavailable: …` instead of falling back to anything else.
- **macOS or Linux.** Windows is not supported for MCP `team`, `create_session`, or the CLI's
  `claudish team` / `--team`. The other tools work everywhere.
- At most 48 live panes per user, across every claudish process; past that a new run or session is
  refused with `Error: pane_limit: …`.

---

## Quick Setup

**1. Add to your Claude Code MCP settings:**

```json
{
  "mcpServers": {
    "claudish": {
      "command": "claudish",
      "args": ["--mcp"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-v1-your-key-here"
      }
    }
  }
}
```

**2. Restart Claude Code**

**3. Use it:**
```
Ask Grok to review this function
```

Claude will use the `run_prompt` tool to call Grok.

---

## Available Tools

### `run_prompt`

One quick prompt, straight to one model's API: a single request and its answer. No Claude Code
session, no tools, no files, no conversation state — this is not subagent work. For a task that
needs tools, files or more than one turn, use `create_session` (one model) or `team` (several
models). Non-Claude models (Kimi, GLM, Qwen, MiniMax, Gemini, GPT, Grok, …) go through claudish's
routing straight to the provider's API.

**Parameters:**
- `model` (required) - Model name or model spec. A bare name auto-routes to the best provider (e.g., `kimi-k3`, `glm-5.3`); `provider@model` pins the provider (e.g., `google@gemini-4-argon`, `or@x-ai/grok-4.7`).
- `prompt` (required) - The prompt to send
- `system_prompt` (optional) - System prompt for context
- `user_required_provider` (optional) - `true` when you, the user, named the provider: the `provider@model` spec is sent as given. Without it, a `provider@` on a cloud catalog model is removed so claudish routing picks the provider from your setup; the answer names what was removed. Local providers, custom URLs and chains are never changed
- `user_required_model` (optional) - `true` when you, the user, named this exact model. Without it, a bare name outside the recommended list starts nothing: a name that is not a model answers `unknown_model:`, a catalog model that is not recommended answers `not_recommended:`, both with the matching recommended ids and the whole recommended list. A web address (`http://host/<model>`) answers `unknown_model:` too
- `effort` (optional) - Reasoning effort for this request (`none` … `max`). Take it from the `list_models` effort table; `default` keeps Claude Code's own. Omitted while the model has a row in the table, nothing runs and the answer is `needs_effort:` with that row. Sent as `output_config.effort` and mapped onto the levels the model's connection publishes; ignored for a bare Claude name

There is no output-limit parameter. The request carries no `max_tokens`, so the provider applies
its own default.

An answer that stopped early, at the provider's output limit or because the stream broke, ends with a `Cut off` line. When the provider reports an error in the middle of an answer, the tool returns that error together with the text written before it. When a model spends its whole output limit on reasoning, the error says so: try a lower `effort`.

**Claude models.** A bare Claude name (`claude-*`, `opus`, `sonnet`, `haiku`, `internal`) does not
go to an API from the MCP server. It runs as one Claude Code print-mode call through claudish
(`claudish -p --model <model> --output-format json …`) on your own Claude Code login: tools, MCP
servers, settings sources and slash commands are off, Claude Code's default system prompt is
replaced by yours (or by an empty one), and it runs in a new empty working directory so no
project `CLAUDE.md` or memory is loaded. claudish never reads your Claude Code login itself; the
`claude` binary signs in on its own. The answer ends with an `Auth:` line,
`Auth: Claude Code login (subscription)` on a subscription. If you never signed in, the error is
Claude Code's own "Not logged in" text: run `claude` once. `claude@<id>` is the same Claude
subscription call; a `claude@` before a name Claude Code does not serve, or with a marker or a
`:N` suffix, is refused. `anthropic@claude-opus-5-5` (also `a@`, `api@`) is the Claude API:
metered on your `ANTHROPIC_API_KEY`, sent through claudish's proxy, which signs it with the key.
Without `user_required_provider`, an `anthropic@` on a Claude model is removed and the call runs
on the Claude subscription; a `claude@` is kept. An API key or helper in your own Claude Code
settings does not refuse a Claude model here, because the call loads no settings files; managed
settings that set one do. See
[Settings Reference § 5.2.1](../settings-reference.md#521-claude-the-claude-subscription-and-the-claude-api).

**Model IDs:**
| Common Name | Model ID |
|-------------|----------|
| Grok | `x-ai/grok-code-fast-1` |
| GPT-5 Codex | `openai/gpt-5.1-codex` |
| Gemini 3 Pro | `google/gemini-3-pro-preview` |
| MiniMax M2 | `minimax/minimax-m2` |
| GLM 4.6 | `z-ai/glm-4.6` |
| Qwen3 VL | `qwen/qwen3-vl-235b-a22b-instruct` |

**Example usage:**
```
Ask Grok to review this function
→ run_prompt(model: "x-ai/grok-code-fast-1", prompt: "Review this function...")

Use GPT-5 Codex to explain the error
→ run_prompt(model: "openai/gpt-5.1-codex", prompt: "Explain this error...")
```

**Tip:** Use `list_models` first to see all available models with pricing.

---

### `list_models`

List recommended models with pricing and capabilities.

**Parameters:** None

**Returns:** Table of curated models with:
- Model ID
- Provider
- Pricing (per 1M tokens)
- Context window
- Capabilities (Tools, Reasoning, Vision)

After the models, a **Recommended effort by task type** table from the cloud models catalog: a
row per model, a column per task type (`planning`, `implementation`, `code_review`, …). The
calling agent picks the column for its task and passes each model's cell as `team` `efforts` or
`create_session` / `run_prompt` `effort`. claudish never guesses the task type itself.

---

### `search_models`

Search all OpenRouter models. The answer starts with the recommended models that match the query (by id, family or vendor, newest first); its `Use with:` line names only a recommended model, or tells you to call `list_models` when none matches. The OpenRouter listing and catalog names below it are for exploring: a bare name outside the recommended list is refused by `team`, `create_session` and `run_prompt` (`not_recommended:`).

**Parameters:**
- `query` (required) - Search term (name, provider, capability)
- `limit` (optional) - Max results (default: 10)

**Example:**
```
Search for models with "vision" capability
```

---

### `compare_models` (debug)

A debug tool, in the `debug` group. Send the same single prompt to several models, one after
another, and show their answers side by side — to check that routes answer or to eyeball raw
answers. Each model gets exactly what `run_prompt` sends: one request, no tools, no Claude Code
session (a Claude entry takes `run_prompt`'s Claude Code path). Not for real work: use `team` for
a blind-judged multi-model run, or `create_session` for one model doing a task.

**Parameters:**
- `models` (required) - Array of model names or model specs, in the order to run them
- `prompt` (required) - The prompt to compare
- `system_prompt` (optional) - System prompt

**Example:**
```
Check that kimi-k3, glm-5.3 and minimax-m3 all answer: "Say OK"
```

---

### `preflight`

Diagnostic: for a list of models, report which provider would serve each, whether that hop is
subscription or metered, and whether it is reachable now. It is not a step before `team`,
`create_session` or `run_prompt`; they resolve their own routing.

---

### `team`

Run AI models on a task with anonymized outputs and optional blind judging. Each slot is an
interactive Claude Code session in its own headless magmux pane (see "Requirements" above).

Every slot runs in the directory the server was started in: your own checkout, one working tree
and one branch for all slots. `team` never creates a git worktree, so slots that edit files or
commit write over each other. For separate checkouts, create them yourself
(`git worktree add --detach <dir>`) and start one `create_session` per model with that directory
as `work_dir`. `create_session` is in the session tool group, which the default
(`CLAUDISH_MCP_TOOLS` unset or `all`) includes.

**Parameters:**
- `mode` (required) - One of: `run`, `status`, `list`, `capture`, `cancel`, `resize`, `scroll`, `transcript`, `replay`, `answer`, `judge`, `run-and-judge`
- `path` - Session directory path (must be within current working directory). Required by every mode except `list`
- `models` - Model IDs to run (required for `run` and `run-and-judge`). Native Claude names (`opus`, `sonnet`, `haiku`, `internal`) are runnable slots too
- `user_required_provider` - The `models` / `judges` entries whose provider you, the user, named, exactly as written there. A `provider@` on a cloud catalog model is removed so claudish routing picks the provider from your setup; the answer names what was removed. Local providers, custom URLs and chains are never changed
- `user_required_model` - The `models` / `judges` entries you, the user, named as exact models. Every other bare name outside the recommended list starts nothing and answers `unknown_model:` or `not_recommended:` with the matching recommended ids and the whole recommended list. A web address (`http://host/<model>`) answers `unknown_model:` too, also one in `claude_flags`
- `efforts` - Reasoning effort per model, e.g. `{"gpt-6-luna": "high", "kimi-k3": "max"}`. Keys must match a `models` entry exactly. Take each level from the `list_models` effort table. A native Claude model (`claude-*`, `opus`, `sonnet`, `haiku`, `internal`, `claude@…`) gets Claude Code's `--effort`, and models mapped in the same session get the level pinned (`--effort-override`). Only `low`, `medium`, `high`, `xhigh` and `max` work for it; any other level is refused with `invalid_args:` and nothing starts. Any other model gets the level pinned on every request. This wins over `--effort` and `--effort-override` in `claude_flags`. `CLAUDE_CODE_EFFORT_LEVEL` in the environment outranks `--effort`, so it decides for a native Claude model when it is set. A model without an entry keeps Claude Code's own effort. Omitted while a model has a row, nothing starts and the answer is `needs_effort:` with the rows; a native Claude model is never asked. `{}` keeps Claude Code's own effort for every model
- `judges` - Model IDs to use as judges (default: same as runners)
- `input_file` - Path to a file holding the task prompt (preferred for anything longer than a sentence)
- `input` - Task prompt as inline text. If neither is given, an `input.md` already in the session directory is used
- `require_pattern` - Regex (no flags) each slot's answer must match, or the slot ends `SHAPE_MISMATCH` (reason `shape_mismatch`); its answer stays in `response-<slot>.md`. A slot with no answer at all is `EMPTY`. Recommended whenever your prompt mandates an output shape, e.g. ```` ```vote ````. Models often bold a mandated word: `\*\*Verdict\*\*: (PASS|CONDITIONAL|FAIL)` does not match `**Verdict**: **FAIL**`. Some also put the colon inside the bold: `**Verdict:** FAIL`. Allow both forms, and end the word with `\b` so `FAILURE` does not match: `\*\*Verdict(?:\*\*:|:\*\*)\s*\*{0,2}(PASS|CONDITIONAL|FAIL)\b`.
- `min_output_bytes` - Report a slot EMPTY when its answer is shorter than this (default 0 = off)
- `agent` - Claude Code subagent every slot runs as (e.g. `dev:reviewer`); an unknown agent fails the slot `agent_rejected`
- `task_type` - A short label shown beside each slot, e.g. `research`, `review`, `implement`. It is a label only: it changes nothing about where a slot runs, so an `implement` or `test` run still puts every slot in your own checkout
- `visible` - For `run` and `run-and-judge` (default `false`): show every answering slot in its own tmux or herdr pane beside yours. See "Watching sessions in your terminal"
- `claude_flags` - Other Claude Code flags and their values, space-separated, never positional text (write `--allowedTools Read,Bash`; a value after a Claude Code switch, as in `--brief now`, would be the session's first prompt and is refused). Flags that would break the interactive pane (`-p`, `--output-format`, `--resume`, …) and print-mode-only flags (`--max-turns`, `--max-budget-usd`, …) are refused. A web address as a model in them (`--model-opus http://host/m`) needs `user_required_model` too
- `slot` - For `capture`, `resize`, `scroll`, `transcript`, `replay` and `answer` (required) and `cancel` (omit to stop the whole run): the anonymised slot id
- `option` - For `answer` (required): the label of the dialog option to choose, one of the slot row's `dialog.options` (case is ignored when no label matches exactly)
- `dialog_id` - For `answer` (required): the slot row's `dialog.id`. If the dialog changed since you read it, nothing is pressed and the answer is `reason: "dialog_changed"` with the new `dialog`. `not_ready` and `key_unconfirmed` mean nothing could be pressed safely yet: poll `status` and answer again
- `run_id` - For `status`, `capture`, `cancel`, `resize`, `scroll`, `transcript`, `replay` and `answer`: the `run_id` a `run` answer returned; addresses that run even after a newer run reused the path. Omit it for the newest run at `path`
- `since_seq`, `spans` - For `capture` only: see `capture_session`
- `cols`, `rows` - For `resize` (required): see `resize_session`. For `replay` (optional): see `replay_session`
- `by`, `to` - For `scroll` (exactly one): see `scroll_session`
- `since` - For `transcript` only: the `cursor` of a previous answer; see `transcript_session`

**Modes:**
| Mode | What it does |
|------|-------------|
| `run` | Start the models and return once every slot has taken its prompt (at most about two minutes, usually seconds) — it does not wait for answers. Outputs are written anonymized to the session directory. The result carries `run_id` and `monitor_record`, the run's record under `~/.claudish/sessions/` (see "Session records on disk"), and `slots`, model → slot id; a model listed more than once keeps its bare id for its first slot and takes `<model>#2`, `<model>#3` for the later ones, skipping a number whose key is already a literal model id of the run (models `a`, `a`, `a#2` give `a`, `a#3`, `a#2`) |
| `status` | Progress of a run: per-slot rows under `run.slots` (state, reason, reason_detail, tokens, idle seconds, activity), plus `contract_version` and `capabilities` |
| `list` | Every run this server holds: `{contract_version, capabilities, runs}`. Finished runs stay listed for 30 minutes |
| `capture` | One slot's current terminal screen (same shape as `capture_session`) |
| `cancel` | Stop one slot (`slot`) or every slot of the run; answers each slot's `{state, changed}` |
| `resize` | Set one slot's terminal size; answers `{run_id, path, slot, cols, rows, changed, seq, pending?}` (same rules as `resize_session`) |
| `scroll` | Scroll one slot's transcript view by `by` rows or `to:"end"`; answers `{run_id, path, slot, seq}` (same rules as `scroll_session`) |
| `transcript` | One slot's conversation as text lines, at most 200 lines and 32,000 bytes per call, paged with `since`; answers `{run_id, path, slot, cursor, lines, more, final}` (same rules as `transcript_session`). Without `run_id` it reads the newest run at `path`, from its `status.json` once the server no longer holds the run |
| `replay` | Open one finished slot's real interface read only; answers `{replay_id, seq}` (same rules as `replay_session`). Needs the session tools: under `CLAUDISH_MCP_TOOLS=agentic` it answers `invalid_args` |
| `answer` | Choose `option` on the boot dialog one `AWAITING_DIALOG` slot waits on; answers `{run_id, path, slot, ok, chosen}` or `{run_id, path, slot, ok:false, reason, options?, dialog?}`. The slot goes back to `STARTING` and boots on |
| `judge` | Blind-vote on existing outputs in the session directory |
| `run-and-judge` | Full pipeline: run models, then judge the outputs; holds the call open for the whole run |

No slot is ever stopped on a timer once its prompt is accepted. A slot inside a long build or test
suite can be silent for minutes and still be working; read `idle_seconds` and `activity`, and use
`cancel` if you decide a slot is stuck. A slot that stops on a question or a permission dialog it
cannot answer is FAILED `blocked`, with the question in its detail. A slot held at boot by a
Claude Code dialog waits in `AWAITING_DIALOG` (its row's `dialog` holds the text and options) until
`answer` chooses an option; `run` returns with it waiting, and no timer ends it. In `judge` and
`run-and-judge`, which give you no turn to answer, such a slot fails instead (`first_run_dialog` or
`boot_blocked`, the dialog's text in its detail). A path holds at most one active run.

**Example:**
```
Use team run-and-judge with Grok and GPT-5 on this architecture decision
→ team(mode: "run-and-judge", path: "./team-session", models: ["x-ai/grok-3", "openai/gpt-5.1-codex"], input: "Which approach is better: A or B?")
```

---

### `report_error`

Report a claudish error to developers. Always ask the user for consent before calling. All data is sanitized: API keys, user paths, and emails are stripped before sending.

**Parameters:**
- `error_type` (required) - One of: `provider_failure`, `team_failure`, `stream_error`, `adapter_error`, `other`
- `model` (optional) - Model ID that failed
- `command` (optional) - Command that was run
- `stderr_snippet` (optional) - First 500 chars of stderr output
- `exit_code` (optional) - Process exit code
- `error_log_path` (optional) - Path to full error log file
- `session_path` (optional) - Path to team session directory
- `additional_context` (optional) - Extra context about the error
- `auto_send` (optional) - If true, suggest the user enable automatic error reporting

---

### `allowance_status`

Read-only. Reports one account pool of this machine (Codex by default, or Claude): each account's
remaining capacity, the burn rate, any projected gap with its remedy, the trajectory, and each
Claude Code session's share. It is the same report `claudish usage <provider> --forecast --json`
prints (`claudish.allowance.v1`), wrapped as `{contract_version, capabilities, allowance, reason?}`.
With no account pool for that provider, `allowance` is `null` and `reason` says why. It sends
nothing to any vendor.

The report's `provider` field names the pool. `switchBlocked` is the newest retained refusal of a
Claude switch (an automatic one, or one by hand that the facts check refused), or `null` when none
remains: a switch that goes through clears them, and a refusal because an account needs a new
login is also cleared once that account's login is saved (`claudish add claude --from-claude-code`
or `claudish login claude`). It holds `at`, `from` and `to` (account ids), the refusal's `kind`
and its `reason` text, and is the refusal `usage claude` shows as "Claude switching is blocked".
The Codex report always has `switchBlocked: null`.

The `usage` section is 14 days of claudish usage per account, one whole-cu value per
UTC hour, plus the hours the whole pool was blocked (`censored`).

**Parameters:**
- `provider` (optional) - `codex` (default) or `claude`
- `horizon_hours` (optional) - Forecast horizon, 1–168 hours (default 168)
- `sections` (optional) - Report only these parts beside the header: any of `accounts`, `alerts`,
  `burn`, `combined`, `sessions`, `trajectory`, `usage` (default: all). The trajectory, sessions
  and usage are most of the bytes, so a frequent poll should ask for `["accounts","burn","alerts"]`.

---

## Sessions

`create_session` starts an external model session asynchronously. Each session is an interactive
Claude Code running your model in its own headless magmux pane (see "Requirements" above).
Nothing is pushed to you while it runs: poll `list_sessions`. When a session asks a question,
answer it with `send_input`. When it completes, `get_output` returns the full response.

The session tools are in the `session` group, which `all` (the default) includes:

```json
{
  "mcpServers": {
    "claudish": {
      "command": "claudish",
      "args": ["--mcp"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-v1-...",
        "CLAUDISH_MCP_TOOLS": "all"
      }
    }
  }
}
```

`CLAUDISH_MCP_TOOLS` selects the tools the server lists:

| `CLAUDISH_MCP_TOOLS` | Tools |
|---|---|
| unset, `all` | all 20 |
| `low-level` | `run_prompt`, `list_models`, `search_models` |
| `agentic` | `preflight`, `team`, `report_error`, `allowance_status` |
| `session` | `create_session`, `send_input`, `get_output`, `cancel_session`, `list_sessions`, `get_diagnostics`, `capture_session`, `resize_session`, `scroll_session`, `transcript_session`, `replay_session`, `close_replay` |
| `debug` | `compare_models` |
| any other value | all 20, with a warning on stderr |

Inside a session that claudish itself started (a `create_session` or `team` pane), the server runs in nested mode. Whatever `CLAUDISH_MCP_TOOLS` says, it offers at most the four one-shot tools (`run_prompt`, `compare_models`, `list_models`, `search_models`) and no session tools. A model-running `claudish` launched from that session's shell (`-p`, interactive, `team run`) exits 64 with `nested session refused`. One level of nesting is the limit.

Any other value still selects all 20 tools, and the server writes one line to stderr naming the
value and the valid ones:

```
[claudish] CLAUDISH_MCP_TOOLS="agentc" is not a tool mode; selecting all tools. Valid values: all, low-level, agentic, session, debug
```

`channel` was the old name of the `session` group. It is no longer a group, so it selects all 15
tools, and the warning says it was renamed to `session`.

### Polling workflow

1. `create_session` returns `{session_id, state: "STARTING"}` at once while Claude Code boots.
2. Poll `list_sessions` (`include_completed: true`) about once every 10 seconds. Each row has
   `state`, `activity`, `idle_seconds` and accounting:
   - `STARTING`: booting, or the first prompt is not yet accepted.
   - `RUNNING`: a turn is in progress (`activity` names the tool in use).
   - `AWAITING_INPUT`: waiting for `send_input` — an interactive session between turns, or a turn
     stopped on a question (`activity` `AskUserQuestion`). A send declines a question and becomes
     the next prompt.
   - `AWAITING_PERMISSION`: a permission or plan-approval dialog is open (only when your
     `claude_flags` ask for one, e.g. `--permission-mode plan`). A send declines it and becomes
     the next prompt.
   - `AWAITING_DIALOG`: Claude Code drew a dialog while booting that claudish does not answer
     itself (workspace trust, an MCP server, a `Press Enter to continue` screen, any dialog it
     does not know). The row's `dialog` holds its `id`, `header`, `text`, `options` and
     `default`, with secrets redacted; choose one with
     `send_input {session_id, option: "<label>", dialog_id: "<id>"}`. Nothing ends this wait on
     a timer, and text sent meanwhile stays queued for the first prompt.
   - `COMPLETED`, `FAILED`, `TIMEOUT`, `CANCELLED`, `EMPTY`: finished.
3. `send_input` may be called at any time; it is queued until the session is idle.
4. `COMPLETED`: call `get_output` for the answer.
5. `FAILED` or `TIMEOUT` — or `COMPLETED` with an empty or surprising answer — call
   `get_diagnostics`. It returns the child's final screen, the upstream error bodies, the recent
   state records, the resolved model chain and the paths to the full records. It needs no re-run
   and no debug flag.
6. `capture_session` reads a session's current screen; `cancel_session` stops it. Nothing stops a
   session for being idle: a child inside a long build is silent and working.

One-shot — a `prompt` is given, so the session ends on its own after its answer:

```
1. create_session(model: "google@gemini-2.0-flash", prompt: "Refactor this module")
   → { session_id: "1a2b3c4d", state: "STARTING" }

2. list_sessions(include_completed: true)   every ~10 s
   → state RUNNING, activity "Read" … then state COMPLETED

3. get_output(session_id: "1a2b3c4d")
   → { output: "...", state: "COMPLETED", turnsCompleted: 1, ... }
```

Interactive — no `prompt`, so the session waits for input once Claude Code has booted and after
every turn, until you cancel it or it times out:

```
1. create_session(model: "google@gemini-2.0-flash")
   → { session_id: "5e6f7a8b", state: "STARTING" }

2. list_sessions → state AWAITING_INPUT

3. send_input(session_id: "5e6f7a8b", text: "Refactor this module")
   → { success: true, queued: 0 }

4. list_sessions → RUNNING … then AWAITING_INPUT again

5. get_output(session_id: "5e6f7a8b"), then send_input again or cancel_session
```

### `create_session`

Start an async session on any model: an interactive Claude Code running the model in its own
headless magmux pane. With a `prompt` it is one-shot and ends when that turn settles; without one it
is interactive and waits for `send_input`.

**Parameters:**
- `model` (required) - Model identifier (e.g., `google@gemini-2.0-flash`, `x-ai/grok-code-fast-1`)
- `prompt` (optional) - Initial prompt. If omitted, send later via `send_input`.
- `timeout_seconds` (optional) - Session timeout in whole seconds, 1-3600 (default: 600). A fractional value is rounded and an out-of-range one clamped, so `spawn.json` always carries an integer in that range
- `agent` (optional) - Claude Code subagent the session runs as, e.g. `dev:reviewer`
- `visible` (optional) - `true` shows the session in a tmux or herdr pane beside yours (default `false`). See "Watching sessions in your terminal"
- `claude_flags` (optional) - Other Claude Code / claudish flags and their values, space-separated, never positional text (write `--allowedTools Read,Bash`; a value after a Claude Code switch, as in `--brief now`, would be the session's first prompt and is refused). Flags the pane owns (`-p`, `--resume`, `--model`, …) and print-mode-only flags (`--max-turns`, `--max-budget-usd`, …) are refused. A web address as a model in them (`--model-opus http://host/m`) needs `user_required_model` too
- `user_required_provider` (optional) - `true` when you, the user, named the provider. A `provider@` on a cloud catalog model is removed so claudish routing picks the provider from your setup; the answer names what was removed. Local providers, custom URLs and chains are never changed
- `user_required_model` (optional) - `true` when you, the user, named this exact model. Without it, a bare name outside the recommended list starts nothing: a name that is not a model answers `unknown_model:`, a catalog model that is not recommended answers `not_recommended:`, both with the matching recommended ids and the whole recommended list. A web address (`http://host/<model>`) answers `unknown_model:` too
- `effort` (optional) - Reasoning effort for the whole session, from the `list_models` effort table. A native Claude model (`claude-*`, `opus`, `sonnet`, `haiku`, `internal`, `claude@…`) gets Claude Code's `--effort`, and models mapped in the same session get the level pinned (`--effort-override`). Only `low`, `medium`, `high`, `xhigh` and `max` work for it; any other level is refused with `invalid_args:` and nothing starts. Any other model gets the level pinned on every request. This wins over `--effort` and `--effort-override` in `claude_flags`. `CLAUDE_CODE_EFFORT_LEVEL` in the environment outranks `--effort`, so it decides for a native Claude model when it is set. `default` keeps Claude Code's own; omitted while the model has a row, nothing starts and the answer is `needs_effort:`; a native Claude model is never asked
- `work_dir` (optional) - Working directory for the session (default: current directory). A folder Claude Code has not trusted yet is marked trusted in `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`) before the session starts, so the session does not stop at the trust dialog. Only that folder is written, never your home folder, and nothing else in the file changes
- `setup_from` (optional) - Directory whose `.claude/settings.json` and `settings.local.json` the session inherits, so a session in another `work_dir` keeps your project's plugins and agents. Outside your repository the session is also given the plugin versions your project loads (`--plugin-dir`), read from Claude Code's config; a managed policy that sets `disableSideloadFlags` or a marketplace rule hands over none. Default: your project directory, when `work_dir` differs from it. `null` keeps the session on `work_dir`'s own settings only

**Returns:** `{ session_id: "...", state: "STARTING" }` as soon as the pane exists; Claude Code then boots in it. With `visible: true` the answer also has `visible`.

---

### `send_input`

Send a prompt to a session. Accepted in every state that has not ended, and queued until the
session is idle: during `STARTING` and `RUNNING` it waits its turn; in `AWAITING_INPUT` it is
delivered at once; during a question or a permission dialog the dialog is declined and the text
becomes the next prompt. Any accepted send makes a one-shot session interactive. `/clear` and
`/resume` are not accepted. In `AWAITING_DIALOG` a text send stays queued and never closes the
dialog; pass `option` instead to answer it.

**Parameters:**
- `session_id` (required) - Session ID from `create_session`
- `text` - Text to send
- `option` - `AWAITING_DIALOG` only, instead of `text`: the label of the dialog option to choose (one of the row's `dialog.options`; case is ignored when no label matches exactly)
- `dialog_id` - Required with `option`: the row's `dialog.id`, so an answer never lands on a dialog that changed after you read it

Exactly one of `text` and `option` is required; both or neither answers `invalid_args`.

**Returns:** for `text`, `{ success: true, queued: <n> }`, or `{ success: false, reason, state }` with `reason` one of `terminal`, `delivery_unavailable`, `unsupported_command`, `unknown_session`. For `option`, `{ success: true, chosen, state }` (the session is `STARTING` again), or `{ success: false, reason, state, options?, dialog? }` with `reason` one of `no_dialog`, `unknown_option` (with the `options`), `dialog_changed` (the dialog is not the one with your `dialog_id`, or the screen changed before a key was pressed; nothing was pressed, and `dialog` is the one waiting now when there is one), `not_ready` (claudish's connection to the session's terminal was replaced and is not ready yet; nothing was pressed), `key_unconfirmed` (an earlier key to this dialog got no reply, so claudish waits for the screen to show what happened; nothing was pressed), `not_selected` (the highlight never reached the option, so nothing was chosen), `terminal`, `unknown_session`. On `not_ready` or `key_unconfirmed`, poll and answer again with the row's current `dialog.id`. `option` without `dialog_id` answers `invalid_args`.

---

### `get_output`

Retrieve a session's answer prose: each settled turn's assistant text, read from Claude Code's
own transcript. Call once `list_sessions` shows the session `COMPLETED` (or between turns of an
interactive session).

**Parameters:**
- `session_id` (required) - Session ID from `create_session`
- `tail_lines` (optional) - Number of lines from the end (default: all)

**Returns:** `{ sessionId, state, output, totalLines, turnsCompleted, tokensIn, tokensOut, elapsedSeconds, idleSeconds }`.

---

### `cancel_session`

Cancel a session. It is `CANCELLED` when the call returns; closing the pane and stopping its
processes finish in the background. Calling it again changes nothing.

**Parameters:**
- `session_id` (required) - Session ID to cancel

**Returns:** `{ session_id, state, changed }`. An unknown session is a JSON error `{error: {code: "unknown_session", message}}`.

---

### `list_sessions`

List the sessions this server holds.

**Parameters:**
- `include_completed` (optional) - Include completed, failed, and cancelled sessions (default: false)

**Returns:** `{ contract_version: 1, capabilities: [...], sessions: [...] }`. Each row has `session_id`,
`model`, `provider`, `state`, `reason`, `reason_detail`, `tokens_in`, `tokens_out`, `cost_usd` (null
for native Claude models), `tool_calls`, `turns_completed`, `last_activity_at`, `idle_seconds`, `activity`, `started_at`,
`completed_at` and `elapsed_seconds`. `reason_detail` is one line (at most 160 characters) saying
why a failed session failed — for `api_error`, the provider's own error message (`no-such-model-zz9
is not a valid model ID`) — and null while the session is live, on COMPLETED, and when nothing
readable exists. A COMPLETED row has one possible `reason`, `conversation_left`. Team status rows carry
the same fields. Nothing stops a session for being idle; `idle_seconds` is for
you to judge.

---

### `get_diagnostics`

Explain what a session actually did. Call it first whenever a session fails, times out, or
completes with empty or surprising output — it needs no re-run and no debug flag. Returns the
session's final screen, the upstream error bodies, the recent state records, anomalies, the
resolved model chain, accounting, and the paths to the full records (the transcript included).
For a prompt that was not accepted, `gate` is magmux's current input-gate reading (`ready`,
`reason`, `detail`) and `lastSend` is magmux's answer to claudish's last gated send (`kind`,
`reason`, `accept`, `evidence`, `attempts`).

**Parameters:**
- `session_id` (required) - Session ID from `create_session`
- `event_limit` (optional) - How many recent state records to include (default 40, max 200)

---

### `capture_session`

Read a session's current terminal screen at its current size (160×50 unless someone resized it
with `resize_session`): what you would see if you were looking at its pane. It is a memory read, cheap enough to poll about once a second.

**Parameters:**
- `session_id` (required) - Session ID from `create_session`
- `since_seq` (optional) - The `seq` of your previous capture; when nothing changed the answer is `{unchanged: true, seq, final}`
- `spans` (optional) - Also return each row's colour and attribute runs

**Returns:** `{ seq, cols, rows, cursor, lines, final, spans? }`. `seq` grows by one for every visible
change; `final: true` is the last screen of a closed pane. `team(mode:"capture", path, slot)` returns
the same shape for a team slot.

---

### `resize_session`

Set a session's terminal size. The child gets a real resize signal and Claude Code redraws at the
new width; the next `capture_session` reports the new `cols`/`rows` under a new `seq`. Allowed in
every state, mid-turn included. When several callers resize the same session, the last one wins.

Works with every magmux sessions accept (0.18.0 or newer). Resizing itself needs 0.15.1: 0.15.0
added the resize op, but a pane that grew taller kept its old scroll region, which garbled Claude
Code's input box and stopped its turns from ending. `list_sessions` and
`team` list `resize` in `capabilities`. If magmux lacks the `resize` verb, the call answers
`resize_unsupported`.

**Parameters:**
- `session_id` (required) - Session ID from `create_session`
- `cols` (required) - Columns, an integer; clamped to 40–9999
- `rows` (required) - Rows, an integer; clamped to 24–9999, then lowered so that `cols × rows` is at
  most 4 000 000 (magmux's own limits; 9999 columns leave 400 rows)

**Returns:** `{ session_id, cols, rows, changed, seq, pending? }`. `cols`/`rows` are the size actually
set, after clamping. `changed: false` means the session already had that size, or has ended (it then
answers its final size). `seq` is the screen's sequence after the redraw, so a capture with that
`since_seq` sees the new size. `pending: true` means the pane is still starting or briefly
disconnected: the size is stored and applied as soon as it can be. Errors are JSON
`{error: {code, message}}` with `unknown_session`, `invalid_args` (missing or non-integer
`cols`/`rows`), `resize_unsupported`, or `delivery_unavailable` (magmux refused or the pane is
unreachable; the message carries magmux's reason). `team(mode:"resize", path, slot, cols, rows)` does
the same for a team slot.

---

### `scroll_session`

Scroll a session's transcript view, as a mouse wheel over the child's Claude Code would. The next
`capture_session` shows the child scrolled. The child draws on the alternate screen, so a capture
has no rows above the visible screen; scrolling the child is the way to read earlier output.

It never types into the prompt, submits, or answers a dialog. Before claudish delivers the next
prompt, it returns the view to the live bottom.

**Parameters** (give exactly one of `by` and `to`):
- `session_id` (required) - Session ID from `create_session`
- `by` - Signed rows: negative scrolls toward older content, positive toward the live bottom. Not
  0. `|by|` is capped at 200 per call. It is a target, ± 1 row
- `to` - `"end"`: return to the live bottom

**Returns:** `{ session_id, seq }`. `seq` is the screen's sequence after the scroll: the first
changed screen within 1 s, else the current one (at the top or the bottom nothing changes). Errors
are JSON `{error: {code, message}}` with `unknown_session`, `invalid_args` (neither or both of `by`
and `to`, `by: 0`, a non-integer `by`, or a `to` other than `"end"`), or `scroll_unavailable`: the
session is still starting, finished, delivering a prompt, waiting for an earlier prompt's copy that may
still be unread in its input box, reading its turn from the screen or reconnecting, or magmux did
not confirm the send (the scroll may still land). Nothing is queued.
`list_sessions` and `team` list `scroll` in `capabilities`.
`team(mode:"scroll", path, slot, run_id?, by | to)` does the same for a team slot and answers
`{run_id, path, slot, seq}`.

---

### `transcript_session`

Read a session's conversation as plain text lines, from the child's Claude Code transcript. It
works while the session runs and after it finished, and it is read only: it never sends input,
keys, scrolls or resizes to the session, never changes its state, and never writes a record. Use
it for a text view of the whole conversation; `capture_session` shows only the current screen,
and a finished session cannot scroll.

**Parameters:**
- `session_id` (required) - Session ID from `create_session`
- `since` - The `cursor` of a previous answer; the answer holds only the lines after it. Omit it
  to read from the start of the conversation. Opaque, and valid for this session only

**Returns:** `{ session_id, cursor, lines, more, final }`.

- `lines` - `[{kind, text, cont?}]` in transcript order. `kind` is one of:
  - `user`: a prompt the session received (typed text; a slash command as `/name args`; for a
    prompt claudish delivered as a file, the one-line instruction that points at the file). A
    prompt of several blocks joins them with a newline; an image is shown as `[image]` and a
    document as `[document]`
  - `assistant`: reply text
  - `tool`: one line per tool call, `Name(argument)` or `Name()`, e.g. `Bash(git status)`,
    `Edit(/abs/repo/src/a.ts)` (the path as the session wrote it, usually absolute). The argument
    is on one line and at most 160 characters, ending `…` when cut (so a cut line ends `…)`). A
    delegated agent is one
    `Agent(description)` line; its own turns are not included
  - `task_file`: the content of a prompt delivered as a file, as the session's Read returned it
  - `system`: a notice (conversation compacted, interrupted by the user, a local command's output,
    a background task finishing, a scheduled task firing)
  - `error`: an API error or a refusal with no fallback

  New kinds may be added later; show an unknown kind as plain text. Thinking, tool results (except
  `task_file`), harness-injected messages, compaction summaries and turn timing are not included.
- `text` - Plain text: escape sequences and control characters removed, except newlines and tabs,
  which are kept. Credentials of known shapes are replaced with `***REDACTED***`. A credential
  claudish is signing with at the time of the call has each of its characters replaced with `*`
  (the same length, spaces kept), so masking never lengthens a line or moves where it is split,
  and a tool argument is masked before it is cut to 160 characters. No line has empty text.
- `cont` - A text over 8,000 characters (about 5,300 for CJK text) is split, never truncated:
  the following lines of the same kind carry `cont: true`, and joining a line with its `cont`
  successors (no separator) gives the whole text. A `cont` chain may continue in the next answer
  after `cursor`, in order; it is never reordered or lost.
- `cursor` - Pass it as `since` next time. It marks how far the transcript has been read,
  including records that produce no line, so it can move even when `lines` is empty. It stays valid
  across calls, after the session finished, and across an MCP server restart.
- `more` - `true` when the answer stopped at a cap before the end; call again at once with the new
  `cursor`. It can be `true` with an empty `lines`.
- `final` - `true` when the session finished, its process has exited and every line has been
  returned: nothing more will come. It stays `false` for up to about 30 s after the session
  finished (late lines can still land), and whenever the answering server cannot establish that
  the session's process exited. Once `true`, the same `since` keeps answering empty lines with
  `final: true`.

**Caps per call:** at most **200 lines**, and the answer's JSON is at most **32,000 bytes**
(UTF-8); fewer lines are returned to stay under it. Paging with `since` returns every line exactly
once, in order, including lines written between calls, and never a line still being written.

A session started by another claudish server on the same machine is readable too. When the
conversation file is absent (not written yet, deleted by Claude Code's own cleanup, or under
another Claude Code configuration directory) the answer has no lines.

**Errors** are JSON `{error: {code, message}}`: `unknown_session`, or `invalid_args` (a missing
`session_id`; a `since` that is not a string, malformed, from another session, past the end of the
transcript or not at a line boundary). `list_sessions` and `team` list `transcript` in
`capabilities`. `team(mode:"transcript", path, slot, run_id?, since?)` does the same for a team
slot and answers `{run_id, path, slot, cursor, lines, more, final}`.

---

### `replay_session`

Open a finished session's real interface, read only, in a pane of its own. It runs Claude Code on a
fork of the session's conversation with no login and no settings files, so nothing typed there can
start a turn, and the original conversation file is never written.

**Parameters:**
- `session_id` (required) - The session to open
- `cols`, `rows` - The terminal size, default 160 × 50, clamped as in `resize_session`

**Returns** `{"replay_id":"replay-0123456789abcdef","seq":1}`. Read the replay with `capture_session`,
`resize_session` and `scroll_session`, giving the `replay_id` as `session_id`: the answers are the same
as for a session. `final: true` on a capture means Claude Code exited and this is its last screen, kept
until `close_replay`.

`send_input` refuses anything shaped like a `replay_id` with `replay_read_only`. `get_output`,
`cancel_session`, `get_diagnostics` and `transcript_session` answer as for an unknown id, and no replay
appears in `list_sessions` or `team(mode:"list")`.

A second open of a session whose replay is open answers the same `replay_id` and starts nothing. After
`close_replay`, or after the replay finished by itself, an open starts a new one with a new id.

The `claude` it runs is the one `CLAUDE_PATH` names, else the one every other claudish launch finds.

**Errors** are JSON `{error: {code, message, reason?}}`:

| `code` | `reason` | When |
|---|---|---|
| `invalid_args` | | `session_id` missing or not a string; `cols` or `rows` not an integer |
| `unknown_session` | | no session with that id, in memory or on disk |
| `replay_unavailable` | `session_live` | the session is still running, or finished under 30 seconds ago |
| `replay_unavailable` | `no_record` | it finished, but its conversation file is gone |
| `replay_unavailable` | `spawn_failed` | magmux or `claude` is missing, 48 panes are live, or Claude Code exited before its input box appeared |
| `replay_unavailable` | `boot_dialog` | a dialog appeared in place of the input box. claudish accepts no dialog on your behalf: open the folder in Claude Code once |

After any error, nothing is left: no process, no record, no socket.

`list_sessions` and `team` list `replay` in `capabilities`. `team(mode:"replay", path, slot, run_id?,
cols?, rows?)` does the same for a team slot, with the same answer, adding `unknown_run` and
`unknown_slot`. It is not registered in nested mode.

---

### `close_replay`

End a replay. When it returns, the process is gone and any fork of the conversation removed; it can
take about 12 seconds.

**Parameters:**
- `replay_id` (required) - The id from `replay_session`

**Returns** `{"closed":true}` for any string, so a second close is safe. In the one case where the
process could not be verified gone, the answer adds `"reap_unverified":true`. After a close,
`capture_session`, `resize_session` and `scroll_session` on that id answer `unknown_session`. A missing
`replay_id` answers `invalid_args`.

---

### Watching sessions in your terminal

Ask Claude Code to show the sessions, for example "run this with Kimi and GPT and let me watch". It
passes `visible: true` to `create_session` or `team`, and each session opens in a pane of its own to
the right of Claude Code. Your focus stays where it is.

This works when Claude Code runs in tmux or in herdr terminal. Up to six panes open at a time, three
to a column.

You can type in a pane as in any Claude Code: add a prompt, answer a question, press Escape to interrupt.
While the session starts, what you type waits and goes in, in order, once the session is ready and its first
prompt is sent; the bottom row says so. If a dialog opens meanwhile, those keys are dropped, and the row says
that too.

**Your text is in the box but was not sent: press Enter again.** In the first 10 seconds or so after its input
box appears, Claude Code can take the Enter after a long text (about 60 characters or more) for a new line, also
without claudish. The text stays in the box.

Ctrl-z does nothing in the pane.

- A session does not finish while you have text in its input box or a panel open. Send it, clear it or
  close the pane, and the session finishes as it would without you. Claude Code sees
  `draft in the pane` as the session's `activity`.
- What you send is part of the session's answer. `human_inputs` in the `list_sessions` and `team` rows and
  in `get_output` counts your prompts.
- `/clear` or `/resume` ends the session with what it had answered (`reason: "conversation_left"`).

- The session follows its pane's size when you resize it. While Claude Code reads the session at a
  size of its own, that size stays until about 10 seconds after its last read.
- When a session ends, its last screen stays for 10 seconds. Press any key to keep it, `q` to close it.
- To stop watching earlier, close the pane. The session goes on without it.

A session runs whether or not its pane opened. `visible` in the answer and in the `list_sessions` and
`team` rows says which:

| `visible.status` | Meaning |
|---|---|
| `opened` | the pane is there; `mux` and `pane_id` name it |
| `closed` | the pane was there and is gone |
| `none` | no pane; `reason` says why |

| Reason mentions | What to do |
|---|---|
| `neither tmux nor herdr` | start Claude Code inside tmux or herdr terminal |
| `Herdr.app` | use the claudish panel of the Herdr.app mod |
| `no room` | make the window larger: neither half of a split may be under 40 columns by 10 rows |
| `the window is zoomed` | leave the zoom, then start the session again |
| `6 session panes are open` | close one of them |

claudish only splits Claude Code's own pane and the panes it opened itself, and closes only its own.

---

### Session records on disk

Every `create_session` session keeps its record under `~/.claudish/sessions/<session_id>/`
(`CLAUDISH_SESSIONS_DIR` overrides the root). Tools that watch sessions from outside the MCP
server read these files; they are a stable contract.

| File | Written | Contents |
|------|---------|----------|
| `spawn.json` | once, before the session's pane starts; atomic | `schema`, `kind: "session"`, `sessionId`, `hostPid` (the Claude Code process running this MCP server), `mcpPid`, `startedAt`, `model`, `timeoutSeconds`, `claudeSessionId`; `launcherPid` when claudish runs through the npm launcher; `parentClaudeSessionId`, the Claude Code conversation live in the calling window when the call ran (read from Claude Code's session record for `hostPid`, else from `CLAUDE_CODE_SESSION_ID`; absent when neither has an id) |
| `waits.jsonl` | one line each time the session starts and stops waiting for `send_input` | `{"wait":"open","since":…,"turns":…}` then `{"wait":"closed","since":…,"at":…,"to":…}`. Written by interactive sessions, and by any session stopped on a question or permission dialog; append-only, so a wait that opened and closed between two reads still shows. Stops at 1 MB |
| `meta.json` | once, when the session ends, before its pane is closed | the final record: `status`, `terminalReason`, `exitCode`, `turnsCompleted`, `toolCallCount`, `costUsd` (null for native Claude models), plus `state`, `detail`, `tokensIn`, `tokensOut`, and `parentClaudeSessionId` exactly when `spawn.json` has it |
| `events.jsonl` | while the session runs | claudish's own records: state changes, tools, anomalies, one `{"type":"assistant","message":{"id":…}}` line per model reply, and one `{"type":"dialog","action":"driven","name":…,"chosen":…}` or `{"type":"dialog","action":"answered","header":…,"chosen":…}` line per boot dialog closed by claudish or by your `option`. Capped at 4 MB |
| `output.log`, `screen.txt` | while it runs / when it ends | the answer prose; the pane's final screen |

A `team(mode:"run")` gets a record in the same directory, `team-<8 hex>/`, named by the
`monitor_record` key of the `run` result. Its `spawn.json` has `kind: "team"`, `teamPath` and
`slots` in place of the session fields; its `meta.json`, written atomically once the run
settles (or fails to start), is `{"kind":"team","status":…,"startedAt":…,"completedAt":…,"elapsedSeconds":…,"slots":…,"ok":…,"failed":…,"cancelled":…}`,
plus `"reason":"start-failed"` when no run started. Session tools such as `get_output`
answer a `team-*` id as unknown; use `team(mode:"status")` for the run itself.

---

## Error Reporting

When a tool call fails (provider errors, model not found, timeouts), the error response includes a hint to use the `report_error` tool. This applies to:

- `run_prompt` — single model failures
- `compare_models` — per-model failures in comparison
- `team` — model failures during team runs
- `create_session` — session spawn failures
- Sessions that end `FAILED` — call `get_diagnostics`, then report

### For plugin authors

If your plugin uses claudish MCP tools, handle error reporting by:

1. **Check for `isError: true`** in the tool response — this indicates a failure
2. **Look for the `report_error` hint** in the error text — it tells you the error_type and model
3. **Ask user consent** before calling `report_error` — the tool description requires this
4. **Pass the error context** — include `stderr_snippet`, `model`, and `error_type`

Example flow in a command:
```
1. Call run_prompt(model="grok", prompt="...")
2. Response has isError: true
3. Show error to user
4. Ask: "Would you like to report this error to claudish developers?"
5. If yes: call report_error(error_type="provider_failure", model="grok", stderr_snippet="...")
```

### Automatic reporting

Users can enable automatic error reporting via:
- `claudish config` → Privacy → toggle Telemetry
- `CLAUDISH_TELEMETRY=1` environment variable

When enabled, errors are sent automatically without asking. All data is sanitized before sending.

---

## Use Cases

### Get a second opinion

```
Claude, use GPT-5 Codex to review the error handling in this function
```

### Specialized tasks

```
Use Gemini 3 Pro (it has 1M context) to analyze this entire codebase
```

### Multi-model validation

```
Have Grok, GPT-5, and Gemini each review this architecture decision, then judge blind
→ team(mode: "run-and-judge", ...)
```

### Budget optimization

```
Use MiniMax M2 to generate basic boilerplate for these interfaces
```

### Blind judging with `team`

```
Run Grok and Kimi on this refactoring task, then have GLM judge the results
→ team(mode: "run-and-judge", path: "./session", models: ["x-ai/grok-3", "moonshot/kimi-k2.5"], judges: ["z-ai/glm-5"])
```

---

## Configuration

### Environment variables

The MCP server reads `OPENROUTER_API_KEY` from environment.

**In Claude Code settings:**
```json
{
  "mcpServers": {
    "claudish": {
      "command": "claudish-mcp",
      "env": {
        "OPENROUTER_API_KEY": "sk-or-v1-...",
        "CLAUDISH_MCP_TOOLS": "all"
      }
    }
  }
}
```

**Or export globally:**
```bash
export OPENROUTER_API_KEY='sk-or-v1-...'
```

### Using npx (no install)

```json
{
  "mcpServers": {
    "claudish": {
      "command": "npx",
      "args": ["claudish@latest", "--mcp"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-v1-..."
      }
    }
  }
}
```

---

## How it works

```
┌─────────────┐     MCP Protocol      ┌─────────────┐     HTTP      ┌─────────────┐
│ Claude Code │ ◄──────────────────► │   Claudish  │ ◄───────────► │ OpenRouter  │
│             │     (stdio)           │  MCP Server │               │    API      │
│             │                       │             │               └─────────────┘
│  polls      │  list_sessions,       │  Sessions   │  headless magmux pane, one per session
│  sessions   │  get_output (answers) │  Manager    │ ──────────► claudish -i → Claude Code
│             │ ◄──────────────────► │             │               (interactive)
└─────────────┘                       └─────────────┘
```

**`run_prompt` flow:**
1. Claude Code sends tool call via MCP (stdio)
2. Claudish MCP server receives it
3. A non-Claude model: the server calls it through the proxy engine. A bare Claude name: the server
   runs one `claudish -p` on your Claude Code login
4. Response returned to Claude Code

**Session flow:**
1. Claude Code calls `create_session`
2. Claudish starts a headless magmux pane running an interactive Claude Code on your model
3. The session manager follows Claude Code's own transcript and screen and writes the session's
   state and records
4. Claude Code polls `list_sessions` for the state
5. On completion, Claude Code calls `get_output`

The pane is closed when the session ends, and nothing it started outlives the MCP server: if the
server exits — even if it is killed — a small watcher process per pane stops the pane and removes
its files.

---

## CLI vs MCP: when to use which

| Use Case | Mode | Why |
|----------|------|-----|
| Full alternative session | CLI | Replace Claude entirely |
| Get second opinion | MCP | Quick tool call mid-conversation |
| Batch automation | CLI | Scripts and pipelines |
| Model comparison | MCP | `team` runs several models on one task |
| Interactive coding | CLI | Full Claude Code experience |
| Specialized subtask | MCP | Delegate to expert model |
| Blind judging | MCP | `team` tool with anonymized outputs |
| Long async task | MCP | `create_session`, polled with `list_sessions` |

---

## Debugging

**Check if MCP server starts:**
```bash
OPENROUTER_API_KEY=sk-or-v1-... claudish --mcp
# Should output: [claudish] MCP server started (tools: all, 20 tools)
```

**Test the tools:**
Use Claude Code and ask it to list available MCP tools. You should see all 20: `run_prompt`, `list_models`, `search_models`, `compare_models`, `preflight`, `team`, `report_error`, `create_session`, `send_input`, `get_output`, `cancel_session`, `list_sessions`, `get_diagnostics`, `capture_session`, `resize_session`, `allowance_status`, `scroll_session`, `transcript_session`, `replay_session`, and `close_replay`.

**Check which tool group is active:**
```bash
CLAUDISH_MCP_TOOLS=session OPENROUTER_API_KEY=sk-or-v1-... claudish --mcp
# [claudish] MCP server started (tools: session, 8 tools)
```

**Write the debug log** (`logs/` in the server's working directory; standard output stays
JSON-RPC only):
```bash
claudish --mcp --debug-claudish      # or -d, or CLAUDISH_DEBUG=1
```

**Check magmux** (needed by `team` and sessions):
```bash
magmux --version   # 0.18.0 or newer
```

---

## Limitations

**Streaming:** MCP tools don't stream. You get the full response when complete.

**Context:** The MCP tool doesn't share Claude Code's context. Pass relevant info in the prompt.

**Rate limits:** OpenRouter has rate limits. Heavy parallel usage might hit them.

**Platforms:** `team` and sessions need magmux 0.18.0+ and run on macOS and Linux only; Windows is not supported for them.

---

## Next

- **[CLI Interactive Mode](interactive-mode.md)** - Full session replacement
- **[Model Selection](../models/choosing-models.md)** - Pick the right model

> The 20-tool MCP surface and its four groups, the sessions behind it (panes, records, polling, resizing, scrolling, the transcript as text lines, read-only replays), `run_prompt`'s two paths, the removed channel push, and the progress keepalive.
>
> Extracted from `CLAUDE.md` (v7.64.0). Indexed in [`README.md`](./README.md).

# MCP sessions and tool surface

The MCP server runs async model sessions (`create_session` and the other session tools) that the
host polls, plus `run_prompt` and `team`. It was `mcp-channel.md`, named for the channel push,
which is gone (see "Push notifications were removed"); the module it describes moved from
`packages/cli/src/channel/` to `packages/cli/src/mcp-session/` in the same rename.

## Architecture

Uses the low-level `Server` class (not `McpServer`) from `@modelcontextprotocol/sdk/server/index.js`.
`capabilities` is `{ tools: {} }` for every `CLAUDISH_MCP_TOOLS` value, with no `experimental` key,
and `serverInfo.version` is `VERSION` from `version.ts` (generated from `packages/cli/package.json`;
it said `9.0.0` until 10.7.0).

## Components (`packages/cli/src/mcp-session/`)

- **SessionManager** — the sessions' policy and records: creates sessions, owns the queue of
  `send_input`, decides a turn's verdict, writes the session records, enforces `timeout_seconds`
- **PaneSession** (`packages/cli/src/pane/`) — the mechanism: one interactive Claude Code in its
  own headless magmux pane, with the transcript as its turn oracle and magmux's input gate deciding
  input (readiness, dialogs, prompt acceptance). Team uses the same driver
- **ScrollbackBuffer** — in-memory ring buffer (2000 lines), holding each settled turn's answer prose

### The transport: an interactive Claude Code in a headless magmux pane

Each session is `claudish -i --model <spawnModel> -y --quiet --session-id <uuid> --add-dir
<turnDir> [caller flags]` inside its own `magmux --headless` pane, driven over the pane's socket.
There is no `-p`, no `--stdin`, no stream-json and no positional prompt. Until 10.4.0 the child was
`claudish -p --output-format stream-json --input-format stream-json …` with its stdin held open for
`send_input`; that transport and its reducer were deleted because print mode is not a faithful
subset of the REPL (`headless-vs-interactive.md`): it skips `--agent` validation silently, and an
interactive Claude Code is what users actually run.

Everything about the pane — boot, the transcript turn oracle and its settle paths, prompt delivery
by file with read coverage, the child's environment, the watcher and the identity-checked reap,
the socket traps, the frozen mod contract — is in [`pane-session.md`](pane-session.md). This file
covers what the session tools add on top.

**`claude_flags` are checked before anything starts** (`checkChildFlags`, shared with `team`):
claudish's own pane argv, transport breakers (`-p`, `--output-format`, `--input-format`, `--stdin`,
`--bg`, …), session breakers (`--resume`, `--continue`, `-w`, `--no-session-persistence`, …),
print-only Claude Code flags (`--max-turns`, `--max-budget-usd`, `--fallback-model`,
`--json-schema`, `--permission-prompt-tool`, which an interactive child would silently ignore),
claudish mode flags, claudish subcommand words, and any positional token or `--`. The match is
exact-token after splitting `--flag=value`, and the positional rule is claudish's own
value-consumption rule (`classifyPassthroughTokens`, pinned against `parseArgs` by a table test).
A refusal is an `invalid_args` error before any credential work. `create_session`'s `agent`
argument becomes `--agent <name>`; an unknown name is refused by the child itself (FAILED
`agent_rejected`), so claudish runs no agent probe of its own.
With `create_session`'s `effort` and `team`'s `efforts`, a native Claude model gets Claude Code's
`--effort`, and models mapped in the same session get the level pinned (`--effort-override`); any
other model gets only the pin ([`wire.md`](wire.md) § Recommended effort). A level Claude Code does
not take is refused as `invalid_args` for a native one, and a native one is never asked with
`needs_effort`.

**A session is created in this order**: the flag check, `assertMagmuxAvailable` (magmux ≥ 0.18.0,
else `Error: magmux_unavailable: …`), credential pre-hydration, the parent session read, a pane
reservation (`Error: pane_limit: …` past 48 live panes per user), `prompt.md`, `spawn.json`, then the
pane. `create_session` returns `{session_id, state}` once the pane exists, without waiting for boot.
A pane that fails to start leaves a FAILED `pane_lost` session with its `meta.json`, and the call
fails.

**The verdict is the owner's (D8).** A one-shot session's settled turn is classified by
`classifyRunOutput` with no byte floor and no pattern (`api_error`, `prompt_not_read`, `refused`,
`empty_output`), and the session is terminal at that verdict, before its pane is reaped. The
rule is the team's own (`oneShotVerdictOf` passes the turn's `lastResponseEnd` and the session
token file's `in_band_api_error`), so a turn whose last API response ends in a text block that is
only an in-band API error marker, which the session's proxy recorded during the turn, is
`api_error` after any progress text; without that record the block is the model's text. An
interactive session continues after each turn and fails only on an API-error turn (D20), a
provider's terminal in-stream error included: a policy refusal, a billing failure or a context
overflow ends an interactive `create_session` as FAILED `api_error`, with the provider's message
in the detail. Before, such a refusal was assistant text and the session went on to
AWAITING_INPUT with the refusal as its answer. A turn
whose task file was not fully read records a `prompt_not_read` anomaly in `events.jsonl`. A question or a permission dialog waits for `send_input` (team fails it instead).
Terminal states are absorbing: a late pane exit can never upgrade or overturn a CANCELLED or
TIMEOUT already recorded.

**The witness is scoped to the CURRENT turn**, by construction: the follower marks the transcript
offset before each delivery and turn N owns only the records past its own offset. Turn 1's answer
can therefore never mark turn 2 completed — the original bug's shape, a session reporting success on
evidence that does not belong to it.

**`send_input` is queued (D17).** It is accepted in every non-terminal state: STARTING and RUNNING
queue it, AWAITING_INPUT delivers it at once, and during a question or permission dialog claudish
presses Esc — which declines the dialog AND interrupts the turn — and delivers the text as the next
prompt. Any accepted send makes a one-shot session interactive. The answer is
`{success:true, queued}` or `{success:false, reason, state}` with `reason` one of `terminal`,
`delivery_unavailable`, `unsupported_command`, `unknown_session`.

**AWAITING_DIALOG, and `send_input {option}`.** A session held at boot by a Claude Code dialog that
claudish does not answer itself (`pane-session.md` § Boot: everything off the closed safe list —
workspace trust, bypass, an API key, an MCP server, any unknown dialog) waits in AWAITING_DIALOG
(activity `dialog`) with no timer of claudish's own; the session's `timeout_seconds` still
applies. `create_session` launches its pane with `dialogAnswerable` on; that is what lets it wait
(a launch nobody polls, such as `team` `judge`, fails such a dialog at once). Its `list_sessions`
row and `get_diagnostics` carry `dialog` (`id`, `header`, `text`, `options`, `default`; `dialog` in
diagnostics is the snapshot's `{id, header, text, options, defaultIndex}`), present only while it
waits, its words through `redactSecrets`. The `id` changes whenever the dialog's words change while
it waits. A text send there stays queued for the first prompt and never presses Esc: a boot dialog
is never declined by a send. The caller answers it with `send_input {session_id, option,
dialog_id}` — `option` instead of `text`; both or neither is `invalid_args`, keeping the 20-tool
surface; `option` without `dialog_id` is `invalid_args` naming `dialog_id`, and the pane is not
asked — which chooses the option with that label (exact, then ignoring case) and answers
`{success:true, chosen, state}` (STARTING again, the boot clock restarted) or `{success:false,
reason, state, options?, dialog?}` with `reason` one of `no_dialog`, `unknown_option` (the options
listed), `dialog_changed` (`dialog_id` is not the waiting dialog's id, or the screen no longer
shows the dialog that was published; no key was written, and `dialog` is the one waiting now when
one is), `not_ready` (the pane's connection was replaced and is not bound yet, or no frame of it
has arrived; no key), `key_unconfirmed` (an earlier key to this dialog got no reply or an error
reply; no key until a newer frame shows what happened), `not_selected` (the `❯` never reached the
option within 3 s, so no Enter), `terminal`, `unknown_session`. On `not_ready` or
`key_unconfirmed`, poll and answer again with the row's current `dialog.id`. A `Press Enter to continue` boot screen is a dialog with the one option
`Enter`. A safe-list dialog claudish pressed itself is listed in the row's
`dialogs_driven` (`{name, header, chosen}`, diagnostics `dialogsDriven`), present once there is
one. `events.jsonl` gets one `{type:"dialog", action:"driven", name, chosen}` line per pressed
safe dialog and one `{type:"dialog", action:"answered", header, chosen}` line per caller answer.
`waits.jsonl` opens a wait on AWAITING_DIALOG like the other two waiting states, and the session
event is `awaiting_dialog`.

**Persistence is redacted and bounded.** `output.log` holds each settled turn's answer prose, plus
claudish's own `[claudish] <STATE> <reason>: <detail>` note on a session that did not complete.
`events.jsonl` holds claudish's own records — `state` transitions, `tool` changes, `anomaly` keys,
`dialog` lines (above) and one `{type:"assistant", message:{id}, at}` line per main-chain message
id — `redactSecrets`-filtered
per line and capped at 4 MB (`{"type":"claudish_truncated"}` marks the cut); message content is not
copied, because the transcript already holds it. `screen.txt` is the pane's final screen, redacted,
written at the terminal transition. These files and the transcript are what `get_diagnostics`
names for an agent to read.

**Terminal sessions are evicted.** `maxSessions` bounds only ACTIVE sessions, so finished
ones used to accumulate for the life of the MCP server. A terminal session leaves the map
after `terminalRetentionMs` (default 30 min), with a hard ceiling of 50 retained. On-disk
artifacts are unaffected, and `getSession`, `get_output` and `get_diagnostics` fall back to the
session directory (both generations of `meta.json`: 10.4.0's `status`-only record and the pane
one). `transcript_session` is a reader too and falls back the same way. The mutators — `send_input`, `cancel_session`, `capture_session` — never do: a recovered
record describes a process that is gone, and they answer `unknown_session`.

**Shutdown ends the records, then reaps.** At startup the MCP server installs the pane shutdown
hooks with `stdin: true`: stdin EOF or close (the host closed the transport), SIGINT, SIGTERM and
SIGHUP first run `shutdownAllTeamRuns()` and `SessionManager.shutdownAll()` — every live session is
cancelled and its terminal transition writes the closing wait line and `meta.json` — and only then
reap every pane in parallel and exit (0 on stdin, 128 + n on a signal). `shutdownAll` waits for
starts still in flight first; one that was skipped would run on unsettled. `stats-buffer.ts`'s
module-load signal listeners used to exit synchronously before any record was ended;
`signal-owner.ts` lets the pane registry claim the exit. After a SIGKILL no record ends, but the
per-pane watchers still remove every process and file.

**`cancel_session` is a synchronous transition with an asynchronous reap.** It returns
`{session_id, state:"CANCELLED", changed}` at once; the pane close and the process-group reap finish
in the background (worst case ≈ 12 s). A second call returns the same state with `changed:false`.

**`timeout` is its own state, never `failed`.** A session killed by its own `timeout_seconds` is
TIMEOUT in memory, `meta.json` `status: "timeout"`, and `to: "timeout"` in `waits.jsonl`. Until
Phase 3 of the channel work the channel push said `failed` for it, because the SEP-1686 projection
had no `timeout` key and fell through to `working`; that projection (`mapEventToTaskStatus`) was
deleted with the push in 10.7.0, and the records never had the split.

**Session shape follows the prompt.** `create_session` WITH a prompt is one-shot: it is terminal
at the verdict of the turn that prompt started. WITHOUT a prompt it is interactive: it waits in
`waiting_for_input` once Claude Code has booted and again after every turn, and it ends on
`cancel_session`, the timeout, or the child exiting 0 after `/exit` or a settled turn. A
`send_input` call converts a one-shot session to interactive.

**`waiting_for_input` means a real wait, and nothing else.** It holds iff the session is idle
between turns — the turn settled on Claude Code's own end-of-turn record, and magmux's input gate
reported the box ready (which means empty) with no dialog, or could not confirm that within 32 s of
chat quiet (recorded as `settle_gate_unconfirmed:<why>`) — or a turn is blocked on a question
(a pending AskUserQuestion in the transcript, or another pending tool with the gate reporting
`dialog:question`). `awaiting_permission` holds iff a tool is pending in the transcript and the gate
reports `dialog:permission` or `dialog:plan`. Before the gate these rested on claudish finding the
box on the screen; the moments they open moved slightly: the first wait opens at the gate's `ready`
(box and raw terminal still 1 s, plus Claude Code's boot reset or a 3.5 s floor), polled every
250 ms, instead of a box stable 3 s; RUNNING starts at the gate's history evidence, earlier than the
transcript witness behind a slow UserPromptSubmit hook; and a session that once stayed RUNNING for
good on a box claudish could not find now reaches `waiting_for_input` after the 32 s grace. The
record vocabulary of `waits.jsonl` is unchanged. A one-shot session is terminal at its verdict, so there
is no "answered but still exiting" state for a wait to be confused with — 10.4.0's `finishing`
event is gone with the transport (RB1). The wait for Claude Code's end-of-turn record after
the model's message ends survives only as `activity:"finishing"` on a RUNNING session. A
promptless session's first wait opens at boot-ready, not at creation: before boot a send is queued,
not answered (RB2).

### `waits.jsonl` — the wait log

`<sessionDir>/waits.jsonl` gets one line per transition INTO a wait (`waiting_for_input` or
`awaiting_permission`) and one per transition OUT of it (terminal states included):

```jsonc
{"wait":"open","since":"2026-10-02T10:03:12.000Z","turns":1}
{"wait":"closed","since":"2026-10-02T10:03:12.000Z","at":"2026-10-02T10:03:13.400Z","to":"running"}
```

`since` keys the wait (the `closed` line repeats it); `turns` is `turnsCompleted` at the
open; `to` is the session event of the new state (`sessionEventFor`: `running`, `tool_executing`,
`completed`, `failed`, `cancelled`, `timeout`, …), never another wait (the phase table has no
wait-to-wait edge). The vocabulary outlived the push it was named for: the field is a record
contract outside observers read, so it keeps those words. It is append-only because an observer polling the directory
must see a wait that opened and closed between two of its reads — a
marker file that exists only during the wait cannot give it that.

The writer is the pane's `onTransition` hook: synchronous, every wire-state change, never
coalesced. It reports the net change of one event-processing step, so a turn that settles with a
send already queued (RUNNING → IDLE → ADMITTING in one step) opens no wait. The terminal transition
closes any open wait before `meta.json` is written, so a live writer never leaves an open wait
beside a `meta.json`. One `appendFileSync` of < 200 bytes per line; a write failure goes to stderr
and loses only that line; the file stops at 1 MB. Interactive sessions write one, and a one-shot
session writes one only when it stops on a question or permission dialog (RB3) — in both cases the
right action is `send_input`.

### `spawn.json` — the start-time record, and who started the run

`createSession` writes `<sessionDir>/spawn.json` after `prompt.md` and BEFORE the pane starts,
atomically (`spawn.json.tmp` + rename), one key per line, and NOT inside a `try`: a session
that cannot be recorded fails the tool call rather than run unrecorded. It exists before
every runtime file (`output.log`, `events.jsonl`, `tokens.json`, `waits.jsonl`, `screen.txt`,
`meta.json`) and is never removed.

```jsonc
{
  "schema": 1,                       // versions spawn.json only
  "kind": "session",                 // "session" | "team"
  "sessionId": "1a2b3c4d",
  "parentClaudeSessionId": "<uuid>", // OPTIONAL — absent when no well-formed id could be read
  "hostPid": 12345,                  // the Claude Code process that launched this server
  "launcherPid": 12398,              // OPTIONAL — present only on the npm launcher path
  "mcpPid": 12399,                   // this process: the one that writes meta.json
  "startedAt": "2026-10-02T10:00:00.000Z",
  "model": "<as the caller asked for it>",
  "timeoutSeconds": 600,             // effective: min(requested ?? 600, 3600)
  "claudeSessionId": "<the child's uuid>",
  "setupFrom": "/abs/caller/project", // OPTIONAL — present only when the child inherits a settings layer
  "inheritedMcpServers": ["linear"],  // OPTIONAL — server NAMES in inherited-mcp.json, never their definitions
  "inheritedPlugins": [{ "id": "dev@magus", "version": "9.8.2" }], // OPTIONAL — plugins handed over with --plugin-dir: ids and versions, never paths
  "pluginHandover": "ok",             // OPTIONAL — present when a plugin hand-over was due: ok, or why nothing was handed over (see "The caller's plugin copies")
  "workDirTrust": "written"           // OPTIONAL — present when work_dir was given: the folder trust write's outcome (see "A work_dir child's folder trust")
}
```

It exists for observers OUTSIDE this process, which poll the sessions directory to report
progress to the Claude Code window that started a run.
`claudeSessionId` is the pane's `--session-id` uuid, the transcript's basename. For a pane session
`mcpPid` is also the pane record's owner, and the watchers make an observer's liveness inference
sound: when the writer dies, its panes die with it.

**`transcript_session` is a second reader of both keys.** A session running under another MCP
server has a directory with `spawn.json` and no `meta.json` (that file is written only at the
terminal transition). `spawn.json` has no `cwd`, so the transcript path is found by
`claudeSessionId`: one `readdir` of the projects directory for `<dir>/<uuid>.jsonl`, used only on
exactly one hit (1,187 project directories: 1.8–2.0 ms warm, 4.6 ms cold). `mcpPid` decides
`final`: only `process.kill(mcpPid, 0)` failing with ESRCH, plus a transcript quiet for 30 s, counts
the writer gone; a live pid, EPERM, or a missing or non-integer `mcpPid` never does. Adding `cwd`
to `spawn.json` was rejected: this file is a cross-repo contract, and every record a released
server wrote lacks the key anyway.

**`hostPid` is structural, computed once at startup** (`hostPidFrom`, `mcp-session/parent-session.ts`).
A compiled binary or `bun src/index.ts` is the direct child of Claude Code, so `hostPid` is
`process.ppid`. An npm/bun global install runs Claude Code → `node bin/claudish.cjs` → `bun
dist/index.js`, so the launcher puts `CLAUDISH_LAUNCHER_PID` (itself) and
`CLAUDISH_LAUNCHER_PPID` (its parent) in the child's env, and the child believes the pair only
when `CLAUDISH_LAUNCHER_PID` is its real `ppid` — a pair leaked into a nested claudish is
inert. `launcherPid` is recorded exactly when that branch ran. No `ps`, no tree walk. The pane
environment strips the pair and `CLAUDE_CODE_SESSION_ID`, so a claudish MCP server nested inside a
pane cannot inherit the host's identity either.

**`parentClaudeSessionId` is the host session record's id, read once per call**
(`parentSessionForCall`, `mcp-session/parent-session.ts`). At `create_session` and
`team(mode:"run")` time claudish reads `<configDir>/sessions/<hostPid>.json` (`configDir` is
`CLAUDE_CONFIG_DIR`, else `$HOME/.claude`) and records its `sessionId` when the file parses,
its `pid` equals `hostPid` and the id is well formed. Only when no record can be read does it
fall back to `CLAUDE_CODE_SESSION_ID` (ignored under `CLAUDE_CODE_CHILD_SESSION`); with
neither, the key is absent. One file read: no transcript search, no polling, no delay.
`meta.json` carries the same key with the same value exactly when `spawn.json` does.

Why the host record, measured on Claude Code 2.1.290 in live interactive sessions
(`madbench --manual`, 2026-10-06):

- The host record carries the window's LIVE conversation, `{"pid":…,"sessionId":…,"cwd":…}`:
  its `sessionId` went `6f9e3d06…` → `d5b9974e…` after `/clear` and back to `6f9e3d06…`
  after `/resume`. The MCP server's `CLAUDE_CODE_SESSION_ID` equals it at server start and
  goes stale after the first `/clear`, which is why the env id is only the fallback.
- The transcript cannot attribute the call. Claude Code writes a call's `tool_use` record
  only AFTER the MCP tool call returns. With a 10 ms poller: record timestamp `00:41:39.899`,
  claudish gave up a 2 s transcript poll and spawned at `00:41:41.909`, the record reached
  disk at `00:41:42.052`; an earlier call, `34.785` / spawn `35.040` / on disk `35.162`. The
  previous mechanism searched the calling conversation's transcript for the `_meta`
  tool-use id, polling up to 2 s; it could never find the call it was proving, so every
  `create_session` came out unattributed and 2 s slower. It is deleted, and claudish no
  longer reads `_meta["claudecode/toolUseId"]`.
  `spawn-record.contract.test.ts` "regression: the transcript does not hold the call while
  the tool runs" replays that order and fails against the transcript search.

Accepted race: a `/clear` typed in the very moment a call runs may attribute that run to the
new conversation. It is never attributed to another window — the record is keyed by this
server's own `hostPid`.

### `meta.json` — the final record, and `events.jsonl`'s assistant lines

`meta.json` is written once, at the terminal transition and before the pane is reaped, through
`toMetaRecord`. Its existence is the run's end record: the magus `claudish-usage` skill and the
multimodel `team` and `delegate` commands wait, bounded, for this file to appear. It keeps every
10.4.0 key under its 10.4.0 name, because the monitor reads `status` (an unknown value reads as
`failed`), `terminalReason`, `elapsedSeconds`, `turnsCompleted`, `toolCallCount`, `costUsd` and
`exitCode`:

- `status`: COMPLETED → `completed`; FAILED and EMPTY → `failed`; CANCELLED → `cancelled`;
  TIMEOUT → `timeout`;
- `terminalReason` is the contract's `FailureReason` (null on COMPLETED), not Claude Code's own
  text; `costUsd` is null for native routes (no fictional spend, D12); `exitCode` is null when
  claudish ended the pane — a pane's exit code exists only if the child exited on its own (RB4);
- additive keys: `state` (tells EMPTY from FAILED), `detail`, `tokensIn`, `tokensOut`,
  `lastActivityAt`, `shape`, `pane`, `provider`, `captureSource`, `turnSource`, `timeoutSeconds`,
  and `cwd` (needed to re-derive a stored transcript path; a 10.4.0 record without it keeps its
  stored path). A `SessionInfo` key that would repeat a pinned key (`toolCalls`, `reason`,
  `panePid`) is written only under the pinned name, so the record never carries two names for one
  fact.

`events.jsonl` carries one `assistant` line per main-chain message id, first-seen order, each once,
which is exactly what the monitor counts as replies (RB5).

### Hook records in an MCP session

When hooks are loaded ([`hooks.md`](hooks.md)), an MCP session's records gain these, all
additive:

- `<sessionDir>/hook-inbox.jsonl`, created (0600) for **every** child before it spawns and named in
  the child's `CLAUDISH_HOOK_INBOX`. The child's proxy appends `stop`, `inject`, `annotate`, `end` and
  `capped` lines; the server reads it at each settle and deletes it at reap.
- `events.jsonl` anomaly keys: `hook_injection_delivered`, `hook_injection_dropped:<reason>`,
  `hook_injection_not_read`, `hook_hold_error`, `hook_hold_watchdog`.
- `get_diagnostics` adds `pendingHookInputs`, and its `phase` can read `SETTLING` while
  `sessionIdle` hooks run. The row `state` stays `RUNNING`, with activity `hook`, which `sessionEventFor`
  reports as `running`, never `tool_executing`. `pendingInputs` still counts caller input only.
- A one-shot session that a hook extends stays `RUNNING` across its turn chain, and its output grows
  turn by turn: each chain turn's answer is appended when the turn is recorded, before any hook runs.

### Diagnostics are captured unconditionally, and reachable from the API

Two sessions once ran 900 s of genuine billed work — 241 assistant messages, ~94 k output
tokens, 150 tool calls — and reported success with an empty output log. The whole
explanation was one line, written to `~/.claudish/sessions/<id>/stderr.log` and left there:
`[claude-code:unrecognized_model] {"model":"cx@gpt-5.6-sol"}`. No MCP tool returned it.
**A failure that has already happened cannot be re-run with `--debug-claudish`**, so nothing here is
opt-in. A pane child has no stderr pipe for claudish to keep; what a terminal shows a person is the
screen, so that is what is captured.

- **`get_diagnostics(session_id, event_limit?)`** returns `state`, `event`, `reason`, `detail`;
  **both halves of the model chain** (`model` as asked for, `spawnModel` as pinned) and the
  `provider`; `shape`, `exitCode`, `idleSeconds`, `elapsedSeconds`, `timeoutSeconds`,
  `outputBytes`, turns, tokens, `costUsd`, `toolCalls`, `pendingInputs`; the pane facts — `phase`,
  `connected`, the redacted `screenTail`, `sockPath`, the head of magmux's own stderr,
  `preambleBytes`, the current turn's `readCoverage`, the child's `claudeCodeVersion`,
  `anomalies`, the input gate's fresh reading `gate: {ready, reason, detail, ageMs} | null` and the
  last gated send `lastSend: {kind, reason?, accept?, evidence?, attempts} | null`;
  the tail of the event ring; the upstream error bodies; and the paths: the
  transcript, the session directory, `events.jsonl`, `upstream-errors.jsonl`. A session no longer in
  memory answers from its directory, including `screen.txt`.
- **`outputBytes` counts the CHILD's prose only.** `recordNote` exists so claudish's own
  `[claudish] …` failure annotation does not inflate the metric that proves a session
  produced nothing — measured, it read 312 B for a 0-byte session before the split.
- **The event ring is in memory, not read back off disk.** 200 records × 800 chars, labelled by
  `type`, redacted once and shared with `events.jsonl`. It keeps filling after the 4 MB file cap,
  because the records just before a death are the ones a post-mortem wants.

### `transcriptPath` — realpath, or it is wrong

Claude Code writes an authoritative JSONL transcript at
`<CLAUDE_CONFIG_DIR or $HOME/.claude>/projects/<slug of cwd>/<session-uuid>.jsonl`. claudish
mints that uuid and passes it as `--session-id`, so the filename is derived, never searched for by
mtime. `transcriptPathFor` (in `session/session-discovery.ts`, which owns the layout) is the
only `realpathSync` in the repo and it is load-bearing: macOS `tmpdir()` is `/var/…` →
`/private/var/…` and a worktree can be reached through a symlink too, so the slug of the path we
*spawned* with names a directory that does not exist. That is literally how the incident's
transcripts were declared missing — they were under the session's own `work_dir`, in a project
directory nobody looked in. The slug replaces EVERY non-alphanumeric character with `-`, the
projects root follows the OWNER's `CLAUDE_CONFIG_DIR` (`projectsDir(parentEnv)`), and the pane's
launcher `cd`s to the realpath before `exec`, so the directory Claude Code writes and the one
claudish reads come from one rule. Now that the transcript is the turn oracle, a wrong path is not
a missing diagnostic: it is a session that never sees its own witness.

### `CLAUDISH_UPSTREAM_ERROR_LOG` is set per session

`captureUpstreamError` (`handlers/composed-handler.ts`) is a no-op when that env var is
unset, and it was unset for every session child. Its own comment states the cost: `log()`
only persists under `--debug-claudish`, so the body distinguishing a retryable rate limit from a hard
quota wall is gone the moment it is classified. Each session now points its child at
`<sessionDir>/upstream-errors.jsonl` — set unconditionally, overriding any inherited value,
because the records carry no session id and a shared path interleaves 20 concurrent sessions
into one unattributable file. The capture **redacts at write time** now that it is no longer
only a path a user opted into: a 401/403 body routinely echoes the credential that failed,
and `get_diagnostics` hands these records to an agent.

### A work_dir child inherits the caller's settings layer

Claude Code reads project-scope settings (`enabledPlugins`, hooks, permissions, `env`) only from
`<cwd>/.claude/settings{,.local}.json`; it does not walk up to the repository root. A
`create_session` child runs with `work_dir` as its cwd, so before MTL-185 every plugin the
caller's project enables was off in it and `--agent dev:qa-engineer` was refused
(`agent_rejected`). Measured on Claude Code 2.1.306 (session `dev-fix-20261022-023522-f75563b5`):

| Child cwd | Flags | Agents listed |
|---|---|---|
| caller project (E1) | none | the full list (24) |
| sandbox inside the repo (E2) | none | the 5 built-ins |
| sandbox inside the repo (E8, E16) | `--settings` = the caller's layer | identical to E1 |
| sandbox outside the repo (E5) | `--settings` = the caller's layer | user-scope installs only: `dev` at the user row's version (9.2.0, not 9.4.0); `designer`, `madbench`, `code-search`, `code-simplifier` absent |
| sandbox outside the repo (E13) | the layer + one `--plugin-dir` per install row | identical to E1 |

What `createSession` does now (`mcp-session/inherited-settings.ts`, `session-manager.ts`):

- `setup_from` defaults to the server's cwd (the caller's project) and is skipped when it resolves
  to the child's own cwd, whose files Claude Code already reads. `setup_from: null` opts out: the
  child's argv and files are byte-for-byte what they were. An explicit `setup_from` that is not an
  existing directory, or a value that is neither a string nor null, is refused as `invalid_args`;
  the implicit default is not checked.
- The layer is `<setup_from>/.claude/settings.json`, then the local settings files Claude Code
  reads for a launch from `setup_from` (`localSettingsFiles` in `claude-settings-files.ts`: the MAIN
  checkout's `.claude/settings.local.json` when `setup_from` is a linked worktree or a
  subdirectory of a repository, then `<setup_from>/.claude/settings.local.json`), then every
  caller `--settings` value (both `--settings v` and `--settings=v`), merged in that order:
  objects deep, arrays concatenated without duplicates, scalars later-wins.
- `createSession` resolves `setup_from` to its real path ONCE and hands that path to both the
  settings layer and the MCP builder, so a symlink to a subdirectory of a repository finds the
  main checkout's `settings.local.json` in both (and its `disabledMcpjsonServers` reaches the
  MCP builder). Each builder also takes its argument by real path.
- The caller's `--setting-sources` limits the layer's files as it limits the child's own reads:
  without `project` no `settings.json` is read, without `local` no `settings.local.json`. A
  caller `--settings` value is outside that flag's reach and always applies.
- A string `enabledMcpjsonServers` / `disabledMcpjsonServers` naming one server
  (`/^[A-Za-z0-9_-]+$/`) is read as a one-name list in each file BEFORE the merge, as Claude
  Code does, so a string in one file and an array in another add up.
- A file that is not a regular file (a named pipe, socket or device) is skipped, never read: a
  synchronous read of a pipe with no writer blocks the whole MCP server. The same holds for
  every `.mcp.json`, `.claude.json` and settings file the MCP builder reads. A caller
  `--settings` path that is not a regular file fails as `invalid_args`.
- A malformed inline `--settings` value is reported as `inline --settings value`, never by its
  text: the value can carry an `env` token.
- **Exactly one `--settings` reaches the child.** Claude Code keeps only the LAST one (E14: the
  root settings then `{}` lists the 5 built-ins; E15, reversed, the full list), and claudish's
  child runner merges only the first bare `--settings` into its own overlay (`claude-runner.ts`).
  A second token would replace either the inherited layer or claudish's overlay (statusLine,
  `forceLoginMethod`, `editorMode`), and losing the overlay fails the pane at boot. So the caller's
  `--settings` are folded into the file and removed from argv.
- `permissions.additionalDirectories` is removed: it is `--add-dir` in settings form, and the main
  checkout's `settings.local.json` carries one that would re-open reads outside `work_dir`.
- The layer is written to `<sessionDir>/inherited-settings.json`, mode 0600, because
  `settings.local.json` can carry `env` secrets. Nothing is written to `work_dir` or `setup_from`.
  `spawn.json` records `setupFrom`. A file that is not a JSON object fails the call as
  `invalid_args`, before any pane starts.
- The child claudish copies that layer into its own overlay, `~/.claudish/settings-<pid>-<ts>.json`
  (`createTempSettingsFile`, then `mergeUserSettingsIfPresent` in `claude-runner.ts`), so the
  overlay carries the same secrets and is 0600 too. Up to v14.4.1 it was 0644 (MTL-207). The
  `mode` option of `writeFileSync` applies only when it CREATES a file: an overwrite keeps the
  old bits (measured on Bun 1.4.0, a 0644 file overwritten with `mode: 0o600` stays 0644). So
  the merge calls `chmodSync(…, 0o600)` before it writes, and a chmod failure skips the write.
  `claude-runner-settings-mode.test.ts` pins umask 022, because a runner with umask 077 passes
  the old code. Overlays left behind by older versions are MTL-258.

#### The managed policy sources claudish reads

Both handovers below (`inherited-mcp.json` and `--plugin-dir`) depend on the managed policy, and
both refuse only on what a source says, never because one exists:

- **`inherited-mcp.json` refuses only where Claude Code itself would, except the server-managed
  cache** (see Known limits) (`readManagedPolicy` in `managed-policy.ts`, once per `create_session`):
  `disableSideloadFlags: true` in a source Claude Code reads, a managed `managed-mcp.json`, or a
  Windows policy key that holds a `Settings` value or cannot be queried. A source Claude Code
  skips is skipped as absent. The cache is the exception: claudish reads a cached
  `remote-settings.json` as in effect, where Claude Code first checks the cache's signature and
  the stored copy's trust, and applies no cache at all on a machine with no stored login (measured
  below). On such a machine a cached `disableSideloadFlags: true` withholds servers Claude Code
  would have accepted. Withholding the servers there would change a
  same-repository child's argv for nothing (a linked worktree of the caller's repository gets
  `--mcp-config` too).
- **The plugin hand-over reads the same sources as one more settings layer** (see "The caller's
  plugin copies"): their `enabledPlugins` take part, and only what a source SAYS refuses
  (`disableSideloadFlags`, a marketplace rule, a file too large or a Windows key claudish does
  not read). A source that merely exists refuses nothing.

In Claude Code's priority order:

| Source | Path | `inherited-mcp.json` reads it as |
|---|---|---|
| server-managed | `remote-settings.json` in the config dir (`CLAUDE_CONFIG_DIR`, else `~/.claude`, resolved against work_dir; for the plugin hand-over also against setup_from) | a regular file of at most 8 MiB, one JSON object; else skipped |
| per-user MDM | `/Library/Managed Preferences/<user>/com.anthropic.claudecode.plist` (macOS) | `/usr/bin/plutil -convert json -o - -- <file>`, at most 5 s (then `SIGKILL`) and 2 MiB of output, one JSON object. When the conversion fails, `plutil -lint -s -- <file>`: a plist that lints (a date or data value) is skipped, a damaged one that can be opened is taken and sets nothing. A plist that converts, or is taken damaged, is the only one read: the device plist after it is not |
| device MDM | `/Library/Managed Preferences/com.anthropic.claudecode.plist` (macOS) | the same, only when the per-user plist is missing or skipped |
| file | `managed-settings.json`, then the drop-ins of `managed-settings.d` (`.json`, not dot files, sorted) | a regular file, one JSON object, else skipped; a file over 8 MiB withholds (claudish found no evidence that Claude Code skips it) |
| `managed-mcp.json` | beside `managed-settings.json` | present: withholds |
| Windows registry | `HKLM\SOFTWARE\Policies\ClaudeCode`, `HKCU\SOFTWARE\Policies\ClaudeCode` | `%SystemRoot%\System32\reg.exe query <key> /v Settings`, 5 s: exit 0 with a `Settings REG_*` line withholds, exit status 1 (`reg`'s failure status) with no such line is absent, anything else (a timeout, a failure to run, another status) withholds. Absence is read by status, never by the message: `reg` prints it in the system's language, and matching the English text withheld every same-repository `--mcp-config` on a non-English Windows. A key `reg` cannot read (access denied) also exits 1 and reads as absent; Claude Code reads the policy with the same `reg` query and applies nothing it cannot read either |

For `inherited-mcp.json` and the plugin hand-over alike, a source that is not a regular file (a
named pipe is never opened or handed to plutil), cannot be read,
is not JSON or not a JSON object, a plist that lints but plutil cannot convert, a device plist behind a
per-user plist that converted, a remote cache over 8 MiB and a
drop-in folder that cannot be listed are all skipped, as Claude Code skips them (2.1.332: a document
it cannot read is "Managed settings document (${e}) could not be read: ${n}; none of its settings are
in effect"; plutil's failures are `unreadReason`s such as "it holds a value plutil cannot convert to
JSON"; the remote cache "Disk cache exceeds ${St} bytes; ignoring it as if absent", and a cache that
is not a plain object reads as `null`). Every gate reads ALL present sources and refuses on any of
them, so it holds under both of Claude Code's composition modes. The tests inject every path through
`ManagedPaths` (`managedPreferencePlists`, `remoteSettingsFile`, `registryPolicyKeys`, and the
`readPlist` and `readRegistry` seams); `remoteSettingsFile: null` is the production value, derived
from the child's environment.

Read from the 2.1.332 bundle. The plist list, per-user first and only for a safe user name:

```js
var r="com.anthropic.claudecode",s="ClaudeCode",AXt=`HKLM\\SOFTWARE\\Policies\\${s}`,E6r=`HKCU\\SOFTWARE\\Policies\\${s}`,
  CZn="Settings",Pwa="/usr/bin/plutil",zed=["-convert","json","-o","-","--"],Ved=["-lint","-s","--"],EGo=5000,jqs=60000,Gqs=2097152
function Yed(){let e="";try{e=i().username}catch{}let o=[],n=/[/\x00-\x1f\x7f]/.test(e);
  if(!["",".",".."].includes(e)&&!n)o.push({path:`/Library/Managed Preferences/${e}/${r}.plist`,label:c});
  return o.push({path:`/Library/Managed Preferences/${r}.plist`,label:"device-level managed preferences"}),o}
```

The first plist that answers wins (`o6r`): each plist is checked with `access(R_OK)` (`ENOENT`
skips it), converted with `plutil -convert json`, and on a failed conversion linted with
`plutil -lint -s`: a plist that lints is unconvertible and answers `null`, a damaged one answers
`{stdout:""}`. Then the list is cut after the first answer,
`u=o.findIndex((s)=>s.stdout!==null);return{plistStdouts:u===-1?o:o.slice(0,u+1),...}`, so a
per-user plist that converts without any policy key still hides the device plist.
`readManagedPolicy` does the same, and `inherited-settings.test.ts` pins it: a per-user plist
without `disableSideloadFlags` beside a device plist that sets it keeps `--mcp-config`.

A plist that is present but unreadable is "Managed settings document (${e}) could not be read:
${n}; none of its settings are in effect." The composition, from the `managedSourcesBehavior`
schema text: `"first-wins" (default): the highest-priority source present (server-managed > MDM
(managed plist / HKLM) > managed-settings.json) is the managed tier alone. "merge": every present
source deep-merge…`. The server-managed cache: `u0t="remote-settings.json"`,
`function jV(){return bH()??Un(nt(),u0t)}`, read as a plain object
(`let a=Z(Ei(r));if(!a||typeof a!=="object"||Array.isArray(a))return null;`) and ignored over
`St=8388608` bytes ("Disk cache exceeds ${St} bytes; ignoring it as if absent"); `$`-prefixed keys
other than `$schema` are metadata. Measured on 2.1.332, isolated config with no stored login: a
`remote-settings.json` holding a `SessionStart` hook did NOT run it under a quiet `-p` boot,
so without a login Claude Code does not apply the cache; with an organisation login it was not
measured (no such account in an isolated config). The MDM plists were not measured live: writing
under `/Library` needs root, and the tests never touch it. A binary plist converted by the real
plutil is read in `inherited-settings.test.ts` (macOS only).

#### The caller's cwd-bound MCP servers: `inherited-mcp.json`

Two MCP scopes are found from Claude Code's cwd, so a child in another directory can lose them:
project `.mcp.json` (walked up from the cwd) and local scope (`.claude.json`
`projects[<main checkout>].mcpServers`). The settings layer carries only approval NAMES
(`enabledMcpjsonServers`), never a definition. `buildInheritedMcpConfig`
(`inherited-settings.ts`) collects what the child would lack, under two separate gates:

`setup_from` is taken by its real path for every step (the walk-up, the main checkout, the
`.claude.json` key and both gates): a symlinked `setup_from` would otherwise read another
tree's ancestors and miss the local-scope entry. That Claude Code keys `.claude.json` by its
REAL cwd is not measured: M9 measured only that the key is the main checkout. A `work_dir` that
does not exist yet is compared by the real path of its nearest existing ancestor plus the
remaining segments.

**An enterprise `managed-mcp.json` hands over nothing.** While that file exists, Claude Code
refuses every `--mcp-config` server and the child would not start. Read from the 2.1.332
bundle: the file is `<managed dir>/managed-mcp.json` (`hGt(){return Yq($w(),"managed-mcp.json")}`),
the managed dir is `/Library/Application Support/ClaudeCode` on macOS and `/etc/claude-code`
on Linux, and the check refuses a dynamic config that holds any ordinary server:

```js
if(Kdt()===null){if(n)return{kind:"refuse",message:"You cannot use --strict-mcp-config when an enterprise MCP config is present"};
let h=Object.entries(e).filter(([y,k])=>!tHt(y,k));
if(h.length>0)return{kind:"refuse",message:...:"You cannot dynamically configure MCP servers when an enterprise MCP config is present"}
```

The file counts as present unless reading it fails with `ENOENT`/`ENOTDIR`; an unparseable file
keeps exclusive control and the servers are dropped instead. claudish checks only that the path
exists, writes a log line naming it, and builds no `inherited-mcp.json`. The managed paths come
from `realManagedPaths()`: all three files sit in the directory of `managedSettingsPath()`.
`SessionManager` takes them as the `managedPaths` option, which the pane tests point at an empty
temp directory.

**A managed `disableSideloadFlags: true` hands over nothing too**, because Claude Code 2.1.332
reads it from policy settings only (`yD(){return he("policySettings")?.disableSideloadFlags===!0}`,
a restrictive key, so a `true` in the base file or any drop-in wins over a `false` elsewhere) and
exits at startup on a non-sdk `--mcp-config` (`dt=yD()&&!MHi(lt);if(dt&&!we){let
st=EIt(["--mcp-config"]);return cm(st),...Yn(void 0,void 0,"sideload_flags_disabled")}`), so
claudish builds no `inherited-mcp.json` while any managed policy source sets it (the
server-managed `remote-settings.json`, a managed preference plist, `managed-settings.json` or a
drop-in; see "The managed policy sources claudish reads" above), and logs that source's path.
Before the plists were read, an MDM `disableSideloadFlags` passed this gate and the child exited
at startup on the inherited `--mcp-config`. **A managed source Claude Code skips is skipped here
too** (above): an earlier rule withheld the servers beside any source claudish could not read, and
so changed the argv of a same-repository child (a linked worktree outside `setup_from`'s tree) beside
a malformed plist, an oversize remote cache, or on any Windows machine, where Claude Code itself
would have accepted `--mcp-config`.

- **`.mcp.json` servers, only when `work_dir` is not within `setup_from`** (`isWithin`: realpaths,
  compared by path segment, so `/a/bc` is not within `/a/b`). The `.mcp.json` of every folder
  Claude Code's walk-up from `setup_from` reads (`mcpJsonWalkDirs`), the nearest file winning a
  name clash, minus every name in `disabledMcpjsonServers` from the inherited settings layer, the
  `.claude.json` project entry, the user settings file (`userSettingsFile`:
  `<CLAUDE_CONFIG_DIR>/settings.json`, else `$HOME/.claude/settings.json`) and every managed
  policy source (the remote settings, both plists, `managed-settings.json`, then every drop-in in
  `managed-settings.d`), because a `--mcp-config` server bypasses that list (M5). Inside the tree the child's own walk-up already
  finds them.
- **The walk-up, as the 2.1.332 bundle walks it** (`MHt`, case `"project"`):

  ```js
  z=vs()??A;while(z!==Qoi(z).root){if(Rle(z)&&Vyt(z))k.push(Yq(z,".mcp.json"));else if(!i3(z))y.push(z);z=Xoi(z)}
  ```

  It stops BEFORE the file system root, so `/.mcp.json` is never read, and claudish stops there
  too. A folder in a connector-downloads folder is left out. `Rle` is `configFolderInDownloads`
  and `Vyt` is `isClaudeDownloadsFolderAbove` (the chunk's export names); a path segment is a
  connector-downloads folder when `a0t` holds, after lower-casing, `ſ` read as `s` and invisible
  format characters dropped:

  ```js
  uM="connector-downloads";var aa=new RegExp(`^${uM}[. ]*(?::.*)?$`);
  function a0t(e){return e.length>=uM.length&&aa.test(e.toLowerCase().replaceAll("ſ","s").replace(q3e,""))}
  ```

  claudish leaves out every folder with
  such a segment; `Vyt` additionally asks whether the folder is Claude Code's own downloads
  folder, so claudish may leave out a file Claude Code reads, never the reverse. An automount
  map root is left out (`i3`): a path in `CLAUDE_CODE_AUTOMOUNT_ROOTS`
  (`s.CLAUDE_CODE_AUTOMOUNT_ROOTS?.split(u).some((r)=>S(r)&&g(r)===e)`, `u` the path delimiter),
  or on Linux a folder directly under `/` whose `statfs` type is autofs (`M=391`, 0x0187).
  claudish reads `CLAUDE_CODE_AUTOMOUNT_ROOTS` from the child's environment. A folder at or
  under either browser-downloads root is left out as well, whatever `Vyt`'s other checks say:
  `Vyt` returns true first when `ozo` holds, and `ozo` matches the fixed roots of `L3e`
  (`so` and `s0t`, both under `/mnt/user-data`):

  ```js
  oo="/browser-downloads",...,so=Ae(Me(FD),oo),io="/desktop-browser-downloads",...,s0t=Ae(Me(FD),io)
  // FD="/mnt/user-data/uploads", so Me(FD) is "/mnt/user-data"
  function qDe(e){...let n=we.normalize(e.split("/").slice(0,-1).join("/"));return L3e.find(({fixedRoot:r})=>n===r||n.startsWith(`${r}/`))?.savedBy}
  function Vyt(e){if(ozo(`${e}/.`))return!0;...}
  ```

  claudish leaves out `/mnt/user-data/browser-downloads` and
  `/mnt/user-data/desktop-browser-downloads` and every folder below them, compared on the
  path as walked.
- **A folder above both `setup_from` and `work_dir` is left to the child.** The child's own
  walk-up reads that folder's `.mcp.json`, under the child's own disabled lists, so a copy in
  `inherited-mcp.json` would only bypass those lists. Only folders the child's walk-up does not
  reach (none holding `work_dir`) are read.
- **A `.mcp.json` Claude Code skips is skipped.** In the walk-up a file whose read fails
  (`_Wn` returns `config:null`) is logged and passed over:

  ```js
  if(!_e){let Se=ie.filter((Ce)=>!Ce.message.startsWith("MCP config file not found"));if(Se.length>0)t(`MCP config errors for ${Q}: ...`,{level:"error"}),h.push(...Se);continue}
  ```

  That covers an unreadable file, invalid JSON and a file whose shape fails the schema. A blank
  project file is no servers:

  ```js
  if(g==="project"&&!A.trim())return t(`MCP config is blank, read as no servers: ${n}`),{config:{mcpServers:{}},errors:[],present:!0,read:!0};
  ```

  A file larger than 2 MiB is skipped from its size, before it is read (`FYl` asks `cl`, which
  answers `skip` on `l.size>n`):

  ```js
  var fwe=2097152;function _Wn(e){...let Y=g==="dynamic"?y.readFileSync(n,{encoding:"utf8"}):FYl(y,n,fwe);if(Y===null)return t(`MCP config skipped for ${n} (scope=${g}): not a regular file or exceeds ${fwe} byte limit`,{level:"warn"}),...
  ```

  claudish does the same: a blank or whitespace-only file is no servers; a file over 2097152
  bytes is skipped after a `stat`, never read; an unreadable or malformed one (not JSON, not an
  object, `mcpServers` not an object) is skipped. Each skip gets a log line naming only its
  path, and the walk goes on.
- **The caller's `/mcp disable` list applies to both scopes.** Claude Code drops any server
  named in the `.claude.json` project entry's `disabledMcpServers` before it connects, whatever
  its scope, by exact name: `function ni(e){let n=$c();...return Aoe(n.disabledMcpServers).includes(e)}`,
  `Aoe(e){return Array.isArray(e)?e:[]}`. `$c()` is the child's own project entry, so a child
  under another key never sees the caller's list. claudish withholds every name on the caller's
  list from the `.mcp.json` and local-scope servers it hands over, compared exactly (no `_`
  normalisation).
- **The disabled-list forms**, as the 2.1.332 bundle reads them. An array of names, from every
  source. A string naming one server, from every source except managed settings: the
  normaliser `zLt` (`if(typeof o==="string"&&ns.test(o))e[n]=[o]`, `ns=/^[A-Za-z0-9_-]+$/`) runs
  only `if(!o?.policySource)`. The managed drop-ins are the names in `managed-settings.d` that end
  in `.json` and do not start with `.` (`Ele(e){return e.endsWith(".json")&&!e.startsWith(".")}`),
  read after the base file in sorted name order (`O.map((P)=>P.name).sort()`); arrays concatenate
  across them (`WZ`: `return R([...e,...n])`), so the lists add up. A disabled name matches a
  server whose name is equal once every character outside `[A-Za-z0-9_-]` becomes `_` (`Eeo`,
  `Ln`); a `plugin:` name matches only exactly.
- **The child's own disabled list cannot stop an inherited server.** A `disabledMcpjsonServers`
  in `work_dir`'s project or local settings filters only `.mcp.json` servers (M5), so a server
  handed over in `inherited-mcp.json` runs whatever the child's own settings disable.
- **Local-scope servers, only when the child's main checkout differs from `setup_from`'s**
  (`mainCheckoutRoot`; a directory outside Git is its own key). That covers a work_dir outside
  the repository and a separately initialised repository inside the tree; a linked worktree of
  the same repository gets nothing, since Claude Code keys local scope by the main checkout.
  Read from `claudeCodeGlobalConfigPath(parentEnv, work_dir)`, so `CLAUDE_CONFIG_DIR` moves it,
  and a relative `CLAUDE_CONFIG_DIR` resolves against the child's cwd, as the user settings path
  does. They win a `.mcp.json` server of the same name, as local scope does.
- **Same repository, outside `setup_from`** (the `.mcp.json` gate open, the local-scope gate
  closed): a name the shared local scope defines is left out of the file, so the local
  definition the child loads itself is not overridden by the `.mcp.json` one.
- **The caller's `--setting-sources`** (`enabledSettingSources`, either spelling, the last one
  wins) is honoured the way the child honours it: without `project` no `.mcp.json` server is
  handed over, without `local` no local-scope server (and no local name is withheld from the
  `.mcp.json` set), without `user` the user settings' disabled list is not read. The managed
  files, the settings layer and the `.claude.json` entry always apply. A child without
  `project` in its `--setting-sources` skips its own `.mcp.json`, and without `local` its
  local-scope servers; the 2.1.332 bundle gates both scopes on the setting sources before it
  reads them (`MHt`):

  ```js
  let r={project:"projectSettings",user:"userSettings",local:"localSettings"};
  if(e in r&&!(e==="local"?kLn():nn(r[e])))return{servers:jC(),errors:[]};
  ```

The servers go to `<sessionDir>/inherited-mcp.json` as `{"mcpServers": {...}}`, mode 0600 (a
definition can hold `headers.Authorization` and `env`), definitions copied VERBATIM. A
`${VAR}` reference stays unexpanded and the child expands it from its own environment (M7). A
literal value (a key in `env`, a header stored by `claude mcp add -e KEY=v` or written by hand)
is copied as it is into that 0600 file, and the file stays in the session directory after the
session ends, like every other session file. The file is written by `writePrivateJson`, which
narrows an existing file to 0600 BEFORE writing (`mode` applies only when a file is created; a
caller-supplied session id can reuse a directory). The child gets
`--mcp-config <that file>` BEFORE the caller's own flags (`["--mcp-config", file, ...rest,
"--settings", layer]`), so a caller's own `--mcp-config`, coming later, wins a name clash.
`spawn.json` records only the names (`inheritedMcpServers`); no definition value is logged. No
server: no file, no flag. A caller flag `--strict-mcp-config` skips all of it: the caller has
stated the exact set. An unreadable or malformed `.mcp.json` is skipped with a log line naming
the file (an unreadable one says "cannot be read", not "not valid JSON"), as Claude Code skips
it. No message carries the parser's text, for `.mcp.json` and settings files alike: Bun's
message quotes the rejected token (`JSON Parse error: Unexpected identifier "<token>"`), which is
a credential when the unquoted value is a header or key. An unreadable or malformed
`.claude.json` or user settings file is skipped the same way, and never fails the call. An
unreadable or malformed managed policy source is skipped, as Claude Code skips it (above), and
never fails the call either. A malformed settings file of the inherited layer (`settings.json`,
`settings.local.json`, a `--settings` value) still fails the call as `invalid_args` naming it.
User-scope servers are global and need nothing.

Precedence an outside child sees: an inherited server beats a server of the same name in the
child's OWN `.mcp.json` (any `--mcp-config` beats `.mcp.json`, M4), so a child in project B whose
`.mcp.json` defines `db` runs project A's `db`. A caller's own `--mcp-config` beats both. Whether
a `--mcp-config` server beats the child's own local-scope server of the same name is not
measured.

Known gaps in the managed and walk-up reads, against the 2.1.332 bundle:

- **Windows managed directory.** The bundle's managed directory on Windows is
  `C:\Program Files\ClaudeCode` (`hr(){...case"windows":return"C:\\Program Files\\ClaudeCode";default:return"/etc/claude-code"}`);
  `managedSettingsPath()` uses `%PROGRAMDATA%\ClaudeCode`. On Windows the `managed-mcp.json`
  check and the managed disabled lists therefore read the wrong directory. Panes do not run on
  Windows, so no session reaches this today.
- **The Windows registry policy.** claudish checks only that a key holds a `Settings` value
  (above), and withholds the servers when one does: it does not parse the value. One `reg.exe` run
  per key per `create_session`. Panes do not run on Windows, so no session reaches this today.
- **The WSL second managed directory.** Under WSL with `wslInheritsWindowsSettings` Claude Code
  also reads `/mnt/c/Program Files/ClaudeCode` (`SH`) and the registry through
  `/mnt/c/Windows/System32/reg.exe`; the `inherited-mcp.json` gate reads only `/etc/claude-code`.
  The plugin hand-over reads only `/etc/claude-code` too.
- **An invalid nearer server entry.** Claude Code validates each server entry of a `.mcp.json`
  before it merges the walk-up, so an invalid nearer definition does not hide a valid farther
  one of the same name: the farther one runs. claudish merges the definitions unvalidated, so
  the nearer invalid one wins the name, goes into `inherited-mcp.json`, and the child drops it;
  the child runs neither.

Measured on Claude Code 2.1.332, with stdio probe servers that write a marker file naming the
definition used:

- M2: `-p --output-format stream-json`, init `mcp_servers`: an outside folder lists `[]`; a plain
  subfolder of a folder holding `.mcp.json` lists the server with `source "project"` (walk-up
  needs no repository); `--mcp-config` lists its servers as `source "dynamic"`; a flag server
  and a same-name `.mcp.json` server give ONE entry, the flag one.
- M3: an unapproved `.mcp.json` server shows the "New MCP server found in this project" dialog
  in default and `--permission-mode auto` and is not spawned; under bypass permissions (the pane
  child's mode, `-y`) it is spawned unapproved, even with user `enableAllProjectMcpServers:
  false`. A `--mcp-config` server spawns with no dialog in every mode.
- M4: on a name clash the LAST `--mcp-config` wins, and any `--mcp-config` beats `.mcp.json`.
- M5: `disabledMcpjsonServers` filters only `.mcp.json`; a `--mcp-config` server of a disabled
  name is still spawned, so claudish drops disabled names itself.
- M6: `--strict-mcp-config --mcp-config <f>` spawns only `<f>`'s servers.
- M7: `${VAR}` and `${VAR:-default}` in a `--mcp-config` file are expanded against the CHILD's
  environment, in `-p` and interactive.
- M8: a caller's `.mcp.json` servers are on because the caller runs in bypass permissions mode,
  not because of an approval entry; every pane child runs bypass too.
- M9: `claude mcp add --scope local` keys the server by the MAIN checkout in `.claude.json`;
  every worktree and subfolder of that repository sees it, an outside folder does not.
- `claude mcp list` ignores `--mcp-config`, and the flag is variadic, so it is never followed by
  a positional (`checkChildFlags` refuses positionals).

#### The caller's plugin copies: `--plugin-dir`

Claude Code picks a plugin's copy from its OWN launch directory (the install rows that apply to
its real cwd), not from the settings that enable the plugin. So a child whose cwd applies other
rows loads another version of a plugin the caller loads, or none: outside the repository, in a
separate repository nested inside the caller's tree, and in a subfolder of a `setup_from` that is
not in Git. `inheritedPluginsFor` (`mcp-session/plugin-handover.ts`) reads Claude Code's own config
files, answers "which copy loads here" for setup_from and for work_dir with ONE pure function
(`pluginsLoadedAt`), and hands the child each caller copy the two answers disagree on. No Claude
Code process is started for it.

**When it runs.** Only when the handover can matter: `setup_from` is set and `work_dir` does not
share its main checkout (`sharesMainCheckout` in `inherited-settings.ts`; outside Git a folder is
its own key). A subfolder or a linked worktree of the same repository applies the same rows:
nothing is read, and the argv is byte-for-byte what it was. The caller is setup_from, read with
the child's own flags, environment and inherited layer: the two answers differ only by the
folder.

**What one answer reads** (`pluginsLoadedAt`), in Claude Code's precedence ("Only true turns on a
marketplace plugin… precedence is user < project < local < flag < policy", the `enabledPlugins`
schema text in 2.1.332):

1. `enabledPlugins` of the user settings (`<config dir>/settings.json`; `cowork_settings.json` when
   `CLAUDE_CODE_USE_COWORK_PLUGINS` is on), the project settings and the local settings of a launch
   in that folder (`launchSettingsFilesByTier`: the main checkout's `settings.local.json` for a
   linked worktree), merged per plugin id, later winning. `--setting-sources` leaves tiers out as it
   does for the launch; restricted mode (`--restricted`, `CLAUDE_CODE_RESTRICTED`) reads none of
   the three.
2. The inherited `--settings` layer the child gets (setup_from's project and local settings, then
   every caller `--settings`), then the managed objects (`readManagedPolicy` for both folders, and a
   child `--managed-settings` value): any managed value but `true` turns a plugin off.
3. For each id whose merged value is exactly `true`, the row of
   `installed_plugins.json` (version 2; `<config dir>/plugins`, `CLAUDE_CODE_PLUGIN_CACHE_DIR`
   when set, `cowork_plugins` in cowork mode) that `applicableInstall` picks. A list of versions,
   `false` or anything else leaves it off. `CLAUDE_CODE_PLUGIN_CACHE_DIR` and
   `CLAUDE_CODE_USE_COWORK_PLUGINS` are read from the server's environment overlaid by the `env`
   block of the user settings, then of the `--settings` layer (later wins), because Claude Code
   applies those blocks before it loads plugins. A project or local `env` block does not move the
   install file. Measured on 2.1.296 and 2.1.332 in an isolated world whose default cache lists
   alpha 1.0.0 and a second cache alpha 9.0.0, the second named by `CLAUDE_CODE_PLUGIN_CACHE_DIR`
   in one settings layer per boot: the user `env` and the `--settings` `env` load 9.0.0, the
   project and the local `env` load 1.0.0. Both switches are parsed booleans (`uD=L.bool()`, `yi=L.bool()`), so `0` is off.
4. Each plugin whose manifest `dependencies` names one that does not load is dropped, repeated
   until nothing changes, as Claude Code demotes it. The 2.1.332 rule: a dependency with no
   marketplace takes its dependant's
   (`XM(e,n){if(Xn(e).marketplace)return e;let o=Xn(n).marketplace;if(!o||n_(o))return e;return`${e}@${o}`}`);
   it is met when it is enabled and loaded, or when a `--plugin-dir` copy of its name loads
   (`P=`${Xn(p).name}@${mm}``, `mm="inline"`); otherwise the dependant gets
   `{type:"dependency-unsatisfied",…reason:"not-enabled"|"not-found"}` and `s.delete(i.source)`.
   An install row with `auto: true` (pulled in as a dependency) does NOT meet it alone: measured on
   2.1.296 and 2.1.332, eps with an `auto` zeta row that is not enabled loads in no folder, and
   loads (with `zeta@inline`) once zeta is a `--plugin-dir`. `optionalDependencies`
   (`M5t`) never demote, so they are not read. A `{name, version}` entry's range is checked
   against the loaded dependency's version, the install row's else its manifest's, with
   `Bun.semver.satisfies`; a version that cannot be read meets no range. The check is skipped
   when the dependency is met by a `--plugin-dir` copy:

   ```js
   else if(!h&&!w){let y=i.depConstraints?.get(m)?.version;if(y!==void 0){let b=I?S:p,T=d.get(b),
     D=T?.resolvedVersion??T?.manifest.version;if(!(I&&D===void 0)&&!X5n(D,y))
     M={type:"dependency-version-unsatisfied",source:i.source,plugin:i.name,dependency:b,required:y,installed:D}}}
   function X5n(e,n){let o=DO(e)??mj(e)?.version;return o!==void 0&&CDe(o,n)}
   ```

   Every settings file, `installed_plugins.json` and plugin manifest is read by `bounded-read.ts`
   (non-blocking open, the descriptor checked for a regular file, 16 MiB cap during the read), so
   a FIFO in place of one answers at once.

**The row choice**, from the 2.1.332 bundle:

```js
function O2(e){if(e.scope==="user"||e.scope==="managed")return!0;let n=Ee();if(e.projectPath===n)return!0;
  if(!e.projectPath)return!1;let r=HD(n);return r!==null&&HD(e.projectPath)===r}
// HD(cwd): the real main checkout of cwd's repository, or null outside Git
// z$i: g=mEe(rows) (the rows O2 accepts, in file order); a single row as it is,
// else the first whose installPath folder exists, else g[0]; installPath resolved against Ee()
```

So a project row applies in its own folder, and inside Git in every checkout of the same
repository: a row keyed by a LINKED WORKTREE applies in the main checkout and in every sibling
worktree (measured on this Mac: Claude Code writes `projectPath` as the folder it ran
`/plugin install` in, worktrees included, and lists project rows before the user row). Rows are
taken in file order, so a user row listed before a project row wins there too. Outside Git a
project row applies only to its exact folder, not to a subfolder; claudish compares the row's
`projectPath` by its NFC real path as well, so a row recorded under a symlinked spelling of the
folder applies. When no row applies the plugin
does not load on that boot; 2.1.332 then adds a user row for a user-enabled plugin to
`installed_plugins.json` (measured by the canary below), which the NEXT launch loads.

**What is handed over** (`inheritedPluginsFor`), for each plugin the caller's answer loads, sorted
by id:

- not when the child's answer finds the same folder (before demotion: a copy the child holds but
  demotes for a missing dependency loads once that dependency is handed over, so handing it too
  would load it twice). A caller plugin demoted at setup_from is not in the caller's answer and is
  never handed over. A dependency is handed over like any other plugin, because the caller loads
  it: since only an enabled dependency meets a requirement, the caller's answer already holds
  every dependency of every copy it loads, transitively, each once;
- not when, after the filters below, a dependency it requires does not load in the child: the
  dependencies are weighed again on the child's own final set (what it finds at work_dir, each
  candidate in place of its id, its own inline names), and only candidates that survive are
  handed over, with a log line for each that does not (work_dir turning zeta off keeps eps back
  too);
- the child's inline names are one set, resolved once in `pluginsLoadedAt` from its flags and
  the environment its settings `env` blocks give it (`CLAUDE_CODE_PLUGIN_DIRS` from the user
  settings or the `--settings` layer counts), and used by every filter;
- not when the child's merged value is defined and not `true` (work_dir's own settings, the layer
  or the managed policy turn it off), with a log line: a `--plugin-dir` copy loads as
  `<name>@inline`, which that `false` would not match;
- not when the child's own `--plugin-dir`, `--plugin-dir-no-mcp` or `CLAUDE_CODE_PLUGIN_DIRS` names
  a copy of the same name (its manifest name, else its folder name without `.zip`; a leading `~`
  read as the home folder), with a log
  line: the child chose that copy, and two `--plugin-dir` copies of one name both load;
- not when the folder does not exist, or its `.claude-plugin/plugin.json` names another plugin, with
  a log line: a `--plugin-dir` takes its name from its manifest, else its folder
  (`function Vdt(e,n){let r=Qy(e).replace(/\.zip$/i,"");…}`), so a cache folder `…/alpha/2.0.0`
  with no manifest would load as `2.0.0@inline`.

argv: the inherited `--mcp-config`, then one `--plugin-dir <path>` pair per copy (one token per
path, spaces included), then the caller's flags. `spawn.json` records
`inheritedPlugins: [{id, version}]` (never a path) and `pluginHandover`. A `--plugin-dir` copy beats
an installed one of the same name (`Plugin "${lt.name}" from --plugin-dir overrides installed
version`); it loads agents, skills, commands, hooks and its bundled MCP server, and the agent
namespace is unchanged (`alpha:alpha-v2`).

**When nothing is handed over.** Each case is one the config files cannot answer, or one where a
`--plugin-dir` would do harm; it is recorded as `pluginHandover` and logged once with the flag or
the file (never a value):

| `pluginHandover` | When | Why reading the config cannot settle it |
|---|---|---|
| `plugin_url` | the child's flags pass `--plugin-url` | that plugin's name is known only once Claude Code downloads it, so a copy of the same name cannot be left out |
| `initialize_flags` | `--await-initialize`, `--initialize-fields` or `--managed-settings-in-initialize` | Claude Code reads plugins and settings from its first stdin line, which no file shows |
| `project_config_root` | `--project-config-root` | Claude Code reads project settings from another folder; which folder its install rows are matched against is not known |
| `managed_settings_unreadable` | the child's `--managed-settings` is not a JSON object | its plugin keys cannot be read |
| `plugins_off` | safe or bare mode (`--safe-mode`, `--bare`, `CLAUDE_CODE_SAFE_MODE`, `CLAUDE_CODE_SIMPLE`) | the child loads no installed plugin, and a `--plugin-dir` would turn one on |
| `registry_policy_unread` | a Windows policy key holds a `Settings` value, or its query cannot say | claudish does not read that value, so whether it sets `disableSideloadFlags` or `enabledPlugins` is not known |
| `managed_settings_oversize` | a managed settings file over the read cap | the same, for that file |
| `sideload_flags_disabled` | a managed source, or the child's `--managed-settings`, sets `disableSideloadFlags: true` | Claude Code exits at startup on a `--plugin-dir` |
| `marketplace_policy` | a managed source sets `strictKnownMarketplaces`, its managed spelling `allowedMarketplaces`, or `blockedMarketplaces` | their source patterns (host, path, owner wildcards) are not modelled, and a `--plugin-dir` copy is not held to them |
| `installed_plugins_unreadable` | `installed_plugins.json` is not a readable version 2 file (a missing one reads as no rows) | no rows to compare |
| `settings_unreadable` | a user, project or local settings file cannot be read or parsed | it may turn a plugin off |

A managed policy that EXISTS refuses nothing: a managed source with no plugin key hands over as if
it were absent (`plugin-handover.test.ts`, "a managed policy source with no plugin keys still hands
over"; the pane test does the same beside a `managed-settings.json` holding only `permissions`).
Its `enabledPlugins` values take part in both answers.

**The canary.** `scripts/boot-canary.ts` runs the `pluginresolve` scenario on each pinned Claude
Code (`scripts/boot-canary.plugin-resolve.ts`, `test:macos` only: no GitHub workflow runs Claude
Code). Its isolated world (own `HOME` and `CLAUDE_CONFIG_DIR`, a directory marketplace, manifest-only
copies, a Git main checkout and a linked worktree made by `git` under its own environment, a folder
outside Git) lists alpha as a project row keyed by the linked worktree at 2.0.0 before a user row at
1.0.0, beta as a project row of the main checkout only, and eps (a user row, enabled) whose
manifest requires zeta, which has an `auto` user row and is not enabled. Each folder (outside first, then the
main checkout, a subfolder and the worktree) gets one quiet `claude -p /effort` boot with stream-json
output; claudish's answer for that folder is read just before its boot, because a boot can rewrite
`installed_plugins.json`. Readings: `resolver: matches` (every folder's init `plugins` equals
`pluginsLoadedAt`, folder for folder), `rows: exercised` (Claude Code itself loaded alpha 2.0.0 in
the main checkout, alpha 1.0.0 and no beta outside), `dependency: demoted` (Claude Code loaded eps
in no folder), `modelRequests: 0`, `exit: 0`. Measured on 2.1.296 (the pin) and 2.1.332: all four
folders match, eps is demoted in each, and the boots rewrite the install file (the outside boot
adds beta's user row).

**Known limits, not closed.**

- A stale server-managed cache can withhold the inherited `--mcp-config`. `inherited-mcp.json`
  treats a readable `remote-settings.json` holding `disableSideloadFlags: true` as in effect,
  also on a machine with no stored login, where Claude Code applies no cache. Claude Code checks a cached copy before it applies it:
  a signed cache keeps its signature beside it (`remote-settings.json.signature.json`, built by
  `function jWe(e){return`${e}.signature.json`}`), and the stored-copy trust check
  (`storedCopyTrust`, the account's organisation pin, the helper consent) can refuse the copy.
  claudish does not repeat that check. So when Claude Code would refuse the cached copy and accept
  the flag, a child that needed the inherited project servers (a linked worktree outside
  setup_from's tree, a child in another repository) starts without them. The trade-off is chosen on
  purpose: the opposite mistake, a `--mcp-config` beside a policy that IS in effect, makes Claude
  Code exit at startup (`sideload_flags_disabled`), so the child would not start at all. Losing the
  servers is the smaller failure, and it is logged with the cache's path.
  `inherited-settings.test.ts` pins it: a cached `disableSideloadFlags: true` beside a signature
  that does not verify still withholds a linked worktree's `--mcp-config`, and the same child gets
  the project server once the cache is gone.
- The answer is for a fresh boot of setup_from now, not the running caller: a plugin installed,
  updated or removed after the caller started is handed over as it is on disk.
- Not modelled: `--plugin-dir` copies the caller itself was launched with (the caller's argv is not
  read), and the Windows-only path spelling fallback (`Pjo`).
- The caller's own launch is not read, only the child's flags and the server's environment: a
  plugin the caller turned off only with its own launch `--settings` flag can still reach the
  child.
- The marketplace listing is not checked: a plugin removed from its marketplace but still in the
  cache, with its install row, can be handed over, and loads as `<name>@inline` with its hooks.
- Policy in the hybrid sign-in cache, and the Windows policy sources Claude Code reads from WSL,
  is not read: a plugin those sources turn off, or a `disableSideloadFlags` they set, is not seen.
- The managed sources are combined by claudish's own rule (any managed value but `true` turns a
  plugin off, a `true` in any source turns it on), not by Claude Code's first-source and merge
  rules: a `true` in a lower-priority source that Claude Code ignores can still turn on a plugin
  the child's own settings turn off.
- Two config paths that are symlinks to one `.claude.json` take separate locks, because claudish
  locks the configured path as Claude Code does, so writers through the two paths are not kept
  apart.

Open questions, not measured: whether state keyed by plugin id (the plugin's data folder,
`pluginConfigs` and user config for `<name>@<marketplace>`, `/plugin` actions, auto-update) follows
an `@inline` copy.

#### A work_dir child's folder trust

A pane child in a folder Claude Code has not trusted stops at its trust dialog ("Do you trust the
files in this folder?"), which claudish never answers (`pane-session.md` § boot dialogs): the
session waits in AWAITING_DIALOG until the caller answers it (before that state existed it ended
`first_run_dialog`). The MCP caller named that work_dir, so before the pane starts
`ensureWorkDirTrust` (`mcp-session/work-dir-trust.ts`) records the trust Claude Code records when
its dialog is accepted. claudish writes the trust; it never presses the dialog. `spawn.json`
records the outcome as `workDirTrust`.

What Claude Code reads (2.1.332):

```js
function nD(){if(s.CLAUDE_CODE_SANDBOXED)return!0;…let e=la(),n=RSe();
  if(e.projects?.[n]?.hasTrustDialogAccepted)return!0;return Th(e,Ee())!==null}
// RSe(): the project key, HD(cwd) (the real main checkout) inside Git, else NFC(resolve(cwd))
// Th/Oh: walk up from the cwd to its git root (outside Git, to "/"), accepting any record on the way
function Ih(e){…projects:{...n.projects,[e]:{...n.projects?.[e]??WBe,hasTrustDialogAccepted:!0}}}
```

So a folder is trusted by its own record, by its main checkout's record, or by a trusted folder
between it and its repository root (outside Git, any trusted parent). `trustedBy` repeats that
check; only when it finds none is anything written.

The write, under every condition at once:

- **Only the work_dir the caller named**, keyed by its NFC real path, and only when that is an
  existing folder (`not_a_directory` for an empty, missing or non-folder path: a record for a
  typo would trust a folder created there later). Not setup_from, not a parent. The one other
  folder claudish records is its own pane root (`ensurePaneRootTrust`, below), never one the
  caller names.
- **Only for a session that starts**: the write runs after the pane is reserved, so a session
  refused at the pane limit (or by any earlier check) writes nothing.
- **Never the home folder** (Claude Code keeps its trust "never recorded (session only)") and never
  `/` (a record there would trust every folder outside Git); nothing under `CLAUDE_CODE_SANDBOXED`
  (a parsed boolean, `yi=L.bool()`), where every folder is trusted.
- **Nothing when the child reads no record** (`ignored_trust`): `CLAUDE_CODE_IGNORE_PERSISTED_TRUST`
  on, or `--ignore-persisted-trust` in the child's flags
  (`pqs(){return Cme(()=>s.CLAUDE_CODE_IGNORE_PERSISTED_TRUST)||process.argv.includes(GSa)}`,
  `GSa="--ignore-persisted-trust"`). The bundle gates it as `kR(){return ge()&&pqs()}`; which
  `ge` that is was not settled from the bundle, so claudish skips the write whenever either is
  set, the one cost being a dialog the child might have been spared.
- **The file Claude Code reads**: `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`
  (`.claude-custom-oauth.json` under `CLAUDE_CODE_CUSTOM_OAUTH_URL`, as `AQt()` names it), the
  child's environment deciding. When the config dir holds a legacy `.config.json`, which Claude
  Code may read instead, nothing is written (`legacy_config`).
- **Claude Code's lock.** Claude Code saves the file under a `proper-lockfile` lock
  (`tc(y,{lockfilePath:`${y}.lock`,…})`: a `mkdir`ed `<file>.lock` folder, stale after 10 s by
  mtime) and re-reads the file under it. claudish takes the same folder with `mkdir` and waits up
  to 3 s for any lock already there, of any age (`lock_busy`, nothing written; the deadline is
  checked and a short sleep taken on every pass). A `mkdir` that fails for want of the config
  folder is `config_missing`, any other failure `config_unreadable`.
- **No takeover, a lease, and a release that checks ownership.** claudish never removes or
  renames a lock it did not make, however old: Claude Code's `proper-lockfile` clears a stale one
  itself, and a takeover by path cannot be made safe (a lock folder made again can reuse an
  inode, so "is this still the stale one" has no sure answer; moving a lock back can replace
  another holder's empty folder). Those races are gone by design. Just before the write the
  lock's mtime is set to now (`lease`), so a holder that waited on the file is not judged stale
  by Claude Code mid-write. The release removes the lock only while it is still the folder taken
  and last leased (device, inode and mtime).
- **Checked again under the lock**: work_dir must still be an existing folder
  (`not_a_directory`), and a server shutdown that began while the lock was waited for stops the
  write (`cancelled`, asked just before it; `session-manager` then refuses the session as before).
- **Read-modify-write of one key**, under the lock: the file is read again (through a symlink to its
  target), parsed, and only `projects[<real path>].hasTrustDialogAccepted` is set. An entry that
  exists keeps every other key; a new one gets the defaults Claude Code gives it (`WBe`). Every
  unknown key of the file stays.
- **Atomic, same directory, same permission bits**: a temp file beside the target (`wx`, every
  byte written, since `writeSync` may take fewer than it is given; fsync; chmod to the old mode
  masked with `0o777`), then `rename`.
- **A file claudish cannot use is left alone**: missing (`config_missing`); unreadable, not a
  regular file (a FIFO answers at once), not JSON, or larger than 64 MiB (`config_unreadable`,
  read by `bounded-read.ts`: opened `O_RDONLY | O_NONBLOCK`, the descriptor checked for a regular
  file, the cap enforced during the read, not only from the size); not an object or
  `projects` not one (`config_not_object`), a failed write or anything else that throws
  (`write_failed`: `ensureWorkDirTrust` never throws). The session starts as before and stops at
  the dialog.
- **One log line**, the outcome and the paths; never the file's content.

**The pane root.** Every pane child, `team` slot or `create_session`, gets a fresh random
`launch-XXXXXX` folder under the pane root (`sockRootFor(env)`, `/tmp/claudish-mux-<uid>` by
default) as its `--add-dir` turn directory, and Claude Code 2.1.333 stops at its "Adding a new
directory: … Is this a directory you created or one you trust?" dialog for an untrusted one. So
before the pane starts, `ensurePaneRootTrust` records trust for the root itself, through the same
`ensureWorkDirTrust` write (every rule above applies, the log line says `pane root trust`). A
record for the root covers every launch folder below it (outside Git, any trusted parent
counts); a record per launch folder would grow `.claude.json` by one key for every pane ever
started. The root is claudish's own: `ensureSockRoot` creates and checks it first (a real folder,
uid-owned, mode 0700), so the record never names a shared folder such as `/tmp`; a root that
fails that check gets nothing (`not_a_directory`). Nothing is written for any folder above the
root. The call is made once per root per process: `written` and `already_trusted` are kept (a
later call is `already_trusted` without reading the file), any other outcome is tried again by
the next pane. `spawn.json` records it as `paneRootTrust` for a `create_session`.

`work-dir-trust.test.ts` pins each of these in a temp `HOME` and `CLAUDE_CONFIG_DIR`;
`session-setup-inherit.test.ts` pins `workDirTrust` and `paneRootTrust` in `spawn.json` and the
file after a real pane start; `team-pane-root-trust.test.ts` pins the pane root's record as a team
slot's child finds it at start. The canary's `trustwrite` scenario is `trust` (an empty `projects`) after
`ensureWorkDirTrust`: on 2.1.296 and 2.1.332 the pane reaches the REPL (`boot=repl`), where `trust`
stops at `dialog:trust`.

Known gaps, not carried: project `.claude/skills` and `.claude/commands`; project hooks with
relative paths, which resolve against `work_dir`. `team` needs none of this: its slots run in
the server's cwd.

An inherited layer also turns on the caller's plugin hooks in the child, and those hooks keep
per-cwd state: in the live run they wrote `.claude/.coaching/state.json` and `.mnemex/` into the
sandbox. A `work_dir` that must stay pristine needs `setup_from: null`.

To re-measure the table, ask Claude Code for an agent that does not exist:
`(cd <dir> && env -u CLAUDECODE claude <flags> --agent __probe__ -p hi </dev/null)` prints
`--agent '__probe__' not found. Available agents: …` and exits before any model request, so a
matrix of cwds and flag sets costs nothing. `env -u CLAUDECODE` lets it run from inside a
session.

## MCP Tools (20 total)

- **Low-level** (3): `run_prompt`, `list_models`, `search_models`
- **Agentic** (4): `preflight`, `team`, `report_error`, `allowance_status`
- **Session** (12): `create_session`, `send_input`, `get_output`, `cancel_session`,
  `list_sessions`, `get_diagnostics`, `capture_session`, `resize_session`, `scroll_session`,
  `transcript_session`, `replay_session`, `close_replay`
- **Debug** (1): `compare_models`

`preflight` exists because `--probe` is CLI-ONLY. An MCP consumer had no way to
check its models before committing to them, so it either shelled out to the CLI or
discovered provisioning failures minutes in with the slots already spent — a real
`team` run lost 3 of 10 slots that way. It reports, per model, WHICH provider
would serve it (via `route()`, the same rules and credential filter a real run
uses), whether that hop is flat-rate or METERED, and whether it is reachable now.
The billing column is the non-obvious half: subscription-vs-metered is a property
of the PROVIDER, not the model, so the same bare name can be free through a plan
or billed per token depending on which credential is present — which is precisely
what a caller cannot see from the model id.

**`preflight` judges a model by its ROUTING CHAIN** (`providers/preflight-chain.ts`). It used to
plan with `route()` and probe only the primary, so a model whose first hop failed got "❌" and
"Drop or replace before running" even when a later hop served it (six models behind one expired Zen
Go key on 2026-10-21; `model-failures-2026-10-21.md`, D6). Now `preflightModel` takes the kept hops
from `explainRoute` → `probeTargets` (the chain `--probe` shows, in order) and probes each until one
is live. A failed hop is followed by `ProbeResult.chainAction`, which `probeLink` sets with
`decideHopFailure`, the SAME function `FallbackHandler` uses (`adapters.md`): advance, or stop here
because a real request would stop here too (a connection fault, a stream failure, a transient
credential verdict). Two walker defaults stop rather than guess: a non-live result with no
`chainAction` (`no-decision`, e.g. `key-missing`), and a probe that throws (`probe-error`). A native
Claude name is never probed (the third outcome). Metered hops are probed like any other: a configured
key is consent, and the runtime would use that hop.

Output contract: the table's Provider, Billing and Model spec describe the SERVING hop; Status is
`✅ live · hop i/n`, `❌ <state> · chain stops at hop i/n` or `❌ every hop failed (n)`, with
` (+k untried)`; every failed hop is listed under "Failed hops:" with its probe spec, billing word
and where the chain went; "Drop or replace before running" lists only models no hop serves. The
billing counts follow the serving hop.

Cost: at most one probe per kept hop, stopping at the first live one, so a model whose first hop
serves costs what it always did. `timeout_ms` applies PER HOP; the worst case per model is hops ×
`timeout_ms`, carried by `heartbeat: true` and a progress message per hop
(`preflight: <model> · hop i/n`). Preflight models a FRESH chain: `FallbackHandler` starts at its
`lastSuccessIndex` in a long-lived proxy, preflight always at hop 1, which is what a new session sees.

**The polling verbs are the frozen mod contract v1** (`pane/contract.ts`, summarised in
`pane-session.md`): `list_sessions` answers `{contract_version, capabilities, sessions}` with one
`SessionRow` per session (state, reason, `reason_detail`, tokens, `cost_usd`, tool calls, turns, `idle_seconds`,
`activity`, `pane`); `cancel_session` answers `{session_id, state, changed}`; `capture_session`
answers the session's current screen `{seq, cols, rows, cursor, lines, final, spans?}` (160×50 at
launch), or `{unchanged:true, seq, final}` when `since_seq` is still current — a memory read, meant
for polling at about 1 Hz. `resize_session` answers `{session_id, cols, rows, changed, seq,
pending?}`: the size actually set after clamping to 40–9999 × 24–9999 and at most 4 000 000 cells, and the screen `seq` once the
redraw at that size has landed, so a capture with that `since_seq` already sees it. Their errors
are a JSON `ContractError`; `resize` is the only verb that emits the two codes it added,
`resize_unsupported` (the magmux has no `resize` op) and `delivery_unavailable` (magmux refused, or
the pane is unreachable). `capabilities` lists `resize` since the pin moved to magmux 0.15.1. The
resize floor was 0.15.1, not 0.15.0 (the first release with the op; the pane floor is now 0.18.0, for
deep socket paths, above the 0.17.0 the input gate's transcript binding needs): 0.15.0 kept the scroll region's old
bottom after a row grow and clamped cursor-down to it, so Claude Code's relative-move redraw
collapsed its input box onto the old last row and `pathPrimary` never settled the next turn. The
fake child redraws with relative cursor-down for that reason. The per-pane check of magmux's `verbs` stays as the defence against a
binary that passes the version floor but lacks the op. `team` gains the same verbs as modes (`list`, `status`, `capture`,
`cancel`, `resize`, `scroll`, `transcript`). Why the size is the viewer's and what resizing costs the screen heuristics:
`pane-session.md`, "Terminal size".

`visible: true` on `create_session`, and on `team` in the modes `run` and `run-and-judge`, also shows
each session in a tmux or herdr pane beside the caller. The `create_session` answer, its
`list_sessions` row and each slot row then carry `visible`: `{status: "opened", mux, pane_id,
owner_pane_id, terminal_id?, record_path?}`, `{status: "closed", …}`, or `{status: "none", reason}` with
a reason that starts with `NOT VISIBLE: `. The field is absent when nobody asked, and on rows read from
disk. The pane is opened before the session's own (after the reservation and the records), so the
session starts at its size; a start that fails closes it. Judge slots get none, and `mode: "judge"`
refuses the parameter. A pane that cannot open never fails the call. See
[`view-transport.md`](view-transport.md) § Visible panes.

The user can type in that pane. Such a session then carries `human_inputs`, the number of prompts they
sent there: 0 or more in its `list_sessions` row, in `get_output`, in a team's slot rows and
`status.json` (`humanInputs`), and in `meta.json`; absent when no pane was asked for. A one-shot session
does not finish while they have a draft or a panel open in it: the row is AWAITING_INPUT with `activity`
`draft in the pane`, `panel open in the pane` or `interrupted in the pane`, `get_output` answers what
was said so far, and `cancel_session` works. `/clear` or `/resume` typed there ends the session with
reason `conversation_left`: COMPLETED with the answer until then, EMPTY without one. The rules are in
[`pane-session.md`](pane-session.md) § The user in the pane.

`scroll_session` (`session_id` and exactly one of `by`, a nonzero signed row count with negative
toward older content, or `to:"end"`) scrolls the child's own transcript view and answers
`{session_id, seq}`; `team(mode:"scroll", path, slot, run_id?, by | to)` answers
`{run_id, path, slot, seq}`. A capture has no rows above the visible screen (the child draws on
the alternate screen), so the scroll goes to the child as SGR wheel events, `|by|` capped at 200
and a target ± 1 row. Its one error code is `scroll_unavailable` (starting, finished, delivering a
prompt, an earlier prompt's copy that may still be unread, a screen-read turn, reconnecting, or
magmux did not confirm); nothing is queued.
`capabilities` lists `scroll`. The argument errors come before the run lookup, as for `resize`. It
is not a nested tool. Mechanism, rows and states: `pane-session.md`, "Scrolling the child's view".

`transcript_session` (`session_id`, `since?`) reads the session's conversation as plain text lines
and answers `{session_id, cursor, lines, more, final}`; `team(mode:"transcript", path, slot,
run_id?, since?)` answers `{run_id, path, slot, cursor, lines, more, final}` (MTL-373). It exists
because a finished session cannot scroll, and the status mod's Text view needs the whole
conversation from the first turn, after the session finished too. Screen stitching and
`get_output` were rejected as sources (one guesses and loses lines between captures, the other
holds answers only).

- **Source.** The child's own transcript JSONL, the file that is already the turn oracle
  (`pane/transcript-page.ts` reads it, `pane/transcript-lines.ts` renders it). Compaction is
  append-only (42 of 400 transcripts compacted; earlier lines stay), so it is complete from the
  first turn. Subagent files are not read: an `Agent` call is one `tool` line.
- **Lines.** `{kind, text, cont?}`, `kind` a closed set appended to only: `user`, `assistant`,
  `tool` (`Name(arg)`, the argument ≤ 160 characters), `task_file` (the Read result of a claudish
  task file, which survives the reap that deletes the file), `system`, `error`. Text is
  sanitised: escape sequences and control characters removed except `\n` and `\t`, a lone surrogate
  made U+FFFD. A text over 8,000 UTF-16 units or 16,000 serialised bytes is SPLIT, never
  truncated, into `cont` lines; a chain may continue in the next answer after `cursor`. `renderEntry` is pure, so two servers mint the
  same lines from one entry.
- **Redaction** (`pane/transcript-redaction.ts`), one pipeline for every text, a tool argument
  included: (1) t0 is the sanitised WHOLE text — for a tool line the whole salient argument,
  before whitespace is collapsed and before the 160 cut, because a cut first destroys the
  complete string that exact-value redaction needs and leaves a credential's head in the line;
  (2) signing-value ranges are found on t0 (`signingValueRanges`), because a pattern
  replacement that ran first breaks a registered value that contains a shape (`opaque-sk-…/
  suffix` left `/suffix` in the clear); (3) `redactPatternsMapped` applies exactly
  `redactPatterns` to t0 and says where each output unit came from, and every surviving unit of
  a signing range becomes `*`, one for one, except whitespace; (4) only then the cuts — the
  argument's collapse and 160 cut, and the 8,000 / 16,000 split. The cuts are computed on the
  pattern-redacted text before the signing mask, so the chunk count and every cut are functions
  of the text alone, never of the leases live at the call (the cursor indexes the k-th line).
  The mask is length-preserving and keeps whitespace in place, so the same cuts apply to the
  masked text and a masked line is never longer than its unmasked one in units or JSON bytes
  (`*` is one byte). A `[redacted]` replacement grew a line past the bound (9,768 characters,
  measured) and is not used here. A range that ends inside a surrogate pair masks both halves,
  and no lone surrogate is emitted.
- **Cursor.** `v1.<offset>.<k>.<id8>`: the byte offset of an entry's line start, the next line
  within that entry, the first 8 hex of the session uuid. Stateless (a restart, the disk fallback
  and another server all read the same file); it is the SCAN position and advances over records
  that render nothing. `v1` names the renderer revision as well: a change to how many lines an
  entry yields mints `v2`, which resumes a `v1` cursor at `k = 0`.
- **Caps per call.** 200 lines; 32,000 UTF-8 bytes of the COMPACT answer (15 % under the
  37,758 bytes Claude Code accepted; 61,681 became a "saved to file" stub with no cursor, which a
  poller would replay forever), and the first line always fits; 16 MiB of transcript scanned
  (≈ 34 ms on the 124 MB worst file); a line over 32 MiB is skipped. Only complete lines are
  read: a half-written entry is left for the next call.
- **`final`.** `true` only when the writer was PROVABLY gone before the read and the page reached
  the end. Live: terminal AND the pane's reap VERIFIED (`reapVerified()`: the group and magmux
  verified gone and the files removed, on the first attempt or a later registry retry). A
  cancelled turn still appends during the ≈ 12 s reap, and `reaped()` is not enough: it resolves
  after an unverified reap (`reapFailed`) too, while a survivor may still write. Disk `meta.json`: a raw terminal state, `completedAt` (else the file's
  mtime) 30 s old, AND the transcript 30 s quiet; the owner's pid is not consulted, because a
  finished session's owner reaps its pane within seconds, and "never final while the owner lives"
  would keep every finished tab of a long-lived server non-final for hours. `spawn.json` alone:
  `mcpPid` ESRCH-dead and the transcript 30 s quiet. A team slot from `status.json`: finished 30 s
  ago and the transcript 30 s quiet. A transcript still being written is evidence the writer is
  alive, whatever the records say (MTL-373 blind test TEST-19). A source
  whose liveness cannot be established answers `false`: a wrong `false` costs one more poll, a
  wrong `true` shows a running conversation as finished.
- **Lookup.** A reader, not a mutator: the live map, then the session directory (`meta.json`, or
  `spawn.json` alone); team: the run registry, then `<path>/status.json` read with `getStatus` so
  ENOENT (`unknown_run`) differs from a missing slot (`unknown_slot`). The team disk fallback
  derives the projects directory from the injected parent env, as `SessionManager` does. A path
  is read only when its basename is `<uuid>.jsonl`, its realpath lies under the (realpath of the)
  projects directory, and the DESCRIPTOR is the file there (`openContainedTranscript`): opened
  `O_NOFOLLOW | O_NONBLOCK`, `fstat` a regular file, then after the open the parent still
  realpaths to itself and `lstat` of the real path has the descriptor's `dev`/`ino` (on Linux the
  kernel's fd path must also equal it). A `stat` taken before the open followed the same swapped
  link as the open and proved nothing.
- **Residual risk (accepted; review round 2, CRITICAL 2).** On macOS an ancestor directory swapped
  for a symlink to an outside directory before the `openSync`, and restored before the parent
  `realpathSync`, still points the read outside the projects root: the descriptor and the `lstat`
  (taken between the two) both name the outside inode, and the parent check then sees the restored
  directory. Two swaps suffice. Accepted because the attacker must already write the user's own
  `~/.claude/projects` as the same uid, which already lets them read the outside file directly, and
  the answer goes only to that user's own Claude Code. A full fix needs descriptor-relative
  no-follow traversal (`openat` with `O_NOFOLLOW` per component, or `F_GETPATH`), which Bun does
  not expose on macOS; Linux closes the window with the kernel's fd path.
- **Read only.** `open(…, O_RDONLY|O_NOFOLLOW|O_NONBLOCK)`, `stat`, `read`, `readdir` and `kill(pid, 0)`; no snapshot refresh,
  no record written, nothing sent to the child. Not a nested tool; `capabilities` lists
  `transcript` after `scroll`. Measurements: `ai-docs/reports/2026-11-03-transcript-measurements.md`.

`replay_session` (`session_id`, `cols?`, `rows?`) opens a finished session's real interface, read only,
in a pane of its own, and answers `{replay_id, seq}`. `capture_session`, `resize_session` and
`scroll_session` route a `replay_id` to `ReplayManager` (`mcp-session/replay-manager.ts`) before any
session lookup; `close_replay` ends it. The pane itself, its environment and its argv are in
`pane-session.md` § Replay panes.

- **Source.** `SessionManager.replayTarget` and `replayTargetOfTeamSlot` are the transcript verbs' own
  lookups, so a session gone from memory but on disk still replays, the `kind:"team"` refusal stays,
  and `unknown_session`, `unknown_run` and `unknown_slot` keep their meaning.
- **States.** `writerGone` is `session_live`'s test, the rule `final` uses above. An open is classified
  and registered before its first await, so concurrent opens of one target, by either verb, share one
  process and one answer. A failed open leaves nothing. A replay that finishes by itself answers
  `final:true` until closed.
- **Errors.** `invalid_args`, `unknown_session`, or `replay_unavailable` with `reason`: `session_live`,
  `no_record`, `spawn_failed` (an exit before the box included), `boot_dialog`. `send_input` answers
  `replay_read_only` for anything shaped like a `replay_id`, open or not, before `text` is read; a
  missing `session_id` stays the error it was.
- **Not a session.** No entry in `sessions`, no directory and no record, so `list_sessions`, the
  accounting, the session limit and `team(mode:"list")` cannot see it, and `get_output`,
  `cancel_session`, `get_diagnostics` and `transcript_session` answer as for an unknown id.
- **Tool groups.** Not a nested tool, and `team(mode:"replay")` is unreachable nested because `team` is
  not registered there. Under `CLAUDISH_MCP_TOOLS=agentic`, where `team` is listed but
  `capture_session` and `close_replay` are not, that mode answers `invalid_args`: nothing there could
  read or close the pane. `capabilities` lists `replay` after `transcript`.

`allowance_status` is the read-only source of the mod's allowance band: `{contract_version,
capabilities, allowance, reason?}`, where `allowance` is the `claudish.allowance.v1` report that
`claudish usage codex --forecast --json` prints (the allowance service's `report()`), or `null` with a
`reason` when no Codex account is configured or the report fails. It is in `agentic`, not
`session`, because it reads no session; it is not in `NESTED_MCP_TOOL_NAMES`, so a nested server
never lists it. The answer is model-visible: no project path, session ids cut to 8 characters.
Contract and discovery lifecycle: `pane-session.md` § The `allowance` capability; the model:
`allowance.md`.

**Its answer is compact JSON.** Every other verb answers indented (`contractAnswer`); a full
allowance report measured 61,681 bytes indented and 37,758 compact (trajectory 26,641, sessions
9,672, accounts 798, burn 87, header 287). Indented it is over Claude Code's MCP result cap, and
Claude Code then replaces the answer with a "saved to file" stub: the band parses that stub,
finds no report, and stays hidden with no error anywhere. `compactAnswer` serves this tool only.
Compact is still 37 KB, so the tool takes `sections` (a non-empty subset of `accounts`, `combined`,
`burn`, `alerts`, `trajectory`, `sessions`, `usage`; anything else is `invalid_args`): `allowance`
then keeps its header and only those parts, and the answer carries the sorted `sections` beside
`contract_version`, which is how a reader tells a partial report from a full one.
`allowanceStatusAnswerSchema` requires every NAMED section when `sections` is present; when it is
absent, it requires the six sections of `ALLOWANCE_REPORT_SECTIONS_V1_BASE` only, because `usage`
was added later and an older claudish's full answer (and the goldens magus copies) must keep
validating. A full answer from this claudish always carries `usage`. The band polls
`["accounts","burn","alerts"]`: 1,547 bytes against 34,875 for the full answer, measured on a
two-account pool with 72 h of ledger. The cut happens after `report()`: the full report
(its trajectory simulation included) is computed on every call either way; a lighter report path is
not built.

The tool list is pinned by an EXACT frozen array in `mcp-session/e2e-sessions.test.ts`, so
adding or removing a tool without updating that test fails CI. That is deliberate:
it is a wire contract, and an accidental change to the tool surface should be loud.

Tool gating via the `CLAUDISH_MCP_TOOLS` env var (lower-cased, `resolveToolGroups` in
`mcp-server.ts`):

| Value | Tools |
|---|---|
| unset, `all` | all 20 |
| `low-level` | `run_prompt`, `list_models`, `search_models` |
| `agentic` | `preflight`, `team`, `report_error`, `allowance_status` |
| `session` | the 12 session tools |
| `debug` | `compare_models` |
| `channel`, or any other value | all 20, plus one stderr line naming the value and the valid ones (`unknownToolModeWarning`); for `channel` it says the group was renamed to `session` |

Unknown values keep selecting everything, because a server that lists fewer tools than its host
expects fails later and quietly. The stderr line is there so a typo is not read as `all` with
no trace.

`session` was `channel` until 10.7.0. The rename removed the old name with no alias, per the
thesaurus rule, so `channel` now falls into the unknown-value rule and selects everything. The
stderr startup line shows `tools: channel, 20 tools` after the unknown-value warning, but an MCP
host does not show stderr.
`compare_models` moved to `debug` at the same time: it sends one prompt to several models in
sequence and shows raw answers, which is a route check, not work. Real multi-model work is `team`.

## `run_prompt`: two paths

`run_prompt` (and each entry of `compare_models`) is one quick prompt to one model: one request,
one answer, no tools, no session. `runPrompt` in `mcp-server.ts` picks the path with
`nativeRouteFor()` (`providers/native-route.ts`) FIRST — the proxy's own gate, so the tool cannot
disagree with the proxy (the CLAUDE.md invariant about bare Claude names):

| Model | Path |
|---|---|
| a bare Claude name: `claude-*`, `opus`, `sonnet`, `haiku`, `opusplan`, `internal`, `default` | `runPromptViaClaudeCode` (`mcp/run-prompt-claude-code.ts`): one Claude Code print-mode call through claudish |
| everything else, including `anthropic@claude-*` (metered), `dv@claude-*` and `anthropic/claude-*` | `runPromptViaProxy`: one Anthropic Messages request to the in-process proxy, which routes it like any request |

**Why a Claude name cannot use the proxy.** Until 10.7.0 every model took the proxy path, and
`run_prompt {model: "claude-opus-5-5"}` answered `Proxy error: 401 … x-api-key header is
required`: the proxy's native route forwards the CALLER's credential, and an MCP tool call has
none. claudish must never read the Claude Code OAuth token or its Keychain item, so the only way
onto the user's subscription is the unmodified `claude` binary signing in on its own login.

**The Claude Code print call.** `resolveClaudishLaunch` (`CLAUDISH_BIN`, else `claudish` on PATH —
the same claudish the panes start) runs:

```
<claudish> -p --model <model> --output-format json --tools "" --strict-mcp-config
  --setting-sources "" --disable-slash-commands --no-session-persistence
  (--system-prompt-file <file> | --system-prompt "")
```

The original model string is passed; claudish's CLI owns alias normalisation. Measured on Claude
Code 2.1.301 (session `dev-feature-mcp-run-prompt-claude-20261016-a7c3`):

| Choice | Why |
|---|---|
| prompt on stdin, system prompt in a file | claudish's passthrough parser takes a flag value only when it does not start with `-` (`cli.ts` `passthroughFlagTakesValue`), so a prompt or value starting with `-` would be misparsed. stdin reaches `claude -p` unchanged (`- Say OK` answered correctly), and keeps the prompt out of `ps` |
| `--system-prompt ""` when none is given | omitting it loads Claude Code's default system prompt (3 232 input tokens against 586); the proxy path sends no system prompt either |
| a new empty working directory | `--setting-sources ""` does NOT stop CLAUDE.md and memory loading: 8 718 input tokens in this repo, 580–597 in an empty directory. The cwd is `<tmp>/claudish-run-prompt-*/cwd`; the system prompt file sits beside it, so the cwd is empty even then. Both are removed after the call |
| `--setting-sources ""` | still authenticates: `apiKeySource: "none"`, the Keychain login. The login is not a settings source |
| `--strict-mcp-config`, `--tools ""` | without them the child loads the user's plugins and starts another `claudish --mcp`; with them the init frame shows `mcp_servers: []`, `tools: []` |
| no `--bare` | `--bare` reads only `ANTHROPIC_API_KEY`/`apiKeyHelper`, never the login, and 401s again |

**The environment.** `claudeCodePrintEnv` is the server's environment minus
`isStrippedFromChildEnv` (`pane/pane-launch.ts`, the list the pane spawner uses: `CLAUDECODE`,
`CLAUDE_CODE_CHILD_SESSION`, `MAGMUX_*`, terminal identity, `CLAUDE_CODE_SESSION_ID` and the launcher
pids), minus the pane markers (`PANE_LAUNCH_VARS` and `CLAUDISH_PANE_CHILD`: in a nested server
the flag would make `assertNotNested` refuse `-p` with exit 64; the child is a leaf, so dropping
it opens no second level), minus `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL`.
`ANTHROPIC_API_KEY` goes unconditionally, not only claudish's placeholder: a bare Claude name in
`run_prompt` runs on the Claude Code login, and a user who wants the metered Anthropic API names
it as `anthropic@claude-*`.

**Process handling.** All three stdio streams are pipes: this process's stdin and stdout are the
JSON-RPC transport, and an inherited one would eat the host's requests or corrupt the stream. The
child is `detached` and stopped by its process group (SIGTERM, SIGKILL 5 s later), because
`claudish` on PATH may be the `bin/claudish.cjs` launcher, which orphans the real process on a
plain SIGTERM. There is no wall-clock deadline, as on the proxy path: the child stops on the call's
`AbortSignal` (`ToolCallContext.signal`, from the SDK's `extra.signal`: `notifications/cancelled`
or the host's own timeout) or at server shutdown (`stopAllClaudeCodePrintChildren` in
`installMcpShutdown`). Measured end to end: 1.3 s for a 404, 2.4 s for a Haiku answer.

**The answer.** Claude Code 2.1.301 `--output-format json` prints a JSON ARRAY of frames
(`system/init`, `assistant`, `rate_limit_event`, `result`); older releases printed one result
object. `parseClaudeCodePrintOutput` accepts both and reads the last `type: "result"` frame and the
`system/init` frame. `result` is the answer; `usage.input_tokens + cache_creation_input_tokens +
cache_read_input_tokens` is the input (a cached prefix is context the model saw); the init frame's
`apiKeySource` becomes the `Auth:` line (`"none"` → `Auth: Claude Code login (subscription)`).
`total_cost_usd` is not shown: on a subscription it is a list-price equivalent
(`costBasis: "list"`), not money spent. Exit 0 proves nothing; the verdict is the result frame:

| Condition | Error text |
|---|---|
| `is_error: true` (API error, "Not logged in") | `Claude Code: <result>` plus ` (HTTP <api_error_status>)` when it is a number |
| the executable cannot start | `cannot start claudish (<command>): <code>` |
| no result frame | `claudish -p exited <code>: <stderr tail, sanitized>` (the missing-`claude` case lands here) |
| empty `result` | `Model returned empty response` |
| the call's signal fired | `cancelled` |

**The proxy path reads how the stream ended** (`answerFromSse` in `mcp-server.ts`), because every failure after the headers arrives inside an HTTP 200:

| the stream | the tool answers |
|---|---|
| an SSE `error` event | `isError` with the provider's message, then the text written before it, if any |
| `max_tokens` and no text | `isError`: `the model used its whole output limit (N tokens) on reasoning and wrote no answer; try a lower effort` |
| `max_tokens` after text, or no `message_stop` | the text, with a `Cut off: …` footer line |
| a finished turn with no text | `isError`: `Model returned empty response` |

The note names the output limit AND a broken stream, because the parsers end a stream that broke after visible text with `max_tokens` too. `compare_models` calls the same function and prints the same note under the answer.

**No `max_tokens` on either path.** `run_prompt` and `compare_models` have no output-limit
parameter, and `runPromptViaProxy`'s body has no `max_tokens`. Step 5w strips every limit field the
adapters write and adds the wire's `tokenParam` only when the request carries a limit, so the
upstream applies its own default and no number is pinned ([`wire.md`](wire.md)). Measured 200 with
no limit on chat-completions (`mm@MiniMax-M3`, `kimi-k3`), responses (`gpt-6.1-sol`) and
anthropic-messages (`mmc@MiniMax-M3`). The one known host that REQUIRES `max_tokens` is
`api.anthropic.com`, reached now only by the explicit metered `anthropic@claude-*`; if it 400s,
the fix belongs in step 5w (write the connection's catalog `maxOutputTokens` for
`anthropic-messages`), never in the MCP server.

Why `-p` is acceptable for this one call, when the session tools refuse it:
[`headless-vs-interactive.md`](headless-vs-interactive.md) "The one `-p` the MCP server starts".

### Nested mode

A claudish MCP server whose environment has `CLAUDISH_PANE_CHILD=1` (`inMcpSession()`) runs inside a
session that a claudish owner started: Claude Code in a `create_session` or `team` pane started it
as a plugin server. One level of nesting is the limit (why, and the CLI side of the rule:
[`pane-session.md`](pane-session.md) § One level of nesting). Such a server:

- registers only `NESTED_MCP_TOOL_NAMES` (`mcp/nested-mode.ts`): `run_prompt`, `compare_models`,
  `list_models`, `search_models`. The rule is that a tool is kept only if it is a one-shot call that
  starts no session, no pane and no claudish child that could start one. `team` and every session
  tool start or act on sessions. `preflight` and `report_error` are out as well, so the nested
  surface is the low-level group plus `compare_models` from the debug group. `run_prompt` on a
  Claude model does start a `claudish -p`, a leaf with no tools and no MCP servers (see
  § `run_prompt`: two paths, The environment);
- INTERSECTS that list with the groups `CLAUDISH_MCP_TOOLS` enables and never widens them:
  `all` or unset give 4 tools, `low-level` 3, `debug` 1 (`compare_models`), `agentic` or `session`
  0. Any value still yields no session tool, which matters because madbench forces `all` and an env
  snapshot can carry the variable;
- filters by NAME and fails closed. A tool added later is absent in nested mode until someone lists
  it, whereas a group filter would admit any future tool of its group;
- declares only the `tools` capability, as every claudish MCP server now does;
- answers `initialize` with `NESTED_INSTRUCTIONS` in place of the normal instructions, so the model
  reads why the session tools are absent and what to do instead: it is the delegate, so it does the
  task with its own tools, and a workflow step that says to delegate is satisfied by its own run.
  Without that last sentence (10.6.3), a gpt-6.1-sol child running `/dev:qa`-style work found no
  `create_session` and started `codex exec` through `terminal:mux`. The fix is guidance, not a
  guard: no CLI is blocked. The text lives here because every child receives the server
  instructions, including one that never loads the claudish-usage skill, whose section "Inside a
  claudish session (child mode)" carries the longer version;
- drops the "use the `report_error` tool" hint from `run_prompt`'s and `compare_models`' error
  texts, since that tool is not registered;
- logs `[claudish] MCP server started (tools: nested, 4 tools)`.

A call to a removed tool takes the ordinary unknown-tool path:
`isError: true`, `Error: Unknown tool "create_session"`.

## Tool Registration Pattern

Uses a `ToolDefinition[]` registry with raw JSON Schema (not Zod). Two `setRequestHandler` calls replace McpServer's ergonomic API:
- `ListToolsRequestSchema` → returns filtered tool list
- `CallToolRequestSchema` → dispatches to handler by name

## Push notifications were removed (10.7.0)

Until 10.7.0 the server declared `experimental: {"claude/channel": {}}` and pushed a
`notifications/claude/channel` frame on every session state change (plus a coalesced
`tool_executing` repeat at most once a second) and on every `team` progress tick, with SEP-1686
forward-compatibility fields (`task_id`, `status`, `created_at`, `last_updated_at`). Removed with
it: the capability, the `onStateChange` bridge and `SessionManager.emitFrame`, `notifyChannel`,
the SEP-1686 projection (`mapEventToTaskStatus`), the `ChannelEvent` type, and the
`CLAUDISH_CHANNEL_TRACE` diagnostics (`channel/diagnostics.ts`).

Why: Claude Code rendered those frames only for an interactive host started with `--channels` (or
`--dangerously-load-development-channels`) and the server in project `.mcp.json` or
`~/.claude.json` — `--mcp-config` is not consulted by the channel resolver, and `-p` never
registers channels. Every other host dropped every frame, and a host polling `list_sessions` gets
the same facts from the records. The frames were never a keepalive either (next section).

Where the facts are now: `list_sessions` rows (`state`, `activity`, `idle_seconds`, accounting),
`get_output`, `get_diagnostics`, `capture_session`, `transcript_session`, and the session records (`spawn.json`,
`waits.jsonl`, `meta.json`, `events.jsonl`, `screen.txt`), which outside observers read and which
are byte-identical to before. `waits.jsonl` keeps the same event names in its `to` field.
`team` progress is `team(mode:"status")`. The `notifications/progress` keepalive stays.

The trigger to reconsider is in `ROADMAP.md`: Claude Code delivering `notifications/tasks/status`
(SEP-1686) into the agent's context without `--channels`.

Diagnostic script: `scripts/pane-drive.ts` drives one pane session from the command line
(`--fake <scenario>` for the hermetic fake child).

## Testing

```bash
bun test ./packages/cli/src/mcp-session/
```

Sessions are panes, so the suites that start one run a REAL headless magmux with the pane
fake child (`pane/test-helpers/fake-interactive-child.ts`) as `CLAUDISH_BIN`, under a per-test
`CLAUDISH_PANE_ROOT` and an allowlisted environment, and assert after each test that no process,
socket, record or launcher directory is left. Without magmux they skip with "magmux not installed —
not checked". `testing.md` has the rules.

- `session-manager.test.ts` — the pure seams (`sessionEventFor` over every `SlotState`,
  `toMetaRecord`, `sessionRowOf`, `normaliseTimeoutSeconds`), the two-generation disk reader, the
  hostile-id and bounded-read guards, live pane sessions (one-shot and promptless `waits.jsonl`
  transitions, a send queued while STARTING (G7) or RUNNING, the timeout staying TIMEOUT in memory,
  `meta.json` and `waits.jsonl` (G1/G2), cancel, recovery from disk), and the module-load signal
  exit codes (G3). G4 is the flag check.
- `session-records.contract.test.ts`, `session-state-records.contract.test.ts`,
  `spawn-record.contract.test.ts`, `host-pid.contract.test.ts`, `session-timeout.test.ts` — the
  on-disk records the monitor reads. These were written blind from the 10.4.0 specification; the
  pane port changed only the adapters and the fake, and every replaced assertion cites its RB/D
  number.
- `session-wire-format.test.ts` — the capability declaration: no `experimental` for any tool mode.
- `../mcp-contract.e2e.test.ts` — the mod contract v1 through a real MCP server over JSON-RPC;
  `../mcp-shutdown.e2e.test.ts` — stdin EOF, SIGTERM and SIGKILL of a server holding a live session
  and a live team run.

**The tool list is pinned per group, and adding a tool must break a pin.** `e2e-sessions.test.ts` freezes the full 15-name list, the session-only 8 and the low-level 3, deliberately: that list is a wire contract and an accidental change to it should be loud. `get_diagnostics`, `capture_session`, `resize_session`, `scroll_session` and `transcript_session` each broke both pins on the way in, which is the guard working.

E2E tests use `--strict-mcp-config --bare --dangerously-skip-permissions` for isolation. SessionManager tests point child spawns at the tree under test via `CLAUDISH_BIN` (`spawn-claudish.ts`), never at the installed binary.

**`--bare` defers the MCP connection past `system/init` — do not assert MCP discovery under it.** Measured 2026-08-01 with a 20-line dependency-free stdio MCP server, so this is Claude Code behaviour, not a claudish one:

| flags | `system/init` `mcp_servers` | MCP tools in the init `tools` array | what the model did |
|---|---|---|---|
| `-p --strict-mcp-config --bare` | `status: "pending"` | none | two `Bash` calls first, then *sometimes* the MCP tool |
| `-p --strict-mcp-config` | `status: "connected"` | present | `ToolSearch` → the MCP tool |

Under `--bare` the tools are not in the model's toolset when it decides what to do, so it improvises with `Bash` — with the real claudish server it answered *"I don't have access to a tool called `mcp__claudish__list_models`. My available tools are `Bash`, `Edit`, and `Read`."* Any test asserting that a tool was DISCOVERED or CALLED must drop `--bare`; `--strict-mcp-config` alone still restricts MCP to the temp config, which is the isolation that matters. Keep `--bare` for tests that only drive the server directly over JSON-RPC.

Assert on the protocol, never on prose: `--output-format stream-json --verbose` exposes the `init` server status, the `tools` array, and the `tool_use`/`tool_result` pair. An assertion like `stdout.includes("Recommended Models")` passes for the wrong reason — it matched output the model produced via `Bash` while MCP discovery was silently broken. Also `proc.stdin.end()` on the spawned `claude`, or every run stalls 3s on "no stdin data received". (These are the e2e tests' OWN `claude -p` client; the sessions the server starts are panes.)

## The `notifications/progress` keepalive (`mcp/progress-heartbeat.ts`)

Claude Code aborts a tool call that puts nothing on the transport for its idle window — `MCP server "plugin:claudish:claudish" tool "team" sent no response or progress for 1800s; aborting`. Measured 2026-08-14 on **2.1.231** with three tools of identical 90s duration against a 30s window (`ai-docs/reports/mcp-progress-keepalive/findings.md`):

| Tool emits every 10s | Outcome |
|---|---|
| nothing | aborted at 30s |
| `notifications/progress` | survived 90s |
| `notifications/claude/channel` | aborted at 30s |

**Progress is the keepalive**, and the only one: a channel frame never reset the idle timer (the
row above is kept as the measurement that showed it; the channel push itself was removed in
10.7.0). Progress still renders nowhere.

**`heartbeat: true` is set on exactly four tools**: `team`, `run_prompt`, `compare_models`, `preflight`. `team(mode:"run")` itself returns once every slot's prompt is accepted (at most 90 s + 30 s), but `run-and-judge` holds the call for the whole run. `create_session` deliberately does NOT carry it — it returns `{session_id, state}` as soon as the pane exists, without waiting for boot, and cannot reach the idle timer; the session's own long life is read by polling `list_sessions`, which is a different question.

**The emitter is TIME-driven, not event-driven**, and that is the load-bearing choice. `team` once emitted a channel frame on every state change and still died at exactly 1800s, because a model that thinks for 30 minutes produces no state changes — an event-driven emitter goes silent precisely while the idle timer is counting.

Interval defaults to 10s (the measured-working value), overridable with `CLAUDISH_MCP_PROGRESS_INTERVAL_MS`, clamped to `[1000, 60000]`, garbage → default. Resolved once per server, not per call, so a long session cannot change cadence mid-flight. The first frame lands at t+interval, so a 200ms call stays completely silent.

**An absent or invalid `progressToken` degrades to `NOOP_HEARTBEAT`** — a shared frozen handle: no timer, no frame, no warning, no throw. The token is optional in the spec, so a host that omits it has not misbehaved, and a tool call must never fail because its keepalive could not arm. (2.1.231 does send it — observed value `2` in every probe arm. `anthropics/claude-code#58687`, which reports the client sends no `_meta.progressToken`, is STALE.)

**`stop()` latches; `clearInterval` alone would not be enough.** The dispatch owns start and stop in a `finally`, and `stopped` is re-checked at the top of `emit`, so a tick already queued on the macrotask queue when the response was computed is dropped instead of reaching the wire after its own response — the `GLips/Figma-Context-MCP#362` teardown pattern, where a frame arriving after the client cleaned up its token tears down stdio.

**Idle-window defaults, for sizing any test or config**: 30 min on stdio, 5 min on HTTP/SSE/WS. A per-server `timeout` (ms, ≥1000) in `.mcp.json` floors it for that server only; `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0` disables the check entirely. **Undocumented floor worth knowing**: values below ~30s are silently ignored by the client — `1000` and `5000` were (a silent 20s call survived a nominal 5s window), `30000` was honoured exactly. Any test using a shorter window is confounded, because its control cannot fail.

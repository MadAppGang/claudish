# Pane sessions — interactive Claude Code in headless magmux panes

Every MCP `team` slot (`run`, `run-and-judge` and the judge children), every CLI `claudish team …`
/ `--team --mode json` slot (they share `runModels`) and every `create_session` is an
**interactive** Claude Code launched through claudish, inside its own headless magmux pane, driven
over that pane's socket. There is no `-p`, no `--stdin`, no stream-json and no positional prompt
anywhere in that path. The driver is `packages/cli/src/pane/`; its public surface is
`pane/index.ts` and its live object is `PaneSession`. Team (`team-orchestrator.ts`) and the
MCP sessions (`mcp-session/session-manager.ts`) are its two owners.

One exception: CLI `--grid` (`team-grid.ts`) still launches `claudish --model X -y --quiet
'<prompt>'` print-mode children in a VISIBLE magmux with `-w`. It is a viewer for a human, not
part of this driver.

This file records why the driver is shaped the way it is. The design and its review history are
in the session that built it (gitignored); the measurements it rests on are in
[`reports/mcp-magmux-panes/phase2-captures.md`](../reports/mcp-magmux-panes/phase2-captures.md)
(Claude Code **2.1.290**, magmux 0.14.0). Read [`headless-vs-interactive.md`](headless-vs-interactive.md)
first for why print mode is not a faithful subset of the REPL.

## The process topology

```
owner (MCP server or CLI team) ── spawn, detached, stdin = pipe ──▶ pane watcher  (/bin/sh, argv0 claudish-pane-watcher)
   │
   └── spawn, detached ──▶ magmux --headless --no-status --controller claude-code --session-id <uuid>
                                  --transcript <transcript path> --view-sock --id <paneId> --sock-dir <root> -e ". <ctl>/pane-launch.sh"
                               COLUMNS=160 LINES=50 (launch size), SHELL=<ctl>/sh-shim
                               └─ pane 0: sh-shim -l -c ". pane-launch.sh"  =  /bin/sh -c …
                                    └─ cd -- '<realpath cwd>' || exit 97
                                       exec claudish -i --model <spawnModel> -y --quiet --session-id <uuid> --add-dir <turnDir> [caller flags]
                                            └─ bun → claude   (writes <config>/projects/<slug>/<uuid>.jsonl)
```

- `<root>` is `/tmp/claudish-mux-<uid>` (0700, owned by us, never a symlink), or
  `CLAUDISH_PANE_ROOT` — a location like `CLAUDISH_SESSIONS_DIR`, which tests use so their panes
  never touch the user's root. Every check still applies to it.
- `<paneId>` is `c<owner pid>-<owner start ms, base 36>-<t|s><label>-<6 hex>`, at most 40
  characters. The pid plus start time makes a dead owner detectable even after its pid is reused.
- Two directories per pane, both `mkdtemp(<root>/launch-)`: the **control** directory
  (`pane-launch.sh`, `sh-shim`, `magmux.pid`, `group`) and the **turn** directory (`turn-<n>.md`
  only), which is the one the child gets as `--add-dir`. The model is never pointed at the control
  files (R3-M2). Before any `rm`, both the TypeScript and the watcher's shell check that a path is a
  direct child of the root named `launch-` plus six `[A-Za-z0-9]`.
- **The pane is DECLARED to magmux's Claude Code controller**, and that declaration is bound to one
  transcript: `--controller claude-code --session-id <uuid> --transcript <path>` comes before the
  `-e` it binds, with the same uuid claudish passes Claude Code and the same path its transcript
  follower derives ("The transcript binding" below). `--id <paneId> --sock-dir` stays adjacent:
  that pair is how the reap, the sweep and the watcher recognise the pane's magmux.
- **Two sockets per pane.** `--view-sock` (magmux ≥ 0.19.0, a flag with no value, placed before
  `--id` so it never splits that pair) makes magmux bind `<root>/magmux-<paneId>.view` beside the
  control socket `<root>/magmux-<paneId>.sock`. The `.view` socket is read-only; `--view-op` is
  never passed. Only the `.view` path is ever published to a client, and only after attach's
  two-socket check (`pane/view-socket.ts`); the control socket stays internal. Both replay and
  session panes get it. See [`view-transport.md`](view-transport.md).
- **The pane command must still never name `claude`.** magmux attaches its controller to a direct
  `claude` command by itself (gate basis `direct`): by its mtime discovery, not by name, and with
  Claude Code's `--settings` rewritten. `paneCommand()` throws rather than produce such a command.

## The transcript is the turn oracle; magmux's input gate decides input

magmux supplies liveness (`exit` events, pids), the screen (`watch` frames), input (`send`) and,
for a declared pane, its **input gate**: a gated `send` waits for the input box, types, verifies
the box holds exactly the text, presses Enter and replies once it has attributable evidence, and
`list` publishes the pane's `input` readiness (`ready`, `reason`, `detail`). claudish reads every
INPUT decision from the gate (is the REPL ready, is a dialog open, was the prompt submitted) and
every TURN decision from the transcript (when a turn ended, its answer, its accounting). It never
reads the controller's own turn state, nor `list`'s `prompt`/`response` keys.

The split is by evidence class. The gate reads this pane's own screen, termios and history; a
turn's ending is only in the transcript (`turn_duration` waits for Stop hooks, the screen does
not), and "running" on the screen right after a `send` proves nothing: every PTY write clears
magmux's `inputReady`, and its idle heuristic re-promotes the pane 5 s after the last printed text.

Settle, the answer and the accounting therefore come from the transcript Claude Code
writes for the `--session-id <uuid>` claudish minted. Its path is derived, never searched for:
`<CLAUDE_CONFIG_DIR or $HOME/.claude>/projects/<every non-alphanumeric character of realpath(cwd)
replaced by ->/<uuid>.jsonl`, plus `<uuid>/subagents/agent-<id>.jsonl`. The launcher `cd`s to the
realpath before `exec`, so the slug does not depend on the path the owner spawned with. **A slug
longer than 200 characters is cut to 200 and suffixed `-<base36 |hash(realpath)|>`**, the 32-bit
`(h << 5) - h + charCode` hash over the whole path (Claude Code 2.1.291's `eI`/`Le`). Measured: a
259-character cwd got `<200 slug chars>-g32rlu`, which `projectDirNameFor` reproduces; without it a
deep worktree path names a transcript that is never written and every turn silently degrades to
the screen. The config directory is `claudeCodeConfigDir(env, cwd)` (`auth/claude-code-facts.ts`,
the one implementation of Claude Code's rule; `settings-env.md`) with the CHILD's working
directory: Claude Code resolves an empty or relative `CLAUDE_CONFIG_DIR` against its own cwd, so
`CLAUDE_CONFIG_DIR=""` puts transcripts under `<session cwd>/projects`, not under the MCP server's
cwd. `projectsDir(env, cwd)` and the session registry's directory both take the session's cwd.

**Turns are segmented by claudish's own deliveries, never by user records.** Before delivering a
prompt the follower polls and records the transcript size; turn N owns every record past that
offset and before turn N+1's. Evidence from an earlier turn can therefore never satisfy a later
one. The turn is ACCEPTED at the input gate's confirmation ("Delivery mechanics") or when its
**witness** appears after the offset, whichever comes first; settle needs the witness either way.
The witness of a prompt delivered as a pointer line (every prompt
but a one-line slash command or `/exit`, when the Read tool is available; "Prompt delivery by kind"
below) is a prompt record that CARRIES the turn file's path in backticks: a main-chain user record,
not `isMeta`, with no `tool_result`, no compact summary and no task notification, whose `origin`
is absent or human (`isPromptRecord`, witness kind `turn_file`). The text is not compared at all:
the path names one turn of one session, so a record can witness only its own turn. The witness of a
line typed as is (a Read-less session's prompt) is a main-chain user record whose text is that
line, in k ≥ 1 whole copies (`origin.kind:"human"`), and the witness of a slash command is a
`<command-name>/x</command-name>` record — a user record, or (2.1.287+, `/color yellow` captured on 2.1.291) a
`system/local_command` record, which a user-record-only witness never accepts. A slash command is
also witnessed by a non-`isMeta` user record whose text equals the typed line: `/compact` writes
one at submit (captured on 2.1.290 and 2.1.291, `"content":"/compact"`, no `origin`) but APPENDS its
`<command-name>` record only when compaction finishes — 10.4 s for a two-turn conversation, minutes
on a real context. Waiting for `<command-name>` outlived the 30 s admission bound: the turn was
abandoned (`send_not_accepted`) while Claude Code compacted, and the pump typed the next queued
prompt into a busy REPL. Accepted at the typed record, compaction is a RUNNING turn with no timer
(D10), and the prompts queued behind it wait for path L. `/model` and `/pear` write no such record
and are still witnessed by `<command-name>`. Measured: the witness lands 370–470 ms after a typed send; with a
`sleep 12` UserPromptSubmit hook the box clears at once but the witness arrives 12,501 ms later.
That lag is why acceptance no longer waits for the witness: the gate's `evidence:"history"` is read
from this pane's own screen and does not wait for the hook. A gate-accepted turn whose transcript
is readable but shows no witness 30 s (`ADMIT_TIMEOUT_MS`) later records `witness_missing` once and
stays RUNNING; no timer ends it (D10). What Claude Code writes for a prompt a UserPromptSubmit hook
BLOCKS was not measured.

The follower polls on every frame (debounced 250 ms) and on a 1 s backstop.

## The transcript binding: why magmux ≥ 0.17.0

magmux's gate reads the pane's transcript and Claude Code's session registry: for readiness, for
its `evidence:"transcript"`, and (before 0.20.2, which never retypes) for the `convChange` test
that kept its one automatic retype from submitting a second copy. In 0.16.0 it found that
transcript by DISCOVERY, and for a claudish pane discovery can pick the wrong one (read in
source, `controller_claude.go:532-645` at 4c6060c):

- the pane command carries no prompt (`-e ". pane-launch.sh"`), so discovery takes the newest
  `.jsonl` in the cwd's project directory, "fresh" preferred, and "preexisting" marks only the files
  present at the controller's FIRST scan;
- the child writes no transcript until its first prompt is accepted, so for that whole window the
  candidates are only OTHER sessions' files: a sibling `team` slot in the same cwd started 300 ms
  later, or the parent Claude Code session, still being written;
- claims are per magmux PROCESS, and every claudish pane is its own magmux, so no claim excludes a
  sibling's file; and discovery read `os.UserHomeDir()`, not `CLAUDE_CONFIG_DIR`.

A pane locked onto another session can report `busy dialog:<kind>` for a dialog that is not on its
own screen, and can see "a turn started" in the other session and refuse its retype (a false "may
have been submitted"). So claudish requires the binding magmux 0.17.0 introduced (the floor is
now 0.20.3, the first gated send that reports a send it stopped partway; see "Prompt delivery"
and "magmux socket traps"): it takes `--session-id` and
`--transcript` bound to the `-e` that follows, claims exactly that file (also before it exists),
never falls back to discovery, and echoes the binding per pane in `list`.

**The binding check, on every attach** (`gate-binding.ts`, first connect and every redial): pane 0
must show `gateBasis: "declared"`, an `input` object, `bound: "named"`, `sessionId` equal to the
uuid, and `transcriptPath` equal to the follower's path. Both paths are compared after resolving
their deepest EXISTING ancestor with `realpath` (the file and often its project directory do not
exist before the first prompt, and `/var` must equal `/private/var`). Anything else is FAILED
`pane_lost` with detail `input_gate_unavailable: …` or `input_gate_unbound: magmux <v> bound pane 0
to <path> (<bound>), not <ours>: <what differs>`; a failed `list` is `input_gate_unbound … list
failed`. Until the check passes on a connection, no gate reading from it is read and no send is
made. `transcriptSeen: false` is normal before the first prompt and is not read. Measured on 0.17.0
(fake child, hermetic env): `bound named`, the claudish uuid and the path under `CLAUDE_CONFIG_DIR`,
50 ms after launch, before any transcript file existed.

**The one answer that is waited on.** magmux publishes pane 0's `input` view only after its first
poll of the pane, so a `list` read before that shows `gateBasis: "declared"` with no `input`.
Measured on 0.20.3: 6 of 62 slots attached that early and, when the first `list` decided, failed
within about 1 s. So while pane 0 is declared and has no `input`, the attach reads `list` again
every 100 ms (`GATE_INPUT_RETRY_MS`) for at most 5 s (`GATE_INPUT_WAIT_MS`), or until 250 ms (one
tick) before the boot or admission deadline when that is sooner, so the pane fails with this
detail and not the deadline's. At the bound it fails `input_gate_unavailable … declared the input
gate for pane 0 but has not published its input view yet`, as does a re-read never answered by
then. Nothing else waits: no gate, gate basis `direct`, an `input` in an unknown form, a failed
`list`, a binding that names another session or path or is bound by `prompt` or `mtime` (with or
without an `input`) each decide on the read that shows them, the first or a later one. A dead
pane 0 in a re-read takes the exit path. The exit event, `pane_closed`, a dropped connection,
magmux's exit, cancel and the session timeout end the pause at once and clear its timer. The
connection is not trusted during the wait, so nothing is typed. The wait is in `PaneSession`'s
attach (`awaitBoundPane`), `checkGateBinding`'s only caller; `checkGateBinding` stays one verdict
on one reply (`unpublished` marks this one). A redialled connection that drops during its own
attach is dialled again by the same redial loop.

**What the gate is read from.** magmux publishes no readiness event (`snapshotChanged` does not
compare `input`), so `PaneSession` polls `list` every 250 ms (`GATE_POLL_MS`; magmux refreshes
`input` at 4 Hz), one request in flight, reply timeout 1 s. A reading older than 1 s
(`GATE_STALE_MS`), or any reading while disconnected, is UNKNOWN, and unknown is never a decision.
The same reply's `pid` and `dead` back the `exit` event: pane 0 dead for 1 s with no event records
`exit_event_missing` and takes the exit path. Only the documented `input` fields are read
(`ready`, `reason`, `detail`); `ready: true` already means the box is EMPTY, because the published
view is computed with the typing query and refuses `box_not_empty` last, after every dialog and
vim test (`controller_claude.go:411`, `controller_claude_input.go:360`).

## Subagents: linked by evidence, never by order

`pane/subagent-ledger.ts` turns `<uuid>/subagents/` into the `subagents` rows of a session's
ViewItem (at most 20, the newest by `started_at`). Which file belongs to which `Agent`/`Task` call is
read from what Claude Code writes, measured on 2.1.302 to 2.1.322 (520 transcripts, 4,736 subagent
files, plus two live runs on 2.1.322):

- **`agent-<id>.meta.json` names the call at launch.** It holds `toolUseId`, `description`,
  `agentType` and `requestShape` (`foreground` / `background`), appears about 120 ms after the
  parent's `tool_use` and 30 to 70 ms BEFORE `agent-<id>.jsonl`, for foreground and background calls
  alike, and is replaced at the end with `finished: true`. Corpus: every meta whose call is in the
  main chain (4,569) agrees with that call's description and type and with the result's `agentId`.
  The others are nested subagents: their meta sits in the same directory and names a call made inside
  another subagent file.
- **The parent's `tool_result` carries `toolUseResult.agentId`**: at once for a background call
  (`isAsync: true`, `status: "async_launched"`), at the end for a foreground one (`status:
  "completed"`, no `isAsync`). Since 2.1.30x Claude Code backgrounds a call even when the model did
  not ask it to (4,490 of 4,569 corpus results are `isAsync` with `run_in_background` unset).
- **A `<task-notification>` carries `<task-id>`** (the agent id) **and `<tool-use-id>`** when a
  background subagent ends.
- **Parallel calls do not create their files in call order**: 17 of 446 corpus groups did not.

These three are authoritative. Where none has arrived, a file whose first user record equals the
prompt of exactly one unlinked call is linked provisionally (4,461 of 4,569 first records equal the
prompt; 108 only contain it, and stay unlinked); an authoritative link replaces it and the row that
lost its call goes back to unlinked. Two calls with the same prompt stay unlinked until the evidence.
The ledger keeps a digest of each prompt, never the prompt. State only moves `running → done`, and
counts come from the subagent file, whose offsets only grow, so the main chain re-folded by
`rewindTo` leaves the rows as they were. `subagentsVersion` moves with every change and feeds the
status stream's stage-1 key.

## The session registry: a second reader

Every interactive Claude Code writes `<CLAUDE_CONFIG_DIR or $HOME/.claude>/sessions/<pid>.json` and
rewrites it on each state change: `status` is `idle`, `busy`, `waiting` (with `waitingFor`:
`permission prompt` for a permission or plan dialog, `input needed` for AskUserQuestion,
`dialog open` for a panel; all measured on 2.1.358) or `shell` (a background Bash still running after
the turn); the first record has no `status` for 100–440 ms. Its `sessionId` is the `--session-id` claudish mints, so
`pane/session-registry.ts` finds the pane's record by that uuid (11/11 measured), never by a bare
pid, and drops a record whose pid is dead. It reads the raw file because `claude agents --json`, the
documented reader, refuses under a user's `disableAgentView` and omits fields; the file itself is
undocumented, and a torn write can leave a trailing `}` (#96438), which the parser tolerates.

It is TELEMETRY but for the decisions below. Two readers look for the same `dialog open`
(`PANEL_WAITING_FOR`, `pane/user-pane.ts`) and answer different questions, so they stay apart:

| decision | reader | sessions |
|---|---|---|
| may this screen get an Escape as a command's panel | `panelFooter` ("Prompt delivery"): also needs a footer it knows, and refuses a `busy` record or one that waits for something else | every session |
| is that panel claudish's own, untouched by the user | `ownPanel` ("The user in the pane") | while a viewer is attached |
| does a panel cover the box, whoever opened it | `panelOpen`: a missing box is enough, no footer needed | while a viewer is attached; once one ever was, also to keep a panel from reading as a question (`panelCovers`) |
| did the user withdraw their prompt; did Claude Code leave the conversation | `promptWithdrawn`, `checkConversation` | once a viewer was ever attached |

(magmux's gate reads it too, by the bound session id, for its own readiness.) Each evaluation
compares it with the input gate and counts the onset of a disagreement held for 2 s as an anomaly — `registry_record_missing` (no live
record 5 s after boot was ready), `registry_idle_gate_starting` (registry idle while the gate still
says `starting`/`no_input_box`, held 5 s because the gate legitimately says `starting` for up to
its 3.5 s boot floor plus 1 s of stillness; the signature of the `--agent` border bug, and the
canary for magmux missing the box at a new width), `registry_idle_screen_working` (registry idle,
a working row on the screen), `registry_waiting_gate_no_dialog`, `gate_dialog_registry_not_waiting`, and
`registry_status_unknown:<status>`. Two more compare the gate with the screen:
`gate_ready_box_not_located` (gate ready, `locateBox` null) and `gate_dialog_screen_unrecognised`
(gate `dialog:permission|plan|question`, neither the closed dialog list nor a recognised panel
matches). Two readers recognise a panel there, since each knows one the other does not:
`panelFooter` works in a session nobody sees, and `panelCovers`, once a viewer was attached, knows a
panel with any footer (`/help`, the list of `/resume`) and one closed less than 1 s ago. In a session
nobody sees, a `dialog open` with an unknown footer still counts, on purpose: that is a footer
claudish cannot close. Comparisons with the gate are skipped, neither counted nor reset, while the
gate reading is unknown. The research
that measured the registry — readiness 20/20 idle and 19/20 under load, dialog open 34–36 ms ahead
of the screen, correct through `/compact`, auto-compaction and background work where the screen is
not — is `ai-docs/reports/pane-ui-independent-signals.md`. These field counts decide, later,
whether the remaining screen cross-checks can go.

**Not used: an in-child mod.** A Claude Code mod loaded with `--plugin-dir` reports busy, dialogs and
submits from inside the child, but it is early access, Anthropic can serve it off remotely with no
local override (#99130), and it delays SessionStart by about 250 ms. Parked in `ROADMAP.md` with its
trigger. Nor is any of its prompt paths, the messaging socket or an argv first prompt a delivery
route: a pane child receives every prompt the way a user gives it — typed, pasted, or an image paste.

## Boot: ready when the gate says so, and answer only a dialog on the safe list

Boot is ready when the input gate's published `input.ready` is true. claudish no longer reads the
box for it: magmux's readiness already requires the box and a raw terminal both still for 1 s, AND
either an observed boot stdin reset or 3.5 s since the terminal first went raw. Measured spawn → empty box on the real
child: 0.67–1.97 s with catalog warm-up off (the ≈11 s of earlier research included claudish's 4–7 s
catalog warm-up). The fake child never blips termios, so it waits the floor: `ready` at 3.9–4.2 s
(magmux 0.17.0).

**Why magmux waits for the boot reset.** Claude Code draws the box and then, 1–2 s later, resets
stdin (a termios cooked→raw blip). A line typed into that window is lost or sits in the box
unsubmitted, in normal editor mode as well as vim. Measured 2026-10-16 (Claude Code 2.1.301, magmux
0.15.1, magmux owner): with the box stable for 500 ms and `--settings {"editorMode":"normal"}`, 2/2
team slots failed `prompt_not_accepted`, the retry failed one, and the third try got through. A
stable box is not proof the child reads its input. claudish used to wait the reset out itself (box
stable 3 s, `REPL_STABLE_MS`, ≈2.5 s per boot); magmux now does. A reset that still lands after
`ready` surfaces as a `text_mismatch` whose box stayed empty (`boxEmpty: true`; magmux ≥ 0.20.2,
the floor, types no copy of its own), which claudish handles by the
empty-box rule in "Prompt delivery": no ctrl-u and no further copy until the box shows text, else
a clean `prompt_not_accepted` at the deadline with one copy sent. A rising count of
`gate_text_mismatch_box_empty` is a boot floor too short for some Claude Code.

What blocks boot is decided by **the gate not being ready on a screen static for 5 s**
(`BOOT_STATIC_MS`). Such a screen under a `dialog:<kind>` reason, or under a reason with no kind
over a screen that reads as a dialog, is read as one (`readBootDialog`: the region below the last
full-width rule, its first row as the header, the option block that holds the ONE `❯` row; a
screen with no `❯` row whose choice is the footer `Press Enter to continue` reads as a dialog with
the one option `Enter`) and classified (`classifyBootDialog`). What happens to a dialog claudish
does not press depends on whether anyone can answer it: `PaneSessionOptions.dialogAnswerable`,
true for MCP `create_session` and `team` mode `run` (the caller polls and answers), false
(the default) for `team` modes `judge` and `run-and-judge` and the CLI `team` command, where a
waiting slot would hang the call with nobody to answer.

| gate (static 5 s, not ready) | outcome |
|---|---|
| `vim_mode` | FAILED `boot_blocked`, `vim editing mode is on (-- INSERT -- under the box)` |
| a dialog on the closed safe list (`SAFE_BOOT_DIALOGS`), not pressed before | ONE Enter on its `❯` default; booting goes on. Recorded in `dialogs_driven` and as an `events.jsonl` `{type:"dialog", action:"driven", name, chosen}`. Either way of `dialogAnswerable` |
| any other dialog whose options read: `dialog:trust`, `dialog:bypass`, `dialog:api_key`, `dialog:onboarding`, `dialog:permission`/`plan`/`question`, a `dialog:select` whose header or options are not on the list (the `--add-dir` trust dialog "Adding a new directory:", 2.1.333, fixture `dialog-trust-add-dir`), a kindless `starting`/`terminal_not_ready`/`no_input_box` choice screen such as `New MCP server found in this project`, a `Press Enter to continue` screen, any unknown one; or a safe-list dialog still drawn after its press, or whose press was withheld or failed | `dialogAnswerable`: AWAITING_DIALOG (phase `DIALOG`), its `id`, `header`, `text`, `options` and `default` on the row; no second press. Otherwise FAILED with the dialog's words in `detail`: `first_run_dialog` for a boot kind (`dialog:trust`, `bypass`, `api_key`, `onboarding`) or a named first-run marker on screen (`Choose the text style`, `Is this a project you created or one you trust`, `Is this a directory you created or one you trust`, `running in Bypass Permissions mode`, `Detected a custom API key in your environment`; magmux files a reworded boot dialog under `select`), `boot_blocked` for another `dialog:*` or a kindless choice screen |
| a dialog whose options cannot be read (two `❯` rows, no `❯` row and no `Press Enter to continue` footer) | FAILED `boot_blocked`, its words in `detail` |
| not ready at 90 s of the boot clock | FAILED `boot_timeout`, or `boot_blocked` when the screen is static and the gate names a dialog or the screen names something; `detail` ends `gate: <reason> (<detail>)` |

**One key at a time, judged on a newer frame.** After claudish writes a key to a boot dialog (the
safe press's Enter, or any key of a caller's answer) boot judges no dialog until a frame NEWER than
the one the key was written on (`screen.seq` above the seq at the write) has been static 5 s, and no
second key is written while a key write's reply is pending (`dialogKey`). The frame the key was
written on still shows the dialog the key answered: judging it again read a pressed safe dialog as
"still drawn" and moved the slot to AWAITING_DIALOG 250 ms after the press (and let `team run`
return early), and a second tick could write a second Enter before the first redraw.

A dialog key is written only on a connection that passed its binding check AND whose own frame
is the screen in hand (`dialogKeysReady`: `lastFrameGen === trustedGen`, input not withheld). After
a reconnect the cached screen is the OLD connection's picture; a key judged against it may land on
another screen, so the safe press waits for a frame of the new connection and `answerDialog`
answers `not_ready` with no key. A key whose write got no reply or an error reply may or may not
have reached the pane: it is never retried. Further answers refuse `key_unconfirmed` until a newer
frame arrives; with nobody to answer, an unconfirmed safe press fails `boot_blocked`. When no newer
frame arrives within 5 s of a key's reply, boot takes the dialog as still drawn
(`keyBroughtNoFrame`): with `dialogAnswerable` it waits in AWAITING_DIALOG (the
`key_unconfirmed` lock released), otherwise it fails `first_run_dialog` with the dialog's words.
That bound is the static window, never the 90 s boot deadline: `BOOT_STATIC_MS` is also how long
claudish waits for a redraw after a key before it treats the dialog as still drawn, and only on a
frame of the trusted connection. A frame that arrives later and changes the dialog makes an answer
to the republished id fail `dialog_changed`, because the screen is read again before every key.

**Safe** means ALL five hold: the gate files it under `dialog:select` or under no kind at all
(`starting`, `terminal_not_ready`, `no_input_box`), never a boot kind nor a runtime one; no named
first-run marker is on screen; its header matches an entry of the closed list; its options were
read with one `❯` default; and every option label matches one of that entry's option patterns, the
`❯` row matching the FIRST. The list's one entry is `autocompact_default`
(`/^Autocompact now defaults to \d+k tokens\b/`, Claude Code 2.1.34x, fixture
`dialog-autocompact`), options `/^Apply \(all models\)$/` (the default), `/^Apply \(.+ only\)$/`,
`/^Keep \d+k$/`: an announcement whose `❯` row applies the announced default, filed under
`dialog:select` (its footer `enter to confirm · esc to close` matches no claudish footer). Before
this rule it ended every slot `boot_blocked` 5 s after it settled. The header alone is not enough:
an unknown option on the row, or the `❯` on another option, means the dialog is not the one that
was read, and pressing its default would answer a question nobody saw. A new safe dialog is a new
list entry plus its captured screen. A structural rule ("press the `❯` row of any dialog") is wrong:
every 2.1.290 boot dialog defaults to `❯ No, exit`, which exits the child, and the MCP-server
dialog's answer is an access decision. Unknown is dangerous, so the list is closed. A `Press Enter
to continue` dialog is never safe.

**Waiting in DIALOG.** Nothing runs on a timer there: `evalBoot` does not run and a team slot has
no deadline (a `create_session`'s own `timeout_seconds` still applies). No key is pressed, and a
caller's text send stays queued for the first prompt: the queue presses Esc only in `QUESTION` and
`PERMISSION`, so a boot dialog is never Escaped. The published dialog's `header`, `text` and
`options` pass through `redactSecrets`, the redaction a failure's `detail` gets: a path or an
environment line on a trust or MCP-server dialog can carry a credential, and the row is read by
every poller and viewer. The header a driven safe dialog records in `dialogs_driven` is redacted
the same way. It carries an `id` that changes whenever its words change while it waits
(`evalDialog` publishes the dialog again when the same header is redrawn with other rows, a
workspace path for one); where the `❯` stands does not count as a change. Identity is judged on
the RAW words (`bootDialogRaw`, never published): two secrets that redact to the same mask are two
dialogs, and an id read before the second one is refused. The id is a counter
(`<paneId>-dialog-<n>`), not a hash: it changes whenever the dialog's raw words change, and the
same words drawn again later get a new one. The id is part of the view change key
(`view/change-key.ts`), so a viewer sees the new dialog. The caller answers by label
(`answerDialog`, MCP `send_input {option, dialog_id}`, `team mode:"answer"` with `option` and
`dialog_id`); the id is required (`dialog_id_required` from the pane with the dialog waiting,
`invalid_args` naming `dialog_id` from MCP), and one other than the waiting dialog's id is
`dialog_changed` with the dialog waiting now, and no key. An answer while a key is unconfirmed is
`key_unconfirmed`; on a connection that is not bound or has no frame of its own yet it is
`not_ready`; both write nothing. Before EVERY key write the screen is read again and must still
show the same dialog (same header, options and words); a dialog that changed is published under a
new id and answered `dialog_changed`, one that is gone answers `dialog_changed` with no dialog,
both with no key, so an answer never lands on a dialog the caller did not see, nor on a cached
frame. The label is matched exactly, then ignoring case; the arrow keys (`down`/`up`, target minus
the current `❯` row) go in one ungated send; a frame showing the `❯` on the target row (read every
25 ms, at most 3 s — evidence, not a timed send; none gives `not_selected` and no Enter); then
Enter, back to BOOTING. An answer naming the option already under the `❯`, and the `Enter` of a
`Press Enter to continue` dialog, is the Enter alone, with no arrow key and no selection wait.
`not_selected` means the highlight never reached the option and no Enter was written; an Enter
whose write was not confirmed is `key_unconfirmed`. When the gate turns ready, the session goes
back to BOOTING at once. When the dialog leaves the screen with no answer from claudish (answered
in a viewer, or closed on its own), it goes back only once the other screen has been static for
5 s: a single frame mid-redraw with no readable dialog is not an answer, and the same dialog drawn
again keeps its id and records no `dialog_answered`. Either way the boot clock
restarts (`bootClockFrom`): the 90 s boot bound, the gate wait's end and the created prompt's 90 s
+ 120 s record-wait cap all count from the answer, so a session that waited minutes for its caller
does not fail `boot_timeout` on its first tick. A pressed safe dialog does not restart it (it
spends about 5 s of the 90). `first_run_dialog` stays a boot outcome only where nobody can answer
(`dialogAnswerable` off), and the admission-time stop when a boot dialog kind opens while a prompt
is being delivered.

Under `--agent` the top rule carries the agent's name at its right end (`──── dev:reviewer ─`);
until 10.4.2 claudish's own box test refused that one label and every slot given an `agent` failed
`boot_timeout` at 90 s with a ready box on screen (fixture `repl-boot-agent`). The gate's
`registry_idle_gate_starting` comparison is the canary for the same class of miss on magmux's side.

**Only the safe list is pressed.** Every 2.1.290 boot dialog has `❯ No, exit` as its default, and
answering one on the user's behalf (enabling a project's MCP servers, accepting an API key) is a
decision claudish has no standing to make: those wait in AWAITING_DIALOG for the caller, or fail
the session where no caller can answer. Folder
trust is the one decision the MCP caller makes itself, by naming `work_dir`: before a
`create_session` pane starts, claudish WRITES that folder's trust into Claude Code's
`.claude.json` (`projects[<real path>].hasTrustDialogAccepted`, under Claude Code's own lock, only
when the folder is not trusted yet), so the trust dialog never draws. It never presses the dialog:
a folder it could not record (an unreadable config, a held lock, the home folder) still stops at
`dialog:trust` and waits in AWAITING_DIALOG for the caller's answer (`mcp-sessions.md` § A
work_dir child's folder trust). claudish also records trust for its own
pane root (`sockRootFor(env)`), once per root per process, before a `team` slot or a
`create_session` pane starts (`ensurePaneRootTrust`). Every pane passes a fresh, random
`launch-XXXXXX` folder under that root as `--add-dir`, and Claude Code 2.1.333 asks about an
untrusted `--add-dir` folder ("Adding a new directory: … Is this a directory you created or one
you trust?") before the REPL. A record for the root covers every folder below it; a record per
launch folder would add one key to `.claude.json` for every pane ever started. The root is
claudish's own: created and checked first (`ensureSockRoot`: a real folder, uid-owned, mode
0700), so the record never names a shared folder such as `/tmp`, and nothing is written for any
folder above the root. A user config that trusts `/tmp` or `/private/tmp` already covers the
root (`already_trusted`), which is why the dialog shows only under a fresh config.
The bypass-permissions dialog is the one that `-y`
itself would cause, so it is suppressed instead: a pane child's `--settings` overlay carries
`skipDangerousModePermissionPrompt: true`, gated on `isPaneChild()` (`CLAUDISH_PANE_CHILD=1` AND
`CLAUDISH_PANE_CWD`) so no other launch gets it (D5). The same overlay, on the same gate, carries
`editorMode: "normal"`: a user `editorMode: "vim"` leaves the box in `-- INSERT --`, the submit
Enter is swallowed, the typed prompt sits unsent, and every slot fails `prompt_not_accepted` with
anomaly `resent_enter` (measured 2026-10-16, Claude Code 2.1.301, magmux 0.15.1). Claude Code
merges settings per key, so the user's other settings still apply. Claude Code keeps only the LAST
`--settings` flag, so a caller's `claude_flags --settings` is merged into claudish's temp file
(`mergeUserSettingsIfPresent`) and one `--settings <path>` is emitted; in a pane `editorMode` is
forced over the caller's. This key stays: magmux forces normal mode only for a DIRECT `claude`
pane; for a declared wrapper its `editorOverride` is `delegated` ("the wrapper must force normal
mode itself"). If vim mode is on anyway, the gate refuses to type (`vim_mode`) and the prompt fails
with `vim editing mode is on` — at once when the published view already says so, else after the
in-flight send's ready wait (≤ 10 s) — instead of sitting unsent. The API-key dialog was not recaptured on 2.1.290 (it needs a foreign route with
`ANTHROPIC_API_KEY` set); its marker is the verbatim 2.1.287 text. It cannot occur in a pure-proxy
pane: such a pane child sets no `ANTHROPIC_API_KEY` (and deletes an inherited one), only the placeholder
`ANTHROPIC_AUTH_TOKEN`, which alone suppresses login (`applyProxyPlaceholderAuth`; verified on
Claude Code 2.1.304, where an env key raised "Detected a custom API key in your environment").

**An unknown `--agent` is refused by the child itself**, which is why the old `claude -p` agent
probe was deleted (D11): with two validators the cheap one always decides and the real one is never
exercised. Measured: the pane exits 319 ms after the child starts, with `--agent 'zzz-not-real' not
found. Available agents: …` on the primary screen. magmux's `exit.lastLine` is truncated
(`…not found. Avail…`), so the line is read from the final screen, and on the exit path from a
scrollback `capture {offset:200}`, giving FAILED `agent_rejected`. A child that dies that fast exits
before the first subscription, so its `exit` event is never pushed to us: every attach also asks
`list`, and a dead pane 0 found there takes the exit path.

**Any other startup exit is `child_exited`, and its detail names the child's own line.** A child
that dies before its first frame (a claudish that cannot find Claude Code prints
`Error: Claude Code CLI not found` and four more lines) leaves an empty final screen, and magmux's
`exit.lastLine` holds only the last of those lines (`export CLAUDE_PATH=…`). The exit capture is
therefore always kept, together with its `alt` flag. For an exit outside the alternate screen
(neither the last frame nor the capture is `alt`) the detail reads
`pane child exited with code N: <line>; last line: …`, where `<line>` is the first line that,
trimmed, starts with `Error:` or `Fatal error:`, optionally after `[claudish] `, in the capture, the
screen or the last line (`childExitEvidence`, `pane/exit-evidence.ts`), else the capture's or
screen's last five non-empty lines. It comes first because `reasonDetail` and the team error log keep
the detail's first line. An exit on the alternate screen (a child that dies mid-turn under Claude
Code's interface) adds nothing: those lines are box rules, the prompt and tool output (an indented
`Error: expected 200 to be 401`), and in front they would push the real last line past
`reasonDetail`'s 160-character cap. That detail stays `pane child exited with code N; last line: …`.

## Settle — Claude Code's own end-of-turn record, turn-scoped

The rule is the pure function `decideSettle` in `pane/settle-rule.ts`. A turn needs its witness, at
least one assistant message after it, and nothing waking the model after that message. Then:

| path | evidence | gate corroboration |
|---|---|---|
| **P** | `system/turn_duration` after the last assistant message, `pendingBackgroundAgentCount` 0 (absent means 0), background agents balanced, no pending tool | yes |
| **I** | `[Request interrupted by user…]` after the last assistant message; `turn_duration` optional | yes |
| **S** | no `turn_duration`: an ending `stop_reason`, Stop hooks KNOWN finished, and no transcript append and no change above the located box for `secondaryQuietMs` (the transcript quiet alone when no box is located) | yes; records `settled_without_turn_duration` |
| **X** | the pane has exited: an ending `stop_reason` and nothing waking after it | none (the pane is gone) |
| **L** | a LOCAL slash command: its `<local-command-stdout>` after the witness and no assistant message; the answer is that stdout | yes (none once the pane exited) |

Corroboration is: no further main-chain chat record for 500 ms, and the input gate's fresh reading
is `ready` (which already means an EMPTY box) with no dialog, and no working row is drawn above the
box located by the cursor. **Corroboration can delay a transcript-proven ending, never veto it.**
When it cannot confirm idle, the turn settles anyway once the chat has been quiet for 32 s
(`GATE_GRACE_MS` = `secondaryQuietMs`), with `settle_gate_unconfirmed:<why>`: the gate's reason
(`box_not_empty`, `dialog:<kind>`, `starting`, …), `working`, or `gate_unknown` for a stale reading
on a connected session. That window confirms an ending Claude Code already recorded, the same
standing as S's window, so D10 holds; and a turn can no longer stay RUNNING for good on a box
claudish failed to find, which the old hard veto allowed. A box that is not located is unknown and
never vetoes. A pending tool still blocks P before corroboration is consulted, so an open dialog
cannot be settled through. While the socket is disconnected the screen and gate are stale, so P and
I settle at once with `screen_unverified` and S waits for the reconnect.

**Local commands (path L).** A local command writes no assistant record and no `turn_duration`
(captured on 2.1.291: `/compact` → `compact_boundary`, the summary, the caveat, `<command-name>`,
`<local-command-stdout>Compacted…`; `/model haiku` → caveat, `<command-name>`, stdout; `/color` →
two `system/local_command` records). Without L such a turn stayed RUNNING "thinking" for good and
every later `send_input` queued behind it. A command that prompts the model (`/pear`) writes no
stdout and settles through P. Local-command records (`<local-command-caveat>`, `<command-name>`,
`<local-command-stdout>`) are never waking records.

**Why `turn_duration`.** In the interactive REPL Claude Code writes it only after the Stop hooks
finish: captured 30,077 ms after the answer with a `sleep 30` Stop hook, `stop_hook_summary`
(`durationMs: 30011`) then `turn_duration`. Waiting for it waits for hooks and for background agents
by construction, and no path can end a running hook. In the local corpus (3,001 transcripts), 5,285
of 8,497 `stop_hook_summary` records are followed by `turn_duration`. It is ABSENT on several real
endings, each captured, which is why the other paths exist:

| ending | `turn_duration`? | settles by |
|---|---|---|
| `end_turn`, hookless or after a Stop hook | yes | P |
| API error (401, `isApiErrorMessage`, `model:"<synthetic>"`) | yes; no `stop_hook_summary` | P → FAILED `api_error` |
| Esc on a dialog (AskUserQuestion, permission, plan) | yes, after the interrupt records | I |
| Esc during a running Bash; a plain interrupt while streaming | **no** | I |
| a Stop-hook re-wake, a background notification after the answer | not for the original turn | the same turn continues |

**S is gated on Stop hooks being known finished**: a `stop_hook_summary` after the last assistant
message, or a session PROVEN hookless (an `end_turn` followed by `turn_duration` with no
`stop_hook_summary` between them — `attachment/prompt_snapshot` and state records do sit between),
or an API error or a refusal (Stop hooks did not run after either). A running Stop hook can never
satisfy S anyway: until it finishes there is no summary, and the working row above the box
(`· Processing… (running Stop hook · 2s …)`) is rewritten every second (30 changes in 30 s
measured), so the above-box quiet window cannot elapse.

**`secondaryQuietMs` = 32,000.** The gap that matters is `stop_hook_summary` → the next main-chain
assistant record after an `end_turn` — the window in which a Stop hook's feedback re-wakes the
model. Over the corpus: 1,944 such gaps, p50 2,122 ms, p90 3,545, p95 4,918, **p99 15,832**, max
810,544 (a background notification). `max(15 000, 2 × p99)` = 31,664, rounded up. It confirms an
ending that has already happened; it never ends work.

**Waking records.** A main-chain user record after the last assistant message means the turn is not
over: a `<task-notification>` (only as a main-chain `user` record; the mid-turn attachment form below
never wakes), Stop-hook feedback, or an `isMeta` record — Claude Code continuing on
its own. 2.1.290 auto-continues a `max_tokens` stop (`Output token limit hit. Resume directly …`,
captured four times with a 60-token cap) and finally writes a synthetic `max_output_tokens` API error,
which settles as FAILED `api_error`. A refusal is followed by an `isMeta` companion and a continuation
on another model (`system/model_refusal_fallback`, the corpus's only refusal), so EMPTY `refused` needs a refusal with nothing
after it, which was never observed.

**Background work (D23).** Background AGENTS are awaited; background shells are not.

- An agent is counted by its result, `toolUseResult.isAsync === true` (with its `agentId`) — haiku
  launched one with no `run_in_background` in its input — and completes on the
  `<task-notification>` whose `<task-id>` is that `agentId`. This mirrors Claude Code's own
  `pendingBackgroundAgentCount`, which `turn_duration` carries only when it is above 0.
- A notification arrives in one of two forms (captured 2.1.263 and 2.1.301). After the turn ended it
  is a `user` record (`origin.kind:"task-notification"`), which wakes. Absorbed into a turn still
  running it is a main-chain `attachment` with `attachment.type:"queued_command"` whose prompt starts
  `<task-notification>`; it completes the agent or closes the shell but never wakes, because it rides
  a request already in flight and the assistant record that answers it follows (1,133 of 1,134 corpus
  attachments; the other was a file still being written). Unread, session 779a03f0 stayed RUNNING /
  `background` with both agents done until cancel (2026-10-16). `queue-operation` records are not
  read: a removal does not prove delivery. The redaction script keeps `<task-id>` inside a redacted
  notification, so a fixture still links it to its launch.
- A background Bash is not awaited. If its notification arrives before settle it wakes the model and
  is part of the turn; otherwise the turn settles at Claude Code's own `turn_duration` and the anomaly
  `background_shell_open: <command>` names it — in the team slot's `detail` and the result card too
  (R3-M5). A dev server, watcher or `tail -f` never finishes, so awaiting it would hold `judge`,
  `run-and-judge` and the review gate forever. For team and one-shot sessions the reap ends the
  shell. In an INTERACTIVE session the shell lives on; when it finishes, its notification re-wakes
  the settled turn and the turn settles again with a longer answer under the SAME index.
  `SessionManager.appendAnswer` appends only the new tail. Until 10.4.2 it kept a set of answered
  indexes and dropped the re-settle, so the follow-up answer never reached `get_output` (3/3). **A background shell is its own process group** (measured on 2.1.291: shell pid 58621,
  pgid 58621, parent the `claude` process, pane group 58218), so a group signal never reaches it.
  The normal reap ends it anyway — `close_pane` lets Claude Code end its own shells (measured) —
  but the group backstop, the owner-EOF watcher and the startup sweep record such descendants as
  `escaped` (pid, start) pairs after `--` in the group file and signal each by pid while its pair
  still matches. A fresh snapshot finds an escaped process only while its parent chain reaches a
  member, and when `claude` dies without its own cleanup the shell is reparented to pid 1 while the
  claudish wrapper (a verified member) lives on. So a refresh keeps every recorded escaped pair
  that still matches the live table, plus that survivor's own descendants outside the group;
  replacing the list with the fresh one dropped the shell in exactly the crash this exists for
  (code-review iteration 2, M2). Dead or reused pairs drop out, so the list stays bounded. A shell
  started and orphaned between two 2 s ticks is never recorded; that window remains.

**A turn that never gets its record.** When the activity is `finishing` (the model's message ended,
Claude Code's end-of-turn record has not arrived) and nothing above the located box has changed
(the transcript's quiet when no box is located), with no Stop-hook row anywhere on the screen, for
3 × `secondaryQuietMs`, the anomaly `turn_end_record_missing` is added (R3-M4) and the team
note tells the caller to cancel. The CONDITION is live (`turnEndRecordMissing` on the snapshot): it
clears the moment activity leaves `finishing`, and only while it holds do `activity_by_slot` and the
row's `activity` read `finishing: turn_end_record_missing`; the anomaly stays as history. A sticky
read presented a slot the model had woken again as wedged. No timer ends the turn (D10).

**Counts that disagree.** While a turn is unsettled after a `turn_duration` and not waking, the
background agents claudish counts as pending (`agentsLaunched - agentsCompleted`) are compared with
Claude Code's own `pendingBackgroundAgentCount` (absent means 0). When they differ the anomaly
`agent_count_mismatch: claudish <counted> pending, Claude Code <reported>` is added once per onset of
a pair, and the CONDITION is live (`agentCountMismatch` on the snapshot): only while it holds does the
row's `activity` read `background: agent_count_mismatch`; it clears when the counts agree or the turn
settles, and the anomaly stays as history. It never settles or ends a turn: Claude Code's count is a
witness, never the decider (D23). Session 779a03f0 (2026-10-16) sat at claudish 2 pending, Claude
Code 0 until cancel, with nothing on the row to say why.

**Blocked.** A pending `AskUserQuestion` comes from the transcript alone. Any other pending tool
is blocked only when the gate names the dialog: `dialog:permission` or `dialog:plan` → PERMISSION,
`dialog:question` → QUESTION; any other reading, or an unknown one, stays RUNNING — an honest
unknown, never `blocked`. The question's text is read from the screen (`dialogText`: the non-empty
rows below the last `⏺` row, with no box test), because `input` carries only the kind. claudish's
own closed dialog list (`choiceDialog`, R3-H1: a named header such as `Do you want to proceed?`,
`Do you want to create|make this edit to|overwrite|delete …?`, `Would you like to proceed?`, the
`Enter to select · ↑/↓ to navigate` footer in either version's order, and a `1.` option row below the last `⏺` block) no
longer decides; it is the cross-check behind `gate_dialog_screen_unrecognised`. Numbered prose with
a `No, …(esc)` line over a running Bash stays a captured negative fixture. The owner decides what a block means: team fails the slot `blocked` with the
question as its detail (D19, team has no answering verb); an MCP session waits in AWAITING_INPUT or
AWAITING_PERMISSION. A caller reaches a permission dialog only through `--permission-mode plan`:
`-y` beats `--permission-mode default`, and `--no-auto-approve` is reserved.

**Degraded mode, per turn: settle only, never acceptance.** A turn is never accepted from the
screen any more; degraded mode begins only AFTER the gate accepted the prompt with evidence, so it
can produce an EMPTY answer only for a prompt that really was submitted. When the transcript is
off, or still absent or empty 10 s (`DEGRADED_ENTRY_MS`) after that acceptance, the turn settles
from the screen: gate `ready` with no dialog (a fresh reading required), no working row above the
located box, an answer or error row present, and 6 s of quiet above the located box (the whole
screen's quiet when no box is located, stricter because the status line ticks). It records `degraded_mode`, the
turn's `turnSource` is `screen`, and it REVERTS (`degraded_reverted`) as soon as the transcript shows
the witness — a slow UserPromptSubmit hook is the usual cause. A screen-settled turn records
`screen_answer_may_be_truncated`, and a file-delivered one `read_coverage_unverified`.

**A screen turn still ends at Claude Code's own end record.** Under load the screen heuristic can
miss an ending the transcript recorded (slots RUNNING 18+ minutes on a transcript ending
`end_turn`, `stop_hook_summary`, `turn_duration`), and no timer ends a slot. This covers only a
turn already in screen mode: the transcript off, or absent or empty at entry as above. A witness
Claude Code wrote garbled on a healthy transcript keeps the turn in transcript mode
(`witness_missing`), and this fallback does not reach it. Until the witness arrives the follower
folds every main-chain record past the turn's offset, by the same reducer, into
`TurnView.unwitnessed`, and a screen turn settles when that view holds a `turn_duration` after
the last assistant message whose record time parses and is at or after the prompt's acceptance.
`decideSettle` decides on that view exactly as on a witnessed one: a
`pendingBackgroundAgentCount` above 0, background agents not balanced, a pending tool or a waking
record after the last assistant message hold it open, because a background agent finishing wakes
the parent and a later `turn_duration` follows. Sidechain records and an older `turn_duration`
never count. The answer is that transcript's assistant text (`captureSource` `transcript`,
`settledBy` `turn_duration`; `settledBy` `interrupt` when an interrupt marker AND a
`turn_duration` both follow the last assistant message), else the screen's (`captureSource`
`screen`, `screen_answer_may_be_truncated`), read only from the live bottom of a connected
magmux client: after a disconnect the screen is the last frame before the drop, and the turn
waits. Either way the turn records `unwitnessed_turn_duration`, and its anomalies are counted
once, when it settles. The turn settles at the shadow's last chat offset, and the re-wake check,
in IDLE and during the `SETTLING` hold alike, reads the shadow's offset while the turn is still
unwitnessed, so a background agent or hook that wakes the model after the settle is seen.

Known limit: without the witness only the record time orders the end after the acceptance, so a
turn Claude Code starts by itself after the acceptance (a background shell's task notification,
say) can be settled as the prompt's turn, its answer taken for the prompt's.
`unwitnessed_turn_duration` marks every such settle.

## The user in the pane

A session asked for with `visible` is shown in a terminal pane, and the user can type in it
([`view-transport.md`](view-transport.md) § Visible panes). `PaneSession.setPaneAttached` says whether
the viewer in that pane is attached. **Everything in this section holds only while it is**; the moment it
is not, every rule of the other sections holds again, for the draft left in the box too. A session nobody
sees never reaches any of it.

**The box is the user's.** claudish sends no ctrl-u and clears nothing, not even text of its own that a
lost or partly written send may have left: that text and a draft look the same on the screen. A prompt
of claudish's waits while the box holds text of theirs, or a panel or a dialog is open, however long that takes,
and the time limit of its send starts only when the box is empty (`awaitUserBox`). The row's `activity`
says `waiting: the user has a draft in the box`, or `waiting: a panel is open in the pane` (not whose it
is: a dialog with no name reads the same). When the user
sends a prompt meanwhile, their turn runs first and claudish's prompt goes back to the head of the
queue. An empty box counts only from a gate reading taken at least 1500 ms after the user's last key
(`BOX_READ_AFTER_KEY_MS`): Claude Code draws typed text 0.45 s later and an emptied box 1.1 s later
(measured, 2.1.358).

**The Enter that goes apart from its text.** A command is typed first and gets its Enter in a second
send, and so does an ordinary prompt whose text showed late (`box_drawn_after_mismatch`). magmux checks
such an Enter only for "the box is not empty", so it would submit whatever the user put there meanwhile.
`awaitOwnText` therefore comes before it, and before each retry:

- a panel or a dialog over the box is waited out by claudish. magmux could wait for it as well, up to
  10 s, but the user's Escape and their next words would queue behind the Enter on the same connection
  and be read together with it. So this send has the shortest readiness wait there is
  (`ENTER_MIN_READY_TIMEOUT_MS`, 250 ms), and the box is read again before the next one;
- the Enter goes only when `boxHolds` (`pane/box-locate.ts`) says `exact`: a frame of the trusted
  connection shows the line and nothing else. Rows scrolled out of sight, a `[Pasted text #1]` in the
  text's place, or no box found is `unknown`: no Enter. A line that itself holds the words
  `[Image #1]` or `[Pasted text #1]` is compared as it is;
- after a key of the user's that went to the pane, was refused or was dropped (`UserKeys.used`), any
  other text makes the box theirs: no Enter and no clear. Once they emptied the box, a prompt is typed
  again, with an admission's whole time from then on, and a command is given up (below). A key whose
  write got no answer does the same, whatever the box shows, because it may still land (`UserKeys.lostAt`). If the box still shows exactly
  the line in a gate reading received 1500 ms after their last key, that key did nothing here (an Escape
  that closed a panel), and the Enter goes. The gate reading stands for the frame: an unchanged screen
  sends none, and a frame of a change would have come before that reading on the same connection. One
  change leaves the text as it is: an arrow key moves the open `/` menu, and the Enter runs its
  highlighted item. With a menu open on anything but the command's own name (`menuOnOther`, the rule of
  `menuCheck`) the box is theirs as well, and claudish does not close that menu. Keys
  that only wait to go in do not count, and go in after the Enter;
- when the viewer is gone after such a key and text stands in the box, the line is typed again too, by
  the rules of a session nobody sees, which clear the box first.

**A command the user may have run.** `/config` leaves no transcript record, so an empty box after a key
of the user's can mean that they pressed Enter on the command themselves. claudish then never types it
again (`userEmptiedBox`), also when it was drawn otherwise. With the viewer gone, anything but text in
the box counts as empty: their panel may be open over it. The admission ends at its deadline as after
`empty_box`, and the session's `detail` says that the command was not confirmed as run and that the user
may have run it (`notConfirmedLine`). An ordinary prompt is typed again as before: had they submitted
it, its record would have accepted it.

**Text of claudish's own is no draft.** While no key of the user's was used since claudish last put text
into the box, what stands there is claudish's (`ownTextLeft`). Nothing waits for the user over it: a
command whose box cannot be read, or whose text is drawn otherwise (a joined emoji: `text_mismatch`),
costs its own time, ends at its deadline with magmux's last reply as the reason, and is neither entered
nor cleared. The row then says `unsent text from claudish is in the box`, and each later send
ends the same way until the user empties the box. A line too long for a small pane is one of these:
magmux stops typing when the box scrolls (`text_mismatch`; 330 characters at 40x24, 510 at 60x24).
The user's first key makes the box theirs, and their draft is waited for without a limit. `/exit` is
sent once and not again, so it stays queued until claudish's own text has left the box as well. Only
a viewer can empty that box: with none, or once the viewer is gone, `/exit` is sent over the text.

Known limits:

- between claudish's look at the box and its Enter there is a gap. Text of the user's that lands in the
  box in that gap is submitted. Only magmux could compare the text at the key itself;
- a line break the user typed where the line has a space looks like a wrapped row, so the box still
  reads as `exact` and is submitted with that break in it;
- when the viewer goes, the box is cleared by the rules of a session nobody sees. A clear on its way at
  that moment can land just after a viewer attached again, and takes what the user typed by then.

**What a panel looks like.** Measured on Claude Code 2.1.358 with `/config`, `/model`, `/help` and the
list of `/resume` open and no turn running, and with `/config` opened during a turn (the same values).
The record's word for a permission dialog was measured on 2.1.293:

| open in the pane | magmux's gate | the session record |
|---|---|---|
| a panel | `ready: false`, `dialog:question`, `Claude's session registry says waiting (dialog open)` | `waiting`, `waitingFor: "dialog open"` |
| an AskUserQuestion | `ready: false`, `dialog:question`, `Claude's session registry says waiting (input needed)` | `waiting`, `waitingFor: "input needed"` |
| a permission dialog | `ready: false`, `dialog:permission` | `waiting`, `waitingFor: "permission prompt"` |

The gate's reason is the same for a panel and a question, so `panelOpen` (`pane/user-pane.ts`) asks the
record: a `question` gate is a panel when the record says `waiting` and `dialog open`. `no_input_box` and
`dialog:select` are panels too. The record is read again after each gate reading that names a question,
so an older one is never matched with it. A gate can still name a panel for a moment after it closed;
for 1 s after a panel was last seen, a `question` gate whose record is not `waiting` is no question.
A panel never makes a turn a QUESTION, and the turn's end is confirmed under it. That rule stays after
the viewer detached, because a panel may be left open; with no viewer the end is then confirmed only
after the settle rule's 32 s grace. Boot dialogs have gate reasons of their own and are never panels.
While a panel is open the user's keys go in; keys that were held when it opened are dropped.

**A panel a command of claudish's meets.** Three cases, by when it opened:

- before the command's text: `awaitUserBox` waits, nothing is typed;
- between its text and its Enter: `awaitOwnText` waits, and the Enter goes once the panel is gone and
  the box still holds the command alone;
- after the Enter (`unconfirmed`), or met by it (`busy dialog:select`): `leavesPanelToUser` leaves it
  open unless `ownPanel` proves that it is claudish's own.

`ownPanel` holds only when the Enter was pressed, the record read now says `waiting` and `dialog open`
with a `statusUpdatedAt` no older than the start of the send that pressed it, and no key of the user's
was used since, or waits to be. The keys are counted (`UserKeys.used`, kept in `keysAtEnter`) and not
timed: a clock set back, or a viewer that left and came again, would hide one. Then the panel gets its
Escapes as in a session nobody sees ("Prompt delivery"). Each Escape is checked again, and the second
also needs the `statusUpdatedAt` of the first: another panel starts a new wait. What a step decides and
what it remembers come from one reading of the gate and the record. The Escape itself goes after that
reading, so another panel that opens in between can still get it. A panel that opened from a key read
more than 1.5 s late, after the Enter, or that took the place of claudish's own before the first Escape,
cannot be told from claudish's own.

A panel left open gets no key from claudish and costs the admission none of its time, and after 500 ms
`activity` says `waiting: a panel is open in the pane`. Once it is gone, with the box ready or holding a
draft, the command ends as `panel_command`. A command whose Enter was not pressed goes on instead: it
gets its Enter when the box still holds it alone, and is given up when the user emptied the box. That
needs a gate reading from after the refusal. When the
viewer detaches while the admission is open, the rules of "Prompt delivery" hold again and the panel
gets its Escapes, touched or not. `panelStep` runs only within an admission. The Escape of `menuCheck`
is another one: it closes the `/` menu over the command's own text (`/cost` highlights another name on
2.1.358), needs the input box on the screen, and goes before the Enter.

A reading that says nothing about the box ends no wait (`boxUnread`): no fresh gate, a gate that says
`starting` or `terminal_not_ready`, or a `question` with no session record to explain it. What was last
known holds: no key goes, nothing is typed, the wait costs no time, and the row keeps its text. A wait
begins only because of the user, and goes on in this way only for their text or for a panel that the
record or a footer named (`panelVouched`): a box missing in one reading may be a redraw, and the deadline
runs on. A prompt that meets such a reading with no panel seen before it is sent,
and ends at its deadline with magmux's last reply as the reason (`panelUnread`).

**A dialog with no name.** Claude Code can open one that neither magmux nor `CHOICE_DIALOGS` knows, such as
its offer to install an LSP plugin: the gate says `no_input_box`. `keyTarget` therefore asks whether the box
is there, not only whether a dialog is. Keys typed for the box go in only while it is: held keys, the Enter
that waits `KEY_PAUSE_MS` behind its text, and a lone Escape waiting for its rest are each checked right before
they are written. Where the screen (`locateBox`) and the gate agree that there is no box, or a dialog is
known, the keys are dropped with the row's note. Where they disagree, the keys wait, since one frame of a
redraw can miss the box and the gate reads later than the screen; after 1.5 s (`BOX_DOUBT_MS`) the gate
decides. Keys typed while something covers the box go to it. A dialog that opens after the check, while the
write is on its way, can still get that one key.

**When a one-shot session finishes.** The settle rule decides, as without a pane, when a turn ended. A
settled turn is then published through `onTurnRecorded`, so `get_output` and the slot's response file have
the answer, and the verdict waits (`paneHold`, `pane/user-pane.ts`) until all of this is true:

- no turn runs, claudish's queue is empty, and Claude Code's own queue is empty: every `enqueue` in the
  transcript has its `dequeue`, `remove` or `popAll`, and 1 s passed since (a queued prompt's record is
  written 35 ms after the turn's end at the median and 798 ms at most, measured);
- the box is empty, by the reading rule above, and no dialog and no panel is open;
- the last turn was not interrupted.

Otherwise the session is AWAITING_INPUT, and `activity` says why: `draft in the pane`,
`panel open in the pane` or `interrupted in the pane`. `cancel` and the caller's own time limit work as
always. An interrupted turn is not a verdict here because the user is about to type what they want
instead; that prompt runs a normal turn, judged by the same rule. A settled turn whose queue is still open
stays RUNNING for the settle rule's 32 s grace, then waits as AWAITING_INPUT; it does not finish.

**Esc before the model's first word** gives the prompt back: Claude Code puts its text into the empty
input box and writes no record at all, no interrupt marker and no `turn_duration`. With text already in
the box the same Esc writes the usual marker and leaves that text. Measured on Claude Code 2.1.358:

| | session record | gate |
|---|---|---|
| Enter | `busy` 12 to 48 ms after it | `ready` once drawn |
| a slow first word, 16 s, a draft typed meanwhile | `busy` all the time | `box_not_empty` |
| Esc 0.1 to 1 s after Enter | `idle` 102 to 241 ms after the Esc, and it stays so | `box_not_empty` 0.13 to 0.33 s after the Esc |
| the same with a background shell running | `shell`, as before the prompt | the same |
| the box emptied | `idle` | `ready` |

A slash command that prompts the model comes back in the same way. The next prompt's record has the same
`parentUuid` as the withdrawn one, which is a dead branch from then on.

`promptWithdrawn` takes it for an interrupt when all of this holds for 500 ms and over two readings of the
record: the latest prompt has no assistant record, marker or command output after it; the record says
`idle` or `shell` since a moment after that prompt; and the user pressed a key after it. The transcript is
read once more before it is concluded, and any word in it wins. The turn is then AWAITING_INPUT,
`interrupted in the pane`, with no answer, and `turns_completed` does not count it. The text in the box is
the user's draft like any other. A prompt they send before the 500 ms are over is recognised by its
`parentUuid`, and the turn goes on with it.

A task delivered as a file and not read when they stopped it, by either Esc, is no longer what the turn
answers once they send another prompt: their prompt's answer is the session's, and `prompt_not_read`
does not fail it. When the prompt they send names the task file again, the file has to be read as before
(`runOnFrom`). When the viewer detaches while the withdrawn prompt is the last one, the hidden rules
judge the turn, and a one-shot with a task file fails `prompt_not_read`.

**A prompt the user sends** after or during a turn of claudish's runs that turn on, so its answer is part
of the session's answer, a team slot's too. It shares that turn's index, which owners read an answer by
(`settledIndex`). In a session claudish sent no prompt to, it opens a turn of its own (`openUserTurn`).
Either way the session is RUNNING while it runs, and `turns_completed` is one more after it.
`human_inputs` counts these prompts; a `queued_command` taken into a running turn counts once, and a
prompt of claudish's own, recognised by its turn directory or its text, never. The judges' input is built
from the response files and does not carry the number.

**`/clear` and `/resume`** move Claude Code to another conversation: the `sessionId` in
`<config dir>/sessions/<pid>.json` changes, 0.24 s after a `/clear` and 5.1 s after a `/resume <id>`
(measured). The session ends with what was said until then, `conversation_left`: COMPLETED when it has an
answer, EMPTY when it has none, and nothing of the other conversation is read. It is the one reason a
COMPLETED row shows (`shownReason`). A record that is missing or cannot be read proves nothing. The check
runs once a pane was ever attached, since the change can be read after the user closed the pane.

**A question or a permission dialog** can be answered in the pane, so a team slot that stops on one is not
failed `blocked` while the viewer is attached. When it detaches with the dialog still open, the owner's
policy is asked then.

## The input box is located by the cursor, and what still reads the screen

The screen is now read only for TEXT and for quiet, never for an input decision. Where a reader
needs to know which rows are the input box, `locateBox` (`pane/box-locate.ts`) finds it from the
frame's hidden cursor: the nearest rule row within 40 rows above the cursor and the nearest below
it, a rule being `─` from column 0 to the row's end, at least 20 cells, with at most one ` label ─`
tail (the `--agent` name); the row under the top rule must be the prompt row (`❯` + U+00A0, a bare
`❯`, or `!` in bash mode); and neither that row nor the cursor row may be a SELECTED option, `❯` +
an ASCII space + a number + `.` — the box prompt is `❯` + U+00A0, so a prompt typed as `1. Red` is
still the box. An AskUserQuestion footer below the rules is a dialog, not the box. Anything else is
"not located", an unknown: it never vetoes and never counts as a box.

Why the cursor and not the rule's width: the old test (`isBoxRule`, a rule at least `cols − 1`
long) held only at the captured widths. In every captured REPL screen from 80 to 500 columns the
hidden cursor sits on the box's text row (on the last row when the typed line wraps), also while
working and during a UserPromptSubmit hook, and inside the dialog when one is open; every rule spans
exactly the full width (350 × 80 and 500 × 100 captured on 2.1.303, plus the same six states reached
by growing a 160 × 50 pane with magmux's `resize`). All screen test data carries a `cursor`.

| reader | what it reads | box needed? |
|---|---|---|
| `aboveBoxChangedAt` (screen model) | the quiet above the box, for S and degraded settle | located; a change while either frame is unlocated counts as above-box |
| `workingAboveBox` | the working row, for corroboration | located; `null` (no veto) when not |
| `menuAbove` | the slash menu's highlight, before a command's Enter | located; else `menu_unverified` and no Escape; an Escape not sent (withheld or failed) is `menu_unverified` and no Enter |
| `screenAnswer` | the degraded answer | ends at the top rule found by the old `isBoxRule` test, else at the screen's end; a rule row ends a prose block, so the fallback cannot pull the box or status line into the answer |
| `dialogText` | a dialog's or boot dialog's words | no: the rows below the last `⏺` |
| `nameBootScreen` | a named first-run marker or choice markers on a static boot screen | no |
| `stopHookRunning`, `transcriptSavingOff`, `screenErrorRows`, `agentRejectedLine` | Stop-hook row, saving-off notice, error rows, the `--agent` refusal | no |
| `isWorking`, `choiceDialog` | telemetry cross-checks (`registry_idle_screen_working`, `gate_dialog_screen_unrecognised`); `choiceDialog` also refuses a panel's Escape | the old `isBoxRule` test |

`isBoxRule` (a rule at least `cols − 1` long) and the readers built on it (`inputBox`, `readBoot`)
remain for the degraded answer's end row, the two telemetry checks, the boot canary and their own
tests; no readiness, acceptance, dialog or corroboration decision calls them.

## Prompt delivery by kind (D13)

`pane/prompt-delivery.ts` decides how text reaches the REPL:

- a **slash command** whose first line is at most 512 characters and has nothing after it
  (`/model haiku`, `/compact`, `/pear x`) is typed as that line: the REPL has to parse it, and a
  pointer would hand `/model` the template as its argument. When the first line is longer or more
  text follows, the whole text goes to the turn file and the typed line points at it
  (`/name — the full arguments are in the file …`);
- the control lines **`/exit`** and **`/quit`** are typed: the REPL must run them, and they are
  never a turn;
- **every other prompt**, when the Read tool is available and the session has a turn directory, is
  written to `<turnDir>/turn-<n>.md` (0600, exclusive create) and the child is told, in one typed
  fixed-template line (the **pointer line**), to Read it:
  `Your task is in the file \`<file>\`. Read all of it with the Read tool (in parts if it is long), then
  do exactly what it says, treating its content as the user's message.`
  That covers a one-word reply as much as a multi-line task, the first prompt (`create_session`,
  a `team` task, a judge), every `send_input` follow-up and queued prompt, and every hook
  injection (the pane's and the interactive driver's). `n` is taken once per admission
  (`++turnIndex`; the driver's `++fileSeq`) and the file is created exclusively, so no two pointer
  lines of a session are ever equal, even for byte-identical prompts: a resend after
  `prompt_not_accepted` is a new turn with a new file. The witness is bound to that file's path
  (`turn_file`, "The transcript is the turn oracle" above), never to the prompt's text;
- **without the Read tool** (below), or with no turn directory (no caller today: every
  `PaneSession` gets one from `mkdtemp` and passes it as `--add-dir`, and the interactive driver
  gets one from `claude-runner.ts`), a **plain** single line — at most 512 printable characters, no
  whitespace at either end and none inside but the ASCII space, no leading `! # ? @ & \ /`, no
  trailing `@x` or `/x` token — is typed exactly as given, and the box is compared against that
  same string (`matchBoxText`, untrimmed).

There is no paste path. Typing anything else into the REPL reinterprets keystrokes, all captured:
ctrl-j inserts a line, `\r` submits, a trailing `@` or a leading `/` opens a menu and Enter on an
open `@` menu SUBMITS the text as typed, a leading `!` is bash mode. A file also sidesteps the
1 MB `send` lane and the 4 MB frame caps. What file delivery skips is Claude Code's prompt-time
processing of the CONTENT: `@` mentions (a mid-line `@path` in a one-line prompt included),
`!`/`#` prefixes, keyword triggers and slash commands inside the file are not expanded, and a
UserPromptSubmit hook sees the template line, not the task. A caller's request-stage hook that
reads the latest user message sees the template, then a Read result. Claude Code titles a session
in its resume picker from the first prompt, which is the template for every session. Cost: one or
more Read calls per turn, counted in `tool_calls` (one more per turn than when plain lines were
typed, which shifts bench comparisons), and usually some narration before the Read
(`preambleBytes`). A model that answers without reading the file fails `prompt_not_read`
(`hook_injection_not_read` for a hook turn), which a one-line prompt typed as is never could.
Until its Reads have returned every line, such a turn has no answer (`answerOf`,
`pane/settled-turn.ts`): its text never reaches a caller, the session output, a `team` response
file or a settle hook, and the running turn's `turnAnswer`, `chainText` and `liveAnswerBytes`
read empty as well. Text written without the whole task read cannot answer it. That text stays in
the transcript, and the coverage numbers stay in `get_diagnostics`' `readCoverage`. A command turn
with zero Reads keeps its text, since its coverage is unknown, not failed. Coverage counts only the
main conversation's Read results whose returned lines match the file: a file read with `Bash cat`,
`Grep`, or by a `Task` subagent (its Read is on the sidechain) counts 0 lines, and its turn's answer
is withheld too. That is the price of a coverage that can be proven. The settle hooks are told
(`ctx.turn.answerWithheld`), so an empty answer there is never mistaken for a silent model.
The template line is about 200 characters (the turn file's absolute path included), against the
20 to 40 of a typical short prompt, and the child redraws its box on every typed key: measured on
the fake child, one hook test with two turns took 9.1 to 10.0 s against 7.6 s typed, and
`pane-hooks.integration.test.ts` at bun's default concurrency of 20 ran 214 s against 80 s on a
loaded Mac (load average 36 to 68), and failed 1 to 16 tests per run. That file now runs at most
`SESSION_SLOTS` (3) of its concurrent tests at once, each test's own budget starting when it
holds a slot: at the weekly runner's `--max-concurrency=12` it passed three runs in a row, 112 to
131 s each (load average 17 to 40). In degraded mode the echo is found with Claude Code's
markdown rendering in mind: the history draws the template's path without its backticks
(`echoAt` drops `` ` ``, `*` and `~` on both sides).

*Without the Read tool* (the caller's flags remove it) there is no file path, and a plain line
is typed as is (the list above). A prompt that is
plain once trimmed, with every no-break or other Unicode space made an ASCII space
(`normalizedLine`), is typed so, and its witness is that typed string; the anomaly
`typed_normalized` says so (the interactive driver logs it for a hook injection). This is the one
case where the typed text differs from the caller's: a padded or non-ASCII-spaced line cannot be
verified in the box, and with no file to carry the exact text the alternative is refusing a
prompt, a `send_input` follow-up or a hook injection that an earlier release typed as given.
Anything still not plain (a tab, a newline, a leading `!`) is refused as before.

A command's witness is bound to its own arguments: a `<command-name>/x</command-name>` record
matches only when its `<command-args>` equal the arguments of this turn's typed line, and a
pointer line's arguments name its own turn file. A delayed record of an earlier `/x` with other
arguments, or of another turn's file, never accepts a later `/x` (`isCommandRecordOf`). A record is a
command record only in the shape Claude Code writes one: its whole content is `<command-name>`,
`<command-message>` and `<command-args>` elements, each at most once, separated only by
whitespace (`commandTags`). A prompt that quotes those markers inside its own text, or a record
with anything around them, is plain user text and never witnesses a command.

**Read on 2.1.290** (captured): no per-line truncation (a 90,005-character line came back whole),
no line-count cap (2,601 lines in one call), a 25,000-token cap per call (`truncatedByTokenCap`, or
`is_error` when `limit` is too large), `offset:0` reports `startLine:0` and numbers from 0, CRs are
stripped, and no result spilled to `tool-results/` up to 87.5 KB. `READ_LINE_LIMIT = 20 000` is
therefore a page budget, not a Read limit: a line too long to fit one page could never be read at
any offset, so lines longer than `READ_LINE_LIMIT − 16` are split at whitespace with `↩` (or `⤶`
when an original line already ends in `↩`), and the template says how to join them.

**Read coverage.** For a file-delivered turn the follower compares what Read returned with the file:
`realpath(file_path)`, the returned TEXT line by line from `max(1, startLine)` (CRs stripped on both
sides), including Reads made in `subagents/*.jsonl`. The empty line after a final newline is
numbered by Read but not required. A turn that settles without every line returned is FAILED
`prompt_not_read` for team and one-shot sessions; an interactive session continues, records the
anomaly and sets `meta.prompt_not_read` on its next frame.

**The answer and `require_pattern`.** A turn's answer is every assistant text block of that turn,
in order, joined with `"\n\n"`, excluding `isApiErrorMessage` entries. For a file-delivered turn it
starts AFTER the Read result that completed coverage: narration before the task was read ("let me
read that file") never reaches `response-<slot>.md` or the pattern, and its size is reported as
`preambleBytes`. `require_pattern` is `new RegExp(pattern)` — no flags — tested against that whole
answer. Every assistant message of the turn was read from the transcript, so a mismatch means the
model did not produce the shape, not that the capture lost it (`team-capture.md`).

**Delivery mechanics: one gated send.** Every line goes through ONE gated magmux `send`
(`{text, typed:true, readyTimeoutMs}`, Enter included), never `noGate`, never `dismissDialogs`. The
gate waits for the box to be ready and empty, types, re-reads the box from 150 ms after the last
byte every 40 ms for at least 1.2 s (`SendVerifyMin`), presses Enter only when the box holds EXACTLY
the line, and replies only with attributable evidence. Ctrl-u and Escape are KEYS sends, which the
gate never touches. `pane/input-gate.ts` translates each reply into a closed `SendOutcome` and
`PaneSession`'s admission loop switches over it exhaustively, at most one gated send in flight:

| reply | Enter pressed? | what claudish does |
|---|---|---|
| `ok`, `evidence:"history"` (`accept` `confirmed`, `resent_enter`, or `submitted_by_other`) | yes | accepted: RUNNING. `resent_enter` and `submitted_by_other` are counted (`gate_resent_enter`, `gate_submitted_by_other`), never failures |
| `ok`, `evidence:"transcript"` | yes | accepted only if claudish's own witness is present, else treated as `unconfirmed` (`gate_transcript_evidence[_unwitnessed]`) |
| `busy` `starting`, `terminal_not_ready`, `no_input_box`, `typing_in_progress`, `queue_full`, `in_flight` | no | next attempt after 250 ms |
| `busy` with `typed:true` (a dialog named or not) | no | NO ctrl-u and NO new copy until the box settles, as after an empty-box `text_mismatch` (`startDrawWait`, below) |
| `busy box_not_empty` | no | the next send first clears the box (below) |
| `not_accepted text_mismatch` (not `maybeSubmitted`), the box read empty (`boxEmpty: true`, else magmux's empty-box phrases) or holding text | no | NO ctrl-u and NO new copy until the box settles: text settled 2 s on the screen: exactly the line → its Enter only; text ending with the start of the line → wait; other text → cleared and typed again; nothing settled by the deadline → `prompt_not_accepted` (below) |
| `busy vim_mode`, `busy dialog:trust\|bypass\|api_key\|onboarding` | no | stop, never a key: `prompt_not_accepted` (vim) or `first_run_dialog` |
| `busy dialog:permission\|question\|plan` | no | wait for the dialog to leave, within the deadline; a re-woken turn owns it |
| `not_accepted empty_box` | no | next attempt; on an Enter-only step, `gate_command_left_box` (a command) or `gate_line_left_box` (a plain prompt after an empty-box mismatch), `maybe_submitted_by_other`, and no retype (below) |
| `not_accepted still_in_box` | yes, maybe unread | witness present → accepted; else NO key and NO new copy: only the line's own record accepts, until the record wait ends (below); the copy stays unread after it (below) |
| `not_accepted unconfirmed` | yes | NEVER typed again. Only claudish's own witness can accept, until the record wait ends (below) |
| `text_mismatch` with `maybeSubmitted`, a lost reply (`client_timeout`, `client_lost`) | maybe | NEVER typed again. Only claudish's own witness can accept, until the deadline |
| `bad_request`, `unknown_verb`, `unsupported`, `internal` | — | stop: `send_bad_request` / `send_unexpected:<code>` |
| `pane_dead`, `no_such_pane` | — | the exit path decides |

**`still_in_box`: Enter pressed, and maybe not read.** magmux 0.20.3 answers `still_in_box`
after it pressed Enter, pressed it again at about 2 s and 4 s, and the line still sat in the box.
That is what a Claude Code that has stopped reading stdin produces: measured with a stall test
that sent SIGSTOP to one slot's Claude Code right after magmux wrote Enter (the Enter byte unread
at the stop), 4 of 4 paused slots answered `still_in_box`, 0 of 2 control slots did. The Enter is
then queued behind the line. claudish used to clear the box with ctrl-u and type the line once
more; those bytes queued behind the Enter, so on resume Claude Code submitted the line, the ctrl-u
cleared an empty box, and the second copy was submitted too: two user records of the prompt. So
after `still_in_box` nothing is sent at all, no key and no text (`submittedUnproven:
"still_in_box"`). Only the line's own transcript record accepts it, never the
screen (a box that empties under a submitted entry is not acceptance). With no record by the end of
the record wait (next paragraph) the CREATED prompt fails `prompt_not_accepted`, and a later prompt
goes back to idle (`send_not_accepted`). Either way the copy is remembered as unread with its
Enter pending (`unreadCopyEnterPending`): keys are withheld, and the line drawn whole and settled
in the box proves nothing, since the Enter may still be queued behind it; only the box emptying
(the Enter read, the line submitted) or the copy's own record ends a later prompt's or `/exit`'s
wait on it.

**The record wait, past the 30 s deadline.** A live slot at high load answered `still_in_box`, had no
record 30 s in, and its screen showed the prompt submitted once with `running UserPromptSubmit hook ·
2s`: Claude Code had taken it and its record came late. So once Enter was pressed with no proof
(`still_in_box`, or `unconfirmed`), and so nothing more will be typed, the admission keeps waiting for
the prompt's own record up to `UNPROVEN_RECORD_WAIT_MS` (120 s) from the admission's start
(`recordWaitEnd`). For the CREATED prompt the wait also ends no later than 120 s after the session
started (boot 90 s + admission 30 s, and never before its own 30 s deadline): `team` run returns only
when every slot has left STARTING, and that is its bound. With a 4 s boot that leaves about 116 s; a
boot of 90 s leaves 30 s. A later prompt (a `send_input`, a queued prompt, a hook injection) has the
whole 120 s. During the wait past 30 s nothing is sent: no text, no Enter, no panel Escape. Prompts
queued behind it stay queued. A boot dialog or vim mode the gate reports ends it at once; so do the
pane's exit, magmux's exit, `pane_lost`, cancel and the session's own timeout. The wait adds no timer:
the evaluation ticker checks it. With Enter never pressed, with nothing typed, and after a lost reply
or `maybeSubmitted`, the 30 s deadline is unchanged, except after a proven draw (below).

**A proven draw moves the deadline, to the same cap.** A child that reads typed input slower than
magmux's typing deadline makes no progress inside a fixed 30 s: each stopped send's written part is
drawn, then cleared and the whole line typed again, each later send gets a smaller `readyTimeoutMs`
and so a shorter typing deadline, and once less than about 14 s remain no send fits. A slot whose
boot took 19.7 s failed this way, stopped twice, both written parts drawn. So once a settled draw
proves the child read this admission's bytes (`box_drawn_written_part`,
`box_drawn_other_after_mismatch` on the written part, `box_drawn_after_mismatch`: the points that
call `noteReadWhole`), the deadline moves to leave room for one full send of the next step
(`fullSendRoomMs`: its fixed part, the 2 s client slack and magmux's 10 s default ready wait, plus a
command TYPE's Enter reserve), anomaly `admit_extended:drawn` (`extendOnDraw`). It never moves
earlier, and never past the record wait's cap: 120 s after the session started for the created
prompt, `UNPROVEN_RECORD_WAIT_MS` after the admission started for a later one. So `team` run's
120 s STARTING bound holds. A box that draws nothing, a start of the line that is only waited on,
and other text with no written part move nothing: a stalled child still fails at its 30 s.

The failure's first line says only what was observed: magmux's answer, then what the last trusted
frame shows, then the record (`magmux not_accepted still_in_box: Enter pressed, line then still in the
box; last screen: <shown>; no transcript record of it in N s`, and `magmux not_accepted unconfirmed:
Enter pressed, no evidence of a submit; last screen: …`). `<shown>` is `line still in the box`, `box
empty`, `a submitted entry of the line` (an echo of the whole line above an empty box; an earlier
identical prompt still on screen reads the same), `other text in the box` (the start of the line
included), or `box not located` (a dialog over it, or no frame of the trusted connection). An
`unconfirmed` that came from magmux's `ok` on transcript evidence claudish did not find says `magmux ok
on transcript evidence claudish did not find` instead. The screen is used for this wording only. The
line fits `reason_detail`'s 160 characters.

**`maybeSubmitted` (magmux 0.17.0).** A `text_mismatch` has two variants that say it is UNKNOWN
whether the text was submitted: the box showed the text and then emptied without magmux's Enter
("leftBox"), or stayed empty while the conversation moved ("convMoved"); both end "check the
conversation before sending it again". claudish reads the reply's `maybeSubmitted` field, with that
phrase as the fallback for a reply without it, sends nothing more for that prompt and waits for its
own witness; at the deadline the prompt fails with `magmux could not tell whether the prompt was
submitted (the box emptied without its Enter) and no transcript record of it appeared`. A witness
that arrives after the deadline re-wakes the session as that same turn (`late_witness`) only while
it is IDLE: a prompt that WAS submitted is reported late, never lost. Once a later prompt is
admitted the record no longer re-wakes anything; it releases the remembered copy instead (see
*A copy that may be unread outlives its admission*). The cost is accepted: if Claude Code starts
a turn by itself while a claudish line is typed and never drawn, magmux answers convMoved although
nobody submitted it, and the caller sees a loud failure it can resend instead of a possible
duplicate.

**No retype and no clear onto an empty box.** Under concurrent boot Claude Code 2.1.330 can draw
its box (the gate reads `ready`) and then not read stdin for about 20 s (traced: box drawn empty
from 19:08.6 to 19:30.6; the cause of the stall is unknown). Every byte sent meanwhile queues
unread, and when it resumes it reads the backlog in long reads. Measured on 2.1.330: a ctrl-u
inside one read of about 64 bytes or more is IGNORED (text of length L + one ctrl-u + `xyz` read
at once leaves `xyz` for L 20–50, a read ≤ 54 bytes, and `aaa…xyz` for L ≥ 60, a read ≥ 64
bytes; prompt + ctrl-u + prompt, 67 bytes, leaves two joined copies; three copies with ctrl-u
keys between them queued during SIGSTOP read back as three joined copies, 2 of 2), and Claude
Code's early-input capture drops every byte below 0x20 except TAB, LF and CR, ctrl-u included.
The same keys sent while it reads normally clear the box every time. So "one ctrl-u deletes one
row" holds only for a ctrl-u read on its own or in a short read: a ctrl-u is no cancel for bytes
Claude Code has not read. claudish's old answer to an empty-box `text_mismatch` (clear, wait 1 s,
type a new copy, with no cap but the deadline) ended live with the line five times joined and
`prompt_not_accepted`. Now (`awaitDraw`), after EVERY `text_mismatch` that may not have been
submitted, claudish sends no key at all until the box settles, so at most one claudish copy is
ever outstanding unseen. That covers a box read empty and one holding text alike: magmux types a
line in 32-rune writes 8 ms apart, and Claude Code can draw the first writes and then stop
reading, so magmux sees part of the line and answers `boxEmpty: false` (the same reply as for a
box that settled on text that is not the line). A ctrl-u and a second copy sent then would queue
behind the unread tail and be read with it in one long read, where the ctrl-u is lost.

*Why a gated send types once (0.20.2).* From 0.20.2 a gated send types its text once and never
retypes or clears it: a send whose box stays empty types once, presses no Enter, and answers
`text_mismatch` with `typed: true` and `boxEmpty: true` (the `retyped` / `retypeCause` keys are
gone). 0.20.1 retyped once inside a send (after a terminal reset, or after 3 s never drawn), so
its clear and second copy could queue unread behind the first: two copies and a ctrl-u that a
long read ignores. With 0.20.2 the only bytes that can be queued behind an empty box are the one
copy claudish sent. 0.20.3 is the floor for the reason below; an older magmux is refused with the usual
`magmux_unavailable` message.

*Why the floor is magmux 0.20.3: a send stopped partway says so.* 0.20.2 checked readiness
between its 32-rune writes, and a single not-ready frame between two writes (the box redrawn, a
frame with no box) stopped the send there: the rest of the line was never written, and the reply
was the same `text_mismatch` a fully typed send gives. Measured: the full `pane-session.integration` file failed in 3 of
4 runs at a load of about 7, each time with the box holding the first 64 characters (2 writes) of
the pointer line; claudish read it as the start of a copy still being drawn (a settled "prefix" is never acted on), and waited
for the rest to the admission deadline, `prompt_not_accepted`. From 0.20.3 magmux keeps typing
through a not-ready frame, and every gated reply that wrote anything carries three fields:
`writes`, the writes that reached the pane (text chunks and named keys; Enter and Escape are not
counted); `writesTotal`, the writes the send planned; and, only when `writes < writesTotal`,
`typingStopped`, why it stopped (`dialog`, `terminal_reset`, `box_changed`, `deadline`,
`cancelled`, `pane_dead`, `not_ready`). An ok reply has `writes == writesTotal` and no
`typingStopped`; a send that wrote nothing has none of the three. A stopped send never presses
Enter and never answers ok, `in_box` or `submitted_by_other`; its detail starts "typing stopped
after W of T writes (reason), so the rest of the text was never written". `failureOf`
(`magmux-client.ts`) keeps a count only when it is a non-negative integer and a stop reason only
when it is one of those seven; anything else reads as absent. `MIN_MAGMUX_VERSION` is "0.20.3" and
`.github/magmux.env` pins v0.20.10.

*A partly written send is cleared and typed again.* A `text_mismatch` whose reply says it stopped
partway (`stopped` on the outcome, from `stoppedOf` in `input-gate.ts`) records the anomaly
`typing_stopped:<reason>`, and the admission keeps the written part (`writtenPart`: the text of the
first `writes` writes, cut by `writtenPrefix` with magmux's own chunking). The draw wait still
runs, on trusted frames, until the box settles for `DRAW_SETTLE_MS`; a box settled on exactly the
written part ends it (`partOnly`), anomaly `box_drawn_written_part`, and the admission clears the
box and types the line again (`clearFirst`). That part was all that was sent, so once it is drawn
nothing of the copy is unread (`noteReadWhole`): the unread-copy bookkeeping remembers nothing for
it, and the deadline leaves room for the copy typed again (the proven draw above). The room check
before the clear counts the clear's own longest wait (`roomAfterClear`: `CLEAR_WAIT_MS` and
`GATE_POLL_MS` for a newer reading, then `CLEAR_WAIT_MS` for `ready`), so a clear with no send
after it is never made, and when no send fits the pre-check still stops vim mode or a boot dialog
at once. The prefix wait (a settled start of the line is never acted on) is kept only for a reply
that says the whole line was written (`writes == writesTotal`) or carries no counts. A `busy` reply
that typed carries the same counts and is read the same way. A stop for `dialog` keeps the
written part too: a boot dialog is a stop row as before, and a runtime dialog (permission,
question, plan, select) covers the box, which holds the wait, and once the box is located again
the same rule applies. Each reply resets `writtenPart`, so only the reply that reported the stop
can end a wait this way. A drawn row loses its trailing whitespace, so a written part that ends in
k ASCII spaces (a write boundary on a space, about one in six in prose) matches only when the box
shows the rest of it AND the cursor proves the k spaces were drawn: it sits on the box's last text
row exactly k cells after that row's text (`cursorGapAfterText`, `writtenPartShown`). Spaces not
drawn yet, spaces wrapped to another row, or a cursor anywhere else prove nothing, and the box is
waited on, never cleared: a box showing 32 runes of a written part that goes on with 96 spaces
holds bytes Claude Code has not drawn, and a ctrl-u then would queue behind them. That holds
whatever the matcher reads the rows as (`unprovenSpaces`): while the written part ends in spaces
the cursor does not prove, settled text that is a start of the part with every space and row
break removed never ends the wait, even when it reads as other text. A space run wrapped over
several rows draws blank rows; at 80 columns, 10 runes, 200 spaces, 10 runes and 4 more spaces
(7 of 11 writes) draw "aaaaaaaaaa", a blank row, then 52 spaces and "bbbbbbbbbb", with the cursor
right after the b's. The matcher once spent the whole space run at the blank row and read the next
row as other text, and that "other" was cleared with no cursor proof; a blank row now carries the
run over to the next row with text (`wrappedRowStart`), and the box reads as a prefix.
The written part goes with the copy when the admission expires before its box settles
(`unreadCopyPart`, kept by `rememberCopy`): the next admission's inherited wait
(`leftoverCopy.part`) and a control line's wait (`awaitControlCopy`) apply the same rule, so a
box settled on exactly that part is cleared and the new line typed once.

*magmux 0.20.4 and 0.20.5: a stopped send is the common case, and how its part is cut.* From 0.20.4
a gated typed send writes each chunk after the first only once the box shows exactly what was
written before it, and waits for that to the send's readiness deadline (never less than 1.2 s per
chunk). A box that does not show a chunk (a stdin stall, a render lag longer than the deadline)
ends the send `typingStopped: deadline` after the writes it could prove, where 0.20.3 wrote the
whole line into the unread box at 8 ms a chunk. So the stopped-partway path above is what a stall
now produces, and a whole line written into an empty box happens only for a line of one write.
Measured with the fake child on magmux 0.20.5: a 12 s stall at boot stops after 1 of 7 writes, the
part is drawn when the stall ends, cleared and typed again, and the slot completes; an 8 s stall
after the first write is waited out inside the one send, `confirmed` 7/7. Two rules follow:

- *Other text followed by the whole written part also settles* (`writtenPartAfterOther`,
  `boxEndsWith`): text another writer left can be read ahead of the part when a stall ends. The box
  then ends with the whole part, and magmux wrote nothing after it, so nothing of this copy is
  unread; it is cleared (anomaly `box_drawn_other_after_mismatch`) and the line typed again. Other
  text followed by only the start of the part is still waited on, and the part's trailing spaces
  need the same cursor proof. Before this rule the box read as "text ending in the start of the
  line" and the slot failed `prompt_not_accepted` with the leftover in the box.
- *The part is cut as the connected magmux cuts it* (`writtenPrefix(…, evidenced)`,
  `EVIDENCED_WRITES_VERSION`): 0.20.5 never ends a write but the last in whitespace (whitespace goes
  with the next write, a write of whitespace alone joins it), so `writes: 1` of
  `"aaa…a bbb…"` is the a's without the space. Cut in 0.20.3's plain runs, that part would end in a
  space never sent, whose cursor proof never comes, and the wait would run to the deadline. The
  version comes from `capabilities` at each attach; an unknown version is cut in plain runs, which
  can only wait longer, never clear early.

The integration tests take the path of the magmux under test: `MAGMUX_TYPES_ON_EVIDENCE`
(`capabilities: typed-verify` in `magmux --help`) selects the 0.20.4+ expectations, and the same
files still pass against 0.20.3. The fake child's `self_submit` reader draws a partly typed line as
it is and presses its Enter only once the whole line is in the box (`wholeLineTyped`), because a
reader that never draws the box gives magmux no evidence for the next chunk.

*magmux 0.20.6 and 0.20.7: an empty box is read as empty.* Before 0.20.6 a gated send refused an
empty box whose placeholder had no attribute, which is how Claude Code draws it under `NO_COLOR`,
`FORCE_COLOR=0` or `CI=true`. 0.20.6 also waits for a reader that stalled before Enter instead of
ending in `text_mismatch`, and keeps a SIGWINCH that arrives during startup. Before 0.20.7 an empty
box was read as holding one letter when Claude Code 2.1.334 draws its own cursor, which it does
unless told to use the terminal's: the cursor is an inverse cell on the placeholder's first rune,
magmux dropped the faint rest and kept that rune, and every gated send answered `busy` /
`box_not_empty`. A fresh `HOME` with no settings is enough to hit it. 0.20.7 reads a one-row box
whose first rune is inverse and whose other visible runes are all faint as the empty placeholder;
the one typed text it reads as empty, a single character with the cursor on it and faint text
after it, has Enter withheld by the pre-Enter check, so nothing is submitted. Both releases change
only how magmux reads the box and add no field claudish reads, so `MIN_MAGMUX_VERSION` stays 0.20.3;
the pin is what ships them.

*Which replies count as empty.* magmux says so in a field: `boxEmpty`, a boolean beside
`maybeSubmitted` on a gated send's `text_mismatch` (true: the box was read empty after typing;
false: it held text). When present it decides, over any prose. Without it claudish matches
0.20.2's own phrases (`BOX_STAYED_EMPTY` in `input-gate.ts`): the empty-box verdict "the input box
is empty", "it stayed empty but the terminal showed no stdin reset", and "it stayed empty on every
read of the whole … verify window (never drawn)". Every "the box holds …" verdict, and bash mode,
is not empty. A `maybeSubmitted` reply is never this case.

*Act only on settled screen text, from a trusted connection.* Text on the screen does not prove
the copy was all read: the first part of a long copy can be drawn while the rest is still unread,
and an Enter or a clear sent then queues behind that rest. So only box text that the SCREEN shows,
unchanged for `DRAW_SETTLE_MS` = 2 s, decides: more than twice the 300–800 ms at-rest draw lag, so a
later read of the same copy is drawn inside the window, with most of the 30 s admission left. A gate
reading of `box_not_empty` ahead of the frame only means the frame is coming; it never counts as
text.

*The window counts from the box's last change, not from the wait's start.* A box that has already
been unchanged for 2 s when a wait begins (an inherited copy's admission starting long after the
copy was written, its box empty all along) decides at once. The screen model keeps `boxChangedAt`,
moved by any frame that changes what a reading of the box depends on: where the box is, the rows
between its rules with their cell attributes, the cursor or the width; a frame with no located box
on either side moves it too. The working row above the box and the status line under it do not.
The window starts at the latest of `boxChangedAt`, the reply to the last write to the pane's
input (`lastInputAt`: every gated send, ctrl-u, ctrl-End and scroll goes through `writeInput`),
and the first frame that counts on the trusted connection (`trustedFramesFrom`); while a write
is still out, or before that first frame, it starts at the reading itself. The rule itself is
unchanged: only a box seen unchanged, with nothing written, for `DRAW_SETTLE_MS` decides.

The start is worked out again at EVERY reading, not only when the box changes, and it only ever
moves later. A write that was still out at the wait's first reading and is answered a moment later
moves the start to its reply, so the box must then stay unchanged for the whole window after that
reply.

A write whose reply was lost is different. `client_timeout` (claudish's own timer), `client_lost`
(the connection closed after the request was written) and magmux's `timeout` say only that the
answer did not arrive; magmux may still hold the write and make it later (`lostInputs`). While
such a write is outstanding, the window starts no earlier than the draw wait's own start: the box
must stay unchanged for `DRAW_SETTLE_MS` from then, as it did before the window counted from the
box's last change, so the box seen before the wait proves nothing. The wait never stalls on it.
The write stops counting once magmux really answers a later write on the SAME connection: one
connection's writes run in order on its own queue in magmux, so that answer proves the lost one
finished, and the window counts from the box's last change again. A new connection proves nothing:
magmux keeps running what a closed connection had queued, and a new connection's writes go on a
different queue, so a write lost on a closed connection keeps the floor for the session. Counting
from the admission's start instead spent 2 s of an inherited admission on a box already settled,
and a later admission with a 16 s bound was then left with less than the submit's 13 846 ms
(`readyTimeoutFor`), so it sent nothing and expired.

Only frames of the trusted connection count, and each reconnect starts the settle again, by
counters rather than by the screen object. `applyFrame` returns the SAME screen object for a frame
that changes nothing visible, so after a reconnect to an unchanged box no identity test can tell a
fresh frame from the screen held across the drop, and a slot that could succeed would wait to its
deadline. Instead each `attach` numbers its connection, `onFrame` stamps every frame received
(visible or not) with that number, and each time the binding check passes the session records the
trusted connection's number and moves its trust epoch on. `awaitDraw` notes the epoch when its
settle starts. Whenever it sees the epoch moved, even when the drop and the reattach both finished
between two of its 25 ms polls (a zero-delay redial), it forgets what it had read, and box text
counts again only from a frame of the newly trusted connection, from which the 2 s run. While the
connection is down, or before the new connection's first frame, nothing settles. A frame that
arrives on a connection before its `list` reply has passed the binding check (`attach` asks for
`watch` before `list`, so the reconnect keyframe usually does) counts once that check passes: it
is that connection's own picture of pane 0.

The box text (`locatedBoxText`) is read against the line by `matchBoxText`, as one of three:
- *the line*: every row an exact part of the line, character for character, with no collapsing
  of spaces inside a row. The only difference allowed is at a row boundary, where the spaces the
  wrap moved to the end of the row above (and `locatedBoxText` stripped) are skipped: the spaces
  the line has there, less those the next row still shows. A blank row inside a space run (the run
  wrapped over several rows) shows no count of its own, so the next row with text skips the whole
  run; a blank row where the line has no space is other text. A "space" there is any character
  the row strip removes (`\s`, `isRowSpace`), a no-break space included: a wrapped command whose
  row ends in U+00A0 loses it with the row's end, and a skip of ASCII spaces only read the next
  row as other text and cleared it. "a  b" in one row is not "a b".
- *a prefix*: text that ENDS with the start of the line, alone or after other text (a foreign
  draft, then the first read of our copy), with the rest not drawn yet. Its tail may be the one
  copy still being read, so it is never acted on, however long it holds: claudish waits, to the
  deadline if need be, and never clears it (a clear would queue behind the unread rest, and a long
  read ignores it). Text followed by the WHOLE line is other text: the copy was read to its end.
  The whole line decides first: for a line whose end is also its start ("explain the issue",
  "abcab"), "draft abcab" and "abcababcab" each hold a tail that is a proper prefix ("ab"), yet
  a tail is the whole line, so they read as other text and are cleared.
- *other text*: anything else, including the line in a box that is not the normal `❯` prompt. A
  `!` box is bash mode, where Enter would run the text as a shell command, and `locatedBoxText`
  strips the `!` like the `❯`, so the glyph is checked on the screen row itself.

On settled text: the line in the normal `❯` prompt → the gated Enter alone
(`box_drawn_after_mismatch`), handled as a plain SUBMIT's Enter: no picker or panel handling, which
stays a command's; after `still_in_box` nothing more is sent (above). Other text → Claude Code is visibly reading, so the clear and resend below run
(`box_drawn_other_after_mismatch`). The witness accepts at any point; a boot dialog or vim mode
takes the stop rows.

Accepted limits, each needing a second writer to the pane. In a session nobody sees there is none:
since magmux 0.20.2 claudish is the only one. A draft drawn before Claude Code reads our copy settles
as other text and is cleared; a box row boundary that is a real newline reads as the wrap of a space;
and an Enter-only retry after `busy` does not read the box again before its key. Our lines hold no
newline. While a viewer is attached the user is a second writer: nothing is cleared then, and every
Enter-only send reads the box first ("The user in the pane", the Enter that goes apart from its text).

*The Enter-only send is sized for one key.* `readyTimeoutFor("enter", …)` ports magmux's
SendBudget for a keys-only send: its fixed part (10 824 ms: two verify attempts of 1 412 ms, three
2 s accept windows, 2 s budget slack) does not grow with the line. Its readiness floor is
`ENTER_MIN_READY_TIMEOUT_MS` = 250 ms, not the 1 s of a send that types: the box already holds the
text, so magmux is ready for the key at once, and a pane that is not answers `busy` with no key
pressed. With the 2 s client slack the Enter needs 13 074 ms of the admission left when the settle
ends, so a line whose final draw lands up to 14 926 ms into a 30 s admission (30 000 − 2 000 settle
− 13 074) still gets its Enter, where typing a 514-character line again would not fit. With the
1 s floor the bound was 13 824 ms: a line first drawn at 14 177 ms settled with 13 823 ms left and
was abandoned though its copy was read. magmux 0.20.2 has no field that checks a keys send
against expected text: an Enter-only send is verified only as "the box was not empty" before the
key, and its acceptance is the history entry and claudish's own witness. That the box held
exactly the line rests on the settled screen text above, read by claudish, not by magmux.

*A lost copy fails by design.* If the box is still empty at the deadline, the prompt fails
`prompt_not_accepted` with `last magmux reply: not_accepted text_mismatch (the input box stayed
empty: …)` (or "… then showed text ending in the start of the typed text, its rest perhaps
unread, at the deadline …", or "… then showed text that was still changing at the deadline …"; a
box that went back to empty says it stayed empty), with one copy sent. No retype is attempted,
even where the copy looks lost to a terminal reset: a terminal mode change (`tcsetattr` with
`TCSADRAIN`) does not flush unread input, so a copy that looks lost may still be queued, and a
retype would stack on it. A loud failure the caller can resend beats a doubled prompt.

*A copy that may be unread outlives its admission.* An admission that ends unwitnessed (its
deadline, or a stop row) while a copy may still sit unread in Claude Code's input queue leaves
that copy behind, and the session goes back to IDLE. That is the case while it still waits on
the box (`awaitingDraw`), and whenever a send of it may have typed its line and no ctrl-u was sent
since (`uncleared`). `mayHaveTyped` sets `uncleared` for any send that types, except `accepted`,
the outcomes that prove nothing was written (`bad_request`, `unsent`, an untyped `busy`,
`not_accepted` or `pane_gone`) and those that prove the whole line was in the box
(`provesReadWhole`: `in_box`, `still_in_box`, `unconfirmed`, each verified by magmux; for
`still_in_box` that covers the line, not its Enter, below). A submit
whose reply was lost is one of those; so is a lost TYPE, and a `busy` that typed. Any proof that
the whole line was in the box (those replies, a settled draw of the line, the whole line drawn in
the admission's own wait) clears `uncleared` and sets `readWhole`, so every byte of that copy was
read and it leaves nothing behind; only a later send that may type sets `uncleared` again. A lost
TYPE reply and a `busy` that typed enter the same wait as a mismatch (`startDrawWait`): the
reply's timeout bounds magmux, not Claude Code, so no ctrl-u or second copy goes out until the
box has settled.

The SESSION remembers that copy's line, its witness and the transcript offset it was typed after
(`unreadCopy`, `rememberCopy`), so the next prompt (a `send_input` follow-up, a hook injection, or
`/exit`) is not typed behind it: its admission starts in the same wait, typing nothing, with the
box read against the EARLIER line (`leftoverOf`), so that line's start is waited out like our own.
Once that copy has shown and settled it is visibly read: it is cleared through the clear path
(`clearBox`, sized for whichever line fills more rows), and the new line is typed. If its WHOLE
line showed in a trusted frame of the current trust epoch and the box then emptied and settled,
it is gone and the new line is typed: only a whole line proves no byte of that copy is still
unread, so after only its start an empty box (a redraw, its rest still queued) keeps the wait,
and a move of the trust epoch forgets what showed before it. A reading with no box located (a
permission, question or plan dialog over it, a resize redraw) is nothing read, never an empty
box: it restarts the settle. On "gone", the transcript is read fresh with the copy still watched,
so a held turn can accept the copy's own record. If the record is not there yet and the copy is a
copy of this same line, nothing is typed at all: the whole line left a box only claudish writes,
so it was submitted, and its record can lag far behind the box (12,501 ms with a `sleep 12`
UserPromptSubmit hook, measured in "The transcript is the turn oracle; magmux's input gate
decides input" above). The copy stays remembered and watched and the turn held (`awaitCopyRecord`, anomaly
`unread_copy_gone_unrecorded`) until its record accepts the turn, or releases the copy without
accepting it (joined copies: the line is then typed by the normal rules), or the deadline expires
the admission with nothing typed (detail "nothing was typed: an earlier copy of this prompt left
the input box, and its transcript record did not appear in N s") and the copy still remembered.
Typing the line there would let the late record accept the new turn while its own gated SUBMIT is
still with magmux: two submissions. The copy is then marked read whole (`unreadCopyReadWhole`,
cleared by `rememberCopy` and `forgetCopy`): every byte of it was read, so nothing of it can be
queued, and only its record is still to come. So keys are not withheld for it (scroll, ctrl-End
and Escape go again), and an empty settled box ends the inherited wait and the control wait
(`emptyEnds`). The settle counts from the box's last change (*The window counts from the box's last
change* above), so a box that stayed empty and untouched since the earlier admission ends the
inherited wait as soon as it starts. The next prompt of the same text goes back into `awaitCopyRecord`; a prompt of
other text forgets the copy and is typed; `/exit` forgets it and is typed. Without the mark a
copy whose record never landed wedged the session: every later prompt expired with nothing typed,
scroll was refused, Escape withheld, and `/exit` waited forever.
A copy of another line is forgotten on "gone" and the new line typed. Its record can still land
after the new admission has sent, when the turn is no longer held; "PEARPEAR" landing then, before
the new line "PEAR" is submitted, read as two joined copies of "PEAR" and accepted it. So the
departed copy's witness and offset go to the follower (`refuseDeparted`) before it is
forgotten: the first record after that offset that is exactly one copy of it (`isOneCopyOf`) is
that copy's, accepts no turn, and is cleared (`takeDepartedRecord`). It is taken BEFORE the
copy watch reads the record, and a record it takes is never seen by the watch: the watch matches
joined copies, so a late "PEARPEAR" would otherwise mark a watched "PEAR" copy seen, release it,
and let the next line be typed behind an unread PEAR. A later departed copy
replaces it. The same holds for a copy the control wait sees gone. This is smaller than holding
the turn until the follower has read past the copy: that copy's record may never land, and the
hold would then refuse the new line's own record too. If the box
stays empty to the deadline, the new admission expires too, still typing nothing (detail
"nothing was typed: the input box may still hold an earlier prompt's copy that Claude Code has
not read …"), and the copy stays remembered.

A copy that was in fact SUBMITTED leaves its own record. The follower watches for it
(`watchCopy`: the copy's witness, after its offset, whichever turn is open, or none) from the
moment the copy is remembered: `rememberCopy` arms the watch itself and `forgetCopy` disarms it,
so no poll can read the copy's record unwatched. `startAdmission` reads the transcript through
the same path (`pollFollower(true)`), and a control line is remembered before its request is
sent and forgotten when it is accepted or typed nothing, so a record of it polled while the
request is out releases it. A record
of it releases the copy at any time, idle or while another admission waits on it
(`syncCopyWatch`, anomaly `unread_copy_recorded`). Without that, a submitted copy whose record
landed after its admission's deadline would be waited on by every later prompt, each expiring
with "nothing was typed", and `/exit` would wait forever. A waiting admission's turn is held
(`holdTurn`) while it has typed nothing: a record accepts it only when it is exactly one copy of
its own line and that line is the remembered copy's (one submission of that text, answered
once). A held command accepts its own command record the same way, when the remembered copy is
the same command line: the record is bound to its arguments, so it is one submission of it. Joined copies, or a record of another line, are the earlier copy's, never this turn's; the
admission then goes on by the normal rules with no copy remembered, and a box read empty and
settled ends its wait (`copyReleased`), so it types its own line once. Once it sends, its turn is
no longer held, and today's rule (a record of k joined copies is the submitted line) applies.

A line that was read whole (its whole line settled in the box, or magmux verified it, `readWhole`)
and then expires with its Enter unproven (`submittedUnproven`: the Enter reply lost or
unconfirmed) is remembered as a copy read whole (`unreadCopyReadWhole`). Nothing of it is
queued, so no key is withheld, but it may have been submitted and its record may still land: a
retry of the same text goes into `awaitCopyRecord` and is accepted by that record with nothing
sent, and another line refuses that record (`departCopy`) and is typed once. Remembering
nothing, as before, let the retry send a second copy, which the first record then accepted.

**Pointer copies are bound by path.** Everything above about unread BYTES applies to every copy:
the draw wait, withheld keys, the clear path, the written part, `still_in_box` and the record wait.
The rules about which RECORD belongs to which copy are guesses between two equal lines, and a
pointer line has no equal: its record carries its own turn file's token. So a pointer copy read
whole that expires with its Enter unproven is not remembered (nothing of it is queued, its record
can accept no other turn, and a witness that still arrives re-wakes its turn while the session is
IDLE, `late_witness`); a pointer copy that departs is forgotten with no departed rule; a held
pointer turn is accepted by its own record and by nothing else; and a record holding two turns'
tokens (joined copies) witnesses the later turn and releases a watched copy of the earlier one. A
retry of the same caller text is a new turn with a new file, typed once at once. A late record of
an earlier attempt that lands once a newer turn is open falls inside the newer turn's segment,
before its witness, and is folded only into that turn's shadow, which is dropped at acceptance:
the earlier attempt's answer is not reported. That is accepted: the caller was told it failed,
and resent.

*Known limit, by design: a retry after an unknown Enter outcome may run the task twice.* The
condition is all three of: the whole pointer line was drawn in the box, the reply to its Enter was
lost (`client_timeout`, `client_lost`, magmux's `timeout`) or left it unproven (`still_in_box`,
`unconfirmed`), and the caller resends once the attempt failed. The first copy may have been
submitted, and Claude Code may run it; the resend is a new turn with its own turn file, so it is
typed and runs too. Two runs of the same task follow, and the transcript holds both. Records stay
exact: each run's record carries its own file's token, so the retry's turn is witnessed only by
its own record, and the first run's answer is never reported as the retry's (the shadow above). A
pointer copy is therefore not remembered to block the retry, as a typed line's is: blocking would
leave the retry waiting on a record that may never come, and a caller that resends after a failure
has asked for the task to run.

**Residual: typed lines keep the equal-text rules, with two known limits.** `wholeCopies`,
`holdTurn`/`heldMayAccept`, `awaitCopyRecord`, `unreadCopyReadWhole` on a same-text retry,
`refuseDeparted`/`takeDepartedRecord`/`isOneCopyOf`, the read-whole branch of
`rememberUnreadCopy` and `witness_copies:<k>` by whole copies stay in force, unchanged, for what
is still typed as text another turn can repeat: a one-line slash command, `/exit` and `/quit`, and
every prompt of a Read-less session. Two defects stay reachable there, and only there:

1. *A departed copy and a watched copy of the same text, the departed copy's record never
   landing.* The watched copy's own record is taken as the departed copy's (`takeDepartedRecord`),
   so the watched copy stays remembered, and the next prompt types nothing until its deadline.
2. *A typed line drawn whole, its Enter reply lost, and never recorded.* A retry of the same text
   goes into `awaitCopyRecord`, types nothing and expires, and so does every same-text retry
   after it; a prompt of other text, or `/exit`, is typed.

Both need a Read-less session or the same typed command sent again after a copy that was never
recorded.

The copy is forgotten when the clear path's ctrl-u keys were sent (a clear whose keys were not
sent forgets nothing and keeps `clearFirst`, so the next attempt clears again, still sized for
the earlier copy), when it is shown whole and gone, when its own record lands (in IDLE that is
also `late_witness`, which re-wakes the abandoned turn), or when its record accepts a waiting
prompt of the same text. A late record of an earlier copy accepts a new prompt only as above; a
later prompt with other text is never accepted by it, and a file or command pointer line names
its own turn file, so two of them are never identical. A control line waiting on the copy
(`awaitControlCopy`) ends its wait as soon as the copy is forgotten or released, by its record
included; under a stop row that never closes it records `control_wait_blocked:<row>` once and
holds until the session ends.

Tests: `pane-session-empty-box-mismatch.test.ts` (scripted client: settle, a growing draw, a
prefix held past the settle window, a foreign draft followed by the start of the line, a foreign
leftover, a second copy drawn 1 s later, a box back to empty, a socket drop and reconnect, a `!`
box, gate ahead of the frame, the Enter's replies and `gate_line_left_box`, the Enter-only budget
at its boundary, `matchBoxText` / `boxShowsLine` with lines whose end overlaps their start, the
`boxEmpty` field and 0.20.2's prose, a mismatch whose box holds part of the line, a copy read
whole and never recorded (keys go again, a different prompt typed, `/exit` typed, the same text
waits again), a departed "PEARPEAR" whose record lands while "PEAR" is out, a space run wrapped
across a blank row at 80 columns, a menu Escape withheld (no Enter), a departed copy's record
while a same-text copy is watched, a wrapped command with a no-break space at a row end, the
whole line read and its Enter reply lost (a typed same-text retry sends nothing; "PEARPEAR" then
"PEAR": the longer line's late record does not accept the shorter one), pointer copies (a pointer
read whole and expired is not remembered; a departing pointer copy sets no departed rule; a
departed and a watched copy of the same caller text, released by the watched copy's own record; a
same-text retry of a pointer drawn whole and never recorded, typed once and bound to its own
record; and the same retry answered unconfirmed while the earlier turn's record lands), and a copy
left unread by an expired admission (the next prompt waits, clears it once shown, or expires
typing nothing; only the start of it, or a reconnect, before an empty box; a box not located; a
submit whose reply was lost; a stop row; a ctrl-u not sent; `/quit`; the copy's own record,
while another prompt waits or while idle; a TYPE verified in the box, or a drawn line, before a
lost Enter; a lost TYPE reply and a `busy` that typed; a `send_input` follow-up without Read; a
send stopped after 2 of 7 writes, cleared and typed again with no wait to the deadline, and the
same box with no counts, still waited on; a slow child stopped twice with each written part
drawn, accepted on its third copy past 30 s, and one whose box never draws, ending at its own
deadline with no clear; and, with the real follower, a copy shown whole and
gone whose record is read at "gone", a held command accepting its own record, a copy released
while `/exit` waits on it, a record read in the evaluate that starts the queued prompt, a
written part ending in a space, a `busy` that stopped partway, a stop for a runtime dialog, and a
stopped send's written part inherited by the next prompt and by `/exit`; and a same-line copy
gone whose record lands 3 s later, or never, a written part whose trailing spaces the cursor does
not prove, `writtenPartShown`, a caller scroll refused while a copy may be unread, and no ctrl-End
before an inherited copy is resolved); `input-gate.test.ts` (the 0.20.3 counts: kept when well
formed, absent when not, `stopped` only for `writes < writesTotal`, and `writtenPrefix`);
`transcript-follower.test.ts` (a command bound to its arguments, a held turn and the watched
copy, a held command, command markers quoted in a prompt); `transcript-follower-turn-file.test.ts`
(a record carrying the turn's token, k joined copies counted, the pointer after an interrupt
marker, another turn's token, `turn-1.md` inside `turn-11.md`, a record of two turns' tokens, a
held pointer turn, the records that carry the token and are no submission, and a human witness
with `notTurnDir`); and, through the real `attach` and `onFrame`, an identical keyframe after a
reconnect that arrives before the `list` reply, and a drop and reattach finished between two
polls),
`pane-gated-stdin-stall.integration.test.ts` (also `FAKE_BLANK_FRAME_AFTER_BYTES`: a
frame with no box while the pointer line is typed) and the newest cases of
`pane-gated-retype.integration.test.ts` (the fake child's `FAKE_STDIN_STALL_MS`, which holds stdin
and drops control bytes from a read of 64 bytes or more, with `FAKE_STDIN_STALL_AFTER_BYTES`
starting the stall after the first typed write instead of at boot, and
`FAKE_STDIN_STALL_LEFTOVER`, foreign text read ahead of the held bytes).

**Leftover text is cleared BEFORE a send, from the published view.** A typed gated send into a
non-empty box types nothing and waits its WHOLE `readyTimeoutMs` before answering `busy
box_not_empty`, as `busy vim_mode` and `busy dialog:<kind>` do. So before every send that types,
claudish reads the fresh published `input`: `box_not_empty` (or text this admission itself may have
left) → one ordered KEYS send of `clearKeyCount` ctrl-u keys, then up to 1 s for a `ready` reading
received at least 250 ms after the reply that left the text (magmux republishes at 4 Hz, so an
earlier reading can predate a late draw); `vim_mode` or a boot dialog → stop now; a permission,
question or plan dialog → wait for it to leave. One ctrl-u deletes ONE wrapped row, not the whole
box, and extra ctrl-u keys on an empty box do nothing (both measured on Claude Code 2.1.330), so
`clearKeyCount` covers two copies of the line per gated send made so far, counted in screen cells
(a wide character takes two) and wrapped at half the box width, plus one row. A `ready` screen does
not skip the clear of text this admission may have left: Claude Code reads typed bytes seconds
before drawing them, so a box drawn empty can still hold them. Because `box_not_empty` is evaluated
last by the gate, it already proves no dialog and a settled terminal, so those ctrl-u keys cannot
land on a dialog. A lost TYPE reply first waits for the box to settle like a mismatch, and its
clear, on a new connection, then waits out the old delivery's own budget, since a ctrl-u from
another connection is not ordered behind it. Measured (I10b, magmux
0.17.0): vim mode on before the send stops in 2.2 s wall, boot included; a send already in flight
when vim turns on still costs its ready wait (≈ 10 s).

**Every attempt fits the 30 s admission.** The client request timeout is magmux's own upper bound
(`protocol.SendBudget`, ported as `sendBudgetMs` at 4c6060c) plus 2 s, and no attempt is started
whose timeout would end after the deadline:
`ReadyWait(rt) + 2 × (writes × 10 + keys × 22 + 150 + 1200 + 40) + (submit ? 6000 : 0) + 2000` ms,
`writes` = runs of ≤ 32 runes, one per newline. claudish's shapes (keys counts the final Enter):

| shape | fixed part (budget − rt) | budget at rt 10 000 |
|---|---|---|
| 13-character SUBMIT (1 write) | 10 844 | 20 844 |
| 300-character file-template SUBMIT (10 writes) | 11 024 | 21 024 |
| 512-character typed SUBMIT (16 writes) | 11 144 | 21 144 |
| command TYPE `/model haiku` (1 write, no submit) | 4 800 | 14 800 |
| command Enter SUBMIT (`{keys:["enter"], enter:false}`, no text) | 10 824 | 20 824 |

`rt = min(10 000, left − fixed(step) − 2 000 − reserve)`, where the reserve for a command's TYPE is
the Enter step's fixed part + 2 000 + 1 000; below 1 000 no attempt starts. So `readyTimeoutMs` is
magmux's 10 s default whenever there is room, never above it (a 60 s ready wait is a 71 s send),
never below 1 s. A plain or file prompt gets one full attempt (client timeout ≈ 23 s) and a second
only after a fast refusal (`text_mismatch` in ≈ 1.5–4 s); a command's TYPE gets rt 9 376 and its
Enter at least 1 000, the last timeout ending at 30.0 s. That is what keeps the created prompt's 30 s
bound, `team(mode:"run")`'s 120 s, and a later send's return to idle at 30 s strict; the old sizing
let an in-flight reply run past the deadline. Drift in magmux's constants is safe in direction: an
under-estimate becomes a lost reply (no resend, a slower failure), never a duplicate. A bump of the
pin re-reads `protocol/sendbudget.go`.

When no attempt fits, the step's own send is not made, the loop ends, and the admission sits in
ADMITTING until its deadline expires it. For `submit` and `type` that means nothing of the line
was sent; for `enter` the TYPE before it was already sent, and only the Enter is missing. That idle
stretch records the anomaly `send_no_room:<step>` (`submit`, `type` or `enter`), so
`get_diagnostics` says why the step's send was not made instead of showing an admission that
simply stopped. The room is checked before the leftover is cleared (`beforeSend`): no box is
cleared when no send fits after it, so a drawn written part stays in the box and the failure shows
it, where the clear once ran first and left an empty box with nothing typed into it.

**Why neither a lost prompt nor a doubled one can happen (D-A, D-B), by construction.** D-A was two
10 s timers racing: claudish's ctrl-u nudge emptied the box, its screen-based acceptance then saw
"empty box and a change above it" and accepted, and a lost prompt became a quiet empty answer. The
nudge, the resend timer and screen acceptance are deleted; the only acceptance paths are a gate
`ok` with a NEW history entry carrying the verified text, and claudish's own witness. An emptied box
is never evidence: "a lost prompt looks exactly like a submitted one" (magmux README). Every ctrl-u
is issued by the admission loop between two of its own sends, never beside an acceptance decision.
D-B was a frame read ~150 ms after typing that saw an empty box (Claude Code draws typed text
300–800 ms late), so claudish typed again and `/model haiku` arrived as `haiku/model haiku`. claudish
reads the box only to WITHHOLD a retype (the empty-box rule above); it types again only once the
box visibly holds other text, always through the gate, and never after `still_in_box`. The gate types only into an
empty box and presses Enter only on an exact match; from 0.20.2 (the floor) magmux never retypes.
claudish keeps `typed:true` on every send so no line is ever a paste. Two copies could be TYPED,
and SUBMITTED, with magmux before 0.20.2: under load Claude Code reads typed bytes into its buffer
seconds before it draws them, so magmux's own retype landed on an undrawn first copy and its verify
could press Enter on a stale frame showing one. Measured: 31 user records from 2026-11-03 to
2026-11-20 (Claude Code 2.1.317–2.1.330) hold the launch line 2 or 4 times, always whole copies
joined end to end. So the text witness
accepts a record that is k ≥ 1 whole copies of the line (never empty text, a partial copy or other
text), and claudish never trusts a `ready` screen to mean an empty buffer: leftover it may have
left is cleared by key order, in one KEYS send of `clearKeyCount` ctrl-u keys, because one ctrl-u
deletes one wrapped row (measured on 2.1.330; extra ctrl-u keys on an empty box do nothing). A
record of k whole copies is accepted as the witness, so a direct text prompt can reach the model k
times; the file-template launch line only points at the task file, which is read once. A k > 1
match is recorded as the anomaly `witness_copies:<k>`, once per turn; for a pointer line k counts
the turn file's tokens in the record, a diagnostic only, since the path binds the turn. At
production timings, with no `timings` overrides, the DA-* tests in
`pane-gated-delivery.integration.test.ts` prove that a lost prompt fails loudly instead of reading
as an empty answer and that a late transcript still yields exactly one answer, and the DB-* tests
prove that an 800 ms render lag with late terminal resets on six loaded panes submits each prompt
as one copy.

**Slash commands are two sends, because the gate has no menu handling.** A leading `/` opens
Claude Code's command menu, and Enter on an open menu runs the HIGHLIGHTED item, not the typed one.
So a command is a TYPE (`enter:false`, answered `in_box`), a menu check on the located box (an open
menu whose highlight is not the typed name gets Escape; a box that is not located records
`menu_unverified` and gets none), then the Enter as a gated SUBMIT (`{keys:["enter"], enter:false}`).
`ok submitted_by_other` on the TYPE accepts and skips the Enter; `empty_box` on the Enter means the
command left the box without claudish's Enter and may have run, so it is never retyped. A panel
command (`/cost`, `/usage`, `/config`; `/model` with no argument: a full-screen panel or picker, no
transcript record, input swallowed until Esc) shows as `unconfirmed` or `busy dialog:select` on its
Enter; once the gate and Claude Code's session record agree on a panel (below) and a panel footer
has been on screen for 500 ms it gets one Escape (`panel_dismissed` / `picker_dismissed`, never
while the gate names a boot dialog), and when the gate is ready again its admission ends without a turn (`panel_command`).
While a viewer is attached this holds only for a panel proven to be claudish's own ("The user in the pane").

The footer (`dismissablePanel`) is the last block of non-empty rows, wrapped rows joined, and its
LAST item must be `esc to cancel`, `esc to close` or `esc to go back`, in either case: 2.1.290 draws
`Esc to cancel`, 2.1.358 `←/→ to switch · esc to close` (`/cost`, `/usage`), `… · esc to cancel`
(`/model`) and `… · esc to go back` (`/config`). A permission dialog (`Esc to cancel · Tab to
amend`, on 2.1.358 `tab to amend · esc to cancel`) and a running turn (`esc to interrupt`) do not
match. Even with such a footer no Escape goes
to a named first-run dialog or a turn's choice dialog (AskUserQuestion is known by either version's
footer, `Enter to select · ↑/↓ to navigate` or `↑/↓ to navigate · enter to select`), nor, unless the gate says `select`, to a
choice screen or an `enter to confirm` / `enter to select` footer: magmux's own dialog markers are
case-sensitive, so a dialog 2.1.34x rewords in lower case reads as plain `no_input_box`.

What the gate says over a panel follows from Claude Code's session record (`panelFooter`). With no
record, or one that is not `waiting`, the gate reads `no_input_box`. The 2.1.290 captures hold screens
and transcripts, no session record, so what that version writes for a panel is not measured; magmux
has seen `dialog open` from 2.1.276 on. 2.1.358 writes `status:"waiting"`,
`waitingFor:"dialog open"` while `/config`, `/usage`, `/cost`, `/model` or `/status` is open, and
magmux reports every record that waits for anything but a permission, over a screen with no box, as
`dialog:question` (`Claude's session registry says waiting (dialog open)`). An open AskUserQuestion
reads `dialog:question` too. So under that reading claudish reads the record itself and sends the
Escape only when it says `dialog open` with a `statusUpdatedAt` no older than the command's admission;
a missing, older or other record gets none. Under any reading, a record that says `busy` means a
running turn, which an Escape would interrupt, and gets none, whatever footer is still on screen; and
a record that waits for something else means a turn's dialog and gets none: the gate says `no_input_box` for a moment while a 2.1.358
permission dialog is being drawn (measured).

`/model` on 2.1.358 does write its records, but only once Escape has closed the picker
(`system/local_command`: `<command-name>/model`, then `Kept model as …`). When they are read before
the gate says ready, they witness the command and it ends as a local-command turn with that line as
its answer: `panel_dismissed` is recorded and `panel_command` is not. `/config`, `/usage`, `/cost`
and `/status` closed by Escape end through `panel_command`.

`/config` on 2.1.358 takes two Escapes: the first leaves its search field and changes the footer to
`esc to close`, the second closes it. The second goes only after a gate reading published since the
first was written, with a footer other than the one the first was sent to, up for another 500 ms, and
only while Claude Code's record waits on `dialog open` since the same `statusUpdatedAt` as at the first,
in every session: another time is another panel, and no record says nothing. Two per admission at most.
A `/config` whose session record is missing therefore stays open after its first Escape, and the
command ends at its deadline. Time alone proves nothing: a slow Claude Code that has not read the first
Escape would read the second on its idle box or in a new turn. A panel whose footer never changes
gets one, and the admission runs to its deadline.

The prompt a session was CREATED with must be accepted within 30 s (later when Enter was pressed with
no proof, see *The record wait*), else FAILED
`prompt_not_accepted`, whose `reason_detail` names the gate's answer (`magmux not_accepted
still_in_box: Enter pressed, line then still in the box; …`, `magmux not_accepted unconfirmed: …`, `the magmux send reply was lost (<code>)
…`, `busy vim_mode: vim editing mode is on …`, or `prompt not accepted in N s; last magmux reply:
busy <reason> (<gate detail>)`); a later `send_input` that is never accepted returns the session to
idle with the anomaly `send_not_accepted`. `get_diagnostics` carries the fresh `gate` reading and the
`lastSend` (kind, reason, accept, evidence, attempts). `/exit` and `/quit` are control
lines, not turns: one gated SUBMIT whose reply is recorded only as an anomaly
(`control_send:<kind>[:<reason>]`). While a copy may still be unread (`unreadCopy`) the
control line types nothing: it waits as an admission does (the same settle, `waitDrawn`) until
that copy settles in the box (cleared, then the line typed) or shows whole and leaves, with no
deadline and nothing else admitted meanwhile; when the session ends first (`cancel_session`, the
session timeout) the pane is closed with no keystroke (`control_send:unread_copy`). A control send
whose outcome leaves its own copy possibly unread records it the same way; 2.1.282–2.1.285 still write the command's caveat,
`<command-name>/exit` and `<local-command-stdout>(no content)` records into the SETTLED turn (real
records in `corpus-redacted/exit-command.jsonl`), 2.1.291 writes none; after a delivered `/exit` an
IDLE session never re-wakes, so the exit ends COMPLETED via `exit_clean`.

**`send_input` is queued (D17).** It is accepted in every non-terminal state. `send` reads the
transcript before it evaluates, so a turn whose end record already landed settles INSIDE the send;
`SettledTurn.shape` carries the shape at that moment (the send has converted a one-shot session to
interactive), and a send whose own step ended the session answers `terminal`, never a queued count. A serial pump delivers
one prompt at a time when the session is idle, marking the offset before delivery. During a question
or permission dialog a queued send presses Esc, which declines the dialog AND interrupts the turn;
the interrupted turn settles through path I and the text becomes the next prompt.

## The child's environment

The pane child must run in exactly the owner's environment and cwd (D16). A pipe spawn gave that
for free; a pane does not, because magmux starts the pane as `$SHELL -l -c`, a login shell that would
run the user's profile.

- **The snapshot.** The owner passes its environment as JSON in `CLAUDISH_PANE_ENV` — inherited,
  never written to disk, the same exposure class as the variables themselves. The child claudish
  (`pane/child-env.ts`, imported by `index.ts` right after `launch-guard.ts`) sets every snapshot
  key, removes every key the snapshot lacks except the shell-managed ones, then deletes
  `CLAUDISH_PANE_ENV`. The markers and the snapshot are control variables: no env file in the
  child's cwd can set them (`launch-env.ts`, `ai-docs/architecture/hooks.md`). A profile that
  re-exports `OPENAI_API_KEY` or `CLAUDE_CONFIG_DIR` is undone. On Linux a snapshot over 131,000
  bytes fails the start (`MAX_ARG_STRLEN` is 131,072 per string).
- **The shim.** `SHELL=<ctl>/sh-shim`, set after the snapshot is taken: `[ "$1" = -l ] && shift;
  exec /bin/sh "$@"`. No profile runs at all — no profile prompt, no `exec tmux`, no init cost. The
  snapshot carries the real `SHELL`, which Claude Code's Bash tool needs.
- **Stripped from the pane:** `CLAUDECODE` and `CLAUDE_CODE_CHILD_SESSION` (inherited, they turn
  transcript saving off — and the transcript is the oracle); every `MAGMUX_*` key (an inherited
  `MAGMUX_SOCK_DIR` silently moves the socket); terminal-identity variables (`TMUX`, `TERM_PROGRAM`,
  `COLORTERM`, `CLAUDE_CODE_SSE_PORT`, `ENABLE_IDE_INTEGRATION`, `ITERM_*`, `VSCODE_*`, …) that
  steer a TUI's rendering and integrations; the multiplexer identity, every `HERDR_*` key and the
  five `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, `HC_SCOPE`, `HC_SESSION`, `HC_SOCKET` (inherited,
  Claude Code's herdr `SessionStart` hook reported the child's session into the CALLER's herdr pane;
  [`view-transport.md`](view-transport.md) § FR9); and the host identity
  (`CLAUDISH_LAUNCHER_PID`/`PPID`, `CLAUDE_CODE_SESSION_ID`), which describes the MCP server's host,
  not the pane's new session. `run_prompt`'s print child uses the same predicate
  (`isStrippedFromChildEnv`); `CLAUDISH_PANE_CHILD` is in none of these sets.
- **Added:** `COLUMNS`/`LINES` at the launch size (160×50 unless a size was requested while the
  pane was starting; they are not updated by a later resize — "Terminal size" below), the slot's `CLAUDISH_TOKEN_FILE` and
  `CLAUDISH_UPSTREAM_ERROR_LOG`, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` when the owner left
  it unset (it suppresses side calls billed on the routed model), with `CLAUDE_CODE_NATIVE_CURSOR=1`
  under the same rule (traffic off makes Claude self-draw a reverse-video cursor on the faint
  placeholder, which the input gate reads as `box_not_empty`). For every child, also
  `CLAUDISH_HOOK_INBOX` (the owner-created hook inbox) and `CLAUDISH_HOOK_SESSION`
  (`{"kind","id","role"}`); see [`hooks.md`](hooks.md).
- **`MAGMUX_*` survives in the child.** magmux injects `MAGMUX_SOCK` into the pane; it is excluded
  from the snapshot and kept when the snapshot is applied, so the child knows it is already inside a
  multiplexer and never wraps itself in a second magmux.
- **The child refuses to be anything but a REPL.** The owner checks `claude_flags` first
  (`checkChildFlags`: claudish's own argv, transport breakers like `-p`/`--output-format`, session
  breakers like `--resume`/`-w`, print-only Claude Code flags like `--max-budget-usd`, claudish mode
  flags, subcommand words such as `update` or `team` that `index.ts` dispatches from anywhere in
  argv, and any positional token or `--`, by claudish's own value-consumption rule). After
  `parseArgs` the child asserts it is interactive, not a team run, with no positional prompt;
  otherwise it prints `claudish: pane child refused: <reason>` and exits 64 (FAILED `child_exited`).
- `CLAUDISH_PANE_CHILD`, `CLAUDISH_PANE_CWD`, `CLAUDISH_HOOK_INBOX`, `CLAUDISH_HOOK_SESSION` and
  `CLAUDISH_PARENT_SESSION` survive the snapshot. `CLAUDISH_PANE_ENV`, `CLAUDISH_PANE_CWD`, the two
  hook markers and `CLAUDISH_PARENT_SESSION` (`PANE_LAUNCH_VARS`) are deleted from Claude Code's own
  environment, so the model never sees the inbox path. `CLAUDISH_PANE_CHILD` is KEPT there; the next
  section says why.
- `CLAUDISH_PARENT_SESSION` is the delegating conversation (`parentSessionForCall`, once per
  `create_session` / `team` call, every mode), set in `slotEnv` for every session, slot and judge.
  `buildPaneEnv` deletes an inherited value before `slotEnv` applies, so only this call's value
  reaches the child, whose proxy writes it as the usage ledger's `parent` (`allowance.md`). It is a
  control variable (`CONTROL_VARS`): no env file can set it.

**One level of nesting.** A `create_session` child (gpt-6.1-sol) once called the claudish MCP
`create_session` itself; that session (#969aa2) failed `prompt_not_accepted`. It was a claudish MCP
session inside a claudish MCP session. claude-runner then deleted all three markers from Claude
Code's environment, so the claudish MCP server that the child's plugins started saw no marker and
registered every tool. Nothing checked depth anywhere.

`CLAUDISH_PANE_CHILD=1` now means "this process runs inside a session a claudish owner started", and
claude-runner keeps it, so it reaches everything the session starts: the Bash tool, hooks, plugin MCP
servers. `scrubChildEnv` deletes only `PANE_LAUNCH_VARS`. Putting the flag back in that list
silently re-enables the recursion. Two predicates in `pane/child-env.ts` read it:

- `inMcpSession()`: the flag alone (exactly `"1"`). True for the pane child, its Claude Code and
  everything below them.
- `isPaneChild()`: the flag AND a non-empty `CLAUDISH_PANE_CWD`. True only for the claudish the pane
  launcher started, because Claude Code's environment no longer has `CLAUDISH_PANE_CWD`. The pane
  child's bootstrap, its REPL assertion and the `skipDangerousModePermissionPrompt` overlay gate on
  this one.

A process with `inMcpSession() && !isPaneChild()` is one level deep already. Two things act on it:

- **A model-running CLI launch is refused.** `assertNotNested()` prints
  `claudish: nested session refused: already inside a session started by the claudish MCP server; one level of nesting is the limit`
  and exits 64. It has two call sites. The first is `index.ts`, right before
  `assertPaneChildInteractive`, which covers `-p`, `--stdin`, interactive, `--team` and resume. The
  second is `team-cli.ts`, for every `claudish team` subcommand except `status` (and `--help`):
  `team` is dispatched before `runCli`, so the first site never sees it. A new model-running
  subcommand dispatched before `runCli` needs its own call. Everything that exits inside `parseArgs`
  (`--version`, `--help`, `--models`, `--probe`) and every non-model subcommand (`config`, `update`,
  `login`, `stats`, …) still runs. The pane-child refusal (`pane child refused: …`) is a different
  line and is not used for nesting.
- **`claudish --mcp` is restricted, not refused.** It registers only `run_prompt`, `compare_models`,
  `list_models` and `search_models`, declares no channel capability and uses the nested
  instructions; see [`mcp-sessions.md`](mcp-sessions.md) § Nested mode. `compare_models`, and
  `run_prompt` on a foreign model, start no child: they call a proxy in the MCP server's own
  process (`runPromptViaProxy`). `run_prompt` on a Claude model starts one `claudish -p` with
  `CLAUDISH_PANE_CHILD` dropped from its environment, so the nested refusal does not apply to it.
  That child is a leaf: no tools, no MCP servers, no setting sources, no slash commands
  (`mcp/run-prompt-claude-code.ts`), so it cannot start a session and the depth stays one.

This stops ACCIDENTAL recursion, a model reaching for the tools it was given. It is not a
containment boundary: `env -u CLAUDISH_PANE_CHILD claudish -p …` passes it, and so does anything
that starts claudish with a fresh environment. Two such routes are known and accepted. madbench
starts its MCP server through `env -i` with an explicit allowlist (`madbench/session.ts`), so the
flag never reaches it; forwarding it would put every bench of `create_session` run from inside a
session into nested mode. CLI `--grid` children (`team-grid.ts`) are print-mode children in a
visible magmux and carry no markers, so a grid child's Claude Code can still start a claudish MCP
session; that is one level below a human-visible grid, not below an MCP session.

The rule relies on Claude Code passing its full environment to plugin MCP servers (verified: a
running `claudish --mcp` showed `TMUX`, `CLAUDECODE` and `CLAUDE_CODE_SESSION_ID`). A Claude Code
that passed only the MCP SDK's default allowlist would turn nested mode off silently; the live check
is a `create_session` child listing its own `mcp__plugin_claudish_claudish__*` tools.

**No recovery watchdog in a pane child (D22).** `magmuxPaneCapability()` answers
`{kind:"none", reason:"pane-child"}` for any process inside an MCP-started session
(`inMcpSession()`), before its ambient branch. Only the pane child reaches it in production, since a
nested launch is refused first. A pane child exports no
`CLAUDE_CODE_RETRY_WATCHDOG`, installs no recovery UI and draws no overlay on the screen the
classifier reads. `network-recovery.md` §7 accepts ~300 client attempts only where a person can see
the banner; a headless pane has no viewer. Tier 1's hold still runs; an exhausted episode answers an
inline 400 and the slot is FAILED `api_error`.

**A pinned slot keeps the hops its parent chose.** The parent pins its credential-filtered chain
into the child as explicit specs (`pinSpecFor`, `joinPinnedChain`), so a bare child never opens its
own 1Password client per slot. The child is launched with `--model-pinned` beside the pin, so its
proxy treats each element, a one-spec pin included, as a routed hop and not as a spec the user
typed (`routing-rulebook.md` RB-27). A slot spawned while the parent reads the bundled recommended list
therefore keeps those hops for its life, even after the backend returns. Its handlers rebuild from
the disk catalog once one exists; only the choice of hops is fixed.

## Terminal size

**The size is the viewer's, not ours.** Every pane used to be born 160×50 and stay there, so a
docked viewer either showed empty rows below the screen or cut every line. 160×50 is now only the
launch default (`pane/pane-size.ts`); `resize_session` and `team(mode:"resize")` set it at any time,
mid-turn included, clamped to cols 40–9999 × rows 24–9999 and at most 4 000 000 cells. The floor is
claudish's and is measured, not arbitrary. It was 80, the width at which every closed-list marker
still fit one row. MTL-140 lowered it to 40 on real Claude Code 2.1.304 screens in magmux 0.18.0
(`size-40x24-*`):

- magmux's gate still answers `dialog:permission` (Write and Bash) and `dialog:question`, a ready
  empty box, and `box_not_empty` for a typed line. Claude Code shortens what it prints in a narrow
  dialog (`Do you want to create hello.txt?`, not the path), so the runtime markers stay on one row.
- The gate's `dismissable` drops for the question dialog, whose footer wraps as
  `Enter to select · ↑/↓ to navigate · Esc` / `to cancel`, so magmux's one-row `Esc to cancel`
  check fails. claudish never reads that flag: it sends Escape itself from its `QUESTION` or
  `PERMISSION` phase.
- A boot marker such as `Is this a project you created or one you trust` (46 characters) cannot
  fit one 40-column row, so magmux's per-row marker table misses it. claudish names it from the
  flattened screen (`nameBootScreen`), which is the path `bootBlock` takes when the gate has no
  boot kind. Not captured live at 40 columns: the capturing account trusts `/`, so no trust
  prompt appears.
- 24 rows still hold the tallest captured dialog (Bash permission, rows 6–23 of 24).

The ceiling is magmux's own (`mux/size.go`), so a clamped size can never
earn its `too_small`/`too_large`: the `resize` op refuses a side over 10 000, but the launch size it
parses from `COLUMNS`/`LINES` is EXCLUSIVE of 10 000, and a size requested while the pane is
starting goes through those variables, so 9 999 is the largest side valid on both paths; the
product is capped at `maxScreenCells` = 4 000 000, so `clampPaneSize` lowers `rows` to
`floor(4 000 000 / cols)` (9 999 columns leave 400 rows).

There used to be a 250-column cap, because the real screen fixtures stopped there and `isBoxRule`
found the input box by a `─` rule at least `cols − 1` long. No decision depends on the width any
more: readiness, acceptance and dialogs come from magmux's input gate, and the box is located by
the hidden cursor's row (`pane/box-locate.ts`), with no width test. Captures at 350 × 80 and
500 × 100 (Claude Code 2.1.303) show every rule spanning exactly the full width and the cursor on
the box's text row, the same as at 80–250. A very large size is flagged, not capped: 9 999 × 400 is
4 M cells in claudish's screen model and in every `capture_session` reply.

**A resize is a real one.** claudish sends magmux's `resize` op (`{type:"resize", pane:0, cols,
rows}` → `{rows, cols, changed, manual}`); magmux sets the PTY winsize, the child gets a genuine
SIGWINCH, and Claude Code reflows by reading the TTY. magmux then pushes a keyframe at the new
geometry to every frames-mode watcher, which `applyFrame` consumes and which bumps `seq` like any
other visible change. A magmux without the op (no `resize` in `capabilities.verbs`, read at every
connect and redial) answers `resize_unsupported`. Once the pin and `MIN_MAGMUX_VERSION` move to the
magmux release that ships the verb, an older magmux is refused at launch and that path is defensive.

**A session shown in a terminal pane follows that pane.** A session created with `visible` starts at
the pane's size (`initialSize`) and is resized with it through `followPaneSize`, or
`followTeamPaneSize` for a team slot. That path takes no view claim and is not used while Claude Code
holds one ([`view-transport.md`](view-transport.md) § Visible panes).

**Last caller wins, without locks.** The session keeps a `desiredSize` and an `appliedSize` (null =
unknown, e.g. after `client_lost`/`client_timeout`). `resize()` records the desired size and awaits
one per-pane drain loop that always sends the LATEST desired size, so a viewer dragging an edge
produces a few requests, not one per intermediate size. The same-size short-circuit (`changed:false`,
no request) applies only when `appliedSize` is known, equal and nothing is in flight; otherwise
magmux's `changed` decides. While the client is disconnected, or the pane is still starting, the
size is stored and the call answers `changed:true, pending:true`; `attach()` re-applies it after
`capabilities`, and a starting pane launches at it. A size stored while the drain loop sits in its
post-reply screen wait has no waiter, and the redial's kick finds the loop running, so the loop also
runs while a size is OWED: connected, not terminal, applied ≠ desired, and desired ≠ the last size
it sent on this connection. A request that does not end in an ok reply has one of three outcomes,
and each leaves the owed size differently:

- **Refused** (magmux answered an error): the last clause stops the worker sending that size again
  on this connection, so a refused size is never resent forever; the waiters get
  `delivery_unavailable`. A new `resize()` call still sends.
- **Closed** (`client_lost`, `client_closed`: the connection went away): the waiters get
  `pending:true`, and the redial's `attach` clears the last sent size and re-applies the desired
  one, so each connection retries a stored size once.
- **Lost** (`client_timeout`: claudish's own `RESIZE_REPLY_MS` timer, 10 s): the socket stays
  open, so no redial follows and nothing else would send the size again. The waiters of that
  request get `delivery_unavailable` at once: none is held for the resend. The worker then
  forgets the send and sends the latest desired size once more, at most
  `RESIZE_LOST_REPLY_RESENDS` (1) times per connection. A `resize()` call that queued during
  the lost send is in the resend's batch and is answered by it, as any waiter is; with no such
  call the resend has no waiter. An ok reply to the resend sets the applied size, and the count
  resets on an ok reply and in `attach`. The bound
  counts per connection, not per size: after two lost replies in a row (a send and its resend)
  a later size whose reply is lost is not resent until an ok reply or a new connection resets
  the count; a new `resize()` call still sends. With the bound spent, the size stays recorded
  as sent, as for a refusal, and nothing more goes out on this connection until a new
  `resize()` call. The worker runs one request at a time, so a `resize()` call that arrives
  while it waits for the resend's reply waits for that send to end before its own, as a call
  that arrives during any send does: its worst case is two sends, the same as for a call
  that arrives during another caller's request. A send is a reply wait and, after an ok reply
  that changed the pane, a screen wait, so that worst case is `REPLAY_RESIZE_MAX_MS` =
  2 × (`RESIZE_REPLY_MS` + `RESIZE_SCREEN_MS`) = 22 s. No call waits for three sends: a
  waiter queued during a send is in the batch the very next send takes, and every path of a
  send answers its whole batch. A peer's `replay.resize` wait is built from that figure
  (`PEER_RESIZE_MS` = `REPLAY_RESIZE_MAX_MS` + `PEER_HOP_MARGIN_MS`, 24 s,
  `view/peer-link.ts`). Callers are not held for the resend for three
  reasons: a held caller could wait for three sends, past the peer's wait,
  so a shared-replay caller would read `server_gone` while the owner still works; a view claim
  lives 10 s (`CLAUDE_CODE_CLAIM_TTL_MS`), less than two reply waits; and a resend's `changed`
  flag cannot say whether the first request changed the pane, since magmux answers
  `changed:false` to the resend when it applied the request whose reply was lost. The bound is
  there because every send extends the resize quiet window, which holds `idle_seconds` still,
  and a magmux that never answers would otherwise be sent the same size every 10 s for the life
  of the connection.

`ReplayPane` runs the same worker with the same rule. After every await the phase is
re-checked: a session that went terminal answers its final capture's size with `changed:false`.

**A capture after a resize sees the new size.** On `changed:true`, `resize()` waits up to 1000 ms
for the screen model to reach the set size and returns that screen's `seq`, so a caller passing it
as `since_seq` never reads a pre-resize frame as current.

**What a resize costs the screen heuristics.** The classifier was written against 160 columns;
at other widths its checks are width-proof: echo prefixes are `min(40, cols − 4)` long and compared
against box text with row breaks removed, dialog markers match the dialog region joined into one
string, and the working row tolerates a wrapped tail. They are validated on real Claude Code screens
captured at 40, 80, 120 and 250 columns; `locateBox` also at 350 and 500 (`box-locate.test.ts`). A
resize redraw moves the above-box region, which only DELAYS settle (it restarts its quiet clocks)
and never completes it; during the redraw the cursor can be stale for a frame, and the answer for
that frame is "box not located", an unknown, never a wrong box. A resize during an admission only
delays the gate's readiness inside the attempt's budget: magmux re-reads screen and termios fresh
for every decision. One place would read a redraw as evidence and therefore ignores it inside the
quiet window, an interval [from, until) opened at the SEND (the SIGWINCH redraw can land before the
reply) and extended to `RESIZE_QUIET_MS` (2 s) past a `changed:true` or lost
(`client_lost`/`client_timeout`) reply: the activity timestamp behind `idle_seconds` and
`last_activity_at` (a separate activity clock; `screen.changedAt` still moves). The window is never
retracted: a lost reply may follow an applied resize, and moving the start to the reply would push
an earlier redraw out of it. (Screen-based admission, its other reader, is deleted.)

**What does not follow a resize.** `COLUMNS`/`LINES` in the child's environment stay at the launch
values — they are shell-managed keys of the snapshot, and Claude Code reads the TTY winsize, not
them. Children of Claude Code's Bash tool inherit that environment, so their output stays formatted
for the launch width. Documented, not fixed.

**Contract additions (additive in v1).** The `resize` verb on both owners (`resize_session`,
`team(mode:"resize")`), the `resize` capability (advertised only together with the magmux pin that
ships the op), and two `ContractError` codes that only this verb emits: `resize_unsupported` and
`delivery_unavailable`.

## Scrolling the child's view

**A viewer scrolls the child's own transcript, not a buffer of ours.** Claude Code draws on the
alternate screen, and magmux keeps scrollback only for the primary one, so a capture has nothing
above the visible screen. `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1` gives magmux rows, but they are
a log of repaints (`2..146 2..170`), not the conversation. So `scroll_session` and
`team(mode:"scroll")` forward the scroll to the child as SGR mouse wheel events, and the next
capture shows the child scrolled. Measurements:
`ai-docs/reports/2026-11-03-scroll-session-measurements.md`.

- **Bytes.** `pane/scroll-input.ts` `planScroll`: wheel-up `ESC[<64;1;1M`, wheel-down
  `ESC[<65;1;1M`, one per row; `to:"end"` is ctrl-End `ESC[1;5F` (`scroll:bottom`). Plain End
  `ESC[F` edits the prompt and is never sent. One call is ONE magmux `send` with `text`,
  `enter:false`, `noGate:true`, never `typed` or `paste`: the same raw path as `key()`.
- **Rows.** Pane children run with `wheelScrollAccelerationEnabled: false`
  (`buildClaudishSettingsOverlay`, forced in `mergeUserSettingsIfPresent` too); with it on, 50
  events moved 237 rows. Off, one event is one row, but the first event after a direction change
  moves 0 and leaving the live bottom costs one, so the planner adds one event in both cases and
  `by` is a target ± 1 row. `|by|` is capped at `MAX_SCROLL_ROWS = 200` (201 events in one send
  moved exactly 200 rows). `CLAUDE_CODE_SCROLL_SPEED` in the owner's environment scales it; not
  stripped.
- **View.** Pane children run with `tui: "fullscreen"` (`buildClaudishSettingsOverlay`, forced in
  `mergeUserSettingsIfPresent` too, and in `replaySettingsJson` for replays), because the classic
  view ignores SGR wheel events. With no `tui` key Claude Code 2.1.319 picks the view by install
  and feature gates (`fresh_install_on`, `tengu_pewter_brook`): a replay (`--setting-sources ""`)
  did not move for a scroll by -15, while the same replay with `tui: "fullscreen"` moved exactly
  15 rows. An environment `CLAUDE_CODE_NO_FLICKER` set false, or `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN`,
  outranks the setting.
- **Position is a belief.** `PaneSessionImpl` keeps `scrollPos {atBottom, lastDirection}`, set
  before the send. A send magmux does not confirm sets `UNKNOWN_POSITION` and answers
  `scroll_unavailable` "magmux did not confirm the scroll" (the bytes may still land: they queue
  behind claudish's own send on the lane). A wheel-down at a believed bottom is still sent: a wrong
  belief costs one row, never a dead wheel.
- **Answer.** `{session_id, seq}` / `{run_id, path, slot, seq}`: the first changed screen within
  `SCROLL_SCREEN_MS = 1000` after magmux's reply, else the current seq (at an edge nothing changes).
  The redraw opens the resize quiet window (`extendResizeQuiet()`), because a scroll redraw is not
  the child working.
- **States.** Allowed: RUNNING, SETTLING, IDLE, QUESTION, PERMISSION (measured harmless: a
  201-event burst interrupted no turn and answered no dialog; a permission dialog stays in the
  fixed bottom area; a question dialog scrolls out of view but the gate and the transcript still
  report it). Refused with `scroll_unavailable`, nothing sent or queued: still starting (no pane,
  BOOTING, screen seq 0), finished, ADMITTING, a screen-read turn while it is in progress
  (`turnSource="screen"` in RUNNING, QUESTION or PERMISSION; `turnSource` stays "screen" after the
  turn settles, so SETTLING and IDLE allow scroll), reconnecting. Reconnecting includes an attached
  connection whose binding check has not passed (`!gateTrusted`): `attach()` sets `client` first.
- **Back to the bottom before claudish types.** A submit snaps Claude Code's view to the bottom
  (measured) and `accept()` resets `scrollPos`. Claudish does not rely on that: when the view is
  not at `LIVE_BOTTOM`, `runAdmission` sends ctrl-End after its trusted-client wait and before the
  prompt, at most once per admission per connection (`Admission.liveBottomClient`); a failed or
  unconfirmed ctrl-End never blocks the prompt. `returnToLiveBottom` sends nothing on an
  unverified connection and leaves the position unchanged. Nor while a copy may be unread
  (`keysWithheld`: `unreadCopy` is set), and the admission does not ask for it while its own copy
  is being drawn (`awaitingDraw`): bytes sent then queue behind the unread tail and are read with
  it. The ctrl-End then goes at a later step of the loop, once the copy is resolved, which may be
  after the prompt is typed; the submit snaps the view to the bottom either way.
- **No key bytes while a copy may be unread.** With `unreadCopy` set, nothing but the clear of
  a settled copy (`sendClear`) is written to the pane outside a gated send: `scroll_session` is
  refused (`scroll_unavailable`, "an earlier prompt's copy may still be unread in the input
  box"), and an Escape (`key`: the dialog decline in `pump`, `menuCheck`, `panelStep`) is not
  sent; the decline and the panel retry on a later step, and `menuCheck` records
  `key_withheld:escape` and `menu_unverified` and sends no Enter (the highlighted item would
  run), so the admission expires at its deadline. A copy read whole (`unreadCopyReadWhole`)
  withholds nothing.
- **A screen-read turn never settles from a scrolled view.** A static scrolled view looks quiet.
  While a ctrl-End is in flight or the view is not at `LIVE_BOTTOM`, `evalScreenTurn` does not
  settle and (re)sends ctrl-End when none is out; the screen-settle quiet counts only from
  magmux's last ctrl-End confirmation (`scrollEndConfirmedAt`). A session never scrolled keeps its
  settle timing unchanged.
- **Costs, documented and not changed.** A scroll moves `aboveBoxChangedAt`, so path S (the 32 s
  quiet fallback) and corroboration can wait longer while someone keeps scrolling; path P
  (`turn_duration`) is unaffected. `get_diagnostics`' screen tail can show a scrolled view.

**Contract additions (additive in v1).** The `scroll` verb on both owners, the `scroll` capability
(appended to `CAPABILITIES`), `ScrollResult` / `TeamScrollResult`, and the code
`scroll_unavailable`.

## Replay panes

`replay_session` and `team(mode:"replay")` show a finished session's real interface, read only: a
pane of its own running `claude --resume`, read with `capture_session`, `resize_session` and
`scroll_session`, closed with `close_replay`. No path in claudish can send it text.

**A class of its own.** `ReplayPane` (`pane/replay-pane.ts`) implements `RegisteredPane` beside
`PaneSessionImpl`, not as flags on it. A session is a turn machine: its controller, gate poll,
follower and settle all exist to send prompts and judge turns, and each flag that turned one off
would be one more way to reach them. `ReplayPane` has no method that takes text; its only `send`
carries `planScroll`'s wheel bytes. It shares the reap (`pane/pane-reap.ts`) and the registry with
every other pane, and copies small parts of capture, resize, scroll and reconnect.

**No controller, no gate.** magmux is started without either, so `list` shows `input: null`. A wheel
`send` passes `noGate`. A replay never holds a turn, so there is nothing for the gate to decide.

**The environment is an allowlist.** `buildReplayEnv` keeps `HOME`, `PATH`, `USER`, `LOGNAME`, `LANG`,
`LC_ALL`, `LC_CTYPE`, `TZ`, `TMPDIR` and `CLAUDE_CONFIG_DIR`, then sets the shell shim's `SHELL`,
`CLAUDISH_PANE_CHILD=1`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`,
`CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1`, `CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING=1`,
`COLUMNS` and `LINES`. It does not start from `buildPaneEnv`, because that one removes names from the
parent's environment and a credential under a name nobody listed would pass through. An empty value
is dropped, so an inherited `CLAUDE_CONFIG_DIR=""` reaches the child as unset. `CLAUDE_CONFIG_DIR`
is replaced by the session's absolute config directory only when the value the child is actually
handed, resolved against the replay's cwd by `claudeCodeConfigDir`, names another directory
(`replayConfigDirOverride`); otherwise the raw value passes unchanged.

**Two switches keep plugin state out of the user's config.** `--bare` stops neither of these,
although its help says it does. On a config with no official marketplace, a replay's first start
installs it: 582 files, 14 MB under `plugins/`. Once a marketplace is installed, the "LSP plugin
recommendation" dialog is drawn over the conversation. It offers `typescript-lsp` when the resumed
conversation touched `.ts` files and the binary is on `PATH`, and the open then answers `boot_dialog`.
The marketplace switch stops the install. It does not stop the dialog for a user who already has the
marketplace. The recommendation's only off switch is `lspRecommendationDisabled` in `.claude.json`,
which a replay must not write. Disabling file checkpointing leaves the recommendation's file list empty,
so no file is matched, and it also stops an empty `file-history/<fork>/`. Claude Code still rewrites
`.claude.json` (start count, built-in plugin usage) and writes a backup of it on each start. No switch in
2.1.318 stops that. Measurements: the plugin section of the replay report.

**The argv is the turn barrier.**

```
claude --resume <id> --fork-session --session-id <fork> --bare \
  --setting-sources "" --strict-mcp-config --settings <json>
```

Three independent parts stop a typed prompt from reaching a provider, because a clean process
environment does not: Claude Code reads the `env` block of its settings after it starts, so a key in
`~/.claude/settings.json` starts a real turn from a clean process. `--setting-sources ""` closes every
settings file, including a provider switch a later Claude Code adds. `--bare` stops the login, the
Keychain and an `apiKeyHelper`. The allowlist covers the process environment. `--settings` carries the
user's `statusLine` and nothing else that is read from the user, so the interface keeps its status
line; the same JSON sets `wheelScrollAccelerationEnabled: false` and `tui: "fullscreen"`, neither
read from the user. Measurements: `ai-docs/reports/2026-11-05-replay-measurements.md`.

**The box is read before the dialog.** Ready is `inspectBox` reading `box` on a frame. Only a screen
with no box, unchanged for `DIALOG_STABLE_MS` (1 s), is named by `nameBootScreen`. A replay draws the
whole conversation, and a conversation can quote a dialog's text: read the other way round, a session
that discussed the trust dialog would refuse to open. The cost is that a dialog coexisting with a box
goes unseen, and none has been captured. A dialog is never accepted: the open answers
`replay_unavailable` with `boot_dialog` and leaves nothing. `REPLAY_READY_MS` (15 s) bounds the wait; a
slow pane still answers its `replay_id`, and the caller polls `capture_session`.

**Identity.**

| name | what | who holds it |
|---|---|---|
| `replay_id` | `replay-<16 hex>`, the only address a caller has | `ReplayManager`'s maps |
| target | the session's uuid, lowercase; a second open of it answers the same `replay_id` | `openByTarget` |
| fork uuid | minted per open, `--session-id`; names the only path a fork can write | the pane |
| pane id | `mintPaneId` kind `r`, the registry record | the registry |

A `replay_id` is not a session id. `send_input` refuses the shape before any lookup, and the session
tools that do not route it answer as for an unknown id.

**The fork record.** A fork that receives no prompt writes nothing, and the original transcript is never
written. The reap removes the fork's exact path, and the project directory only if it did not exist
before the open. Nothing lists a directory or guesses the newest file.

**Who removes it.** The replay's pane record and its watcher's argv (`$8`–`$10`) carry `fork`: the projects
root, the exact path, and whether the open created the project directory. `removePaneFiles` removes it
first and the pane record last, so whichever path verifies the replay's processes gone removes it: the
in-process reap on `close_replay`, on a replay that ends by itself, and on a clean server exit; the pane
watcher after a server SIGKILL (853 ms measured); the next server's startup sweep when the watcher was
killed too (2.8 s after that server started). A watcher killed between the two removals leaves the pane
record, so the sweep still finds the path. The path is checked in TypeScript (`isForkRecordPath`) and in the
watcher's shell (`fork_ok`): a root named `projects`, one `[A-Za-z0-9-]` segment, `<fork uuid>.jsonl`. The
sweep of an unreadable process table verifies nothing gone and leaves the fork record where it is.

**The working directory.** The session's own folder when it is still a directory, else the MCP server's.
An untrusted folder raises the trust dialog (cases L and L2), and a new scratch folder is untrusted by
definition, so the fallback is the folder the host already runs in.

**Lifetime.** A replay counts against the 48 panes and has the same watcher, record and sweep. A clean
server exit calls `beginShutdown` first, so an open between its awaits refuses before it registers;
`reapAllPanes` covers the rest. `close_replay` awaits the one reap and removes the entry; a pane that
cannot be verified gone answers `reap_unverified:true`. A replay that finishes by itself stays readable
with `final:true` until closed, and the oldest are dropped past `FINISHED_REPLAYS_MAX` (20), since a
screen can be 4 M cells and a caller may never close.

**Liveness.** `writerGone`, the transcript verbs' own rule, is the test (`replayTarget`,
`replayTargetOfTeamSlot`). A session read from disk answers `session_live` for 30 s after it finished,
and a live one until its reap verifies: a write after `final` is the case that rule guards against.

## Nothing outlives its owner (D15)

The reap itself is in `pane/pane-reap.ts` (`reapPaneProcesses`, `retryPaneReap`); `PaneSessionImpl` and
`ReplayPane` each hold only their timers and a `reapSubject`.

Three layers, because magmux is detached into its own session and a client disconnect has no effect
on its panes: without them a SIGKILLed MCP server would leave REPLs running and billing.

1. **The pane watcher.** One detached `/bin/sh` per pane whose stdin is a pipe from the owner. EOF
   on that pipe — the owner ended by any means, SIGKILL included, because the kernel closes its end —
   makes it verify and kill the pane group and magmux, then remove the files (`magmux-<id>.sock`,
   then `magmux-<id>.view` under the same path check, the record and both directories). A clean reap writes
   `done` and it exits without signalling anything. A pipe needs no polling and no owner pid that
   could be reused. The watcher is in its own session and never in the pane group, so a Ctrl-C, a
   group kill of the server or `close_pane` never reaches it. Values reach the script only as
   positional parameters, never interpolated. **Fd hygiene was a gate**: the design needs the write
   end to exist only in the owner. Measured under Bun 1.4.0 with `lsof`: each watcher's stdin is a
   socketpair whose far end only the owner holds — neither magmux nor a sibling watcher has it — and
   746 ms after an owner SIGKILL with two panes, no process and no file was left (the registry test
   asserts it, 955 ms in its own run). An earlier watcher took 7,548 ms, looping `while read` over a
   1,700-row `ps` with fixed sleeps; it now filters with awk and polls.
2. **Pane records and the startup sweep.** `<root>/panes/<paneId>.json` (0600) records the owner's
   pid and start time, the watcher, magmux and pane pids, the uuid and both directories. Before its
   first spawn on a root, a process sweeps it once (`ensureSwept`): records whose owner is dead and
   whose watcher is gone are killed after identity checks and removed; a recordless
   `magmux-c<pid>-*.sock` whose owner is dead is probed and cleaned. A recordless
   `magmux-c<pid>-*.view` goes when its owner is dead and its control socket is gone
   (`sweepRecordlessViewSockets`); one whose `.sock` survived stays with it. The same sweep removes
   the view transport's leftovers (dead endpoints, free `herdr/*.lock`, a dead relay's feed file;
   [`view-transport.md`](view-transport.md) § Failure modes and cleanup).

   **A process table without this process decides nothing.** Every table read maps a `ps` failure
   to `[]` (EPERM in a macOS sandbox that refuses the setuid `/bin/ps`, EAGAIN/EMFILE, `maxBuffer`),
   and an empty table reads as "owner dead, watcher gone". So the sweep checks
   `processTableTrusted` on each read and, when this process is absent, keeps the pane: no kill,
   no unlink. Measured 2026-10-21: in the madbench home sandbox a voter's nested MCP server ran the
   sweep on the shared root and deleted a live voter's launch dir and record about 4 s after it
   started. A nested MCP server also does not sweep at all: it registers no session tools and never
   spawns a pane.
3. **Shutdown hooks.** SIGINT, SIGTERM, SIGHUP and, for the MCP server, stdin EOF/close run the
   owner's `before` (the MCP server ends its session and team records there) and then reap every pane
   in parallel, then exit 128 + n (0 for stdin). `stats-buffer.ts` used to exit synchronously on
   SIGTERM from a module-load listener before any record was ended; `signal-owner.ts` now lets the
   pane registry claim the exit.

The tmux or herdr panes opened for `visible` sessions are not panes of this file and are outside these
layers: they are closed in the same `before`, after their mark was read back, and a viewer whose
server died ends by itself ([`view-transport.md`](view-transport.md) § Visible panes).

**Identity before every signal.** A bare pid is never signalled unless it is this process's own
unreaped child (magmux and the watcher, through their `ChildProcess` handles, which Node refuses to
signal once reaped). magmux is identified by `--id <paneId> --sock-dir` in its command line — the id
is unique, so a reused pid cannot match. The pane group is identified by a (pid, start time) member
recorded while the group's identity was verified (a member's argv contained `--session-id <uuid>` or
`<ctl>/pane-launch.sh`): a pgid is not reused while any member lives, so the check holds even when
only an unidentifiable grandchild is left. Every table read is one `LC_ALL=C ps -ax -ww -o
pid=,ppid=,pgid=,lstart=,command=`, and every `ps` on the reap and registry paths is ASYNC: a
synchronous `ps` polled every 25 ms by concurrent reaps stalled the event loop long enough for magmux
to drop our sockets as slow consumers (seen as `delivery_failed` and missed activity).

**The reap**, one shared promise per pane: refresh the verified group; `close_pane {force:true}`
and wait for `pane_closed`; wait for magmux to exit, else SIGTERM then SIGKILL through its handle;
then the **group backstop** — SIGTERM, then SIGKILL, `-pgid` while the group check passes. `force:true`
is not enough on its own: magmux kills the group only while the pane leader is unreaped, so bun,
claude and a Bash-tool grandchild survive it. Measured with a fake child that traps SIGTERM: magmux's
forced close sends the pane SIGHUP and kills it before the backstop is needed. Only after the group
and magmux are verified gone are the sockets (`.sock` and `.view`, `removePaneFiles`), record and directories removed and the watcher told
`done`; otherwise the record keeps `reapFailed: true`, the watcher stays (it finishes the job when the
owner ends), `reap_unverified` is recorded and the registry retries every 2 s. Worst case ≈ 12 s;
`cancel` returns before the reap finishes. The shutdown reap is the same in parallel with short
timeouts, ≈ 3 s for any number of panes.

**The limit.** At most `MAX_LIVE_PANES = 48` live panes per user, counted across every claudish
process from the pane records (one pty and ≈ 15 MB each; `kern.tty.ptmx_max` is 511). An owner
reserves N panes before a run's spawn loop; each start consumes one, whether it succeeds or not.

## magmux socket traps

- **Always pass `--sock-dir`**, and strip `MAGMUX_*`: an inherited `MAGMUX_SOCK_DIR` moves the
  socket (measured). An invalid `--id` is IGNORED, with a stderr line, and magmux binds under its pid;
  an unusable `--sock-dir` / `MAGMUX_SOCK_DIR` exits 1 with `magmux: --sock-dir "<dir>": <reason>`
  (or `magmux: MAGMUX_SOCK_DIR "<dir>": …`), and a failed bind prints `magmux: socket <path>: <err>`.
  All three on stderr are fatal (`FATAL_MAGMUX_STDERR`, `pane_lost`). Ids are validated client-side
  (`[A-Za-z0-9_-]{1,64}`, not all digits — an all-digit id collides with a pid socket).
- **A socket path may be any length.** magmux ≥ 0.18.0 binds and dials a socket deeper than
  `sun_path` (104 bytes on darwin, 108 on linux), so `CLAUDISH_PANE_ROOT` can sit anywhere, such as
  inside a sandbox's home. `sockPathOf` (`process-identity.ts`) is the one place the path is built.
- **`--id` sockets are never reaped after a SIGKILL** (seven stale ones were found during research).
  claudish unlinks its own sockets, `.sock` and `.view` alike, and the sweep cleans recordless ones.
- **EOF is not death.** magmux keeps its panes when a client leaves, and it closes slow subscribers
  on its own. A dropped connection is redialled with backoff while the magmux process lives
  (`socket_reconnected`), every attach re-subscribes (`capabilities`, `watch`, `list`), and while
  disconnected the pane's liveness is `kill(panePid, 0)` every second. Only the magmux PROCESS dying
  without an `exit` for the pane is `pane_lost`. Twenty consecutive ENOENT dials record `socket_lost`.
- **claudish owns `seq`.** magmux's frame `seq` restarts at 1 whenever its framer is recreated — on
  every reconnect (measured `1K 2 3 4K 1K`) — so it cannot back `capture(since_seq)`. One persistent
  `watch {mode:"frames", fps:4}` per pane feeds an in-memory screen whose `seq` is 0 until the first
  frame and then grows by one per visible change (text, spans, cursor, alt screen, size) for the
  pane's life. `capture` and `capture_session` are memory reads. `aboveBoxChangedAt` moves only when a
  row ABOVE the input box (located by the cursor) changes, so the status line ticking under the box never holds a quiet window
  open. 4 fps (research recommended 2–4) halves boot, witness and settle latency at no idle cost.
- `assertMagmuxAvailable` requires `magmux --version` ≥ `MIN_MAGMUX_VERSION` (0.20.3, the first
  release that reports a send it stopped partway, "Prompt delivery"; 0.20.2 the first that never
  retypes; 0.19.0 brought the read-only
  `--view-sock` socket, 0.18.0 the deep socket) and on
  the 0.x line; cached per binary. Without an explicit binary it walks every candidate (bundled
  `native/`, `@claudish/magmux-*`, `PATH`) and takes the first that passes ([`view-transport.md`](view-transport.md)).
  It is also above the transcript
  binding, which needs 0.17.0, not the gate alone: 0.16.0 had the gate but bound it by discovery.
  Every connect re-checks `capabilities` (`protocol: 1`, version ≥ `MIN_MAGMUX_VERSION`) and then
  the binding (`list`). No usable magmux is refused with `magmux_unavailable: no usable magmux;
  panes need a 0.x release >= 0.20.3 (…): <path> reports <v>, …; upgrade: brew upgrade
  MadAppGang/tap/magmux`; claudish never falls back
  to the box-reading path or to print mode: one validator per fact. The release job bundles the
  magmux pinned in `.github/magmux.env` (v0.20.10), `bun run test:macos` runs the pane suites against that pin,
  and release.yml checks the pin against `MIN_MAGMUX_VERSION`.
- **The `--version` probe must settle on its own deadline, never on the child's exit.**
  `assertMagmuxAvailable` shares ONE in-flight probe per binary with every caller, so a probe that
  never settles hangs every later `create_session` and team run in the process (a long-lived MCP
  server for its whole life; CI shard pane-1of6 for 15 minutes, run 39713744446). execFile's
  `timeout` does not bound it: it sends SIGTERM and then waits for the child to close, and a stand-in
  that ignores SIGTERM held the probe 20 s on bun 1.3.10. `runMagmuxVersion` therefore keeps its own
  5000 ms timer: on expiry it rejects `magmux_unavailable: <path> --version failed: no answer in
  5000 ms`, SIGKILLs the child and destroys its pipes (a grandchild may still hold them). The shared
  entry is cleared on settle, so the next caller probes afresh; only successes are cached. Any new
  per-process latch on a child process needs the same rule.
- **Latent, outside this driver:** `team-grid.ts` (CLI `--grid`) does not pass `--sock-dir`, so an
  inherited `MAGMUX_SOCK_DIR` would move its socket (F7).

## Bounds (D9, D10)

- **`team(mode:"run")` returns once every slot has left STARTING**: its prompt was accepted
  (RUNNING) or it failed boot or admission. Bounded by boot 90 s + admission 30 s = 120 s: every admission attempt is sized so its
  client timeout ends by the 30 s deadline ("Delivery mechanics"), and a longer wait for a record
  (*The record wait*) ends by the same 120 s from the session's start. With the fake child the gate is
  ready 3.9–4.2 s after spawn (it waits magmux's 3.5 s boot floor; the fake never resets stdin);
  1.2–1.9 s to RUNNING was measured before the gate. The dev plugin's team gate polls until no slot is RUNNING, so
  a slot still STARTING on its first poll would end the gate with zero ballots. Slots of one run spawn
  300 ms apart, so N REPLs do not write `~/.claude.json` in the same instant.
- **No claudish timer ends a team slot after its prompt was accepted.** Boot and admission bound
  only the time before any work exists. Stop hooks and background agents are waited for without a
  bound. An MCP session's `timeout_seconds` is the caller's own deadline and the only
  post-acceptance timer. See [`team-lifecycle.md`](team-lifecycle.md).

## The phase table

`pane/slot-state.ts` is a transition table over internal phases; `wireState()` is the only place a
phase becomes a contract `SlotState`. Illegal transitions are refused and recorded, never thrown;
terminals absorb, so a late pane `exit` cannot overturn a CANCELLED or TIMEOUT.

| phase | wire state | leaves by |
|---|---|---|
| BOOTING | STARTING | gate `ready` (IDLE, or ADMITTING with a queued prompt); a boot dialog off the safe list (or a safe one still drawn after its press) → DIALOG when `dialogAnswerable`, else FAILED `first_run_dialog` / `boot_blocked`; vim mode, an unreadable dialog, 90 s → FAILED; binding check failed → FAILED `pane_lost` |
| DIALOG | AWAITING_DIALOG (activity `dialog`) | the caller's answer, the gate turning ready, or another screen static for 5 s → BOOTING with the boot clock restarted; no timer |
| ADMITTING | STARTING for the prompt the session was created with, else RUNNING | gate `ok` with history evidence, or the witness → RUNNING; a stop row (vim mode, boot dialog, `bad_request`, an unexpected code), a panel command, or 30 s (with Enter pressed and no proof, the end of the record wait) → FAILED `prompt_not_accepted` / `first_run_dialog` (created prompt) or back to IDLE with `send_not_accepted` (a later send); an unaccepted hook injection in a one-shot session → SETTLING (`hook_admit_abandoned`), which concludes on the chain so far |
| RUNNING | RUNNING | question → QUESTION; permission → PERMISSION; `decide` → IDLE (`continue`) or COMPLETED / EMPTY / FAILED; with a hook binding and idle work, `settle_hold` → SETTLING |
| SETTLING | RUNNING (activity `hook`) | only with a hook binding: the settled turn is recorded and `sessionIdle` runs. `hold_inject` → IDLE (an injection is admitted next); `hold_rewake` → RUNNING (same turn); `turn_continue` → IDLE; the verdict → COMPLETED / EMPTY / FAILED. See [`hooks.md`](hooks.md) |
| IDLE | AWAITING_INPUT | queued send → ADMITTING; background re-wake → RUNNING (same turn); clean exit after `/exit` or ≥ 1 settled turn → COMPLETED |
| QUESTION | AWAITING_INPUT | the tool resolves → RUNNING; `onBlocked` verdict → FAILED |
| PERMISSION | AWAITING_PERMISSION | same as QUESTION |
| every live phase | — | pane exit or magmux death → FAILED (`agent_rejected`, `child_exited`, `pane_lost`) unless the current turn's own evidence settles it (path X); cancel → CANCELLED; timeout → TIMEOUT |

`initialDelivery` is keyed on the delivery, never the turn index, so a promptless session's first
send goes AWAITING_INPUT → RUNNING and never back to STARTING. `onTransition` reports the NET wire
change of one event-processing step, synchronously and before any frame: a turn that settles with a
send queued (RUNNING → IDLE → ADMITTING in one step) reports nothing and opens no wait. Policy is the
owner's (D8): `decide(turn)` and `onBlocked(block)`.

## The mod contract, version 1 (frozen)

A peer's Claude Code mod polls claudish at about 1 Hz to draw every slot and session. Its wire
types live in **`pane/contract.ts`**, the single source; within version 1 no field changes meaning or
type and new fields may only be added.

- `SlotState` is a closed set of eleven: STARTING, RUNNING, AWAITING_INPUT, AWAITING_PERMISSION,
  AWAITING_DIALOG (non-terminal), COMPLETED, FAILED, CANCELLED, TIMEOUT, EMPTY, SHAPE_MISMATCH
  (terminal). AWAITING_DIALOG (a boot dialog waiting for the caller; the row's additive `dialog`
  and `dialogs_driven` fields) was added within v1 the same way: a reader that does not know it
  reads it as not finished.
  `FailureReason` is a closed set of sixteen, produced by both owners; `conversation_left` (the user left
  the session's conversation in its pane) was added within v1. SHAPE_MISMATCH (a team slot
  whose answer missed `require_pattern`, reason `shape_mismatch`; a session never reaches it) was
  added within v1 with no version bump, as `resize` and `allowance` were: the installed mod
  declines any answer whose `contract_version !== 1` (see the `allowance` capability below), so a
  v2 would blank every user's run band. `CONTRACT_VERSION` stays 1.
- **Readers use explicit lists.** Every reader of `state` decides "finished" from its own list
  of terminal states (claudish's `herdr/app-mod/model.ts` `isFinished`, `runs.ts`,
  `herdr/state-map.ts`, and the external status mod), so a `state` value a reader does not know
  reads as NOT finished. A new terminal state therefore ships after the readers know it, reader
  first: within v1 and with no version bump, as SHAPE_MISMATCH did.
- A `SlotRow` per team slot is also the base of every `list_sessions` row: state, reason, tokens in
  and out, `cost_usd` (always null for native Claude routes — Claude Code's own cost is API-rate
  pricing, fictional spend for a subscription user; D12), tool calls, turns completed,
  `last_activity_at`, `idle_seconds`, `activity` (`thinking`, `background`, `finishing`, a tool name,
  `AskUserQuestion`, `hook` while a settled turn's hooks run; unknown values mean busy) and `pane`.
  `hook` needed no version change, because an unknown value already meant busy.
- `reason_detail` (added within v1, 2026-10-16) is one line, at most 160 characters, saying why
  `reason`: for `api_error` the provider's `error.message` from the LAST record of the upstream-error
  capture (`errors/<slot>-upstream.jsonl` for team, `upstream-errors.jsonl` for a session), else the
  child's API-error text with claudish's "The turn ended in an API error (status N): API Error: N"
  boilerplate stripped; for every other reason, the first line of the verdict's detail (the dialog or
  screen text of `boot_blocked` / `first_run_dialog`, the question of `blocked`, the exit line of
  `child_exited`, the refusal of `agent_rejected`). Null on every non-terminal state, on COMPLETED,
  and when nothing readable exists. Only `error.message` is ever lifted from an upstream body —
  bodies carry `user_id`. One pure function, `reasonDetail()` in `pane/reason-detail.ts`, computes
  it for both row builders (`toSlotRow` / `teamRunRowFromDisk` and `sessionRowOf`); the capture file
  is read (16 KB tail) only for a terminal `api_error` row.
- `recent` (added within v1, 2026-10-17) is the last 20 steps of the current turn, oldest first,
  each `{at, kind, tool, summary}`: one per main-chain assistant block after the witness (text,
  thinking, tool_use; an AskUserQuestion tool_use is `kind:"ask"`), `at` the record's own
  timestamp. It exists so the mod can draw a running line (a badge, the step's words, and its
  duration to the next step's `at`) without polling fast enough to see every step: at 1 Hz,
  `activity` alone drops any tool shorter than the poll interval and can say `Bash` but never
  which command. The summary is ONE line, at most 100 characters, from ONE named input field
  (`file_path` for Read/Edit/Write, the first line of `command` for Bash, `pattern` for
  Grep/Glob, `query`, `url`, `description` for Task/Agent, the first question for an ask, the
  first line for text and thinking; empty for any other tool), and it goes through
  `redactSecrets`: a Bash line or a url can hold a token. Nothing from a tool result is ever
  read. Paths keep the home directory, unlike `report_error`'s sanitizer, because the rows never
  leave the machine. Null before the first step and on rows built from disk (no live follower,
  as for `activity`); kept after the turn settles until the next turn opens. `pane/slot-steps.ts`
  (`stepOf`), fed by `applyAssistant` in `pane/transcript-follower.ts`.
- `agent_requested` and `agent` (added within v1, 2026-10-23, MTL-231) say which subagent a slot
  runs, as two plain values with no "applied" verdict between them. `agent_requested` is the value
  of the last `--agent` in the child's final flags (`requestedAgentOf`): `buildChildClaudeFlags`
  has already folded the `agent` argument and any `--agent` in `claude_flags` into one pair, so the
  flags are the one source. `agent` is the latest `{"type":"agent-setting","agentSetting":…}`
  record of the child's OWN transcript. Claude Code writes it at line 2, before the first prompt,
  and repeats it during the session, so `applyRecord` reads it before any turn is open and the last
  one wins. Null means the transcript has none: no agent, a refused agent (`agent_rejected`: the
  child exits before writing one), or not written yet. The pair is the mod's whole test: requested
  and loaded agree, or `agent` is null and `reason` says why. Unlike `recent`, both survive on rows
  built from disk: team `status.json` and session `meta.json` carry `agentRequested` and `agent`,
  and `spawn.json` carries `agentRequested` when there is one.
- `task_type` (added within v1) is the kind of work the caller said this is: the `task_type`
  argument of `team` (`run`, `judge`, `run-and-judge`) or `create_session`, a short word matching
  `^[a-z][a-z0-9-]{0,23}$` (`research`, `plan`, `debug`, `judge`, `implement`). claudish does not
  interpret it; it exists so a viewer can say what each run was for beside its agent. Anything
  outside the pattern is refused `invalid_args` before anything starts; absent is null. Every slot
  of a team run carries the run's value (the judge sub-run too). It survives on rows built from
  disk: team `status.json` has a top-level `taskType`, session `meta.json` and `spawn.json` carry
  `taskType`.
- Verbs: `team(mode="list")` → `{contract_version, capabilities, runs}`; `team(mode="status")` adds
  `contract_version`, `capabilities` and a `run` row to its payload; `team(mode="cancel")` and
  `cancel_session` return per-slot `{state, changed}`; `team(mode="capture")` and `capture_session`
  return the screen at its current size `{seq, cols, rows, cursor, lines, final, spans?}` or
  `{unchanged:true, seq, final}` when `since_seq` is current; `team(mode="resize")` and
  `resize_session` return `{…, cols, rows, changed, seq, pending?}` ("Terminal size");
  `team(mode="scroll")` and `scroll_session` return `{…, seq}` ("Scrolling the child's view");
  `team(mode="transcript")` and `transcript_session` (verb H, capability `transcript`, MTL-373)
  return `{…, cursor, lines, more, final}`, the conversation from the child's transcript as
  `{kind, text, cont?}` lines (`user`, `assistant`, `tool`, `task_file`, `system`, `error`; a
  reader shows an unknown kind as plain text), at most 200 lines and 32,000 bytes per answer, a
  `cont` chain continuing in order into the next answer. They read files only and keep answering
  after the session finished, from its record on disk (`mcp-sessions.md`, `transcript_session`).
  `team(mode="replay")` and `replay_session` (verb I, capability `replay`) return
  `{replay_id, seq}`, and `close_replay` returns `{closed:true, reap_unverified?}` ("Replay panes").
  Errors are a JSON `ContractError` (`unknown_run`, `unknown_slot`, `unknown_session`,
  `invalid_args`, from `resize` only `resize_unsupported`, `delivery_unavailable`, from
  `scroll` only `scroll_unavailable`, from the replay opens only `replay_unavailable` with
  `reason` (`session_live`, `no_record`, `spawn_failed`, `boot_dialog`), and from `send_input` only
  `replay_read_only`); the transcript verbs add no code.
- `run_id` (`<team_session_id>-<base36 start ms>-<6 hex>`) addresses one run even after a newer
  run reused its path, while the server retains it (30 minutes after it settles, at most 20 settled
  runs). A path holds at most one ACTIVE run.
- `contract_version: 1` and `capabilities` let the mod tell a pre-contract claudish from an
  unreachable server without parsing prose.

### The `allowance` capability (additive within v1)

The allowance band (multi-subscription pools, `accounts.md`) reaches the mod through one more
read-only verb. `CAPABILITIES` (`pane/contract.ts`) lists `"allowance"` in the same change that
registers `allowance_status` (`mcp-server.ts`), and never without it: announcing a capability whose
verb is unknown would send every mod into the unsupported state for nothing. Every v1 answer's
`capabilities` now carries it (`list_sessions`, `team` list/status).

- **No version bump.** The installed mod (`claudish-source.ts` `classify`) declines any answer whose
  `contract_version !== 1`, so a v2 would blank the run band for every user on plugin 2.10.x. The
  capability is additive, as `resize` was; the plugin bumps its own version (2.11.0) instead.
- **Verb:** `allowance_status({provider?: "codex", horizon_hours?: number})` →
  `{contract_version: 1, capabilities, allowance: AllowanceReport | null, reason?: string}`.
  `AllowanceReport` is the zod schema `claudish.allowance.v1` in
  `auth/accounts/allowance-report-schema.ts` (`allowanceStatusAnswerSchema` for the whole answer),
  the same report `claudish usage codex --forecast --json` prints. `allowance: null` carries a one-line
  `reason` (no account pool for the provider, the report failed). Fields are only ever added. It
  is in the `agentic` group (so in the default `all`) and NOT in `NESTED_MCP_TOOL_NAMES`. Bad
  arguments (`provider` other than `codex`, `horizon_hours` outside 1–168) are a JSON
  `ContractError` `invalid_args`.
- **Model-visible.** The answer reaches the model as a tool result: it carries no project, and a
  session id is at most 8 characters (the schema rejects a longer one). The tool description says it
  reports local usage of this machine's claudish sessions.
- **Discovery lifecycle, independent of runs.** The run poll asks list answers only while a run is
  watched, so a session that never delegates would never see the capability. The allowance poll
  therefore has its own lifecycle:
  1. On mod load and on every claudish MCP server (re)connect, call `allowance_status` once.
  2. The tool is unknown, the call errors, or `capabilities` lacks `allowance` → state
     `unsupported`: band hidden, re-probed only on the next reconnect (logged as a decline).
  3. Supported → poll every 60 s, backing off to 5 min while `status` is `insufficient-evidence`
     (or `allowance` is null), and stopping while the server is disconnected.
  4. A list answer that announces `allowance` (a run being watched) moves `unsupported` → probe at
     once.
- **Decoding, mod side.** A closed-set check on `level`, finite numbers, every string through
  `sanitize`, and `trajectory.spark48` drawn only when every character is in the `sparkline` glyph
  set `▁▂▃▄▅▆▇█▒▓┊` and space (the schema enforces the same set). The band shows only while an alert
  is ≥ `warn`.
- **Golden answers.** `auth/accounts/allowance-status-golden.ts` holds the three answers the magus
  plugin's `fake-claudish.ts` replays verbatim: `GOLDEN_ALLOWANCE_WARN` (band shown),
  `GOLDEN_ALLOWANCE_NO_EVIDENCE` (`insufficient-evidence`: hidden, 5 min back-off) and
  `GOLDEN_ALLOWANCE_UNAVAILABLE` (`allowance: null`). The unsupported case is the MCP client's
  unknown-tool error, not an answer of ours. A contract test validates each golden against the
  schema, so the fake cannot drift from the server.

## Where to look

| file | what |
|---|---|
| `pane/pane-session.ts` | `PaneSession`, `startPaneSession`: spawn order, the binding check, the gate poll, boot, the admission loop, settle, exit path, reap |
| `pane/input-gate.ts` | the gate adapter: `classifySendReply` (reply → closed `SendOutcome`), `parseGateInput`, `parseGateBinding`, `sendBudgetMs` (magmux's `SendBudget`); pure, translation only |
| `pane/gate-binding.ts` | `checkGateBinding`: pane 0 declared, gated and bound by name to this session's id and transcript |
| `pane/box-locate.ts` | `locateBox` / `inspectBox`: the input box from the cursor row, no width test |
| `pane/settle-rule.ts` | the pure P/I/S/X/L decision, gate corroboration and its 32 s grace, `SECONDARY_QUIET_MS` |
| `pane/user-pane.ts`, `pane/user-keys.ts` | the user in the pane: who has the box, what a verdict waits for; their keys on their way in |
| `pane/transcript-follower.ts` | the turn-scoped reducer: witness, waking records, background balance, read coverage, answer start |
| `pane/screen-model.ts`, `pane/screen-classifier.ts` | frames → screen with our `seq`; dialog text, boot screen names, working row, degraded answer |
| `pane/pane-size.ts` | launch size, the resize clamp (magmux's limits), `RESIZE_QUIET_MS` |
| `pane/prompt-delivery.ts` | delivery by kind, the turn file, line splitting |
| `pane/pane-launch.ts` | root, ids, environment, launcher, shim, flag check, magmux check, spawns |
| `pane/process-identity.ts` | the identity predicates (`viewSockPathOf`, `isPaneViewSockPath` included) and the generated watcher script |
| `pane/view-socket.ts` | the two-socket check before a `.view` path is published ([`view-transport.md`](view-transport.md)) |
| `pane/pane-registry.ts` | records, the cross-process limit, shutdown hooks, the sweep |
| `pane/pane-reap.ts` | the reap every pane shares: `reapPaneProcesses`, `retryPaneReap`, the identity checks before each signal |
| `pane/replay-pane.ts` | `ReplayPane`, `startReplayPane`: a read-only pane on a finished session, box before dialog |
| `mcp-session/replay-manager.ts` | `ReplayManager`: the replay id maps, classification, shared opens, the bound on finished replays |
| `pane/child-env.ts` | the pane child: snapshot, cwd, pane-child refusal; `inMcpSession`/`isPaneChild` and the nested refusal |
| `mcp/nested-mode.ts` | the nested MCP tool list and instructions |
| `pane/contract.ts` | the frozen mod contract v1 |
| `auth/accounts/allowance-report-schema.ts`, `auth/accounts/allowance-status-golden.ts` | the `allowance` capability's answer schema (`claudish.allowance.v1`) and its golden answers |
| `pane/session-registry.ts` | the child's session-registry record, by session id (telemetry, and the decisions in its section) |
| `scripts/boot-canary.ts` | boot every spawn shape against one Claude Code binary; `bun run test:macos` boots it on macOS (the pinned release), the only Claude Code boot check |
| `scripts/pane-drive.ts` | drive one session from the command line (`--fake <scenario>` for the hermetic fake) |

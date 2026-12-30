> Both env levers, why the status line reports the ENFORCED window, and local-model context accounting.
>
> Extracted from `CLAUDE.md` (v7.64.0). Indexed in [`README.md`](./README.md).

# Context Window and Auto-Compaction (v7.24.0+, status line v7.28.0+)

Claude Code resolves its compaction point as `min(CLAUDE_CODE_AUTO_COMPACT_WINDOW, maxContextTokens(model))`, and `maxContextTokens` falls back to a hardcoded **200,000** for any model name it does not recognise — which is every model claudish proxies. Setting only the first lever therefore accomplishes nothing: the real window is accepted and then thrown away by the `min()`. `resolveContextWindowEnv()` (`claude-runner.ts`) sets **both**, and Claude Code honours `CLAUDE_CODE_MAX_CONTEXT_TOKENS` only for model names not starting with `claude-`, i.e. exactly the pure-proxy case.

**`CLAUDE_CODE_AUTO_COMPACT_WINDOW` has a ceiling of 1,000,000.** Claude Code clamps a larger value and prints `... is too large, so Claude Code treats it as the 1M maximum` on every launch (measured on 2.1.304 with catalog windows of 1,050,000 and 1,007,997). claudish sends `min(window, MAX_AUTO_COMPACT_WINDOW)`, which moves no compaction point. `CLAUDE_CODE_MAX_CONTEXT_TOKENS` raised no warning at the same values and keeps the real window.

**The env is read at SPAWN and never revisited.** A long-running claudish process keeps whatever window it was launched with; upgrading the package on disk does nothing for a live session. Diagnosing this is easy once you know the tell: inside ONE pre-fix process, subagents pinned to `model: "opus"` (a name Claude Code knows as 1M) compact at ~340K while the main thread on the proxied model compacts at ~170K. Ground truth is `compactMetadata.preTokens` in the Claude Code transcript.

**The status line reports the ENFORCED window, not the spec window.** `TokenTracker.writeFile` derives `context_left_percent` from `inputTokens` alone — folding in the session-CUMULATIVE `outputTokens` made the value decay with session AGE and pin at 0 forever once lifetime output passed the window (measured: input 94,018 of a 372,000 window reporting 0% left). Both generated status-line variants then recompute against `min(spec window, CLAUDE_CODE_MAX_CONTEXT_TOKENS ?? 200000, CLAUDE_CODE_AUTO_COMPACT_WINDOW)` and render `18% (164k/200k of 372k)` when those disagree, so a clamp is visible on day one instead of costing days of half-context work.

The status line is a generated **shell one-liner** (and a generated JS file on Windows), so TypeScript cannot catch a typo in it — test the generated artifact by executing it (`status-line-context.test.ts`). The token file's path is ONE rule, `resolveTokenFilePath` in `session/token-file.ts`, used by the tracker that writes it, the status line and the end-of-session summary: an ASSIGNED `CLAUDISH_TOKEN_FILE` (a team slot's or MCP session's own path; tests use it too), else `<home>/.claudish/tokens-<port>.json` with `<home>` read `$HOME`-first — Bun's `os.homedir()` ignores a runtime `HOME`, so a tracker that called it wrote a file the summary never read under a redirected HOME. claude-runner publishes the session's file to Claude Code as both `CLAUDISH_TOKEN_FILE` and `CLAUDISH_PUBLISHED_TOKEN_FILE`; when a claudish started from that session's Bash tool sees the two equal, the file is its parent's status-line file, not an assignment, and it keeps its own (sharing one made each status line show the other's model and cost). Bash integer division truncates where JS `Math.round` rounds, so the bash variant uses `((x*200/w)+1)/2` to keep both platforms on the same number.

## Bare-name context-window lookup

`resolveLocalContextWindow` routes a bare name first, then asks discovery and the slim
catalog for the primary hop's wire id on that provider. The canonical model id can differ
from the served id (`muse-wonder-full` → `muse-wonder-full-1.0`); discovery keyed by the
canonical id misses the account's served window. A slim-catalog miss by wire id still tries
the canonical model id, so canonical-keyed windows remain available.

## The Codex account's window

The ChatGPT backend gives an account a smaller window than the same model has on the OpenAI
API. The cloud models catalog has no window on its `openai-codex` connections, so a lookup there
answers the model's own (API) window, and Claude Code compacts too late. The account's
`GET /codex/models` publishes the real one, in the field `CONTEXT_WINDOW_FIELD` names
(`codex-models-discovery.ts`): the normal window, not the maximum published beside it. The memo
is per account, so a window never comes from another account's list, and a row is matched by the
exact wire id (`codexWireSlug`): a variant row (`<id>:tee`) sizes only itself.

- **Launch** (`readCodexLaunchAccount`). For an `openai-codex` main-thread model,
  `computeMainThreadContextWindow` reads the list of the account the pool would select, once for
  all models of the launch. `AccountPool.peekSelectedToken` chooses as `acquire` does and
  selects nothing: no active account, no lease failure. An exchange it really sends is stamped as
  the account's re-auth attempt, so the next request does not repeat a retry that just failed.
  Login and list together wait at most `LIVE_DISCOVERY_BOUND_MS`. Past it, or on any failure, the
  catalog's window answers. The Keychain is read without blocking (`readNonBlocking`), or the
  bound's timer could not fire while `security` waits. Past the bound no further account and no
  list is asked; a list already asked still fills the memo, and an exchange in progress ends and
  is saved.
- **Status line** (`OpenAICodexTransport.getContextWindow`). Each sign of a request notes its
  account and starts that account's list read without waiting for it. `ComposedHandler` takes
  the window after the sign, and again when a turn moves to another account. With no window known
  for that account, neither its own nor the catalog's, the transport answers undefined and the
  model adapter's value is back; 0, from any other transport, keeps the window shown.
- **API key.** The catalog's window stays, and no list is read.

A fresh list (1 h) or a failed read less than 60 s old with the same bearer starts no request.
Only a request's failure starts that 60 s wait: code mode and `#fast` need the same list, so after
a failed launch read the first of them asks once itself (`forLaunch`). A failure
marks no login and moves no request: the list decides only a number. The launch reads the
selected account's stored login once, earlier than the first request would and into the same 3 s
memo, and refreshes an expired token there; a request reads no login it did not read before.

Limits: the first turn on an account whose list has not come yet shows the catalog's window.
Claude Code keeps its launch window even when a later request moves to an account with another
one. Two requests at the same time on two accounts can show each other's window in the status
line. A login without a ChatGPT account id keeps the catalog's window, because its list cannot be
tied to an account. A model replaced by `--model-params`, and a name the catalog maps to another
model while a handler lives, are sized by the configured name. The opt-in `ebr` and `lookahead`
strategies rank by the request's thread and size, which no launch has, so they can choose another
account than the launch read. A Keychain write, needed only when the launch refreshes an expired
token, still blocks, so a Keychain that answers the read and then hangs on the write can exceed
the bound. `--probe` and the `/model` rows still print the catalog's window.

A user who wants a larger window sets both `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and
`CLAUDE_CODE_AUTO_COMPACT_WINDOW`: `resolveContextWindowEnv` keeps a value the user set, and with
only one set the other still holds the account's window, so the smaller wins.

## Context Tracking for Local Models

Local model APIs (LM Studio, Ollama) report `prompt_tokens` as the **full conversation context** each request, not incremental tokens. The `writeTokenFile` function uses assignment (`=`) not accumulation (`+=`) for input tokens to handle this correctly.

## Known limits

- Claude Code is not told the window of `ollama@` or of a model named by its web address. An exact small one makes it compact until it stops: at 32,768 it gave up after three compactions, and at 8,192 it sent nothing (measured on Claude Code 2.1.358). claudish's own count still uses the window Ollama states.

## LM Studio's window

LM Studio's `/api/v0/models` gives a loaded instance a `loaded_context_length`, and that is the only window claudish reads. `max_context_length` is the most a model supports, and a load can use less (measured: 213,176 loaded of 262,144). A model with no loaded instance takes `unknownContextWindow` from its provider definition, 64,000. The launch path does not ask the cloud models catalog for this provider, because the vendor's published window does not describe a local load. `LocalTransport` applies the same rule, so the status line agrees with the launch.

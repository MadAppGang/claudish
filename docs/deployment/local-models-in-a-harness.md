# Local models in a Claude Code harness, through the hub

How to run a self-hosted model as the model of a Claude Code session or of a `claude -p` call. Decision of the maintainer, 2026-12-29: the three small local models are served **by claudish**, harness use included. A caller names the model at the hub and never calls the engine's port.

## Which model to take

| Model name to pass | Engine | Context window | Harness use |
|---|---|---|---|
| `swift-1.5-27b` | Muse Glimmer 1.5 30B, myia-ai-01 | 262 144 | **yes**: a normal harness fits |
| `frognano@sensenova-9b` | SenseNova 9B, myia-po-2025 | 65 536 | **yes, with a thin harness** (command below) |
| `mellum@mellum-12b` | Mellum 12B, myia-po-2026 | 131 072 | **not before 2027-01-02**: a trial of another model holds the engine until then |

- `mini` and `frognano-4b` are older names of the SenseNova engine. They still answer.
- `mellum-12b` without its prefix is refused (403), although the hub lists it. Keep the `mellum@` prefix.
- These models cost nothing per token, but the hub sends each engine few requests at once: 12 for Muse, 8 for SenseNova, 2 for Mellum (`maxConcurrency` of the endpoint at the hub, 2026-12-30). Another node has its own limits. Muse also serves the haiku role of eight machines.

## The command

Claude Code assumes a 200 000-token window for a model it does not know. On SenseNova, set the real one, and load few tools:

```bash
CLAUDE_CODE_AUTO_COMPACT_WINDOW=60000 CLAUDE_CODE_MAX_OUTPUT_TOKENS=4000 \
claude -p "<task>" --model frognano@sensenova-9b \
  --tools "Read,Write,Edit,Grep,Glob" --allowedTools "Read,Write,Edit,Grep,Glob" \
  --strict-mcp-config --disable-slash-commands --no-session-persistence \
  --output-format json < /dev/null
```

The seat's usual hub settings (`ANTHROPIC_BASE_URL` and its key) apply unchanged. With these flags a turn costs about 23 000 tokens. A full fleet harness starts between 57 000 and 99 000 tokens and does not fit in 65 536.

For Muse, change only the model name. The two variables are then optional.

## What was measured

From myia-po-2025 on 2026-12-30, five small tasks in the real harness, each checked by a script: count lines, edit one value, find a file, fix a function, convert YAML to JSON.

| Model | Correct | Time per task |
|---|---|---|
| `frognano@sensenova-9b` | 5 of 5 | 7 to 88 s |
| `swift-1.5-27b` | 5 of 5 | 10 to 182 s |
| the seat's usual haiku route | 5 of 5 | 10 to 36 s |

One run per task: this shows that the models can drive the tools, not how often they succeed. SenseNova took 16 turns on the one-value edit, where the others took 4. Give it short tasks with a result that a script can check.

## Before an engine's port is closed

An engine's owner can restrict its port once three things hold:

1. The model answers in a harness **from another machine**, through the hub.
2. The callers that still use the port directly are named and moved to the hub.
3. The hub itself keeps its access to the port.

Progress: the issue that carries this work, linked from the pull request that added this page.

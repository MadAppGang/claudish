# Notebook access to the hub — scoped keys

How a notebook (or any script outside Claude Code) calls models through claudish. Decision of the maintainer, 09–10/12/2026: claudish keeps the real provider keys and hands the fleet its own keys, notebooks included; local models are the default, a cloud model is added one at a time on an argued need.

The mechanism is a **scoped inbound key** (`inboundKeys`, `docs/settings-reference.md` §7.6): a key of the hub's own, valid only for an allowlist of model spellings, with a concurrency cap. It never reaches a provider; the hub serves the request with its own credentials.

## Endpoints

One address for every seat, WAN included:

| Wire | Base URL | Path |
|---|---|---|
| OpenAI-compatible | `https://models.myia.io/v1` | `POST /chat/completions` |
| Anthropic-compatible | `https://models.myia.io` | `POST /v1/messages` |

On the LAN, the hub's published port `http://192.168.0.50:3000` answers the same paths. The OpenAI ingress translates to the same pipeline as `/v1/messages` (`docs/reference/openai-ingress.md`); a sidecar in NOMINAL mode relays both paths to the hub. **Aim the notebooks at the hub address, not at a seat's sidecar**: a sidecar that does not carry the key's entry answers `401 invalid proxy authentication` to a valid key for every model it routes or that names another provider (`qwen3.6-35b-a3b` on any such sidecar), and forwards it to the hub only for a name that parses as native and that it does not route (`fork/middleware/proxy-auth.ts`, the enforce branch after the native exemption).

## Environment variables

The same key works on both wires.

| SDK | Variables | Header sent |
|---|---|---|
| OpenAI (Python `openai`, `AsyncOpenAI`) | `OPENAI_BASE_URL=https://models.myia.io/v1`, `OPENAI_API_KEY=<key>` | `Authorization: Bearer <key>` |
| Anthropic (Python `anthropic`) | `ANTHROPIC_BASE_URL=https://models.myia.io`, `ANTHROPIC_API_KEY=<key>` | `x-api-key: <key>` |

The hub reads a scoped key from `x-proxy-key`, `x-api-key`, `authorization` or `x-claudish-consumer-key`; present **one** scoped key per request (two different scoped keys together are refused with a 403, and so is an `x-claudish-consumer-key` list of more than 16 items).

## Getting a key

- The hub operator (coordinator seat, myia-po-2025:claudish) creates the entry in the hub config and restarts the hub through the drain (`scripts/claudish-drain.ps1`); entries are read once at startup.
- The value travels **by DM only**, as an auto-destructing attachment. In threads, issues, dashboards and commits a key is named by its entry name and its fingerprint (first 12 hex of its sha256), never by its value.
- A seat stores the value in its local, git-ignored environment (`.env` or user environment), never in a notebook cell or a committed file.
- A lost or exposed value is replaced the same way: new entry value, drained restart, DM.

## Models

A request names the model by its **client spelling**; the allowlist compares that spelling exactly. A request for a model outside the list is refused with `403 permission_error` before any upstream call, and the message lists the permitted models.

The `coursia-notebooks` key (fingerprint `487799b8c6f9`, created 09/12/2026) allows four local models, none billed:

| Client spelling | Served by (09/12) |
|---|---|
| `qwen3.6-35b-a3b` | the local vLLM engine on myia-ai-01, under its alias `swift-1.5-27b` |
| `swift-1.5-27b` | the same engine, the same alias |
| `mini` | the small engine on myia-po-2025 (`frognano@mini`): FrogNano 4B in 09/12, SenseNova 9B on 29/12/2026 |
| `frognano-4b` | the same engine (`frognano@frognano-4b`); the name is kept, the model behind it changed |

**`swift-1.5-27b` is an alias, not the engine.** The engine on myia-ai-01 is `GuilhermeCBR/Muse-Glimmer-1.5-30B-INT4-vLLM`, served under four aliases; `swift-1.5-27b` is one of them (read by the coordinator seat, myia-po-2025:claudish, in the engine's own `/v1/models` on 24/12/2026 and relayed by DM — a reported reading, not one every seat can repeat).

The `model` field of a response does **not** prove which engine served: the hub writes it, the engine's own id never reaches it. On a stream it is the requested spelling; on a buffered answer it is the name the hub asked upstream for (`openai-sse.ts`, `model: target`), else the requested spelling (`anthropic-to-openai.ts`). Only `root` in the engine's own `/v1/models` names the engine. The `x-claudish-served-model` response header (#1128) names the concrete that served — a hub-side name, an alias on this lane — and is absent when that concrete is not known.

**These models reason before answering.** With `max_tokens: 16` the answer text came back empty (the whole budget went to reasoning); `max_tokens: 600` returned a short answer. On the OpenAI wire that shows as `content: null` with `finish_reason: "length"`, and no error is raised. Give a few hundred tokens at least, more for long answers — or send `enable_thinking: false` (mapped by the OpenAI ingress, `docs/reference/openai-ingress.md`).

To use these models as the model of a Claude Code session rather than from a notebook: [`local-models-in-a-harness.md`](local-models-in-a-harness.md).

### Adding a cloud model

On an argued need, model by model: the requesting lane sends the operator the client spelling, the notebook and the reason. The operator extends the allowlist (one drained restart). A cloud model on a scoped key is paid from the fleet's subscriptions or PAYG; the operator checks which before adding it.

## Under quota and errors

| Status | Meaning | Client behaviour |
|---|---|---|
| 429 `[InboundKey] key '…' already has N request(s) in flight` | the key's concurrency cap is reached (4 for `coursia-notebooks`) | retry with growing backoff (e.g. 2 s, 4 s, 8 s, cap 60 s) |
| 429 / 529 from the hub | upstream rate limit or overload | same backoff |
| 403 `permission_error` | model outside the allowlist, or two scoped keys presented | **never retry** — fix the model name or the headers |
| 401 `invalid proxy authentication` | key unknown to the hub (wrong value, or entry not loaded yet) | never retry; check the value and ask the operator |

A notebook that runs cells in parallel should keep its own concurrency at or below the key's cap.

## Verifying a key

From a seat, without printing the key (read it from the environment):

```python
from openai import OpenAI  # reads OPENAI_BASE_URL / OPENAI_API_KEY
r = OpenAI().chat.completions.create(
    model="qwen3.6-35b-a3b", max_tokens=600,
    messages=[{"role": "user", "content": "Reply with the single word: ok"}])
print(r.model, repr(r.choices[0].message.content))
```

Measured on 09/12/2026 23:55Z through `https://models.myia.io`: OpenAI wire 200 (21 s, first call), Anthropic wire 200 (4.1 s), `glm-5.4` refused 403.

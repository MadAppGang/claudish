# Strands Agents and claudish

Date: 2026-12-27. Strands sources were read on 2026-12-23.

Strands Agents is an open-source agent SDK from AWS, for Python and TypeScript. An agent can use claudish in two ways: as a model endpoint (`claudish serve`) and as an MCP server. Real Strands agents passed both tests. This report says what Strands is, how to connect it, and what failed.

**Marks.** CHECKED = read at the named source, or seen in a run. INFERRED = reasoned, not run, or not stated by a source.

**Short forms**
- `SDK/` = https://github.com/strands-agents/harness-sdk/blob/28fad81faac0d841153f224f3c7b8700755ff982/ (tags python/v1.70.0 and typescript/v1.29.0, 2026-12-15)
- `SDK-main/` = the same repo at 47b4f734f9d4af6d7005169862e61f51ac0baa50 (main, 2026-12-23)
- `EVALS/` = https://github.com/strands-agents/evals/blob/8170dcdfaf4ef9cb1ce184b46e496a34e8a924be/ (v1.14.0, 2026-12-16)
- `AC/` = https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/ (undated)
- `PY/` = https://github.com/anthropics/anthropic-sdk-python/blob/v2.25.0/src/anthropic/ ; `TS/` = https://github.com/anthropics/anthropic-sdk-typescript/blob/sdk-v1.25.0/src/ (both 2026-12-22)

## Connect Strands to claudish

Use claudish 15.5.0 or later. `claudish serve` answers only a client that sends its token.

1. Install `strands-agents[anthropic]`. The tests used 1.70.0.
2. Set `CLAUDISH_SERVE_TOKEN` to 32 or more letters, digits, `_` or `-`.
3. Start `claudish serve --port 4791 --models models.json`.
4. Point the Strands Anthropic provider at it:

```python
import os
from strands import Agent
from strands.models.anthropic import AnthropicModel

model = AnthropicModel(
    client_args={"base_url": "http://127.0.0.1:4791", "api_key": os.environ["CLAUDISH_SERVE_TOKEN"]},
    model_id="ollama@lfm3:1.7b",
    max_tokens=1024,
)
print(Agent(model=model)("Say hello."))
```

- Always pass the token in code. With no key, both Anthropic SDKs read `ANTHROPIC_API_KEY` and send that key to the proxy. CHECKED: `PY/_client.py:82-96`, `TS/client.ts:1129-1140`
- In TypeScript give one credential option only. SDK 1.x throws on two. CHECKED: `TS/client.ts:1121-1125`
- Use a `provider@model` spec.
- The OpenAI provider of Strands does not fit: `serve` answers 404 on `/v1/chat/completions` and `/v1/responses`. CHECKED, run.
- Strands does not know `provider@model`. It assumes a 200000 window and no price. CHECKED source: `SDK/strands-py/src/strands/models/_model_info.py:272-284`

## Tests with real Strands

### Local models
CHECKED, run on 2026-12-25 and 2026-12-26: `strands-agents` 1.70.0, `@strands-agents/sdk` 1.29.0, claudish 15.4.6 from source, `lfm3:1.7b` unless stated. The weather task has two tools. It passes when the agent calls both in the right order and gives the right answer.

| Test | Result | Verdict | Source |
|---|---|---|---|
| Python: weather task | 5 of 5 pass with working tools, 0 of 4 without | PASS | `runs/local/agent_serve.py` |
| TypeScript: weather task | 5 of 5 pass with working tools, 0 of 4 without | PASS | `runs/local/agent.mjs` |
| Several turns, default client settings | 3 of 3 keep the context | PASS | `runs/local/multi.out.txt` |
| Two tool calls in one answer | 3 of 3 | PASS | `runs/local/serve_cases.out.txt` |
| Effort `low` and `high` | 4 of 4 requests accepted. The effect on the model was not measured | PASS | `runs/local/serve_cases.out.txt` |
| Second local model, `qwen2.5:0.5b`, with one tool | 3 of 3 | PASS | `runs/local/serve_cases.out.txt` |
| Unknown model | Strands gets a clear 404 `NotFoundError` | PASS | `runs/local/serve_cases.out.txt` |
| Structured output | 2 of 3. In one run the small model gave no structured answer. The cause was not studied | PART | `runs/local/serve_cases.out.txt` |
| Token limit (`max_tokens`) | The limit is lost, see "Known problems" | FAIL | `runs/local/limit.out.txt` |
| claudish MCP tools in a Strands agent | 3 of 3 agents call `run_prompt` and report its answer | PASS | `runs/local/mcp-claudish.out.txt` |
| Mnemex MCP tools in a Strands agent | 3 of 3 agents find the right file with `symbol` | PASS | `runs/local/mcp-mnemex.out.txt` |

The raw output of the two weather tasks is not included. With the server stopped, the same agent fails with `APIConnectionError`. So the passing runs went through claudish.

### Cloud models
CHECKED, run on 2026-12-27: `strands-agents` 1.70.0 (Python), claudish 15.5.0 from npm, one run per case. Source: `runs/cloud/cloud.out.txt`

| Model | Tools, run 1 | Tools, run 2 | Structured output | Two turns | Token limit 64 |
|---|---|---|---|---|---|
| `anthropic@claude-haiku-5-5` | PASS | PASS | PASS | PASS | PASS |
| `openai@gpt-6-luna` | PASS | PASS | PASS | PASS | PASS |
| `google@gemini-4-hydrogen` | PASS | PASS | PASS | PASS | PASS |
| `deepseek@deepseek-v4.1-flash` | PASS | FAIL | PASS | PASS | PASS |

Without the token, `serve` answers 403.

Not tested: subagents, long sessions, `team`, `create_session`, LiteLLM, and the TypeScript SDK with cloud models.

## Known problems

- **DeepSeek refuses some requests after a tool call.** The error is HTTP 400, "The `reasoning_text` in the thinking mode must be passed back to the API." DeepSeek sends reasoning, text, tool call. claudish sends back text, reasoning, tool call. In a test that changed only this order, claudish's order got 400 in 2 of 2 trials, and reasoning first got 200 in 2 of 2. With no text before the tool call, both orders pass (3 of 3). CHECKED, run: `runs/cloud/order.out.txt`. Tracked in issue #345.
- **claudish loses small token limits on local models.** `packages/cli/src/adapters/local-adapter.ts:102` raises every `max_tokens` below 8192 to 8192. With a limit of 20, `lfm3:1.7b` returned 1,432 tokens through claudish and stopped at 20 when Strands called Ollama directly. CHECKED, run: `runs/local/limit.out.txt`
- **claudish adds its own instructions to the system prompt of every local model** (`packages/cli/src/adapters/local-adapter.ts:76,204`). The first request had 631 input tokens through claudish and 205 direct. The text is written for Claude Code and names tools that a Strands agent does not have. That it causes all of the difference is INFERRED.
- In the token limit case, `openai@gpt-6-luna` reported 0 input and 0 output tokens. The cause was not studied.
- Several turns fail in Python when the client retries are turned off (`max_retries: 0`): "Event loop is closed". The same failure appears without claudish. Keep the default retries, or run all turns in one event loop.
- `run_prompt` and `team` can take longer than 60 s, the default tool timeout of the TypeScript MCP client. INFERRED effect.

## What Strands Agents is today

### Languages and versions
One monorepo, `strands-agents/harness-sdk`, holds the Python, TypeScript and Rust SDKs, the harness packages and the CLI. The old `sdk-python` repo was renamed to it. `sdk-typescript`, `tools` and `docs` are archived. CHECKED: https://github.com/strands-agents , read 2026-12-23.

| Package | Version | Date | Needs | Source | Mark |
|---|---|---|---|---|---|
| `strands-agents` (Python) | 1.70.0 | 2026-12-15 | Python 3.10+ | https://pypi.org/pypi/strands-agents/json | CHECKED |
| `@strands-agents/sdk` (TypeScript) | 1.29.0 | 2026-12-15 | Node 22+ | https://registry.npmjs.org/@strands-agents/sdk | CHECKED |
| `strands-agents-evals` | 1.14.0 | 2026-12-16 | Python 3.10+ | `EVALS/pyproject.toml` | CHECKED |
| `strands-harness`, `@strands-agents/harness` | 0.8.0, Beta | 2026-12-15 | Python 3.10+ | `SDK/harness-py/README.md:567-569` | CHECKED |
| `@strands-agents/cli` | 0.7.1 | 2026-12-16 | not read | https://github.com/strands-agents/harness-sdk/releases | CHECKED |
| Rust `strands` | 0.1.0, preview | 2026-12-01 | Rust 1.96+ | https://github.com/strands-agents/harness-sdk/releases | CHECKED |
| `strands-agents-tools` | 0.9.0, deprecated: tools fail at import | 2026-11-04 | not read | `SDK-main/site/src/content/docs/user-guide/migrate/strands-agents-tools.mdx:19` | CHECKED |

- Python 1.0 shipped on 2025-07-15 and TypeScript 1.0 on 2026-04-30. The harness and CLI first shipped on 2026-09-21. CHECKED: https://github.com/strands-agents/harness-sdk/releases
- Downloads from 2026-11-22 to 2026-12-21: `strands-agents` 38.9 M, `langgraph` 61.5 M, `claude-agent-sdk` 42.4 M. CHECKED: https://pypistats.org (recent). The counts probably include CI and mirrors (INFERRED).

### Model providers
- Python: Bedrock (default), Anthropic, OpenAI (Chat Completions and Responses), Gemini, LiteLLM, Ollama, Mistral, llama.cpp, LlamaAPI, SageMaker, Writer. CHECKED: `SDK/strands-py/src/strands/models/`
- TypeScript: Bedrock, Anthropic, OpenAI (Responses by default), Gemini, a Vercel AI SDK adapter. No LiteLLM or Ollama class. CHECKED: `SDK/strands-ts/src/models/`, `openai/model.ts:105`
- Rust has Anthropic and OpenAI providers. CHECKED: `SDK/strands-rs/`
- `AnthropicModel` takes a custom base URL: `client_args` in Python, `clientConfig.baseURL` in TypeScript. CHECKED: `SDK/strands-py/src/strands/models/anthropic.py:354-398`, `SDK/strands-ts/src/models/anthropic.ts:431-491`
- Anthropic SDK 2.x (Python) and 1.x (TypeScript), both from 2026-10-21, send the key as `Authorization: Bearer`. Older SDKs send `x-api-key`, and Strands still allows them. CHECKED: `PY/_client.py:337-349`, `TS/client.ts:1510-1522`, `SDK/strands-py/pyproject.toml`
- `ModelRouter` tries an ordered list of models inside the process. Its API is provisional. CHECKED: `SDK/strands-py/src/strands/models/routing/__init__.py:8`
- A bundled table holds 150 models, with no prices and no Kimi or MiniMax models. CHECKED: `SDK/shared/model-info.json`

### Tools and MCP
- You write function tools. Vended tools include shell, file, web fetch, Python REPL, subagent, graph, swarm and A2A client. CHECKED: `SDK/strands-py/src/strands/vended_tools/`
- The SDKs and harness packages ship no code index or symbol tool. CHECKED: file tree at 28fad81.
- The MCP client has stdio, SSE and streamable HTTP. It supports elicitation, and no sampling or roots. CHECKED: `SDK/strands-py/src/strands/tools/mcp/`, `SDK/strands-ts/src/mcp/client.ts:481,1350-1360`
- Python sets no tool timeout. Its startup timeout is 30 s. CHECKED: `SDK/strands-py/src/strands/tools/mcp/mcp_client.py:380-400`, `mcp_agent_tool.py:127-131`
- TypeScript tool calls get the MCP SDK default of 60 s and send no progress token. CHECKED: `SDK/strands-ts/src/tools/mcp-tool.ts:62-64`; https://github.com/modelcontextprotocol/typescript-sdk v2.6.0 (2026-12-17) `protocol.ts:114`
- A TypeScript stdio server gets `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER` and the listed `env` only. CHECKED: `SDK/strands-ts/src/mcp/config.node.ts:83-84`; MCP typescript-sdk, client 2.3.1, `stdio.ts`

### Skills, plugins, hooks
- `AgentSkills` loads `SKILL.md` from a folder or its direct subfolders. It needs only `name` and `description`. It does not enforce `allowed-tools` and substitutes no variables. CHECKED: `SDK/strands-py/src/strands/vended_plugins/skills/skill.py:242,336-342,414-426`
- A `Plugin` is a class with hooks and tools. Hooks fire on invocation, model call and tool call events. Interrupts and interventions give human approval. CHECKED: `SDK/strands-py/src/strands/plugins/plugin.py:20-98`, `SDK/site/src/content/docs/user-guide/sdk/interrupts.mdx`

### Multi-agent
| Pattern | What it does | Source | Mark |
|---|---|---|---|
| Agents as tools | `agent.as_tool()`, or an agent in another agent's tool list | `SDK/strands-py/src/strands/agent/_agent_as_tool.py:59-150` | CHECKED |
| Swarm | agents hand off with a tool; 20 handoffs by default | `SDK/strands-py/src/strands/multiagent/swarm.py:274-288` | CHECKED |
| Graph | `GraphBuilder` with conditions and cycles; custom node classes | `SDK/strands-py/src/strands/multiagent/graph.py:323-472` | CHECKED |
| Workflow | your own code; no built-in primitive | `SDK/site/src/content/docs/user-guide/sdk/multi-agent/workflow.mdx` | CHECKED |
| A2A | client and server; released Strands speaks A2A 0.3 only; the Python server has no auth parameter | `SDK-main/strands-py/pyproject.toml:78`, `SDK/strands-py/src/strands/multiagent/a2a/server.py` | CHECKED |

- A2A 1.0 shipped on 2026-03-12. The Strands migration is open. CHECKED: https://a2a-protocol.org/latest/blog/2026/03/12/a2a-protocol-ships-v10-production-ready-standard-for-agent-to-agent-communication/ ; https://github.com/strands-agents/harness-sdk/pull/3923 (updated 2026-12-17)
- A 1.0 peer in 0.3 compatibility mode can probably still talk to Strands. INFERRED from https://github.com/a2aproject/a2a-python

### Session and state
- `SnapshotSessionManager` writes to local files or S3. The older session managers are deprecated. CHECKED: `SDK/strands-py/src/strands/session/snapshot_session_manager.py:1-124`, `SDK/site/src/content/docs/user-guide/sdk/agents/session-management.mdx`
- `agent.state` persists with the session. `MemoryManager` adds long-term memory with file, Bedrock Knowledge Base or custom stores. CHECKED: `SDK/site/src/content/docs/user-guide/sdk/agents/state.mdx`, `SDK/site/src/content/docs/user-guide/sdk/memory/overview.mdx`

### Observability (OpenTelemetry)
- Spans name agent, model, tool, graph and swarm calls. The GenAI provider attribute is always `strands-agents`, not the model vendor. Content is exported unredacted unless you set a redaction option. CHECKED: `SDK/strands-py/src/strands/telemetry/tracer.py:121-132,466-477,1330-1343`
- The plain SDK sends no trace from OTEL variables alone. A setup call or `opentelemetry-instrument` is necessary. The harness packages install an exporter when `OTEL_TRACES_EXPORTER` is `otlp` or `console`. CHECKED source, not run: `SDK/strands-py/src/strands/telemetry/config.py:121-200`, `SDK/strands-ts/src/telemetry/config.ts`, harness `telemetry.py:32-78`
- MCP calls carry trace context: Python in `_meta`, TypeScript inside the tool arguments. CHECKED: `SDK/strands-py/src/strands/tools/mcp/mcp_client.py:1079`, `SDK/strands-ts/src/mcp/client.ts:1229-1234`

### Deployment
- AgentCore Runtime runs a container or a zip: HTTP on port 8080, MCP on 8000, A2A on 9000. Limits: 15 min synchronous, 60 min streaming, 8 h async. CHECKED: `AC/runtime-service-contract.html`, `AC/bedrock-agentcore-limits.html`
- The AgentCore managed harness runs a configured Strands loop with no code (GA 2026-06-17). It accepts a custom `apiBase` for LiteLLM and OpenAI models. CHECKED: https://aws.amazon.com/about-aws/whats-new/2026/06/amazon-bedrock-agentcore-harness-generally-available ; https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_HarnessLiteLlmModelConfig.html ; https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_HarnessOpenAiModelConfig.html
- Strands guides cover Lambda, Fargate (on ECS), App Runner, EKS, EC2 and Terraform. The Terraform guide has no AgentCore or ECS tab. The documented Lambda layer carries the old 1.40.0. CHECKED: `SDK-main/site/src/content/docs/user-guide/sdk/deploy/`
- AgentCore Gateway serves `/inference/v1/messages` with an ordered model list that it tries on failure (2026-10-22). CHECKED: https://aws.amazon.com/about-aws/whats-new/2026/10/agentcore-gateway-invokemodel-fallback/ ; `AC/gateway-target-inference-provider.html`
- Smart routing and budgets are Amazon Bedrock features in gated preview, not Gateway features of AgentCore. CHECKED: https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-bedrock-gateway-smart-routing-gated-preview/ (2026-12-01)
- The Terraform AWS provider has AgentCore runtime from 6.17.0 and harness from 6.46.0. CHECKED: https://github.com/hashicorp/terraform-provider-aws/blob/v6.75.0/CHANGELOG.md (2026-12-03)

### Evals
- Strands Evals (Python only) has model judges, deterministic checks, simulators, red team, chaos tests and an optimizer. CHECKED: `EVALS/src/strands_evals/`
- It also scores agents not built with Strands. CHECKED: `EVALS/src/strands_evals/cli/commands/run.py:548-552`
- Judges use Bedrock by default. CHECKED: `EVALS/src/strands_evals/evaluators/output_evaluator.py:28-40`
- With file tools and no sandbox, concurrent trials share the working folder. CHECKED: `EVALS/src/strands_evals/cli/_harness.py:150-168`
- AgentCore Evaluations (GA 2026-03-31) grades OpenTelemetry traces. CHECKED: https://aws.amazon.com/about-aws/whats-new/2026/03/agentcore-evaluations-generally-available ; `AC/supported-frameworks.html`

### Strands harness and CLI
- The harness is a ready agent with shell, file and web tools, memory, sessions, subagent and skills. Its launch post calls it general-purpose, not a coding agent. Its default model is on Bedrock. CHECKED: `SDK-main/site/src/content/blog/introducing-strands-harness.mdx` (2026-09-21), `SDK/harness-py/src/strands_harness/defaults.py:5`
- It reads `ANTHROPIC_BASE_URL` for `anthropic/` models only. For unknown ids it sends adaptive thinking, `max_tokens` 32000 and, with web search on, a server tool. The CLI checks model ids against `api.anthropic.com` directly. CHECKED source, not run: `SDK/harness-py/src/strands_harness/models.py:34-39,146-176,271-290`, `SDK/strands-cli/src/model/discovery.ts:154,197,306`
- The CLI has print and ACP server modes. It can read Claude Code MCP servers and user skills; both are off by default. CHECKED: `SDK-main/strands-cli/README.md`, `SDK-main/strands-cli/src/config/mcp.ts:67-86`
- Two Claude Code plugins cover Strands: `strands` 0.2.0 and `aws-agents` 1.0.0. CHECKED: https://github.com/strands-agents/harness-sdk/blob/main/.claude-plugin/marketplace.json ; https://github.com/aws/agent-toolkit-for-aws
- Strands Box (preview, v0.4.1, 2026-12-10) is a sandbox that runs Claude Code, Codex and Kiro CLI. It does not reach services on localhost. CHECKED: https://github.com/strands-agents/box . So a claudish proxy outside the box is out of reach (INFERRED).

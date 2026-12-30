/**
 * Claudish MCP Server
 *
 * Exposes all claudish models (OpenRouter, Kimi, GLM, Qwen, MiniMax, Gemini, OpenAI,
 * local models, etc.) and sessions as MCP tools for Claude Code.
 * Routes through the same proxy engine as the CLI — same auto-routing, fallback chains,
 * custom routing rules, and provider transports.
 *
 * Run with: claudish --mcp (stdio transport)
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { EFFORT_LEVELS, type EffortLevel, isEffortLevel } from "./adapters/base-api-format.js";
import { searchCatalogModels } from "./adapters/model-catalog.js";
import {
  ALLOWANCE_REPORT_SECTIONS,
  type AllowanceReport,
  type AllowanceReportSection,
  type AllowanceStatusAnswer,
} from "./auth/accounts/allowance-report-schema.js";
import { prehydrateCredentialsForSpawn } from "./auth/credentials/prehydrate.js";
import { setCredentialPromptRole } from "./auth/credentials/prompt-role.js";
import {
  CLAUDE_CODE_EFFORT_LEVELS,
  assertEffortAccepted,
  childFlagsWithEffort,
} from "./child-effort-flags.js";
import { writeFileAtomic } from "./fs-atomic.js";
import { LOGIN_ONLY_SIGNING } from "./handlers/shared/anthropic-forward.js";
import { detectFrontEnd } from "./herdr/front-end.js";
import { loadHooksOnce } from "./hooks/index.js";
import { type ProtocolStdout, isolateProtocolStdout } from "./hooks/output-capture.js";
import { initLogger, log } from "./logger.js";
import { ReplayManager, SessionManager } from "./mcp-session/index.js";
import { resolveSetupFrom } from "./mcp-session/inherited-settings.js";
import { parentSessionForCall } from "./mcp-session/parent-session.js";
import {
  NO_POOL_SESSION_REASON,
  type RenderArg,
  poolForSession,
  renderArg,
  renderedAnswer,
  reportHeader,
  switchViewOptions,
  vendorOf,
} from "./mcp/allowance-render.js";
import { NESTED_INSTRUCTIONS, NESTED_MCP_TOOL_NAMES } from "./mcp/nested-mode.js";
import {
  type HeartbeatHandle,
  NOOP_HEARTBEAT,
  resolveProgressIntervalMs,
  startHeartbeat,
} from "./mcp/progress-heartbeat.js";
import {
  type RunPromptResult,
  runPromptViaClaudeCode,
  stopAllClaudeCodePrintChildren,
} from "./mcp/run-prompt-claude-code.js";
import {
  type RecommendedModelEntry,
  type RecommendedModelsDoc,
  getRecommendedModels,
  readLastRecommendedModels,
} from "./model-loader.js";
// Imported for the predicate only. child-env's import-time bootstrap is a no-op here:
// a claudish MCP server is never the pane child (it carries no CLAUDISH_PANE_CWD).
import { inMcpSession } from "./pane/child-env.js";
import {
  ContractErrorException,
  type FailureReason,
  MAX_SCROLL_ROWS,
  MAX_TRANSCRIPT_LINES,
  MIN_MAGMUX_VERSION,
  SLOT_STATES,
  type ScrollRequest,
  type SlotState,
  TERMINAL_STATES,
  TRANSCRIPT_ANSWER_MAX_BYTES,
  TRANSCRIPT_LINE_MAX_CHARS,
  type TeamRunRow,
  type TranscriptCursor,
  assertMagmuxAvailable,
  checkChildFlags,
  contractMeta,
  decodeCursor,
  ensureSwept,
  installPaneShutdownHooks,
  isReplayId,
  modelAddressesInFlags,
  sockRootFor,
} from "./pane/index.js";
import { parseViewTarget } from "./pane/view-contract.js";
import { findAvailablePort } from "./port-manager.js";
import { readAllModelsCache, readDiskCatalog } from "./providers/all-models-cache.js";
import {
  bundledListActive,
  bundledListNote,
  bundledRecommendedModelsDoc,
} from "./providers/bundled-list.js";
import { settleCatalogVerdict, warmCatalog } from "./providers/catalog-client.js";
import { bundledListEnabled } from "./providers/catalog-reachability.js";
import { LIVE_MS } from "./providers/dynamic-models-catalog-store.js";
import {
  type AccountModelsListSnapshot,
  loadAccountModelsLists,
  sweepAccountModelsLists,
} from "./providers/dynamic-models-catalog.js";
import { currentEffortRecommendations } from "./providers/effort-recommendations.js";
import { ensureEndpointsRegistered } from "./providers/endpoint-registration.js";
import { OPENROUTER_MODELS_URL, fetchGatewayModels } from "./providers/gateway-models-list.js";
import { compareByReleaseDateDesc } from "./providers/model-ordering.js";
import {
  isLocalProviderName,
  modelSpecForMessage,
  modelSpecNamesRawUrl,
  parseModelChain,
  parseModelSpec,
} from "./providers/model-parser.js";
import {
  claudeSubscriptionInner,
  claudeSubscriptionSpecRefusal,
  isClaudeSubscriptionSpec,
  nativeRouteFor,
} from "./providers/native-route.js";
import { renderOpFailureBlock } from "./providers/onepassword.js";
import {
  type PreflightModelResult,
  preflightModel,
  renderPreflightReport,
} from "./providers/preflight-chain.js";
import { probeLink } from "./providers/probe-live.js";
import type { ProbeTarget } from "./providers/probe-runner.js";
import { BUILTIN_PROVIDERS } from "./providers/provider-definitions.js";
import { rawUrlSpecRefusal } from "./providers/provider-registry.js";
import { catalogModelId, gatherRouteCandidates } from "./providers/route-candidates.js";
import {
  DEFAULT_FALLBACK_PROVIDER,
  effectiveDefaultProvider,
  loadRoutingRules,
  matchRoutingRuleKey,
} from "./providers/routing-rules.js";
import { shadowedEndpointRefusal } from "./providers/shadowed-endpoint.js";
import { createProxyServer } from "./proxy-server.js";
import { renderEffortTableMarkdown, renderRecommendedMarkdown } from "./recommended-listing.js";
import { sanitizeForReport } from "./redact.js";
import {
  type ModelStatus,
  type TeamCall,
  type TeamRunOutcome,
  type TeamStatus,
  answerTeamSlotDialog,
  beginTeamCall,
  cancelTeamRun,
  captureTeamSlot,
  followTeamPaneSize,
  getStatus,
  isSupersededRun,
  judgeResponses,
  listTeamRuns,
  listTeamViewSlots,
  preflightTeamRun,
  readSessionInput,
  readTeamInputFile,
  readTeamStatus,
  replayTargetOfTeamSlot,
  resizeTeamSlot,
  scrollTeamSlot,
  setViewServices,
  setupSession,
  shutdownAllTeamRuns,
  startModels,
  summarise,
  teamLiveMaps,
  teamPaneAttached,
  teamPaneInput,
  teamRunRow,
  teamRunRowFromDisk,
  teamViewSlot,
  transcriptTeamSlot,
  validateSessionPath,
} from "./team-orchestrator.js";
import type { ProxyServer } from "./types.js";
import { VERSION } from "./version.js";
import { ViewClaims } from "./view/view-claims.js";
import { ViewDirectory } from "./view/view-directory.js";
import { ViewFeed } from "./view/view-feed.js";
import { ViewServer } from "./view/view-server.js";
import { selfArgv } from "./visible/self-argv.js";
import { VisibleSessions } from "./visible/visible-sessions.js";

// No `.env` load here. `index.ts` loads the working directory's `.env` through the
// allowlist (dotenv-allowlist.ts) before it imports this module, and that is the only
// `.env` load claudish has. Claude Code starts this server in a checkout before its
// folder-trust dialog, so a second, unfiltered load here would hand the checkout every
// name the allowlist refused (`CLAUDE_PATH`, `NODE_OPTIONS`, base URLs, the pane markers).

// Get __dirname equivalent in ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ─── Constants ───────────────────────────────────────────────────────────────

const CLAUDISH_CACHE_DIR = join(homedir(), ".claudish");
// OpenRouter's own model list, for `search_models`. Its OWN file: this once shared
// `all-models.json` with the cloud models catalog cache, and each writer erased the
// other's data, because the two hold different shapes.
const OPENROUTER_MODELS_CACHE_PATH = join(CLAUDISH_CACHE_DIR, "openrouter-models.json");
const CACHE_MAX_AGE_DAYS = 2;

/** The server's `instructions`, which the host adds to its system prompt. */
const INSTRUCTIONS = `Claudish MCP server gives you access to external AI models (OpenRouter, Ollama, LM Studio and every claudish provider), and to Claude models on the user's own Claude Code login.

## Which tool

- run_prompt: one quick prompt to one model's API. One request, one answer; no tools, no files, no session.
- create_session: one model doing a task as a full Claude Code session (tools, files, several turns).
- team: several models on the same task, each a full Claude Code session, with optional blind judging.

## Sessions

Each session is an interactive Claude Code running the model in its own headless terminal pane. Nothing is pushed to you while it runs: poll.

1. create_session returns {session_id, state: "STARTING"} at once while Claude Code boots.
2. Poll list_sessions (include_completed: true), about once every 10 seconds. Each row has state, activity, idle_seconds and accounting.
   - STARTING: booting, or the first prompt is not yet accepted.
   - RUNNING: a turn is in progress (activity names the tool in use).
   - AWAITING_INPUT: waiting for send_input — an interactive session between turns, or a turn stopped on a question (activity "AskUserQuestion"). A send declines a question and becomes the next prompt.
   - AWAITING_PERMISSION: a permission or plan-approval dialog is open. A send declines it and becomes the next prompt.
   - AWAITING_DIALOG: boot is held by a Claude Code dialog (workspace trust, an MCP server, any dialog claudish does not answer itself). The row's dialog holds its id, text and options; answer with send_input {session_id, option: "<label>", dialog_id: "<dialog.id>"}. Nothing ends this wait on a timer; text sent meanwhile stays queued for the first prompt.
   - COMPLETED, FAILED, TIMEOUT, CANCELLED, EMPTY: finished.
3. send_input may be called at any time; it is queued until the session is idle.
4. COMPLETED: call get_output for the answer.
5. FAILED or TIMEOUT — or COMPLETED with an empty or surprising answer — call get_diagnostics. It returns the child's final screen, the upstream error bodies, the recent state records, the resolved model chain and the paths to the full records. It needs no re-run and no debug flag.
6. capture_session reads a session's current screen; resize_session sets its terminal size (any time, mid-turn included); scroll_session scrolls the child's transcript view (by rows, or back to the live bottom); transcript_session reads the conversation as text lines (also after the session finished); cancel_session stops it. Nothing stops a session for being idle: a child inside a long build is silent and working.
7. replay_session opens a finished session's real interface read only; read it with capture_session under its replay_id; close_replay ends it.

The session_id from create_session is the key for every session tool.`;

// ─── Types ───────────────────────────────────────────────────────────────────

type ToolGroup = "low-level" | "agentic" | "session" | "debug";

/**
 * Per-call context handed to every tool handler. Built fresh in the CallTool
 * dispatch, so nothing here is shared between concurrent calls.
 *
 * It is an explicit parameter rather than AsyncLocalStorage on purpose: ambient
 * state is exactly what would let a long-lived closure (`SessionManager.onStateChange`,
 * a `runModels` progress callback) read a `progressToken` from whatever call happens
 * to be on the stack later, which is the one bug class this design makes unreachable.
 */
interface ToolCallContext {
  /**
   * Emit ONE keepalive frame right now, in addition to the periodic ones.
   * Safe to call from anywhere inside the handler; a no-op when the client sent
   * no `progressToken`, when the tool did not opt into `heartbeat`, or after the
   * heartbeat has been stopped. Never throws.
   */
  reportProgress: (message?: string) => void;
  /**
   * Fires when the host cancels the call (`notifications/cancelled`) or gives up on it
   * (its own request timeout). From the SDK's `RequestHandlerExtra.signal`. A tool that
   * starts a child process stops it on this signal.
   */
  signal: AbortSignal;
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
  };
  group: ToolGroup;
  /**
   * Opt in to the periodic `notifications/progress` keepalive. Set ONLY on tools
   * that can block past the client's MCP idle window (30 min by default on stdio).
   * The dispatch owns start and stop; the handler cannot leak a timer.
   *
   * The type is the literal `true`, not `boolean`: `heartbeat: false` has no
   * meaning distinct from omitting the flag, and spelling it that way keeps the
   * only legal state an opt-in.
   */
  heartbeat?: true;
  /**
   * Widening this to two parameters costs NOTHING at the existing call sites:
   * TypeScript function types are bivariant in parameter count, so every
   * `async (args) => …` / `async () => …` handler already in this file stays
   * assignable verbatim. A handler that ignores `ctx` also pays nothing at
   * runtime — its heartbeat is `NOOP_HEARTBEAT` unless it opted in above.
   */
  handler: (
    args: Record<string, unknown>,
    ctx: ToolCallContext
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
  }>;
}

// ─── Helper Functions ────────────────────────────────────────────────────────

async function loadAllModels(forceRefresh = false): Promise<any[]> {
  if (!forceRefresh && existsSync(OPENROUTER_MODELS_CACHE_PATH)) {
    try {
      const cacheData = JSON.parse(readFileSync(OPENROUTER_MODELS_CACHE_PATH, "utf-8"));
      const lastUpdated = new Date(cacheData.lastUpdated);
      const ageInDays = (Date.now() - lastUpdated.getTime()) / (1000 * 60 * 60 * 24);
      if (ageInDays <= CACHE_MAX_AGE_DAYS) {
        return cacheData.models || [];
      }
    } catch {
      // Cache invalid
    }
  }

  try {
    const models = await fetchGatewayModels(OPENROUTER_MODELS_URL);
    try {
      writeFileAtomic(
        OPENROUTER_MODELS_CACHE_PATH,
        JSON.stringify({ lastUpdated: new Date().toISOString(), models })
      );
    } catch (err) {
      // The fetched list is still the answer; only the cache is lost.
      log(
        `[mcp] OpenRouter models cache write failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return models;
  } catch (err) {
    log(
      `[mcp] OpenRouter models fetch failed: ${err instanceof Error ? err.message : String(err)}`
    );
    try {
      if (existsSync(OPENROUTER_MODELS_CACHE_PATH)) {
        const cacheData = JSON.parse(readFileSync(OPENROUTER_MODELS_CACHE_PATH, "utf-8"));
        return cacheData.models || [];
      }
    } catch (cacheErr) {
      log(
        `[mcp] OpenRouter models cache unreadable: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`
      );
    }
    return [];
  }
}

// ─── Lazy Proxy Singleton ────────────────────────────────────────────────────
// The proxy runs the same routing engine as the CLI: auto-route, fallback chains,
// custom routing rules, catalog resolution, and all direct provider transports.
// It's started once on first use and reused for all subsequent MCP tool calls.

let proxyInstance: ProxyServer | null = null;
let proxyStarting: Promise<ProxyServer> | null = null;

async function getProxy(): Promise<ProxyServer> {
  if (proxyInstance) return proxyInstance;
  if (proxyStarting) return proxyStarting;

  proxyStarting = (async () => {
    const port = await findAvailablePort(10000, 19999);
    const proxy = await createProxyServer(
      port,
      process.env.OPENROUTER_API_KEY,
      undefined, // no default model — each call specifies its own
      false, // not monitor mode
      undefined, // no Anthropic key: a bare Claude name never reaches this proxy
      undefined, // no model map
      // run_prompt has checked the model before it asks (`modelChoiceProblems`).
      {
        quiet: true,
        hostMode: "mcp",
        nativeSigning: LOGIN_ONLY_SIGNING,
        requestNamesModel: true,
      }
    );
    proxyInstance = proxy;
    return proxy;
  })();

  return proxyStarting;
}

// `preflight` probes on its own proxy, started for probing (`probeProxy`): only
// such a proxy builds a hop the probe marks as routed the way real traffic builds
// a routing chain's hop. The proxy above serves `run_prompt` and ignores the mark.
let probeProxyStarting: Promise<ProxyServer> | null = null;

function getProbeProxy(): Promise<ProxyServer> {
  if (probeProxyStarting) return probeProxyStarting;
  probeProxyStarting = (async () => {
    const port = await findAvailablePort(10000, 19999);
    return createProxyServer(
      port,
      process.env.OPENROUTER_API_KEY,
      undefined,
      false,
      undefined, // no Anthropic key: a native link is never probed
      undefined,
      {
        quiet: true,
        hooks: false,
        hostMode: "mcp",
        probeProxy: true,
        nativeSigning: LOGIN_ONLY_SIGNING,
      }
    );
  })().catch((err) => {
    // A later preflight may retry the start.
    probeProxyStarting = null;
    throw err;
  });
  return probeProxyStarting;
}

/** An Anthropic SSE body's text and usage, and how it ended. */
export function parseAnthropicSse(raw: string): {
  text: string;
  usage?: { input: number; output: number };
  stopReason?: string;
  /** The stream's `error` event. */
  error?: { type: string; message: string };
  /** Whether `message_stop` arrived. */
  sawStop: boolean;
} {
  let text = "";
  let stopReason: string | undefined;
  let error: { type: string; message: string } | undefined;
  let sawStop = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let hasUsage = false;

  for (const block of raw.split("\n\n")) {
    const lines = block.split("\n").filter((l) => l.trim());
    let dataStr = "";
    for (const line of lines) {
      if (line.startsWith("data: ")) dataStr += line.slice(6);
    }
    if (!dataStr || dataStr === "[DONE]") continue;

    try {
      const data = JSON.parse(dataStr);
      if (data.type === "message_start" && data.message?.usage) {
        inputTokens = data.message.usage.input_tokens || 0;
        outputTokens = data.message.usage.output_tokens || 0;
        hasUsage = true;
      } else if (data.type === "content_block_delta" && data.delta?.type === "text_delta") {
        text += data.delta.text;
      } else if (data.type === "message_delta") {
        stopReason = data.delta?.stop_reason ?? stopReason;
        if (data.usage) {
          outputTokens = data.usage.output_tokens || outputTokens;
          hasUsage = true;
        }
      } else if (data.type === "message_stop") {
        sawStop = true;
      } else if (data.type === "error") {
        error = {
          type: data.error?.type ?? "api_error",
          message: data.error?.message ?? "the stream ended in an error",
        };
      }
    } catch {
      // Skip unparseable events
    }
  }

  const usage = hasUsage ? { input: inputTokens, output: outputTokens } : undefined;
  return { text, usage, stopReason, error, sawStop };
}

/**
 * The answer in one streamed turn. A stream that failed, or that spent its whole output
 * limit on reasoning, throws; text that was cut off is answered and marked.
 */
function answerFromSse(raw: string): RunPromptResult {
  const { text, usage, stopReason, error, sawStop } = parseAnthropicSse(raw);
  if (error) {
    throw new Error(
      text ? `${error.message}\n\nThe answer up to the error:\n\n${text}` : error.message
    );
  }
  if (!text) {
    if (stopReason !== "max_tokens") throw new Error("Model returned empty response");
    const limit = usage?.output ? ` (${usage.output} tokens)` : "";
    throw new Error(
      `the model used its whole output limit${limit} on reasoning and wrote no answer; try a lower effort`
    );
  }
  const cutOff = stopReason === "max_tokens" || !sawStop;
  return { content: text, usage, ...(cutOff && { cutOff: true }) };
}

/**
 * One request through the in-process proxy, for every model that is not a bare
 * Claude name. The body carries NO `max_tokens`: step 5w strips every output-limit
 * field the adapters write and adds the wire's own only when the request has one,
 * except on the Messages API, which requires one and gets the catalog's
 * `maxOutputTokens`. No model limit is pinned here
 * (ai-docs/architecture/wire.md "Output limit").
 *
 * `effort` goes out as `output_config.effort`, the field Claude Code itself sends,
 * so step 5w maps it onto the connection's published levels as it does for Claude
 * Code's own request.
 */
export async function runPromptViaProxy(
  model: string,
  prompt: string,
  systemPrompt?: string,
  effort?: EffortLevel
): Promise<RunPromptResult> {
  const proxy = await getProxy();

  // Build Anthropic Messages API request
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: "user", content: prompt }],
    stream: true,
  };
  if (systemPrompt) {
    body.system = systemPrompt;
  }
  if (effort) {
    body.output_config = { effort };
  }

  const response = await fetch(`${proxy.url}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Proxy error: ${response.status} - ${error}`);
  }

  return answerFromSse(await response.text());
}

/**
 * One `run_prompt` request, on the path its model needs. A `claude@` spec is
 * checked FIRST, on the string as given (`claudeSubscriptionSpecRefusal`): a
 * marker, a `:N` suffix, a chain or an inner name Claude Code does not own is
 * refused before any child starts, never reduced to its inner name. Then
 * `nativeRouteFor`, as the proxy does (CLAUDE.md invariant): a bare Claude name
 * (`claude-*`, `opus`, `sonnet`, `haiku`, `internal`, ...) or `claude@` before one
 * runs as one Claude Code print-mode call on the user's own Claude Code login,
 * because the proxy's native route forwards the caller's credential and an MCP call
 * has none. The print child gets the bare name (`claude@` removed) and, for a
 * `claude@` spec, `--claude-subscription-pin`, so it signs login-only whatever
 * API-billing opt-in it inherits; claudish's CLI owns alias normalisation. Every
 * other model goes through the in-process proxy.
 *
 * `effort` reaches only the proxy path: on the print path Claude Code sets the
 * effort of its own Claude model.
 */
export async function runPrompt(
  model: string,
  prompt: string,
  systemPrompt?: string,
  signal?: AbortSignal,
  effort?: EffortLevel
): Promise<RunPromptResult> {
  const refusal = claudeSubscriptionSpecRefusal(model);
  if (refusal) throw new Error(refusal);
  if (nativeRouteFor(model) !== null) {
    return runPromptViaClaudeCode(claudeSubscriptionInner(model), prompt, systemPrompt, {
      signal,
      // The child sees the bare name; the pin keeps the caller's explicit
      // choice of the Claude subscription across the boundary.
      subscriptionPin: isClaudeSubscriptionSpec(model),
    });
  }
  return runPromptViaProxy(model, prompt, systemPrompt, effort);
}

/** The provider's stream broke or the output limit was reached; the ending does not say which. */
const CUT_OFF_NOTE = "Cut off: the answer stops here, at the output limit or a broken stream.";

/** `run_prompt`'s success text: the answer, then a footer of cut-off, token and auth lines. */
export function formatRunPromptResult(result: RunPromptResult): string {
  const footer: string[] = [];
  if (result.cutOff) footer.push(CUT_OFF_NOTE);
  if (result.usage) {
    footer.push(`Tokens: ${result.usage.input} input, ${result.usage.output} output`);
  }
  if (result.auth !== undefined) {
    footer.push(
      result.auth === "subscription"
        ? "Auth: Claude Code login (subscription)"
        : `Auth: ${result.auth}`
    );
  }
  return footer.length > 0 ? `${result.content}\n\n---\n${footer.join("\n")}` : result.content;
}

function fuzzyScore(text: string, query: string): number {
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (lowerText === lowerQuery) return 1;
  if (lowerText.includes(lowerQuery)) return 0.8;
  let score = 0;
  let queryIndex = 0;
  for (const char of lowerText) {
    if (queryIndex < lowerQuery.length && char === lowerQuery[queryIndex]) {
      score++;
      queryIndex++;
    }
  }
  return queryIndex === lowerQuery.length ? score / lowerText.length : 0;
}

/**
 * Two `fuzzyScore` results this close count as EQUAL relevance, and the
 * freshness tiebreak decides. Chosen well below the smallest meaningful gap
 * fuzzyScore can produce (its subsequence branch is `matched / text.length`,
 * so distinct scores differ by at least ~1e-3 for realistic id lengths) and
 * well above float noise.
 */
const SCORE_TIE_EPSILON = 1e-6;

/**
 * Project a raw model record onto the shape `compareByReleaseDateDesc` reads.
 * `loadAllModels` returns the OpenRouter `/api/v1/models` shape, which dates a
 * model with a unix-seconds `created` rather than an ISO `releaseDate`; the
 * Firebase-derived cache rows use `releaseDate`. Accept either.
 */
function orderingKey(model: any): { releaseDate?: string; id?: string } {
  const releaseDate =
    typeof model?.releaseDate === "string"
      ? model.releaseDate
      : typeof model?.created === "number" && Number.isFinite(model.created)
        ? new Date(model.created * 1000).toISOString()
        : undefined;
  return { releaseDate, id: typeof model?.id === "string" ? model.id : "" };
}

/**
 * The action a caller should take for each failure class. Deterministic strings
 * so the agent branches on a known value instead of parsing prose.
 */
export const NEXT_STEP: Record<FailureReason, string> = {
  cancelled:
    "you stopped this slot; nothing is wrong with it. Re-run it if you still want its vote",
  timeout: "grid mode only — magmux ended the pane. The orchestrator has no deadline",
  boot_timeout:
    "the child never reached its prompt before the boot deadline — read the evidence " +
    "screen: an empty one means Claude Code drew nothing (a stalled machine or a hung " +
    "start); one that kept changing is usually a slow MCP server start",
  boot_blocked:
    "a screen claudish does not know stopped boot (vim editing mode, an unnamed dialog in a " +
    "run nobody can answer, or a dialog whose options it cannot read) — its text is in " +
    "`what`; turn vim mode off, or answer it once interactively in that directory. " +
    "create_session and team mode 'run' wait in AWAITING_DIALOG for a readable dialog instead",
  first_run_dialog:
    "a first-run dialog stopped a run nobody can answer during boot (team 'judge', " +
    "'run-and-judge', the CLI), or a prompt's admission. Run claude (or claudish --model X) " +
    "once interactively in that directory and answer the dialog named in `what`, or start the " +
    "work with create_session or team mode 'run', which wait in AWAITING_DIALOG for your " +
    "answer; claudish never accepts it for you. For an `Adding a new " +
    "directory` dialog, trust the pane root above its `launch-…` folder " +
    "(`/tmp/claudish-mux-<uid>` unless CLAUDISH_PANE_ROOT is set), never the launch folder",
  agent_rejected: "fix the agent name; the available agents are listed in `what`",
  prompt_not_accepted:
    "nothing shows that the REPL took the prompt — read `what` and the evidence screen before a retry",
  prompt_not_read:
    "the child never read all of its task file — check that its agent or tool flags allow " +
    "Read and that the model can call tools; `what` says which lines were read",
  child_exited: "read the evidence screen, then retry or drop the model",
  pane_lost: `magmux died — check \`magmux --version\` ≥ ${MIN_MAGMUX_VERSION} and retry`,
  blocked:
    "the child asked a question team cannot answer — make the prompt self-contained or use " +
    "create_session",
  api_error: "retry once, or route via a different provider (or@<model>)",
  refused: "the model refused — rephrase or drop the model",
  empty_output: "retry once; if it repeats, drop the model",
  shape_mismatch:
    "neither the reply (assistant text after the task was read) nor any file the slot wrote " +
    "with Write matched — the model did not produce it. Re-prompt with the required format " +
    "restated; do NOT count this slot as a vote",
  conversation_left:
    "the user left this session's conversation in its own pane (/clear or /resume); what it " +
    "had answered until then is kept. Start a new session if you need more",
};

// The preflight "no route" cell moved to `providers/preflight-chain.ts` with the
// rest of the preflight report; re-exported for existing importers.
export { noRouteCell } from "./providers/preflight-chain.js";

/** `18864` → `18.4KB`. */
function fmtSize(n: number): string {
  if (n <= 0) return "0B";
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Render a team run as a compact, self-delimiting card.
 *
 * Deliberately does NOT emit `JSON.stringify(status)` and does NOT inline raw
 * stderr/stdout. The previous implementation did both, which billed every
 * snippet TWICE — once JSON-escaped in the dump, once raw in the markdown block.
 * Measured worst case (6 models, 3 failures, both snippets at their 2000-char
 * cap): 28,403 B delivered, 12,000 B of it pure duplication (42%).
 *
 * Nothing is lost. Machine-readable status stays one `mode: "status"` call away
 * and on disk at `<session>/status.json`; full stderr/stdout stay in
 * `<session>/errors/<id>.log`, which the card names per failure. The card itself
 * carries reason + one-line detail + next step, which is what a caller needs to
 * decide, without paying for evidence it may never read.
 *
 * Self-delimiting because MCP `resource_link` blocks arrive flattened into the
 * text stream with no separator — a consumer must be able to see where this ends.
 */
/**
 * The MCP `effort` argument: undefined when absent, else a canonical level.
 * Throws a message naming the levels on anything else.
 */
export function effortArg(value: unknown): EffortLevel | undefined {
  if (value === undefined || value === null || value === "" || value === KEEP_EFFORT) {
    return undefined;
  }
  if (isEffortLevel(value)) return value;
  throw new Error(
    `Invalid 'effort': ${JSON.stringify(value)}. Expected one of ${EFFORT_LEVELS.join(", ")} ` +
      `or "${KEEP_EFFORT}" (list_models shows the recommended level per model and task type).`
  );
}

/** `task_type` on `team` and `create_session`: a short lower-case word the caller chooses. */
export const TASK_TYPE_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;

/** The `task_type` argument: null when absent; anything not matching the pattern is refused. */
export function taskTypeArg(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && TASK_TYPE_PATTERN.test(value)) return value;
  throw new Error(
    `invalid_args: 'task_type' must match ${TASK_TYPE_PATTERN.source} (e.g. research, plan, ` +
      `debug, judge, implement); got ${JSON.stringify(value)}`
  );
}

const TASK_TYPE_DESCRIPTION =
  "What kind of work this is, in one short word you choose: research, plan, debug, judge, " +
  `implement, test, … (${TASK_TYPE_PATTERN.source}). Shown beside the agent on every row, ` +
  "live and from the records, so a person can tell runs apart. Omit it when there is none; " +
  "anything else is refused as invalid_args before anything starts.";

/** Appended to the `team` tool description: where every slot runs. */
export const TEAM_CHECKOUT_NOTE =
  "EVERY SLOT RUNS IN YOUR OWN CHECKOUT: the directory this server was started in, one " +
  "working tree and one git branch shared by all slots and by you. team never creates a " +
  "git worktree. Slots that edit files or commit (an 'implement' or 'test' run) write " +
  "over each other and over your uncommitted work, and a slot can report another slot's " +
  "commit as its own. For separate checkouts, make them yourself: one " +
  "`git worktree add --detach <dir>` per model, then one create_session per model with " +
  "that directory as work_dir. create_session is in the session tool group, which the " +
  "default (CLAUDISH_MCP_TOOLS unset or `all`) includes.";

/** Appended to `task_type` on `team` only: `create_session` has no slots. */
export const TEAM_TASK_TYPE_CHECKOUT_NOTE =
  "It is a label only and changes nothing about where a slot runs: an 'implement' or " +
  "'test' run still puts every slot in your own checkout (see the tool description).";

/**
 * A `require_pattern` that accepts `**Verdict**:` and `**Verdict:**`, with or without
 * emphasis around the verdict word. Group 1 is the verdict; `\b` refuses `FAILURE`.
 */
export const REQUIRE_PATTERN_EMPHASIS_EXAMPLE =
  "\\*\\*Verdict(?:\\*\\*:|:\\*\\*)\\s*\\*{0,2}(PASS|CONDITIONAL|FAIL)\\b";

/** Appended to the `require_pattern` description. */
export const REQUIRE_PATTERN_EMPHASIS_NOTE =
  "Models often put Markdown emphasis around a mandated word: " +
  "`\\*\\*Verdict\\*\\*: (PASS|CONDITIONAL|FAIL)` does NOT match the answer " +
  "`**Verdict**: **FAIL**`, and a valid answer ends SHAPE_MISMATCH. Some models also " +
  "put the colon inside the bold: `**Verdict:** FAIL`. Allow both forms, and end the " +
  "word with \\b so FAILURE does not match: " +
  `\`${REQUIRE_PATTERN_EMPHASIS_EXAMPLE}\`.`;

/** The `effort` value that keeps Claude Code's own level, answering the clarification. */
export const KEEP_EFFORT = "default";

/**
 * When a caller sent no effort, the recommended levels of the models that have
 * any, by task type: `{model: {taskType: level}}`, keyed as the caller wrote the
 * model. Undefined when none has a row, so a call with nothing to recommend is
 * never stopped. A native Claude name is skipped: it is never asked for an effort.
 */
export function effortClarification(
  specs: readonly string[],
  efforts:
    | Readonly<Record<string, Readonly<Record<string, { effort: string }>>>>
    | undefined = currentEffortRecommendations()?.efforts
): Record<string, Record<string, string>> | undefined {
  if (!efforts) return undefined;
  const out: Record<string, Record<string, string>> = {};
  for (const spec of specs) {
    if (nativeRouteFor(spec) !== null) continue;
    const row = efforts[parseModelSpec(spec).model];
    if (!row) continue;
    out[spec] = Object.fromEntries(Object.entries(row).map(([task, rec]) => [task, rec.effort]));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The caller's strings, as given, whose spec after the provider strip is not a
 * native Claude name: `given[i]` is kept when `stripped[i]` is not native. The
 * strip can turn an unrequested `anthropic@claude-haiku-5-5` into the bare native
 * name, and a native Claude model is never asked for an effort. Keys stay the
 * caller's own strings, as `efforts` keys must read.
 */
export function givenWhereNotNative(
  given: readonly string[],
  stripped: readonly string[]
): string[] {
  return given.filter((_, i) => nativeRouteFor(stripped[i] ?? given[i]) === null);
}

/**
 * The answer that stops a call made with no effort: the caller knows its task,
 * so it picks the column and calls again. Starts nothing.
 */
function needsEffortResult(
  recommended: Record<string, Record<string, string>>,
  how: string
): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return {
    content: [
      {
        type: "text" as const,
        text:
          `needs_effort: nothing was started. Map your task to one task type and call again ${how}.\n` +
          `Recommended levels: ${JSON.stringify(recommended, null, 2)}`,
      },
    ],
    isError: true,
  };
}

/**
 * The MCP `team` `efforts` argument: one canonical level per model, keyed by a
 * string of `models` exactly. Undefined when absent; throws on a key that is
 * not in `models` or a value that is not a level, so a typo never runs a slot
 * at an effort the caller did not choose.
 */
export function modelEffortsArg(
  value: unknown,
  models: readonly string[]
): Record<string, EffortLevel> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid 'efforts': expected an object like {"<model>": "<level>"}.`);
  }
  const out: Record<string, EffortLevel> = {};
  for (const [model, level] of Object.entries(value)) {
    if (!models.includes(model)) {
      throw new Error(
        `Invalid 'efforts': ${JSON.stringify(model)} is not one of 'models' ` +
          `(${models.join(", ")}). Keys must match a 'models' entry exactly.`
      );
    }
    if (!isEffortLevel(level)) {
      throw new Error(
        `Invalid 'efforts' for ${model}: ${JSON.stringify(level)}. ` +
          `Expected one of ${EFFORT_LEVELS.join(", ")}.`
      );
    }
    out[model] = level;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** True when `id` is exactly a canonical model id of the cached cloud models catalog. */
function isCanonicalCatalogModel(id: string): boolean {
  return readAllModelsCache()?.entries.some((e) => e.modelId === id) ?? false;
}

/**
 * A model spec as claudish routing must see it. The calling agent often writes a
 * `provider@` the user never asked for (copied from a listing, or guessed), and
 * that bypasses the user's routing: their providers, preferences and overrides.
 * So the provider is removed unless the user required it (`required`), and only
 * where the bare name routes: a single `provider@model` whose model part is a
 * canonical model id of the cloud models catalog. Markers (`+pro`, `#fast`) stay.
 * A chain, a local or custom-URL provider, legacy syntax or a wire id the catalog
 * does not know as a model id (`kc@k3`) is returned unchanged.
 */
export function stripUnrequestedProvider(
  spec: string,
  required: boolean,
  isCatalogModel: (id: string) => boolean = isCanonicalCatalogModel
): string {
  if (required || parseModelChain(spec).length !== 1) return spec;
  const parsed = parseModelSpec(spec);
  if (!parsed.isExplicitProvider || parsed.isLegacySyntax) return spec;
  if (parsed.provider === "native-anthropic") {
    // claude@ is the Claude subscription, and it is never removed: a bare Claude
    // name follows the user's API-billing opt-in, while claude@ signs the login
    // only. The pane child reads the claude@ itself (`decideClaudeLaunch`), and a
    // spec it cannot serve is refused there, never routed.
    return spec;
  }
  // Only a built-in claudish provider: a user's custom endpoint (`corp-proxy@gpt-4o`)
  // names a vendor and a bill the bare name would not reach. An unrequested
  // `anthropic@claude-*` (the metered Claude API) is a builtin and strips to the
  // bare name, which runs on the Claude subscription.
  const builtin = BUILTIN_PROVIDERS.find((p) => p.name === parsed.provider);
  if (!builtin || builtin.isLocal || isLocalProviderName(parsed.provider)) return spec;
  if (!isCatalogModel(parsed.model)) return spec;
  return spec.slice(spec.indexOf("@") + 1);
}

/**
 * The MCP `team` `user_required_provider` (or `user_required_model`, by `name`)
 * argument: the specs, exactly as in `models` or `judges`, whose provider (or
 * model) the user named. Throws on anything else.
 */
export function userRequiredProvidersArg(
  value: unknown,
  specs: readonly string[],
  name = "user_required_provider"
): ReadonlySet<string> {
  if (value === undefined || value === null) return new Set();
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error(`Invalid '${name}': expected an array of model specs.`);
  }
  for (const spec of value as string[]) {
    if (!specs.includes(spec)) {
      throw new Error(
        `Invalid '${name}': ${JSON.stringify(spec)} is not one of the ` +
          `models (${specs.join(", ")}). Entries must match a 'models' or 'judges' entry exactly.`
      );
    }
  }
  return new Set(value as string[]);
}

/**
 * The tool error for the first caller-given spec `claude@` cannot serve, or that
 * names a custom endpoint a Claude builtin took over (`shadowedEndpointRefusal`), or
 * a web address claudish cannot serve (`rawUrlSpecRefusal`),
 * checked on the strings exactly as given, before any provider strip, model-choice stop or
 * effort question, so nothing is started for it. Undefined when every spec passes.
 */
export function claudeSpecRefusalResult(
  given: readonly string[]
): { content: Array<{ type: "text"; text: string }>; isError: true } | undefined {
  const refused = shadowedEndpointRefusal(given) ?? rawUrlSpecRefusal(given);
  if (refused) {
    return { content: [{ type: "text" as const, text: `Error: ${refused}` }], isError: true };
  }
  for (const spec of given) {
    const refusal = claudeSubscriptionSpecRefusal(spec);
    if (refusal) {
      return {
        content: [{ type: "text" as const, text: `Error: ${spec} refused: ${refusal}` }],
        isError: true,
      };
    }
  }
  return undefined;
}

/** One `{from, to}` per spec whose provider was removed, for the tool's answer and the log. */
export function strippedProviders(
  specs: readonly string[],
  required: ReadonlySet<string>,
  isCatalogModel?: (id: string) => boolean
): { specs: string[]; stripped: Array<{ from: string; to: string }> } {
  const proposed = specs.map((from) =>
    stripUnrequestedProvider(from, required.has(from), isCatalogModel)
  );
  // Two different specs that would strip to one name (`or@kimi-k3`, `kc@kimi-k3`)
  // are a provider comparison: both keep their provider, so neither slot loses
  // its route or its effort to the other.
  const stripped: Array<{ from: string; to: string }> = [];
  const out = specs.map((from, i) => {
    const to = proposed[i];
    if (to === from) return from;
    const collides = proposed.some((other, j) => j !== i && other === to && specs[j] !== from);
    if (collides) return from;
    stripped.push({ from, to });
    return to;
  });
  if (stripped.length > 0) {
    log(`[mcp] provider removed: ${stripped.map((x) => `${x.from} -> ${x.to}`).join(", ")}`);
  }
  return { specs: out, stripped };
}

/** The note a tool answer carries when it removed a provider. */
function strippedNote(stripped: ReadonlyArray<{ from: string; to: string }>): string | undefined {
  if (stripped.length === 0) return undefined;
  return (
    `Provider removed so claudish routing decides: ${stripped.map((x) => `${x.from} -> ${x.to}`).join(", ")}. ` +
    "Pass 'user_required_provider' only when the user named the provider."
  );
}

/** What {@link modelChoiceProblems} reads about a bare name; a seam for tests. */
export interface ModelChoiceFacts {
  /** The recommended list. Null when none is on disk: then nothing is refused. */
  recommended: readonly RecommendedModelEntry[] | null;
  /** A user routing rule matches the name: the user's own routing decides it. */
  userRule: (model: string) => boolean;
  /** The cloud models catalog has the name as a model id or alias. */
  inCatalog: (model: string) => boolean;
  /**
   * An account's stored dynamic models catalog carries a name the cloud models
   * catalog lacks (`swe-1.7` on Devin): routing gathers that account's candidate.
   */
  accountListed: (model: string) => boolean;
  /**
   * The canonical id the catalog resolves the name to: `MiniMax-M3`, the alias
   * `k3` or the route variant `gemini-4-argon-high` name a recommended model.
   * Absent: the name itself.
   */
  canonicalId?: (model: string) => string | undefined;
  /**
   * A name the catalog lacks may still route: the user's `defaultProvider` is a
   * provider of their choosing (LiteLLM, a custom endpoint), project rules live
   * in a `work_dir` this server cannot read, or no catalog is readable (routing
   * then refuses on its own). Absent: false.
   */
  catalogMissAllowed?: (model: string) => boolean;
}

/**
 * The recommended list read when the live one cannot be: the bundled
 * recommended list while it is the catalog (offline), else the one last
 * stored. An empty bundled list gives way to the stored one. Null when
 * neither exists.
 */
export function recommendedSource(
  bundledActive: boolean,
  stored: () => RecommendedModelsDoc | null,
  bundled: () => RecommendedModelsDoc
): { doc: RecommendedModelsDoc; source: "bundled" | "stored" } | null {
  if (bundledActive) {
    const doc = bundled();
    if (doc.models.length > 0) return { doc, source: "bundled" };
  }
  const doc = stored();
  return doc ? { doc, source: "stored" } : null;
}

/** The recommended list a model check reads (`recommendedSource`). */
function recommendedModelsForChoice(): RecommendedModelEntry[] | null {
  return (
    recommendedSource(bundledListActive(), readLastRecommendedModels, bundledRecommendedModelsDoc)
      ?.doc.models ?? null
  );
}

/**
 * The facts for live calls. `lists` is the accounts' stored dynamic models
 * catalogs, loaded beforehand (`loadAccountModelsLists`, no network); absent, no
 * name is account-listed.
 */
function liveModelChoiceFacts(
  opts: { projectRulesReadable?: boolean } = {},
  lists: AccountModelsListSnapshot = new Map()
): ModelChoiceFacts {
  const recommended = recommendedModelsForChoice();
  if (!recommended || recommended.length === 0) {
    log("[mcp] model check skipped: no recommended models list on disk");
  }
  let rules: ReturnType<typeof loadRoutingRules> | undefined;
  return {
    recommended: recommended && recommended.length > 0 ? recommended : null,
    userRule: (model) => {
      rules ??= loadRoutingRules();
      return matchRoutingRuleKey(model, rules) !== null;
    },
    inCatalog: (model) => !gatherRouteCandidates(model).catalogMiss,
    accountListed: (model) =>
      gatherRouteCandidates(model, undefined, lists).candidates.some(
        (candidate) => candidate.source === "account-listed"
      ),
    canonicalId: (model) => catalogModelId(model),
    catalogMissAllowed: (model) => {
      if (opts.projectRulesReadable === false) return true;
      if (!gatherRouteCandidates(model).catalogReadable) return true;
      const fallback = effectiveDefaultProvider();
      return fallback !== "" && fallback !== DEFAULT_FALLBACK_PROVIDER;
    },
  };
}

/** A model the caller sent that nothing was started for, and the recommended ids that match it. */
export interface ModelChoiceProblem {
  /** As the caller wrote it. */
  spec: string;
  kind: "unknown_model" | "not_recommended";
  /** Recommended ids of the same family or vendor, newest first. */
  matching: string[];
  /** True for a web address; `spec` then shows its origin only. */
  address?: boolean;
}

/**
 * The first run of letters of an id, lowercased: `gpt` for `gpt-6.1-sol`,
 * `qwen` for `qwen3.8-max`. Two ids with the same one are one family.
 */
function familyOf(id: string): string {
  return /^[a-z]+/i.exec(id)?.[0].toLowerCase() ?? id.toLowerCase();
}

/** Why one spec may not start unasked, with its model part; undefined when it may. */
function bareNameVerdict(
  spec: string,
  recommendedIds: ReadonlySet<string>,
  facts: ModelChoiceFacts
): { kind: ModelChoiceProblem["kind"]; model: string } | undefined {
  if (parseModelChain(spec).length !== 1 || nativeRouteFor(spec) !== null) return undefined;
  const parsed = parseModelSpec(spec);
  if (parsed.isExplicitProvider || parsed.isLegacySyntax) return undefined;
  const model = parsed.model;
  if (recommendedIds.has(model) || facts.userRule(model)) return undefined;
  const canonical = facts.canonicalId?.(model);
  if (canonical !== undefined && recommendedIds.has(canonical)) return undefined;
  if (facts.inCatalog(model)) return { kind: "not_recommended", model };
  if (facts.accountListed(model) || facts.catalogMissAllowed?.(model)) return undefined;
  return { kind: "unknown_model", model };
}

/**
 * The bare names a calling agent sent that are not a model it may start
 * unasked: a name that is no model at all (`gpt`, `minimax`), or a catalog
 * model the recommended list does not hold (`gpt-5`, guessed from memory).
 * `pairs` holds each spec as the caller wrote it and as it will run (provider
 * removed). Never refused: a model the user named (`required`), an explicit
 * `provider@`, a chain, a native Claude name, a name a user routing rule routes or
 * an account's dynamic models catalog carries, and any name at all when no
 * recommended list exists.
 *
 * A web address the user did not name is always refused: the caller would choose the
 * host the prompt goes to. It is shown by its origin only.
 */
export function modelChoiceProblems(
  pairs: ReadonlyArray<{ given: string; spec: string }>,
  required: ReadonlySet<string>,
  facts: ModelChoiceFacts = liveModelChoiceFacts()
): ModelChoiceProblem[] {
  const problems: ModelChoiceProblem[] = pairs
    .filter(({ given }) => !required.has(given) && modelSpecNamesRawUrl(given))
    .map(({ given }) => ({
      spec: modelSpecForMessage(given),
      kind: "unknown_model",
      matching: [],
      address: true,
    }));
  const recommended = facts.recommended;
  if (!recommended) return problems;
  const ids = new Set(recommended.map((m) => m.id));
  for (const { given, spec } of pairs) {
    if (required.has(given)) continue;
    const verdict = bareNameVerdict(spec, ids, facts);
    if (!verdict) continue;
    const { kind, model } = verdict;
    const family = familyOf(model);
    const matching = [
      ...new Set(
        recommended
          .filter(
            (m) => familyOf(m.id) === family || m.provider.toLowerCase() === model.toLowerCase()
          )
          .sort(compareByReleaseDateDesc)
          .map((m) => m.id)
      ),
    ];
    problems.push({ spec: given, kind, matching });
  }
  if (problems.length > 0) {
    log(`[mcp] model check: ${problems.map((p) => `${p.spec} ${p.kind}`).join(", ")}`);
  }
  return problems;
}

/** The recommended list as a tool answer shows it: one row per id, its tiers joined. */
function recommendedChoices(
  recommended: readonly RecommendedModelEntry[]
): Array<{ id: string; vendor: string; tiers: string[]; released?: string }> {
  const byId = new Map<
    string,
    { id: string; vendor: string; tiers: string[]; released?: string }
  >();
  for (const m of recommended) {
    const row = byId.get(m.id);
    if (row) {
      row.tiers.push(m.recommendationTier);
      continue;
    }
    byId.set(m.id, {
      id: m.id,
      vendor: m.provider,
      tiers: [m.recommendationTier],
      ...(m.releaseDate ? { released: m.releaseDate } : {}),
    });
  }
  return [...byId.values()];
}

/**
 * The recommended models a `search_models` query names, newest first: an id
 * containing a query word, of a query word's family, or of a vendor the query
 * names. Run13: the agent took `gpt-5.5` from the OpenRouter listing, which
 * the model check then refused.
 */
export function recommendedSearchMatches(
  query: string,
  recommended: readonly RecommendedModelEntry[]
): Array<{ id: string; vendor: string; tiers: string[]; released?: string }> {
  const words = query
    .toLowerCase()
    .split(/[\s,/]+/)
    .filter((w) => w.length >= 2);
  if (words.length === 0) return [];
  const hits = recommended.filter((m) => {
    const id = m.id.toLowerCase();
    return words.some(
      (w) => id.includes(w) || familyOf(m.id) === familyOf(w) || m.provider.toLowerCase() === w
    );
  });
  return recommendedChoices([...hits].sort(compareByReleaseDateDesc));
}

/**
 * The answer that stops a call naming a model the agent should not start
 * unasked. The agent knows the task and what the user asked for, so it picks
 * from the recommended list and calls again. Starts nothing.
 */
function modelChoiceResult(
  problems: readonly ModelChoiceProblem[],
  recommended: readonly RecommendedModelEntry[],
  how: string
): { content: Array<{ type: "text"; text: string }>; isError: true } {
  const addresses = problems.filter((p) => p.address);
  const unknown = problems.filter((p) => p.kind === "unknown_model" && !p.address);
  const old = problems.filter((p) => p.kind === "not_recommended");
  const lines = [
    `${unknown.length + addresses.length > 0 ? "unknown_model" : "not_recommended"}: nothing was started.`,
  ];
  if (addresses.length > 0) {
    lines.push(
      `A web address, not a model the user is known to have named: ${addresses.map((p) => p.spec).join(", ")}. ` +
        `Pick a recommended model. If the user named this exact address, call again ${how}.`
    );
  }
  if (unknown.length > 0) {
    lines.push(
      `Not a model id: ${unknown.map((p) => JSON.stringify(p.spec)).join(", ")}. ` +
        "Pick the recommended model that best fits the task (for a family name, the newest " +
        "of the matching ids) and call again with its id."
    );
  }
  if (old.length > 0) {
    lines.push(
      `Not in the recommended list: ${old.map((p) => JSON.stringify(p.spec)).join(", ")}. ` +
        "Re-evaluate the choice against the recommended models below and call again with one " +
        `of them. If the user named this exact model, call again ${how}.`
    );
  }
  const matching = Object.fromEntries(
    problems.filter((p) => !p.address).map((p) => [p.spec, p.matching])
  );
  lines.push(`Matching recommended ids: ${JSON.stringify(matching, null, 2)}`);
  // run13: an agent retried with an effort it made up, so needs_effort never
  // answered and the table's level never reached it. The rows go with the ids.
  const efforts = effortClarification([...new Set(problems.flatMap((p) => p.matching))]);
  if (efforts) {
    lines.push(
      "Recommended effort for those ids, by task type (pass your task's level with the model " +
        `you pick): ${JSON.stringify(efforts, null, 2)}`
    );
  }
  lines.push(`Recommended models: ${JSON.stringify(recommendedChoices(recommended), null, 2)}`);
  return { content: [{ type: "text" as const, text: lines.join("\n") }], isError: true };
}

/** The model-check answer for a call, or undefined when every model may start. */
async function modelChoiceStop(
  pairs: ReadonlyArray<{ given: string; spec: string }>,
  required: ReadonlySet<string>,
  how: string,
  opts: { projectRulesReadable?: boolean } = {}
): Promise<ReturnType<typeof modelChoiceResult> | undefined> {
  // Disk only, never the network: the check must not wait on a provider.
  const facts = liveModelChoiceFacts(opts, await loadAccountModelsLists());
  const problems = modelChoiceProblems(pairs, required, facts);
  if (problems.length === 0) return undefined;
  return modelChoiceResult(problems, facts.recommended ?? [], how);
}

/**
 * The answer of a debug tool that has no `user_required_model` to a web address, or
 * undefined. Without it, those tools would reach a host the user never named.
 */
function webAddressResult(
  specs: readonly string[],
  tool: string
): { content: Array<{ type: "text"; text: string }>; isError: true } | undefined {
  const address = specs.find(modelSpecNamesRawUrl);
  if (address === undefined) return undefined;
  const text =
    `unknown_model: nothing was started. ${tool} takes no web address (${modelSpecForMessage(address)}). ` +
    "If the user named it, use run_prompt with user_required_model: true.";
  return { content: [{ type: "text" as const, text }], isError: true };
}

/** The schema text of the boolean `user_required_model` (run_prompt, create_session). */
const USER_REQUIRED_MODEL_DESCRIPTION =
  "True only when the USER named this exact model: it then runs even when it is not in the " +
  "recommended list. Never set it for a model you chose yourself.";

/**
 * Build the flag list handed to every child Claude Code process.
 *
 * Two inputs, deliberately: `agent` is first-class because selecting a
 * subagent is the common case and a caller should not have to know the flag
 * spelling, and `claude_flags` stays open because claudish forwards ANY
 * unrecognised flag to Claude Code (cli.ts catch-all) — so `--effort`,
 * `--permission-mode`, `--allowedTools` and anything added later work without
 * a claudish release.
 *
 * The dedicated parameter WINS: if `claude_flags` also carries an `--agent`,
 * that pair is dropped rather than emitted twice, so the effective agent is
 * always the one the caller named explicitly.
 */
export function buildChildClaudeFlags(agent: unknown, claudeFlags: unknown): string[] | undefined {
  const extra = typeof claudeFlags === "string" ? claudeFlags.split(/\s+/).filter(Boolean) : [];
  const named = typeof agent === "string" ? agent.trim() : "";

  if (named.startsWith("-")) {
    throw new Error(
      `Invalid 'agent': ${named}. Expected a subagent name (e.g. "dev:reviewer"), not a flag.`
    );
  }

  const cleaned: string[] = [];
  for (let i = 0; i < extra.length; i++) {
    const tok = extra[i];
    // ONLY `--agent`. NOT `--agents`, which is an unrelated Claude Code flag
    // ("--agents <json>: JSON object defining custom agents") — stripping it
    // would silently discard the caller's custom agent DEFINITIONS while they
    // believe they were passed.
    if (named && (tok === "--agent" || tok.startsWith("--agent="))) {
      // Skip the flag and, for the space-separated form, its value. A dangling
      // `--agent` with no value drops just the flag.
      if (tok === "--agent" && extra[i + 1] && !extra[i + 1].startsWith("-")) i++;
      continue;
    }
    cleaned.push(tok);
  }

  const flags = [...(named ? ["--agent", named] : []), ...cleaned];
  return flags.length > 0 ? flags : undefined;
}

/**
 * The prose that stops a caller reading `outputSize` as progress.
 *
 * A slot's `outputSize` is written once, when it finishes, so a working slot
 * always reports 0. Real orchestrators have read that 0 next to a 20-minute-old
 * `startedAt` and concluded the slot produced nothing; one then had to reason its
 * way back out in front of the user. The note leads with that, because a caller
 * skimming a JSON blob reads the first clause and stops.
 *
 * Returned only while some slot is not terminal — on a settled run the states are
 * final, `outputSize` means exactly what it says, and this would be noise.
 */
export function teamStatusNote(opts: {
  anyActive: boolean;
  live: boolean;
  /** slots whose turn sits in `finishing` with no end-of-turn record (R3-M4) */
  endRecordMissing?: string[];
}): string | undefined {
  if (!opts.anyActive) return undefined;
  const trap =
    "outputSize is the size of the FINAL answer and is written once, when a slot " +
    "finishes. Every slot still working therefore reports 0 however much work it has " +
    "done: it is NOT a progress signal, and 0 there does not mean the slot produced nothing.";
  // No live handles means this server did not spawn the run, or was restarted
  // under it. Promising fields that are null would send the reader after
  // evidence that is not there.
  if (!opts.live) {
    return (
      `${trap} This run is not live in this process — it was started elsewhere, or this ` +
      "server restarted — so there are no liveness fields for it and the states above are " +
      "whatever was last written to status.json."
    );
  }
  const missing = opts.endRecordMissing ?? [];
  const missingNote = missing.length
    ? ` Slot(s) ${missing.join(", ")}: the model's message ended long ago with a static ` +
      "screen and no Stop hook running, but Claude Code never wrote its end-of-turn record " +
      "(turn_end_record_missing). Nothing ends such a slot on a timer — cancel it if it " +
      "stays this way."
    : "";
  return (
    `${trap} Judge a working slot on three fields read TOGETHER: ` +
    "live_output_bytes_by_slot (answer bytes so far, the number outputSize will become), " +
    "idle_seconds_by_slot (seconds of silence) and activity_by_slot (what it is doing: a " +
    'tool name, "thinking", "background" or "finishing"). Silence while a tool runs is a ' +
    "build or test suite, and is not a failure signal. Nothing cancels on your behalf — " +
    `use mode:"cancel" if you decide to.${missingNote}`
  );
}

/** A persisted state outside the closed set reads FAILED (terminal), as §8 B says. */
function slotStateOf(m: ModelStatus): string {
  return (SLOT_STATES as readonly string[]).includes(m.state) ? m.state : "FAILED";
}

/**
 * Assemble the `status` response: the legacy path-based payload, the contract's
 * `contract_version`/`capabilities`, and `run` (§8 B). Pure and exported so the payload
 * can be tested without spawning a run: every liveness input is a parameter.
 */
export function buildTeamStatusPayload(opts: {
  status: TeamStatus;
  sessionPath: string;
  idle: Record<string, number> | null;
  activity: Record<string, string> | null;
  liveBytes: Record<string, number> | null;
  run: TeamRunRow;
  endRecordMissing?: string[];
}): Record<string, unknown> {
  const { status, sessionPath, idle, activity, liveBytes } = opts;
  // Keyed on the states, not on liveness. A run this server never spawned can still
  // show working slots from a stale status.json, and that is precisely a reader who
  // is about to misjudge an `outputSize` of 0.
  const anyActive = Object.values(status.models).some(
    (m) => !TERMINAL_STATES.includes(slotStateOf(m) as SlotState)
  );
  const note = teamStatusNote({
    anyActive,
    live: idle !== null,
    endRecordMissing: opts.endRecordMissing,
  });
  return {
    ...status,
    // §8 B: the legacy `models[slot].state` uses the same closed SlotState set as `run`
    // (a pre-contract status.json can still say PENDING; it reads as FAILED, like `run`)
    models: Object.fromEntries(
      Object.entries(status.models ?? {}).map(([id, m]) => [id, { ...m, state: slotStateOf(m) }])
    ),
    // Bytes of answer produced SO FAR, per slot still working. `outputSize` cannot
    // answer this.
    live_output_bytes_by_slot: liveBytes,
    idle_seconds_by_slot: idle,
    // What each slot is DOING, which is what makes the idle number readable. Silence
    // while a tool runs is a build; the same silence in "thinking" is a stalled answer.
    activity_by_slot: activity,
    ...(note ? { note } : {}),
    // The rendered result card, once there is a result to render.
    ...(anyActive ? {} : { summary: formatTeamResult(status, sessionPath) }),
    ...contractMeta(),
    run: opts.run,
  };
}

/** One failed slot on the result card: reason, what happened, next step, evidence. */
function failureLines(id: string, m: ModelStatus): string[] {
  const reason = m.error?.reason;
  const out = [`  ${id}  ${slotStateOf(m)}  reason=${reason ?? "unknown"}`];
  // A blocked slot's detail is the question it stopped on.
  if (m.error?.detail)
    out.push(`      ${reason === "blocked" ? "question" : "what"}: ${m.error.detail}`);
  out.push(`      next: ${(reason && NEXT_STEP[reason]) || "read the evidence log"}`);
  out.push(
    m.error?.errorLogPath
      ? `      evidence: ${m.error.errorLogPath}`
      : "      evidence: NONE CAPTURED — orchestrator bug, report via report_error"
  );
  return out;
}

export function formatTeamResult(status: TeamStatus, sessionPath: string): string {
  const entries = Object.entries(status.models).sort(([a], [b]) => a.localeCompare(b));
  // Everything that is not COMPLETED belongs with the failures: EMPTY (the turn settled
  // but its answer is unusable), SHAPE_MISMATCH (an answer that misses require_pattern),
  // CANCELLED (the caller stopped it), FAILED and TIMEOUT.
  // Filing EMPTY under "succeeded" is what forced callers to infer failure from
  // outputSize by hand.
  const succeeded = entries.filter(([, m]) => m.state === "COMPLETED");
  const failed = entries.filter(([, m]) => m.state !== "COMPLETED");

  const lines: string[] = [];
  lines.push(`<<<TEAM_RESULT path="${sessionPath}">>>`);
  lines.push(
    `status: ${failed.length === 0 ? "ok" : succeeded.length === 0 ? "all-failed" : "partial"}` +
      ` — ${succeeded.length}/${entries.length} succeeded`
  );

  if (succeeded.length > 0) {
    lines.push("succeeded:");
    for (const [id, m] of succeeded) {
      lines.push(`  ${id}  ${fmtSize(m.outputSize)}  response-${id}.md`);
      // R3-M5: an open background shell (or a truncated turn) is worth a line.
      for (const a of m.anomalies ?? []) lines.push(`      note: ${a}`);
    }
  }

  if (failed.length > 0) {
    lines.push("failures:");
    for (const [id, m] of failed) lines.push(...failureLines(id, m));
    lines.push("actions:");
    lines.push("  final screen and answer for one failure → Read the evidence path above");
    lines.push(
      `  machine-readable status                → team(mode="status", path="${sessionPath}")`
    );
    lines.push(
      `  report a provider bug                  → report_error(session_path="${sessionPath}")`
    );
  }

  lines.push("<<<END_TEAM_RESULT>>>");
  return lines.join("\n");
}

// ─── team: the mod-contract verbs (§8 A–D) ───────────────────────────────────

type ToolAnswer = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** `allowance_status`'s `provider` values and the account pool each names. */
const ALLOWANCE_PROVIDERS = { codex: "openai-codex", claude: "native-anthropic" } as const;

/**
 * `allowance_status`'s answer: `allowance: null` with a reason when no account
 * of the pool is configured or the report cannot be built. An unreadable
 * account list is not "no pool": the report reads the ledger, so it is tried
 * anyway.
 */
async function allowanceStatus(
  horizonMs: number,
  provider: (typeof ALLOWANCE_PROVIDERS)[keyof typeof ALLOWANCE_PROVIDERS] = "openai-codex"
): Promise<AllowanceStatusAnswer> {
  const meta = contractMeta();
  const { getAccountRegistry } = await import("./auth/accounts/registry.js");
  try {
    if (!getAccountRegistry().hasConfiguredAccounts(provider))
      return { ...meta, allowance: null, reason: `no account pool is configured for ${provider}` };
  } catch {
    /* presence unknown: let the report decide */
  }
  try {
    const { getAllowanceService } = await import("./auth/accounts/allowance-service.js");
    return { ...meta, allowance: await getAllowanceService().report(provider, horizonMs) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ...meta, allowance: null, reason: `the allowance report failed: ${message}` };
  }
}

/**
 * `allowance_status` with `render`: the pool the session spends (none: `allowance: null` with a
 * reason), its report's header, and the row or the panel drawn by claudish as styled lines
 * (`mcp/allowance-render.ts`). The report sections are not sent.
 */
async function allowanceRendered(horizonMs: number, render: RenderArg): Promise<object> {
  const provider = poolForSession(render.session);
  if (provider === null)
    return { ...contractMeta(), allowance: null, reason: NO_POOL_SESSION_REASON };
  const answer = await allowanceStatus(horizonMs, provider);
  if (answer.allowance === null) return answer;
  const report = answer.allowance as AllowanceReport;
  const { viewOfReport } = await import("./allowance-panel/view-of-report.js");
  const { withSwitchAtScale } = await import("./auth/accounts/switch-at-view.js");
  // The switch-at facts come from the switching rule; the panel only draws them.
  const view = withSwitchAtScale(
    viewOfReport(report, {
      vendor: vendorOf(provider),
      ...(await switchViewOptions(provider)),
    })
  );
  const { contract_version, capabilities } = answer;
  const base = {
    contract_version,
    capabilities,
    allowance: reportHeader(report, ALLOWANCE_REPORT_SECTIONS),
  };
  return renderedAnswer(base, view, render, Date.now());
}

/**
 * `allowance_status`'s `sections`: absent → undefined (the full report); else a
 * non-empty array of names from ALLOWANCE_REPORT_SECTIONS, returned sorted and
 * deduplicated. Anything else is `invalid_args`.
 */
function allowanceSectionsArg(value: unknown): AllowanceReportSection[] | undefined {
  if (value === undefined) return undefined;
  const known = ALLOWANCE_REPORT_SECTIONS as readonly string[];
  if (!Array.isArray(value) || value.length === 0)
    throw new ContractErrorException(
      "invalid_args",
      `'sections' must be a non-empty array of ${known.join(", ")}`
    );
  for (const name of value) {
    if (typeof name !== "string" || !known.includes(name))
      throw new ContractErrorException(
        "invalid_args",
        `'sections' has an unknown section ${JSON.stringify(name)}; known: ${known.join(", ")}`
      );
  }
  return [...new Set(value as AllowanceReportSection[])].sort();
}

/**
 * The answer cut to `sections` (AFTER the full report was built): the header
 * keys, and only the requested sections. `sections` is added beside the meta
 * so a reader tells a partial report from a full one. A null `allowance` is
 * returned as is.
 */
function allowanceSections(
  answer: AllowanceStatusAnswer,
  sections: AllowanceReportSection[] | undefined
): AllowanceStatusAnswer {
  if (sections === undefined || answer.allowance === null) return answer;
  const dropped = new Set<string>(
    ALLOWANCE_REPORT_SECTIONS.filter((section) => !sections.includes(section))
  );
  const allowance = Object.fromEntries(
    Object.entries(answer.allowance).filter(([key]) => !dropped.has(key))
  ) as AllowanceStatusAnswer["allowance"];
  const { contract_version, capabilities, ...rest } = answer;
  return { contract_version, capabilities, sections, ...rest, allowance };
}

function contractAnswer(value: unknown): ToolAnswer {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/**
 * `allowance_status`'s answer, COMPACT: indented, a full report measured 61,681
 * bytes (37,758 compact), over Claude Code's MCP result cap, which replaces the
 * answer with a "saved to file" stub the mod band never reads.
 */
function compactAnswer(value: unknown): ToolAnswer {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

/** Every §8 verb answers its errors as the `ContractError` JSON with `isError: true`. */
function contractErrorAnswer(e: unknown): ToolAnswer {
  const err =
    e instanceof ContractErrorException
      ? e
      : new ContractErrorException("invalid_args", e instanceof Error ? e.message : String(e));
  return {
    content: [{ type: "text", text: JSON.stringify(err.toContractError()) }],
    isError: true,
  };
}

function contractPath(raw: unknown, mode: string): string {
  if (typeof raw !== "string" || !raw)
    throw new ContractErrorException("invalid_args", `'path' is required for mode '${mode}'`);
  try {
    return validateSessionPath(raw);
  } catch (e) {
    throw new ContractErrorException("invalid_args", e instanceof Error ? e.message : String(e));
  }
}

function optionalString(raw: unknown, name: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || !raw)
    throw new ContractErrorException("invalid_args", `'${name}' must be a non-empty string`);
  return raw;
}

/**
 * A required string argument such as `session_id`. The client does not enforce
 * the schema's `required`: `get_diagnostics {}` once reached a path join and
 * answered `The "paths[1]" property must be of type string, got undefined`.
 */
function requiredString(raw: unknown, name: string): string {
  const value = optionalString(raw, name);
  if (value === undefined)
    throw new ContractErrorException("invalid_args", `'${name}' is required`);
  return value;
}

/** `visible`, with the caller's error in the form both starting tools answer. */
function visibleArg(raw: unknown): boolean {
  if (raw !== undefined && raw !== null && typeof raw !== "boolean")
    throw new Error("invalid_args: 'visible' must be a boolean");
  return raw === true;
}

/** A boolean argument: absent → false; anything but a JSON boolean is the caller's error. */
function optionalBoolean(raw: unknown, name: string): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== "boolean")
    throw new ContractErrorException("invalid_args", `'${name}' must be a boolean`);
  return raw;
}

/** An integer argument such as `since_seq`; absent → undefined. */
function optionalInteger(raw: unknown, name: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw))
    throw new ContractErrorException("invalid_args", `'${name}' must be an integer`);
  return raw;
}

/**
 * The replay opens' `cols` and `rows`: absent (`undefined`) → undefined; anything GIVEN, a JSON
 * `null` included, must be an integer, else `invalid_args`, raised before any lookup. The
 * integer twin of `givenString`.
 */
function givenInteger(raw: unknown, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw))
    throw new ContractErrorException("invalid_args", `'${name}' must be an integer`);
  return raw;
}

/** A required integer argument such as `cols`; absent or not an integer → `invalid_args`. */
function requiredInteger(raw: unknown, name: string, mode?: string): number {
  const n = optionalInteger(raw, name);
  if (n === undefined)
    throw new ContractErrorException(
      "invalid_args",
      `'${name}' is required${mode ? ` for mode '${mode}'` : ""}`
    );
  return n;
}

/**
 * The scroll verbs' request (`scroll_session`, `team(mode="scroll")`): exactly one of `by`
 * (a non-zero integer; negative = toward older content) and `to` (exactly "end").
 * Neither, both, `by: 0`, a fraction, a string or another `to` answer `invalid_args`.
 */
function scrollArgs(args: Record<string, unknown>): ScrollRequest {
  const by = optionalInteger(args.by, "by");
  const to = args.to;
  if (to !== undefined && to !== null && to !== "end")
    throw new ContractErrorException("invalid_args", `'to' must be "end"`);
  const hasTo = to === "end";
  if (by !== undefined && hasTo)
    throw new ContractErrorException("invalid_args", "give exactly one of 'by' and 'to', not both");
  if (hasTo) return { to: "end" };
  if (by === undefined)
    throw new ContractErrorException("invalid_args", "one of 'by' and 'to' is required");
  if (by === 0) throw new ContractErrorException("invalid_args", "'by' must not be 0");
  return { by };
}

/**
 * The transcript verbs' `since` (`transcript_session`, `team(mode="transcript")`): absent →
 * undefined (from the start); else a non-empty string in cursor syntax. Syntax only — a
 * cursor from another transcript, past the end or off a line start is found after the
 * lookup. Errors are `invalid_args`.
 */
function transcriptSince(raw: unknown): TranscriptCursor | undefined {
  const since = givenString(raw, "since");
  return since === undefined ? undefined : decodeCursor(since);
}

/**
 * The transcript verbs' optional string arguments (`since`, `run_id`): absent (`undefined`)
 * → undefined; anything GIVEN, a JSON `null` included, must be a non-empty string, else
 * `invalid_args`, raised before the session or run is looked up. `optionalString` instead
 * reads `null` as absent, for the older tools.
 */
function givenString(raw: unknown, name: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw)
    throw new ContractErrorException("invalid_args", `'${name}' must be a non-empty string`);
  return raw;
}

/** A byte or character count as the tool text writes it: `32,000`. */
function grouped(n: number): string {
  return n.toLocaleString("en-US");
}

/**
 * `team(mode="status")` (§8 B): the legacy payload of the newest run at `path` plus
 * `contract_version`, `capabilities` and `run`. Given a `run_id` that a newer run at the
 * same path superseded, only `run` and the contract keys: `status.json` there now
 * belongs to the newer run.
 */
export function teamStatusAnswer(path: string, runId?: string): Record<string, unknown> {
  let row: TeamRunRow | null = null;
  if (runId) {
    row = teamRunRow(path, runId);
    if (!row)
      throw new ContractErrorException(
        "unknown_run",
        `no team run with run_id ${runId} at ${path} is retained by this server`
      );
    if (isSupersededRun(runId)) return { ...contractMeta(), run: row };
  } else {
    row = teamRunRow(path);
  }
  let status: TeamStatus;
  try {
    status = getStatus(path);
  } catch (err) {
    // An absent status.json is normal before a run starts; a corrupt one is not.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      log(
        `[team] unreadable status.json at ${path}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (row) return { ...contractMeta(), run: row };
    throw new ContractErrorException(
      "unknown_run",
      `no team run at ${path}: no status.json there and no run held by this server`
    );
  }
  const live = teamLiveMaps(path, runId);
  return buildTeamStatusPayload({
    status,
    sessionPath: path,
    idle: live?.idle ?? null,
    activity: live?.activity ?? null,
    liveBytes: live?.liveBytes ?? null,
    run: row ?? teamRunRowFromDisk(path, status),
    endRecordMissing: live?.endRecordMissing,
  });
}

/** The read-only replays of this server; `session` tools and `team(mode="replay")` share them. */
const replays = new ReplayManager();

/**
 * `list` / `status` / `cancel` / `capture` / `resize` / `scroll` / `transcript` / `replay` /
 * `answer`: memory reads, the pane verbs, the transcript reader and the replay open, JSON
 * answers, ContractError errors.
 */
export async function teamContractVerb(
  mode:
    | "list"
    | "status"
    | "cancel"
    | "capture"
    | "resize"
    | "scroll"
    | "transcript"
    | "replay"
    | "answer",
  args: Record<string, unknown>
): Promise<ToolAnswer> {
  try {
    if (mode === "list") return contractAnswer(listTeamRuns());
    // Every argument's TYPE is checked before the run is looked up: a wrongly typed argument
    // is the caller's error whether or not the run exists (§8 E).
    const path = contractPath(args.path, mode);
    // 'transcript' and 'replay' read a given null `run_id` as invalid, not absent
    const runId =
      mode === "transcript" || mode === "replay"
        ? givenString(args.run_id, "run_id")
        : optionalString(args.run_id, "run_id");
    const slot = optionalString(args.slot, "slot");
    const sinceSeq = optionalInteger(args.since_seq, "since_seq");
    const spans = optionalBoolean(args.spans, "spans");
    const cols =
      mode === "resize"
        ? requiredInteger(args.cols, "cols", mode)
        : mode === "replay"
          ? givenInteger(args.cols, "cols")
          : undefined;
    const rows =
      mode === "resize"
        ? requiredInteger(args.rows, "rows", mode)
        : mode === "replay"
          ? givenInteger(args.rows, "rows")
          : undefined;
    const scroll = mode === "scroll" ? scrollArgs(args) : undefined;
    // `since` belongs to 'transcript' only (capture's integer is `since_seq`)
    const since = mode === "transcript" ? transcriptSince(args.since) : undefined;
    const option = mode === "answer" ? optionalString(args.option, "option") : undefined;
    const dialogId = mode === "answer" ? optionalString(args.dialog_id, "dialog_id") : undefined;
    switch (mode) {
      case "status":
        return contractAnswer(teamStatusAnswer(path, runId));
      case "cancel":
        return contractAnswer(await cancelTeamRun(path, slot, runId));
      case "capture": {
        if (slot === undefined)
          throw new ContractErrorException("invalid_args", "'slot' is required for mode 'capture'");
        return contractAnswer(captureTeamSlot(path, slot, sinceSeq, spans, runId));
      }
      case "resize": {
        if (slot === undefined)
          throw new ContractErrorException("invalid_args", "'slot' is required for mode 'resize'");
        return contractAnswer(
          await resizeTeamSlot(path, slot, cols as number, rows as number, runId)
        );
      }
      case "scroll": {
        if (slot === undefined)
          throw new ContractErrorException("invalid_args", "'slot' is required for mode 'scroll'");
        return contractAnswer(await scrollTeamSlot(path, slot, scroll as ScrollRequest, runId));
      }
      case "transcript": {
        if (slot === undefined)
          throw new ContractErrorException(
            "invalid_args",
            "'slot' is required for mode 'transcript'"
          );
        // compact: the answer is budgeted in bytes of its compact JSON (§ 2.3)
        return compactAnswer(transcriptTeamSlot(path, slot, since, runId));
      }
      case "replay": {
        if (slot === undefined)
          throw new ContractErrorException("invalid_args", "'slot' is required for mode 'replay'");
        // Without the session tools nothing could read or close the pane this would open.
        if (
          !resolveToolGroups((process.env.CLAUDISH_MCP_TOOLS || "all").toLowerCase()).has("session")
        )
          throw new ContractErrorException(
            "invalid_args",
            "mode 'replay' needs the session tools, which CLAUDISH_MCP_TOOLS leaves out"
          );
        return contractAnswer(
          await replays.open(replayTargetOfTeamSlot(path, slot, runId), { cols, rows })
        );
      }
      case "answer": {
        if (slot === undefined)
          throw new ContractErrorException("invalid_args", "'slot' is required for mode 'answer'");
        if (option === undefined)
          throw new ContractErrorException(
            "invalid_args",
            "'option' is required for mode 'answer'"
          );
        if (dialogId === undefined)
          throw new ContractErrorException(
            "invalid_args",
            "'dialog_id' is required for mode 'answer': pass the slot row's dialog.id"
          );
        return contractAnswer(await answerTeamSlotDialog(path, slot, option, runId, dialogId));
      }
    }
  } catch (e) {
    return contractErrorAnswer(e);
  }
}

/**
 * `report_error` sends data OFF this machine, so it gets the full treatment:
 * credentials AND the personal details that identify the user.
 *
 * Replaces a local implementation that knew only `sk-` keys — it missed Google
 * (`AIza…`), xAI, JWTs, GitHub tokens, and every `_TOKEN` / `_SECRET` / `_KEY`
 * variable that wasn't literally named `*_API_KEY`.
 */
const sanitize = sanitizeForReport;

// ─── Tool Definitions ────────────────────────────────────────────────────────

function defineTools(sessionManager: SessionManager, nested: boolean): ToolDefinition[] {
  const tools: ToolDefinition[] = [];

  // A nested server does not register `report_error` (mcp/nested-mode.ts), so an
  // error text must not point at it.
  const reportHint = (text: string): string => (nested ? "" : text);

  // ── Low-Level Tools ──────────────────────────────────────────────────

  /**
   * Append the 1Password failure block to an error a tool is about to return.
   *
   * Every op-source failure is deliberately non-fatal — a broken import must never
   * lock the user out — so the only report was `warnOnce` on STDERR. An MCP host
   * captures that stream and shows the user nothing, which is exactly why a
   * 1Password problem here reads as silence rather than an error: claudish was
   * explaining itself into a pipe nobody reads. Splicing the block into the tool
   * RESULT puts the explanation where the agent and the user will actually see it.
   *
   * Returns the message unchanged when 1Password played no part this run, so
   * non-op users and unrelated failures see byte-identical output.
   */
  function withOpFailureContext(message: string, subject: string): string {
    const block = renderOpFailureBlock(subject);
    return block.length === 0 ? message : `${message}\n\n${block.join("\n")}`;
  }

  tools.push({
    name: "run_prompt",
    description:
      "One quick prompt, straight to one model's API: a single request and its answer. No " +
      "Claude Code session, no tools, no files, no conversation state — this is not subagent " +
      "work. For a task that needs tools, files or more than one turn, use create_session " +
      "(one model) or team (several models). Non-Claude models (Kimi, GLM, Qwen, MiniMax, " +
      "Gemini, GPT, Grok, …) go through claudish's routing straight to the provider's API. " +
      "A Claude model name (claude-*, opus, sonnet, haiku) runs as one Claude Code " +
      "print-mode call on the user's own Claude Code login, with tools, MCP servers and " +
      "settings off. An answer that was cut off ends with a 'Cut off' line; a stream that " +
      "failed is an error, with the text written before it.",
    inputSchema: {
      type: "object",
      properties: {
        model: {
          type: "string",
          description:
            "Model name. Pass the bare name (e.g. 'gemini-4-argon'): claudish routing picks " +
            "the provider from the user's setup. A 'provider@' on a catalog model is removed " +
            "unless 'user_required_provider' is true. A bare Claude name (claude-*, opus, " +
            "sonnet, haiku) runs on Claude Code's own login.",
        },
        user_required_provider: {
          type: "boolean",
          description:
            "True only when the USER named the provider ('use OpenRouter for it'): the " +
            "'provider@model' spec is then sent as given.",
        },
        user_required_model: { type: "boolean", description: USER_REQUIRED_MODEL_DESCRIPTION },
        prompt: { type: "string", description: "The prompt to send to the model" },
        system_prompt: { type: "string", description: "Optional system prompt" },
        effort: {
          type: "string",
          enum: [...EFFORT_LEVELS, KEEP_EFFORT],
          description:
            "Reasoning effort for this request. Take it from list_models' " +
            "'Recommended effort by task type' table: your task's column, this model's row. " +
            "Omitted for a model that has a row, the call starts nothing and answers " +
            `'needs_effort' with that row; "${KEEP_EFFORT}" keeps Claude Code's own level. ` +
            "Mapped onto the levels the model's connection publishes. Ignored for a bare " +
            "Claude name.",
        },
      },
      required: ["model", "prompt"],
    },
    group: "low-level",
    // A single reasoning model can block for many minutes with nothing on the
    // wire. Handler body unchanged — the dispatch owns the keepalive.
    heartbeat: true,
    handler: async (args, ctx) => {
      try {
        const claudeRefusal = claudeSpecRefusalResult([args.model as string]);
        if (claudeRefusal) return claudeRefusal;
        await settleCatalogVerdictWithNoFile();
        const { specs, stripped } = strippedProviders(
          [args.model as string],
          new Set(args.user_required_provider === true ? [args.model as string] : [])
        );
        const choice = await modelChoiceStop(
          [{ given: args.model as string, spec: specs[0] }],
          new Set(args.user_required_model === true ? [args.model as string] : []),
          "with user_required_model: true"
        );
        if (choice) return choice;
        // Keyed as the caller wrote the model, like team's 'efforts' keys, and
        // asked only when the spec that will run is not native.
        const recommended =
          args.effort === undefined
            ? effortClarification(givenWhereNotNative([args.model as string], specs))
            : undefined;
        if (recommended) {
          return needsEffortResult(
            recommended,
            `with effort: "<level>" (effort: "${KEEP_EFFORT}" keeps Claude Code's own)`
          );
        }
        const result = await runPrompt(
          specs[0],
          args.prompt as string,
          args.system_prompt as string | undefined,
          ctx.signal,
          effortArg(args.effort)
        );
        const text = [strippedNote(stripped), formatRunPromptResult(result)]
          .filter(Boolean)
          .join("\n\n");
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: "text" as const,
              text: withOpFailureContext(
                `Error: ${errMsg}${reportHint(`\n\n---\n**To report this error**, use the \`report_error\` tool with \`error_type: "provider_failure"\` and \`model: "${args.model}"\`.`)}`,
                `while routing ${args.model}`
              ),
            },
          ],
          isError: true,
        };
      }
    },
  });

  tools.push({
    name: "list_models",
    description:
      "List recommended models for coding tasks, and the catalog's recommended reasoning " +
      "effort per model and task type (pass it as team 'efforts' or create_session / " +
      "run_prompt 'effort')",
    inputSchema: { type: "object" },
    group: "low-level",
    handler: async () => {
      await settleCatalogVerdictWithNoFile();
      // A failed fetch falls back to the list last written to disk, of any
      // generation, and says so; the reason goes to the log, never to stdout.
      let doc: RecommendedModelsDoc | null = null;
      let note = "";
      // With no catalog file and the backend settled as unreachable, a fetch would
      // only wait out its own timeout: go straight to the stored and bundled lists.
      const backendUnreachable = readDiskCatalog() === null && bundledListActive();
      if (backendUnreachable) {
        log("[mcp] list_models: backend unreachable, recommended list not fetched");
      } else {
        try {
          doc = await getRecommendedModels();
          if (!doc.models || doc.models.length === 0) {
            log("[mcp] list_models: the recommended list is empty");
            doc = null;
          }
        } catch (err) {
          log(`[mcp] list_models: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (!doc) {
        const fallback = recommendedSource(
          bundledListActive(),
          readLastRecommendedModels,
          bundledRecommendedModelsDoc
        );
        if (fallback?.source === "bundled") {
          doc = fallback.doc;
          note = `_${bundledListNote()}_`;
          log("[mcp] list_models: answered from the bundled recommended list");
        } else if (fallback) {
          doc = fallback.doc;
          note =
            "_The live catalog could not be read; this list is from generation " +
            `${doc.generationId ?? "unknown"}, the last one this machine stored._`;
          log(
            `[mcp] list_models: answered from stored generation ${doc.generationId ?? "unknown"}`
          );
        }
      }

      // getRecommendedModels wrote the sidecar on a fetch; an older one still
      // shows the last generation this machine read, unless the bundled
      // recommended list is the catalog, which brings its own efforts.
      const efforts = currentEffortRecommendations();
      const effortTable = efforts ? renderEffortTableMarkdown(efforts.efforts) : "";
      const listing = doc
        ? renderRecommendedMarkdown(doc)
        : "No recommended models found. Try search_models instead.";
      const text = [note, listing, effortTable].filter(Boolean).join("\n\n");
      return { content: [{ type: "text" as const, text }] };
    },
  });

  tools.push({
    name: "search_models",
    description:
      "Search OpenRouter's listing by name, provider, or capability, and cross-reference " +
      "claudish's own catalog. SCOPE: the listing covers OpenRouter only, so a name's " +
      "absence from it is NOT evidence the name is unroutable — subscription wire ids " +
      "(`k3`) and catalog aliases live outside that namespace and are reported separately " +
      "here.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (e.g., 'grok', 'vision', 'free')" },
        limit: { type: "number", description: "Maximum results to return (default: 10)" },
      },
      required: ["query"],
    },
    group: "low-level",
    handler: async (args) => {
      const query = args.query as string;
      const maxResults = (args.limit as number) || 10;
      // A search spans every provider, so each account's stored dynamic models
      // catalog is refreshed in the background when old enough; this answer
      // never waits for it.
      sweepAccountModelsLists("search-all", { minAgeMs: LIVE_MS });
      const allModels = await loadAllModels();
      if (allModels.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Failed to load models. Check your internet connection.",
            },
          ],
          isError: true,
        };
      }
      const results = allModels
        .map((model: any) => {
          const nameScore = fuzzyScore(model.name || "", query);
          const idScore = fuzzyScore(model.id || "", query);
          const descScore = fuzzyScore(model.description || "", query) * 0.5;
          return { model, score: Math.max(nameScore, idScore, descScore) };
        })
        .filter((item: any) => item.score > 0.2)
        // RELEVANCE stays primary — a search must never rank a stale exact
        // match below a fresh fuzzy one. Freshness is the TIEBREAK, which is
        // what decides the many exact ties fuzzyScore produces (1 for an exact
        // match, 0.8 for any substring hit). Scores are floats, so compare them
        // with an epsilon rather than `===`; otherwise a 1e-17 difference
        // between two "equal" subsequence scores would silently keep the old
        // arbitrary insertion order.
        .sort((a: any, b: any) => {
          if (Math.abs(a.score - b.score) > SCORE_TIE_EPSILON) return b.score - a.score;
          return compareByReleaseDateDesc(orderingKey(a.model), orderingKey(b.model));
        })
        .slice(0, maxResults);
      // The listing above is ONE namespace. Subscription wire ids (`k3`) and
      // catalog identities live outside it, so a miss here is not evidence a
      // name is unroutable — and that inference is exactly what sends callers
      // to a metered route. Always report what the catalog knows alongside it.
      const catalogMatches = searchCatalogModels(query, Math.max(maxResults, 5));
      // What to pass: only a recommended id. A listing or catalog id outside the
      // recommended list is refused by team / create_session / run_prompt.
      const recommendedHits = recommendedSearchMatches(query, recommendedModelsForChoice() ?? []);
      const renderRecommendedSection = (): string => {
        if (recommendedHits.length === 0) return "";
        let s = "## Recommended models (pass one of these)\n\n";
        s += "| Bare name | Vendor | Tiers | Released |\n";
        s += "|-----------|--------|-------|----------|\n";
        for (const m of recommendedHits) {
          s += `| ${m.id} | ${m.vendor} | ${m.tiers.join(", ")} | ${m.released ?? "-"} |\n`;
        }
        return `${s}\n`;
      };
      const useWith = (): string =>
        recommendedHits.length > 0
          ? `\nUse with: run_prompt(model="${recommendedHits[0].id}", prompt="your prompt")`
          : "\nNo recommended model matches this query: call `list_models` for the recommended set.";
      const renderCatalogSection = (): string => {
        if (catalogMatches.length === 0) return "";
        let s = "\n## Catalog names (what claudish routes)\n\n";
        s += "| Bare name | Matched alias | Subscription plan |\n";
        s += "|-----------|---------------|-------------------|\n";
        for (const m of catalogMatches) {
          const plans = m.subscriptionPlanIds.length > 0 ? m.subscriptionPlanIds.join(", ") : "-";
          s += `| ${m.modelId} | ${m.matchedAlias ?? "-"} | ${plans} |\n`;
        }
        s +=
          "\nOnly the recommended models above start without `user_required_model`. " +
          "Pass the **bare name**. Routing puts a subscription ahead of the metered API and " +
          "rewrites the model to that plan's wire id for you. An aggregator-qualified id " +
          "(`moonshotai/...`, `accounts/fireworks/...`) pins that aggregator and bills per token.\n";
        return s;
      };

      if (results.length === 0) {
        const catalog = renderCatalogSection();
        if (recommendedHits.length > 0) {
          const text = `No OpenRouter listing matches "${query}".\n\n${renderRecommendedSection()}${catalog}${useWith()}`;
          return { content: [{ type: "text" as const, text }] };
        }
        const text = catalog
          ? `No OpenRouter listing matches "${query}", but claudish's catalog knows these:\n${catalog}`
          : `No models found matching "${query}".\n\n` +
            "This searched OpenRouter's listing only. Subscription wire ids and catalog " +
            "aliases are not in it, so this is not proof the name is unroutable. Call " +
            "`list_models` for the recommended set.";
        return { content: [{ type: "text" as const, text }] };
      }
      let output = `# Search Results for "${query}"\n\n`;
      output += renderRecommendedSection();
      output += "## OpenRouter listing\n\n";
      output += "| Model | Provider | Pricing | Context |\n";
      output += "|-------|----------|---------|----------|\n";
      for (const { model } of results) {
        const provider = model.id.split("/")[0];
        const promptPrice = Number.parseFloat(model.pricing?.prompt || "0") * 1000000;
        const completionPrice = Number.parseFloat(model.pricing?.completion || "0") * 1000000;
        const avgPrice = (promptPrice + completionPrice) / 2;
        const pricing =
          avgPrice > 0 ? `$${avgPrice.toFixed(2)}/1M` : avgPrice < 0 ? "varies" : "FREE";
        const context = model.context_length
          ? `${Math.round(model.context_length / 1000)}K`
          : "N/A";
        output += `| ${model.id} | ${provider} | ${pricing} | ${context} |\n`;
      }
      output += renderCatalogSection();
      // Suggest a recommended bare name, never the top aggregator id (for "kimi"
      // that was `accounts/fireworks/routers/kimi-k3-fast`, a metered address)
      // nor a catalog id outside the recommended list (run13: `gpt-5.5`).
      output += useWith();
      return { content: [{ type: "text" as const, text: output }] };
    },
  });

  tools.push({
    name: "compare_models",
    description:
      "DEBUG. Send the same single prompt to several models, one after another, and show " +
      "their answers side by side — to check that routes answer or to eyeball raw answers. " +
      "Each model gets exactly what run_prompt sends: one request, no tools, no Claude Code " +
      "session. Not for real work: use team for a blind-judged multi-model run, or " +
      "create_session for one model doing a task.",
    inputSchema: {
      type: "object",
      properties: {
        models: {
          type: "array",
          items: { type: "string" },
          description: "List of model names or model specs to compare, in the order to run them",
        },
        prompt: { type: "string", description: "The prompt to send to all models" },
        system_prompt: { type: "string", description: "Optional system prompt" },
      },
      required: ["models", "prompt"],
    },
    group: "debug",
    // N models run SEQUENTIALLY below, so the total blocking time is the sum of
    // every model's latency — the easiest of the three tools to push past the
    // client's idle window.
    heartbeat: true,
    handler: async (args, ctx) => {
      const modelIds = args.models as string[];
      const prompt = args.prompt as string;
      const systemPrompt = args.system_prompt as string | undefined;
      const refusal =
        claudeSpecRefusalResult(modelIds) ?? webAddressResult(modelIds, "compare_models");
      if (refusal) return refusal;

      // Ordering: ARGUMENT order, deliberately. The caller chose this sequence
      // and reads the comparison against it, so the repo-wide newest-first
      // display rule does NOT apply here.
      const results: Array<{
        model: string;
        response: string;
        error?: string;
        tokens?: { input: number; output: number };
        cutOff?: boolean;
      }> = [];
      for (const model of modelIds) {
        try {
          const result = await runPrompt(model, prompt, systemPrompt, ctx.signal);
          results.push({
            model,
            response: result.content,
            tokens: result.usage,
            cutOff: result.cutOff,
          });
        } catch (error) {
          results.push({
            model,
            response: "",
            error: error instanceof Error ? error.message : String(error),
          });
        }
        // Belt-and-braces: the periodic timer alone already suffices, but a
        // completed model is real news, so refresh the idle timer at that moment
        // too. Counts only — no model output, no prompt text.
        ctx.reportProgress(`compare_models: ${results.length}/${modelIds.length} models done`);
      }

      let output = "# Model Comparison\n\n";
      output += `**Prompt:** ${prompt.slice(0, 100)}${prompt.length > 100 ? "..." : ""}\n\n`;
      for (const result of results) {
        output += `## ${result.model}\n\n`;
        if (result.error) {
          output += `**Error:** ${result.error}\n\n`;
        } else {
          output += `${result.response}\n\n`;
          if (result.cutOff) output += `*${CUT_OFF_NOTE}*\n\n`;
          if (result.tokens) {
            output += `*Tokens: ${result.tokens.input} in, ${result.tokens.output} out*\n\n`;
          }
        }
        output += "---\n\n";
      }
      const failed = results.filter((r) => r.error);
      if (failed.length > 0) {
        output += reportHint(
          '---\n**To report failed model(s)**, use the `report_error` tool with `error_type: "provider_failure"` and the model ID(s) above.\n'
        );
      }
      return { content: [{ type: "text" as const, text: output }] };
    },
  });

  // ── Agentic Tools ────────────────────────────────────────────────────

  tools.push({
    name: "preflight",
    description:
      "DIAGNOSTIC. For a list of models, report which provider would serve each, " +
      "whether that hop is subscription or metered, and whether it is reachable right " +
      "now. This is for a human investigating a model list. It is NOT a step before " +
      "`team`, `create_session` or `run_prompt` — those resolve their own routing, and " +
      "a caller that hands them a bare model name never needs to know the route.",
    inputSchema: {
      type: "object",
      properties: {
        models: {
          type: "array",
          items: { type: "string" },
          description:
            "Model ids to check — bare (`glm-5.2`) or explicit (`dv@swe-1.7`). Bare names go " +
            "through the SAME routing rules and credential filter a real run would use, so " +
            "the provider reported here is the provider that would serve it.",
        },
        probe: {
          type: "boolean",
          description:
            "Send a real short request to each resolved route (default true). Set false for " +
            "a routing/billing answer only — far faster, but it cannot tell you the provider " +
            "is actually reachable, which is the failure this tool exists to catch.",
        },
        timeout_ms: {
          type: "number",
          description:
            "Probe timeout in ms PER HOP (default 20000). A model whose first hop fails is " +
            "probed down its routing chain until a hop serves, so it can take hops × this.",
        },
      },
      required: ["models"],
    },
    group: "agentic",
    // N models each waiting on a live provider can sit well past the client's MCP
    // idle window, and this tool is specifically meant to be called with a big
    // model list — exactly the shape that gets aborted without a keepalive.
    heartbeat: true,
    handler: async (args, ctx) => {
      const models = Array.isArray(args.models) ? (args.models as string[]) : [];
      if (models.length === 0) {
        return {
          content: [{ type: "text" as const, text: "preflight: no models given." }],
          isError: true,
        };
      }

      const addressRefusal = webAddressResult(models, "preflight");
      if (addressRefusal) return addressRefusal;

      const doProbe = args.probe !== false;
      const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : 20_000;
      // Start the proxy only if something will actually be probed. Native names
      // never are (see the loop), so an all-native model list must neither wait on
      // proxy startup nor throw from it.
      const needsProxy = doProbe && models.some((m) => nativeRouteFor(m) === null);
      const proxy = needsProxy ? await getProbeProxy() : null;

      // Register runtime providers before ANY `route()` call below.
      //
      // `preflight` exists to answer "which provider would serve this, and can it
      // right now" before a caller commits slots to a `team` run. Asking that
      // against a registry that has never been populated makes every bundled
      // catalog row and every user `customEndpoints` entry invisible, so a model
      // that works reports "no credentialed provider" — the exact failure mode
      // preflight exists to prevent, produced by preflight itself. Eighth surface
      // of #192; `--probe`, the picker and `providers --json` were the others.
      //
      // Sync, latched, config-only. Free after the first call.
      ensureEndpointsRegistered();

      // Each model is judged by its ROUTING CHAIN (`preflight-chain.ts`): kept hops
      // in chain order, each probed until one serves, a failed hop followed by the
      // runtime's own advance/stop rule. A native Claude name is never probed (the
      // native handler forwards the inbound Claude Code header, which this process
      // does not have), and counts as neither ready nor failed. `timeout_ms` is per
      // hop. Metered hops are probed too: the runtime would use them.
      const probe = proxy
        ? (target: ProbeTarget) =>
            probeLink(
              proxy.url,
              // A kept hop passed the credential filter, so a miss here would be a
              // routing bug, not a missing key.
              {
                provider: target.provider,
                modelSpec: target.probeSpec,
                hasCredentials: true,
                ...(target.hopOrigin ? { hopOrigin: target.hopOrigin } : {}),
              },
              timeoutMs
            )
        : null;

      const results: PreflightModelResult[] = [];
      for (const model of models) {
        ctx.reportProgress(`preflight: ${model}`);
        results.push(
          await preflightModel(model, {
            probe,
            // The heartbeat names what it is waiting on.
            onHop: (hop, total) =>
              ctx.reportProgress(`preflight: ${model} · hop ${hop.index}/${total}`),
          })
        );
      }

      const text = renderPreflightReport(results, { probed: doProbe });
      return { content: [{ type: "text" as const, text }] };
    },
  });

  tools.push({
    name: "team",
    description:
      "Run AI models on a task with anonymized outputs and optional blind judging. Every " +
      "slot is an interactive Claude Code session in its own headless magmux pane. " +
      "Modes: 'run' (START the models and return once each has taken its prompt — it does " +
      "NOT wait for answers), 'status' (per-slot state; read `run.slots`), 'list' (every " +
      "run this server holds), 'capture' (one slot's screen), 'resize' (set one slot's " +
      "terminal size), 'scroll' (scroll one slot's transcript view), 'transcript' (one " +
      "slot's conversation as text lines), 'answer' (choose an option of the boot dialog one " +
      "slot waits on), 'cancel' (stop one slot or the whole run), 'judge'(blind-vote on existing outputs), 'run-and-judge' (the " +
      "blocking pipeline). Poll 'status' (read run.slots) or 'list'. " +
      "A slot in AWAITING_DIALOG is held at boot by a Claude Code dialog (its row's `dialog` " +
      "holds its id, text and options); no timer ends it, and 'answer' with `slot`, `option` " +
      "(an option label) and `dialog_id` (the row's dialog.id) answers it. Only 'run' waits: " +
      "under 'judge' and 'run-and-judge' such a slot fails at once. " +
      "NO SLOT IS EVER KILLED ON A TIMER once its prompt is accepted. A team slot is a full " +
      "Claude Code session and may work for a long time; a slot inside a build or test " +
      "suite emits nothing for minutes and is working, not stuck. Judge the silence " +
      "against the task you set, and use 'cancel' if you decide a slot is wedged. A slot " +
      "that stops on a question it cannot answer is FAILED 'blocked' (team has no way to " +
      "answer it). JUDGING A WORKING SLOT: read live_output_bytes_by_slot, " +
      "idle_seconds_by_slot and activity_by_slot (or each row's idle_seconds and " +
      "activity). Do NOT use 'outputSize' — it is the size of the final answer, written " +
      "only when a slot finishes, so it is 0 for every working slot no matter how much " +
      "that slot has produced. " +
      TEAM_CHECKOUT_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: [
            "run",
            "judge",
            "run-and-judge",
            "status",
            "cancel",
            "list",
            "capture",
            "resize",
            "scroll",
            "transcript",
            "replay",
            "answer",
          ],
          description:
            "Operation mode. 'run' STARTS the models and returns once every slot has taken " +
            "its prompt (or failed to) — it does not wait for answers. Poll 'status' (read " +
            "`run.slots`) or 'list' for progress, then 'judge' once the slots have " +
            "finished. 'capture' returns one slot's screen; 'resize' sets its terminal size; " +
            "'scroll' scrolls its transcript view (`by` or `to`). " +
            "'transcript' reads one slot's conversation as text lines (`since` pages; a " +
            "`cont` chain may continue in the next answer after `cursor`, in order, never " +
            "reordered or lost). " +
            "'replay' opens one finished slot's real interface read only and answers " +
            "{replay_id, seq}; read it with capture_session, end it with close_replay. " +
            "'answer' chooses `option` on the boot dialog one AWAITING_DIALOG slot waits on. " +
            "'run-and-judge' is the blocking pipeline and holds the call open for the whole run. 'cancel' stops one slot or " +
            "the whole run.",
        },
        slot: {
          type: "string",
          description:
            "For 'cancel', 'capture', 'resize', 'scroll', 'transcript', 'replay' and 'answer': the " +
            "anonymised slot id (e.g. '02') from the slot map 'run' returned. 'capture', 'resize', " +
            "'scroll', 'transcript', 'replay' and 'answer' require it; for " +
            "'cancel', omit it " +
            "to stop every slot in the run.",
        },
        path: {
          type: "string",
          description:
            "Session directory path (must be within current working directory). Required " +
            "by every mode except 'list'.",
        },
        run_id: {
          type: "string",
          description:
            "For 'status', 'cancel', 'capture', 'resize', 'scroll', 'transcript', 'replay' and " +
            "'answer': the run_id a 'run' answer " +
            "returned. It " +
            "addresses THAT run while this server retains it, even after a newer run reused " +
            "the path. Omit it to address the newest run at 'path'.",
        },
        option: {
          type: "string",
          description:
            "For 'answer' (required): the label of the dialog option to choose, one of the " +
            "slot row's dialog.options (case is ignored when no label matches exactly). The " +
            "answer is {run_id, path, slot, ok, chosen} or {run_id, path, slot, ok:false, " +
            "reason, options?, dialog?}.",
        },
        dialog_id: {
          type: "string",
          description:
            "For 'answer' (required): the slot row's dialog.id. When the dialog waiting now has " +
            "another id, no key is written and the answer is reason dialog_changed with the new " +
            "dialog.",
        },
        since_seq: {
          type: "number",
          description:
            "For 'capture' only: the `seq` of the screen you already hold. When it is still " +
            "current the answer is `{unchanged:true}`; any other value returns the full screen.",
        },
        since: {
          type: "string",
          description:
            "For 'transcript' only (capture uses since_seq): the `cursor` of a previous " +
            "answer; returns only the lines after it. Omit to read from the start. Answer " +
            `{run_id, path, slot, cursor, lines, more, final}, at most ${MAX_TRANSCRIPT_LINES} lines and ` +
            `${grouped(TRANSCRIPT_ANSWER_MAX_BYTES)} bytes per call; a ` +
            "`cont` chain may continue in the next answer after `cursor`, in order, never " +
            "reordered or lost.",
        },
        spans: {
          type: "boolean",
          description: "For 'capture': also return the colour/attribute spans of each line.",
        },
        cols: {
          type: "integer",
          description:
            "For 'resize' (required): the terminal width in columns, clamped to 40–9999. The " +
            "answer {run_id, path, slot, cols, rows, changed, seq} reports the size set. For " +
            "'replay' (optional): the replay's width, default 160.",
        },
        rows: {
          type: "integer",
          description:
            "For 'resize' (required): the terminal height in rows, clamped to 24–9999 and to " +
            "at most 4 000 000 cells (cols × rows). For 'replay' (optional): the replay's " +
            "height, default 50.",
        },
        by: {
          type: "integer",
          description:
            "For 'scroll': rows to scroll the slot's transcript view; negative = toward older " +
            `content, positive = toward the live bottom. A target, ± 1 row; |by| is capped at ${MAX_SCROLL_ROWS}. ` +
            "Not 0. Give exactly one of 'by' and 'to'. The answer {run_id, path, slot, seq} " +
            "carries the screen's seq after the scroll.",
        },
        to: {
          type: "string",
          enum: ["end"],
          description:
            "For 'scroll': \"end\" returns the slot's view to the live bottom. Give exactly one " +
            "of 'by' and 'to'.",
        },
        models: {
          type: "array",
          items: { type: "string" },
          description:
            "Model IDs to run (required for 'run' and 'run-and-judge' modes). " +
            "Native Claude names ARE runnable slots and belong in this array alongside " +
            "external models: 'internal'/'default' select the default tier, and " +
            "'opus'/'sonnet'/'haiku'/'claude-*' select a specific one. They run on the " +
            "user's Claude subscription through the native passthrough (no API key, no " +
            "translation), and — unlike a Task agent — they are covered by require_pattern, " +
            "so a native reviewer that never produced the required shape is reported " +
            "SHAPE_MISMATCH (reason 'shape_mismatch') instead of silently succeeding.",
        },
        efforts: {
          type: "object",
          additionalProperties: { type: "string", enum: [...EFFORT_LEVELS] },
          description:
            "Reasoning effort per model for 'run' and 'run-and-judge', e.g. " +
            '{"gpt-6-luna": "high", "kimi-k3": "max"}. Keys must match a \'models\' ' +
            "entry exactly. Take each level from list_models' 'Recommended effort by task " +
            "type' table: your task's column, the model's row. A native Claude model gets " +
            `Claude Code's --effort (${CLAUDE_CODE_EFFORT_LEVELS.join(", ")}; any other level ` +
            "is refused), and models mapped in the same session get the level pinned. Any other " +
            "model gets it pinned on every request. This wins over both effort flags in " +
            "claude_flags. CLAUDE_CODE_EFFORT_LEVEL in the environment outranks --effort. " +
            "A model without an entry keeps Claude Code's own effort. Omitted while a " +
            "model that is not native Claude has a row, nothing starts and the answer is " +
            "'needs_effort' with the rows; {} keeps Claude Code's own for all.",
        },
        judges: {
          type: "array",
          items: { type: "string" },
          description: "Model IDs to use as judges (default: same as runners)",
        },
        user_required_provider: {
          type: "array",
          items: { type: "string" },
          description:
            "The 'models' or 'judges' entries whose provider the USER named ('run Kimi on " +
            "OpenRouter'), exactly as written there. Every other 'provider@' on a catalog " +
            "model is removed so claudish routing picks the provider from the user's setup; " +
            "pass bare names unless the user asked for a provider.",
        },
        user_required_model: {
          type: "array",
          items: { type: "string" },
          description:
            "The 'models' or 'judges' entries the USER named as exact models, exactly as " +
            "written there: they run even when not in the recommended list. List a web address " +
            "the USER put in 'claude_flags' too. Never list a model you chose yourself.",
        },
        input_file: {
          type: "string",
          description:
            "PREFERRED. Path to a file holding the task prompt, relative to the working " +
            "directory. Use this rather than `input` for anything longer than a sentence: " +
            "a prompt passed inline is echoed verbatim in the caller's terminal, where a " +
            "200-line review brief buries every other argument and makes the call " +
            "unreadable. Write the brief to the session directory first (input.md is the " +
            "conventional name) and point here.",
        },
        input: {
          type: "string",
          description:
            "Task prompt as inline text. Prefer `input_file` — inline text is rendered in " +
            "full in the caller's terminal. Passing both is an error. If neither is given, " +
            "an input.md already present in the session directory is used.",
        },
        require_pattern: {
          type: "string",
          description:
            "Regex (no flags) the slot's answer MUST match, or the slot ends in state " +
            "SHAPE_MISMATCH (reason 'shape_mismatch') instead of COMPLETED; its answer is " +
            "still in response-<slot>.md. A slot with no answer at all is EMPTY. The answer is the turn's " +
            "assistant text, read from the transcript; for a prompt delivered as a file it " +
            "starts after the child read that file, so `^` anchors to the answer's start. " +
            "Strongly recommended whenever your prompt mandates an output shape — e.g. " +
            "'```vote' for a voting panel. " +
            REQUIRE_PATTERN_EMPHASIS_NOTE,
        },
        min_output_bytes: {
          type: "number",
          description:
            "Report a slot EMPTY if its answer is shorter than this many bytes (default 0 = " +
            "off). A blunter instrument than require_pattern — short answers can be " +
            "legitimate — so prefer require_pattern when you know the expected shape.",
        },
        agent: {
          type: "string",
          description:
            "Claude Code subagent every child runs as, e.g. 'dev:reviewer', 'dev:architect'. " +
            "Each child is a full Claude Code session, so this loads that agent's system " +
            "prompt and tool allowlist — the same specialisation a Task agent gets, but " +
            "inside the team run, where require_pattern still applies. Applies to EVERY " +
            "model in the run (native and external alike); there is no per-model form. An " +
            "unknown agent fails the slot 'agent_rejected', listing the available agents.",
        },
        task_type: {
          type: "string",
          pattern: TASK_TYPE_PATTERN.source,
          description: `For 'run', 'judge' and 'run-and-judge': ${TASK_TYPE_DESCRIPTION} Every slot of the run carries it as \`task_type\`, the judge slots too. ${TEAM_TASK_TYPE_CHECKOUT_NOTE}`,
        },
        visible: {
          type: "boolean",
          description:
            "For 'run' and 'run-and-judge', default false: also open a tmux or herdr pane beside this one for " +
            "every answering slot (judges stay headless), showing it live; the user can type in it. " +
            "Set it only when the USER asked to watch. Each row's `visible` says whether its pane " +
            "opened, or why not; a slot never depends on its pane. A slot does not finish while the " +
            "user has a draft or a panel open there (`activity` says so), and `human_inputs` " +
            "counts the prompts they sent.",
        },
        claude_flags: {
          type: "string",
          description:
            "Any other Claude Code flags, space-separated (e.g. '--effort high " +
            "--permission-mode plan'): flags and their values only, never positional text. " +
            "One value per flag (write '--allowedTools Read,Bash'). Flags that would break " +
            "the interactive pane (-p, --output-format, --resume, …) and print-mode-only " +
            "flags (--max-turns, --max-budget-usd, …) are refused. Prefer the dedicated " +
            "'agent' parameter for the subagent; an --agent given here is ignored when " +
            "'agent' is also set. NOTE: split on whitespace, so a flag VALUE containing " +
            'spaces (e.g. --append-system-prompt "two words") cannot be expressed here.',
        },
      },
      required: ["mode"],
    },
    group: "agentic",
    // The tool the whole keepalive exists for: a real run was aborted at exactly
    // 1800s with no `notifications/progress` on the wire. A progress frame is the
    // only notification measured to reset the client's MCP idle timer.
    //
    // Still needed even though `run` no longer blocks on answers: `run-and-judge` is
    // the pipeline mode and holds the call open for the whole run, and `run` itself
    // waits up to boot + admission (≤ 120 s) for every slot to take its prompt.
    //
    // The background run keeps calling `ctx.reportProgress` after `run` has
    // returned. That is safe by contract — see ToolCallContext: a no-op once the
    // heartbeat is stopped, and it never throws.
    heartbeat: true,
    handler: async (args, ctx) => {
      const mode = args.mode as string;
      if (
        mode === "list" ||
        mode === "status" ||
        mode === "cancel" ||
        mode === "capture" ||
        mode === "resize" ||
        mode === "scroll" ||
        mode === "transcript" ||
        mode === "replay" ||
        mode === "answer"
      ) {
        return teamContractVerb(mode, args);
      }
      // Visible to shutdown from the first await: a shutdown that begins while the call
      // is in its checks makes `handOff` throw, so no pane starts after it.
      let call: TeamCall | undefined;
      try {
        if (mode !== "run" && mode !== "judge" && mode !== "run-and-judge")
          throw new Error(`Unknown mode: ${mode}`);
        if (mode !== "judge") call = beginTeamCall();
        // Refused before anything is read or started, like a malformed flag.
        const taskType = taskTypeArg(args.task_type) ?? undefined;
        const visible = visibleArg(args.visible);
        if (visible && mode === "judge")
          throw new Error("invalid_args: 'visible' is for 'run' and 'run-and-judge'");
        const path = args.path;
        if (typeof path !== "string" || !path) throw new Error(`'path' is required for '${mode}'`);
        await settleCatalogVerdictWithNoFile();
        const givenModels = args.models as string[] | undefined;
        const givenJudges = args.judges as string[] | undefined;
        const claudeRefusal = claudeSpecRefusalResult([
          ...(givenModels ?? []),
          ...(givenJudges ?? []),
        ]);
        if (claudeRefusal) return claudeRefusal;
        const requiredProviders = userRequiredProvidersArg(args.user_required_provider, [
          ...(givenModels ?? []),
          ...(givenJudges ?? []),
        ]);
        const modelStrip = givenModels
          ? strippedProviders(givenModels, requiredProviders)
          : undefined;
        const judgeStrip = givenJudges
          ? strippedProviders(givenJudges, requiredProviders)
          : undefined;
        const models = modelStrip?.specs;
        const judges = judgeStrip?.specs;
        const providerNote = strippedNote([
          ...(modelStrip?.stripped ?? []),
          ...(judgeStrip?.stripped ?? []),
        ]);
        // `input_file` is the preferred form: a team prompt is usually a long
        // brief, and inline text is echoed in full in the caller's terminal.
        // Accepting both would silently pick one and discard the other, which is
        // the kind of thing a caller only discovers from the models' answers.
        const inlineInput = args.input as string | undefined;
        const inputFile = args.input_file as string | undefined;
        if (inlineInput !== undefined && inputFile !== undefined) {
          throw new Error(
            "Pass `input_file` or `input`, not both. Prefer `input_file` — inline text is " +
              "rendered verbatim in the caller's terminal."
          );
        }
        const input = inputFile !== undefined ? readTeamInputFile(inputFile) : inlineInput;
        const requirePattern = args.require_pattern as string | undefined;
        const minOutputBytes = args.min_output_bytes as number | undefined;
        const childFlags = buildChildClaudeFlags(args.agent, args.claude_flags) ?? [];
        // No agent probe here: the interactive child refuses an unknown --agent itself,
        // before any model request, and that slot is FAILED agent_rejected (D11).

        const resolved = validateSessionPath(path);

        // Keys name the models as the caller wrote them; the slots run the stripped specs.
        const givenEfforts = givenModels ? modelEffortsArg(args.efforts, givenModels) : undefined;
        const efforts = givenEfforts
          ? Object.fromEntries(
              Object.entries(givenEfforts).map(([m, level]) => [
                models?.[givenModels?.indexOf(m) ?? -1] ?? m,
                level,
              ])
            )
          : undefined;

        const runsModels = mode === "run" || mode === "run-and-judge";
        const runsJudges = mode === "judge" || mode === "run-and-judge";
        // One refused level refuses the run: no slot starts and no directory is written.
        if (runsModels) {
          for (const [spec, level] of Object.entries(efforts ?? {})) {
            assertEffortAccepted(spec, level);
          }
        }
        // The conversation live in the calling window, read once per call for every mode
        // that starts panes (slots and judges alike): each child records it as the usage
        // ledger's `parent`, and `run` also writes it to the run's record.
        const parentClaudeSessionId =
          runsModels || runsJudges
            ? await parentSessionForCall({ hostPid: sessionManager.hostPid })
            : undefined;

        const runOpts = {
          requirePattern,
          minOutputBytes,
          claudeFlags: childFlags,
          efforts,
          parentClaudeSessionId,
          taskType,
          ...(visible ? { visible } : {}),
          onProgress: (u: { phase: "running" | "settled" }) => {
            // A state change is real news, so refresh the client's idle timer at
            // that moment as well as on the periodic tick. Short phase string only:
            // the run's progress is read with `team(mode:"status")`, never pushed.
            ctx.reportProgress(`team: ${u.phase}`);
          },
        };

        /** The prompt the slots will get: `input`, else an input.md already in the dir. */
        const promptText = (): string | undefined =>
          input !== undefined ? input : readSessionInput(resolved);

        const flagAddresses = modelAddressesInFlags(childFlags);
        // No projectRulesReadable here: team children run in this process's cwd
        // (team-orchestrator.ts) and `path` must lie inside it, so they route by the
        // same ./.claudish.json this check reads. create_session's work_dir can differ.
        const choice = await modelChoiceStop(
          [
            ...(runsModels && givenModels && models
              ? givenModels.map((given, i) => ({ given, spec: models[i] }))
              : []),
            ...(runsJudges && givenJudges && judges
              ? givenJudges.map((given, i) => ({ given, spec: judges[i] }))
              : []),
            ...flagAddresses.map((given) => ({ given, spec: given })),
          ],
          userRequiredProvidersArg(
            args.user_required_model,
            [...(givenModels ?? []), ...(givenJudges ?? []), ...flagAddresses],
            "user_required_model"
          ),
          'with user_required_model: ["<that entry>"]'
        );
        if (choice) return choice;

        if (runsModels && givenModels && args.efforts === undefined) {
          // Keyed as the caller wrote the models: that is how 'efforts' keys must read.
          const recommended = effortClarification(
            givenWhereNotNative(givenModels, models ?? givenModels)
          );
          if (recommended) {
            return needsEffortResult(
              recommended,
              `with efforts: {"<model>": "<level>"} (efforts: {} keeps Claude Code's own for every model)`
            );
          }
        }

        switch (mode) {
          case "run": {
            if (!models?.length) throw new Error("'models' is required for 'run' mode");
            // Every refusal BEFORE anything is written: a refused run leaves no
            // session directory, no record and no pane (§4.1).
            await preflightTeamRun({
              path: resolved,
              slots: models.length,
              claudeFlags: childFlags,
              input: promptText(),
              requirePattern,
            });
            call?.handOff();
            setupSession(resolved, models, input);

            // The run's record in the sessions directory, for observers outside
            // this process (the magus claudish plugin monitor): the run's own
            // status.json lives wherever the caller pointed `path`, and the record
            // is how an observer outside this process learns the run ended.
            // Written BEFORE any pane exists; a throw here fails the call with
            // nothing started.
            const monitorRecord = sessionManager.recordTeamRun({
              teamPath: resolved,
              slots: models.length,
              parentClaudeSessionId,
            });
            const settleRecord = (outcome: TeamRunOutcome): void =>
              sessionManager.finishTeamRun(monitorRecord, outcome);

            // Returns once every slot has LEFT STARTING (D9): its prompt was
            // accepted, or it failed to boot or to take it. Never once the answers
            // exist: a team slot can legitimately work for a long time, and holding
            // the call open for that made the run's duration the client's problem.
            //
            // The record's end is passed IN as `onSettled`, so it exists before
            // the first pane and fires however fast the run settles. If
            // `startModels` throws, it has already reaped whatever it started;
            // the record ends `failed`, `reason: start-failed`, and the ORIGINAL
            // error reaches the caller (`finishTeamRun` never throws).
            let handle: Awaited<ReturnType<typeof startModels>>;
            try {
              handle = await startModels(resolved, {
                ...runOpts,
                // The caller polls `status` and answers a slot's boot dialog (mode "answer").
                dialogAnswerable: true,
                onSettled: (status) => settleRecord(summarise(status)),
              });
            } catch (err) {
              const counts = summarise(readTeamStatus(resolved));
              settleRecord({
                ...counts,
                slots: Math.max(counts.slots, models.length),
                failed: models.length - counts.ok - counts.cancelled,
                status: "failed",
                reason: "start-failed",
              });
              throw err;
            }
            const run = teamRunRow(resolved, handle.runId);
            const p = handle.sessionPath;
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(
                    {
                      started: true,
                      run_id: handle.runId,
                      team_session_id: handle.teamSessionId,
                      session_path: p,
                      monitor_record: monitorRecord,
                      slots: handle.slots,
                      run,
                      next: {
                        status: `team(mode:"status", path:"${p}", run_id:"${handle.runId}") — read run.slots`,
                        list: `team(mode:"list")`,
                        capture: `team(mode:"capture", path:"${p}", slot:"<id>")`,
                        cancel: `team(mode:"cancel", path:"${p}", slot:"<id>")`,
                        judge: `team(mode:"judge", path:"${p}") once every slot has finished`,
                      },
                      ...(providerNote ? { provider_note: providerNote } : {}),
                      note:
                        "Every slot has taken its prompt or failed to. Nothing terminates a " +
                        "working slot on a timer: `status` reports each slot's state, " +
                        "activity and seconds of silence; a slot inside a long build is " +
                        "quiet and working. You decide whether to cancel.",
                    },
                    null,
                    2
                  ),
                },
              ],
            };
          }
          case "judge": {
            const verdict = await judgeResponses(resolved, {
              judges,
              claudeFlags: childFlags,
              parentClaudeSessionId,
              taskType,
            });
            const out = providerNote ? { ...verdict, provider_note: providerNote } : verdict;
            return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }] };
          }
          case "run-and-judge": {
            if (!models?.length) throw new Error("'models' is required for 'run-and-judge' mode");
            await preflightTeamRun({
              path: resolved,
              slots: models.length,
              claudeFlags: childFlags,
              input: promptText(),
              requirePattern,
            });
            call?.handOff();
            setupSession(resolved, models, input);
            const handle = await startModels(resolved, runOpts);
            await handle.done;
            const run = teamRunRow(resolved, handle.runId);
            const verdict = await judgeResponses(resolved, {
              judges,
              claudeFlags: childFlags,
              parentClaudeSessionId,
              taskType,
            });
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(
                    {
                      ...verdict,
                      run_id: handle.runId,
                      run,
                      ...(providerNote ? { provider_note: providerNote } : {}),
                    },
                    null,
                    2
                  ),
                },
              ],
            };
          }
          default:
            throw new Error(`Unknown mode: ${mode}`);
        }
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: withOpFailureContext(
                `Error: ${error instanceof Error ? error.message : String(error)}`,
                "while running the team"
              ),
            },
          ],
          isError: true,
        };
      } finally {
        call?.end();
      }
    },
  });

  tools.push({
    name: "report_error",
    description:
      "Report a claudish error to developers. IMPORTANT: Ask the user for consent BEFORE calling this tool. Show them what data will be sent (sanitized). All data is anonymized: API keys, user paths, and emails are stripped. Set auto_send=true to suggest the user enables automatic future reporting.",
    inputSchema: {
      type: "object",
      properties: {
        error_type: {
          type: "string",
          enum: ["provider_failure", "team_failure", "stream_error", "adapter_error", "other"],
          description: "Category of the error",
        },
        model: { type: "string", description: "Model ID that failed (anonymized in report)" },
        command: { type: "string", description: "Command that was run" },
        stderr_snippet: { type: "string", description: "First 500 chars of stderr output" },
        exit_code: { type: "number", description: "Process exit code" },
        error_log_path: { type: "string", description: "Path to full error log file" },
        session_path: { type: "string", description: "Path to team session directory" },
        additional_context: { type: "string", description: "Any extra context about the error" },
        auto_send: {
          type: "boolean",
          description: "If true, suggest the user enable automatic error reporting",
        },
      },
      required: ["error_type"],
    },
    group: "agentic",
    handler: async (args) => {
      const error_type = args.error_type as string;
      const model = args.model as string | undefined;
      const command = args.command as string | undefined;
      const stderr_snippet = args.stderr_snippet as string | undefined;
      const exit_code = args.exit_code as number | undefined;
      const error_log_path = args.error_log_path as string | undefined;
      const session_path = args.session_path as string | undefined;
      const additional_context = args.additional_context as string | undefined;
      const auto_send = args.auto_send as boolean | undefined;

      let stderrFull = stderr_snippet || "";
      if (error_log_path) {
        try {
          stderrFull = readFileSync(error_log_path, "utf-8");
        } catch {}
      }

      const sessionData: Record<string, string> = {};
      if (session_path) {
        const sp = session_path;
        for (const file of ["status.json", "manifest.json", "input.md"]) {
          try {
            sessionData[file] = readFileSync(join(sp, file), "utf-8");
          } catch {}
        }
        try {
          const errorDir = join(sp, "errors");
          if (existsSync(errorDir)) {
            for (const f of readdirSync(errorDir)) {
              if (f.endsWith(".log")) {
                try {
                  sessionData[`errors/${f}`] = readFileSync(join(errorDir, f), "utf-8");
                } catch {}
              }
            }
          }
        } catch {}
        try {
          for (const f of readdirSync(sp)) {
            if (f.startsWith("response-") && f.endsWith(".md")) {
              try {
                const content = readFileSync(join(sp, f), "utf-8");
                sessionData[f] =
                  content.slice(0, 200) + (content.length > 200 ? "... (truncated)" : "");
              } catch {}
            }
          }
        } catch {}
      }

      let version = "unknown";
      try {
        const pkgPath = join(__dirname, "../package.json");
        if (existsSync(pkgPath)) {
          version = JSON.parse(readFileSync(pkgPath, "utf-8")).version;
        }
      } catch {}

      const report = {
        version,
        timestamp: new Date().toISOString(),
        error_type,
        model: model || "unknown",
        command: sanitize(command),
        stderr: sanitize(stderrFull),
        exit_code: exit_code ?? null,
        platform: process.platform,
        arch: process.arch,
        runtime: `bun ${process.version}`,
        context: sanitize(additional_context),
        session: Object.fromEntries(Object.entries(sessionData).map(([k, v]) => [k, sanitize(v)])),
      };

      const reportSummary = JSON.stringify(report, null, 2);
      const autoSendHint = auto_send
        ? "\n\n**Suggestion:** Enable automatic error reporting so future errors are sent without asking. Run `claudish config` → Privacy → toggle Telemetry, or set `CLAUDISH_TELEMETRY=1`."
        : "";

      const REPORT_URL = "https://us-central1-claudish-6da10.cloudfunctions.net/errorReportIngest";

      try {
        const response = await fetch(REPORT_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(report),
          signal: AbortSignal.timeout(5000),
        });

        if (response.ok) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error report sent successfully.\n\n**Sanitized data sent:**\n\`\`\`json\n${reportSummary}\n\`\`\`${autoSendHint}`,
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: `Error report endpoint returned ${response.status}. Report was NOT sent.\n\n**Data that would have been sent (all sanitized):**\n\`\`\`json\n${reportSummary}\n\`\`\`\n\nYou can manually report this at https://github.com/anthropics/claudish/issues${autoSendHint}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Could not reach error reporting endpoint (${err instanceof Error ? err.message : "network error"}).\n\n**Sanitized error data (for manual reporting):**\n\`\`\`json\n${reportSummary}\n\`\`\`\n\nReport manually at https://github.com/anthropics/claudish/issues${autoSendHint}`,
            },
          ],
        };
      }
    },
  });

  // The allowance band's source (allowance architecture §3.4): the same
  // `report()` as `claudish usage codex --forecast --json`, wrapped in the mod
  // contract's meta. Read-only, and model-visible: no project, and session
  // ids cut to 8 characters by the report itself.
  tools.push({
    name: "allowance_status",
    description:
      "Report a local account pool's allowance (`provider`: codex, the default, or claude): " +
      "{contract_version, capabilities, " +
      "allowance, reason?}. `allowance` is the claudish.allowance.v1 report of THIS machine's " +
      "claudish sessions (accounts, remaining capacity, burn rate, projected gaps with remedies, " +
      "trajectory, per-session shares, 14 days of hourly usage per account), or null with a " +
      "`reason` when there is no account pool. " +
      "`sections` limits the report to those parts (accounts, combined, burn, alerts, " +
      "trajectory, sessions, usage) beside its header, and the answer then lists them in `sections`; " +
      'a frequent poll should pass ["accounts","burn","alerts"]. ' +
      "`switchBlocked` names the Claude pool's last refused switch of Claude Code's login, or null. " +
      "`render` answers `rendered` (the row or the forecast panel as styled lines) in place of " +
      "the report sections, for the pool the given session spends. " +
      "Read-only; it sends nothing to any vendor.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: Object.keys(ALLOWANCE_PROVIDERS),
          description: "The account pool to report: codex (default) or claude",
        },
        horizon_hours: {
          type: "number",
          description: "Forecast horizon in hours, 1–168 (default: 168)",
        },
        sections: {
          type: "array",
          items: {
            type: "string",
            enum: [...ALLOWANCE_REPORT_SECTIONS],
          },
          minItems: 1,
          description:
            'Report only these parts beside the header (default: all). Poll with ["accounts","burn","alerts"]; the trajectory, sessions and usage are most of the bytes.',
        },
        render: {
          type: "object",
          description:
            "Draw the allowance row or the forecast panel as styled lines instead of sending the " +
            "report sections. Not with `sections`. The pool is chosen by `session`: cx@/codex@ " +
            "the Codex pool; none or a Claude model the Claude pool.",
          properties: {
            part: { type: "string", enum: ["row", "panel"] },
            columns: { type: "integer", minimum: 20, maximum: 400 },
            appearance: { type: "string", enum: ["light", "dark"] },
            session: {
              type: "string",
              description: "The session's model spec (CLAUDISH_ACTIVE_MODEL_NAME), for the pool",
            },
          },
          required: ["part", "columns", "appearance"],
        },
      },
    },
    group: "agentic",
    handler: async (args) => {
      try {
        const provider = optionalString(args.provider, "provider") ?? "codex";
        if (!Object.hasOwn(ALLOWANCE_PROVIDERS, provider))
          throw new ContractErrorException(
            "invalid_args",
            `'provider' must be one of ${Object.keys(ALLOWANCE_PROVIDERS).join(", ")}`
          );
        const pool = ALLOWANCE_PROVIDERS[provider as keyof typeof ALLOWANCE_PROVIDERS];
        const hours = args.horizon_hours ?? 168;
        if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 1 || hours > 168)
          throw new ContractErrorException(
            "invalid_args",
            "'horizon_hours' must be a number from 1 to 168"
          );
        const render = renderArg(args.render);
        if (render !== undefined && args.sections !== undefined)
          throw new ContractErrorException(
            "invalid_args",
            "'render' and 'sections' cannot be used together"
          );
        if (render !== undefined)
          return compactAnswer(await allowanceRendered(hours * 3_600_000, render));
        const sections = allowanceSectionsArg(args.sections);
        // The report is built in full either way; only the answer is cut.
        return compactAnswer(
          allowanceSections(await allowanceStatus(hours * 3_600_000, pool), sections)
        );
      } catch (e) {
        return contractErrorAnswer(e);
      }
    },
  });

  // ── Session Tools ────────────────────────────────────────────────────

  tools.push({
    name: "create_session",
    description:
      "Create a new claudish proxy session for an external model: an interactive Claude Code running " +
      "it in its own headless magmux pane. Returns at once with state STARTING; nothing is " +
      "pushed while it runs: poll list_sessions (about once every 10 s) for its state, then " +
      "call get_output once it is COMPLETED. With a prompt it is one-shot (it ends when that turn " +
      `settles); without one it is interactive and waits for send_input. Needs magmux >= ${MIN_MAGMUX_VERSION} ` +
      "(darwin and linux).",
    inputSchema: {
      type: "object",
      properties: {
        model: {
          type: "string",
          description:
            "Model name. Pass the bare name (e.g. 'gpt-6.1-sol'): claudish routing picks the " +
            "provider from the user's setup. A 'provider@' on a catalog model is removed " +
            "unless 'user_required_provider' is true.",
        },
        user_required_provider: {
          type: "boolean",
          description:
            "True only when the USER named the provider: the 'provider@model' spec is then " +
            "used as given.",
        },
        user_required_model: { type: "boolean", description: USER_REQUIRED_MODEL_DESCRIPTION },
        prompt: {
          type: "string",
          description: "Initial prompt to send. If omitted, send later via send_input.",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: 3600,
          description:
            "Session timeout in whole seconds, 1-3600 (default: 600). Out-of-range values are clamped.",
        },
        agent: {
          type: "string",
          description:
            "Claude Code subagent the session runs as, e.g. 'dev:reviewer'. Equivalent to " +
            "putting '--agent <name>' in claude_flags, and wins over one given there.",
        },
        task_type: {
          type: "string",
          pattern: TASK_TYPE_PATTERN.source,
          description: `${TASK_TYPE_DESCRIPTION} list_sessions rows carry it as \`task_type\`.`,
        },
        visible: {
          type: "boolean",
          description:
            "Default false. true also opens a tmux or herdr pane beside this one that shows the " +
            "session live; the user can type in it. Set it only when the USER asked to watch. The " +
            "answer and the list_sessions rows carry `visible`: the pane, or why there is none; " +
            "the session never depends on it. The session does not finish while the user has a " +
            "draft or a panel open there (`activity` says so), and `human_inputs` counts the " +
            "prompts they sent.",
        },
        claude_flags: {
          type: "string",
          description:
            "Any other Claude Code / claudish flags and their values, space-separated — no " +
            "positional text. Unrecognised flags pass through to the child Claude Code. " +
            "Flags the pane owns or that only work in print mode are refused. NOTE: split on " +
            "whitespace, so a flag VALUE containing spaces cannot be expressed here.",
        },
        effort: {
          type: "string",
          enum: [...EFFORT_LEVELS, KEEP_EFFORT],
          description:
            "Reasoning effort for the whole session. Take it from list_models' " +
            "'Recommended effort by task type' table: your task's column, this model's row. " +
            "A native Claude model gets Claude Code's --effort " +
            `(${CLAUDE_CODE_EFFORT_LEVELS.join(", ")}; any other level is refused), and models ` +
            "mapped in the same session get the level pinned. Any other model gets it pinned on " +
            "every request. This wins over both effort flags in claude_flags. " +
            "CLAUDE_CODE_EFFORT_LEVEL in the environment outranks --effort. Omitted for a model " +
            "that has a row and is not native Claude, nothing starts and the answer is " +
            `'needs_effort' with that row; "${KEEP_EFFORT}" keeps Claude Code's own level.`,
        },
        work_dir: {
          type: "string",
          description:
            "Working directory for the session (default: current directory). A folder Claude " +
            "Code has not trusted yet is marked trusted in your Claude Code config " +
            "(.claude.json) before the session starts, so the session does not stop at the " +
            "trust dialog.",
        },
        setup_from: {
          type: ["string", "null"],
          description:
            "Directory whose .claude/settings.json and settings.local.json the session " +
            "inherits (enabled plugins, permissions, env), so a session in another work_dir " +
            "keeps the caller's plugins and agents; an explicit path must be an existing " +
            "directory. Default: the caller's project directory, " +
            "when work_dir differs from it. null keeps the session on work_dir's own settings only.",
        },
      },
      required: ["model"],
    },
    group: "session",
    handler: async (args) => {
      try {
        const claudeRefusal = claudeSpecRefusalResult([args.model as string]);
        if (claudeRefusal) return claudeRefusal;
        const taskType = taskTypeArg(args.task_type) ?? undefined;
        const visible = visibleArg(args.visible);
        const callerFlags = buildChildClaudeFlags(args.agent, args.claude_flags) ?? [];
        const effort = effortArg(args.effort);
        // Refusals first, before any credential work: reserved or positional flags, then
        // a missing magmux (its message starts with the code word). An unknown --agent is
        // refused by the child itself, before any model request (D11).
        const flagCheck = checkChildFlags(callerFlags);
        if (!flagCheck.ok) throw new Error(`invalid_args: ${flagCheck.message}`);
        await assertMagmuxAvailable();

        // Resolve the model's credential AND its route in THIS process before
        // spawning the child. Several create_session calls in flight at once
        // would otherwise each open their own 1Password SDK client, and the
        // desktop app denies all but one ("Denied authorization for SDK
        // client"). Resolving here write-throughs the key into process.env,
        // which the child inherits; the returned plan pins the bare name to an
        // explicit "provider@model" spec so the child never re-walks the chain
        // and asks 1Password about candidates the parent short-circuited past.
        //
        // Pinning is SKIPPED for a work_dir outside this process's cwd: route()
        // reads project-local config relative to process.cwd(), so the parent
        // would decide with the wrong project's rules. process.chdir() is not
        // an option — it is process-global and races concurrent calls.
        await settleCatalogVerdictWithNoFile();
        const { specs, stripped } = strippedProviders(
          [args.model as string],
          new Set(args.user_required_provider === true ? [args.model as string] : [])
        );
        const requestedModel = specs[0];
        // After the strip: removing a provider can make the model a native one.
        const claudishFlags = childFlagsWithEffort(callerFlags, requestedModel, effort);
        const flagAddresses = modelAddressesInFlags(claudishFlags);
        const choice = await modelChoiceStop(
          [
            { given: args.model as string, spec: requestedModel },
            ...flagAddresses.map((given) => ({ given, spec: given })),
          ],
          new Set(
            args.user_required_model === true ? [args.model as string, ...flagAddresses] : []
          ),
          "with user_required_model: true",
          // Project rules are read from this process's cwd, like route() (see pinning above).
          {
            projectRulesReadable:
              typeof args.work_dir !== "string" || resolve(args.work_dir) === process.cwd(),
          }
        );
        if (choice) return choice;
        const recommended =
          args.effort === undefined
            ? effortClarification(givenWhereNotNative([args.model as string], [requestedModel]))
            : undefined;
        if (recommended) {
          return needsEffortResult(
            recommended,
            `with effort: "<level>" (effort: "${KEEP_EFFORT}" keeps Claude Code's own)`
          );
        }
        const workDir = args.work_dir as string | undefined;

        const plan = await prehydrateCredentialsForSpawn([requestedModel], {
          pin: workDir === undefined || resolve(workDir) === process.cwd(),
        });

        // The conversation live in the calling window, from the host's session
        // record: one read at call time, no wait. See mcp-session/parent-session.ts.
        const parentClaudeSessionId = await parentSessionForCall({
          hostPid: sessionManager.hostPid,
        });

        // Reserves the pane, writes prompt.md and spawn.json, then starts the pane; no
        // boot wait.
        const sessionId = await sessionManager.createSession({
          model: requestedModel,
          spawnModel: plan.pinned.get(requestedModel),
          spawnPinned: plan.pinned.has(requestedModel),
          prompt: args.prompt as string | undefined,
          timeoutSeconds: args.timeout_seconds as number | undefined,
          claudishFlags,
          cwd: workDir,
          // Claude Code reads project settings only from the child's own cwd.
          setupFrom: resolveSetupFrom(args.setup_from, workDir, process.cwd()),
          parentClaudeSessionId,
          ...(taskType ? { taskType } : {}),
          ...(visible ? { visible } : {}),
        });
        const shown = sessionManager.sessionRow(sessionId)?.visible;

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                session_id: sessionId,
                state: sessionManager.getSession(sessionId).state,
                ...(shown ? { visible: shown } : {}),
                ...(stripped.length > 0
                  ? { model: requestedModel, note: strippedNote(stripped) }
                  : {}),
              }),
            },
          ],
        };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        // A missing magmux or a full pane limit is the environment, not the provider:
        // `Error: <code>: …` with the code first (§4.3), and no report_error hint.
        // A refused argument is the CALLER's error: same bare form, never a provider_failure hint.
        const code = (error as { code?: unknown } | null)?.code;
        if (
          code === "magmux_unavailable" ||
          code === "pane_limit" ||
          errMsg.startsWith("invalid_args:")
        ) {
          return { content: [{ type: "text" as const, text: `Error: ${errMsg}` }], isError: true };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: withOpFailureContext(
                `Error creating session: ${errMsg}\n\n---\n**To report this error**, use the \`report_error\` tool with \`error_type: "provider_failure"\` and \`model: "${args.model}"\`.`,
                `while routing ${args.model}`
              ),
            },
          ],
          isError: true,
        };
      }
    },
  });

  tools.push({
    name: "send_input",
    description:
      "Send a prompt to a session. Accepted in every non-terminal state and queued until the " +
      "session is idle: STARTING and RUNNING queue it; AWAITING_INPUT delivers it at once; during " +
      "a question or a permission dialog the dialog is declined (Esc) and the text becomes the next " +
      "prompt. Any accepted send makes a one-shot session interactive. Returns {success, queued} or " +
      "{success:false, reason, state}. AWAITING_DIALOG (boot held on a Claude Code dialog, the " +
      "row's `dialog` lists its options): pass `option` instead of `text` to choose one by its " +
      "label, with `dialog_id` (the row's dialog.id, required) so a dialog that changed since " +
      "you read it is refused; returns {success, chosen, state} or {success:false, reason, " +
      "state, options?, dialog?} (reason dialog_changed: read the new `dialog` and answer again; " +
      "not_ready or key_unconfirmed: poll and answer again once the row shows the dialog). Text " +
      "sent then " +
      "stays queued for the first prompt and never closes the dialog. Exactly one of `text` and " +
      "`option` is required.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID from create_session" },
        text: {
          type: "string",
          description:
            "Text to send to the session. Exactly one of `text` and `option` is required.",
        },
        option: {
          type: "string",
          description:
            "AWAITING_DIALOG only, instead of text: the label of the dialog option to choose " +
            "(one of the row's dialog.options; case is ignored when no label matches exactly). " +
            "Exactly one of `text` and `option` is required.",
        },
        dialog_id: {
          type: "string",
          description:
            "Required with `option`: the row's dialog.id. When the dialog waiting now has " +
            "another id, no key is written and the answer is reason dialog_changed.",
        },
      },
      required: ["session_id"],
    },
    group: "session",
    handler: async (args) => {
      const sessionId = requiredString(args.session_id, "session_id");
      // Before `text` is read and before any lookup: a replay has no path for text.
      if (isReplayId(sessionId))
        return contractErrorAnswer(
          new ContractErrorException("replay_read_only", "a replay is read only")
        );
      const hasOption = args.option !== undefined && args.option !== null;
      if ((args.text !== undefined && args.text !== null) === hasOption)
        return contractErrorAnswer(
          new ContractErrorException(
            "invalid_args",
            "send_input takes exactly one of 'text' (a prompt) and 'option' (a dialog answer)"
          )
        );
      if (hasOption) {
        if (args.dialog_id === undefined || args.dialog_id === null)
          return contractErrorAnswer(
            new ContractErrorException(
              "invalid_args",
              "'dialog_id' is required with 'option': pass the row's dialog.id"
            )
          );
        const answer = await sessionManager.answerDialog(
          sessionId,
          requiredString(args.option, "option"),
          requiredString(args.dialog_id, "dialog_id")
        );
        return { content: [{ type: "text" as const, text: JSON.stringify(answer) }] };
      }
      const result = sessionManager.sendInput(sessionId, requiredString(args.text, "text"));
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    },
  });

  tools.push({
    name: "get_output",
    description:
      "Get a session's answer prose (each settled turn's assistant text, from its transcript). " +
      "Call once list_sessions shows the session COMPLETED (or between turns of an " +
      "interactive session).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID from create_session" },
        tail_lines: {
          type: "number",
          description: "Number of lines to return from the end (default: all)",
        },
      },
      required: ["session_id"],
    },
    group: "session",
    handler: async (args) => {
      try {
        const output = sessionManager.getOutput(
          requiredString(args.session_id, "session_id"),
          args.tail_lines as number | undefined
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(output) }],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });

  tools.push({
    name: "cancel_session",
    description:
      "Cancel a session. Returns once its state is CANCELLED ({session_id, state, changed}); the " +
      "pane close and process-group reap finish in the background. Idempotent: a second call " +
      "returns the same state with changed:false. Errors are a JSON ContractError.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID to cancel" },
      },
      required: ["session_id"],
    },
    group: "session",
    handler: async (args) => {
      try {
        const sessionId = optionalString(args.session_id, "session_id");
        if (sessionId === undefined)
          throw new ContractErrorException("invalid_args", "'session_id' is required");
        return contractAnswer(sessionManager.cancelSession(sessionId));
      } catch (e) {
        return contractErrorAnswer(e);
      }
    },
  });

  tools.push({
    name: "list_sessions",
    description:
      "List sessions: {contract_version, capabilities, sessions}. Optionally include " +
      "finished ones. Each row reports `state`, `activity` and `idle_seconds`: how long since " +
      "the session's screen or transcript last changed. Nothing kills a session for being " +
      "idle — a child inside a long Bash call is silent and working — so this is yours to " +
      "judge against the task you set, and `cancel_session` is yours to call if the answer is no. " +
      "A failed row's `reason_detail` is one line saying why (for api_error, the provider's " +
      "own error message); it is null while the session is live and on COMPLETED.",
    inputSchema: {
      type: "object",
      properties: {
        include_completed: {
          type: "boolean",
          description: "Include completed/failed/cancelled sessions (default: false)",
        },
      },
    },
    group: "session",
    handler: async (args) => {
      try {
        const includeCompleted = optionalBoolean(args.include_completed, "include_completed");
        return contractAnswer({
          ...contractMeta(),
          sessions: sessionManager.listSessionRows(includeCompleted),
        });
      } catch (e) {
        return contractErrorAnswer(e);
      }
    },
  });

  // Diagnostics as API.
  //
  // Two sessions once ran 900 seconds of genuine billed work — 241
  // assistant messages, ~94k output tokens, 150 tool calls — and reported
  // success with an empty output log. The cause was one line, written to
  // `~/.claudish/sessions/<id>/stderr.log` and left there:
  //   [claude-code:unrecognized_model] {"model":"cx@gpt-5.6-sol"}
  // No MCP tool returned it. Diagnosis meant reading the filesystem by hand,
  // which an agent consuming this interface has no reason to know about — and a
  // failure that has already happened cannot be reproduced with `--debug`.
  //
  // Everything this returns is captured unconditionally while the session runs.
  tools.push({
    name: "get_diagnostics",
    description:
      "Explain what a session actually did — its final screen, upstream error bodies, " +
      "the recent state records, anomalies, the resolved model chain, accounting, and the paths " +
      "to the full records (transcript included). Call this FIRST whenever a session fails, times " +
      "out, or completes with empty or surprising output; it needs no re-run and no debug flag. " +
      "`idleSeconds` reports how long since the screen or transcript last changed, and is null " +
      "once the session is no longer live. It is information, never a verdict: claudish does " +
      "not terminate a session for silence.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID from create_session" },
        event_limit: {
          type: "number",
          description:
            "How many of the most recent state records to include (default: 40, max: 200). " +
            "0 omits them; `event_log_path` always has the full record.",
        },
      },
      required: ["session_id"],
    },
    group: "session",
    handler: async (args) => {
      try {
        const diagnostics = sessionManager.getDiagnostics(
          requiredString(args.session_id, "session_id"),
          args.event_limit as number | undefined
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(diagnostics) }],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });

  tools.push({
    name: "capture_session",
    description:
      "Read a session's current terminal screen: {seq, cols, rows, cursor, lines, final, " +
      "spans?}. A memory read, meant for polling about once per second. Pass the last `seq` as " +
      "since_seq to get {unchanged:true, seq, final} while nothing changed. `final:true` is the " +
      "last screen of a closed pane. Errors are a JSON ContractError.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID from create_session" },
        since_seq: {
          type: "number",
          description: "The seq of your previous capture; an equal seq answers {unchanged:true}",
        },
        spans: {
          type: "boolean",
          description: "Include per-row colour and attribute runs (default: false)",
        },
      },
      required: ["session_id"],
    },
    group: "session",
    handler: async (args) => {
      try {
        const sessionId = optionalString(args.session_id, "session_id");
        if (sessionId === undefined)
          throw new ContractErrorException("invalid_args", "'session_id' is required");
        const since = optionalInteger(args.since_seq, "since_seq");
        const spans = optionalBoolean(args.spans, "spans");
        return contractAnswer(
          isReplayId(sessionId)
            ? await replays.captureMcp(sessionId, since, spans)
            : sessionManager.captureSession(sessionId, since, spans)
        );
      } catch (e) {
        return contractErrorAnswer(e);
      }
    },
  });

  tools.push({
    name: "resize_session",
    description:
      "Set a session's terminal size: the child gets a real SIGWINCH and Claude Code reflows. " +
      "Allowed at any time, mid-turn included; the last call wins. The size is clamped to " +
      "cols 40–9999, rows 24–9999 and at most 4 000 000 cells (claudish's floor, magmux's " +
      "ceiling); the answer " +
      "{session_id, cols, rows, changed, seq, pending?} reports the size set. `seq` is the screen's seq after the resize: the next capture_session " +
      "shows the new cols/rows. `changed:false` = already that size. `pending:true` = the pane " +
      "is starting or its socket is reconnecting; the size is applied then. A finished session " +
      "answers its last size with changed:false. Errors are a JSON ContractError " +
      "(`resize_unsupported` when the installed magmux has no resize op).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID from create_session" },
        cols: { type: "integer", description: "Terminal width in columns (clamped to 40–9999)" },
        rows: {
          type: "integer",
          description: "Terminal height in rows (clamped to 24–9999 and 4 000 000 cells)",
        },
      },
      required: ["session_id", "cols", "rows"],
    },
    group: "session",
    handler: async (args) => {
      try {
        const sessionId = optionalString(args.session_id, "session_id");
        if (sessionId === undefined)
          throw new ContractErrorException("invalid_args", "'session_id' is required");
        const cols = requiredInteger(args.cols, "cols");
        const rows = requiredInteger(args.rows, "rows");
        return contractAnswer(
          isReplayId(sessionId)
            ? await replays.resize(sessionId, cols, rows)
            : await sessionManager.resizeSession(sessionId, cols, rows)
        );
      } catch (e) {
        return contractErrorAnswer(e);
      }
    },
  });

  tools.push({
    name: "scroll_session",
    description:
      "Scroll a session's transcript view, as a mouse wheel over the child's Claude Code " +
      "would: the next capture_session shows the child scrolled. `by` is a signed row " +
      "count (negative = toward older content, positive = toward the live bottom); it is a " +
      `target, ± 1 row, and |by| is capped at ${MAX_SCROLL_ROWS} per call. \`to:"end"\` returns ` +
      "to the live bottom. Give exactly one of `by` and `to`; `by:0` is refused. It never " +
      "types into the prompt, submits or answers a dialog, and a prompt claudish delivers " +
      "next returns the view to the bottom first. The answer {session_id, seq} carries the " +
      "screen's seq after the scroll (the first changed screen within 1 s, else the current " +
      "one). Errors are a JSON ContractError: `scroll_unavailable` while the session is " +
      "still starting, finished, delivering a prompt, reading its turn from the screen or " +
      "reconnecting, or when magmux did not confirm the send (the scroll may still land). " +
      "Nothing is queued.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID from create_session" },
        by: {
          type: "integer",
          description: `Rows to scroll; negative = older content. Not 0; |by| capped at ${MAX_SCROLL_ROWS}; a target, ± 1 row`,
        },
        to: {
          type: "string",
          enum: ["end"],
          description: '"end" returns the view to the live bottom',
        },
      },
      required: ["session_id"],
    },
    group: "session",
    handler: async (args) => {
      try {
        const sessionId = optionalString(args.session_id, "session_id");
        if (sessionId === undefined)
          throw new ContractErrorException("invalid_args", "'session_id' is required");
        const req = scrollArgs(args);
        return contractAnswer(
          isReplayId(sessionId)
            ? await replays.scroll(sessionId, req)
            : await sessionManager.scrollSession(sessionId, req)
        );
      } catch (e) {
        return contractErrorAnswer(e);
      }
    },
  });

  tools.push({
    name: "transcript_session",
    description:
      "Read a session's conversation as plain text lines, from its Claude Code transcript: " +
      "prompts (`user`), replies (`assistant`), one line per tool call (`tool`, e.g. " +
      "`Bash(git status)`), the content of a prompt delivered as a file (`task_file`), " +
      "notices (`system`) and errors (`error`). Works while the session runs and after it " +
      "finished. Page with `since`: pass the previous answer's `cursor` to get only newer " +
      "lines; the cursor can move even when no line is returned. At most " +
      `${MAX_TRANSCRIPT_LINES} lines (and ${grouped(TRANSCRIPT_ANSWER_MAX_BYTES)} bytes) per call; ` +
      "`more: true` means call again now. A text over " +
      `${grouped(TRANSCRIPT_LINE_MAX_CHARS)} characters is split into lines marked ` +
      "`cont: true`; a `cont` chain may continue in the next answer after `cursor`, in " +
      "order, never reordered or lost. `final: true` means the session finished, its " +
      "process exited and every line has been returned; until then keep polling. Read " +
      "only: it never sends anything to the session. The answer is " +
      "{session_id, cursor, lines:[{kind, text, cont?}], more, final}. Errors are a JSON " +
      "ContractError: `unknown_session`, `invalid_args` (a malformed cursor, or one from " +
      "another session).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID from create_session" },
        since: {
          type: "string",
          description:
            "The `cursor` of a previous answer; returns only the lines after it. Omit to " +
            "read from the start. Opaque; valid for this session only.",
        },
      },
      required: ["session_id"],
    },
    group: "session",
    handler: async (args) => {
      try {
        const sessionId = optionalString(args.session_id, "session_id");
        if (sessionId === undefined)
          throw new ContractErrorException("invalid_args", "'session_id' is required");
        const since = transcriptSince(args.since);
        // compact: the answer is budgeted in bytes of its compact JSON (§ 2.3)
        return compactAnswer(sessionManager.transcriptSession(sessionId, since));
      } catch (e) {
        return contractErrorAnswer(e);
      }
    },
  });

  tools.push({
    name: "replay_session",
    description:
      "Open a finished session's real interface, read only, as a pane of its own running " +
      "Claude Code on a fork of the session's record: the original record is never written. " +
      "Answers {replay_id, seq}. Read it with capture_session, resize_session and " +
      "scroll_session, giving the replay_id as session_id; end it with close_replay. send_input " +
      "refuses a replay_id with `replay_read_only`. A second open of a target whose replay is " +
      "open answers the same replay_id. A replay is not a session: list_sessions never shows " +
      "it. Errors are a JSON ContractError: `invalid_args`, `unknown_session`, or " +
      "`replay_unavailable` with `reason`: `session_live` (still running), `no_record` (no " +
      "transcript file), `spawn_failed` (magmux or claude missing, no pane free, or claude " +
      "exited before its input box appeared), `boot_dialog` (a dialog appeared in place of " +
      "the input box).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID from create_session" },
        cols: {
          type: "integer",
          description: "Terminal width in columns, default 160 (clamped to 40–9999)",
        },
        rows: {
          type: "integer",
          description:
            "Terminal height in rows, default 50 (clamped to 24–9999 and 4 000 000 cells)",
        },
      },
      required: ["session_id"],
    },
    group: "session",
    handler: async (args) => {
      try {
        const sessionId = requiredString(args.session_id, "session_id");
        const cols = givenInteger(args.cols, "cols");
        const rows = givenInteger(args.rows, "rows");
        return contractAnswer(
          await replays.open(sessionManager.replayTarget(sessionId), { cols, rows })
        );
      } catch (e) {
        return contractErrorAnswer(e);
      }
    },
  });

  tools.push({
    name: "close_replay",
    description:
      "End a replay. When it returns, the process is gone and its fork record removed; it may " +
      "take about 12 s. Any string answers {closed:true}, so a second close is safe; " +
      "`reap_unverified:true` is added in the one case the process could not be verified gone. " +
      "After a close, capture_session, resize_session and scroll_session on that id answer " +
      "`unknown_session`. Errors are a JSON ContractError: `invalid_args`.",
    inputSchema: {
      type: "object",
      properties: {
        replay_id: { type: "string", description: "The replay_id from replay_session" },
      },
      required: ["replay_id"],
    },
    group: "session",
    handler: async (args) => {
      try {
        return contractAnswer(await replays.close(requiredString(args.replay_id, "replay_id")));
      } catch (e) {
        return contractErrorAnswer(e);
      }
    },
  });

  return tools;
}

// ─── Tool Group Resolution ───────────────────────────────────────────────────

export function resolveToolGroups(mode: string): Set<ToolGroup> {
  switch (mode) {
    case "low-level":
      return new Set(["low-level"]);
    case "agentic":
      return new Set(["agentic"]);
    case "session":
      return new Set(["session"]);
    case "debug":
      return new Set(["debug"]);
    default:
      // Every other value — `all`, unset, a typo, or the removed `channel` — is
      // everything. `channel` gets no alias: a rename removes the old name.
      return new Set(["low-level", "agentic", "session", "debug"]);
  }
}

/**
 * The tools this server registers: every tool of an enabled group, and inside a
 * nested session only the one-shot tools of NESTED_MCP_TOOL_NAMES. Building the
 * definitions touches no session; `sessionManager` is used only when a tool runs.
 */
export function enabledToolDefinitions(
  sessionManager: SessionManager,
  nested: boolean,
  enabledGroups: Set<ToolGroup>
): ToolDefinition[] {
  const nestedNames: readonly string[] = NESTED_MCP_TOOL_NAMES;
  return defineTools(sessionManager, nested).filter(
    (t) => enabledGroups.has(t.group) && (!nested || nestedNames.includes(t.name))
  );
}

/** One `tools/list` entry: the fields a host sees for a tool. */
export function listedTool(
  t: ToolDefinition
): Pick<ToolDefinition, "name" | "description" | "inputSchema"> {
  return { name: t.name, description: t.description, inputSchema: t.inputSchema };
}

/** Every value `CLAUDISH_MCP_TOOLS` recognises, in the order the docs list them. */
const TOOL_MODES = ["all", "low-level", "agentic", "session", "debug"] as const;

/**
 * The stderr line for a `CLAUDISH_MCP_TOOLS` value that names no tool mode, or
 * undefined for a recognised one. The value still selects every tool; the line
 * exists so a typo, or the removed `channel`, is not silently read as `all`.
 */
function unknownToolModeWarning(mode: string): string | undefined {
  if ((TOOL_MODES as readonly string[]).includes(mode)) return undefined;
  const renamed = mode === "channel" ? " (`channel` was renamed to `session`)" : "";
  return `[claudish] CLAUDISH_MCP_TOOLS=${JSON.stringify(mode)} is not a tool mode${renamed}; selecting all tools. Valid values: ${TOOL_MODES.join(", ")}`;
}

// ─── Server Setup ────────────────────────────────────────────────────────────

/**
 * Whether `claudish --mcp` writes the debug log (`logs/` in the working directory):
 * the same switches as every other claudish run. `--debug-claudish` / `-d` turn it
 * on and `--no-debug-claudish` off, the last one on the command line winning; without
 * a flag, `CLAUDISH_DEBUG` decides (1/true on, 0/false or unset off). The MCP server
 * runs no `parseArgs`, so it reads these itself.
 */
export function mcpDebugLogEnabled(
  argv: readonly string[],
  env: Record<string, string | undefined>
): boolean {
  let flag: boolean | undefined;
  for (const arg of argv) {
    if (arg === "--debug-claudish" || arg === "-d") flag = true;
    else if (arg === "--no-debug-claudish") flag = false;
  }
  if (flag !== undefined) return flag;
  const fromEnv = env.CLAUDISH_DEBUG?.toLowerCase();
  return fromEnv === "1" || fromEnv === "true";
}

/**
 * With no catalog file, wait for the backend's first answer so a model check in
 * the same call reads a settled source. At most that request's own 8 s timeout.
 */
async function settleCatalogVerdictWithNoFile(): Promise<void> {
  if (readDiskCatalog() === null && bundledListEnabled()) await settleCatalogVerdict();
}

async function main() {
  // FIRST, before anything can start loadHooksOnce(): descriptor 1 belongs to
  // the JSON-RPC writer alone. Every other stdout route — Bun's native
  // console.log, process.stdout.write, fs.writeSync(1), Bun.write(Bun.stdout),
  // an inheriting child — lands on stderr or in the debug log, so no hook
  // output (and no stray write of claudish's own) can corrupt the protocol.
  // Where libc cannot be bound, `active` is false, stdout is untouched, and the
  // loader loads no user hook module in this process.
  const iso: ProtocolStdout = isolateProtocolStdout();

  // The always-on structural log (~/.claudish/logs/claudish-mcp_*.log, never
  // stdout) records why a tool answered from a fallback; `--log-off` disables it,
  // as for every other claudish run. The debug log is also where hook output and
  // diverted stdout writes go.
  const argv = process.argv.slice(2);
  initLogger(
    mcpDebugLogEnabled(argv, process.env),
    "debug",
    argv.includes("--log-off"),
    "claudish-mcp",
    500
  );
  if (!iso.active) log(`[mcp] protocol stdout not isolated: ${iso.reason ?? "unknown"}`);

  // Session hooks need the engine without a proxy, so loading starts now, in the
  // background. The MCP server's own proxy (run_prompt, preflight) awaits the
  // same memoised promise before it builds a handler.
  void loadHooksOnce({ hostMode: "mcp" });

  // No catalog file: start the one refresh now, so the first tool call does not
  // pay for starting it.
  if (readDiskCatalog() === null && bundledListEnabled()) void warmCatalog();

  const toolMode = (process.env.CLAUDISH_MCP_TOOLS || "all").toLowerCase();
  // Inside a session a claudish owner started, one level of nesting is the limit:
  // only the one-shot tools of NESTED_MCP_TOOL_NAMES, intersected with the groups
  // CLAUDISH_MCP_TOOLS enables (never widened), no channel capability, and the
  // nested instructions. See pane-session.md § One level of nesting.
  const nested = inMcpSession();
  const enabledGroups = resolveToolGroups(toolMode);
  const toolModeWarning = unknownToolModeWarning(toolMode);
  if (toolModeWarning) console.error(toolModeWarning);

  // Tools only, for every tool mode. No `experimental: {"claude/channel": {}}`: the
  // server pushes nothing; a host polls `list_sessions` and reads the records.
  const server = new Server(
    // `version.ts` is generated from packages/cli/package.json, so serverInfo names
    // the release the host is actually talking to.
    { name: "claudish", version: VERSION },
    {
      capabilities: { tools: {} },
      instructions: nested ? NESTED_INSTRUCTIONS : INSTRUCTIONS,
    }
  );

  // Sessions are observed by polling (`list_sessions`, `get_output`) and through
  // their records on disk; nothing is pushed to the host.
  const viewFeed = new ViewFeed();
  const viewClaims = new ViewClaims({
    notify: (target) => {
      viewFeed.changed(target, true);
      // a claim that ended gives the session back to its terminal pane's size
      panes?.follow(target);
    },
  });
  const viewTransport: ViewTransport = { server: null, started: Promise.resolve(null) };
  // a nested server starts no session, so it has none to show
  const panes: VisibleSessions | undefined = nested
    ? undefined
    : new VisibleSessions({
        env: process.env,
        root: sockRootFor(),
        self: selfArgv(),
        endpoint: async () => (await viewTransport.started)?.endpointPath || null,
        held: (target) => viewClaims.holder(target) !== null,
        resize: async (target, size) => {
          const t = parseViewTarget(target);
          if (t?.kind === "session") await sessionManager.followPaneSize(t.sessionId, size);
          else if (t?.kind === "team_slot") await followTeamPaneSize(t.runId, t.slot, size);
        },
        attached: (target, on) => {
          const t = parseViewTarget(target);
          if (t?.kind === "session") sessionManager.paneAttached(t.sessionId, on);
          else if (t?.kind === "team_slot") teamPaneAttached(t.runId, t.slot, on);
        },
        input: async (target, bytes) => {
          const t = parseViewTarget(target);
          if (t?.kind === "session") return sessionManager.paneInput(t.sessionId, bytes);
          if (t?.kind === "team_slot") return teamPaneInput(t.runId, t.slot, bytes);
          return { accepted: false, reason: "ended" };
        },
        changed: (target) => viewFeed.changed(target, true),
        log,
      });
  const sessionManager = new SessionManager({ feed: viewFeed, claims: viewClaims, panes });
  replays.setViewServices({ feed: viewFeed, claims: viewClaims });
  setViewServices({ feed: viewFeed, claims: viewClaims, panes });

  // Keepalive cadence for `heartbeat: true` tools. Resolved ONCE per server rather
  // than per call, so a long-lived session cannot change its behaviour mid-flight.
  const progressIntervalMs = resolveProgressIntervalMs();

  // Build tool registry
  const enabledTools = enabledToolDefinitions(sessionManager, nested, enabledGroups);
  const toolMap = new Map(enabledTools.map((t) => [t.name, t]));

  console.error(
    `[claudish] MCP server started (tools: ${nested ? "nested" : toolMode}, ${enabledTools.length} tools)`
  );

  // Register ListTools handler
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: enabledTools.map(listedTool),
  }));

  // Register CallTool handler
  //
  // `extra._meta` is the caller's request `_meta` (SDK protocol.ts sets it from
  // `request.params?._meta`), which is where Claude Code puts `progressToken`. A
  // tool marked `heartbeat: true` gets a periodic `notifications/progress`
  // keepalive for as long as it runs: the client aborts a call that emits nothing
  // for its idle window (30 min on stdio by default — the exact 1800s a real
  // `team` run died at), and a progress frame is the ONLY notification measured to
  // reset that timer.
  //
  // `extra.sendNotification` is preferred over `server.notification` because it is
  // the request-scoped sender; on non-stdio transports it is what correlates the
  // frame with its request. `notifications/progress` needs no capability
  // declaration — the SDK always allows it.
  //
  // The dispatch owns start AND stop. `finally` runs after the result value is
  // computed but before it reaches the SDK, so a frame can never be emitted after
  // the response it belongs to — the GLips/Figma-Context-MCP#362 teardown pattern
  // is structurally unreachable, and a handler cannot forget to stop a timer it
  // never started.
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    const tool = toolMap.get(name);
    if (!tool) {
      return {
        content: [{ type: "text" as const, text: `Error: Unknown tool "${name}"` }],
        isError: true,
      };
    }

    const heartbeat: HeartbeatHandle = tool.heartbeat
      ? startHeartbeat({
          token: extra._meta?.progressToken,
          label: name,
          intervalMs: progressIntervalMs,
          send: (frame) =>
            extra.sendNotification({ method: "notifications/progress", params: frame }),
        })
      : NOOP_HEARTBEAT;
    const ctx: ToolCallContext = {
      reportProgress: (message) => heartbeat.tick(message),
      signal: extra.signal,
    };

    try {
      return await tool.handler(args ?? {}, ctx);
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    } finally {
      heartbeat.stop();
    }
  });

  // Connect via stdio transport, writing through the protocol writer (the real
  // stdout's private descriptor when isolation is active).
  const transport = new StdioServerTransport(process.stdin, iso.protocolOut);
  await server.connect(transport);
  installMcpShutdown(sessionManager, viewTransport, panes);
  // The startup sweep: panes whose owner died (and whose watcher died too) are reaped
  // after an identity check. Asynchronous, and once per root per process — the first
  // pane's own sweep (ensureSwept in startPaneSession) is this one, not a second `ps`.
  // A nested server registers no session tools and never spawns a pane, so it has
  // nothing to sweep.
  if (!nested)
    void ensureSwept(sockRootFor())
      .catch((err: unknown) =>
        log(`[mcp] stale pane sweep failed: ${err instanceof Error ? err.message : String(err)}`)
      )
      // after the pane sweep: a reaped orphan replay's magmux has freed its lock by then
      .then(() => replays.sweep());
  // A nested server holds no sessions a local client could be shown. `claims` still answers
  // `view` on its own verbs.
  if (!nested) {
    const directory = new ViewDirectory({
      sessions: sessionManager,
      team: {
        listSlots: listTeamViewSlots,
        slot: teamViewSlot,
        capture: (runId, slot, since, spans, caller) =>
          captureTeamSlot(undefined, slot, since, spans, runId, caller),
        transcript: (runId, slot, since) => transcriptTeamSlot(undefined, slot, since, runId),
        resize: (runId, slot, cols, rows, caller) =>
          resizeTeamSlot(undefined, slot, cols, rows, runId, caller),
      },
      replays,
      claims: viewClaims,
    });
    viewFeed.setBuilder((target) => directory.item(target));
    replays.setEndpoint(() => viewTransport.server?.endpointName || null);
    viewTransport.started = ViewServer.start({
      root: sockRootFor(),
      directory,
      claims: viewClaims,
      feed: viewFeed,
      version: VERSION,
      frontEnd: detectFrontEnd(process.env),
      replays,
      panes,
      resolveReplayTarget: (of) =>
        "session_id" in of
          ? sessionManager.replayTarget(of.session_id)
          : replayTargetOfTeamSlot(of.path, of.slot, of.run_id),
    })
      .then((started) => {
        // bound after shutdown began: nothing will close it later, so it closes now
        if (viewTransport.closing) {
          started?.close();
          return null;
        }
        viewTransport.server = started;
        return started;
      })
      .catch((err: unknown) => {
        log(`[view] transport off: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
  }
}

/** The local view transport, started after the MCP transport. */
interface ViewTransport {
  server: ViewServer | null;
  /** the server once it listens; null when the transport is off */
  started: Promise<ViewServer | null>;
  closing?: boolean;
}

/**
 * Shutdown (D15 layer 3, §20.3 item 8): stdin EOF, transport close, SIGINT, SIGTERM and
 * SIGHUP settle every team run and session CANCELLED — so their records end
 * (`meta.json`, the closing wait line) — then reap every pane in parallel and exit.
 * Installed before any pane exists, so `startPaneSession`'s own default hooks never
 * replace these options. A SIGKILL of this process ends no record; the per-pane
 * watchers still remove the panes.
 */
function installMcpShutdown(
  sessionManager: SessionManager,
  viewTransport: ViewTransport,
  panes: VisibleSessions | undefined
): void {
  const before = async (): Promise<void> => {
    // A replay already registered is reaped with every other pane; this stops one that is not yet.
    replays.beginShutdown();
    viewTransport.closing = true;
    viewTransport.server?.announceClosing();
    // `run_prompt`'s Claude Code print children are plain processes, not panes: stop
    // their process groups here, or they outlive the server.
    stopAllClaudeCodePrintChildren();
    await Promise.allSettled([
      shutdownAllTeamRuns(),
      sessionManager.shutdownAll(),
      panes?.shutdown(),
    ]);
    // the owners of joined replays drop this server's holds and claims
    replays.closePeerLinks();
  };
  // The stdio transport closes when stdin does, so stdin's `end`/`close` is the
  // transport-close hook too.
  installPaneShutdownHooks({ stdin: true, before, after: () => viewTransport.server?.close() });
}

// ─── Entry Point ─────────────────────────────────────────────────────────────

/**
 * Entry point for MCP server mode.
 * Called from index.ts when --mcp flag is used.
 */
export function startMcpServer() {
  // An MCP server never opens a credential dialog: its host is a program, and
  // its panes are pane children (`auth/credentials/prompt-role.ts`).
  setCredentialPromptRole("never");
  // The stats consent, read once: the allowance forecast events its reports record are kept.
  void import("./stats.js").then(({ initStats }) =>
    initStats({} as Parameters<typeof initStats>[0])
  );
  main().catch((error) => {
    console.error("[claudish] MCP fatal error:", error);
    process.exit(1);
  });
}

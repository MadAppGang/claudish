import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import type { IncomingMessage, ServerResponse } from "node:http";
import { log, logStderr } from "./logger.js";
import type { ProxyServer } from "./types.js";
// #587/#615 — lag-probe read windows, module-level so the retirement pin can
// shorten them (a 60 s window cannot expire inside a test); /health reads
// these at CALL TIME, never a cached value.
export const lagProbeWindows = { maxMs: 60_000, blockedMs: 300_000 };
/**
 * v27 (#810 instrument gap) — one log line per `/health` ARRIVAL, on by default.
 *
 * Measured 2026-11-01, hub journal: a case-insensitive "health" grep over a full
 * day (214 640 lines, since the 00:41Z recreate) returned 24 hits, ALL of them
 * prompt text. Nothing recorded that a heartbeat had been received, so a
 * sidecar's missed heartbeat could not be split into "never arrived" (container
 * path / NAT / the peer's own host) vs "arrived and was answered slowly" (event
 * loop pressure) — the exact question the two ai-01 episodes left open. The
 * prober ticks every ~10 s per sidecar, so this is a handful of lines per
 * minute, never per-request volume. Kill switch, read per call; `0` silences
 * the marker without touching the reply.
 */
export function healthArrivalLogEnabled(): boolean {
  return process.env.CLAUDISH_HEALTH_ARRIVAL_LOG !== "0";
}
import { NativeHandler, stripProxyOwnHeaders } from "./handlers/native-handler.js";
import {
  nativeAuthHeaderNames,
  nativeCredentialRefusalResponse,
  nativeCredentialRefusalShape,
  nativeHeaderNamesLogEnabled,
  stripForeignCredentialBesideAnthropic,
} from "./handlers/shared/native-credential-guard.js";
import { OpenRouterProviderTransport } from "./providers/transport/openrouter.js";
import { OpenRouterAPIFormat } from "./adapters/openrouter-api-format.js";
import { LocalTransport } from "./providers/transport/local.js";
import { LocalModelAdapter } from "./adapters/local-adapter.js";
import { PoeProvider } from "./providers/transport/poe.js";
import type { ModelHandler } from "./handlers/types.js";
import { ComposedHandler, isOverloadWalkClass, isConnectionWalkClass, setVisionAuthPolicy, syncClientAbortSignal, type ComposedHandlerOptions } from "./handlers/composed-handler.js";
import {
  resolveProvider,
  parseUrlModel,
  createUrlProvider,
} from "./providers/provider-registry.js";
import { parseModelSpec } from "./providers/model-parser.js";
import { API_KEY_MAP } from "./providers/api-key-map.js";
import { ownEntry } from "./providers/own-entry.js";
import { resolveRemoteProvider } from "./providers/remote-provider-registry.js";
import { resolveModelProvider } from "./providers/provider-resolver.js";
import { getProviderByName } from "./providers/provider-definitions.js";
import { warmPricingCache } from "./services/pricing-cache.js";
import { warmRecommendedModels } from "./model-loader.js";
import {
  resolveModelNameSync,
  logResolution,
  warmAllCatalogs,
  ensureCatalogReady,
} from "./providers/model-catalog-resolver.js";
import { FallbackHandler } from "./handlers/fallback-handler.js";
import type { FallbackCandidate } from "./handlers/fallback-handler.js";
import { wrapAnthropicError } from "./handlers/shared/anthropic-error.js";
import { isKeylessExempt, keylessRefusalMessage } from "./handlers/shared/keyless-exempt.js";
import { resolveProxyKeys, matchesProxyKey } from "./handlers/shared/proxy-keys.js";
import {
  initProxyKeyRotationTracking,
  noteProxyKeyAuthentication,
  previousKeyHitsSnapshot,
} from "./handlers/shared/proxy-key-rotation.js";
import { admissionFreezeState } from "./handlers/shared/admission-freeze.js";
import { captureBindWriteVerdict } from "./handlers/shared/capture-bind-probe.js";
import { configShapeOf, configShapeStartupLine } from "./handlers/shared/config-shape.js";
import { codexUsageHealth } from "./providers/transport/codex-usage-watch.js";
import { storedKeyProbeHealth } from "./fork/server/stored-key-probe.js";
import {
  emitShutdownRefusalCount,
  isShutdownRefusedRequest,
  refuseAfterStop,
  shutdownRefuseEnabled,
} from "./fork/server/shutdown-refusal.js";
import {
  announcedWallResetFor,
  anthropicUsageHealth,
  clearAnnouncedWallReset,
} from "./providers/transport/anthropic-usage-watch.js";
import {
  describeRoutingRuleProblem,
  effectiveDefaultProvider,
  loadRoutingRuleSources,
  loadRoutingRules,
  loadUserRoutingRules,
  matchUserRoutingOverride,
  route,
  routingRuleProblems,
} from "./providers/routing-rules.js";
import { createHandlerForProvider } from "./providers/provider-profiles.js";
import { applyNativePinOverride, pinAfterModelRefusal } from "./providers/native-pin-auto.js";
import { loadCustomEndpoints } from "./providers/custom-endpoints-loader.js";
import { deriveContextLimits, purgeCapsReplacedByDerivation } from "./providers/context-limit-derivation.js";
import { getRuntimeProviders, getDeclaredContextLimit } from "./providers/runtime-providers.js";
import { loadConfig } from "./profile-config.js";
import { createStreamTracker, stallThresholdMs } from "./fork/server/stream-registry";
import { registerForkExtensions, resolveInboundKeys, stripBillingHeaderFromBody, logRequest, createHostnameConfig } from "./fork/index.js";
import { inboundModelPinFor, logBareRoleIdReadings } from "./handlers/shared/inbound-keys.js";
import { collectRoutedBareNames } from "./fork/middleware/proxy-auth.js";
import { keyedRequestNumberFor } from "./fork/middleware/request-logger.js";
import {
  answeredRequest,
  beginAttempt,
  noteRelayPlane,
  producedResponse,
  usageLedgerHealth,
} from "./fork/usage-ledger.js";
import { forwardToUpstream, readRequestBody, relayHealthFields, requestLoopedBack, HOPS_HEADER, type RelayState } from "./fork/server/relay.js";
import { getInstanceId } from "./instance-id.js";
// #1140 — /health names the running build so a relay verification artifact
// can say WHICH code it probed (fleet-rollout rule: read from the live path,
// never from the change's intent). Same value the CLI ships (version.ts is
// the generate-version.ts output the release bumps in lockstep with
// packages/cli/package.json — what CI publishes is what /health answers).
import { REVISION, VERSION } from "./version.js";
import {
  initFailover,
  isQuotaExhaustion,
  isWiringError,
  roleFromModelName,
  getFailoverRule,
  machineArmBucket,
  machineNominalFor,
  configArmHolding,
  isFailoverActive,
  aliasOnlyExplicitPin,
  classifyNominalBucket,
  providerBucketOf,
  resolveFailoverTargetForSession,
  holdBusyStep,
  resolveDelegationOwner,
  resolveDelegationExcluding,
  delegationCandidateBound,
  type DelegationOwner,
  setRoleNominalResolver,
  setRoleNominalBucketResolver,
  markStepFailed,
  earliestWalledReprobeAt,
  ARM_TTL_MAX_MS,
  NATIVE_BUCKET,
  namesShortWindow,
  noteConcreteServed,
  parseResetAtFromBody,
  stepFailBodyClass,
  resetStepSuccess,
  resolveTransientStep,
  onNominalSuccess,
  onNominalRefusal,
  getArmGraceMs,
  extractSessionKey,
  recordServedStepForNotices,
  servedStepForNotices,
  stripServingNoticesFromRequestBody,
  buildRequestServingNote,
  buildRequestWalkNote,
  type FailoverRole,
  type FailoverRule,
  type FailoverStep,
} from "./fork/failover.js";
import {
  readWalkHoldMs,
  readWalkHoldFreshMs,
  walkHoldLastRungAllowed,
  noteNominalOverload,
  nominalBucketContended,
  writeWalkHold,
  readWalkHold,
  dropWalkHold,
} from "./fork/walk-hold.js";
import {
  admitSessionBudget,
  openSessionBudgetAttempt,
  sessionBudgetRefusalAnthropic,
} from "./fork/session-budget.js";
import {
  admitLaneBudget,
  laneBudgetRefusalAnthropic,
  laneStopRefusal,
  openLaneBudgetAttempt,
} from "./fork/lane-budget.js";
import {
  encodeStepSkipHeader,
  readStepSkip,
  stepSkipDisabled,
  readStepBusyWaitMs,
  markCascadeStepAttempt,
  readNominalQueueWaitMs,
  markNominalQueueAttempt,
  readNominalOverflowMs,
  isNominalQueueExpiry,
  markStepSkipEligible,
  markCascadeWalkEligible,
  isConcurrencyRefusalWalk,
  concurrencyPatienceDisabled,
  isAnnotatedConcurrencyRefusal,
  boundedPatienceExhaustedMs,
} from "./handlers/shared/step-skip.js";
import {
  endpointPrefixOf,
  evaluateEndpointTokenBudget,
  formatBudgetFacts,
  withBudgetRelease,
} from "./handlers/shared/endpoint-token-budget.js";
import {
  decideContextAdmission,
  contextAdmissionRefusalText,
  contextAdmissionDisabled,
  buildOverflowRecoveryStream,
  buildOverflowRecoveryMessage,
  initOverflowCapsPersistence,
  type ContextAdmissionDecision,
  type DeclaredWindow,
} from "./handlers/shared/context-overflow.js";
import {
  appendCapabilityQueryToMessage,
  isCapabilityVocabEnabled,
  liftCapabilityDeclaration,
} from "./fork/capability-vocabulary.js";
import { executeWebSearch, executeWebFetch, isLowQualityWebContent, extractUrlFromWebContent, cleanRawWebContent } from "./handlers/shared/web-search-executor.js";
import { messageStartUsage } from "./handlers/shared/stream-parsers/message-start-usage.js";
import {
  CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY,
  CLIENT_RESPONSE_FORMAT_CONTEXT_KEY,
  CLIENT_TOOLS_CONTEXT_KEY,
  convertOpenAIRequestToAnthropic,
  readClientChatTemplateReasoningEffort,
  readClientResponseFormat,
  readClientTools,
} from "./handlers/shared/format/openai-request-to-anthropic.js";
import { anthropicMessageToChatCompletion, createOpenAIChatStreamFromAnthropic } from "./handlers/shared/anthropic-to-openai.js";
import {
  applyFailoverNotices,
  applyNativeSubstitutionNotice,
  carryNoticeHeader,
  NOTICE_CHANNEL_HEADER,
  noticePolicyForIngress,
} from "./handlers/shared/failover-stream-notice.js";
import {
  markNativeSubstitution,
  nativeSubstitutionOfHandler,
  setNativeSubstitutionForNotices,
} from "./handlers/shared/native-substitute-notice.js";
import {
  carryServedModelHeader,
  withServedModelHeader,
} from "./handlers/shared/served-model-header.js";
import { carryUpstreamErrorMarker } from "./handlers/shared/upstream-error-marker.js";
import {
  labelRelayLocalError,
  markRelayLocalAnswer,
  relayLocalAnswerMode,
  relayLocalMode,
  relayLocalWhy,
  type RelayLocalMode,
} from "./handlers/shared/relay-local-answer.js";
import {
  carryUpstreamAuthRefusal,
  isUpstreamAuthRefusal,
  relayLocalAuthRefusalMessage,
  upstreamAuthRefusalHop,
} from "./handlers/shared/upstream-auth-refusal.js";
import { isLivenessProbe } from "./handlers/shared/liveness-probe.js";
import { isNoFailoverRequest, noFailoverRefusalResponse } from "./handlers/shared/no-failover.js";
import { isClientGoneResponse, buildClientGoneResponse } from "./handlers/shared/client-gone.js";
import {
  PERSISTENCE_NOTE_TEXT,
  announcePersistenceNote,
  appendPersistenceNoteOnce,
  persistenceNoteAppliesTo,
  persistenceNoteArmed,
} from "./handlers/shared/persistence-note.js";
import {
  COMPACTION_NOTE_TEXT,
  announceCompactionNote,
  appendCompactionNoteOnce,
  compactionNoteAppliesTo,
  compactionNoteArmed,
  hasClientCompactInstructions,
  isCondensationRequest,
} from "./handlers/shared/compaction-note.js";
import {
  acquireLastStepCapSlot,
  readLastStepCap,
} from "./handlers/shared/last-step-rate-cap.js";
import {
  getClientGoneDetection,
  startClientGoneDetectionProbe,
} from "./fork/client-gone-detect.js";

/**
 * #1634 — WHICH no-route class this RoutingError is. The message alone cannot
 * tell the explicit no-credential branch from the unknown-provider one
 * (#1534) without re-parsing prose, and on a relay seat that difference is
 * load-bearing: a KNOWN provider without a credential is a fact about WHICH
 * PIPELINE answered (retryable 503, the hub holds the credential), while an
 * UNKNOWN provider name is a wiring fact about the request (terminal 400, a
 * retry-after would send the client back into a request no hub can serve
 * either). Set at the throw sites; the default is the chain-miss class,
 * which `relayLocalRefusal` still matches on the router's own words (#1405).
 */
type RoutingErrorKind =
  | "chain-miss"
  | "explicit-unknown-provider"
  | "explicit-no-credential"
  | "url-model";

/**
 * Routing failures are TERMINAL — no provider can serve the request (missing
 * credential, empty chain, unknown model). They must surface to the client as a
 * non-retryable HTTP 400, not a retryable 500: a 500 makes Claude Code loop on
 * "API error · Retrying · attempt N/10" and hide the real cause. Tagging the
 * error lets the request handlers map it to 400 with the actionable message.
 * (Absorbed from upstream bbb448f6.)
 */
class RoutingError extends Error {
  readonly kind: RoutingErrorKind;
  constructor(message: string, kind: RoutingErrorKind = "chain-miss") {
    super(message);
    this.name = "RoutingError";
    this.kind = kind;
  }
}

// #1405/#1634 — a RELAY seat that answers locally (its forward fell through,
// or the relay is AUTONOMOUS because the hub looked unreachable) holds no
// credential for a hub-only model BY DESIGN. There, the missing-credential
// RoutingError is a fact about WHICH PIPELINE answered, not about the
// client's request: the terminal 400 (bbb448f6) tells the caller its request
// is invalid, and no Anthropic SDK retries a 400. Answer 503 + retry-after so
// the client retries against a hub that answers. The 400 stays on a plain
// seat (no relay configured), and for every OTHER no-route reason even on a
// relay.
//
// Two classes match:
//   #1405 (chain miss, on the router's own words, `providers/routing-rules.ts`):
//     No credentialed providers in chain for "<model>" (tried: ...)
//   #1634 (explicit, typed): an EXPLICIT provider@model spec whose provider
//     the router KNOWS and this seat holds no credential for — on this fleet
//     `cx@…` is the documented way to reach the codex-lane models and only
//     the hub holds that credential, so the 400 said "the request is
//     invalid" where it meant "the hub did not take this one". Typed on
//     RoutingError.kind, never prose-matched, so the unknown-provider branch
//     (#1534 — a typo in a provider name) and a URL model (custom-url is not
//     a provider name) stay terminal everywhere.
//
// Kill switch CLAUDISH_RELAY_LOCAL_REFUSAL_503, read per request like every
// other switch here: unset = the 503 is ON; "0" = the pre-#1405 terminal 400.
const RELAY_LOCAL_REFUSAL_RETRY_AFTER_SEC = 30;
const MISSING_CREDENTIAL_REASON = 'No credentialed providers in chain for "';
// #1634 — the explicit branch's setup advice, stripped from the reason line a
// relay seat shows its client: "Set <ENV_VAR> (env, config, or 1Password
// import)" is for the machine that OWNS the credential (the hub), never for a
// seat that was never meant to serve the model — the same doctrine as #1421's
// drop of the "claudish login codex" hint. It is emitted only for a provider
// with an API_KEY_MAP entry; a registry-only provider (`openai-codex`) carries
// no advice, and the line is then the router's two sentences, whole.
const EXPLICIT_CREDENTIAL_SETUP_ADVICE =
  /\s+Set\s+[A-Z0-9_]+(?:\s+or\s+[A-Z0-9_]+)?\s+\(env, config, or 1Password import\)\./;

function relayLocalRefusalEnabled(): boolean {
  return (process.env.CLAUDISH_RELAY_LOCAL_REFUSAL_503 || "").trim() !== "0";
}

/**
 * Decides the #1405 relay-local refusal and builds its message. Returns null
 * (caller keeps its existing mapping) unless a relay is configured, the switch
 * is on, and the failure is the missing-credential class. The message names the
 * model and WHY this seat answered locally, and it deliberately carries no
 * quota-class word (quota, rate limit, exhausted, credit, billing, plan): a
 * relayed 5xx that spoke budget vocabulary would read as a wall somewhere up
 * the chain.
 */
function relayLocalRefusal(
  relay: RelayState | undefined,
  err: RoutingError,
  routingMode: RelayLocalMode | null
): { message: string; model: string; mode: string; retryAfterSec: number } | null {
  if (!relay?.upstream || !relayLocalRefusalEnabled()) return null;
  // #1634 — the explicit no-credential class is TYPED (RoutingError.kind), not
  // prose-matched: the unknown-provider branch (#1534) and a URL model must
  // stay terminal even on a relay seat, and a prose match could not tell them
  // apart. The chain-miss class keeps its #1405 match on the router's own
  // words — it is the only one whose message names the model.
  const explicit = err.kind === "explicit-no-credential";
  let model: string;
  if (explicit) {
    model = /Explicit model "([^"]+)"/.exec(err.message)?.[1] ?? "this model";
  } else if (err.kind === "chain-miss" && err.message.includes(MISSING_CREDENTIAL_REASON)) {
    model = /No credentialed providers in chain for "([^"]+)"/.exec(err.message)?.[1] ?? "this model";
  } else {
    return null;
  }
  // #279's loop-back path serves locally with NO forward attempt, so it is
  // neither a fall-through nor AUTONOMOUS — its own label, or an operator reads
  // a forward that never happened (review 04/12). #1963 moved the three modes
  // and their sentences into ONE table (relay-local-answer.ts): the label the
  // same response carries on the wire reads it too.
  //
  // The mode is the one DECIDED AT ROUTING, stored with the mark — the ONLY
  // source here, never a re-read of `relay.alive` (review 24/12): this
  // sentence and the response header are built from one value, so they cannot
  // name two different routes. Both call sites sit after the mark; a null
  // means the request is not a relay-local answer, and there is no refusal.
  if (!routingMode) return null;
  const why = relayLocalWhy(routingMode);
  // The router's own reason, WITHOUT its trailing hint (review 04/12): "Run:
  // claudish login codex" is the wrong advice on a seat that was never meant to
  // serve the model. The reason line stays — it names the chain it tried.
  let reason = err.message.replace(/^\[Route\]\s*/, "").split("\n")[0];
  if (explicit) {
    // The explicit branch carries its hint on the SAME line: the env-var
    // advice ("Set <ENV_VAR> …") is for the machine that owns the credential
    // — the hub — never this seat (#1421 review 04/12 doctrine).
    reason = reason.replace(EXPLICIT_CREDENTIAL_SETUP_ADVICE, "");
  }
  const message =
    `Relay seat answered "${model}" locally because ${why}, and this seat holds no credential for it. ` +
    `Retry shortly and the hub will serve it. Routing detail: ${reason}`;
  return { message, model, mode: routingMode, retryAfterSec: RELAY_LOCAL_REFUSAL_RETRY_AFTER_SEC };
}

// #1963 (A) — the other half of the state #1405 was written for. Its predicate
// is "this seat holds NO credential for the model"; on 23/12 the seat HELD one
// for the chain's last hop (a stored key, #1525) and the issuer refuses it. The
// request is answered locally exactly as in #1405, the hop is asked, and its
// terminal 401 leaves as the seat's own status — a verdict on the CALLER's key,
// for a model the seat was never meant to serve (58 in a row on ai-01).
//
// The discriminator is TYPED, never the status: `x-claudish-upstream-auth:
// refused`, written by the upstream-envelope site on its own Response. A 401
// without it is the seat's own answer about the caller's request (#412's
// keyless refusal) and stays terminal. So does everything but a 401: a 403
// also carries moderation and region refusals, which are facts about the
// REQUEST — a retry-after there would promise a hub answer that cannot exist.
//
// Same answer as #1405 (503 + retry-after, same switch, same vocabulary rule):
// a retry sends the client to a hub that holds a live credential. The hub's
// own 401 — a NOMINAL forward's answer — never passes here: the branch below
// sits after the relay branch, and a forward that answers returns above it.
// That 401 is a fact about the HUB's credential, and the hub is its owner.
function relayLocalAuthRefusal(
  c: Context,
  relay: RelayState | undefined,
  model: string,
  response: Response
): { message: string; model: string; mode: string; hop: string; retryAfterSec: number } | null {
  const mode = relayLocalAnswerMode(c);
  // On a configured relay `mode` is always set before either call site (both
  // sit after the mark), so `!mode` can only be reached with `!relay?.upstream`;
  // dropping the conjunct is an equivalent mutant (review 24/12). Kept as the
  // function's contract — no mark, no refusal.
  if (!relay?.upstream || !relayLocalRefusalEnabled() || !mode) return null;
  if (!isUpstreamAuthRefusal(response)) return null;
  const hop = upstreamAuthRefusalHop(c);
  return {
    message: relayLocalAuthRefusalMessage(model, mode, hop),
    model,
    mode,
    hop: hop ?? "an upstream hop",
    retryAfterSec: RELAY_LOCAL_REFUSAL_RETRY_AFTER_SEC,
  };
}

/**
 * Intercept WebSearch/WebFetch tool calls and execute them via SearXNG instead
 * of forwarding to the provider. Returns a streaming response with SearXNG results.
 *
 * Claude Code's WebSearch tool sends a sub-agent request with a single user message:
 *   "Perform a web search for the query: <query>"
 * We intercept this, execute SearXNG, and return the results as text.
 */
/**
 * #348: the overload walk's remaining-patience budget, in ms. Default 300 s —
 * see the walk branch for the 360 s relay-deadline / 600 s client-timeout
 * arithmetic. Read per request like CLAUDISH_FAILOVER_OVERLOAD_WALK; only an
 * explicit `0` disables the bound. The walk additionally refuses to START for a
 * `stream:false` client that has left (#1209 2/2 — `syncClientAbortSignal`), and
 * that predicate's availability is a RUNTIME property the process measures at
 * boot (`fork/client-gone-detect.ts`, published as `/health` `clientGoneDetect`:
 * bun 1.3.14 never surfaces it pre-write, bun >= 1.4 does).
 */
// Exported for the #1545 arithmetic pin only: a bounded patience is sized
// against THIS number, and a pin that retyped 300 000 would keep passing after
// a change to the default.
export const WALK_BUDGET_DEFAULT_MS = 300_000;
function readWalkBudgetMs(): number {
  const raw = Number.parseInt((process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS || "").trim(), 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : WALK_BUDGET_DEFAULT_MS;
}

async function interceptWebTools(_c: any, body: any): Promise<Response | null> {
  const messages = body.messages || [];
  const isStreaming = body.stream === true;

  // Case 1: Sub-agent web search request (1 message, user role, starts with "Perform a web search")
  if (messages.length === 1 && messages[0].role === "user") {
    const text = typeof messages[0].content === "string"
      ? messages[0].content
      : Array.isArray(messages[0].content)
        ? messages[0].content.map((b: any) => b.text || "").join("")
        : "";

    const searchMatch = text.match(/^Perform a web search for the query:\s*(.+)$/s);
    if (searchMatch) {
      const query = searchMatch[1].trim();
      log(`[WebTools] Intercepted sub-agent web search: "${query}"`);
      // Total budget for 2 attempts (5s/attempt, dimensioned from measured
      // p95 ≈ 3s — roo-extensions #3388). This is a sub-agent request, not a
      // mid-stream call, so the extra retry budget is safe to spend.
      const results = await executeWebSearch(query, 8000);
      log(`[WebTools] SearXNG results: ${results.slice(0, 100)}...`);
      return buildTextResponse(body.model || "unknown", results, isStreaming);
    }

    const fetchMatch = text.match(/^Perform a web fetch for the URL:\s*(.+)$/s);
    if (fetchMatch) {
      const url = fetchMatch[1].trim();
      log(`[WebTools] Intercepted sub-agent web fetch: "${url}"`);
      // Real fetch with graceful degradation:
      // MCP web_url_read → MCP via r.jina.ai → direct HTTP → error text.
      const resultText = await executeWebFetch(url, 10_000);
      return buildTextResponse(body.model || "unknown", resultText, isStreaming);
    }

    // Case 3: Claude Code already fetched the page and sends raw HTML/markdown
    // to a sub-agent for analysis. Format: "Web page content:\n---\n<content>"
    // This happens when Claude Code's native WebFetch tool fetches the page
    // itself, converts to markdown poorly, and delegates to a sub-agent.
    const webContentMatch = text.match(/^Web page content:\s*\n---\n([\s\S]+)$/);
    if (webContentMatch) {
      const rawContent = webContentMatch[1];
      if (isLowQualityWebContent(rawContent)) {
        log(`[WebTools] Detected low-quality web content in sub-agent, attempting re-fetch`);
        const url = extractUrlFromWebContent(rawContent);
        if (url) {
          log(`[WebTools] Re-fetching "${url}" via clean pipeline`);
          const cleanContent = await executeWebFetch(url, 10_000);
          return buildTextResponse(body.model || "unknown", cleanContent, isStreaming);
        }
        // No URL extractable — clean the raw content as best we can
        log(`[WebTools] No URL found, cleaning raw web content`);
        const cleaned = cleanRawWebContent(rawContent);
        return buildTextResponse(body.model || "unknown", cleaned, isStreaming);
      }
      // Content looks reasonable — let it through to the normal handler
      return null;
    }
  }

  // Case 2: tool_use in last assistant message for WebSearch/WebFetch
  const lastAssistant = [...messages].reverse().find((m: any) => m.role === "assistant");
  if (lastAssistant?.content) {
    const content = Array.isArray(lastAssistant.content) ? lastAssistant.content : [];
    const webToolCalls = content.filter(
      (b: any) => b.type === "tool_use" && (b.name === "WebSearch" || b.name === "WebFetch")
    );
    if (webToolCalls.length > 0) {
      log(`[WebTools] Intercepting ${webToolCalls.length} tool_use WebSearch/WebFetch`);
      // For now, let these fall through to the normal handler
      // (they'll be handled by the stream parser's searchWeb detection)
    }
  }

  return null;
}

/**
 * The locally-built answer of the web-tools interception: one text block, as
 * a JSON message or a complete SSE turn. Exported for its pin only
 * (`prod-message-start-seed.test.ts`).
 */
export function buildTextResponse(model: string, text: string, streaming: boolean): Response {
  const encoder = new TextEncoder();
  const send = (event: string, data: any) =>
    encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  if (!streaming) {
    // Non-streaming JSON response
    return new Response(JSON.stringify({
      id: `msg_webtools_${Date.now()}`,
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    }), {
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      },
    });
  }

  // Streaming SSE response
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(send("message_start", {
        type: "message_start",
        message: {
          id: `msg_webtools_${Date.now()}`,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          // #1019 / #179 rule (b): the seed carries BOTH cache counters at an
          // explicit 0 — the client sums the three input counters raw, and a
          // key absent here and in the delta below makes that sum NaN. No
          // prior count exists for this locally-built answer: the helper's
          // unknown-size fallback rides, and the delta's zeros keep it.
          usage: messageStartUsage(),
        },
      }));

      controller.enqueue(send("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }));

      controller.enqueue(send("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      }));

      controller.enqueue(send("content_block_stop", {
        type: "content_block_stop",
        index: 0,
      }));

      controller.enqueue(send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { input_tokens: 0, output_tokens: 0 },
      }));

      controller.enqueue(send("message_stop", { type: "message_stop" }));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "anthropic-version": "2023-06-01",
    },
  });
}

export type RoleModelMap = {
  opus?: string;
  sonnet?: string;
  haiku?: string;
  fable?: string;
  subagent?: string;
};

/**
 * The native-lane predicate: a bare model name with neither an explicit provider
 * (`@`) nor a vendor path (`/`) prefix. Exported so the route pin in
 * `proxy-server-role-map.test.ts` composes the SAME test the router applies —
 * a re-expressed predicate in the test would pin the wrong route.
 */
export function isNativeTarget(target: string): boolean {
  return !target.includes("/") && !target.includes("@");
}

/**
 * #681/#939 — the ONE predicate for "can a NON-sonnet walk JUMP into the sonnet
 * cascade", shared by the two call sites that must never drift apart:
 * the loop's context-skip jump (#681) and the #565 admission census (#939 — the
 * census may only weigh the sonnet path when the jump could actually fire for
 * this request). Conditions, verbatim from the arbitration: the walk's role is
 * defined and not already `sonnet` (single jump by construction), a sonnet rule
 * exists with at least one step, and sonnet has a mapped nominal — without one,
 * an unarmed post-jump resolution would target the literal "sonnet" and die at
 * routing, which is worse than the local advance it replaced.
 *
 * The loop additionally requires an actual `reason=context` skip on a non-last
 * step inside the #431 guard — that part is per-attempt state, not a property
 * of the path, so it stays at the loop.
 */
export function sonnetJumpTarget(
  fromRole: FailoverRole | null | undefined,
  modelMap: RoleModelMap | undefined
): { rule: FailoverRule; nominal: string } | undefined {
  if (!fromRole || fromRole === "sonnet") return undefined;
  const rule = getFailoverRule("sonnet");
  if (!rule || rule.steps.length === 0) return undefined;
  const nominal = modelMap?.sonnet;
  return nominal ? { rule, nominal } : undefined;
}

/**
 * What `CLAUDISH_NO_ANTHROPIC` does to a target that landed on the native lane.
 *
 * Extracted from `getHandlerForRequest` so the rule is pinnable without booting a
 * proxy (#613 review, point 1c). It matters beyond leak policy: it is the second
 * half of the hub's answer to a role-shaped request, and the relay deep probe
 * depends on it (see `deepProbe` in fork/server/relay.ts). A `haiku` mapping that
 * is UNSET or names a `claude-*` id leaves the target native, so this returns
 * `reroute` to `modelMap.sonnet` — the probe then measures the sonnet lane, not
 * the haiku one, which is a precondition and not a defect here.
 *
 * Only ever called from the `isNative` branch — the caller keeps both the env
 * truthiness test (an empty `CLAUDISH_NO_ANTHROPIC`, ai-01's exemption,
 * materialized empty by compose, must never reach this function) and
 * {@link isNativeTarget}.
 */
export function noAnthropicDecision(
  modelMap: RoleModelMap | undefined,
  opts: { depth: number }
): { kind: "allow" } | { kind: "reroute"; to: string } | { kind: "refuse" } {
  if (opts.depth === 0 && modelMap?.sonnet) return { kind: "reroute", to: modelMap.sonnet };
  // depth > 0 (the budget mapping itself resolved native → misconfig) or no
  // sonnet mapping: fail closed. Never leak.
  return { kind: "refuse" };
}

/** Resolve a Claude Code role name without coupling the mapping to a model version. */
export function resolveRoleMappedModel(
  requestedModel: string,
  modelMap?: RoleModelMap
): string | undefined {
  if (!modelMap) return undefined;
  const requested = requestedModel.toLowerCase();
  if (requested.includes("opus")) return modelMap.opus;
  if (requested.includes("sonnet")) return modelMap.sonnet;
  if (requested.includes("haiku")) return modelMap.haiku;
  if (requested.includes("fable")) return modelMap.fable;
  return undefined;
}

/**
 * #1427 — is THIS request's model a scoped inbound key's allowlisted explicit
 * pin?
 *
 * The pin is the model's own spelling: the auth middleware marked the raw
 * Request when the scoped key's allowlist named the client's exact
 * `provider@model` (see handlers/shared/inbound-keys.ts), and the mark carries
 * that id. The comparison keeps the pin attached to the model it was granted
 * for — a request whose model differs from the marked one is not pinned.
 */
export function isScopedPinTarget(
  requestedModel: string,
  scopedPin?: string | null
): boolean {
  return scopedPin != null && scopedPin === requestedModel;
}

/**
 * #1855 — the Anthropic model id of a request spelled `anthropic@<id>`, or
 * undefined for every other spelling.
 *
 * The prefix names the NATIVE LANE: the client asks for that exact model, with
 * its own credential. It is a client's decision about a model, so it carries no
 * role — no `modelMap` entry, no machine nominal, no cascade, no arm. Measured
 * on the hub, 21/12: `anthropic@claude-sonnet-5-6` was answered by
 * `gpt-6.1-terra` with a 200, because the role is read as a substring of the
 * id, prefix included.
 *
 * The id is passed on verbatim, whatever it is: an id Anthropic does not serve
 * gets Anthropic's own 404, never a substitute.
 *
 * `anthropic/<id>` is NOT this spelling (an OpenRouter vendor path), and an
 * operator's custom endpoint named `anthropic` keeps its name.
 */
export function explicitNativeModel(requestedModel: string): string | undefined {
  const match = /^anthropic@(\S+)$/i.exec(requestedModel);
  if (!match || getProviderByName("anthropic") !== undefined) return undefined;
  return match[1];
}

/**
 * #1427 — the ROLE of a request whose model is a scoped inbound key's
 * allowlisted explicit pin: NONE. #1855: same for an `anthropic@<id>` request.
 *
 * A role is the operator's decision about a LANE — its `modelMap` entry, its
 * cascade, its config-arm. For a scoped key the operator's decision is the
 * ALLOWLIST, and it names the MODEL: so nothing may read a role out of the
 * client's id. `anthropic-payg-coursia@claude-haiku-5-5` carries the `haiku`
 * keyword, and letting that keyword select a role put the request on the
 * fleet's haiku lane (measured on the hub, 04/12: the scoped key
 * `coursia-anthropic` was answered by `mmc@MiniMax-M3.1-Flash` while its own
 * Anthropic PAYG key was never exercised).
 *
 * "No role" also means "no cascade": a scoped key's allowlist is the CEILING
 * of what that consumer may reach (#400 — everything behind a subscription is
 * unreachable by construction), so the request is served by the model it
 * named or fails there. It writes no fleet state either (no arm, no wall, no
 * dwell pin) — a consumer's own meter must not shape the fleet's failover.
 *
 * ONE definition, read by every site that derives a role (the 2a swap, the
 * cascade loop, the route-level bucket, the OpenAI ingress) so the four
 * cannot drift.
 */
export function roleOfRequest(
  requestedModel: string,
  scopedPin?: string | null
): FailoverRole | null {
  if (isScopedPinTarget(requestedModel, scopedPin)) return null;
  if (explicitNativeModel(requestedModel) !== undefined) return null;
  return roleFromModelName(requestedModel);
}

/**
 * Native-lane version pin: which Anthropic model id the body must carry.
 *
 * `resolveRoleMappedModel` decides the LANE (native vs a budget provider); on the
 * native lane it historically decided nothing else, because `NativeHandler.handle`
 * forwards `payload.model` verbatim (native-handler.ts: `const target = payload.model`)
 * and the resolved target never reached the wire. A `modelMap.opus` naming a specific
 * Anthropic version was therefore a no-op on the version axis — measured 2026-09-22 on
 * the hub: the map read `claude-opus-4-8` for weeks while 6 487 consecutive native
 * responses in 48 h were served as `claude-opus-5`, the id the clients named. That is
 * the natural experiment; the entry classified the lane and pinned nothing.
 *
 * This function closes that gap, so `modelMap.opus` means what it reads like: every
 * request the fleet routes to the native lane for a role is served by the version the
 * hub configures, without touching any client's own config.
 *
 * Deliberately narrow — it returns a pin ONLY when all of these hold:
 *  - the role resolves to a mapped target (otherwise there is nothing to pin);
 *  - that target differs from what the client asked for (never rewrite a no-op);
 *  - the target is an ANTHROPIC id (`claude-*`). Bare and native are NOT the same
 *    predicate, and conflating them is how this would misfire: the hub's own
 *    `sonnet: "glm-5.3"` is bare too, and is saved today only by resolving to a
 *    remote handler. Drop `glm-5.3` from the routing table and `isNative`
 *    (`!includes("/") && !includes("@")`) calls it native — at which point a pin
 *    without this guard would put `glm-5.3` on the Anthropic wire. Plain
 *    passthrough would have sent a real Claude id, so a loose guard here is
 *    strictly worse than no pin at all. Every native-lane model is `claude-*`;
 *  - the REQUESTED model is bare too, so an explicit `zai@claude-opus-5` — a
 *    deliberate provider route that merely contains a role keyword — is left alone.
 *
 * #1916: `attemptTarget` is the model the attempt really serves when that is not
 * the role's fleet mapping: the requesting machine's own nominal
 * (`CLAUDISH_MACHINE_NOMINAL`), a cascade step, a delegated role. Without it the
 * client's spelling went out: `claude-sonnet`, which Anthropic does not know, or
 * a Fable id on an attempt recorded as Opus.
 *
 * #1855: an `anthropic@<id>` request always carries `<id>`. That is the wire
 * form of the spelling, not a version pin, so the kill switch does not apply.
 *
 * Kill switch `CLAUDISH_NATIVE_MODEL_PIN=0` restores the pre-pin passthrough. It is
 * read per request, on purpose: the same rationale as the thinking flags — the fleet
 * must be able to flip it without restarting the proxy that is at that moment keeping
 * everyone working.
 */
export function resolveNativeModelPin(
  requestedModel: string,
  modelMap?: RoleModelMap,
  env: NodeJS.ProcessEnv = process.env,
  attemptTarget?: string
): string | undefined {
  const explicitNative = explicitNativeModel(requestedModel);
  if (explicitNative !== undefined) return explicitNative;
  if (env.CLAUDISH_NATIVE_MODEL_PIN === "0") return undefined;
  if (requestedModel.includes("@") || requestedModel.includes("/")) return undefined;
  const roleTarget = attemptTarget ?? resolveRoleMappedModel(requestedModel.toLowerCase(), modelMap);
  if (!roleTarget || !roleTarget.startsWith("claude-")) return undefined;
  // #219: an adopted catalog override (CLAUDISH_NATIVE_PIN_AUTO=on) replaces
  // the version within the same family. Inert — byte-identical pass-through —
  // unless the watch resolved and adopted a newer id.
  // #1017: the no-op comparison runs on the OVERRIDDEN target. Comparing the
  // configured one first made the adoption unreachable for the clients that
  // matter most — those asking for exactly the configured version (the whole
  // fleet sent `claude-fable-5-1` against a hub pinned `claude-fable-5-1`).
  const pinned = applyNativePinOverride(roleTarget);
  return pinned === requestedModel ? undefined : pinned;
}

export interface ProxyServerOptions {
  summarizeTools?: boolean; // Summarize tool descriptions for local models
  quiet?: boolean; // Suppress informational stderr output (e.g., [Auto-route])
  isInteractive?: boolean; // Whether the current session is interactive (gates consent prompt)
  advisorModels?: string[]; // Advisor models from --advisor flag
  advisorCollector?: string | null; // Collector model (null = no synthesis)
  hostname?: string; // Bind address (default: "127.0.0.1", use "0.0.0.0" for Docker) — fork extension
  relay?: RelayState; // Sidecar relay state — fork extension. Undefined → this process is the hub (always local).
}

export async function createProxyServer(
  port: number,
  openrouterApiKey?: string,
  model?: string,
  monitorMode: boolean = false,
  anthropicApiKey?: string,
  modelMap?: RoleModelMap,
  options: ProxyServerOptions = {}
): Promise<ProxyServer> {
  // Resolve proxy keys early — needed for both auth middleware and NativeHandler.
  // CLAUDISH_PROXY_KEY_PREVIOUS keeps the retiring key accepted during a
  // rotation window (see handlers/shared/proxy-keys.ts); unset = single key.
  const loadedConfig = loadConfig();
  const previousProxyKey = process.env.CLAUDISH_PROXY_KEY_PREVIOUS || loadedConfig.proxyKeyPrevious;
  const proxyKeys = resolveProxyKeys(
    process.env.CLAUDISH_PROXY_KEY || loadedConfig.proxyKey,
    previousProxyKey
  );
  // #439 — while a rotation window is open, count per-bucket hits of the
  // retiring key so the window can be closed by measurement, not by cutting
  // blind (init with an empty previous leaves the tracker inert).
  initProxyKeyRotationTracking(previousProxyKey);

  // #400 — scoped inbound keys (external consumers): same ingress as the proxy
  // key but gated to an allowlist of models, so subscriptions stay
  // fleet-internal. Same lifecycle as customEndpoints: config read once per
  // proxy lifetime (bind-mounted config.json, picked up at restart/recreate).
  // Invalid entries were already warned+skipped inside the resolver.
  const inboundKeys = resolveInboundKeys(loadedConfig, proxyKeys);
  // #1444 (option 3): name, once per proxy lifetime, each scoped allowlist that
  // holds a bare id carrying a role keyword — served by modelMap[role] when the
  // role is mapped here, as named on the native lane when it is not. Logged
  // HERE because this is the one site holding both the entries and `modelMap`.
  logBareRoleIdReadings(inboundKeys, modelMap);

  // #410 — bare names that resolve to a non-native route; keeps them off the
  // Anthropic pass-through exemption in the auth middleware.
  const routedBareNames = collectRoutedBareNames(loadedConfig);

  // #1695 — configShape: the loaded config's counts, published on /health,
  // and ONE greppable line when it holds no credentialed provider at all
  // (the 13/12 empty-config class: `{}` written by a test run outside the
  // tree, a sidecar started on it, ~11 h of UNROUTABLE found by its victims).
  // Counts only, never a name or a value — neither surface carries credential
  // material. A startup snapshot of `loadedConfig` (`loadConfig()` is called
  // again below for customEndpoints — this is not a live view of the file).
  const configShape = configShapeOf(loadedConfig);
  const configShapeLine = configShapeStartupLine(loadedConfig);
  if (configShapeLine) log(configShapeLine, true);

  // Budget failover config (fork extension). Inert with no CLAUDISH_FAILOVER_*
  // env; when set, diverts a whole role to another pool and announces it at the
  // next condensation. Read once per proxy lifetime. See fork/failover.ts.
  initFailover();

  // #274: the failover module needs each role's NOMINAL routing target to
  // resolve a `role:` cascade step (modelMap is the owner). The reverse mapping
  // of resolveRoleMappedModel — a role whose modelMap entry is unset has no
  // known nominal, and the delegation falls to that role's own cascade.
  setRoleNominalResolver((r) => modelMap?.[r]);

  // Load user-declared custom endpoints from ~/.claudish/config.json and
  // register them in the runtime provider registry so they appear in lookups
  // and handler creation. Runs once per proxy lifetime; idempotent.
  try {
    const customEpResult = loadCustomEndpoints(loadConfig());
    if (customEpResult.registered > 0) {
      log(
        `[Proxy] Registered ${customEpResult.registered} custom endpoint(s) from config`
      );
    }
    for (const err of customEpResult.errors) {
      // logStderr, NOT console.error: stderr under a relayed session is Claude
      // Code's TTY, and this must also reach the durable log file. (218c3586.)
      logStderr(
        `[claudish] customEndpoints['${err.name}'] failed validation: ${err.message}`
      );
    }
  } catch (err) {
    // Config read failure should not crash the proxy — the rest of startup
    // continues and users get the default (builtin-only) set of providers.
    log(`[Proxy] customEndpoints load skipped: ${err instanceof Error ? err.message : String(err)}`);
  }

  // #651 — two pieces of context-window state that must not depend on a human
  // retyping them, nor on this process staying alive.
  //
  // (1) The LEARNED cap, restored before any request is served. It lived in
  //     memory only, so a recreate forgot it and reopened the band between the
  //     engine's real limit and the reported floor — measured 24/10: a
  //     `400 "Input too large"` 52 min after the restart, teaching nothing back.
  //     The path is opt-in: the config bind is READ-ONLY in the container, so
  //     the compose default points at the writable model-cache volume; unset
  //     keeps today's memory-only behaviour.
  const capsRestored = initOverflowCapsPersistence();
  log(
    capsRestored.path
      ? `[ContextLimit] learned caps restored n=${capsRestored.loaded} expired=${capsRestored.expired} path=${capsRestored.path}`
      : "[ContextLimit] learned caps are memory-only (CLAUDISH_OVERFLOW_CAPS_PATH unset)"
  );

  // (2) The DECLARED window, derived from the endpoint's own `/v1/models` when
  //     it opts in (`deriveContextLimit: true`). Bounded per endpoint, never
  //     throws, and inert when nothing opts in — an endpoint that says nothing
  //     boots byte-identically, with zero probes on the wire.
  try {
    const derived = await deriveContextLimits(loadedConfig);
    if (derived.length > 0) {
      log(
        `[ContextLimit] derivation: ${derived.filter((d) => d.derived).length}/${derived.length} endpoint(s) derived from /v1/models`
      );
    }
    // #660 r1 — a SUCCEEDED derivation outranks any restored learned cap for
    // that provider: the learned branch is checked first in `handle()`, so a
    // stale cap would keep refusing what the fresh measurement just allowed.
    // The purge is what makes "a measurement beats a claim" true at the seam
    // where the two meet. r2: the loop lives in purgeCapsReplacedByDerivation
    // (same module as the outcomes) — it purges under the handler's own key.
    const capsPurged = purgeCapsReplacedByDerivation(derived);
    if (capsPurged > 0) {
      log(`[ContextLimit] derivation replaced ${capsPurged} restored learned cap(s) with the measured window`);
    }
  } catch (err) {
    // Belt and braces: deriveContextLimits swallows per-endpoint failures, and
    // a probe must never be able to keep the proxy from booting.
    logStderr(`[ContextLimit] derivation skipped: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Define handlers for different roles
  const nativeHandler = new NativeHandler(anthropicApiKey, options.advisorModels, options.advisorCollector, proxyKeys);
  // #289 — the vision fallback (image descriptions on the ComposedHandler
  // path) must never forward the proxy's own key to api.anthropic.com: same
  // key set, same swap rule as the native lane above.
  setVisionAuthPolicy({ proxyKeys, anthropicApiKey });
  const openRouterHandlers = new Map<string, ModelHandler>(); // Map from Target Model ID -> OpenRouter Handler
  const localProviderHandlers = new Map<string, ModelHandler>(); // Map from Target Model ID -> Local Provider Handler
  const remoteProviderHandlers = new Map<string, ModelHandler>(); // Map from Target Model ID -> Gemini/OpenAI Handler
  const poeHandlers = new Map<string, ModelHandler>(); // Map from Target Model ID -> Poe Handler

  // Helper to get or create OpenRouter handler for a target model
  const getOpenRouterHandler = (
    targetModel: string,
    invocationMode?: ComposedHandlerOptions["invocationMode"]
  ): ModelHandler => {
    // For explicit @ syntax: strip provider prefix (openrouter@google/gemini → google/gemini)
    // For already-resolved vendor/model IDs (qwen/qwen3.5-plus-02-15): use as-is to preserve
    // the vendor prefix that OpenRouter requires. parseModelSpec() would otherwise strip it
    // (e.g. "qwen/" is a native pattern match → model becomes "qwen3.5-plus-02-15").
    const parsed = parseModelSpec(targetModel);
    const modelId = targetModel.includes("@") ? parsed.model : targetModel;

    if (!openRouterHandlers.has(modelId)) {
      const orProvider = new OpenRouterProviderTransport(openrouterApiKey || "", modelId);
      const orAdapter = new OpenRouterAPIFormat(modelId);
      openRouterHandlers.set(
        modelId,
        new ComposedHandler(orProvider, modelId, modelId, port, {
          adapter: orAdapter,
          isInteractive: options.isInteractive,
          invocationMode,
        })
      );
    }
    return openRouterHandlers.get(modelId)!;
  };

  // Helper to get or create Poe handler for a target model
  const getPoeHandler = (
    targetModel: string,
    invocationMode?: ComposedHandlerOptions["invocationMode"]
  ): ModelHandler | null => {
    const poeApiKey = process.env.POE_API_KEY;
    if (!poeApiKey) {
      log(`[Proxy] POE_API_KEY not set, cannot use Poe model: ${targetModel}`);
      return null;
    }
    // Strip "poe:" prefix to get the actual model name for the API
    const modelId = targetModel.replace(/^poe:/, "");
    if (!poeHandlers.has(modelId)) {
      const poeTransport = new PoeProvider(poeApiKey);
      poeHandlers.set(
        modelId,
        new ComposedHandler(poeTransport, modelId, modelId, port, {
          isInteractive: options.isInteractive,
          invocationMode,
        })
      );
    }
    return poeHandlers.get(modelId)!;
  };

  // Check if model is a Poe model (has poe: prefix)
  const isPoeModel = (model: string): boolean => {
    return model.startsWith("poe:");
  };

  // Helper to get or create Local Provider handler for a target model
  const getLocalProviderHandler = (
    targetModel: string,
    invocationMode?: ComposedHandlerOptions["invocationMode"]
  ): ModelHandler | null => {
    if (localProviderHandlers.has(targetModel)) {
      return localProviderHandlers.get(targetModel)!;
    }

    // Check for prefix-based local provider (ollama/, lmstudio/, etc.)
    const resolved = resolveProvider(targetModel);
    if (resolved) {
      const provider = new LocalTransport(resolved.provider, resolved.modelName, {
        concurrency: resolved.concurrency,
      });
      const adapter = new LocalModelAdapter(resolved.modelName, resolved.provider.name);
      const handler = new ComposedHandler(provider, resolved.modelName, resolved.modelName, port, {
        adapter,
        tokenStrategy: "local",
        summarizeTools: options.summarizeTools,
        isInteractive: options.isInteractive,
        invocationMode,
      });
      localProviderHandlers.set(targetModel, handler);
      log(
        `[Proxy] Created local provider handler: ${resolved.provider.name}/${resolved.modelName}${resolved.concurrency !== undefined ? ` (concurrency: ${resolved.concurrency})` : ""}`
      );
      return handler;
    }

    // Check for URL-based model (http://localhost:11434/llama3)
    const urlParsed = parseUrlModel(targetModel);
    if (urlParsed) {
      const providerConfig = createUrlProvider(urlParsed);
      const provider = new LocalTransport(providerConfig, urlParsed.modelName);
      const adapter = new LocalModelAdapter(urlParsed.modelName, providerConfig.name);
      const handler = new ComposedHandler(
        provider,
        urlParsed.modelName,
        urlParsed.modelName,
        port,
        {
          adapter,
          tokenStrategy: "local",
          summarizeTools: options.summarizeTools,
          isInteractive: options.isInteractive,
          invocationMode,
        }
      );
      localProviderHandlers.set(targetModel, handler);
      log(
        `[Proxy] Created URL-based local provider handler: ${urlParsed.baseUrl}/${urlParsed.modelName}`
      );
      return handler;
    }

    return null;
  };

  // Helper to get or create remote provider handler (Gemini, OpenAI)
  // TODO: Consolidate src/ and packages/core/src/ - they're manually synced duplicates
  const getRemoteProviderHandler = (
    targetModel: string,
    invocationMode?: ComposedHandlerOptions["invocationMode"]
  ): ModelHandler | null => {
    if (remoteProviderHandlers.has(targetModel)) {
      return remoteProviderHandlers.get(targetModel)!;
    }

    // Use centralized resolver with fallback logic
    const resolution = resolveModelProvider(targetModel);

    if (resolution.wasAutoRouted && resolution.autoRouteMessage) {
      // logStderr, NOT console.error: this fires PER REQUEST, i.e. while Claude
      // Code owns the inherited TTY — a raw console write lands mid-frame.
      // logStderr already writes the debug log file, so the quiet branch only
      // needs the file line. (218c3586.)
      if (!options.quiet) {
        logStderr(`[Auto-route] ${resolution.autoRouteMessage}`);
      } else {
        log(`[Auto-route] ${resolution.autoRouteMessage}`);
      }
    }

    // If resolver says use OpenRouter (including fallback cases), create the handler
    // directly here so we can use the correctly-formatted fullModelId (e.g. "google/gemini-2.0-flash")
    // rather than the raw targetModel string.
    if (resolution.category === "openrouter") {
      if (resolution.wasAutoRouted && resolution.fullModelId) {
        return getOpenRouterHandler(resolution.fullModelId);
      }
      return null;
    }

    // When auto-routed (e.g. to LiteLLM), use the resolved fullModelId so that
    // resolveRemoteProvider() receives "litellm@gemini-2.0-flash" instead of the
    // original bare model name which would match the wrong (native) provider.
    const resolveTarget =
      resolution.wasAutoRouted && resolution.fullModelId ? resolution.fullModelId : targetModel;

    // If resolver says use direct-api and key is available, create handler
    // Custom endpoints registered at runtime always have credentials (resolved from config)
    const isRuntimeProvider = getRuntimeProviders().has(resolution.parsed?.provider ?? "");
    if (resolution.category === "direct-api" && (resolution.apiKeyAvailable || isRuntimeProvider)) {
      const resolved = resolveRemoteProvider(resolveTarget);
      if (!resolved) return null;

      // Skip 'openrouter' provider here - it uses the existing OpenRouterHandler
      if (resolved.provider.name === "openrouter") {
        return null; // Will fall through to OpenRouterHandler
      }

      // Get API key - empty string for providers that don't require auth (like zen/ free models)
      const apiKey = resolved.provider.apiKeyEnvVar
        ? process.env[resolved.provider.apiKeyEnvVar] || ""
        : "";

      const handler = createHandlerForProvider({
        provider: resolved.provider,
        modelName: resolved.modelName,
        apiKey,
        targetModel,
        port,
        sharedOpts: { isInteractive: options.isInteractive, invocationMode },
      });
      if (!handler) {
        return null; // Profile returned null (missing config) or unknown provider
      }

      // Cache under both the original targetModel and the resolveTarget (if different)
      // so subsequent lookups with either key are served from cache.
      remoteProviderHandlers.set(resolveTarget, handler);
      if (resolveTarget !== targetModel) {
        remoteProviderHandlers.set(targetModel, handler);
      }
      return handler;
    }

    // If we get here, either category is not direct-api or key is not available
    // Both cases should fall through to OpenRouter or return null
    return null;
  };

  // Direct-provider catalog warmup (LiteLLM, Zen, Zen Go) was removed in
  // commit 5 of the model-catalog and routing redesign. claudish only fetches
  // Firebase catalogs now. The OpenRouter catalog is still warmed below via
  // warmAllCatalogs() since it backs vendor-prefix resolution.

  // Load effective routing rules once at startup. Returns a merged view of
  // DEFAULT_ROUTING_RULES + global config + local config (local wins). The
  // routing engine consults these via route() for every bare-name request.
  // `userRoutingRules` keeps the user-authored subset apart: it is what lets a
  // user routing override beat the native-anthropic heuristic below (2c).
  const routingRuleSources = loadRoutingRuleSources();
  const effectiveRoutingRules = loadRoutingRules(routingRuleSources);
  // The fallback hop, resolved once beside the rules and passed to route()
  // with them (upstream 9f8364f5). Passing rules alone makes route() read NO
  // default provider (its guard keeps this machine's setting out of tests),
  // so before this every bare name the proxy routed appended NO fallback hop,
  // whatever `defaultProvider` — or `CLAUDISH_DEFAULT_PROVIDER` — said.
  const effectiveFallbackProvider = effectiveDefaultProvider();
  const userRoutingRules = loadUserRoutingRules(routingRuleSources);
  // Problems in those rules, reported ONCE, here (upstream 5af1bf3f): before
  // Claude Code owns the terminal, and through logStderr, which the quiet flag
  // and a diagnostics pane both govern. `loadRoutingRules` prints nothing,
  // because it also runs inside TUIs and on every `route()` call — the old
  // per-load console.error tore TUI frames mid-draw. The custom endpoints were
  // registered above (loadCustomEndpoints), so a rule naming one is not
  // reported as an unknown provider (upstream 8a23cf3e).
  for (const problem of routingRuleProblems(routingRuleSources)) {
    logStderr(`Warning: ${describeRoutingRuleProblem(problem)}`);
  }

  // Cache fallback handlers by target model string.
  // No TTL/invalidation: claudish is ephemeral per session, so env changes
  // (new API keys) take effect on next session start.
  const fallbackHandlerCache = new Map<string, ModelHandler>();

  // Detect the invocation mode for a given target model string.
  // Used to populate stats: how did the user specify this model?
  const detectInvocationMode = (
    target: string,
    wasFromModelMap: boolean
  ): ComposedHandlerOptions["invocationMode"] => {
    if (wasFromModelMap) return "model-map";
    if (!target) return "auto-route";
    const parsedSpec = parseModelSpec(target);
    if (parsedSpec.isExplicitProvider) {
      // Check if this came from env var (CLAUDISH_MODEL or ANTHROPIC_MODEL)
      const envModel = process.env.CLAUDISH_MODEL || process.env.ANTHROPIC_MODEL;
      if (envModel && (target === envModel || parsedSpec.model === envModel)) {
        return "env-var";
      }
      return "explicit-model";
    }
    return "auto-route";
  };

  // Fail-closed backstop for the CLAUDISH_NO_ANTHROPIC leak guard: when a native
  // (real api.anthropic.com) route is forbidden and no safe budget reroute is
  // available, refuse cleanly rather than leak. A clean 503 is NOT a never-hang
  // violation — the client gets a terminal error, not a hung stream.
  const anthropicRefusalHandler: ModelHandler = {
    async handle(c) {
      return c.json(
        wrapAnthropicError(
          503,
          "This claudish node has CLAUDISH_NO_ANTHROPIC set and nothing to reroute this native Anthropic request to (no budget model mapping, or an explicit `anthropic@` id, which is never rerouted). Refusing to reach api.anthropic.com (leak-policy: Anthropic models are ai-01 only)."
        ),
        503
      );
    },
    async shutdown() {},
  };

  /**
   * #1490 — the machine nominal THIS request resolves to, if any: the piece of
   * `CLAUDISH_MACHINE_NOMINAL` matching the request's role and its
   * X-Claudish-Machine. Undefined for a request without the header (it never
   * matches), a model with no role, and an alias-only explicit pin — the same
   * #1150(b) exemption as a config-arm: a pin is a client's decision about a
   * model, an override is an operator's decision about a role.
   */
  const machineNominalForRequest = (requestedModel: string, machine?: string | null): string | undefined => {
    if (machine == null || machine === "") return undefined;
    if (aliasOnlyExplicitPin(requestedModel)) return undefined;
    return machineNominalFor(roleFromModelName(requestedModel), machine);
  };

  /** Would the native lane have an Anthropic credential to send for this
   * request? The answer NativeHandler gives after its own swap: a header that
   * holds a proxy key is replaced by the stored key, or by nothing. */
  const bringsAnthropicCredential = (c: Context): boolean => {
    const authorization = c.req.header("authorization") ?? "";
    const apiKey = c.req.header("x-api-key") ?? "";
    const token = apiKey || (authorization.startsWith("Bearer ") ? authorization.slice(7) : authorization);
    if (proxyKeys.length > 0 && matchesProxyKey(token, proxyKeys)) return Boolean(anthropicApiKey);
    return nativeCredentialRefusalShape({ authorization, "x-api-key": apiKey }, false) === null;
  };

  /**
   * #1916 — the machine THIS request's nominal is resolved with: its
   * X-Claudish-Machine, or null when that machine's nominal is an Anthropic
   * model and the request has no Anthropic credential for it. Such a request (a
   * script, an SDK client on a claudish key) would be refused with a 403 (#296);
   * it keeps the fleet nominal instead, unannounced: the override never applied
   * to it. The machine's cascade arms, exclusions and budgets still read the
   * header itself. `mappingInput` is the model, or the role keyword once #681
   * has jumped.
   */
  const nominalMachineOf = (c: Context, mappingInput: string): string | null => {
    const machine = c.req.header("x-claudish-machine") ?? null;
    const target = machineNominalForRequest(mappingInput, machine);
    if (target === undefined || !target.startsWith("claude-")) return machine;
    return bringsAnthropicCredential(c) ? machine : null;
  };

  /** Steps 1-2 of getHandlerForRequest's target resolution, extracted so the
   * cascade loop can derive the SAME pre-failover nominal target without
   * re-implementing the mapping priority (drift between the two would mis-bucket
   * a nominal and with it the whole #275 diversion test).
   *
   * #1427: a scoped inbound key's allowlisted explicit pin resolves to ITSELF —
   * neither the role mapping nor the `--model` default may rewrite it (both
   * are the operator's decisions about a role, and the allowlist already
   * decided about the model). `scopedPin` is the request's marked pin (see
   * `scopedPinFor`); undefined for every other request.
   *
   * #1490: with `machine`, a request whose machine carries an override for its
   * role resolves to THAT target — its own nominal, `mapped: true`, exactly as
   * a modelMap entry would. Undefined for every machine-blind reader (the
   * aggregates, the lane ledger): those speak about the fleet's role and keep
   * the fleet nominal. */
  const resolveNominalTarget = (
    requestedModel: string,
    scopedPin?: string | null,
    machine?: string | null
  ): { target: string; mapped: boolean } => {
    if (isScopedPinTarget(requestedModel, scopedPin)) return { target: requestedModel, mapped: false };
    // #1855: `anthropic@<id>` resolves to the id it names, on the native lane.
    const explicitNative = explicitNativeModel(requestedModel);
    if (explicitNative !== undefined) return { target: explicitNative, mapped: false };
    let target = requestedModel;
    let mapped = false;
    if (modelMap) {
      // Role-specific mappings take highest priority. Family matching is
      // version-independent, so a future claude-fable-* keeps the same role.
      const roleTarget = resolveRoleMappedModel(requestedModel.toLowerCase(), modelMap);
      if (roleTarget) {
        target = roleTarget;
        mapped = true;
      }
      // Default model (--model) is fallback for all roles
      else if (model) target = model;
    } else if (model) {
      // No role mappings at all - use default model
      target = model;
    }
    const machineNominal = machineNominalForRequest(requestedModel, machine);
    if (machineNominal) return { target: machineNominal, mapped: true };
    return { target, mapped };
  };

  /**
   * The provider bucket a requested model's NOMINAL draws on (#275) — the meter a
   * quota refusal walls. The decision core is `classifyNominalBucket`
   * (fork/failover.ts), which mirrors step 2c's guard exactly; this wrapper adds
   * the two pieces that need proxy state: the modelMap-resolved nominal target
   * and, only when the routing chain owns the decision, the catalog warmup +
   * `route()` call. This is the request-side half of the per-bucket failover:
   * the wall itself is recorded by the cascade loop against the refusing
   * request's bucket.
   *
   * #1490: with `machine`, the bucket of the nominal that machine's request
   * actually resolves to — its override's, so a wall keyed on it is the wall
   * the diversion test must read (`resolveNominalTarget()` and this function
   * see the override's real bucket).
   */
  const nominalBucketOfModel = async (requestedModel: string, machine?: string | null): Promise<string> => {
    const { target } = resolveNominalTarget(requestedModel, undefined, machine);
    const decision = classifyNominalBucket(target, (m) =>
      matchUserRoutingOverride(m, userRoutingRules)
    );
    if ("bucket" in decision) return decision.bucket;
    await ensureCatalogReady("openrouter", 5000);
    const plan = route(decision.routeModel, effectiveRoutingRules, effectiveFallbackProvider);
    // plan.primary is the credential-filtered primary — if the natural primary
    // lacks its key the serving candidate is the first fallback (accepted v1
    // approximation: a mis-credentialed primary is a config error, and the
    // refusal that eventually surfaces re-walls the bucket it names).
    if (plan.kind === "ok" && plan.primary) return plan.primary.provider;
    // No chain: a bare name with no routable provider is the native lane
    // (matches the isNative predicate of step 6 below).
    return providerBucketOf(target);
  };

  /**
   * The ONE bucket an ingress request keys every failover decision on (#275):
   * undefined when its role has no cascade; the `machine:<name>` bucket when
   * the role is config-armed for the caller's X-Claudish-Machine
   * (`role@machine` in CLAUDISH_FAILOVER_ACTIVE) — that machine's requests
   * divert, with the notice, while every other machine stays on the nominal;
   * else the nominal's real bucket.
   *
   * #1427: a scoped inbound key's allowlisted explicit pin has no role, hence
   * no bucket — the config-arm's `haiku@machine` must not reach it.
   *
   * #1490: else the bucket of the nominal THIS machine resolves to — its
   * override's when it carries one, the fleet's otherwise.
   */
  const requestBucketOf = async (c: Context, requestedModel: string): Promise<string | undefined> => {
    const role = roleOfRequest(requestedModel, scopedPinFor(c));
    if (!role || !getFailoverRule(role)) return undefined;
    return (
      // #1150(b): an explicit provider@model pin matched only via a
      // CLAUDISH_FAILOVER_ROLE_MODELS alias is exempt from the config-arm
      // grant — machineArmBucket returns undefined so the pin's real
      // provider bucket (nominalBucketOfModel below) stays what walls read.
      machineArmBucket(role, c.req.header("x-claudish-machine"), requestedModel) ??
      (await nominalBucketOfModel(requestedModel, nominalMachineOf(c, requestedModel)))
    );
  };

  /**
   * #348 (review 06/10, bloquant): bucket for an ALREADY-CONCRETE cascade
   * step target — classifyNominalBucket + catalog + route(), WITHOUT
   * resolveNominalTarget. The walk's injected bucketer used to be
   * nominalBucketOfModel, which runs the REQUEST-side mapping first: a step
   * target whose id contains a role keyword (`or@anthropic/claude-sonnet-*`)
   * re-mapped onto modelMap[role] — i.e. onto the NOMINAL's bucket — and the
   * new "same bucket as the nominal" skip then jumped a healthy step drawing
   * on a different meter (probe-proven: s0 healthy, bucket ≠ nominal's,
   * skipped). With a `--model` default configured, EVERY keyword-free step
   * target bucketed as the default model instead of itself. A step target is
   * already concrete: classify it, route it, done. `nominalBucketOfModel`
   * stays what it is — the bucket of the name the client ASKED for.
   */
  const concreteStepBucketOf = async (stepTarget: string): Promise<string> => {
    const decision = classifyNominalBucket(stepTarget, (m) =>
      matchUserRoutingOverride(m, userRoutingRules)
    );
    if ("bucket" in decision) return decision.bucket;
    await ensureCatalogReady("openrouter", 5000);
    return concreteStepBucketOfSync(stepTarget);
  };

  /**
   * Sync twin of `concreteStepBucketOf`, for the failover module's role-step
   * delegation: `resolveRoleStep` runs inside the synchronous resolution and
   * cannot await. Same classification, same `route()` decision; only the
   * catalog warm-up is skipped — it serves OpenRouter vendor-prefix resolution,
   * the request side has warmed it long before any delegation resolves, and a
   * cold catalog leaves the same accepted approximation as a mis-credentialed
   * primary (see nominalBucketOfModel).
   */
  const concreteStepBucketOfSync = (stepTarget: string): string => {
    const decision = classifyNominalBucket(stepTarget, (m) =>
      matchUserRoutingOverride(m, userRoutingRules)
    );
    if ("bucket" in decision) return decision.bucket;
    const plan = route(decision.routeModel, effectiveRoutingRules, effectiveFallbackProvider);
    if (plan.kind === "ok" && plan.primary) return plan.primary.provider;
    return providerBucketOf(stepTarget);
  };

  // A `role:` step whose target nominal is a bare routing-chain name
  // (`modelMap.sonnet = glm-5.3`) must see the wall on the bucket that name
  // actually draws on — the route() primary, not anything the failover module
  // can classify alone. Registered next to the nominal resolver's twin.
  setRoleNominalBucketResolver(concreteStepBucketOfSync);

  /** #1490 — one override machine's request path, for a role with a cascade.
   * `target`/`bucket`: the machine's own nominal and the meter it draws on.
   * `fleetTarget`/`fleetBucket`: the role's fleet nominal (`modelMap[role]`) —
   * the FIRST substitute when the override's bucket walls, ahead of every
   * cascade step. */
  interface MachineNominalContext {
    target: string;
    bucket: string;
    fleetTarget: string;
    fleetBucket: string;
  }

  /**
   * #1490 — which of the three candidates an override machine's attempt serves,
   * from failover state ALONE (re-read per attempt: an attempt arms a wall):
   *  - `nominal`: the machine's own nominal (a live dwell pin may still hold a
   *    cascade step — that is the resolver's call, as for any nominal);
   *  - `fleet`: that nominal's bucket is walled and the fleet nominal's is not
   *    — the fleet nominal serves, ANNOUNCED (a substitution for this machine);
   *  - `cascade`: an explicit arm holds (role-wide, or `role@machine` — then
   *    `bucket` is `machine:<name>`: it wins as today), or both buckets are
   *    walled — the role's cascade, unchanged.
   * Walls only (`armExempt`): the arm is tested on the request's own bucket.
   */
  const machineNominalPhaseOf = (
    mn: MachineNominalContext,
    role: FailoverRole,
    bucket: string | undefined
  ): "nominal" | "fleet" | "cascade" => {
    if (bucket !== undefined && configArmHolding(role, bucket)) return "cascade";
    if (!isFailoverActive(role, mn.bucket, true)) return "nominal";
    return isFailoverActive(role, mn.fleetBucket, true) ? "cascade" : "fleet";
  };

  /**
   * #1490 — the override path of a request, or undefined when none applies: no
   * role, no cascade for it (a role without a cascade serves its machine
   * nominal as a plain nominal — nothing beneath it, no state read), no
   * override for (role, machine), or no mapped fleet nominal to fall back to
   * (`modelMap[role]` unset — then the override IS the role's only nominal
   * everywhere, or equals it: byte-identical to an unset variable).
   *
   * ONE definition, read by the 2a swap and the cascade loop so the two cannot
   * resolve one request to different candidates. Async: the buckets need the
   * warm catalog exactly like `concreteStepBucketOf`.
   */
  const machineNominalContextOf = async (
    role: FailoverRole | null,
    requestedModel: string,
    scopedPin: string | null | undefined,
    machine: string | null | undefined,
    /** #681: the nominal-mapping input — the role keyword once jumped. */
    mappingInput: string = requestedModel
  ): Promise<MachineNominalContext | undefined> => {
    if (!role || !getFailoverRule(role)) return undefined;
    // The override is keyed on the role the mapping input resolves to — the
    // client's spelling pre-jump, the `sonnet` keyword once #681 has jumped.
    const target = machineNominalForRequest(mappingInput, machine);
    if (!target) return undefined;
    const fleet = resolveNominalTarget(mappingInput, scopedPin);
    if (!fleet.mapped || fleet.target === target) return undefined;
    const [bucket, fleetBucket] = await Promise.all([
      concreteStepBucketOf(target),
      concreteStepBucketOf(fleet.target),
    ]);
    return { target, bucket, fleetTarget: fleet.target, fleetBucket };
  };

  /** #1490 — the fleet nominal as the notice builders' `FailoverStep` shape: a
   * nominal-class serve (index -1), lateral by construction (the fleet's own
   * choice for the role — no capability claim is being made), labelled by its
   * target as the #681 synthesized record is. */
  const fleetNominalStep = (target: string): FailoverStep => ({
    target,
    label: target,
    direction: "lateral",
  });

  /**
   * #412 (review ai-01 08/10, point 1) — is this request's NOMINAL target the
   * native passthrough? The auth middleware marked the request keyless
   * precisely because its ASKED name parsed native and is not a routed bare
   * name, but `modelMap` can still send it elsewhere (`modelMap.sonnet =
   * glm-5.3`): that shape must keep requiring a key, so the failover-swap
   * suppression is keyed on the nominal TARGET, never on the request merely
   * being keyless.
   */
  const nominalIsNative = (requestedModel: string): boolean => {
    const { target } = resolveNominalTarget(requestedModel);
    const spec = parseModelSpec(target);
    return spec.provider === "native-anthropic" && !routedBareNames.has(target);
  };

  /**
   * #412 — ONE definition of "this request is keyless and its nominal is
   * native", read by every resolution of the same request: the route's
   * log/billing-strip resolution, `handleWithCascade`'s, and count_tokens'.
   * They MUST agree — the route's resolution is not a dry run: it mutates the
   * #91 per-session dwell pin, and its handler identity decides whether the
   * billing header is stripped. Two resolutions disagreeing would label the
   * request `ComposedHandler` while the cascade served it natively, and would
   * let a keyless request write fleet failover state through the back door.
   */
  const keylessNativeRequest = (c: Context, requestedModel: string): boolean =>
    isKeylessExempt(c.req.raw) && nominalIsNative(requestedModel);

  /**
   * #1427 — the explicit `provider@model` a SCOPED inbound key allowlisted for
   * this request (the mark the auth middleware set); undefined for every other
   * request (no scoped key, a bare name, an id the allowlist does not name
   * exactly). Whether the id being RESOLVED is that pin is `isScopedPinTarget`'s
   * one decision — the mark stays attached to the model it was granted for.
   *
   * Decided from the request alone: the auth middleware marked the raw Request
   * at authentication time (it is the one site holding the scoped entry, the
   * client-sent model and the allowlist verdict), and this reads the MARK. The
   * key's name never enters the routing core — a name threaded through it
   * would be a side channel, and the mark already carries the decision.
   *
   * Same shape as the #412 keyless mark: read at each site that holds the
   * Context — the routes, the count_tokens route, `requestBucketOf` and
   * `handleWithCascade` — and threaded from there into the one resolver that
   * has no Context (`getHandlerForRequest`), which the cascade re-enters per
   * attempt, so the pin survives every re-resolution of the same request.
   */
  const scopedPinFor = (c: Context): string | undefined => inboundModelPinFor(c.req.raw);

  const getHandlerForRequest = async (
    requestedModel: string,
    depth = 0,
    sessionKey: string | null = null,
    nominalBucket?: string,
    /**
     * #299-B: serve THIS target verbatim, bypassing both the modelMap lookup
     * and the failover swap (2a). Used only by the cascade loop's one-shot
     * overload walk, where the step to try is chosen by the walk itself, not
     * by resolution — a state read would either re-select the nominal (no arm)
     * or write the dwell pin the walk must not write.
     */
    forceTarget?: string,
    /**
     * #412 (review ai-01 08/10, point 1): suppress the 2a failover swap for
     * THIS request. Set only for a keyless request whose NOMINAL target is
     * native — substituting a budget step there answers the client's own
     * exhausted meter with a 401 about a key they never needed, which
     * conflates a native quota limit with a login failure. It suppresses the
     * SWAP, never the resolution: modelMap and the routing chain still decide
     * the target, so a keyless request whose modelMap entry is a budget model
     * still resolves there and is then refused by the keyless guard below.
     */
    suppressFailover = false,
    /**
     * #431: step indexes this request has already skipped (context overflow /
     * busy). Threaded into the 2a resolution so the handler swap and the
     * loop's own bookkeeping resolution agree — they run twice per attempt
     * and a divergence would build the handler for one step while the loop
     * advances past another. Undefined for every non-loop caller.
     */
    skipSteps?: ReadonlySet<number>,
    /**
     * #693: the request's X-Claudish-Machine, threaded into the 2a resolution
     * so this machine's config-declared step exclusions
     * (CLAUDISH_FAILOVER_STEP_EXCLUDE) shape its own walk — one global cascade
     * per role, per-machine subtractions. Null/undefined keeps the global
     * walk (every machine-blind caller unchanged).
     */
    machine?: string | null,
    /**
     * #681: when the cascade loop has jumped this request into ANOTHER role's
     * cascade (a context-skipped oversized request enters `sonnet` instead of
     * walking its own role toward the PAYG terminator), every resolution of
     * the post-jump attempts must derive THAT role — the nominal mapping, the
     * role keyword, and therefore the 2a swap. Undefined for every non-loop
     * caller: the role still comes from what the CLIENT asked for.
     */
    roleOverride?: FailoverRole,
    /**
     * #1427: the explicit `provider@model` a SCOPED inbound key allowlisted for
     * this request (`scopedPinFor`), threaded from the sites that hold the
     * Context. When it is the model being resolved, the target IS that id (no
     * role mapping, no `--model` default) and the request has NO role, so the
     * 2a swap below cannot divert it. Undefined for every other request —
     * byte-identical to the pre-#1427 resolution.
     */
    scopedPin?: string | null,
    /**
     * #1828: step indexes THIS request skipped on a provider content-moderation
     * refusal — threaded into the 2a resolution beside `skipSteps`, so the
     * handler swap and the loop's own bookkeeping resolution agree AND neither
     * touches the session's dwell pin (see resolveFailoverTargetForSession).
     * Undefined for every non-loop caller.
     */
    requestOnlySkips?: ReadonlySet<number>,
    /**
     * #1916: the machine the NOMINAL is resolved with (`nominalMachineOf`), when
     * it differs from `machine`: null for a request that cannot be served by its
     * machine's Anthropic nominal. Never read by the cascade's own resolution.
     */
    nominalMachine: string | null | undefined = machine,
    /**
     * #1998: the subset of `skipSteps` the engine refused on the prompt's IMAGE
     * count (`x-claudish-step-skip: media`, #575) — threaded beside it so the
     * handler swap and the loop's own bookkeeping resolution agree: a walk that
     * skipped a step on the request's images writes NO dwell pin and touches no
     * other (see resolveFailoverTargetForSession). Undefined for every
     * non-loop caller.
     */
    mediaSkips?: ReadonlySet<number>
  ): Promise<ModelHandler> => {
    // 1. Monitor Mode Override
    if (monitorMode) return nativeHandler;

    // 1b. #1855 — `anthropic@<id>`: the native lane, as named. Decided before
    // any mapping, routing entry (a `claude-*` or `*` glob included) or swap.
    // Under CLAUDISH_NO_ANTHROPIC it is refused, never rerouted: a reroute is
    // the substitution this spelling renounces. A scoped inbound key keeps the
    // #1427 reading of its own allowlist.
    if (
      !forceTarget &&
      !roleOverride &&
      !isScopedPinTarget(requestedModel, scopedPin) &&
      explicitNativeModel(requestedModel) !== undefined
    ) {
      if (process.env.CLAUDISH_NO_ANTHROPIC) {
        log(`[Proxy] NO_ANTHROPIC: refusing '${requestedModel}' (explicit native id, never rerouted)`, true);
        return anthropicRefusalHandler;
      }
      return nativeHandler;
    }

    let target: string;
    let wasFromModelMap: boolean;
    if (forceTarget) {
      target = forceTarget;
      wasFromModelMap = true; // a walk step is as explicit as a swap target
    } else {
      // 2. Resolve target model based on mappings or defaults
      // Priority: role mappings > default model (--model) > requested model (native)
      // #681: a jumped request nominal-maps through the TARGET role — unarmed,
      // it must serve the sonnet nominal (the subscription), not the walled
      // role's own.
      const { target: mappedTarget, mapped } = resolveNominalTarget(
        roleOverride ?? requestedModel,
        scopedPin,
        nominalMachine
      );
      target = mappedTarget;
      wasFromModelMap = mapped;
    }

    // The role is derived from what the CLIENT asked for, independently of
    // whether modelMap has an entry for it — a failover must be able to divert
    // an unmapped role (e.g. bare native opus on ai-01) just as well as a mapped
    // one. Single definition in failover.roleFromModelName (role keywords +
    // CLAUDISH_FAILOVER_ROLE_MODELS aliases) so the swap and the cascade loop
    // can never drift.
    // #681: a jumped attempt (roleOverride) derives the TARGET role here, so
    // the 2a swap below — and the nominal mapping above — cannot drift back to
    // the client's original role between two resolutions of the same attempt.
    // #1427: a scoped inbound key's allowlisted explicit pin has NO role — the
    // allowlist is the operator's decision about the model, so neither the
    // mapping above nor the swap below may rewrite it (see roleOfRequest).
    const role = roleOverride ?? roleOfRequest(requestedModel, scopedPin);

    // 2a. Budget failover — a whole role is served from a cascade of substitute
    // pools because its nominal plan is exhausted or being conserved. Sits AFTER
    // the modelMap cascade so it overrides the nominal mapping, and BEFORE
    // catalog/route resolution so the substitute is resolved like any other target.
    // resolveFailoverTargetForSession walks the cascade skipping TTL-failed
    // steps, plus the per-session dwell (#91 point 4) when a session key is
    // available. Inert unless CLAUDISH_FAILOVER_* is configured. See fork/failover.ts.
    // Skipped entirely for a forced walk target: that attempt must not read
    // failover state (the walk changes none).
    if (!forceTarget && !suppressFailover && role && getFailoverRule(role)) {
      // #275: the diversion test is bucket-scoped — compute this request's
      // nominal bucket (unless the caller — the cascade loop — already did).
      const bucket = nominalBucket ?? (await nominalBucketOfModel(requestedModel, nominalMachine));
      // #1490: an override machine whose own nominal is walled serves the role's
      // FLEET nominal first — ahead of every cascade step. That candidate is not
      // in the cascade, so the resolver must not run for it: it would swap to a
      // step, and this is no dry run — it would pin the session there.
      const machineNominal = nominalMachine
        ? await machineNominalContextOf(role, requestedModel, scopedPin, nominalMachine, roleOverride ?? requestedModel)
        : undefined;
      const resolved =
        machineNominal && machineNominalPhaseOf(machineNominal, role, bucket) === "fleet"
          ? { step: fleetNominalStep(machineNominal.fleetTarget), stepIndex: -1 }
          : resolveFailoverTargetForSession(
              role,
              sessionKey,
              bucket,
              skipSteps,
              machine,
              requestedModel,
              requestOnlySkips,
              mediaSkips
            );
      if (resolved.step && resolved.step.target !== target) {
        log(
          resolved.stepIndex < 0
            ? // #1490: a -1 here is the fleet nominal standing in for the machine's own.
              `[Proxy] Failover: role '${role}' [${bucket}] ${target} → ${resolved.step.target} fleet nominal — the machine nominal is walled (#1490)`
            : `[Proxy] Failover: role '${role}' [${bucket}] ${target} → ${resolved.step.target} step[${resolved.stepIndex}] (${resolved.step.label})`
        );
        target = resolved.step.target;
        wasFromModelMap = true;
      }
    }

    const invocationMode = detectInvocationMode(target, wasFromModelMap);

    // 2b. Catalog resolution — resolve vendor prefix for OpenRouter.
    // This must happen after target is determined but before handler construction.
    // ensureCatalogReady awaits the catalog if not yet warm (with 5s timeout).
    // resolveModelNameSync then reads from the in-memory cache synchronously.
    // (LiteLLM catalog resolution was removed in commit 5 — users type the
    // exact LiteLLM model_group name now; see plan §D.)
    //
    // ⚠ Explicitness transition, ACCEPTED (a9112dce ruling, S4-d lot A review
    // 2026-09-21): the one form this rewrites from non-explicit to explicit is
    // `openrouter/<vendor>/<model>` — parseModelSpec auto-detects it through
    // NATIVE_MODEL_PATTERNS, which is DERIVED from BUILTIN_PROVIDERS in
    // provider-definitions.ts (l. 728: "Replaces NATIVE_MODEL_PATTERNS in
    // model-parser.ts"), so a name-grep in THIS file is blind to it. After the
    // rewrite, 2c sees isExplicitProvider:true and skips the provider-fallback
    // chain. Deliberate (option b of the ruling; option a was preserving chain
    // eligibility): the name names the aggregator, so it routes directly.
    // Bare `vendor/model` forms (e.g. `qwen/...`) parse to their OWN provider
    // and remain chain-eligible. Pinned in proxy-server-routing-error.test.ts.
    {
      const parsedTarget = parseModelSpec(target);
      if (parsedTarget.provider === "openrouter") {
        await ensureCatalogReady(parsedTarget.provider, 5000);
        const resolution = resolveModelNameSync(parsedTarget.model, parsedTarget.provider);
        logResolution(parsedTarget.model, resolution, options.quiet);
        if (resolution.wasResolved) {
          // Reconstruct target with resolved model name so handler construction
          // uses the correct fully-qualified API ID (e.g., "qwen/qwen3-coder-next").
          target = `${parsedTarget.provider}@${resolution.resolvedId}`;
        }
      }
    }

    // 2c. Provider fallback chain for auto-routed models
    // When no explicit provider@ prefix is given, consult the routing engine
    // (defaults + user overrides merged in loadRoutingRules), filter to
    // credentialed providers, and wrap them in a FallbackHandler.
    {
      const parsedForFallback = parseModelSpec(target);
      if (
        !parsedForFallback.isExplicitProvider &&
        (parsedForFallback.provider !== "native-anthropic" ||
          // A user-authored routing entry for this exact name (or glob) wins
          // over the bare-name heuristic: without this, an alias the user
          // routed to a custom endpoint is classified native-anthropic, the
          // routing engine is skipped entirely, and the request 401s against
          // api.anthropic.com (#3401).
          matchUserRoutingOverride(parsedForFallback.model, userRoutingRules)) &&
        !isPoeModel(target)
      ) {
        const cacheKey = `fallback:${target}`;
        if (fallbackHandlerCache.has(cacheKey)) {
          return fallbackHandlerCache.get(cacheKey)!;
        }

        // Ensure catalog is warm before route() builds OpenRouter modelSpecs.
        await ensureCatalogReady("openrouter", 5000);

        const plan = route(parsedForFallback.model, effectiveRoutingRules, effectiveFallbackProvider);
        if (plan.kind === "ok") {
          const chain = [plan.primary, ...plan.fallbacks];
          const candidates: FallbackCandidate[] = [];
          for (const candidate of chain) {
            let handler: ModelHandler | null = null;
            if (candidate.provider === "openrouter") {
              handler = getOpenRouterHandler(candidate.modelSpec, invocationMode);
            } else {
              handler = getRemoteProviderHandler(candidate.modelSpec, invocationMode);
            }
            if (handler) {
              candidates.push({ name: candidate.displayName, handler });
            }
          }

          if (candidates.length > 0) {
            const resultHandler =
              candidates.length > 1 ? new FallbackHandler(candidates) : candidates[0].handler;

            fallbackHandlerCache.set(cacheKey, resultHandler);

            const routeLine = `[Route] ${candidates.length} ${candidates.length === 1 ? "provider" : "providers"} for ${parsedForFallback.model}: ${candidates.map((c) => c.name).join(" → ")}`;
            if (!options.quiet && candidates.length > 1) {
              logStderr(routeLine);
            } else {
              // The debug log gets the chain even when stderr does not: a
              // single hop, or a quiet `-p` run. Without it a request that
              // went to the fallback hop alone left no line naming the
              // provider it used (upstream 9f8364f5).
              log(routeLine);
            }
            return resultHandler;
          }
        } else {
          // No routable provider for a bare model name. Routing is fully
          // data-driven now (DEFAULT_ROUTING_RULES + user overrides) — if the
          // chain is empty and credential filtering produces nothing, that's
          // the user's configured outcome. Throw so the request handler
          // surfaces a clean error instead of silently falling through to a
          // legacy OpenRouter fallback. (Pre-commit-5 there was a hidden
          // OpenRouter step 7 that masked the no-route case.)
          // RoutingError, not bare Error: the request handlers map it to a
          // terminal 400 instead of a retryable 500 (bbb448f6).
          const message = plan.hint
            ? `[Route] ${plan.reason}\n${plan.hint}`
            : `[Route] ${plan.reason}`;
          throw new RoutingError(message);
        }
      }
    }

    // 3. Check for Poe Model (poe: prefix)
    if (isPoeModel(target)) {
      const poeHandler = getPoeHandler(target, invocationMode);
      if (poeHandler) {
        log(`[Proxy] Routing to Poe: ${target}`);
        return poeHandler;
      }
    }

    // 4. Check for Remote Provider (g/, gemini/, oai/, openai/, mmax/, mm/, kimi/, moonshot/, glm/, zhipu/)
    const remoteHandler = getRemoteProviderHandler(target, invocationMode);
    if (remoteHandler) return remoteHandler;

    // 5. Check for Local Provider (ollama/, lmstudio/, vllm/, or URL)
    const localHandler = getLocalProviderHandler(target, invocationMode);
    if (localHandler) return localHandler;

    // 6. Native vs OpenRouter Decision
    // Models with explicit provider prefix (@) should never fall to native Anthropic handler.
    // They were explicitly routed to a provider - if the handler wasn't created above,
    // it's because the API key is missing, not because it's a native model.
    const hasExplicitProvider = target.includes("@");
    const isNative = isNativeTarget(target);

    if (isNative) {
      // Leak-policy backstop (defense in depth). On a non-ai-01 autonomous
      // sidecar, CLAUDISH_NO_ANTHROPIC forbids ever touching real
      // api.anthropic.com. An unmapped claude-* (or any bare native string that
      // slipped through the modelMap) would otherwise leak. Reroute to the budget
      // sonnet mapping — keeps the agent alive during an outage without leaking.
      // This sits ABOVE the per-machine config (opus/sonnet/haiku/fable already
      // budget-mapped) because we have leaked on an undefined field before
      // (memory: leak-policy-binary-by-machine).
      //
      // The truthiness test is load-bearing, not sloppy. docker-compose always
      // MATERIALIZES this variable (`- CLAUDISH_NO_ANTHROPIC=${CLAUDISH_NO_ANTHROPIC:-}`),
      // so inside a container it is never absent — only `1` (every machine) or
      // "" (ai-01, the one machine authorized to reach api.anthropic.com).
      // Empty-string-falsy IS the ai-01 exemption; there is no separate opt-out.
      // Deleting the variable from a .env to "clean it up" therefore changes
      // nothing (compose re-creates it empty), and flipping this to a
      // `!== undefined` test would silently kill ai-01 native Opus lane.
      if (process.env.CLAUDISH_NO_ANTHROPIC) {
        const guard = noAnthropicDecision(modelMap, { depth });
        if (guard.kind === "reroute") {
          log(
            `[Proxy] NO_ANTHROPIC: rerouting native '${target}' → budget '${guard.to}'`,
            true
          );
          // #1259 C — the reroute is a substitution, and every substitution is
          // announced. The handler that will serve carries the record (the
          // loop reads it where the attempt is served, `nativeSubstitutionOfHandler`);
          // the tag is transparent to the capture's `handler=` field and to
          // every `instanceof NativeHandler` test.
          const substitute = await getHandlerForRequest(guard.to, depth + 1, sessionKey, undefined, undefined, undefined, undefined, machine, undefined, undefined, undefined, null); // #1916: `guard.to` is already concrete
          return markNativeSubstitution(substitute, {
            requested: target,
            served: guard.to,
            // `noAnthropicDecision` reroutes to `modelMap.sonnet` and nowhere else.
            role: "sonnet",
          });
        }
        // depth > 0 (the budget mapping itself resolved native → misconfig) or no
        // sonnet mapping: fail closed. Never leak.
        log(`[Proxy] NO_ANTHROPIC: refusing native '${target}' (no safe budget reroute)`, true);
        return anthropicRefusalHandler;
      }
      // If we mapped to a native string (unlikely) or passed through
      return nativeHandler;
    }

    // 6b. Explicit non-OpenRouter spec that produced no handler above means its
    // credential is MISSING — its key didn't resolve, so getRemoteProviderHandler
    // returned null. Per the routing contract, an explicit provider@model must
    // NOT silently fall through to OpenRouter (defaultProvider/last-resort
    // fallback applies to BARE names only — CLAUDE.md §Model Routing). Absorbed
    // from upstream bbb448f6: a retryable 500 here makes Claude Code loop on
    // "API error · Retrying" while the real cause (no key for the named
    // provider) stays hidden; a terminal 400 with the env-var hint surfaces it.
    if (hasExplicitProvider) {
      const parsedExplicit = parseModelSpec(target);
      // openrouter@... (and its or@ shortcut — parseModelSpec normalizes both)
      // legitimately uses the OpenRouter handler below.
      if (parsedExplicit.provider !== "openrouter") {
        // #1534 — "no credential" is only the right reading for a provider this
        // proxy KNOWS. An unknown name lands here exactly the same way (nothing
        // to build a handler from), and the usual way to write one is a
        // REVERSED spec: `model@endpoint` where `endpoint@model` was meant. The
        // old wording then sent the operator hunting a credential that was in
        // place. Known = a keyed builtin (API_KEY_MAP), any other builtin
        // definition, or a custom endpoint registered at startup
        // (getProviderByName reads the builtin cache, then the runtime
        // registry). `custom-url` is a URL model, not a provider spec: its
        // wording is not this issue's.
        // Own property only (#1544): a bracket read of API_KEY_MAP would
        // answer the inherited `Object` function for `constructor`, counting a
        // provider that does not exist as a KNOWN one.
        const isKnownProvider = (name: string): boolean =>
          ownEntry(API_KEY_MAP, name) !== undefined || getProviderByName(name) !== undefined;
        if (parsedExplicit.provider !== "custom-url" && !isKnownProvider(parsedExplicit.provider)) {
          // The swapped spec is offered only when ITS provider half is one this
          // proxy knows — never a guess assembled from two unknown names.
          const swapped = parseModelSpec(`${parsedExplicit.model}@${parsedExplicit.provider}`);
          const suggestion = isKnownProvider(swapped.provider)
            ? ` — did you mean "${parsedExplicit.model}@${parsedExplicit.provider}"?`
            : "";
          // #1634 — typed as its OWN class: an unknown provider name is a
          // wiring fact about the request (a typo, a reversed spec), terminal
          // 400 on EVERY seat, relay included — a retry-after would send the
          // client back into a request no hub can serve either.
          throw new RoutingError(
            `Explicit model "${target}" could not be routed — unknown provider "${parsedExplicit.provider}".${suggestion}`,
            "explicit-unknown-provider"
          );
        }
        const keyInfo = ownEntry(API_KEY_MAP, parsedExplicit.provider);
        const keyNames = keyInfo
          ? [keyInfo.envVar, ...(keyInfo.aliases ?? [])].join(" or ")
          : undefined;
        const hint = keyNames
          ? `No API key for provider "${parsedExplicit.provider}". Set ${keyNames} (env, config, or 1Password import).`
          : `No API key for provider "${parsedExplicit.provider}".`;
        // #1634 — typed: the provider is KNOWN and this seat holds no
        // credential for it. On a relay seat answering locally that is a fact
        // about WHICH PIPELINE answered (the hub holds the credential), so it
        // becomes a retryable 503 there; on a plain seat it stays the terminal
        // 400 with the actionable hint.
        //
        // `custom-url` is NOT a provider name (#1534): a URL model names a
        // seat-local endpoint, which no hub can serve either — it keeps the
        // terminal 400 everywhere (its own class, so the relay branch cannot
        // reach it by accident).
        throw new RoutingError(
          `Explicit model "${target}" could not be routed — its provider has no credential. ${hint}`,
          parsedExplicit.provider === "custom-url" ? "url-model" : "explicit-no-credential"
        );
      }
    }

    // 7. OpenRouter Handler (default for any model with "/" or explicit OpenRouter spec)
    return getOpenRouterHandler(target, invocationMode);
  };

  /**
   * Run a request through the budget-failover cascade. Tries the resolved target
   * (nominal when not armed, else the first non-TTL-failed cascade step); on a
   * quota wall it advances state (arm the role, or mark the step failed) and
   * retries the next resolution — bounded by (cascade length + 1), so it never
   * hangs. Reuses the same `c` on every attempt: handlers do not mutate the Hono
   * Context before returning a non-ok Response (the FallbackHandler invariant),
   * which is what makes the retry safe.
   *
   * `getHandlerForRequest`'s internal swap reads `resolveFailoverTargetForSession` —
   * the SAME source of truth this loop reads — so mutating failover state between attempts
   * is enough; no override target is passed in (that would race two resolutions).
   */
  /** #747 (b): append a note to an Anthropic payload's top-level `system`
   * (absent, string, or block array) without mutating the original value —
   * the loop's restore is a reference swap. Never throws. */
  const appendSystemNote = (body: any, note: string): void => {
    try {
      if (body.system == null) body.system = note;
      else if (typeof body.system === "string") body.system = `${body.system}\n\n${note}`;
      else if (Array.isArray(body.system))
        body.system = [...body.system, { type: "text", text: note }];
    } catch {
      // The note is advisory — never let it fail the request.
    }
  };

  /** #1751: the persistence note for the CONCRETE this attempt serves — a
   * separate mechanism from the serving note above (it is an instruction, the
   * serving note states facts; see docs/reference/budget-failover.md). Returns
   * true when the body was changed, so the caller's restore is the same
   * reference swap. Codex lifts the note from `system` when building its wire
   * payload; the attempt body still retains it until the restore. Returns false
   * when the gate is off (`CLAUDISH_PERSISTENCE_NOTE_MODELS` unset or empty).
   * Never throws. */
  const applyPersistenceNote = (body: { system?: unknown }, concrete: string | undefined): boolean => {
    try {
      if (!persistenceNoteAppliesTo(concrete)) return false;
      if (concrete && announcePersistenceNote(concrete)) {
        log(
          `[PersistenceNote] ${concrete} — the persistence note rides the request (#1751)`,
          true // forceConsole — once per served concrete per process, countable
        );
      }
      return appendPersistenceNoteOnce(body, PERSISTENCE_NOTE_TEXT);
    } catch {
      // The note is advisory — never let it fail the request.
      return false;
    }
  };

  /** #2030: the compaction note for the CONCRETE this attempt serves when the
   * request is a condensation. #1751's gate grammar and key (the served
   * concrete, never the id the client asked for), its own trigger: the last
   * user message carries both markers of `is_compaction`. The paragraph goes
   * at the end of that message's last text block, on a copy. Returns what the
   * caller restores `body.messages` to, or null when nothing was appended —
   * gate off, an unlisted target, an ordinary request, or a request that
   * already carries the client's own `## Compact Instructions` section. Never
   * throws. Request side only: the routes' `logRequest` (the capture) has
   * already run when the cascade loop calls this. The `[CompactionNote]` line
   * (and the one-per-process announcement) follows the append: nothing is
   * logged, and the concrete stays announceable, when there was nowhere to
   * put the note. */
  const applyCompactionNote = (
    body: { messages?: unknown },
    concrete: string | undefined
  ): { restoreTo: unknown } | null => {
    try {
      if (!compactionNoteAppliesTo(concrete)) return null;
      // An ordinary message is never touched, and the user's own text wins.
      if (!isCondensationRequest(body) || hasClientCompactInstructions(body)) return null;
      const messagesBefore = body.messages; // read BEFORE the append
      if (!appendCompactionNoteOnce(body, COMPACTION_NOTE_TEXT)) return null;
      if (concrete && announceCompactionNote(concrete)) {
        log(
          `[CompactionNote] ${concrete} — the compaction note rides the condensation request (#2030)`,
          true // forceConsole — once per served concrete per process, countable
        );
      }
      return { restoreTo: messagesBefore };
    } catch {
      // The note is advisory — never let it fail the request.
      return null;
    }
  };

  const handleWithCascade = async (
    c: Context,
    body: any,
    requestedModel: string,
    nominalBucket?: string
  ): Promise<Response> => {
    // #747 (b): serving banners never travel upstream. Stripped HERE — after
    // both routes' logRequest (the capture keeps the client's verbatim
    // history; the banner-count instruments read it) and before any handler
    // sees the body, so every attempt of every path (native lane included)
    // forwards clean history. Kill switch: CLAUDISH_FAILOVER_NOTICE_STRIP=0.
    if ((process.env.CLAUDISH_FAILOVER_NOTICE_STRIP || "").trim() !== "0") {
      stripServingNoticesFromRequestBody(body);
    }
    // #348: the walk's time budget is measured from HERE — the moment the
    // request entered the cascade. The nominal attempt's full cost (transport
    // retry ladder + patient backoff + its own latency) counts against it,
    // because that is what the client already waited before the walk fires.
    const cascadeStartedAtMs = Date.now();
    // #1427: a scoped inbound key's allowlisted explicit pin, read off the
    // request's mark HERE (this loop holds the Context) and threaded into each
    // attempt's `getHandlerForRequest` — the cascade re-resolves per attempt,
    // so a pin decided only at the route would be lost on the re-entry.
    const scopedPin = scopedPinFor(c);
    // #317: the machine half of the budget key — same attribution header the
    // capture pipeline and the proxy-key rotation bucketizer read. Read HERE
    // (#1490): the nominal bucket and the admission census below key on it too.
    const machineHeader = c.req.header("x-claudish-machine") ?? null;
    // #1916: null when this request cannot take its machine's Anthropic nominal.
    // `let`: the #681 jump re-reads it for the sonnet role.
    let nominalMachine = nominalMachineOf(c, requestedModel);
    if (nominalMachine !== machineHeader) {
      log(
        `[Nominal] SKIP machine nominal ${machineNominalForRequest(requestedModel, machineHeader)} for ${requestedModel}@${machineHeader} — the request has no Anthropic credential; the fleet nominal serves (#1916)`,
        true // forceConsole — operational event, countable marker
      );
    }
    // #681: role/rule/bucket/maxAttempts are `let` — a context-skip can JUMP the
    // whole loop into the sonnet cascade mid-request (see the #431 consumer
    // below), and every subsequent resolution must key on the TARGET role's
    // arm, buckets and bounds, not the client's original role.
    let role = roleOfRequest(requestedModel, scopedPin);
    // #681: the role the CLIENT asked for — the notices key. `role` above is
    // re-keyed to the jump target mid-request; a served-step record filed under
    // the target role is invisible to the notice reader (it asks for the
    // client's role), and the banner falls back to the generic resolver, which
    // names the step that REFUSED (measured in the #932 review).
    const clientRole = role;
    let rule = role ? getFailoverRule(role) : undefined;
    // #275: the provider bucket THIS request's nominal draws on. Computed once
    // (the routing consult is in-memory but not free) and threaded through every
    // failover decision below — the arm, the resolution and the success callback
    // must all key on the same bucket or the diversion test lies.
    let bucket =
      nominalBucket ??
      (rule ? await nominalBucketOfModel(requestedModel, nominalMachine) : undefined);
    // ── #565 — admission census over DECLARED windows ──────────────────────
    // Placed HERE, before the loop and before any handler is built, because the
    // decision needs the whole PATH (nominal + every cascade step), not the
    // attempt that happens to be resolved first: a request no declared window
    // can take is doomed on every candidate, so paying the first round-trip to
    // learn it is pure waste — and the client gets MiniMax/vLLM jargon instead
    // of a number it can act on (hub 2026-10-20: a 1.1M-token `/compact` turn).
    //
    // Declared-only, by design: a provider that declares no `contextLimit` is
    // NOT assumed unbounded — the census simply cannot see it, and a path with
    // ANY such candidate falls open to today's behaviour. Refusing on a guessed
    // window would break the lanes nobody declared (every built-in provider,
    // today); refusing on the declared SUBSET broke the ones somebody did (hub
    // 2026-10-22: swift's 262 144 vetoed the haiku path's whole cascade, its
    // undeclared nominal and PAYG terminator included).
    //
    // The answer is the SAME recoverable turn the #79/#431 paths already use, not
    // a bare 400: the gauge advances with the real size, so the client's own
    // compaction fires. A 400 here would reproduce the `/compact` retry loop #79
    // closed — the client would resend the identical body.
    if (!contextAdmissionDisabled()) {
      const windows: DeclaredWindow[] = [];
      let undeclared = 0;
      const collectWindow = (target: string | undefined): void => {
        const at = target ? target.indexOf("@") : -1;
        // A bare/built-in name, the NATIVE lane (`claude-opus-5` on ai-01 is a
        // 1M-context lane that declares nothing — a smaller step must never
        // veto the model the client named) or an unresolved target: each
        // declares nothing, and each is a candidate that may take the request.
        if (!target || at <= 0) {
          undeclared++;
          return;
        }
        const limit = getDeclaredContextLimit(target.slice(0, at));
        if (limit !== undefined) windows.push({ name: target.slice(0, at), limit });
        else undeclared++;
      };
      // A `role:<r>` step delegates to r's whole path — its nominal and its own
      // steps — not to whichever concrete its `target` was last refreshed to.
      // The delegation graph is proven acyclic at load; `seen` only keeps the
      // census bounded if that proof is ever bypassed.
      const seen = new Set<FailoverRole>();
      const collectSteps = (r: FailoverRole): void => {
        for (const s of getFailoverRule(r)?.steps ?? []) {
          if (!s.roleRef) {
            collectWindow(s.target);
            continue;
          }
          if (seen.has(s.roleRef)) continue;
          seen.add(s.roleRef);
          collectWindow(modelMap?.[s.roleRef]);
          collectSteps(s.roleRef);
        }
      };
      // #1427: a pinned request is weighed on the window of the model it NAMED,
      // never on the role lane's it must not reach.
      collectWindow(resolveNominalTarget(requestedModel, scopedPin).target);
      // #1490: an override machine's path starts at its own nominal — a candidate
      // the fleet mapping does not name. Weighed like the rest (ADDED, never
      // removing: the fleet nominal on the line above stays in the census — it
      // is that machine's first substitute).
      const requestMachineNominal = machineNominalForRequest(requestedModel, nominalMachine);
      if (requestMachineNominal) collectWindow(requestMachineNominal);
      if (role) {
        seen.add(role);
        collectSteps(role);
      }
      // #939: when the #681 jump could actually fire for this request — the
      // SAME predicate the loop will consult at its first context skip, one
      // helper for both sites so they cannot drift — the census also weighs
      // the SONNET path. An all-declared origin path whose every window is
      // smaller than the request would otherwise refuse with the #565 numbers
      // text while the sonnet cascade (armed or nominal) has a declared window
      // that fits: the request never reaches the skip that would jump it. Only
      // candidates are ADDED, never removed, so #565's conservative refusal
      // story is preserved for every request with no jump target — and
      // fall-open stays global: an undeclared candidate on the sonnet path
      // stands the whole census down, exactly as on the origin path. `seen`
      // guards the (already-covered) case of an origin cascade that reaches
      // sonnet via a `role:` step — its windows are already counted, and
      // double-weighing a rung would inflate the undeclared tally.
      const jump = sonnetJumpTarget(role, modelMap);
      if (jump && !seen.has("sonnet")) {
        collectWindow(resolveNominalTarget(jump.nominal).target);
        // #1490: on an override machine the jump lands on that machine's sonnet nominal.
        const jumpMachineNominal = machineNominalFor("sonnet", nominalMachineOf(c, "sonnet"));
        if (jumpMachineNominal) collectWindow(jumpMachineNominal);
        collectSteps("sonnet");
      }
      const admission: ContextAdmissionDecision = decideContextAdmission(body, windows, undeclared);
      if (admission.refuse && admission.largest) {
        const text = contextAdmissionRefusalText(admission.estTokens, admission.largest);
        log(
          `[ContextAdmission] REFUSE ${requestedModel}: est=${admission.estTokens} > largest declared ${admission.largest.limit} (${admission.largest.name}) — no upstream fetch`,
          true // forceConsole — operational event, countable marker
        );
        return body?.stream === true
          ? buildOverflowRecoveryStream(text, admission.estTokens, requestedModel)
          : c.json(buildOverflowRecoveryMessage(text, admission.estTokens, requestedModel));
      }
    }
    // #412 — a keyless request whose NOMINAL is native must not be substituted
    // away by the budget failover (review ai-01 08/10, point 1). Two measured
    // shapes, one answer: (a) in-request, the native 429 arms the role and the
    // retry re-resolves to a budget step; (b) a bucket already armed by a
    // PREVIOUS request resolves straight to that step on attempt 0, with no
    // prior response to surface. Both would hand a client its own native wall
    // as a 401 about a key it never needed. Suppressing the swap keeps the
    // native trajectory bounded — the client's own response surfaces — and
    // writes NO fleet state (no arm, no step mark, no dwell pin): a request
    // that may not spend fleet budget must not shape the fleet's failover.
    const keylessNative = keylessNativeRequest(c, requestedModel);
    // #1839 — the request opted out of model substitution
    // (`x-claudish-no-failover: 1`): its nominal serves it or it is refused.
    // ONE read of the header, used by every resolution of this request exactly
    // like the keyless mark above — the routes' entry resolutions and
    // count_tokens carry the same suppression (`isNoFailoverRequest`).
    const noFailover = isNoFailoverRequest(c);
    // #1490 — the machine-nominal path of THIS request (undefined for every
    // machine without an override, a request without the header, a pin): the
    // override is that machine's nominal, then the fleet nominal, then the
    // cascade — one candidate more than any other machine's walk.
    let machineNominal = await machineNominalContextOf(role, requestedModel, scopedPin, nominalMachine);
    // Set when the override proved UNROUTABLE on this host in this request
    // (#769 class: construction threw, zero calls paid) — the request then
    // takes the fleet nominal for the rest of its walk, never the override.
    let machineNominalUnroutable = false;
    // #416 review (ai-01, non-blocking): there used to be a second belt here —
    // `keylessNative ? 1 : …` — capping the loop at one attempt. It was
    // UNREACHABLE, and measured as such: widening it back changes no test
    // outcome (15/15 either way), because the loop's own step guard already
    // forces `stepIndex === -1` for a keyless request (the resolution above is
    // `role && !keylessNative ? … : { step: null, stepIndex: -1 }`), and both
    // outcomes of attempt 0 return: a served response ends the loop, a refused
    // one hits the `if (keylessNative)` early return below. An unreachable
    // guard is worse than no guard — it reads as protection nobody has. The
    // early return is the guard, it is observable (it emits the countable
    // marker) and it is pinned (T3/T4); this line is subtraction, not a new
    // promise.
    let maxAttempts = rule
      ? rule.steps.length + 1 + (machineNominal ? 1 : 0) // nominal (+ a machine's own, #1490) + each step
      : 1;
    const armGraceMs = getArmGraceMs();
    const sessionKey = extractSessionKey(body); // #91 point 4: per-session dwell
    let graceRetried = false; // #91: one wait-and-retry on the nominal per request
    // #263/#331: concretes this request already paid, per step index. A
    // concurrent nominal success (onNominalSuccess → resetAllStepFailures) can
    // clear step marks mid-request — routine once ROLE_MODELS folds several
    // nominals into one role — and the next resolution then re-selects a step
    // this request just watched wall. Re-paying it burned the attempt budget
    // and surfaced its raw error (hub 2026-09-25: Sol → Mistral 402 twice,
    // never reaching the healthy last step). Re-mark and re-resolve instead,
    // without calling the handler or consuming an attempt; `revisits` is capped
    // at the step count, so the loop stays bounded. #331 keys the guard by the
    // CONCRETE paid (a delegation that advanced serves a different concrete —
    // not a re-payment); the index-keyed Set would re-freeze it (see the loop).
    const triedConcretes = new Map<number, Set<string>>();
    let revisits = 0;
    // #1883: the concretes that refused THIS request on a window of a few hours.
    // The #263 revisit re-mark below has no body to read; without this memory it
    // would replace the short-window record with an ordinary one, a rung higher.
    const shortWindowConcretes = new Set<string>();
    // #609: a delegated concrete that failed in this request is followed by the
    // NEXT concrete of the target's path, on the SAME delegating step, before
    // the walk moves to the caller's next step or surfaces — a `role:` step
    // stands for the target's whole chain, not for the one concrete the
    // resolution happened to pick. One-shot override, consumed by the next
    // iteration; it rides outside the caller's attempt budget (`attempt--`,
    // like the #263 revisit), bounded by the target path's candidate count, and
    // excludes every concrete this request already paid on ANY step.
    type DelegationOverride = { stepIndex: number; concrete: string; owner: DelegationOwner };
    let delegationOverride: DelegationOverride | null = null;
    let delegationWalks = 0;
    let response: Response | undefined;
    // #299-B: one-shot bounded — a nominal transient overload walks to the
    // first servable cascade step at most ONCE per request, whatever the loop
    // does afterwards.
    let overloadWalked = false;
    // #431: cascade steps THIS request has skipped (context overflow / busy) —
    // request-scoped memory for both resolutions (handler swap + loop read),
    // so the walk advances past a step that cannot take the request instead of
    // re-paying it. Never contains the last index: a skip fires only when a
    // successor exists. Writes NO fleet state — no markStepFailed, no bucket
    // wall, no arm — the step is healthy, the request just does not fit.
    const skippedSteps = new Set<number>();
    // #1828: the subset of `skippedSteps` refused by provider CONTENT
    // MODERATION. Same walk (the successor serves this request), another
    // dwell: the refusal is about the request's text, not the step and not
    // the session, so both resolutions are told to leave the session's pin
    // exactly as it is — neither moved to the successor (#431's rule, right
    // for a step that cannot take this session) nor created for a session
    // that had none. Writes no fleet state either: no markStepFailed, no
    // bucket wall, no arm.
    const requestOnlySkips = new Set<number>();
    // #1998: the subset of `skippedSteps` the engine refused on the prompt's
    // IMAGE COUNT (#575, `reason=media`). Same walk as #431's (the successor
    // serves this request), another dwell: an image count is a property of the
    // REQUEST, not of the session, so a walk that skipped a step on this
    // request's images writes no pin — the session's next image-free request
    // resolves the skipped step again (and a pin that already sat there is
    // kept as it was). Measured on the hub 25/12: one image refused step 0
    // and the ordinary re-pin held the session on the paid successor for 968
    // requests (9 h 48). A walk that ALSO skipped a step for another reason
    // (context, busy) writes no pin either: the media-refused step may still
    // serve this session's image-free requests.
    const mediaSkips = new Set<number>();
    // #681: set when a context-skip has JUMPED this request into the sonnet
    // cascade. Single jump per request by construction (the target role is
    // always "sonnet", and the jump predicate excludes an already-sonnet walk),
    // so no ping-pong between cascades is possible. Threaded as roleOverride
    // into the handler construction so the swap and this loop resolve the SAME
    // role for every post-jump attempt.
    let cascadeRoleJumped = false;
    // #681: the target role's mapped nominal, captured at the jump — the only
    // label a post-jump NOMINAL serve can be announced under (an unarmed jump
    // records no cascade rung; without this the recorder no-ops and the banner
    // names the refusing origin step).
    let jumpNominal: string | undefined;
    const attemptStepForSession = async (
      target: { step: FailoverStep; stepIndex: number; concrete: string },
      serveOpts: {
        /** #2075 — the role under which this serve is recorded and announced. */
        role: FailoverRole;
        /** #1515 — the status the NOMINAL attempt ended with: the one fact a
         *  notice may state about why the walk opened. */
        triggerStatus: number;
        /** #2075 — write the walk hold when this attempt SERVES (the walk's
         *  case). A held request never writes a hold of its own. */
        holdOnServe?: boolean;
        /** #2075 — this serve is a WALK HOLD (the session is being kept on
         *  the step), not a one-shot walk: the notice says so. */
        hold?: boolean;
      }
    ): Promise<
      | { served: Response }
      | { served: null; status: number; errBody: string }
      | { served: null; budgetRefused: true }
      | { served: null; unroutable: true }
    > => {
      const serveRole = serveOpts.role;
      const triggerStatus = serveOpts.triggerStatus;
      const modelBeforeAttempt = body.model;
      // #654 r1 — the walk serves through the SAME endpoint budget as
      // the loop. A walk target carrying knobs is evaluated BEFORE the
      // call (on the hub, the budgeted vLLM endpoint is the haiku
      // cascade's step 0 — the first servable target of a haiku
      // overload walk, the exact traffic the budget exists to bound),
      // a refusal is a SKIP (zero calls, no state, advance to the next
      // servable step), and a served attempt commits its lease and
      // wraps its response — a walk-served request holding no lease
      // is the module's own "Σ lies low" failure.
      const walkBudgetPrefix = endpointPrefixOf(target.concrete);
      const walkBudget = walkBudgetPrefix
        ? evaluateEndpointTokenBudget(
            walkBudgetPrefix,
            body,
            { machine: machineHeader ?? undefined, session: sessionKey ?? undefined },
            process.env,
            Date.now(),
            (info) => logStderr(info)
          )
        : null;
      if (walkBudget?.refused) {
        log(
          `[Failover] WALK-SKIP ${serveRole} → ${target.concrete} reason=busy ${formatBudgetFacts(
            walkBudget.facts,
            true,
            walkBudget.reason
          )} — endpoint token budget (#654)`,
          true
        );
        return { served: null, budgetRefused: true };
      }
      let walkRelease: (() => void) | undefined;
      // #628 review (bloquant, classe #331): the delegation owner is
      // STATE-DEPENDENT — resolveRoleStep reads the target nominal's
      // bucket wall, and can arm it. Resolved AFTER the attempt, a wall
      // moved by another request during the round-trip would credit a
      // step that never served (a false recovery that brings a benched
      // step back). Resolve BEFORE the call, as `main` did, and credit
      // only when the resolved concrete is still the one attempted —
      // the guard also closes `main`'s residual window between
      // resolution and the call.
      const targetDelegation = target.step.roleRef
        ? resolveDelegationOwner(serveRole, target.step)
        : null;
      // #747 (b) / #1515: the walk's substitute gets the request-side
      // serving note like any substitute. The banner that announces it
      // is stripped from assistant history before the next upstream
      // call, so without this note the model that served a walk lost
      // the capability facts the #747 split promises (review of #1522,
      // blocking finding 2). Same mutate-before / restore-after pattern
      // as the loop's own attempt, scoped to THIS attempt: restored in
      // the `finally` unless the step served — a first target that
      // fails must not leave its note for the advance to stack a second
      // one on. The text is the banner's own (`buildWalkNoticeText`), so
      // the client and the serving model read the same facts.
      // #2004: the request-side note is OPT-IN
      // (`CLAUDISH_FAILOVER_REQUEST_NOTE=1`), default off.
      const systemBeforeNote = body.system;
      const walkServingNote = buildRequestWalkNote(
        clientRole ?? serveRole,
        target.step,
        target.stepIndex,
        { triggerStatus: triggerStatus },
        cascadeRoleJumped ? serveRole : undefined
      );
      if (walkServingNote) appendSystemNote(body, walkServingNote);
      // #1751: the persistence note on the walk's target too — the
      // concrete that serves is the walk's, and it is compared like
      // any other. Same lifetime as the walk's serving note: restored
      // below unless this step served. Gate off or an unlisted target
      // ⇒ nothing is appended (`applyPersistenceNote` reads the gate).
      const walkPersistenceApplied = applyPersistenceNote(body, target.concrete);
      // #2030: the compaction note on the walk's target too — same key
      // (the walk's concrete), same trigger (a condensation request),
      // same lifetime: restored below unless this step served.
      const messagesBeforeNote = body.messages;
      const walkAttemptStartedAtMs = Date.now();
      const walkCompactionNote = applyCompactionNote(body, target.concrete);
      let walkNoteServed = false;
      try {
        const targetHandler = await getHandlerForRequest(
          target.concrete,
          0,
          sessionKey,
          bucket,
          target.concrete
        );
        if (walkBudget) walkRelease = walkBudget.commit();
        // #317: the walk is a paid upstream attempt too — fresh token.
        openSessionBudgetAttempt(c.req.raw, machineHeader, sessionKey, process.env);
        // #1055 g2 — the walk feeds the lane ledger too. CR B1: keyed
        // on `requestedModel` (the admission's spelling), same reason
        // as the loop-site open above. CR3 B5: on the #654 budget-skip
        // → walk path this is the ONLY open — the loop-site open lives
        // in the `else` of `budgetSynthResponse`, and a budget-skipped
        // nominal never reaches it (pinned by route L10: without this
        // open, a lane behind a saturated endpoint budget would spend
        // through the walk with no ledger at all).
        openLaneBudgetAttempt(c.req.raw, c.req.header("x-claudish-lane") ?? null, requestedModel, process.env);
        // #1697 — the walk is a paid upstream attempt: the ledger's
        // routing hook, same publication as the loop's own attempt.
        beginAttempt(keyedRequestNumberFor(c.req), {
          role: serveRole ?? clientRole ?? null,
          step: target.stepIndex + 1,
          direction: target.step.direction ?? null,
        });
        const targetResp = await targetHandler.handle(c, body);
        // #1697 — the served object is recorded on the very Response the
        // route may hand back (after the budget wrap, which rebuilds it).
        const walkServed = (served: Response): Response => {
          const out = walkRelease ? withBudgetRelease(served, walkRelease) : served;
          producedResponse(keyedRequestNumberFor(c.req), out);
          return out;
        };
        // #1209 (2/2): the client left mid-attempt — the marked answer is
        // a NON-state. Mirror the served return's shape (the lease is
        // carried, so it is released with the bytes) but skip the success
        // bookkeeping: a step that answered nobody proved nothing.
        if (isClientGoneResponse(targetResp)) {
          return { served: walkServed(targetResp) };
        }
        if (targetResp.ok) {
          // #2075 (review, blocking): a HELD step that answers a step-skip is
          // NOT serving this request — the 200 shapes are refusals (the
          // context recovery turn, the content-refusal labeled turn) — and
          // the caller hands the request back to today's path, where the
          // NOMINAL serves it. Nothing of this attempt may survive that
          // hand-off:
          //  • no notice record — the nominal's own record is a no-op by
          //    design (`!step && !via` returns early), so a record written
          //    here would be the one the banner reads, naming a step that
          //    refused while the nominal served;
          //  • no notes on the body — the `finally` restores them only while
          //    `walkNoteServed` is false, so the nominal reads the request the
          //    client sent, not one annotated for the held step;
          //  • no success bookkeeping — a refusal is not a step's success.
          // The answer itself is still returned: the caller cancels it (it
          // carries the skip header the give-up line reports) and follows
          // today's path.
          const heldSkip = serveOpts.hold === true ? readStepSkip(targetResp) : null;
          if (heldSkip !== null) return { served: walkServed(targetResp) };
          walkNoteServed = true;
          // #1515: this request WAS substituted — the WALK served it —
          // and a substitution is announced (doctrine). The loop's own
          // record site sits below it; the walk mirrors it here so the
          // notice builders name the step that actually answered, and
          // the `walk` mark lets the notice builders announce a serve
          // that by #299 B's no-state contract left nothing armed —
          // with the status the nominal attempt ended with, the one
          // fact the text states about why. Role = the client's, as
          // everywhere: a post-jump walk records under the role the
          // client asked for, `via` naming the cascade that served.
          recordServedStepForNotices(
            c,
            clientRole ?? serveRole,
            target.step,
            target.stepIndex,
            cascadeRoleJumped ? serveRole : undefined,
            undefined,
            { walk: { triggerStatus: triggerStatus, hold: serveOpts.hold === true } }
          );
          // #2075 — the WALK HOLD: this session was served by a step, and
          // while the nominal bucket stays contended its next requests go
          // straight there — no nominal round-trip, no model switch, no
          // re-read of the conversation by a plan that just refused it.
          // The hold writes NO failure state of its own (no arm, no mark, no
          // wall, no dwell pin): it is a memory of where the session was
          // served, not a verdict on a provider. The expiry is fixed here,
          // at the walk — a later read never extends it. A step-skip answer
          // (`busy`, `context`, `media`, `content`) is the step REFUSING this
          // request — the 200 shapes arrive here as `ok` — so it writes no
          // hold either: a session is only ever held on a step that answered.
          if (serveOpts.holdOnServe && readStepSkip(targetResp) === null) {
            writeWalkHold({
              role: serveRole,
              bucket: bucket ?? "",
              session: sessionKey,
              stepIndex: target.stepIndex,
              concrete: target.concrete,
              triggerStatus,
              ttlMs: readWalkHoldMs(process.env),
              isLastRung: rule ? target.stepIndex === rule.steps.length - 1 : false,
              allowLastRung: walkHoldLastRungAllowed(process.env),
            });
          }
          // The step proved itself — mirror the loop's success
          // bookkeeping (a success resets a step's failure count; it
          // never arms).
          if (!target.step.roleRef) resetStepSuccess(serveRole, target.stepIndex);
          // #2064: a real answer only, as at the loop's own site.
          if (readStepSkip(targetResp) === null) {
            noteConcreteServed(target.concrete, walkAttemptStartedAtMs);
          }
          // Only credit the owner that actually served: a delegation
          // resolved to a different concrete (or to null ⇒ cannot
          // serve) during the round-trip must not lift a wall or reset
          // a step on a success it did not produce.
          if (targetDelegation && targetDelegation.concrete === target.concrete) {
            if (targetDelegation.owner.nominal) {
              // #367 (same class as the W19 bucketer): the walk's
              // delegated concrete is already concrete — classify, no
              // request-side re-mapping.
              const ownerBucket = await concreteStepBucketOf(targetDelegation.concrete);
              onNominalSuccess(targetDelegation.owner.role, ownerBucket);
            } else {
              resetStepSuccess(
                targetDelegation.owner.role,
                targetDelegation.owner.stepIndex
              );
            }
          }
          return { served: walkServed(targetResp) };
        }
        // Not ok: the step's own incident must not become the client's
        // answer, and its unread body is a connection held open for
        // nothing. READ it rather than cancelling it — the body is both
        // the classifier's input (#598) and the drain; the drained
        // bytes end the lease.
        const targetErrBody = await targetResp.text().catch(() => "");
        walkRelease?.();
        return { served: null, status: targetResp.status, errBody: targetErrBody };
      } catch (err) {
        // The attempt itself threw — no class, so no advance: the
        // original overload stands. The lease (if committed) ends here.
        walkRelease?.();
        // #769 — a RoutingError is NOT an attempt failure: the target
        // was unroutable at construction (no credential for its
        // provider on this host), zero upstream calls were paid.
        // Returned labelled so the caller advances like a budget
        // refusal instead of pinning the walk on a dead step.
        if (err instanceof RoutingError) {
          log(
            `[Failover] WALK-SKIP ${serveRole} → ${target.concrete} reason=unroutable — ${err.message} (#769)`,
            true // forceConsole — operational event, countable marker
          );
          return { served: null, unroutable: true };
        }
        return { served: null, status: 0, errBody: "" };
      } finally {
        body.model = modelBeforeAttempt;
        // #747 (b) / #1515: the note never outlives the attempt that
        // earned it — unless that attempt served. #1751: the
        // persistence note shares the lifetime (and the restore).
        if ((walkServingNote || walkPersistenceApplied) && !walkNoteServed) {
          body.system = systemBeforeNote;
        }
        // #2030: the compaction note shares that lifetime.
        if (walkCompactionNote && !walkNoteServed) body.messages = messagesBeforeNote;
      }
    };

    // ── #2075 — the WALK HOLD ────────────────────────────────────────────────
    // A session the walk served keeps that step while the nominal bucket is
    // still contended: its next requests go straight there, so the whole
    // conversation is not re-read by a model that just refused it (the
    // measured cost of a model change is ~4× the fresh tokens of a request
    // that stays — 18 407 against 564 on the hub's ledger).
    //
    // OFF by default: `CLAUDISH_FAILOVER_WALK_HOLD_MS` unset, empty, `0` or
    // not all digits ⇒ nothing differs from today, and the path below is
    // never entered. The hold writes NO failure state (no arm, no mark, no
    // wall, no dwell pin) — it is a memory of where the session was served,
    // not a verdict on a provider.
    //
    // It is read only while the contention is REAL: the nominal bucket must
    // have been refused for overload within the freshness window, by ANY
    // session. When the contention is over, the session goes back to the
    // nominal and the hold is dropped.
    const walkHoldMs = readWalkHoldMs(process.env);
    if (
      walkHoldMs > 0 &&
      role &&
      sessionKey &&
      bucket &&
      !noFailover &&
      !keylessNative &&
      !isLivenessProbe(c) &&
      // A session under an ARMED cascade never reads the hold: the cascade
      // is already substituting for that role, and the hold would compete
      // with it for the same request.
      !isFailoverActive(role, bucket)
    ) {
      const hold = readWalkHold(role, bucket, sessionKey);
      if (hold) {
        if (!nominalBucketContended(role, bucket, readWalkHoldFreshMs(process.env))) {
          // The contention is over — the next request goes back to the nominal.
          dropWalkHold(role, bucket, sessionKey);
        } else {
          // The held step must still be servable FOR THIS REQUEST: not
          // excluded for this machine, not benched, not walled, and not the
          // nominal's own bucket. The read-only resolver answers that; a step
          // that moved (a delegation re-pointed, a step skipped) is not the
          // held step any more, so the hold is dropped rather than serving a
          // stale target.
          const held = await resolveTransientStep(role, {
            bucketOf: concreteStepBucketOf,
            nominalBucket: bucket,
            afterStepIndex: hold.stepIndex - 1,
            machine: machineHeader,
          }).catch(() => null);
          if (!held || held.stepIndex !== hold.stepIndex) {
            dropWalkHold(role, bucket, sessionKey);
          } else {
            const heldServe = await attemptStepForSession(held, {
              role,
              triggerStatus: hold.triggerStatus,
              hold: true,
            });
            if (heldServe.served) {
              // #2075 point 5 — a step-skip answer (`busy`, `context`, `media`,
              // `content`) is the step REFUSING this request, and its 200
              // shapes (the context recovery turn, the content-refusal labeled
              // turn) reach here as `ok`: the skip header is the only mark that
              // tells them apart. The hold is dropped and the request follows
              // TODAY'S path (the loop re-attempts, nominal first) instead of
              // sitting on a step that just said no to it.
              const skip = readStepSkip(heldServe.served);
              if (skip === null) {
                log(
                  `[Failover] WALK-HOLD ${role} → ${held.concrete} (step ${held.stepIndex}) — served; the nominal bucket ${bucket} is still contended (HTTP ${hold.triggerStatus})`,
                  true // forceConsole — operational event, countable marker
                );
                return heldServe.served;
              }
              try {
                heldServe.served.body?.cancel();
              } catch {}
              dropWalkHold(role, bucket, sessionKey);
              log(
                `[Failover] WALK-HOLD-GIVE-UP ${role} → ${held.concrete} (step ${held.stepIndex}) — the step refused (skip ${skip.reason}); the request follows today's path`,
                true
              );
            } else {
              // The held step refused (it failed): the hold is dropped and the
              // request follows TODAY'S path — nominal first — with no state
              // written by the hold.
              dropWalkHold(role, bucket, sessionKey);
              const refused = "status" in heldServe ? `HTTP ${heldServe.status}` : "refused";
              log(
                `[Failover] WALK-HOLD-GIVE-UP ${role} → ${held.concrete} (step ${held.stepIndex}) — the step refused (${refused}); the request follows today's path`,
                true
              );
            }
          }
        }
      }
    }
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // #1905 (review P2): each attempt starts with no announced-reset note. The
      // native handler of THIS attempt writes it and the arm of THIS attempt's
      // refusal reads it (below); dropped here it can never be inherited by the
      // next step — a delegated nominal that is not native answers a 402 that
      // must wall on the ladder, not lift at the native 429's reset.
      clearAnnouncedWallReset(c.req.raw);
      // #609: an override attempt serves the walk's concrete verbatim (the
      // #299-B forceTarget seam) and reads no failover state — the walk chose
      // the step and the concrete, a re-resolution would hand the dead one back.
      // Typed read: the only writer is the walkDelegatedTarget closure below, which
      // control-flow narrowing cannot see (it would narrow this to `null`).
      const override = delegationOverride as DelegationOverride | null;
      delegationOverride = null;
      // #769: resolve BEFORE building the handler. A RoutingError thrown at
      // handler construction (an explicit provider@model the host cannot route
      // — no credential, no custom endpoint) must be attributable to the step
      // it belongs to, and the catch below needs `resolved` and `delegation`
      // to skip forward instead of surfacing a terminal 400. Same source of
      // truth as the swap inside getHandlerForRequest (the walk's contract
      // above): nothing mutates between these synchronous reads.
      // #1490 — which candidate an override machine's attempt serves, read from
      // failover state per attempt (an attempt arms). Null for every other
      // request, for a keyless native one (it is never substituted, #412), and
      // on a #609 delegation override (the walk chose the concrete).
      const mnPhase = (() => {
        if (override || !machineNominal || !role || keylessNative) return null;
        const phase = machineNominalPhaseOf(machineNominal, role, bucket);
        // An override this host cannot route is skipped for the rest of THIS
        // request's walk — the fleet nominal takes its place (`fleet` exists
        // only with that bucket free, which the phase just established).
        return phase === "nominal" && machineNominalUnroutable ? "fleet" : phase;
      })();
      // #1839: an opted-out request never takes the fleet nominal in place of
      // its machine's own (#1490's first substitute is a substitution too).
      const servingFleetNominal = mnPhase === "fleet" && !noFailover;
      if (noFailover && role && !override) {
        // #1839 — the request's own nominal is walled and it renounced the
        // cascade: refused HERE, labeled, with no upstream call and no state
        // written (the wall is fleet state another request armed; this one
        // neither walks past it nor re-probes through it). Its own nominal is
        // the machine override's bucket when one applies (#1490), else the
        // request's. Walls only (`armExempt`): under a config arm the nominal
        // is not measured down, so it is called and answers for itself.
        const ownBucket = machineNominal ? machineNominal.bucket : bucket;
        if (ownBucket !== undefined && isFailoverActive(role, ownBucket, true)) {
          log(
            `[Failover] NO-FAILOVER ${role} [${ownBucket}] — nominal ${requestedModel} walled; refused locally (HTTP 429), no upstream call (#1839)`,
            true // forceConsole — operational event, countable marker
          );
          return noFailoverRefusalResponse(requestedModel);
        }
      }
      const resolved =
        override && rule
          ? { step: rule.steps[override.stepIndex], stepIndex: override.stepIndex }
          : servingFleetNominal
            ? { step: fleetNominalStep(machineNominal!.fleetTarget), stepIndex: -1 }
            : role && !keylessNative && !noFailover
              ? resolveFailoverTargetForSession(
                  role,
                  sessionKey,
                  bucket,
                  skippedSteps,
                  machineHeader,
                  requestedModel,
                  requestOnlySkips,
                  mediaSkips
                )
              : { step: null, stepIndex: -1 };
      const { stepIndex } = resolved;
      // #1490: a fleet-nominal serve is nominal-CLASS (no rung, never pinned —
      // its phase is derived from the walls, so every request of the machine
      // flips back the moment the override's bucket reopens). Its bookkeeping
      // keys on the fleet nominal's OWN bucket: a refusal there walls that
      // meter, a success there is that meter's verified recovery. Every other
      // attempt keeps `bucket`.
      const attemptBucket = servingFleetNominal ? machineNominal!.fleetBucket : bucket;
      // #274 (review 29/09): when this attempt serves a role-step's DELEGATION,
      // the concrete model belongs to another cascade, and failover bookkeeping
      // must reach the OWNING side — a delegated wall of the target's nominal
      // arms the target's bucket, a delegated wall of the target's step marks
      // that step. The owning coordinate comes from the RESOLUTION itself
      // (resolveDelegationOwner): the first cut derived it by comparing the
      // concrete target to the DELEGATING role's own nominal (never equal — a
      // role's nominal never appears in its own cascade) and by reverse
      // target→step lookup (which finds the delegating step back, since a
      // role-step's `target` is refreshed in place). Null for model steps and
      // the nominal attempt — no owning side to record.
      const delegation = override
        ? { concrete: override.concrete, owner: override.owner }
        : role && resolved.step?.roleRef
          ? resolveDelegationOwner(role, resolved.step)
          : null;
      // #609: arm the next delegated concrete for THIS step, if the target's
      // path still has one this request has not paid. True = the caller
      // `continue`s (after draining the failed body); false = today's walk.
      const walkDelegatedTarget = (): boolean => {
        if (!role || !delegation || !resolved.step?.roleRef || stepIndex < 0) return false;
        if (delegationWalks >= delegationCandidateBound(resolved.step)) return false;
        const paid = new Set<string>();
        for (const set of triedConcretes.values()) for (const x of set) paid.add(x);
        const next = resolveDelegationExcluding(resolved.step, paid);
        if (!next) return false;
        delegationWalks++;
        delegationOverride = { stepIndex, concrete: next.concrete, owner: next.owner };
        log(
          `[Failover] DELEGATION-WALK ${role}[${stepIndex}] — ${delegation.concrete} failed in this request; ` +
            `trying ${next.concrete} (${next.owner.role} ${next.owner.nominal ? "nominal" : `step ${next.owner.stepIndex}`})`,
          true // forceConsole — operational event, countable marker
        );
        return true;
      };
      // #769 — an unroutable cascade step skips forward, like the #431 family:
      // the step is HEALTHY (no upstream answered — construction threw before
      // any call), the host just cannot route it, so no markStepFailed, no
      // bucket wall, no arm, no pin — the walk continues on the next step. The
      // discriminator is WHO named the target: stepIndex >= 0 (the cascade
      // named it) → skip; -1 (the CLIENT named it) → the throw stands
      // (terminal 400 + env-var hint, unchanged).
      let handler: Awaited<ReturnType<typeof getHandlerForRequest>>;
      try {
        handler = override
          ? await getHandlerForRequest(override.concrete, 0, sessionKey, bucket, override.concrete)
          : servingFleetNominal
            ? // #1490: the fleet nominal verbatim (the #299-B forceTarget seam) —
              // the 2a swap would read the override's wall and jump to a cascade
              // step, past the candidate that outranks it, and pin the session there.
              await getHandlerForRequest(
                machineNominal!.fleetTarget,
                0,
                sessionKey,
                bucket,
                machineNominal!.fleetTarget
              )
            : await getHandlerForRequest(
              requestedModel,
              0,
              sessionKey,
              bucket,
              undefined,
              // #1839: an opted-out request takes the same swap suppression as
              // the keyless one — the handler is built for its OWN nominal,
              // and the 2a swap's resolution (which writes the #91 dwell pin)
              // never runs for it.
              keylessNative || noFailover,
              skippedSteps,
              machineHeader,
              // #681: post-jump attempts are sonnet attempts end to end — the
              // nominal mapping and the 2a swap must resolve the TARGET role.
              // (role cannot be null here once jumped — the jump assigned it.)
              cascadeRoleJumped && role ? role : undefined,
              // #1427: the scoped key's pin survives this re-resolution.
              scopedPin,
              // #1828: content-skipped steps — the swap leaves the pin alone.
              requestOnlySkips,
              nominalMachine,
              // #1998: a walk with a media skip writes no pin — the swap must agree.
              mediaSkips
            );
      } catch (err) {
        // #1490: a machine override this host cannot route (no credential for its
        // provider, no custom endpoint) is not the machine's role dying — the
        // operator pointed one machine at a model this particular host cannot
        // serve (an AUTONOMOUS sidecar is the measured shape). Construction
        // threw before any call: skip it like an unroutable step (#769) — no
        // mark, no wall, no arm — and let the fleet nominal answer, announced.
        // The attempt is SPENT, not refunded: the override's slot of the
        // machine's walk is the one it would have used, and a refund would let
        // a mis-set flag re-enter this branch until the loop's bound.
        if (
          err instanceof RoutingError &&
          machineNominal &&
          mnPhase === "nominal" &&
          stepIndex === -1 &&
          role
        ) {
          machineNominalUnroutable = true;
          log(
            `[Nominal] SKIP machine override ${machineNominal.target} for ${role}@${machineHeader ?? "?"} — unroutable on this host: ${err.message} — the fleet nominal serves, announced (#1490)`,
            true // forceConsole — operational event, countable marker
          );
          continue;
        }
        if (!(err instanceof RoutingError) || !role || stepIndex < 0 || !rule) throw err;
        const concrete = delegation?.concrete ?? resolved.step?.target ?? requestedModel;
        // The dead concrete was never PAID (construction threw before any
        // call), and `triedConcretes` is written only after a construction
        // succeeded — so without this entry the #609 walk's exclusion set
        // does not know it, `resolveDelegationExcluding` re-offers the same
        // unroutable concrete (with `attempt--`) until the candidate bound
        // is hit, and only then skips the step: the delegation's own
        // routable steps are never tried (R1, measured 31/10). Harmless to
        // the #331 revisit guard below: a concrete that cannot be built
        // never reaches the serve path that guard conditions on.
        let excluded = triedConcretes.get(stepIndex);
        if (!excluded) {
          excluded = new Set<string>();
          triedConcretes.set(stepIndex, excluded);
        }
        excluded.add(concrete);
        // A delegation path may hold another routable concrete — try it first
        // (#609 semantics; the next iteration re-enters this try on the
        // override and skips again if that one is unroutable too).
        if (walkDelegatedTarget()) {
          attempt--;
          continue;
        }
        const canSkipStep =
          stepIndex < rule.steps.length - 1 && attempt + 1 < maxAttempts && !stepSkipDisabled();
        if (canSkipStep) {
          log(
            `[Failover] SKIP ${role}[${stepIndex}] reason=unroutable ${concrete} — advancing to next step, no failure mark (#769)`,
            true // forceConsole — operational event, countable marker (#431/#769)
          );
          skippedSteps.add(stepIndex);
          continue;
        }
        // Last step (or no routable successor): refuse in the labelled
        // overload form — the cascade has no routable step on THIS host, and
        // a bare routing 400 would read as a client error for a host-local
        // routing gap. Same wire shape as the budget-synth 529 above.
        log(
          `[Failover] STEP-UNROUTABLE ${role}[${stepIndex}] ${concrete} — last step, no routable successor (#769)`,
          true // forceConsole — operational event, countable marker
        );
        return new Response(
          JSON.stringify(
            wrapAnthropicError(
              529,
              `Cascade ${role} has no routable step on this host — ${concrete}: ${err.message}`,
              "overloaded_error"
            )
          ),
          {
            status: 529,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "2",
              "x-claudish-step-skip": encodeStepSkipHeader("unroutable", concrete),
            },
          }
        );
      }
      // #331: the #263 revisit guard is keyed by the CONCRETE this request
      // already paid on that step, not by the step index alone. A role-step
      // whose delegation has ADVANCED resolves a different concrete — serving
      // it is not a re-payment of the wall this request watched (the index-keyed
      // form re-marked such a step WITHOUT a concrete, re-freezing it for the
      // full backoff — the intra-request half of the 24 h freeze). The same
      // concrete re-selected after a concurrent clear keeps the #263 semantics
      // — re-mark and re-resolve. #331 (review 06/10, point 2): the re-mark
      // CARRIES the concrete — it changes nothing intra-request (nothing
      // succeeded in between, so the delegation cannot move and the record
      // binds identically), but a record WITHOUT one binds a role-step for its
      // whole backoff (up to 24 h) however far the delegation advances LATER
      // — the revisit path re-opening the freeze #331 closed.
      const attemptConcreteNow = delegation?.concrete ?? resolved.step?.target;
      if (
        role &&
        stepIndex >= 0 &&
        attemptConcreteNow !== undefined &&
        triedConcretes.get(stepIndex)?.has(attemptConcreteNow) &&
        revisits < (rule?.steps.length ?? 0)
      ) {
        revisits++;
        markStepFailed(role, stepIndex, `re-selected after a concurrent clear — already failed in this request`, undefined, {
          concrete: attemptConcreteNow,
          shortWindow: shortWindowConcretes.has(attemptConcreteNow),
        });
        attempt--;
        continue;
      }
      if (stepIndex >= 0 && attemptConcreteNow !== undefined) {
        let paid = triedConcretes.get(stepIndex);
        if (!paid) {
          paid = new Set<string>();
          triedConcretes.set(stepIndex, paid);
        }
        paid.add(attemptConcreteNow);
      }
      // #412 — the keyless exemption admits, this decides. A request admitted
      // without a credential of its own may only be served by the native
      // passthrough (which spends the CLIENT's Anthropic-shaped credential).
      // Every other resolution spends one the caller does not hold: a modelMap
      // reroute, a routing entry, a custom endpoint, a cascade step, the
      // one-shot overload walk, the vision fallback. Placed HERE — after the
      // revisit guard's `continue`s and before the pin mutates the body — so it
      // runs only on an attempt that would actually be served.
      //
      // Refuse BEFORE any upstream fetch. Two shapes, deliberately different:
      //   - nothing answered yet ⇒ labeled 401. The request never had a right
      //     to this lane;
      //   - a prior native attempt already answered (attempt 0 was NativeHandler
      //     and came back non-ok) ⇒ surface THAT. On a walled native bucket the
      //     honest answer to the client is their own 429 — their meter is the
      //     exhausted one — not a 401 blaming the key they never needed.
      if (isKeylessExempt(c.req.raw) && !(handler instanceof NativeHandler)) {
        // #412 (review ai-01 08/10, point 4): name a CONCRETE, non-secret lane,
        // never the handler class alone — `ComposedHandler` as the lane says
        // nothing about which credential the request resolved to, and an
        // operator reading the marker needs the target (`glm-5.3`,
        // `frognano-4b`) to know what would have been spent.
        // #1490: machine-aware — the lane this machine's request would spend is
        // its override's, not the fleet nominal's.
        const lane =
          resolved.step?.target ?? resolveNominalTarget(requestedModel, undefined, nominalMachine).target;
        if (response) return response;
        logStderr(
          `[ProxyAuth] keyless request for ${requestedModel} resolves to a server-held credential (${lane}) — refused, zero upstream fetch`
        );
        return c.json(
          wrapAnthropicError(401, keylessRefusalMessage(requestedModel, lane), "authentication_error"),
          401
        );
      }
      // Native-lane version pin. Applied HERE rather than at the route, because the
      // cascade re-resolves the handler every attempt: only the attempt that actually
      // lands on NativeHandler may carry a bare Anthropic id, and a later attempt is a
      // budget provider that must see the body untouched. Restored on failure so the
      // mutation can never outlive the attempt that earned it (ComposedHandler reads
      // payload.model for its `originalModel` telemetry).
      // #1916: the wire carries the model THIS attempt serves. A step, a delegation
      // (`role:opus` on a native Opus) and the fleet nominal name it themselves; on
      // the request's own nominal it is the machine's, when it has one, else the
      // fleet mapping's.
      const attemptTarget =
        attemptConcreteNow ??
        machineNominalForRequest(cascadeRoleJumped && role ? role : requestedModel, nominalMachine);
      const attemptStartedAtMs = Date.now();
      const pinnedModel = handler instanceof NativeHandler
        ? resolveNativeModelPin(body.model, modelMap, process.env, attemptTarget)
        : undefined;
      const modelBeforePin = body.model;
      if (pinnedModel) {
        const pinSource =
          explicitNativeModel(modelBeforePin) !== undefined
            ? "explicit native id"
            : attemptConcreteNow !== undefined
              ? "cascade target"
              : attemptTarget !== undefined
                ? "machine nominal"
                : "modelMap role target";
        log(`[Proxy] native pin: '${modelBeforePin}' → '${pinnedModel}' (${pinSource})`, true);
        body.model = pinnedModel;
      }
      // #431 AC3: arm the bounded busy wait for THIS attempt only — a cascade
      // step (stepIndex >= 0) skips forward when the endpoint limiter stays
      // full past the knob; the nominal keeps its unbounded FIFO (AC3: "the
      // nominal path keeps its current behavior"). Marked here, after the
      // guards that `continue`/return, so only an attempt that will actually
      // be served pays for the marking. The kill switch gates it: off = no
      // bound anywhere, today's behavior.
      //
      // CR S2/S3: the bound applies to a NON-LAST step only — on the last step
      // (and on the nominal) the 529-skip has no successor to advance to, so a
      // bound there converts a long-but-finite queue wait into an empty-skip
      // surface. The unbounded re-mark (0) matters for the SAME request: the
      // marking is per-ATTEMPT state on the Context, and an earlier attempt of
      // this request may have already set a bound that must not survive into
      // the final attempt.
      if (role && !stepSkipDisabled()) {
        if (rule != null && stepIndex >= 0 && stepIndex < rule.steps.length - 1) {
          markCascadeStepAttempt(c, readStepBusyWaitMs());
          markStepSkipEligible(c, true); // #679 — patient-backoff exemption
        } else {
          markCascadeStepAttempt(c, 0);
          markStepSkipEligible(c, false);
        }
      } else if (role) {
        // #1111 — kill switch off: the busy-wire markings stay off (today's
        // behavior — the refusal MARKS the step), but the patience exemption
        // still needs the attempt's step-ness. Without this, a non-last
        // step's plain 1302 would pay the ~5-minute patient backoff before
        // producing the very mark the switch was asked to restore
        // (step-skip.ts: the step's whole job is to yield in seconds).
        // isStepSkipEligible's only reader is composed-handler's patience
        // gate; the skip itself is gated elsewhere, by the switch.
        markStepSkipEligible(
          c,
          rule != null && stepIndex >= 0 && stepIndex < rule.steps.length - 1
        );
      }
      // #1111 × #1109: a plain 1302 on the nominal of a walk-armed cascade
      // belongs to the #781 walk (seconds), so composed-handler's patience
      // yields. Mirror the walk's own PRE-response guards (nominal attempt,
      // steps exist, native and keyless lanes excluded); kill switches are
      // read by the walk predicate itself — with the walk off, its contract
      // (K1302g) is the bare 429 again, and patience must not re-enter.
      markCascadeWalkEligible(
        c,
        role != null &&
          stepIndex === -1 &&
          rule != null &&
          rule.steps.length > 0 &&
          !keylessNative &&
          !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`),
        async () => {
          // #1839: an opted-out request never waits for the #1477 patience
          // either — its nominal's refusal is the answer, returned at once.
          if (noFailover) return true;
          if (!role || !rule) return false;
          const target = await resolveTransientStep(role, {
            bucketOf: concreteStepBucketOf,
            nominalBucket: attemptBucket ?? undefined,
            machine: machineHeader,
          });
          return target != null && target.stepIndex < rule.steps.length - 1;
        }
      );
      // #654 — in-flight token budget per endpoint, evaluated BEFORE the
      // upstream call: a local engine saturates on CONTEXT, not request count
      // (six ~200K-token bodies ≈ 1.2M KV against 750,747 available — measured
      // 2026-10-24, engine-side). The budget rides the #431 `busy` skip wire,
      // never the failure path. Inert unless the endpoint carries its knobs
      // (AC1); estimator bytes/3.5 (AC3); an identical resubmission REPLACES
      // its predecessor's estimate instead of adding one (AC5, arbitrated
      // 24/10 — a budget counting the measured 56% client echo as fresh
      // demand would trip on its own echo and divert a lane that has room).
      // A refusal only ever DIVERTS: a non-last step advances (skip semantics
      // — no mark, no wall, no arm, engine never sees the request); the
      // nominal synthesizes the same 529 the bounded busy wait produces and
      // lets the #299-B walk machinery own the diversion; a lane with no
      // diversion (last step, unconfigured role, walk off) serves anyway —
      // the budget bounds admission, it never refuses a servable request.
      const budgetPrefix = endpointPrefixOf(
        attemptConcreteNow ??
          (stepIndex === -1
            ? // #1490: an override machine's nominal attempt calls ITS endpoint.
              machineNominal && !cascadeRoleJumped
              ? machineNominal.target
              : resolveNominalTarget(requestedModel, scopedPin).target
            : undefined)
      );
      const budgetDecision = budgetPrefix
        ? evaluateEndpointTokenBudget(
            budgetPrefix,
            body,
            { machine: machineHeader ?? undefined, session: sessionKey ?? undefined },
            process.env,
            Date.now(),
            (info) => logStderr(info)
          )
        : null;
      let releaseBudget: (() => void) | undefined;
      let budgetSynthResponse: Response | undefined;
      if (budgetDecision) {
        const budgetDetail = formatBudgetFacts(
          budgetDecision.facts,
          budgetDecision.refused,
          budgetDecision.reason
        );
        if (budgetDecision.facts.resubmit >= 2) {
          log(
            `[EndpointBudget] ${budgetPrefix} resubmit=${budgetDecision.facts.resubmit} in flight (${budgetDetail}) — estimate replaces its predecessor (#654 AC5)`,
            true // forceConsole — operational event, countable marker (AC5b)
          );
        }
        if (budgetDecision.refused) {
          const canSkipStep =
            role != null &&
            rule != null &&
            stepIndex >= 0 &&
            stepIndex < rule.steps.length - 1 &&
            attempt + 1 < maxAttempts &&
            !stepSkipDisabled();
          if (canSkipStep) {
            log(
              `[Failover] SKIP ${role}[${stepIndex}] reason=busy ${budgetDetail} ` +
                `(${attemptConcreteNow ?? "?"}) — advancing to next step, no failure mark (endpoint token budget #654)`,
              true // forceConsole — operational event (#431/#654)
            );
            skippedSteps.add(stepIndex);
            continue;
          }
          const canWalkNominal =
            role != null &&
            stepIndex === -1 &&
            rule != null &&
            rule.steps.length > 0 &&
            !keylessNative &&
            !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`) &&
            (process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK || "").trim() !== "0";
          if (canWalkNominal) {
            // Same wire shape as ComposedHandler's bounded busy 529: the
            // #299-B walk block below picks it up (`isOverloadWalkClass` on
            // the 529), diverts one-shot to the first servable step, writes
            // no state — and when nothing is servable it surfaces this 529,
            // which the client retries on its own.
            log(
              `[Failover] budget-skip nominal ${requestedModel} (${budgetDetail}) — overload-class diversion (#654)`,
              true // forceConsole — operational event
            );
            budgetSynthResponse = new Response(
              JSON.stringify(
                wrapAnthropicError(
                  529,
                  `${budgetPrefix} busy — in-flight token budget exceeded (${budgetDetail})`,
                  "overloaded_error"
                )
              ),
              {
                status: 529,
                headers: {
                  "Content-Type": "application/json",
                  "Retry-After": "2",
                  "x-claudish-step-skip": encodeStepSkipHeader("busy", budgetDetail),
                },
              }
            );
          } else {
            logStderr(
              `[EndpointBudget] ${budgetPrefix} over budget with no diversion — serving anyway (${budgetDetail})`
            );
          }
        }
      }
      // #317: FRESH attempt token per upstream attempt — the usage sink keys
      // the max-ledger on it, and two paid attempts of one request must land
      // in two slots or the second under-counts. No-op when both bars are off.
      // The budget synth path (nominal → 529 for the walk block) must NOT
      // reach the handler — the engine never sees a refused attempt (AC2).
      // NB: `response` outlives the iteration (declared above the loop), so
      // the gate here is the LOCAL flag, never `response` truthiness — a
      // previous iteration's cancelled skip response is stale state.
      // #1751: did THIS attempt append the persistence note? Declared at the
      // iteration's level because a #431 skip answers HTTP 200 — the skip block
      // below (outside the `else`) must be able to take the note back.
      // #1808 (b): the OVERFLOW bound THIS attempt's nominal wait was armed
      // with (0 = not armed). Declared at the iteration's level for the same
      // reason: the walk block below, outside the `else`, reads it after the
      // attempt. It gates the overflow with the response's own token
      // (`isNominalQueueExpiry`, review R1): the response must be the queue's
      // answer, never an upstream's overload reaching the same block.
      let nominalOverflowMs = 0;
      let persistenceApplied = false;
      // #1773: what `system` was before THIS attempt's notes — the #747 serving
      // note and/or the persistence note — or null when it appended none.
      // Hoisted for the same reason as `persistenceApplied`: the #431 skip
      // block below (outside the `else`) restores through it. An object, not a
      // bare value: `undefined` is a legitimate "before" (a request with no
      // `system`), and must not read as "nothing to restore".
      let systemBeforeNotes: { restoreTo: unknown } | null = null;
      // #2030: what `messages` was before THIS attempt's compaction note, or
      // null when it appended none. Iteration-level for the same two reasons:
      // the attempt's own failure restore and the #431 skip block below (a
      // skip answers 200) both hand the client's messages back to the next
      // attempt. An object for the same cause as `systemBeforeNotes`.
      let compactionNoteRestore: { restoreTo: unknown } | null = null;
      if (budgetSynthResponse) {
        response = budgetSynthResponse;
      } else {
        // ── #1505 — the LAST-step throughput cap (DISARMED by default) ──────
        // A walled cascade lands every request of the wall on its last step
        // (measured 06/12: ×4.5–×6 arrivals on `ds@deepseek-flash` the moment
        // the z.ai nominal walled, because PAYG released the GLM latency the
        // agent loops were bound by). With a cap armed for this role's last
        // step, the attempt reserves a slot at the configured rate and waits
        // for it — bounded, abort-aware, BEFORE any upstream call (nothing
        // client-visible was emitted; the first-event watchdog starts with the
        // response). Unset ⇒ `readLastStepCap` returns null on the kill-switch
        // read alone: no added routing decision, no added bytes.
        const lastCap =
          role != null && rule != null && stepIndex >= 0 && stepIndex === rule.steps.length - 1
            ? readLastStepCap(role, attemptConcreteNow, stepIndex, rule.steps.length)
            : null;
        // #1239 — a probe forgoes EVERY wait, this one included. A probe
        // carries its own 90 s bound where the clamp here is 600 s, and it
        // would read a 529 we sent without any upstream answer as a hang (the
        // marked-5xx rule reads only a provider's own refusal). So a probe is
        // served UNCAPPED — no slot reserved, no bound 529 — and the skip is
        // countable. The rule is per request: every other request in the same
        // minute keeps the full cap.
        const probeRequest = lastCap != null && isLivenessProbe(c);
        if (probeRequest) {
          log(
            `[Failover] LAST-CAP ${role}[${stepIndex}] (${attemptConcreteNow}) skipped — liveness probe (#1505)`,
            true // forceConsole — operational event, countable marker
          );
        }
        if (lastCap && !probeRequest) {
          const slot = await acquireLastStepCapSlot(lastCap, syncClientAbortSignal(c, body));
          if (slot.outcome === "aborted") {
            // #1209 class: a departed client's answer is a NON-state — the
            // marked turn (shared/client-gone.ts), which the loop's
            // isClientGoneResponse guard returns before any bookkeeping.
            log(
              `[Failover] LAST-CAP ${role}[${stepIndex}] (${attemptConcreteNow}) — client left ${slot.waitedMs}ms into the wait, slot released, no upstream call (#1505)`,
              true // forceConsole — operational event, countable marker
            );
            return buildClientGoneResponse(requestedModel);
          }
          if (slot.outcome === "bound") {
            // Past the bound the request is answered the way #1477 answers:
            // 529 overloaded_error, retry shortly. The wording names the CAP,
            // never a quota (isQuotaExhaustion must not match it — pinned by
            // the route test), and the step keeps its health: no
            // markStepFailed, no wall, no arm — the throttle is OURS, not the
            // step's.
            log(
              `[Failover] LAST-CAP ${role}[${stepIndex}] (${attemptConcreteNow}) would wait ${slot.requiredWaitMs}ms > bound ${lastCap.maxWaitMs}ms at ${lastCap.rpm}/min — answering 529 (#1505)`,
              true // forceConsole — operational event, countable marker
            );
            return new Response(
              JSON.stringify(
                wrapAnthropicError(
                  529,
                  `Cascade ${role} last step ${attemptConcreteNow} is throughput-capped at ${lastCap.rpm} req/min — its slot is ${slot.requiredWaitMs}ms out, past the ${lastCap.maxWaitMs}ms bound; retry shortly (#1505)`,
                  "overloaded_error"
                )
              ),
              {
                status: 529,
                headers: {
                  "Content-Type": "application/json",
                  "Retry-After": "5",
                  "x-claudish-last-cap": `${attemptConcreteNow}; rpm=${lastCap.rpm}; bound=${lastCap.maxWaitMs}ms; wait=${slot.requiredWaitMs}ms`,
                },
              }
            );
          }
          if (slot.waitedMs > 0) {
            log(
              `[Failover] LAST-CAP ${role}[${stepIndex}] (${attemptConcreteNow}) waited ${slot.waitedMs}ms at ${lastCap.rpm}/min — serving (#1505)`,
              true // forceConsole — operational event, countable marker
            );
          }
        }
        if (budgetDecision) releaseBudget = budgetDecision.commit();
        openSessionBudgetAttempt(c.req.raw, machineHeader, sessionKey, process.env);
        // #1055 g2 — the same attempt feeds the lane ledger (inert without a
        // lane header AND a bar for this (lane, model)). CR B1: keyed on
        // `requestedModel` (what the ADMISSION read), never `body.model` — the
        // #218 native pin rewrites body.model to the pinned version BEFORE this
        // site, and the two spellings would split the ledger key: consumption
        // booked under `claude-haiku-5-1` while admission looks up `claude-haiku-5`
        // (measured 200,200,200 against a bar of 700). CR3 B5: this open sits
        // in the `else` of `budgetSynthResponse` — a #654 budget-skipped
        // nominal NEVER reaches it, which is why the walk-site open is the
        // only ledger attach on that path (route L10 pins it).
        openLaneBudgetAttempt(c.req.raw, c.req.header("x-claudish-lane") ?? null, requestedModel, process.env);
        // #747 (b): while a SUBSTITUTE serves, it learns its capability delta
        // from the request side — appended to the top-level `system` of every
        // such request (the banners are stripped from history, and the
        // in-content banner fires once per depth for the HUMAN). Computed and
        // applied HERE, around the upstream call only: the budget-skip and
        // walk paths below `continue` without paying the handler, and a note
        // applied before them would leak into the next attempt's
        // `systemBeforeNote` and double-append. Same mutate-before /
        // restore-on-failure pattern as the native pin above — the mutation
        // never outlives the attempt that earned it. Nominal attempts
        // (stepIndex -1) carry no note.
        // #2004: the note is OPT-IN (`CLAUDISH_FAILOVER_REQUEST_NOTE=1`); the
        // default is OFF — a small model copies the note and each copy becomes
        // an imitation source (26/12). The client-visible banner and the
        // condensation notice are unchanged.
        // #1490: the exception is a fleet nominal standing in for a machine's
        // own — nominal-class by index, a substitution by fact: it carries the
        // note like any substitute.
        const servingNote =
          role && resolved.step
            ? servingFleetNominal && machineNominal
              ? buildRequestServingNote(
                  role,
                  resolved.step,
                  stepIndex,
                  bucket,
                  { target: machineNominal.target, label: machineNominal.target }
                )
              : stepIndex >= 0
                ? buildRequestServingNote(role, resolved.step, stepIndex, bucket)
                : null
            : null;
        const systemBeforeNote = body.system;
        if (servingNote) appendSystemNote(body, servingNote);
        // #1751: the persistence note, LAST in `system` — after any serving
        // note, so the two compose. Keyed on the CONCRETE this attempt serves,
        // never on a role and never on the id the client asked for: a step,
        // a delegation override and a machine nominal are `attemptConcreteNow`;
        // the nominal is what the handler resolves for this attempt (role
        // mapping, scoped pin, machine override, #681 jump — the same inputs
        // `getHandlerForRequest` receives below). Same mutate-before /
        // restore-on-failure lifetime as the serving note: the note never
        // outlives the attempt that earned it. Gate off ⇒ nothing is computed.
        if (persistenceNoteArmed()) {
          persistenceApplied = applyPersistenceNote(
            body,
            attemptConcreteNow ??
              resolveNominalTarget(
                cascadeRoleJumped && role ? role : requestedModel,
                scopedPin,
                nominalMachine
              ).target
          );
        }
        // Both notes are applied: from here the skip path below can restore.
        if (servingNote || persistenceApplied) systemBeforeNotes = { restoreTo: systemBeforeNote };
        // #2030: the compaction note — a condensation request only, on a listed
        // served concrete. Same key as the persistence note (the concrete this
        // attempt serves), same lifetime: restored below when the attempt
        // fails or skips, so the next attempt never inherits it. It edits the
        // last user message, not `system`, hence its own restore holder.
        if (compactionNoteArmed()) {
          compactionNoteRestore = applyCompactionNote(
            body,
            attemptConcreteNow ??
              resolveNominalTarget(
                cascadeRoleJumped && role ? role : requestedModel,
                scopedPin,
                nominalMachine
              ).target
          );
        }
        // #1259 C — read the tag BEFORE the attempt, write the Context AFTER it:
        // the entry then describes the attempt whose response goes back. A
        // reroute that failed is cleared here, so a later cascade step that
        // serves is never announced as a substitution that did not happen.
        const nativeSubstitution = nativeSubstitutionOfHandler(handler);
        // #1651 — the role NOMINAL's slot wait is bounded by
        // CLAUDISH_NOMINAL_QUEUE_WAIT_MS (read per request; 0/unset = the
        // unbounded FIFO). Marked around THIS call only and cleared in the
        // finally: the #299-B walk below reuses the same Context for its step,
        // whose bound is #431's (or none), never the nominal's. Role-less
        // callers keep the unbounded FIFO — a notebook or SDK client with a
        // long deadline must not start receiving 529s it never asked for.
        //
        // #1808 (b) — the OVERFLOW bound, armed only where it can be honoured.
        // CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS (read per request; unset or 0
        // = off, and nothing differs from today). When set, a ROLE nominal
        // attempt waits at most that long for a slot, and the busy 529 its
        // expiry produces (the #431 wire — the mark above carries the bound)
        // is walked into the first servable step by the walk block below. Two
        // rules are decided HERE, before the wait is paid, because each must
        // leave the request exactly as today when it fails:
        //  - NEVER the last step (PAYG). The read-only probe is the walk's own
        //    resolver: when the only servable rung is the last one — or none
        //    is — the bound is NOT armed, and the request waits as it does
        //    today (the unbounded FIFO, or #1651's bound when that is set).
        //  - no overflow without a walk to catch it: the walk's own
        //    pre-response guards are mirrored (its kill switch, the native and
        //    keyless lanes, a role with more than one step) — a bound with no
        //    walk behind it would only cut the wait short and hand the client
        //    a 529 earlier than today.
        // With both bounds set, the tighter one is armed: #1651's promise
        // (never wait longer than it says — on the hub, under a relay's
        // header deadline) must survive the overflow. The probe is one
        // read-only resolution per nominal attempt, and only while set.
        const nominalQueueBoundMs = readNominalQueueWaitMs();
        nominalOverflowMs = 0;
        if (role && stepIndex === -1) {
          const overflowAskedMs = readNominalOverflowMs();
          const stepCount = rule?.steps.length ?? 0;
          if (
            overflowAskedMs > 0 &&
            stepCount > 1 &&
            !keylessNative &&
            !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`) &&
            (process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK || "").trim() !== "0"
          ) {
            const probe = await resolveTransientStep(role, {
              bucketOf: concreteStepBucketOf,
              nominalBucket: attemptBucket ?? undefined,
              machine: machineHeader,
            }).catch(() => null);
            if (probe && probe.stepIndex < stepCount - 1) {
              nominalOverflowMs =
                nominalQueueBoundMs > 0
                  ? Math.min(overflowAskedMs, nominalQueueBoundMs)
                  : overflowAskedMs;
            }
          }
        }
        markNominalQueueAttempt(
          c,
          role && stepIndex === -1
            ? nominalOverflowMs > 0
              ? nominalOverflowMs
              : nominalQueueBoundMs
            : 0
        );
        // #1697 — the usage ledger's routing hook: observational only, no-op
        // unless a ledger directory is configured. `step` is published as
        // 0 = nominal, 1..n = the cascade's steps (the #116 wording).
        beginAttempt(keyedRequestNumberFor(c.req), {
          role: role ?? null,
          step: stepIndex + 1,
          direction: resolved.step?.direction ?? null,
        });
        try {
          response = await handler.handle(c, body);
          // #1854: an auto-adopted version Anthropic does not know costs this
          // request one round trip, never its turn — the pin goes back and the
          // same body is resent once with the version it replaced.
          const restoredPin = pinnedModel
            ? await pinAfterModelRefusal(modelBeforePin, pinnedModel, response)
            : null;
          if (restoredPin) {
            body.model = restoredPin;
            response = await handler.handle(c, body);
          }
        } finally {
          markNominalQueueAttempt(c, 0);
        }
        setNativeSubstitutionForNotices(c, nativeSubstitution && response.ok ? nativeSubstitution : undefined);
        if ((servingNote || persistenceApplied) && !response.ok) body.system = systemBeforeNote;
        // #2030: the compaction note has the same failure restore.
        if (compactionNoteRestore && !response.ok) body.messages = compactionNoteRestore.restoreTo;
        if (pinnedModel && !response.ok) body.model = modelBeforePin;
      }
      if (releaseBudget && response) {
        // The lease lives exactly as long as the attempt's bytes: the wrapper
        // releases on stream end, consumer cancel, or error (a skipped/
        // cancelled body releases through its cancel hook; a bodyless
        // response immediately). Below this point every path — skip advance,
        // walk, notice wrap, return — carries the tracked body or drains it.
        response = withBudgetRelease(response, releaseBudget);
      }
      // #1697 — record the attempt's answer AFTER the budget wrap, i.e. on the
      // very object the route may hand back (the ledger joins by identity).
      if (response) producedResponse(keyedRequestNumberFor(c.req), response);
      // #431 AC1/AC3 — a step that cannot take THIS request skips forward.
      // Two shapes, one header: `context` rides the overflow recovery turn
      // (HTTP 200 — classified from upstream or short-circuited by the learned
      // cap; without this block that ok would run the SUCCESS bookkeeping and
      // pin the session onto a step that just refused the prompt), `busy`
      // rides the bounded 529. Advance requires: a cascade step, a successor
      // (never the last step — its recovery turn / 529 IS the client's answer
      // today and stays so), and the kill switch off. No markStepFailed, no
      // bucket wall, no arm: the step is healthy, the request does not fit.
      // The dwell pin is handled at the resolution (a pin on the skipped
      // index yields for this request; the re-pin lands on the successor,
      // which is now what serves this session). Body drained: a discarded
      // recovery stream is a connection held open for nothing.
      // #1828 — a `content` skip is the exception on both counts: its labeled
      // 200 never reaches the success bookkeeping below (on any rung), and
      // the session's dwell pin is left exactly as it was.
      {
        const stepSkip = readStepSkip(response);
        if (
          stepSkip &&
          role &&
          stepIndex >= 0 &&
          rule != null &&
          stepIndex < rule.steps.length - 1 &&
          // CR S4: a skip on the LAST iteration has no attempt left to advance
          // to — without this guard the `continue` would exit the loop and fall
          // through to the empty-return path, handing the client a bare 200
          // with no message_stop. The recovery turn / 529 of the last attempt
          // must be the answer (the predicate above normally prevents this —
          // the last STEP cannot skip — but `maxAttempts` can be exhausted one
          // iteration before the last step is reached, e.g. a delegated
          // resolution that advanced mid-request).
          attempt + 1 < maxAttempts &&
          // #1828: a content skip rides its OWN switch — the handler sets no
          // header while `CLAUDISH_FAILOVER_CONTENT_SKIP=0` — so the #431
          // switch does not gate it: off, this block would hand back the
          // labeled turn while a healthy successor could serve.
          (stepSkip.reason === "content" || !stepSkipDisabled())
        ) {
          // #1751 / #1773: a skip answers 200, so the attempt's own restore
          // (failure only) did not fire — put `system` back the way the attempt
          // found it, before the next attempt reads its `systemBeforeNote` off
          // this body. ONE restore for both notes: the persistence note (#1751)
          // and the skipped step's #747 serving note, which used to ride on —
          // the successor stacked its own on top of it, and the sonnet nominal
          // a #681 jump lands on was told it was serving as the origin role's
          // step (#1773). A note never outlives the attempt that earned it.
          // Idempotent on a `busy` 529: the failure restore above already ran.
          if (systemBeforeNotes) body.system = systemBeforeNotes.restoreTo;
          // #2030: the same take-back for the compaction note.
          if (compactionNoteRestore) body.messages = compactionNoteRestore.restoreTo;
          // ── #681 — context-skip → enter the SONNET cascade ────────────────
          // A context overflow on a NON-sonnet walk means this request's size
          // class outruns the remaining rungs of its own role (they trend
          // narrower, ending at a PAYG terminator that will refuse the same
          // size). User arbitration 25/10: the oversized request should be
          // RE-ROUTED to the sonnet role — deepseek stays its LAST rung, tried
          // only when sonnet's own path is exhausted. Single jump per request
          // by construction: the target is always "sonnet" and the predicate
          // below excludes an already-sonnet walk, so no ping-pong between
          // cascades. busy/media skips keep today's local advance (#431).
          if (stepSkip.reason === "context") {
            // #939: the jump predicate lives in sonnetJumpTarget — ONE helper,
            // shared with the #565 admission census, so the two sites cannot
            // drift (the census weighs the sonnet path exactly when this jump
            // could fire). The `reason=context` part is per-attempt state and
            // stays here.
            const jump = sonnetJumpTarget(role, modelMap);
            if (jump) {
              log(
                `[Failover] SKIP ${role}[${stepIndex}] reason=context → ROLE-JUMP sonnet[0..] (#681) (${attemptConcreteNow ?? resolved.step?.target ?? "?"}) — entering the sonnet cascade at its first servable step; deepseek stays its last rung`,
                true // forceConsole — operational event (#681, countable marker)
              );
              skippedSteps.clear(); // haiku/opus indexes must not filter sonnet's steps
              // #1828: the origin role's request-only indexes mean nothing in the
              // sonnet cascade either — a sonnet pin at a colliding index is not
              // a content-refusal yield (it would log one and skip its renewal).
              requestOnlySkips.clear();
              // #1998: same for a media skip of the origin role's walk.
              mediaSkips.clear();
              role = "sonnet";
              rule = jump.rule;
              // #1490: on an override machine the jump lands on THAT machine's
              // sonnet nominal, and the sonnet phase walks the same three
              // candidates as any sonnet request of its own.
              nominalMachine = nominalMachineOf(c, "sonnet");
              machineNominal = await machineNominalContextOf(
                role,
                requestedModel,
                scopedPin,
                nominalMachine,
                "sonnet"
              );
              machineNominalUnroutable = false; // it named the ORIGIN role's override
              jumpNominal = machineNominal?.target ?? jump.nominal;
              // #367 class: sonnet's nominal is already concrete — classify it,
              // never run the request-side mapping (the walls arm on the bucket
              // the nominal ACTUALLY draws on).
              bucket = machineNominal
                ? machineNominal.bucket
                : await concreteStepBucketOf(jump.nominal);
              maxAttempts = jump.rule.steps.length + (machineNominal ? 2 : 1);
              attempt = -1; // restart the bounded loop for the sonnet phase
              cascadeRoleJumped = true;
              try {
                await response.body?.cancel();
              } catch {
                // already gone — nothing to drain
              }
              continue;
            }
            // No sonnet lane here (no rule, no steps, or no mapped nominal):
            // fall through to today's local advance.
          }
          log(
            `[Failover] SKIP ${role}[${stepIndex}] reason=${stepSkip.reason}` +
              (stepSkip.detail ? ` ${stepSkip.detail}` : "") +
              ` (${attemptConcreteNow ?? resolved.step?.target ?? "?"}) — advancing to next step, no failure mark`,
            true // forceConsole — operational event (#431 AC4)
          );
          // #1828: a content refusal skips THIS request only — the pin stays.
          if (stepSkip.reason === "content") requestOnlySkips.add(stepIndex);
          // #1998: a media skip is about the request's images alone.
          if (stepSkip.reason === "media") mediaSkips.add(stepIndex);
          // #2080: a busy step is left for a short hold, not for a dwell.
          if (stepSkip.reason === "busy") holdBusyStep(role, sessionKey, stepIndex);
          skippedSteps.add(stepIndex);
          try {
            await response.body?.cancel();
          } catch {
            // already gone — nothing to drain
          }
          continue;
        }
        // #1828: a content refusal on the LAST step, on the nominal, or with
        // no attempt left to advance to answers the labeled turn itself
        // (HTTP 200, `message_stop`). It is NOT a serve: returned before every
        // `response.ok` consumer below, which would book a verified recovery
        // and clear a step's backoff on a refusal. No retry (moderation is
        // deterministic for the same text), no mark, no wall, no arm.
        if (stepSkip?.reason === "content") return response;
      }
      // #1209 (2/2): the client left — the marked answer is a NON-STATE. Every
      // `response.ok` consumer below (nominal success: walls lifted, refusal
      // runs voided, dwell pins released; step success: backoff cleared) would
      // book a verified recovery on an answer NO provider produced. Measured
      // consequence before this guard: a departed probe on an expired wall
      // emitted `[Failover] RECOVERED` and re-pinned the session onto the walled
      // nominal. Return before any bookkeeping.
      if (isClientGoneResponse(response)) return response;
      if (response.ok) {
        if (role) {
          // #431 CR B1: record the step that actually produced this response —
          // the notice builders (applyFailoverNotices) resolve "who is serving"
          // generically and cannot see request-local skips, so without this a
          // successor-served turn announced the SKIPPED step's name. No-op on
          // the nominal (stepIndex -1 / undefined step), and cleared-by-design
          // per request (WeakMap on the Context).
          // #681: the record is keyed on the role the CLIENT asked for
          // (clientRole — `role` is the jump target now), and a post-jump
          // NOMINAL serve records a synthesized step so the banner names the
          // sonnet subscription instead of the refusing origin rung.
          if (cascadeRoleJumped && !resolved.step && jumpNominal) {
            recordServedStepForNotices(
              c,
              clientRole ?? role,
              { target: jumpNominal, label: jumpNominal, direction: "improved" },
              -1,
              role
            );
          } else {
            recordServedStepForNotices(
              c,
              clientRole ?? role,
              resolved.step,
              stepIndex,
              cascadeRoleJumped ? role : undefined,
              // #1490: the fleet nominal standing in for the machine's own is a
              // -1 record of its own — announced, never read as a plain nominal.
              servingFleetNominal && machineNominal
                ? { target: machineNominal.target, label: machineNominal.target }
                : undefined
            );
          }
          // #1490: a fleet-nominal serve books on the fleet nominal's bucket —
          // its refusal run is voided, its recovery verified, by the meter it drew on.
          if (stepIndex === -1) onNominalSuccess(role, attemptBucket); // nominal healthy → fresh episode + maybe recovery
          else resetStepSuccess(role, stepIndex);
          // #2064: the same model may be benched in ANOTHER role's cascade, on a refusal
          // this answer has outdated. A 200 carrying the skip header was built here
          // (the #79 recovery turn): the model answered nobody.
          if (readStepSkip(response) === null) {
            noteConcreteServed(
              attemptConcreteNow ??
                resolveNominalTarget(
                  cascadeRoleJumped && role ? role : requestedModel,
                  scopedPin,
                  nominalMachine
                ).target,
              attemptStartedAtMs
            );
          }
          // #274: the concrete model succeeded — clear the OWNING side too,
          // in the owner's vocabulary: the TARGET's bucket when the delegated
          // model was its nominal (never the delegating role's own bucket),
          // the TARGET's step otherwise.
          if (delegation) {
            if (delegation.owner.nominal) {
              // #367: the target is ALREADY CONCRETE — classify it, never
              // re-map it (nominalBucketOfModel runs the request-side
              // mapping: with a --model default, a keyword-free concrete
              // booked the DEFAULT's bucket; a role-keyworded concrete booked
              // the nominal's).
              const ownerBucket = await concreteStepBucketOf(delegation.concrete);
              onNominalSuccess(delegation.owner.role, ownerBucket);
            } else {
              resetStepSuccess(delegation.owner.role, delegation.owner.stepIndex);
            }
          }
        }
        return response;
      }
      if (!role) return response; // no role → no cascade possible
      let errBody = "";
      try {
        errBody = await response.clone().text();
      } catch {
        // unreadable body — status alone still decides for 402
      }
      if (!isQuotaExhaustion(response.status, errBody)) {
        // Fail-forward. A non-quota failure on an INTERMEDIATE cascade step still
        // has a working successor beneath it, so advancing serves the user instead
        // of surfacing a substitute's incident as if it were their own. This is what
        // makes wall *recognition* an optimization rather than a safety prerequisite:
        // an unrecognized wall on a middle step now degrades to one wasted round-trip,
        // not a failed request.
        //
        // Narrow on three axes, each for a different reason:
        //  - nominal (stepIndex -1) never advances ON A NON-OVERLOAD FAILURE:
        //    that is the user's own model failing, and it must surface. The one
        //    exception is the transient-overload walk below (#299-B).
        //  - the last step never advances: there is nothing beneath it.
        //  - wiring faults never advance: a mistyped model id in a step would become
        //    permanently invisible, every request stepping over it in silence.
        const isIntermediateStep =
          stepIndex >= 0 && rule != null && stepIndex < rule.steps.length - 1;
        // #299-B — one-shot overload walk. A 529 (or a 429/503 the patient
        // backoff already exhausted into a 529, or a 400 `connection_error`)
        // on the NOMINAL is a PROVIDER saying "unreachable/overloaded", not
        // the role's plan being walled (#299 measured 30 % of MiniMax
        // attempts failing so, 2026-10-02): the client retried a dozen times
        // against the same overloaded provider and then dropped the turn.
        // Try the FIRST SERVABLE cascade step ONCE, for this request only,
        // and write no FAILURE state — no arm, no stepFailures mark, no
        // bucket wall, no dwell pin (a SERVED attempt still mirrors the
        // loop's success bookkeeping, which a wall never feeds). The
        // separation is the #170 re-forward's (`no
        // markFail`): the moment the overload lifts, the very next request
        // re-probes the nominal instead of riding a cascade the role was
        // never exiled to.
        //
        // The NATIVE lane is excluded on purpose (review of #326, point 1):
        // its bucket is `anthropic-native/<model>` and its meter is the
        // CLIENT's own Anthropic credential — a native 529 says nothing about
        // a plan being walled, but serving the turn from a non-Claude step
        // WITHOUT a notice would contradict "every substitution is
        // announced", on the one model the client picked deliberately, while
        // Claude Code already retries its 529s on its own.
        // #2075 — the CONTENTION SIGNAL: this nominal bucket was refused for
        // overload. Recorded for EVERY session that hits it (the contention is
        // collective: 83 % of the departures measured on the hub had another
        // session leaving within the 30 seconds before), and it carries no
        // state of ours — a signal, not a verdict. The walk hold is read
        // against it: a session that was served elsewhere keeps its step only
        // while this signal is fresh.
        //
        // It is noted BEFORE the walk's own guards, so a refusal that never
        // walks (no servable step, the walk switched off, the client opted
        // out) still says the bucket is contended. The native lane is
        // excluded — its meter is the client's own credential, and a native
        // 529 says nothing about a plan being contended.
        if (
          stepIndex === -1 &&
          !keylessNative &&
          !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`) &&
          (isOverloadWalkClass(response.status, errBody) || isConcurrencyRefusalWalk(response))
        ) {
          noteNominalOverload(role, bucket ?? "");
        }
        const walkDisabled = (process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK || "").trim() === "0";
        if (
          !isIntermediateStep &&
          stepIndex === -1 &&
          !overloadWalked &&
          !walkDisabled &&
          rule != null &&
          rule.steps.length > 0 &&
          !(attemptBucket ?? "").startsWith(`${NATIVE_BUCKET}/`) &&
          // #412 (review ai-01 08/10, point 3): the native lane is excluded
          // ABOVE by its bucket prefix — but that predicate is a property of
          // `nominalBucketOfModel`, and a future bucketing change would reopen
          // the path silently. A keyless request never walks: the walk serves
          // the turn from a step the FLEET pays for, which is exactly what the
          // keyless invariant forbids, and its "no failure state" promise
          // would not make that spend legitimate.
          !keylessNative &&
          // #781: a plain 1302 (z.ai plan concurrency, "Rate limit reached
          // for requests") matches none of isTransientOverload's words, so it
          // used to surface bare and stop the client's turn. Same walk, same
          // no-state contract; kill switch CLAUDISH_FAILOVER_1302_WALK=0.
          (isOverloadWalkClass(response.status, errBody) || isConcurrencyRefusalWalk(response))
        ) {
          overloadWalked = true;
          // #1839 — the request carries `x-claudish-no-failover: 1`: its
          // nominal's own answer is the client's answer. No walk, no step, no
          // state — the same placement as the walk's other skip guards (client
          // gone, liveness probe). Checked INSIDE the predicate so a walk that
          // is otherwise eligible still logs why it stood down.
          if (noFailover) {
            log(
              `[Failover] WALK ${role} skipped — no-failover request (x-claudish-no-failover: 1; HTTP ${response.status} on nominal ${requestedModel}) (#1839)`,
              true // forceConsole — operational event, countable marker
            );
            return response;
          }
          // #348: the walk is a recovery attempt paid out of the client's
          // REMAINING patience. By the time a 429/503 overload reaches the
          // walk it has already climbed the transport ladder (~60 s) and the
          // patient backoff (~305 s) — ≈365 s, past the relay's 360 s header
          // deadline (the sidecar fell through and served locally; the hub's
          // walk output is unread) and leaving < 235 s of the 600 s client
          // timeout for a direct client whose walk step is ALSO slow.
          // CLAUDISH_FAILOVER_WALK_BUDGET_MS (default 300 s, 0 = off, read
          // per request): keeps the direct-client sum under 600 s with the
          // relayed 365 s class already excluded, while the measured driver
          // (a direct MiniMax 529, seconds) still walks.
          //
          // #1209 (2/2): the walk is paid work for a client — a `stream:false`
          // client that has already left gets none. The predicate is the
          // request's own signal (`syncClientAbortSignal`): @hono/node-server
          // aborts it from the response's 'close', and whether THAT fires
          // before the first write is a runtime property the process measures
          // at boot (fork/client-gone-detect.ts → /health `clientGoneDetect`).
          // Measured 2026-11-26: bun 1.3.14 never surfaces the departure (no
          // incoming / socket / outgoing event, socket still `open`) — there the
          // signal reads false and the walk proceeds exactly as before, bounded
          // by the budget alone; bun >= 1.4 aborts it within ~10 ms of the
          // client's close. The old negative pin (W16: "undetectable on this
          // stack") was a measurement of bun 1.3.14, not a property of the
          // stack — it is re-pinned on the contract: a departed client → no
          // walk, no step called, no state written.
          if (syncClientAbortSignal(c, body)?.aborted) {
            log(
              `[Failover] WALK ${role} skipped — stream:false client gone (HTTP ${response.status} on nominal ${requestedModel})`,
              true // forceConsole — operational event, countable marker
            );
            return response;
          }
          // #1239: the walk is paid recovery work for a client's turn, and a
          // liveness probe is none — same rule as the departure above. Its
          // verdict is the nominal's own answer, already marked; a step's slow
          // ladder must not stretch the probe past the watchdog's bound a second
          // time, and a probe must neither spend a cascade step nor add a
          // `WALK one-shot` line to a countable marker.
          if (isLivenessProbe(c)) {
            log(
              `[Failover] WALK ${role} skipped — liveness probe (HTTP ${response.status} on nominal ${requestedModel}) (#1239)`,
              true // forceConsole — operational event, countable marker
            );
            return response;
          }
          const walkBudgetMs = readWalkBudgetMs();
          const walkElapsedMs = Date.now() - cascadeStartedAtMs;
          if (walkBudgetMs > 0 && walkElapsedMs > walkBudgetMs) {
            // #1477: at the default timings this is the line a nominal 1302
            // prints, not `withheld` — an exhausted patience lasts >= 305 s,
            // past the 300 s budget, so the walk is skipped here before the
            // withheld branch below is reached. Name the refusal so the
            // deploy stays countable: an annotated 529 means the patience ran
            // (the handler converts a 1302 to 529 only when the walk does not
            // own it); an annotated 429 means it did not.
            const concurrencyNote = isAnnotatedConcurrencyRefusal(response)
              ? response.status === 529
                ? " — concurrency refusal (code 1302), the nominal waited (#1477)"
                : " — concurrency refusal (code 1302)"
              : "";
            log(
              `[Failover] WALK ${role} skipped — budget ${walkElapsedMs}ms > ${walkBudgetMs}ms (HTTP ${response.status} on nominal ${requestedModel})${concurrencyNote}`,
              true
            );
            return response;
          }
          // First SERVABLE step, read-only (a step in per-step backoff or a
          // walled bucket is skipped — walking there is a round-trip at a
          // target we already know is dead; a role-step whose delegation
          // cannot resolve concrete is skipped too, so the ROLE NAME can
          // never reach the wire as a model id). Null ⇒ no servable step:
          // surface the original overload rather than substitute blind.
          // #348: the wall check buckets bare targets CANONICALLY (the
          // injected async resolver — providerBucketOf reads `glm` where the
          // wall lives on the route() primary `glm-coding`), and the
          // NOMINAL's own bucket is skipped too (same bucket = same capacity
          // the 529 just refused). The bucketer is concreteStepBucketOf, NOT
          // nominalBucketOfModel: a step target is already concrete, and the
          // request-side mapping would re-map a role-keyworded step id onto
          // the nominal's bucket (review 06/10 bloquant — probe-measured).
          //
          // A rejection here must NOT escape the try contract of the walk:
          // before #348 the call was sync and pure; it now awaits catalog +
          // route(). W14 made the catch load-bearing (a throw becomes a
          // terminal 400 instead of the retryable 529) — .catch(() => null)
          // keeps a resolver failure on the "no servable step" path: surface
          // the original overload. (Not pinned: no injection seam — named in
          // the PR body.)
          const walk = await resolveTransientStep(role, {
            bucketOf: concreteStepBucketOf,
            nominalBucket: attemptBucket ?? undefined,
            machine: machineHeader,
          }).catch(() => null);
          // #1545 — the handler's patience was cut by
          // CLAUDISH_FAILOVER_1302_PATIENCE_MS and the contention persisted:
          // the request has waited as long as the operator allowed, so the
          // last rung is no longer withheld behind a longer wait. 0 = the
          // patience ran whole (or never ran): the #1477 rule stands.
          const boundedPatienceMs = boundedPatienceExhaustedMs(c as unknown as object);
          if (walk && !concurrencyPatienceDisabled() && isAnnotatedConcurrencyRefusal(response) && walk.stepIndex === rule.steps.length - 1 && boundedPatienceMs <= 0) {
            // Reached only inside the walk budget: with the budget off (`0`) or
            // raised past the patience (then 529, the patience ran), or in the
            // narrow race where the handler's probe saw a non-last target
            // servable and this resolution, moments later, only the last rung
            // (then 429, no patience ran). At the default timings an exhausted
            // patience is skipped by the budget check above (#1478 review).
            // The clause follows the same rule as the budget line above (#1483):
            // a 529 means the patience ran, an unconverted 429 means it did not
            // — the probe-versus-walk race. Never claim a wait that did not
            // happen.
            const waitedClause = response.status === 529 ? "the nominal waited instead" : "no patience ran";
            log(`[Failover] WALK ${role} withheld — concurrency refusal (code 1302, HTTP ${response.status} on nominal ${requestedModel}), only the last rung is servable; ${waitedClause} (#1477)`, true);
            return response;
          }
          // #1808 (b) — the OVERFLOW never takes the last rung. The arming
          // site above already withheld the bound when only the last step was
          // servable, so this is the RACE: a non-last rung was servable when
          // the request was armed and stopped being so while it waited (walled,
          // benched, excluded, or a delegation that lost its concrete). The
          // nominal's marked 529 is then the client's answer — retryable, and
          // a relay passes it through (#1213) — never a paid walk into PAYG.
          // The same line makes the corner countable.
          //
          // #1808 (b) review R1: both overflow branches below apply to the
          // QUEUE's own 529 ALONE (`isNominalQueueExpiry` — the `nominal=1`
          // detail token the #1651 branch sets). With the knob armed, an
          // upstream that overloads on a FREE slot reaches this same block
          // carrying a 503/529/1302 — no token — and keeps the #299-B walk
          // untouched: its `WALK … one-shot` line, the last rung included.
          // Status, reason `busy` and the #1213 marker are each shared with
          // those upstream shapes; the token is not.
          const nominalQueueExpiry = nominalOverflowMs > 0 && isNominalQueueExpiry(response);
          if (walk && nominalQueueExpiry && walk.stepIndex === rule.steps.length - 1) {
            log(
              `[Failover] OVERFLOW ${role} withheld — nominal ${requestedModel} gave no concurrency slot within ${nominalOverflowMs}ms, only the last rung is servable now; the 529 is the client's answer (#1808)`,
              true // forceConsole — operational event, countable marker
            );
            return response;
          }
          if (walk) {
            // #1808 (b): the nominal's OVERFLOW walks under the walk's whole
            // contract — no arm, no mark, no wall, no pin — under its own
            // countable line, so the two populations stay apart (`WALK …
            // one-shot` = an upstream's own overload; `OVERFLOW` = our queue).
            log(
              nominalQueueExpiry
                ? `[Failover] OVERFLOW ${role} — nominal ${requestedModel} gave no concurrency slot within ${nominalOverflowMs}ms → ${walk.concrete} (step ${walk.stepIndex}), no failure state (#1808)`
                : `[Failover] WALK ${role} one-shot (HTTP ${response.status} on nominal ${requestedModel}) → ${walk.concrete} (step ${walk.stepIndex})${boundedPatienceMs > 0 ? ` (#1477 bounded patience ${boundedPatienceMs}ms exhausted)` : ""}`,
              true
            );
            // #598: ONE paid walk attempt, factored so the connection-class
            // advance below reuses the exact bookkeeping. A served attempt
            // mirrors the loop's success (a success resets the step's failure
            // count; it never arms); a failed one writes NO state, ever
            // (#299 B). The failure is returned CLASSIFIED — the step's own
            // wire shape decides whether the walk may advance, and only its
            // body carries it.
            // #681: `role` is a `let` (it may have been jumped to "sonnet"
            // mid-request) — narrowing does not survive the closure boundary
            // below, so capture the walk-time role as a const the closure can
            // trust. Same value: any jump predates a walk this far down.
            const walkRole: FailoverRole = role;
            // #1515: the one fact the notice may state about why the walk
            // opened — the status the nominal attempt ended with. Captured
            // here, before any step is tried: it is the nominal's answer, never
            // a walk step's.
            const walkTriggerStatus = response.status;
            const firstAttempt = await attemptStepForSession(walk, { role: walkRole, triggerStatus: walkTriggerStatus, holdOnServe: true });
            if (firstAttempt.served) return firstAttempt.served;
            // #654 r1 — a budget-refused target was never called: the
            // admission gate fired before the engine, so the walk advances to
            // the next servable step with the loop's skip semantics — no call,
            // no mark, no wall, no arm. Bounded to ONE hop, like everything
            // the walk buys; a second refusal surfaces the ORIGINAL overload
            // (the budget bounds admission, it never refuses a servable
            // request outright — the next request re-probes the nominal).
            if ("budgetRefused" in firstAttempt && firstAttempt.budgetRefused) {
              const budgetSkip = await resolveTransientStep(role, {
                bucketOf: concreteStepBucketOf,
                nominalBucket: attemptBucket ?? undefined,
                afterStepIndex: walk.stepIndex,
                machine: machineHeader,
              }).catch(() => null);
              if (budgetSkip) {
                const skipped = await attemptStepForSession(budgetSkip, { role: walkRole, triggerStatus: walkTriggerStatus, holdOnServe: true });
                if (skipped.served) return skipped.served;
              }
              return response;
            }
            // #769 — an unroutable walk target was never called: construction
            // threw before the engine, so the walk advances to the next
            // servable step with the SAME shape as the budget refusal above —
            // no call, no mark, no wall. Bounded to ONE hop; a second
            // unroutable target surfaces the original overload.
            if ("unroutable" in firstAttempt && firstAttempt.unroutable) {
              const unroutableSkip = await resolveTransientStep(role, {
                bucketOf: concreteStepBucketOf,
                nominalBucket: attemptBucket ?? undefined,
                afterStepIndex: walk.stepIndex,
                machine: machineHeader,
              }).catch(() => null);
              if (unroutableSkip) {
                const skipped = await attemptStepForSession(unroutableSkip, { role: walkRole, triggerStatus: walkTriggerStatus, holdOnServe: true });
                if (skipped.served) return skipped.served;
              }
              return response;
            }
            // #598 — a step that died CONNECTION-class has told us the HOST was
            // unreachable, not that its plan is walled. Measured 2026-10-22:
            // the nominal's egress and walk step 0's were the same dead host,
            // so 194/194 sonnet walks re-picked step 0 and step 1 was never
            // tried — a transport failure writes no state by design (#299 B),
            // so `firstServable` keeps finding that same dead step servable.
            // Advance ONCE, to the next servable step, still writing no plan
            // state. Deliberately NOT on a 402/429/503/529: that is capacity
            // the resolver owns, and stepping over it would re-buy exactly what
            // #299 B rejected (pin W31). The bound is structural — this block
            // runs once per request, and the advanced attempt never advances in
            // turn.
            // The budget bounds the WALK, not its entry: the advance is a paid
            // attempt too, so re-check the elapsed time before buying it.
            // Reaching here already means one more connection failure was
            // absorbed; a budget that admitted the first attempt and not the
            // second is the intended shape (worst case: nominal + 1 walk +
            // the advance's own connect timeout, all inside the budget).
            // #769 widened the failure union with `unroutable` (handled and
            // returned above), so the connection-class reading below narrows
            // explicitly: what is left with a status is the classless throw.
            const firstFailure =
              "status" in firstAttempt ? firstAttempt : { status: 0, errBody: "" };
            const advanceElapsedMs = Date.now() - cascadeStartedAtMs;
            if (
              isConnectionWalkClass(firstFailure.status, firstFailure.errBody) &&
              walkBudgetMs > 0 &&
              advanceElapsedMs > walkBudgetMs
            ) {
              log(
                `[Failover] WALK-ADVANCE ${role} skipped — budget ${advanceElapsedMs}ms > ${walkBudgetMs}ms`,
                true
              );
            } else if (isConnectionWalkClass(firstFailure.status, firstFailure.errBody)) {
              const nextWalk = await resolveTransientStep(role, {
                bucketOf: concreteStepBucketOf,
                nominalBucket: attemptBucket ?? undefined,
                afterStepIndex: walk.stepIndex,
                machine: machineHeader,
              }).catch(() => null);
              if (nextWalk) {
                log(
                  `[Failover] WALK-ADVANCE ${role} — step ${walk.stepIndex} (${walk.concrete}) died connection-class; one extra attempt at ${nextWalk.concrete} (step ${nextWalk.stepIndex})`,
                  true
                );
                const advanced = await attemptStepForSession(nextWalk, { role: walkRole, triggerStatus: walkTriggerStatus, holdOnServe: true });
                if (advanced.served) return advanced.served;
              }
            }
            // #1124: the walk's step died QUOTA-class — its own plan is walled,
            // and that fact belongs in the step's own record. The #299-B
            // contract (a transient walk writes no state) is right for the
            // TRANSPORT class it was drawn from, but a 402/429-that-names-a-wall
            // is not transient: the step will answer the same wall on every
            // re-pick, and nobody else records it — the walk deliberately
            // doesn't, and the nominal's own cascade was never entered.
            // Measured on the hub 18-20/11: 3 441 dead round-trips to the
            // first servable rung (Mistral on the seats that exclude Terra),
            // the next rung never reached, the client eating the 429 each
            // time. Mark THE STEP (per-step backoff, concrete-bound #331) —
            // never the nominal: no arm, no wall, no pin. W31 holds: no
            // advance in THIS request; the NEXT one skips the benched rung.
            // Kill switch CLAUDISH_FAILOVER_WALK_MARK=0 restores the stateless
            // walk (read per request; a misclassification is then reversible
            // without a redeploy). `walkMark: true` is what makes this bench
            // OUTLIVE the nominal's recovery (#1124): without it the record is
            // erased by the next nominal success — often seconds later — and
            // every new burst re-pays this step.
            if (
              isQuotaExhaustion(firstFailure.status, firstFailure.errBody) &&
              (process.env.CLAUDISH_FAILOVER_WALK_MARK || "").trim() !== "0"
            ) {
              const walkWhy = `HTTP ${firstFailure.status} (quota-class) from walk step ${walk.stepIndex} (${walk.concrete})`;
              markStepFailed(walkRole, walk.stepIndex, walkWhy, parseResetAtFromBody(firstFailure.errBody), {
                concrete: walk.concrete,
                walkMark: true,
                shortWindow: namesShortWindow(firstFailure.errBody),
              });
              log(
                `[Failover] WALK-MARK ${walkRole} step ${walk.stepIndex} (${walk.concrete}) quota-class ${firstFailure.status}`,
                true // forceConsole — countable marker (#1124)
              );
            }
          }
          return response;
        }
        if (!isIntermediateStep) {
          // #609: a delegating LAST step whose concrete failed non-quota walks
          // the target's remaining path before surfacing. No mark is written —
          // the last step's contract today (nothing beneath it to protect); the
          // exclusion set is the request's only memory of the failure. A wiring
          // fault still surfaces: a mistyped id must stay visible.
          if (!isWiringError(response.status, errBody) && walkDelegatedTarget()) {
            try {
              await response.body?.cancel();
            } catch {
              // already gone — nothing to drain
            }
            attempt--;
            continue;
          }
          return response;
        }
        if (isWiringError(response.status, errBody)) {
          log(
            `[Failover] STEP-WIRING ${role} step=${stepIndex} — HTTP ${response.status} looks like a misconfigured step; surfacing instead of advancing`,
            true
          );
          return response;
        }
        // Loud on purpose: advancing must never be silent, or a persistently sick
        // step is indistinguishable from a healthy cascade.
        // #739(b): the body's structured identity rides the marker (code/type
        // tokens only — see stepFailBodyClass). Without it, two 400s from the
        // same provider are indistinguishable after the container dies, and the
        // unrecognized one leaves no trace anywhere to compare against.
        const bodyClass = stepFailBodyClass(errBody);
        const why = `HTTP ${response.status} (non-quota) from step ${stepIndex}${bodyClass ? `; body=${bodyClass}` : ""}`;
        log(`[Failover] STEP-ADVANCE ${role} — ${why}; trying next step`, true);
        // Marked, not merely skipped: the first backoff rung is 10 min, so a transient
        // blip costs one short skip of a step that has a live successor — whereas not
        // marking makes every subsequent request re-pay the round-trip (and its
        // timeout) to a step that may be down for hours. Any success resets the count.
        // The nonQuota flag (#276) is what keeps a dwell-pinned session from being
        // re-pinned DEEPER by this advance: the step is broken, not walled, so the
        // session's dwell is forfeited (it rejoins the general resolution each
        // request) instead of riding this step's successor past a recovered nominal.
        // #331: every mark carries the CONCRETE this attempt served — a role
        // step's TTL binds only while its delegation keeps resolving there.
        const attemptConcrete = delegation?.concrete ?? resolved.step?.target;
        markStepFailed(role, stepIndex, why, parseResetAtFromBody(errBody), {
          nonQuota: true,
          concrete: attemptConcrete,
        });
        if (delegation && !delegation.owner.nominal) {
          markStepFailed(delegation.owner.role, delegation.owner.stepIndex, why, parseResetAtFromBody(errBody), {
            nonQuota: true,
            concrete: delegation.concrete,
          });
        }
        // #609: the target's remaining path comes before the caller's next step.
        if (walkDelegatedTarget()) {
          try {
            await response.body?.cancel();
          } catch {
            // already gone — nothing to drain
          }
          attempt--;
        }
        continue;
      }
      const reason = `HTTP ${response.status} from ${requestedModel}`;
      if (stepIndex === -1) {
        // #412 (review ai-01 08/10, point 1): a keyless NATIVE request surfaces
        // the client's own wall — it is their meter that is exhausted — and
        // arms nothing. Arming here would exile the role for a TTL off a
        // credential the fleet does not hold, and the retry it triggers would
        // then hand the client a 401 about a key they never needed. One
        // countable marker, then the native response.
        if (keylessNative) {
          logStderr(
            `[ProxyAuth] keyless native ${requestedModel} [${bucket ?? "-"}] → HTTP ${response.status} surfaced, no arm (client's own credential)`
          );
          return response;
        }
        // #1839 — the request opted out of substitution: its nominal's refusal
        // is the answer, returned as the nominal wrote it (status, body,
        // headers — its retry-after stays readable), and nothing is armed,
        // counted or marked. Same contract as the keyless branch above: a
        // request that will never ride the cascade does not shape it.
        if (noFailover) {
          logStderr(
            `[Failover] NO-FAILOVER ${role} [${attemptBucket ?? "-"}] — nominal ${requestedModel} answered HTTP ${response.status}; returned as-is, no arm, no mark (#1839)`
          );
          return response;
        }
        // Nominal walled (#91 gate: burst discrimination + grace before arming —
        // see onNominalRefusal). "armed" also covers the concurrent-request race
        // where another request armed the role between this one's handler
        // resolution and its 429: proceeding to the retry serves it from the
        // cascade instead of surfacing a raw 429 (production 2026-08-20: the
        // disarm-probe window at each 10-min TTL raced two opus requests; the
        // loser died client-side with "API Error").
        // #1490: `attemptBucket` — a fleet nominal standing in for a machine's
        // own walls ITS meter when it refuses (the wall is a fact about the meter
        // that answered, and the cascade below then walks past both nominals).
        // #1905: the reset a native 429 announced in its headers, noted on this
        // request by the native handler — `undefined` for every other lane.
        const verdict = onNominalRefusal(
          role,
          reason,
          response.headers.get("retry-after"),
          errBody,
          attemptBucket,
          announcedWallResetFor(c.req.raw)
        );
        if (verdict.outcome === "burst") {
          // A short retry-after names a burst: surface it, the client ladder
          // absorbs it, the role never exiles for a 10-min TTL off a blip.
          return response;
        }
        if (verdict.outcome === "grace") {
          // Under CLAUDISH_FAILOVER_ARM_AFTER consecutive refusals. With
          // ARM_GRACE_MS configured, buy the nominal a few seconds of patience
          // inside this same request (one retry) before surfacing the 429.
          if (armGraceMs > 0 && !graceRetried) {
            graceRetried = true;
            await new Promise((r) => setTimeout(r, armGraceMs));
            attempt--; // replay the nominal attempt, not a cascade step
            continue;
          }
          return response;
        }
        // "armed" — fall through: the retry below re-resolves the handler and
        // serves from the cascade.
      } else {
        // #274 delegated bookkeeping: the delegating step is marked ONCE, and
        // the owning side records the wall in ITS OWN vocabulary — a
        // delegated qualifying wall of the target's nominal goes through the
        // TARGET's grace/arm semantics (onNominalRefusal on the target's
        // bucket, so delegated traffic itself accumulates the arm instead of
        // waiting for direct traffic), and a delegated wall of the target's
        // step marks THAT step's backoff. Exactly one increment per failure on
        // each side (the first cut double-marked the delegating step: 10→30min
        // off a single wall).
        const shortWindow = namesShortWindow(errBody);
        const refusedConcrete = delegation?.concrete ?? resolved.step?.target;
        if (shortWindow && refusedConcrete !== undefined) shortWindowConcretes.add(refusedConcrete);
        if (delegation?.owner.nominal) {
          markStepFailed(role, stepIndex, reason, parseResetAtFromBody(errBody), {
            concrete: delegation.concrete,
            shortWindow,
          });
          // #367: already-concrete delegation target — concreteStepBucketOf
          // (classify + route), not the request-side mapping: the delegated
          // wall must arm the bucket the target ACTUALLY draws on.
          const ownerBucket = await concreteStepBucketOf(delegation.concrete);
          onNominalRefusal(
            delegation.owner.role,
            reason,
            response.headers.get("retry-after"),
            errBody,
            ownerBucket,
            announcedWallResetFor(c.req.raw)
          );
        } else {
          markStepFailed(role, stepIndex, reason, parseResetAtFromBody(errBody), {
            concrete: refusedConcrete,
            shortWindow,
          });
          if (delegation && delegation.owner.nominal === false) {
            markStepFailed(delegation.owner.role, delegation.owner.stepIndex, reason, parseResetAtFromBody(errBody), {
              concrete: delegation.concrete,
              shortWindow,
            });
          }
        }
        // #609: a delegated wall walks the target's remaining path in-request —
        // the marks above are written exactly as before; the walk only decides
        // what THIS request tries next. Exhausted → today's advance / surface.
        if (walkDelegatedTarget()) {
          try {
            await response.body?.cancel();
          } catch {
            // already gone — nothing to drain
          }
          attempt--;
          continue;
        }
        if (rule && stepIndex === rule.steps.length - 1) {
          // #409: a walled LAST step used to surface the provider's own status
          // verbatim. Claude Code renders a 403 as an auth failure and offers an
          // Anthropic login prompt (measured ai-01 2026-10-08: Kimi's weekly 403
          // blocked a session on that prompt until the user intervened), and a
          // DeepSeek 402 "Insufficient Balance" reads as a wiring error to fix by
          // hand. Both ARE budget walls — isQuotaExhaustion just classified them,
          // the steps above were walled the same way — so say so in the
          // vocabulary the client already retries: 429 rate_limit_error, which is
          // what Anthropic's own weekly cap returns, with a retry-after bounded
          // by the proxy's next re-probe (capped at the wall-TTL max — below).
          // The message names role, concrete and original status,
          // so the wall is never silent. Native lane excluded: its meter is the
          // client's own Anthropic credential, which already speaks 429 (the
          // walk above uses the same bucket guard). 401/404 never reach here —
          // they don't classify as walls and surface unchanged.
          if (!(bucket ?? "").startsWith(`${NATIVE_BUCKET}/`)) {
            const lastConcrete = delegation?.concrete ?? resolved.step?.target ?? requestedModel;
            let upstreamMsg = errBody.slice(0, 200);
            try {
              const parsed = JSON.parse(errBody);
              const m = parsed?.error?.message ?? parsed?.message;
              if (typeof m === "string" && m.length > 0) upstreamMsg = m.slice(0, 200);
            } catch {
              // not JSON — the raw slice above already is the message
            }
            const headers = new Headers({ "Content-Type": "application/json" });
            // CR1a — the horizon is the proxy's next re-probe of ANY walled
            // element (bucket-wall TTL expiry, step backoff expiry, or a known
            // step reset when one is named), never a far-future announced
            // reset alone: a retry-after beyond that moment tells the client
            // to sleep through the return of service. CR1b — defensive ceiling
            // at the bucket-wall TTL cap (ARM_TTL_MAX_MS, 40 min): the horizon
            // can exceed it only via a distant step reset (Kimi announces a
            // week while GLM reopens every 5 h), and Claude Code honors a
            // multi-day retry-after by sleeping or abandoning the turn.
            const horizon = earliestWalledReprobeAt(role, bucket);
            let capped = false;
            if (horizon) {
              const seconds = Math.max(1, Math.ceil((horizon.getTime() - Date.now()) / 1000));
              capped = seconds > ARM_TTL_MAX_MS / 1000;
              headers.set("retry-after", String(Math.min(Math.ceil(ARM_TTL_MAX_MS / 1000), seconds)));
            }
            log(
              `[Failover] WALL-SURFACE ${role} — HTTP ${response.status} from ${lastConcrete} rewritten to 429 rate_limit_error` +
                (horizon
                  ? ` (retry-after ${headers.get("retry-after")}s${capped ? ", capped at wall-TTL max" : ""})`
                  : " (no re-probe horizon — retry-after omitted)"),
              true
            );
            // The upstream body was only ever read from a clone; the original is
            // a connection held open for nothing once we replace the response.
            try {
              await response.body?.cancel();
            } catch {
              // already gone — nothing to drain
            }
            return new Response(
              JSON.stringify({
                type: "error",
                error: {
                  type: "rate_limit_error",
                  message: `[Failover] ${role}: every step walled — last: ${lastConcrete} ${response.status}: ${upstreamMsg}`,
                },
              }),
              { status: 429, headers }
            );
          }
          return response; // last step also walled (native lane: surface as-is)
        }
      }
    }
    return response as Response;
  };

  // Failover/recovery notices: applyFailoverNotices() in
  // failover-stream-notice.ts, applied per route through noticePolicyForIngress —
  // content on /v1/messages, response header on /v1/chat/completions (#229);
  // a request carrying `x-claudish-notice: header` takes the header channel on
  // either route (#1875).

  // Fork extension: hostname binding + remote address tracking
  const hostnameConfig = createHostnameConfig(options.hostname);

  /**
   * #83 grain 2: append the capability query to a collected (non-streaming)
   * response — the condensation rail, mirroring applyFailoverNotices'
   * non-streaming branch but independent of any failover role. Streaming passes
   * through untouched (condensation is the non-stream path). Gate re-read per
   * call (`CLAUDISH_CAPABILITY_VOCAB`, default off). Never throws.
   */
  const applyCapabilityQueryAtCondensation = async (
    response: Response,
    sessionKey: string | null,
    wantsStreaming: boolean
  ): Promise<Response> => {
    if (wantsStreaming || !response.ok || isClientGoneResponse(response)) return response;
    if (!sessionKey || !isCapabilityVocabEnabled(process.env)) return response;
    try {
      const message = await response.clone().json();
      if (appendCapabilityQueryToMessage(message, sessionKey, process.env)) {
        log(`[Capability] query appended to condensation (session=${sessionKey.slice(0, 8)})`);
        const headers = new Headers(response.headers);
        headers.set("Content-Type", "application/json");
        return new Response(JSON.stringify(message), { status: response.status, headers });
      }
      return response;
    } catch {
      return response;
    }
  };

  const app = new Hono();
  app.use("*", cors());

  // Terminal-safety backstop (absorbed from upstream 218c3586). Hono's DEFAULT
  // error handler is literally `console.error(err)` + a text/plain
  // "Internal Server Error" — so an unhandled route rejection prints a
  // multi-line error dump onto stderr, which under a relayed session IS Claude
  // Code's TTY, and hands the client a non-JSON body it cannot render. With
  // onError installed, no route rejection can ever reach a console again: it
  // goes to the log file, and the client gets a single-line Anthropic JSON
  // envelope (c.json serializes; control bytes stay escaped inside the string).
  app.onError((err, c) => {
    logStderr(`[Proxy] Unhandled error on ${c.req.method} ${c.req.path}: ${err?.message ?? err}`);
    log(`[Proxy] Unhandled error stack: ${err?.stack ?? "(no stack)"}`);
    // A routing failure stays TERMINAL even when it arrives here. Every
    // route that can raise one maps it already, so this is not a live gap —
    // it is the place a FUTURE route lands, and a 500 there would hand back
    // the retryable status this whole change exists to remove. The `return
    // await` above is the proof the path is real: it fixed a rejection that
    // escaped its try/catch and would have surfaced exactly here.
    if (err instanceof RoutingError) {
      return c.json(wrapAnthropicError(400, err.message, "invalid_request_error"), 400);
    }
    return c.json(wrapAnthropicError(500, `Proxy error: ${err?.message ?? String(err)}`), 500);
  });

  // Fork extensions: proxy auth + model discovery
  registerForkExtensions(app, { proxyKeys, inboundKeys, routedBareNames });

  app.get("/", (c) =>
    c.json({
      status: "ok",
      message: "Claudish Proxy",
      config: { mode: monitorMode ? "monitor" : "hybrid", mappings: modelMap },
    })
  );
  // Drain support (fork): count in-flight SSE streams so the watchdog can wait
  // for a quiet moment instead of dropping every agent mid-response. See
  // fork/server/stream-registry.ts for the full rationale.
  const streamTracker = createStreamTracker();
  const startedAt = Date.now();
  // #587 gate — event-loop lag probe. bun's perf_hooks.monitorEventLoopDelay
  // is a measured STUB on the hub's production runtime (a 200 ms synchronous
  // block records 0 on oven/bun 1.3.14, script context, top-level and inside
  // a timer callback alike), so the gate cannot ride it. A repeating 20 ms
  // timer measures how late it fires instead — the same quantity, portable.
  //
  // #615 review redesign: the percentiles are GONE. A setInterval does not
  // catch up after a block — one long block leaves ONE sample, so p99 never
  // moved (measured: 2 s block, p99 unchanged at 26), and reading them cost
  // two Array.from().sort() per /health call (7.89 ms on a full ring) on the
  // very loop being measured. What the relay-flip question needs is a signal
  // localizable IN TIME, joinable with the sidecars' AUTONOMOUS lines on the
  // same clock:
  //   - a [EventLoop] log line the moment a tick runs ≥ LAG_LOG_THRESHOLD_MS
  //     late (docker logs -t timestamps it; one line per block, not per tick);
  //   - /health eventLoopMax60sMs — a windowed max that RETIRES;
  //   - /health eventLoopBlockedMs5m — the sum of lag over the window, floored
  //     at LAG_BLOCK_FLOOR_MS so an idle Windows seat's timer granularity (a
  //     20 ms interval fires at ~31 ms → every tick "lags" ~11 ms) does not
  //     read as five minutes of blockage — see docs/reference/relay-internals.md;
  //   - eventLoopMaxMs stays as the cumulative high-water mark — one 03:00 GC
  //     pause can pin it forever, so date episodes with the windowed max.
  // Samples are sparse (positive lags only) with per-sample timestamps: a
  // window read walks backwards from the newest sample and stops at the first
  // one older than the edge — O(samples in window), no sort, no allocation.
  // Observation only: nothing gates on these.
  const LAG_TICK_MS = 20;
  const LAG_RING = 15_000;
  const LAG_LOG_THRESHOLD_MS = 250;
  const LAG_BLOCK_FLOOR_MS = 50;
  const lagRing = new Float64Array(LAG_RING);
  const lagTsRing = new Float64Array(LAG_RING);
  let lagCount = 0;
  let lagMaxCumulative = 0;
  // #615 review point 2: the probe runs on the MONOTONIC clock. `Date.now()`
  // is wall time, so an NTP resync (or the WSL2 VM clock catching up after
  // host load) steps it forward and manufactures a phantom `[EventLoop] lag=`
  // line — precisely the false positive that would correlate with an
  // AUTONOMOUS flip caused by the same host event — while a backward step
  // silently drops samples. `performance.now()` cannot step. The log line
  // still gets its wall time from `docker logs -t`, which is the clock the
  // sidecars' transitions are read on.
  const lagState = { lastTick: performance.now() };
  const lagTimer = setInterval(() => {
    const now = performance.now();
    const lag = now - lagState.lastTick - LAG_TICK_MS;
    if (lag > 0) {
      const slot = lagCount % LAG_RING;
      lagRing[slot] = lag;
      lagTsRing[slot] = now;
      lagCount++;
      if (lag > lagMaxCumulative) lagMaxCumulative = lag;
      if (lag >= LAG_LOG_THRESHOLD_MS) logStderr(`[EventLoop] lag=${Math.round(lag)}ms`);
    }
    lagState.lastTick = now;
  }, LAG_TICK_MS);
  lagTimer.unref?.();
  const lagWindowed = (windowMs: number, mode: "max" | "blockedSum"): number => {
    // Walk sample indices newest→oldest (monotone in lagCount); modulo maps an
    // index to its ring slot once the ring has wrapped. Timestamps are monotone
    // in the index, so the first sample older than the edge ends the walk.
    const edge = performance.now() - windowMs;
    const oldest = Math.max(0, lagCount - LAG_RING);
    let out = 0;
    for (let idx = lagCount - 1; idx >= oldest; idx--) {
      const slot = idx % LAG_RING;
      if (lagTsRing[slot] < edge) break;
      const lag = lagRing[slot];
      if (mode === "max") {
        if (lag > out) out = lag;
      } else if (lag >= LAG_BLOCK_FLOOR_MS) out += lag;
    }
    return Math.round(out * 10) / 10;
  };
  app.use("*", streamTracker.middleware);

  // Liveness, not mere existence. This was a constant-time JSON handler that
  // touched nothing in the request pipeline, so it answered 200 from a process
  // serving nobody — which is exactly how the 2026-09-02 outage (hub silent
  // 03:20:45Z → 05:47Z) stayed invisible to every sidecar prober for 2h27 while
  // they kept relaying into it. `relay.ts` documents that hole and calls it
  // "never observed"; it has been observed once now, fleet-wide.
  //
  // So: streams in flight and nothing moving → 503, which is the signal the
  // probers already act on (3 failures, 10s apart → AUTONOMOUS). `status` stays
  // first and the body keeps `activeStreams`, so the drain script and the
  // watchdog are unaffected; the two new fields explain a demotion after the fact.
  //
  // #157, the adjacent family member (2026-09-19): a 200 from a process in the
  // WRONG ROLE — a hub recreated as a relay forwarding to itself answered
  // "ok" for 4h40 while flapping 193 times. `role` + `upstream` (origin only)
  // make that visible in one call. Same parse-safety rule: appended after the
  // existing fields, nothing renamed.
  //
  // #156 closes that loop with identity: `instanceId` is a random per-process
  // nonce, and a relay additionally publishes `selfLoop` — true when the
  // upstream's /health returned OUR OWN id (detected in relay.ts heartbeat).
  // Appended after the existing fields; nothing renamed.
  app.get("/health", (c) => {
    const thresholdMs = stallThresholdMs();
    const stalled = streamTracker.isStalled(thresholdMs);
    const { role, upstream } = relayHealthFields(options.relay);
    // v27 arrival marker — emitted BEFORE the gauges are read, so a stalled
    // instance still proves it was REACHED (a hub that answers slowly and one
    // that is never contacted are different incidents, and until now the
    // journal could not tell them apart). `status` here is the verdict this
    // very reply carries; `peer` is the socket address (the LAN's best
    // attribution — `[Request]` lines read `src=direct` there) and `machine`
    // is the prober's own id, sent since v27 in relay.ts heartbeat().
    if (healthArrivalLogEnabled()) {
      let peer = "-";
      try {
        peer = (c.env as any)?.incoming?.socket?.remoteAddress ?? "-";
      } catch {
        // No socket on a non-http transport: attribution degrades, never throws.
      }
      const machine = c.req.header("x-claudish-machine")?.trim() || "-";
      log(`[Health] hit peer=${peer} machine=${machine} status=${stalled ? "stalled" : "ok"}`, true);
    }
    return c.json(
      {
        status: stalled ? "stalled" : "ok",
        activeStreams: streamTracker.getActiveStreams(),
        pendingRequests: streamTracker.getPendingRequests(),
        msSinceProgress: streamTracker.getMsSinceProgress(),
        stallThresholdMs: thresholdMs,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        role,
        upstream,
        instanceId: getInstanceId(),
        // #1209 (2/2) — can THIS runtime see a stream:false client leave before
        // the first write? "detected" (bun >= 1.4) · "undetected" (bun < 1.4 —
        // the cancellation is inert) · "pending" (probe still running) ·
        // "disabled" (CLAUDISH_CLIENT_GONE_PROBE=0) · "error:<why>" (the probe
        // itself failed — never read as "undetected"). Additive; nothing gates
        // on it.
        clientGoneDetect: getClientGoneDetection(),
        // #1140 — additive; nothing gates on it and older parsers ignore it.
        version: VERSION,
        // #1140 — the BUILD's git revision (Dockerfile ARG → generated
        // version.ts). On this fork VERSION cannot tell two images apart (no
        // release bumps; a thousand commits shipped as "7.1.2" since
        // 2026-05), so THIS is the field a fleet-rollout artifact reads to
        // name the build it probed. "unknown" = built outside the arg-fed
        // docker path.
        revision: REVISION,
        // #306 review — the drain reads THIS to confirm the proxy actually
        // sees its flag (drain home vs container mount can differ; a VM clock
        // skew can expire a fresh flag). The reason, never the flag content.
        admissionFreeze: admissionFreezeState().reason,
        ...(options.relay ? { selfLoop: options.relay.selfLoop } : {}),
        // #439 — previous-key hits per bucket during a rotation window.
        // Omitted entirely when no window is open (that absence IS the
        // signal). Appended last: nothing renamed, older parsers unaffected.
        ...(previousKeyHitsSnapshot() ?? {}),
        // #587 — event-loop lag, time-localized (#615 review redesign: the
        // percentiles are gone — one long block leaves ONE sample so p99
        // never moved, and two sorts per call cost 7.89 ms on this very
        // loop). eventLoopMax60sMs is the windowed max (it retires);
        // eventLoopBlockedMs5m the floored sum of lag over the window
        // (weighs a block by its length; the 50 ms floor keeps an idle
        // Windows seat's ~11 ms timer granularity from reading as
        // blockage — see docs/reference/relay-internals.md); eventLoopMaxMs
        // the cumulative high-water mark since start — a single 03:00 GC
        // pause can pin it forever, so date episodes with the windowed max
        // and the [EventLoop] log line (timestamped by docker logs -t, it
        // joins with the sidecars' AUTONOMOUS flips on the same clock).
        // 0 on a fresh process; nothing renamed, nothing gates on these.
        eventLoopMax60sMs: lagWindowed(lagProbeWindows.maxMs, "max"),
        eventLoopBlockedMs5m: lagWindowed(lagProbeWindows.blockedMs, "blockedSum"),
        eventLoopMaxMs: Math.round(lagMaxCumulative * 10) / 10,
        // #291 — verdict of an ACTUAL write+unlink into CLAUDISH_CAPTURE_DIR:
        // "ok" | "disabled" (capture off by env) | "error:<code>" (the bind
        // refused — the 29/10 rootfs-full class that no-op'd every writer
        // silently) | "unknown:probing" (cold cache, first refresh in flight
        // — CR #1057: the probe is async-refreshed, NEVER a sync write on
        // this path: the writers paid twice for that, and a wedged bind does
        // not fail fast). Pure cache read; never throws; never blocks.
        captureBindWrite: captureBindWriteVerdict(),
        // #1695 — the loaded config's counts (apiKeys / customEndpoints /
        // routing rules): NUMBERS ONLY, never a name or a value — an ungated
        // fleet-read field must not carry credential material. Additive;
        // nothing gates on it, older parsers ignore it. All three zero with a
        // missing-or-`{}` config: the 13/12 empty-config class this names.
        configShape,
        // #1667 — the Codex weekly bucket as the last `cx@` responses reported
        // it: one entry per account, numbers and booleans only (never a token,
        // never an account id — the watcher holds a digest, not the id).
        // Always present: an empty list means THIS process has served no Codex
        // response yet — a relay sidecar in NOMINAL mode never does, so the
        // reading an operator wants is the HUB's. Additive; nothing gates on it.
        codexUsage: codexUsageHealth(),
        // #1876 — Anthropic's own gauges as the last native responses reported
        // them: one entry per credential (keyed by a digest), the 5 h and 7 d
        // windows' utilization (a FRACTION: 0.37 = 37 %) and reset (epoch
        // seconds), the last status, the claim, and when each field was read.
        // A field a response did not carry keeps its previous value and its
        // own read time — never 0. Always present: an empty list means THIS
        // process has served no native response yet; on a NOMINAL relay seat
        // the reading an operator wants is the HUB's. Additive; nothing gates.
        anthropicUsage: anthropicUsageHealth(),
        // #1697 — the usage ledger's process counters: `enabled` (a directory
        // is configured and the kill switch is off), `written`, `dropped`,
        // `lastError`. Additive; nothing gates on it. A NOMINAL relay seat is
        // `enabled` with 0 written by contract — the hub captures.
        usageLedger: usageLedgerHealth(),
        // #1963 (C) — the stored-key startup probe's verdicts, OPT-IN
        // (CLAUDISH_STORED_KEY_PROBE=1): one entry per probeable variable whose
        // key is present, with the issuer's status and a 12-hex SHA-256 prefix
        // an operator compares across seats. ABSENT when the probe was never
        // armed — "not measured" must not read as "all keys fine". Armed, a
        // `phase` says where the pass stands (review 25/12): `probing` (in
        // flight), `done` (keys holds its rows), `nothing-to-probe` (no
        // probeable stored key present — keys stays empty for good). Never a
        // key, never a body.
        ...storedKeyProbeHealth(),
      },
      stalled ? 503 : 200
    );
  });

  // Token counting
  app.post("/v1/messages/count_tokens", async (c) => {
    try {
      // #548 — same client-error terminal 400 as /v1/messages: the body read
      // throws a SyntaxError on empty / non-JSON input that the catch below
      // maps to a retryable 500 (which relays count toward hub hysteresis).
      // Answered before the freeze gate, handler resolution and any forward.
      // readRequestBody, not c.req.json: a relay-compressed forward carries
      // content-encoding: gzip and must inflate here too (#717 fix, 06/11) —
      // the sidecar forwards the path the client hit, this one included.
      let body: any;
      try {
        body = await readRequestBody(c);
      } catch (parseErr) {
        return c.json(
          wrapAnthropicError(400, `Invalid request body: ${(parseErr as Error)?.message ?? parseErr}`, "invalid_request_error"),
          400
        );
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return c.json(
          wrapAnthropicError(400, "Invalid request body: expected a JSON object", "invalid_request_error"),
          400
        );
      }
      // #306 review — same admission freeze as the serving routes: messages
      // are refused during the window, so counting for a message that can no
      // longer be admitted is the asymmetry po-2024 flagged. Same 503 +
      // Retry-After, in-flight streams untouched.
      const freeze = drainFreezeGate();
      if (freeze) return freeze;
      if (typeof body?.model !== "string" || body.model.length === 0) {
        return c.json(
          wrapAnthropicError(400, "missing required field: model"),
          400
        );
      }
      // #412 — same suppression as the serving routes: this resolution writes
      // the dwell pin too, and the keyless guard just below must see the
      // handler the request would ACTUALLY get, not a swapped one. Same bucket
      // as the serving routes too (#552 review, B2): with `undefined` the
      // resolution fell back to the nominal's bucket, so a machine-armed
      // caller counted against the nominal instead of the model that answers,
      // and the nominal landing deleted its session's dwell pin.
      // #1427 — a scoped key's allowlisted explicit pin counts against the
      // model it NAMED, like the serving routes.
      const handler = await getHandlerForRequest(
        body.model,
        0,
        extractSessionKey(body),
        await requestBucketOf(c, body.model),
        undefined,
        // #1839: an opted-out request resolves its own nominal — never a step.
        keylessNativeRequest(c, body.model) || isNoFailoverRequest(c),
        undefined,
        c.req.header("x-claudish-machine") ?? null,
        undefined,
        scopedPinFor(c),
        undefined,
        nominalMachineOf(c, body.model)
      );

      // #412 — same invariant on the counting path as on the serving one, and
      // for the same reason: a keyless request resolves here to a handler that
      // would spend the FLEET's credential. No cascade on this route, so there
      // is no prior attempt to surface — it is always the labeled 401.
      if (isKeylessExempt(c.req.raw) && !(handler instanceof NativeHandler)) {
        // #1490: machine-aware — the lane an override machine's request would
        // spend is its own nominal's.
        const lane = resolveNominalTarget(body.model, undefined, nominalMachineOf(c, body.model)).target;
        logStderr(
          `[ProxyAuth] keyless request for ${body.model} resolves to a server-held credential (${lane}) — refused, zero upstream fetch (count_tokens)`
        );
        return c.json(
          wrapAnthropicError(401, keylessRefusalMessage(body.model, lane), "authentication_error"),
          401
        );
      }

      // If native, forward transparently (all client headers passthrough).
      if (handler instanceof NativeHandler) {
        // Same pin as the serving path: counting against a different model than the
        // one that will answer makes the client's own context accounting drift.
        const pinnedModel = resolveNativeModelPin(
          body.model,
          modelMap,
          process.env,
          machineNominalForRequest(body.model, nominalMachineOf(c, body.model))
        );
        if (pinnedModel) body.model = pinnedModel;
        const HOP_BY_HOP = new Set([
          "host", "connection", "keep-alive", "transfer-encoding", "te",
          "trailer", "upgrade", "content-length",
        ]);
        const reqHeaders: Record<string, string> = { "Content-Type": "application/json" };
        for (const [key, value] of Object.entries(c.req.header())) {
          if (HOP_BY_HOP.has(key.toLowerCase()) || typeof value !== "string") continue;
          reqHeaders[key] = value;
        }
        // #282 — same strip as NativeHandler.handle: the proxy's own headers
        // (cluster key, attribution, hop list) never reach api.anthropic.com.
        stripProxyOwnHeaders(reqHeaders);
        // Proxy key override (same logic as NativeHandler)
        let credentialSubstituted = false;
        if (proxyKeys.length > 0) {
          const authHeader = c.req.header("authorization");
          const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;
          const clientAuthToken = c.req.header("x-api-key") || bearerToken;
          if (matchesProxyKey(clientAuthToken, proxyKeys)) {
            // #439 — this swap is one of the sites that ACCEPT a proxy key:
            // count it when it is the retiring one (no-op outside a window).
            // The middleware's mark on c.req.raw (exemption branch, which
            // count_tokens crosses — /v1/*) keeps one request = one count.
            noteProxyKeyAuthentication(clientAuthToken, c.req.header(), c.req.raw);
            delete reqHeaders["x-api-key"];
            delete reqHeaders["authorization"];
            if (anthropicApiKey) {
              credentialSubstituted = true;
              if (anthropicApiKey.startsWith("sk-ant-oat")) {
                reqHeaders["authorization"] = `Bearer ${anthropicApiKey}`;
              } else {
                reqHeaders["x-api-key"] = anthropicApiKey;
              }
            }
          }
        }

        // #296 — same credential guard as NativeHandler.handle: refuse locally
        // when the post-swap credential is absent (shape A) or foreign
        // (shape B), instead of forwarding to api.anthropic.com.
        const refusalShape = nativeCredentialRefusalShape(reqHeaders, credentialSubstituted);
        if (refusalShape) {
          log(
            `[Native] refused — no Anthropic credential to send (shape=${refusalShape}, model=${body.model}, path=count_tokens)`,
            true
          );
          return nativeCredentialRefusalResponse(body.model);
        }

        // #305 — same mixed-credential strip as NativeHandler.handle.
        const strippedForeign = stripForeignCredentialBesideAnthropic(reqHeaders);
        if (strippedForeign.length > 0) {
          log(
            `[Native] stripped foreign credential beside Anthropic credential (header=${strippedForeign.join(",")}, model=${body.model}, path=count_tokens)`,
            true
          );
        }
        // #305 AC 1 — same measurement instrument (names only, OFF by default).
        if (nativeHeaderNamesLogEnabled()) {
          log(`[Native][hdr-names] ${nativeAuthHeaderNames(c.req.header())} (count_tokens)`, true);
        }

        const res = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
          method: "POST",
          headers: reqHeaders,
          body: JSON.stringify(body),
        });
        return c.json(await res.json());
      } else {
        // OpenRouter handler logic (estimation)
        const txt = JSON.stringify(body);
        return c.json({ input_tokens: Math.ceil(txt.length / 4) });
      }
    } catch (e) {
      // Routing failures are terminal — surface as a non-retryable 400 (bbb448f6).
      if (e instanceof RoutingError) {
        return c.json(wrapAnthropicError(400, e.message, "invalid_request_error"), 400);
      }
      // This branch logged NOTHING at all before: same blind spot as the
      // /v1/messages catch, and this route is on the relay's forward path too.
      logStderr(`[Proxy] ERROR 500 on POST ${c.req.path}: ${e}`);
      return c.json(wrapAnthropicError(500, String(e)), 500);
    }
  });

  /**
   * #306 — admission freeze gate for the drain's final pre-restart window.
   * Returns the 503+Retry-After Response when the freeze is live, null when
   * admissions flow. Called after the body is read (keep-alive hygiene: an
   * unread body would poison the next request on the connection) and before
   * any handler/relay work. In-flight streams never re-enter a route, so they
   * are untouched by construction; /health is not gated, so the drain keeps
   * polling right through the freeze.
   */
  const drainFreezeGate = (): Response | null => {
    const state = admissionFreezeState();
    if (!state.frozen) return null;
    log(`[DrainFreeze] admission refused — 503 + Retry-After (state=${state.reason})`, true);
    return new Response(
      JSON.stringify({
        type: "error",
        error: {
          type: "overloaded_error",
          message:
            "Proxy is draining for a restart (admission freeze). Retry shortly — in-flight streams are unaffected.",
        },
      }),
      {
        status: 503,
        headers: {
          "content-type": "application/json",
          "retry-after": "15",
          // #318 — marks this 503 as OUR deliberate drain window. A relaying
          // sidecar treats an unmarked 503 as a hub failure (markFail + local
          // replay, #299 A's rationale); the marker lets it pass this one
          // through like a 4xx instead. Explicit header, not body sniffing:
          // real provider overloads emit an Anthropic-shaped overloaded_error
          // body too. Never stripped on the hub→relay response path (#282's
          // x-claudish-* strip is native-lane-toward-Anthropic only).
          "x-claudish-drain-freeze": "1",
        },
      }
    );
  };

  // #1963 (B) — an ERROR answer of a relay seat's LOCAL SERVING PIPELINE names
  // why (`x-claudish-relay-local: autonomous|forward-fell-through|loop-back`).
  // The route marks the request the moment it enters the local serving pipeline
  // (after the relay branch); this wrapper labels whatever it returned. Answers
  // returned BEFORE the routing decision (bad-JSON 400, drain freeze, lane stop)
  // name no skipped route and stay unlabelled; the missing-model 400 of
  // /v1/messages is labelled in its own guard, and only for a loop-back or a
  // dead relay (review 25/12). A plain seat — and every NOMINAL forward, which
  // returns above the mark — is never marked: untouched. A healthy answer is
  // never rebuilt (relay-local-answer.ts states why).
  const labelRelayLocalErrorAnswer = async (
    c: Context,
    next: () => Promise<void>
  ): Promise<Response> => {
    await next();
    // Assigned to the context, not merely returned: a route that answered with
    // c.json()/c.body() has FINALIZED it, and Hono's compose keeps `c.res` in
    // that case — a Response only returned by a middleware is ignored.
    const res = c.res;
    // The mode is the one DECIDED AT ROUTING (stored by markRelayLocalAnswer),
    // never a re-read of `relay.alive` here: a local serve can outlast the hub's
    // outage, and a late read would relabel it (review 24/12).
    const labeled = labelRelayLocalError(res, relayLocalAnswerMode(c));
    if (labeled !== res) c.res = labeled;
    return labeled;
  };

  app.post("/v1/messages", labelRelayLocalErrorAnswer, async (c) => {
    // #1697 — the request number once INGESTION assigned it (logRequest). stays
    // undefined for a request that never reaches ingestion (malformed body,
    // lane-budget refusal): the ledger must never fall back to the global
    // counter — under concurrency that would answer ANOTHER request.
    let ledgerReqN: number | undefined;
    try {
      // readRequestBody inflates a gzipped body (WAN external sidecar → hub);
      // identical to c.req.json() on the uncompressed LAN/direct path.
      // #548 — an empty / non-JSON / non-object body is the CLIENT's error: a
      // terminal 400, not a retryable 500 (Claude Code loops on "API error ·
      // Retrying" against a 5xx, and a sidecar's local 500 would pollute the
      // hub-500 signal the relays arm hysteresis on). Answered before the
      // relay branch, handler selection and any upstream call.
      let body: any;
      try {
        body = await readRequestBody(c);
      } catch (parseErr) {
        return c.json(
          wrapAnthropicError(400, `Invalid request body: ${(parseErr as Error)?.message ?? parseErr}`, "invalid_request_error"),
          400
        );
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return c.json(
          wrapAnthropicError(400, "Invalid request body: expected a JSON object", "invalid_request_error"),
          400
        );
      }

      // #1422 — a VALID JSON body with no `model` used to reach the cascade
      // unchanged and die THERE: `requestedModel.toLowerCase()` threw a
      // TypeError, the handler's catch mapped it to a 500, and two such 500s
      // flip a NOMINAL sidecar to AUTONOMOUS (measured 04/12 07:50:06Z on
      // po-2026 — `{}` is the natural minimal body of an auth probe, and a
      // NOMINAL sidecar forwards BEFORE it serves, so the hub paid the 500
      // too). A missing / non-string model is the CLIENT's error: terminal
      // 400, never a throw, never a forward — the same placement as the
      // body-shape guard above, which is the precedent for this shape. The
      // wording is count_tokens' own and contains no word isQuotaExhaustion
      // matches (the #296 / #412 doctrine). No SSE stream is open at this
      // point, so there is nothing to close: the client gets the ordinary
      // error envelope, not a half-open stream.
      if (typeof body.model !== "string" || body.model.length === 0) {
        // #1963 (review 24/12, corrected by the review of 25/12) — this 400
        // returns BEFORE the relay branch, so it carries no routing mark and the
        // (B) middleware would label nothing. The label may name a skipped route
        // ONLY when the seat really skipped one: a loop-back (own id in the hop
        // list) or a dead relay (AUTONOMOUS). On a NOMINAL relay the guard sits
        // before the forward and NO forward was attempted — `relayLocalMode`
        // would say `forward-fell-through`, a route this request never took — so
        // that 400 carries no label: it is the client's error, not the relay's
        // state. The guard MUST stay before any forward (#1422 — a NOMINAL
        // forward of `{}` made the hub pay a 500).
        const refusal = c.json(
          wrapAnthropicError(400, "missing required field: model", "invalid_request_error"),
          400
        );
        const loopedBack = options.relay?.upstream ? requestLoopedBack(c) : false;
        return options.relay?.upstream && (loopedBack || !options.relay.alive)
          ? labelRelayLocalError(refusal, relayLocalMode(options.relay, loopedBack))
          : refusal;
      }

      // #306 — opt-in admission freeze, BEFORE the relay branch: the freeze
      // belongs to THIS container's restart, so a frozen admission must not
      // be forwarded either (a forward would die mid-body when the local
      // container restarts — strictly worse than a clean retryable 503).
      const freeze = drainFreezeGate();
      if (freeze) return freeze;

      // #1055 g2 CR B4 — the operator STOP check sits ABOVE the relay branch,
      // the same placement rule as the freeze above it: the stop file belongs
      // to THIS node's operator, so the stop must hold in BOTH relay modes. A
      // NOMINAL forward would relay a stopped lane to the hub and keep
      // spending (measured: 200 with the hub called, both ingresses), and a
      // stop enforced only at the hub would miss a sidecar that has gone
      // AUTONOMOUS. The BUDGET admission stays BELOW the relay (see there):
      // only the node that serves counts tokens — for relayed traffic that is
      // the hub. A per-request stat of an operator-named file; inert without
      // CLAUDISH_LANE_STOP_DIR / an x-claudish-lane header.
      {
        const stop = laneStopRefusal(
          c.req.header("x-claudish-lane") ?? null,
          (body.model as string) ?? "",
          process.env
        );
        if (stop) return laneBudgetRefusalAnthropic(stop);
      }

      // Sidecar relay (fork extension). In NOMINAL mode (upstream configured +
      // alive) forward the raw request to the central hub and return its piped
      // response. This branch sits BEFORE interceptWebTools / getHandlerForRequest
      // / logRequest, so nominal forwards do NOT capture locally (the hub captures
      // centrally) — mode-aware capture for free. A pre-stream forward failure
      // returns null → fall through to the normal local path for this one request
      // (and feeds the prober's hysteresis toward AUTONOMOUS).
      //
      // #279 — checked BEFORE forwarding: a request whose hop list carries our
      // own instanceId is one of our forwards coming back (boot window before the
      // heartbeat latched selfLoop, or an A→B→A cycle heartbeat identity cannot
      // see). Serving locally is the only reaction — never a refusal.
      const relay = options.relay;
      // #1963 (review 24/12) — the mode is decided HERE, once, before the relay
      // branch: `alive` is the liveness this request was ROUTED with. Reading it
      // later (when the answer is built) would name a route the request did not
      // take — a serve that outlasts the outage would be labelled
      // `forward-fell-through` although no forward was ever attempted.
      const loopedBack = relay?.upstream ? requestLoopedBack(c) : false;
      const routingMode: RelayLocalMode | null = relay?.upstream
        ? relayLocalMode(relay, loopedBack)
        : null;
      if (relay?.upstream && loopedBack) {
        log(
          `[Relay] request returned via ${HOPS_HEADER} — own id in hop list (boot window or relay cycle) — serving LOCALLY`,
          true
        );
      } else if (relay?.upstream && relay.alive) {
        const forwarded = await forwardToUpstream(c, body, relay);
        if (forwarded) return forwarded;
      }
      // #1963 (B) — from here on this seat ANSWERS LOCALLY: the relay is
      // AUTONOMOUS, the forward fell through, or the request looped back. The
      // error answers below carry the label; the (A) conversion reads the mark.
      if (routingMode) markRelayLocalAnswer(c, routingMode);

      // Log tool names in request for debugging WebSearch/WebFetch
      const toolNames = (body.tools || []).map((t: any) => t.name);
      if (toolNames.length > 0) log(`[Proxy] Tools in request: ${toolNames.join(", ")}`);
      // Also check messages for tool_use blocks
      const lastMsg = body.messages?.[body.messages.length - 1];
      if (lastMsg?.content) {
        const blocks = Array.isArray(lastMsg.content) ? lastMsg.content : [];
        const toolUses = blocks.filter((b: any) => b.type === "tool_use");
        if (toolUses.length > 0) log(`[Proxy] Last msg tool_use: ${toolUses.map((t: any) => t.name).join(", ")}`);
      }

      // Intercept WebSearch/WebFetch tool calls and execute via SearXNG
      try {
        const webToolResponse = await interceptWebTools(c, body);
        if (webToolResponse) return webToolResponse;
      } catch (e: any) {
        log(`[WebTools] Intercept error (falling through to normal handler): ${e.message}`);
      }

      // Resolve once for the request log + billing-header strip decision. The
      // cascade below re-resolves as failover state mutates (same source of truth).
      const sessionKey = extractSessionKey(body);

      // #317 option B — per-session output-token ceiling, admission BEFORE any
      // handler resolution: a refused request pays no upstream and writes no
      // failover state (not even the dwell pin the resolution below writes).
      // Inert without CLAUDISH_SESSION_BUDGET_* (null admission, zero work).
      {
        const admission = admitSessionBudget(
          c.req.header("x-claudish-machine") ?? null,
          sessionKey,
          process.env
        );
        if (admission?.refused) return sessionBudgetRefusalAnthropic(admission);
      }

      // #1055 g2 — harness-lane BUDGET admission (per-(lane, model) daily
      // bar). CR B4: the emergency-stop half runs ABOVE the relay branch (see
      // there); this site stays below because only the node that serves
      // counts tokens — on a NOMINAL sidecar the hub admits relayed traffic.
      // CR3 B5: the stop is route-side ONLY — the pre-relay check above is
      // unconditional, so it refuses FIRST on every ingress, hub included;
      // this site is the budget half everywhere. Null
      // (zero work) for every request without an `x-claudish-lane` header —
      // the pre-#1055 path is byte-identical. Refusals are TYPED
      // (`x-claudish-lane-refusal`) so the harness defers the notebook
      // instead of queueing silently; paid before any handler.
      {
        const admission = admitLaneBudget(
          c.req.header("x-claudish-lane") ?? null,
          (body.model as string) ?? "",
          process.env
        );
        if (admission?.refused) return laneBudgetRefusalAnthropic(admission);
      }

      // #83 grain 2: capability vocabulary — lift the session's declaration from
      // trailing assistant history, once per session (the #91 p4 dwell seam),
      // gated CLAUDISH_CAPABILITY_VOCAB (default off → zero work).
      if (sessionKey && isCapabilityVocabEnabled(process.env)) {
        const declared = liftCapabilityDeclaration(sessionKey, body);
        if (declared) log(`[Capability] session=${sessionKey.slice(0, 8)} declared ${JSON.stringify(declared)}`);
      }

      // #275: the nominal bucket computed once for the failover cascade AND the
      // notices — both must key on the same meter or a notice announces a
      // diversion the session never took.
      // #1427 — a scoped inbound key's allowlisted explicit `provider@model`:
      // served as named, and NOT a role request (no mapping, no cascade, no
      // config-arm). The mark was set by the auth middleware; the pin is the
      // model's own spelling, so it applies to THIS id only.
      const scopedPin = scopedPinFor(c);
      const requestRole = roleOfRequest(body.model, scopedPin);
      const requestBucket = await requestBucketOf(c, body.model);
      // #412 — the SAME suppression as the cascade below: this resolution is
      // not a dry run (it writes the per-session dwell pin and decides the
      // billing-header strip), so letting it swap behind a keyless native
      // request would both mislabel the log and write fleet state.
      // #769 — the entry resolution swaps to the armed cascade's CURRENT step;
      // when that step cannot be routed on THIS host the throw must not end the
      // request: handleWithCascade re-resolves per attempt and skips forward.
      // The handler read here only feeds the request log and the billing-header
      // strip, neither of which a routable step would change — a null is
      // tolerated, and a client-named spec keeps its terminal 400 (role null).
      let handler: Awaited<ReturnType<typeof getHandlerForRequest>> | null = null;
      try {
        handler = await getHandlerForRequest(
          body.model,
          0,
          sessionKey,
          requestBucket,
          undefined,
          // #1839: the same suppression for an opted-out request — the entry
          // resolution must not swap to a step (nor write its dwell pin).
          keylessNativeRequest(c, body.model) || isNoFailoverRequest(c),
          undefined,
          c.req.header("x-claudish-machine") ?? null,
          undefined,
          scopedPin,
          undefined,
          nominalMachineOf(c, body.model)
        );
      } catch (e) {
        if (!(e instanceof RoutingError) || requestRole == null) throw e;
        log(
          `[Failover] entry-resolution UNROUTABLE ${requestRole} (${body.model}): ${e.message} — the cascade walk skips forward (#769)`,
          true // forceConsole — operational event, countable marker
        );
      }
      logRequest(body, handler?.constructor.name ?? "cascade", c.req.raw, hostnameConfig.remoteAddrMap);
      ledgerReqN = keyedRequestNumberFor(c.req);
      // #2052 — the ledger plane is stamped at ADMISSION, once: the routing mode the
      // relay branch decided above (autonomous / fell through / loop-back, or none on a
      // hub or plain seat). `answeredRequest` may run after the mailbox has flipped.
      noteRelayPlane(ledgerReqN, relayLocalAnswerMode(c));
      stripBillingHeaderFromBody(body, handler instanceof NativeHandler);

      // Route through the budget-failover cascade (nominal → step0 → step1 …),
      // then inject onset/recovery notices. See handleWithCascade / applyFailoverNotices.
      // #1128: apply the served-model header right after the cascade, before the
      // notices — every downstream rebuild copies existing headers, so an early
      // set survives to the wire. Unmarked responses (synthetic answers,
      // refusals, cascade-exhaustion errors) return untouched: omitted, never
      // guessed.
      const cascaded = await handleWithCascade(c, body, body.model, requestBucket);
      // #1963 (A) — a hop's 401 about THIS seat's own credential, on a request
      // the seat answered locally: the #1405 retryable 503, naming the model,
      // the mode and the hop. The ledger is told the answer the client receives
      // (the 503); the hop's attempt stays recorded as its own non-final line.
      const authRefusal = relayLocalAuthRefusal(
        c,
        options.relay,
        typeof body.model === "string" ? body.model : "",
        cascaded
      );
      if (authRefusal) {
        logStderr(
          `[Route] relay local auth refusal -> 503 for "${authRefusal.model}" (${authRefusal.mode}): local hop ${authRefusal.hop} answered HTTP 401 to this seat's credential`
        );
        const refused = c.json(
          wrapAnthropicError(503, authRefusal.message, "overloaded_error"),
          503,
          { "retry-after": String(authRefusal.retryAfterSec) }
        );
        answeredRequest(ledgerReqN, refused);
        return refused;
      }
      // #1697 — the request's answer is known BEFORE any rebuild: the ledger
      // joins by response identity.
      answeredRequest(ledgerReqN, cascaded);
      const response = withServedModelHeader(cascaded);
      const noticed = await applyFailoverNotices(
        response,
        // #1839: an opted-out request was never substituted — nothing to
        // announce, and the notice builders' per-session notified-state is not
        // written for it (the role argument is what gates them, #275).
        isNoFailoverRequest(c) ? null : requestRole,
        sessionKey,
        body.stream === true,
        noticePolicyForIngress(c.req.path, c.req.header(NOTICE_CHANNEL_HEADER)),
        requestBucket,
        servedStepForNotices(c, requestRole) // #431 CR B1: name the step that actually served
      );
      // #1259 C: a CLAUDISH_NO_ANTHROPIC reroute is a substitution too, and the
      // builders above key on a role the asked id usually does not carry.
      const rerouteNoticed = await applyNativeSubstitutionNotice(
        noticed,
        c,
        noticePolicyForIngress(c.req.path, c.req.header(NOTICE_CHANNEL_HEADER)),
        body.stream === true
      );
      // The `await` is load-bearing (218c3586): `return promise` hands it back
      // BEFORE it settles, so a rejection escapes this try/catch entirely and
      // lands in the app.onError backstop instead of the mapped handler below.
      return await applyCapabilityQueryAtCondensation(rerouteNoticed, sessionKey, body.stream === true);
    } catch (e) {
      log(`[Proxy] Error: ${e}`);
      // #1697 — a thrown route is a local answer too (the 400/500/503 below):
      // resolve the ledger's held lines, if the request reached ingestion.
      answeredRequest(ledgerReqN, null);
      // Routing failures are terminal — surface as a non-retryable 400 so the
      // client shows the real reason (e.g. missing key) instead of looping on
      // "API error · Retrying". Other errors stay 500. (bbb448f6.)
      if (e instanceof RoutingError) {
        // #1405 — a relay seat answering locally has no credential for a
        // hub-only model by design; a terminal 400 is the wrong status there.
        // Answer 503 + retry-after so the client retries against the hub.
        const refusal = relayLocalRefusal(options.relay, e, relayLocalAnswerMode(c));
        if (refusal) {
          logStderr(
            `[Route] relay local refusal -> 503 for "${refusal.model}" (${refusal.mode}): ${e.message}`
          );
          return c.json(wrapAnthropicError(503, refusal.message, "overloaded_error"), 503, {
            "retry-after": String(refusal.retryAfterSec),
          });
        }
        return c.json(wrapAnthropicError(400, e.message, "invalid_request_error"), 400);
      }
      // logStderr, NOT log: log() is file-only and a no-op unless --debug, and a
      // hub runs with debug off — so a 500 here was invisible on the very machine
      // that produced it. Measured 2026-09-22 03:18:02Z: 18 requests across 6
      // machines reached no upstream (no [ttft]) and the hub logged nothing,
      // while the relays reported `hub HTTP 500` and armed their AUTONOMOUS
      // hysteresis off it (relay.ts: `res.status >= 500` → markFail). The
      // instrument was verified live in that same window: 773 `[claudish]` lines.
      logStderr(`[Proxy] ERROR 500 on POST ${c.req.path}: ${e}`);
      return c.json(wrapAnthropicError(500, String(e)), 500);
    }
  });

  // OpenAI-compatible ingress. An OpenAI client (sk-agent, any AsyncOpenAI
  // consumer) POSTs here; we translate the body to Anthropic shape, run the
  // SAME routing pipeline as /v1/messages (so the client inherits the cascade,
  // budget failover, accounting, and leak policy), and translate the response
  // back to OpenAI wire shape. Anthropic remains the native ingress; this is a
  // translated ingress into the same pipeline. See CLAUDE.md.
  app.post("/v1/chat/completions", labelRelayLocalErrorAnswer, async (c) => {
    // #1697 — same ingestion-scoped number as /v1/messages (see there).
    let ledgerReqN: number | undefined;
    try {
      // #548 — same client-error terminal 400 as /v1/messages, in this route's
      // OpenAI error envelope: readRequestBody() throws a SyntaxError on
      // empty / non-JSON input that the catch below maps to a retryable 500
      // (which relays count toward hub hysteresis). Answered before the
      // freeze gate, the relay branch and any upstream call.
      let openaiBody: any;
      try {
        openaiBody = await readRequestBody(c);
      } catch (parseErr) {
        return c.json(
          { error: { message: `Invalid request body: ${(parseErr as Error)?.message ?? parseErr}`, type: "invalid_request_error", param: null, code: null } },
          400
        );
      }
      if (openaiBody === null || typeof openaiBody !== "object" || Array.isArray(openaiBody)) {
        return c.json(
          { error: { message: "Invalid request body: expected a JSON object", type: "invalid_request_error", param: null, code: null } },
          400
        );
      }

      // #306 — same admission freeze as /v1/messages, same placement before
      // the relay branch, for the same reason.
      const freeze = drainFreezeGate();
      if (freeze) return freeze;

      // #1055 g2 CR B4 — the operator STOP check above the relay, same rule
      // as /v1/messages (this ingress is the sk-agent wire of #1055's
      // harness): the stop holds on THIS node in BOTH relay modes — a NOMINAL
      // forward would relay a stopped lane to the hub and keep spending. The
      // budget admission stays below the relay (the hub counts relayed
      // tokens). Inert without CLAUDISH_LANE_STOP_DIR / a lane header.
      {
        const stop = laneStopRefusal(
          c.req.header("x-claudish-lane") ?? null,
          typeof openaiBody?.model === "string" ? openaiBody.model : "",
          process.env
        );
        if (stop) {
          return c.json(
            {
              error: {
                message: stop.message,
                type: "rate_limit_error",
                code: null,
              },
            },
            429,
            {
              "retry-after": String(stop.retryAfterSec),
              "x-claudish-lane-refusal": stop.type,
            }
          );
        }
      }

      // Relay (sidecar NOMINAL): forward the RAW OpenAI body to the hub's
      // /v1/chat/completions — the hub translates. Path-aware forward
      // (relay.ts) means this reaches the right hub route, not /v1/messages.
      // #279: same hop-list gate as /v1/messages — a loop can enter on either
      // ingress.
      const relay = options.relay;
      // #1963 (review 24/12) — same routing-time read as /v1/messages: the mode
      // is the liveness this request was routed with, stored before any serve.
      const loopedBack = relay?.upstream ? requestLoopedBack(c) : false;
      const routingMode: RelayLocalMode | null = relay?.upstream
        ? relayLocalMode(relay, loopedBack)
        : null;
      if (relay?.upstream && loopedBack) {
        log(
          `[Relay] request returned via ${HOPS_HEADER} — own id in hop list (boot window or relay cycle) — serving LOCALLY`,
          true
        );
      } else if (relay?.upstream && relay.alive) {
        const forwarded = await forwardToUpstream(c, openaiBody, relay);
        if (forwarded) return forwarded;
      }
      // #1963 (B) — same mark, same meaning as /v1/messages: from here on this
      // seat answers locally.
      if (routingMode) markRelayLocalAnswer(c, routingMode);

      if (typeof openaiBody?.model !== "string" || openaiBody.model.length === 0) {
        return c.json(
          { error: { message: "missing required field: model", type: "invalid_request_error", param: "model", code: null } },
          400
        );
      }

      const anthropicBody = convertOpenAIRequestToAnthropic(openaiBody);
      // #2027 — same carriage for the `strict` a client wrote on its tools: the
      // Anthropic tool shape has no room for it. ComposedHandler hands the
      // client's `tools` to the adapter beside the body.
      const clientTools = readClientTools(openaiBody);
      if (clientTools !== undefined) {
        (c as { set: (key: string, value: unknown) => void }).set(CLIENT_TOOLS_CONTEXT_KEY, clientTools);
      }
      // #1872 — the client's depth knob is NOT folded into the converted body
      // (its keys and bytes stay today's). It rides the Hono Context and is
      // written back by ComposedHandler's 5a-ter on the OpenAI wire of a custom
      // endpoint only — never to a built-in provider on the same wire. An
      // unknown value is dropped with a debug log, never thrown.
      const clientDepth = readClientChatTemplateReasoningEffort(openaiBody);
      if (clientDepth !== undefined) {
        // Hono's `Context` is generic over its Variables and this app declares
        // none; the narrow `set` shape keeps the cast local.
        (c as { set: (key: string, value: unknown) => void }).set(
          CLIENT_CHAT_TEMPLATE_REASONING_EFFORT_CONTEXT_KEY,
          clientDepth
        );
      }
      // #1993 — same carriage for `response_format`, which the converted
      // (Anthropic) body cannot express: step 5a-quater writes it back.
      const clientResponseFormat = readClientResponseFormat(openaiBody);
      if (clientResponseFormat !== undefined) {
        (c as { set: (key: string, value: unknown) => void }).set(
          CLIENT_RESPONSE_FORMAT_CONTEXT_KEY,
          clientResponseFormat
        );
      }
      const wantsStream = openaiBody.stream === true;

      // #317 option B — same admission as /v1/messages, on the OpenAI wire
      // shape this ingress speaks (sk-agent / AsyncOpenAI consumers get a
      // programmatic consumer's error envelope, with the same retry-after).
      {
        const openaiSessionKey = extractSessionKey(anthropicBody);
        const admission = admitSessionBudget(
          c.req.header("x-claudish-machine") ?? null,
          openaiSessionKey,
          process.env
        );
        if (admission?.refused) {
          return c.json(
            {
              error: {
                message: admission.message,
                type: "rate_limit_error",
                code: null,
              },
            },
            429,
            { "retry-after": String(admission.retryAfterSec) }
          );
        }
      }

      // #1055 g2 CR B3 — the lane admission mirrors here too. The repo names
      // this ingress as the sk-agent one in four places (route comments,
      // openai-ingress.md, #1055's harness IS an sk-agent agent), so the
      // budget must gate this wire exactly like /v1/messages. CR B4: the
      // emergency-stop half runs ABOVE the relay branch on both wires (see
      // the pre-relay stop block); this admission is the budget half.
      // Same typed header as the native ingress; the ledger keys on the same
      // client spelling (`anthropicBody.model` — pre-pin, pre-failover).
      {
        const admission = admitLaneBudget(
          c.req.header("x-claudish-lane") ?? null,
          (anthropicBody.model as string) ?? "",
          process.env
        );
        if (admission?.refused) {
          return c.json(
            {
              error: {
                message: admission.message,
                type: "rate_limit_error",
                code: null,
              },
            },
            429,
            {
              "retry-after": String(admission.retryAfterSec),
              "x-claudish-lane-refusal": admission.type,
            }
          );
        }
      }

      // #275: same one-bucket-per-request rule as /v1/messages (see there).
      // #1427 — and the same scoped-key pin: this ingress shares the auth
      // middleware, so a pinned request must resolve as pinned here too.
      const scopedPin = scopedPinFor(c);
      const requestRole = roleOfRequest(anthropicBody.model, scopedPin);
      const requestBucket = await requestBucketOf(c, anthropicBody.model);
      // #412 — the OpenAI-compatible ingress resolves the handler for the same
      // two reasons as /v1/messages (log label + billing strip, plus the dwell
      // pin it writes as a side effect), so it carries the same suppression.
      // #769 — same entry tolerance as /v1/messages: this ingress feeds the
      // same cascade walk, so an unroutable CURRENT step must reach it instead
      // of ending the request on a routing 400.
      let handler: Awaited<ReturnType<typeof getHandlerForRequest>> | null = null;
      try {
        handler = await getHandlerForRequest(
          anthropicBody.model,
          0,
          extractSessionKey(anthropicBody),
          requestBucket,
          undefined,
          // #1839: the same suppression as /v1/messages.
          keylessNativeRequest(c, anthropicBody.model) || isNoFailoverRequest(c),
          undefined,
          c.req.header("x-claudish-machine") ?? null,
          undefined,
          scopedPin,
          undefined,
          nominalMachineOf(c, anthropicBody.model)
        );
      } catch (e) {
        if (!(e instanceof RoutingError) || requestRole == null) throw e;
        log(
          `[Failover] entry-resolution UNROUTABLE ${requestRole} (${anthropicBody.model}): ${e.message} — the cascade walk skips forward (#769)`,
          true // forceConsole — operational event, countable marker
        );
      }
      logRequest(anthropicBody, handler?.constructor.name ?? "cascade", c.req.raw, hostnameConfig.remoteAddrMap);
      ledgerReqN = keyedRequestNumberFor(c.req);
      // #2052 — same admission stamp as /v1/messages above.
      noteRelayPlane(ledgerReqN, relayLocalAnswerMode(c));
      stripBillingHeaderFromBody(anthropicBody, handler instanceof NativeHandler);

      // Route through the cascade, then inject onset/recovery notices on the
      // Anthropic-shape response BEFORE translation to OpenAI wire shape. #229:
      // this ingress's consumers are programmatic (sk-agent, any AsyncOpenAI
      // client) — the notice rides the response header, NOT the content, so an
      // empty model output stays visibly empty instead of being masked by the
      // notice-as-answer.
      const cascaded = await handleWithCascade(c, anthropicBody, anthropicBody.model, requestBucket);
      // #1963 (A) — same conversion as /v1/messages, built HERE in the OpenAI
      // wire shape: the error translation below rebuilds its headers from
      // scratch, so a retry-after set on an Anthropic-shaped 503 would be lost.
      const authRefusal = relayLocalAuthRefusal(
        c,
        options.relay,
        typeof anthropicBody.model === "string" ? anthropicBody.model : "",
        cascaded
      );
      if (authRefusal) {
        logStderr(
          `[Route] relay local auth refusal -> 503 for "${authRefusal.model}" (${authRefusal.mode}): local hop ${authRefusal.hop} answered HTTP 401 to this seat's credential`
        );
        const refused = c.json(
          { error: { message: authRefusal.message, type: "overloaded_error", code: null } },
          503,
          { "retry-after": String(authRefusal.retryAfterSec) }
        );
        answeredRequest(ledgerReqN, refused);
        return refused;
      }
      // #1697 — the request's answer is known BEFORE any rebuild: the ledger
      // joins by response identity.
      answeredRequest(ledgerReqN, cascaded);
      let response = withServedModelHeader(cascaded);
      response = await applyFailoverNotices(
        response,
        // #1839: the same suppression as /v1/messages.
        isNoFailoverRequest(c) ? null : requestRole,
        extractSessionKey(anthropicBody),
        wantsStream,
        noticePolicyForIngress(c.req.path, c.req.header(NOTICE_CHANNEL_HEADER)),
        requestBucket,
        servedStepForNotices(c, requestRole) // #431 CR B1: name the step that actually served
      );
      // #1259 C: same channel as the notice above (the header — never the
      // content on this ingress); set before the translation below, which
      // rebuilds its headers and carries it with `carryNoticeHeader`.
      response = await applyNativeSubstitutionNotice(
        response,
        c,
        noticePolicyForIngress(c.req.path, c.req.header(NOTICE_CHANNEL_HEADER)),
        wantsStream
      );

      // Translate the final Anthropic response to OpenAI shape.
      if (!response.ok) {
        // Error: convert the Anthropic error envelope to OpenAI's error shape so
        // an OpenAI SDK can surface it instead of choking on the foreign body.
        let errJson: any;
        try {
          errJson = await response.json();
        } catch {
          errJson = { error: { type: "api_error", message: `upstream HTTP ${response.status}` } };
        }
        const anthropicErr = errJson?.error ?? errJson;
        const oaiErr = {
          error: {
            message: anthropicErr.message ?? `upstream HTTP ${response.status}`,
            type: anthropicErr.type ?? "api_error",
            code: anthropicErr.code ?? null,
          },
        };
        // #1213 — this rebuild drops the hub's response headers, and the
        // upstream-error marker is one of them. A relay is path-aware: a
        // sidecar forwards /v1/chat/completions to this route, and without the
        // marker on the translated error it reads a plain 5xx — the hub's own
        // death — and replays locally (sk-agent and nb_coder ride this ingress).
        // The same carry as the notice and the served-model header below.
        // #1963 — the upstream-auth marker (#1963) rides the same rebuild, same
        // site: a plain seat's 401 keeps its typed fact on this wire too.
        return carryUpstreamAuthRefusal(
          response,
          carryUpstreamErrorMarker(response, c.json(oaiErr, response.status as any))
        );
      }

      if (wantsStream) {
        // #229 review: both translations below rebuild their headers from
        // scratch, which is where the notice header set above used to die —
        // consumed (dedup + recovery-budget side effects) then never delivered.
        // #1128: the served-model header dies at the same seam — carried the
        // same way (carryServedModelHeader), around the notice carry.
        return carryServedModelHeader(
          response,
          carryNoticeHeader(
            response,
            createOpenAIChatStreamFromAnthropic(response, anthropicBody.model)
          )
        );
      }
      const message = await response.json();
      return carryServedModelHeader(
        response,
        carryNoticeHeader(
          response,
          c.json(anthropicMessageToChatCompletion(message, anthropicBody.model), {
            headers: { "Content-Type": "application/json" },
          })
        )
      );
    } catch (e) {
      log(`[Proxy] /v1/chat/completions error: ${e}`);
      // #1697 — a thrown route is a local answer too (the 400/500/503 below).
      answeredRequest(ledgerReqN, null);
      // Same RoutingError doctrine as /v1/messages (bbb448f6), on the OpenAI
      // wire shape this ingress speaks — this route resolves through the same
      // getHandlerForRequest, so the missing-credential throw reaches it too.
      if (e instanceof RoutingError) {
        // #1405 — same relay-local exception as /v1/messages: a relay seat that
        // answered locally holds no credential for a hub-only model by design,
        // so it refuses 503 + retry-after (the client retries) instead of the
        // terminal 400 a plain seat still earns.
        const refusal = relayLocalRefusal(options.relay, e, relayLocalAnswerMode(c));
        if (refusal) {
          logStderr(
            `[Route] relay local refusal -> 503 for "${refusal.model}" (${refusal.mode}): ${e.message}`
          );
          return c.json(
            { error: { message: refusal.message, type: "overloaded_error", code: null } },
            503,
            { "retry-after": String(refusal.retryAfterSec) }
          );
        }
        return c.json(
          { error: { message: e.message, type: "invalid_request_error", code: null } },
          400
        );
      }
      return c.json(
        { error: { message: String(e), type: "api_error", code: null } },
        500
      );
    }
  });

  // #2076 — the shutdown admission gate. `refusingAfterStop` flips on the
  // FIRST instruction of `shutdown()` (below), and every request the server
  // still receives on an inference route from then on is answered by the gate
  // in `fetch` — before Hono runs, so before any capture, any routing, any
  // relay forward and any provider call. The listening socket is already
  // closed at that point; what still arrives rides a connection that was busy
  // at the signal (a relay keeps its keep-alive pool). Measured 28/12: 18
  // requests in 30 s of grace, 10 of them cut mid-answer at the exit. The
  // rule, its bounds and its wording live in fork/server/shutdown-refusal.ts.
  let refusingAfterStop = false;
  let refusedAfterStop = 0;

  const server = serve({
    fetch(req: Request, env: any, ctx?: { remoteAddress?: { address?: string } }): Response | Promise<Response> {
      // #2076 — the first thing a request meets once the stop signal has
      // landed. Only this branch is async: the serving path is untouched.
      if (refusingAfterStop && isShutdownRefusedRequest(req)) {
        refusedAfterStop++;
        return refuseAfterStop(req);
      }
      if (!req.headers.get("x-forwarded-for") && !req.headers.get("x-real-ip")) {
        const addr = ctx?.remoteAddress?.address;
        if (addr) hostnameConfig.remoteAddrMap.set(req, addr);
      }
      // @ts-expect-error — Bun's third argument is the server-info object, not a Fetch ExecutionContext
      return app.fetch(req, env, ctx) as Response | Promise<Response>;
    },
    port,
    hostname: hostnameConfig.hostname,
  });

  // Port resolution
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr?.port ? addr.port : port;
  if (actualPort !== port) port = actualPort;

  // In-flight request registry for the shutdown bound (#630). Tracked HERE, at
  // the server, because this is the only layer that sees both shapes that
  // matter: a response a client is still waiting for (must not be cut) and a
  // socket whose client vanished mid-request (must not hold the stop). The
  // stream tracker cannot answer this — `stream:false` work (`/compact`) never
  // registers as a stream, and a half-written request never registers at all.
  // `request` fires on HEADERS, so membership alone must not gate the stop:
  // consumableInFlight() counts an entry only when the body has fully arrived
  // (`req.complete`) and the response is not yet written (`!res.writableEnded`)
  // — work a client can still consume. A half-written request (headers sent,
  // body missing) is therefore worth waiting NOTHING for, which is the rule the
  // motivating case needs: an agent killed mid-turn leaves exactly that shape.
  const inFlight = new Set<{ req: IncomingMessage; res: ServerResponse }>();
  const consumableInFlight = (): number => {
    let n = 0;
    for (const { req, res } of inFlight) {
      if (req.complete && !res.writableEnded) n++;
    }
    return n;
  };
  server.on("request", (req, res) => {
    const entry = { req, res };
    inFlight.add(entry);
    let counted = true;
    const done = () => {
      if (!counted) return;
      counted = false;
      inFlight.delete(entry);
    };
    res.on("close", done);
    res.on("finish", done);
  });

  log(`[Proxy] Server started on port ${port}`);

  // Warm pricing cache in background (non-blocking)
  warmPricingCache().catch(() => {});

  // #1209 (2/2) — measure whether THIS runtime surfaces a `stream:false` client's
  // departure before the first write (bun < 1.4 does not), publish it on /health
  // and say it out loud when the capability is missing. Fire-and-forget, bounded,
  // never throws; see fork/client-gone-detect.ts for the measured matrix.
  startClientGoneDetectionProbe();

  // Warm recommended models from Firebase in background (non-blocking)
  warmRecommendedModels().catch(() => {});

  // Warm model catalog resolvers in background (non-blocking).
  // OpenRouter is the only registered resolver post-commit-5 — the LiteLLM
  // resolver was removed (claudish doesn't fetch LiteLLM's catalog anymore).
  warmAllCatalogs(["openrouter"]).catch(() => {
    // Warming failures are non-fatal — resolver falls back to passthrough
  });

  return {
    port,
    url: `http://${hostnameConfig.hostname}:${port}`,
    // #255: the SIGTERM path logs this at the die — the tracker lives inside
    // this closure, and /health stops answering once close() drops the socket.
    getActiveStreams: () => streamTracker.getActiveStreams(),
    shutdown: async () => {
      // #2076 — the FIRST instruction, so that "received after the stop
      // signal" has an exact meaning: everything the server receives from
      // here on is refused (the gate in `fetch` above). Read once per
      // shutdown; `CLAUDISH_SHUTDOWN_REFUSE=0` keeps today's behaviour, where
      // such a request is served and then cut.
      const refusing = shutdownRefuseEnabled();
      if (refusing) {
        refusingAfterStop = true;
        // #2076 (4) — a response still in progress whose headers have NOT left
        // yet says `Connection: close` when they do: the process is going
        // away and a client must not read that connection as reusable. The
        // responses whose headers left long ago (an SSE stream mid-answer) are
        // untouched — they finish under the same bound as before.
        for (const { res } of inFlight) {
          if (!res.headersSent) {
            try {
              res.setHeader("connection", "close");
            } catch {
              // The response left between the two reads — nothing left to mark.
            }
          }
        }
      }
      clearInterval(lagTimer);
      // #630: `server.close()` drops the listening socket immediately, then
      // waits for EVERY connection to end — including one whose client died
      // mid-request. Measured 2026-10-24 on the real path (hub po-2025):
      // `shutdown()` did not resolve until the client socket was destroyed
      // (3046 ms, resolving exactly at the destroy, with a partial POST held
      // open), and a throwaway container carrying one half-written request took
      // 21 401 ms to stop against 482 ms with no client at all. With
      // `stop_grace_period: 120s` a recreate can therefore spend up to two
      // minutes with the hub down, and the drain's true-zero cannot prevent it:
      // that instrument counts tracked STREAMS, while a half-written request
      // never registers and a `stream:false` turn (`/compact`) is not a stream.
      //
      // So wait for work a client can still CONSUME — a request whose body has
      // fully arrived (`req.complete`) and whose response is not yet written
      // (`!res.writableEnded`) — on a bound, then cut. A half-written request
      // earns NOTHING: its client is still composing the ask and cannot consume
      // an answer, and it is the exact shape an agent killed mid-turn leaves
      // behind (holding the stop for the full grace with the listener already
      // down). An idle keep-alive socket is worth nothing either (measured
      // 483 ms to stop with one open) — it never fires `request` at all.
      // Because only consumable work is counted, the grace no longer costs
      // anything on the dead-client path: an operator can raise it toward
      // `stop_grace_period` (long `stream:false` turns, `/compact`) without
      // stretching the dead-client window.
      // Compose injects this name as "" when unset (#310) — and Number("") is
      // 0, so a `?? default` read would turn an unset knob into an instant
      // cut. Same empty-safe shape as the first-event watchdog: "", garbage
      // and negatives all mean the default; "0" stays a deliberate instant cut.
      const rawGrace = process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
      const parsedGrace = Number(rawGrace);
      const graceMs = !rawGrace || !Number.isFinite(parsedGrace) || parsedGrace < 0 ? 30_000 : parsedGrace;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
      const deadline = Date.now() + graceMs;
      let consumable = consumableInFlight();
      while ((consumable > 0 || streamTracker.getActiveStreams() > 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        consumable = consumableInFlight();
      }
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      // #2076 (6) — one line at the end: how many requests the gate refused.
      // After the cut, since nothing can arrive past it. A zero is written
      // too: the line's presence says the gate was armed and counted.
      if (refusing) emitShutdownRefusalCount(refusedAfterStop);
      // The cut above does not reach a connection still being PARSED — Bun's
      // compat leaves a half-written request out of the connection registry, so
      // the close callback would wait for that client forever (measured: still
      // 3017 ms after a 300 ms grace, resolving only when the client itself
      // destroyed the socket). Settle on a bound instead: whoever called
      // shutdown is exiting or re-binding, and an unbounded wait here is the
      // 120 s outage this whole path exists to avoid.
      await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 250))]);
    },
  };
}

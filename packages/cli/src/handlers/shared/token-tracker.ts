/**
 * TokenTracker — unified token tracking and cost accounting.
 *
 * Replaces the 8 independent writeTokenFile implementations scattered
 * across handlers. Supports three token tracking strategies:
 *
 *   1. Standard (most handlers): assign input, accumulate output
 *   2. Accumulate-both (OllamaCloud): both input and output are accumulated
 *   3. Delta-aware (OpenAI): tracks input delta with race-condition detection
 *      for concurrent conversations sharing the same handler
 */

import { TOOL_NAME_SHAPE } from "../../adapters/tool-name-utils.js";
import { type PlanUsage, isPlanStale } from "../../auth/quota/types.js";
import { writeFileAtomic } from "../../fs-atomic.js";
import { type InBandApiErrorRecord, inBandErrorCodeKey } from "../../in-band-api-error.js";
import { log } from "../../logger.js";
import { hasProviderPrefix } from "../../providers/model-parser.js";
import { resolveTokenFilePath } from "../../session/token-file.js";
import {
  type ModelPricing,
  type RequestBilling,
  getModelPricing,
} from "./remote-provider-types.js";

/**
 * The pooled allowance's status-line label (allowance §3.3). Epochs are Unix
 * SECONDS, so a shell can hand them to `date` unchanged; null outside a gap.
 */
export interface AllowanceLabel {
  level: "ok" | "warn" | "critical";
  /** Combined remaining in % of combined capacity; null when no account has been read. */
  remainingPct: number | null;
  gapStartSec: number | null;
  gapEndSec: number | null;
  /** When the evaluation ran (ms). Not written to the file. */
  observedAt: number;
}

/** An `allowance` key older than this is omitted, as a stale `plan` is. */
export const ALLOWANCE_LABEL_STALE_MS = 10 * 60 * 1000;

export interface TokenTrackerConfig {
  contextWindow: number;
  providerName: string;
  modelName: string;
  /** Display name for the provider (e.g., "OpenAI", "Gemini") */
  providerDisplayName?: string;
  /**
   * `false` keeps every counter but never writes the status-line token file.
   * An `--advisor` panel handler sets it: the file is keyed by
   * `CLAUDISH_TOKEN_FILE` before the port, so no port value can keep a panel
   * call from repainting the main session's status line. Default `true`.
   */
  writesTokenFile?: boolean;
}

/**
 * The cached breakdown of a turn's input tokens, for COST ONLY.
 *
 * Every `update*` method below still takes the FULL context size as its
 * `inputTokens` argument — that number answers "how full is the conversation"
 * and drives the status line's occupancy bar. This object rides alongside and
 * answers a different question: how much of that context the provider served
 * from its prompt cache, and therefore may bill at a lower rate.
 *
 * Both counts are SUBSETS of `inputTokens`, not additions to it.
 */
export interface UsageCacheDetail {
  /** Tokens served from the provider's prompt cache this turn. */
  cacheReadTokens: number;
  /** Tokens written into the provider's prompt cache this turn. */
  cacheCreationTokens: number;
  /**
   * The provider reported no usage and `inputTokens` is claudish's own guess: a
   * context figure, never a price.
   */
  inputEstimated?: true;
}

/**
 * Strip a `provider@` routing prefix from a model spec.
 *
 * The status line renders `"<provider_name> <model_name>"`, so a model_name that
 * still carries its routing prefix names the provider twice — `qtoken@qwen3.7-plus`
 * under the "Alibaba Token Plan" label reads as "Alibaba Token Plan qtoken@qwen3.7-plus".
 * ComposedHandler already enforces a bare `modelName`, but a fallback override
 * comes from a transport and this is cheap insurance.
 *
 * A wire id that starts with "@" (`@preset/example`) carries no provider and is
 * kept whole; `openrouter@@preset/example` loses only `openrouter@`.
 */
export function stripProviderPrefix(name: string): string {
  if (!hasProviderPrefix(name)) return name;
  return name.slice(name.indexOf("@") + 1);
}

/**
 * The amount to SUBTRACT from a turn's computed cost because part of its input
 * was served from the provider's prompt cache.
 *
 * Written as a subtraction rather than folded into the input term on purpose:
 * with no `cacheReadCostPer1M` anywhere in the tree the rate defaults to
 * `inputCostPer1M`, the difference is exactly 0, and every existing session's
 * cost is bit-identical to what it was before the cache split landed. A
 * rewritten input term could not make that claim as cheaply.
 *
 * `billedInputTokens` is what the CALLING STRATEGY actually charged for, and
 * the `Math.min` against it is load-bearing — not defensive tidiness. The
 * delta-aware strategy charges only the GROWTH in context, so on the real xAI
 * capture (`grok-4.6-openai-advisor-turn1.sse`: prompt 20379, cached 20352) an
 * unclamped discount would subtract 20352 tokens' worth from a 27-token charge
 * and drive `sessionTotalCost` negative. Clamped, the discount can never exceed
 * the charge it is discounting, so per-turn cost stays >= 0 and the session
 * total stays non-negative.
 *
 * Exported because it is the whole of the money change and the only part with
 * arithmetic worth pinning: the field it reads has no producer yet, so a test
 * has to hand it a pricing object to reach any non-zero branch at all.
 */
export function computeCacheReadDiscount(
  pricing: ModelPricing,
  billedInputTokens: number,
  detail?: UsageCacheDetail
): number {
  const cacheReadTokens = detail?.cacheReadTokens ?? 0;
  if (cacheReadTokens <= 0 || billedInputTokens <= 0) return 0;
  // Absent rate => cache reads are priced as ordinary input => no discount.
  // See ModelPricing.cacheReadCostPer1M for why this is a rule, not a ratio.
  const rate = pricing.cacheReadCostPer1M ?? pricing.inputCostPer1M;
  const perMillionSaved = pricing.inputCostPer1M - rate;
  if (!(perMillionSaved > 0)) return 0;
  const discountedTokens = Math.min(cacheReadTokens, billedInputTokens);
  return (discountedTokens / 1_000_000) * perMillionSaved;
}

/**
 * One turn's cost at `pricing`: the whole context and the output at their
 * rates, less the cache-read discount clamped against that context. The
 * arithmetic of `TokenTracker.update`, so a turn priced outside a tracker (a
 * side turn on another model) costs what the same turn would cost inside one.
 */
export function computeTurnCost(
  pricing: ModelPricing,
  inputTokens: number,
  outputTokens: number,
  detail?: UsageCacheDetail
): number {
  return (
    (inputTokens / 1_000_000) * pricing.inputCostPer1M +
    (outputTokens / 1_000_000) * pricing.outputCostPer1M -
    computeCacheReadDiscount(pricing, inputTokens, detail)
  );
}

/**
 * The session-wide figures of one token file, summed across every tracker that
 * writes it.
 *
 * Each handler has its own tracker, and a /model switch moves the session to
 * another handler: with each tracker writing its own totals, the file's
 * `total_cost` dropped to the new handler's figure on every switch. So the
 * session figures (`total_cost`, `billed_input_tokens`, `output_tokens`,
 * `total_tokens`, `tool_calls`, `started_at`) live here, keyed by the file's path; each tracker
 * adds what it charged since its own last write, so switching back to an
 * earlier handler never counts its turns twice. A tracker that never writes the
 * file (`writesTokenFile: false`) never adds to it. The totals last until the
 * proxy that owns the file shuts down (`clearTokenFileTotals`).
 */
interface TokenFileTotals {
  /** The main model's turns, as each tracker's strategy counts them. */
  totalCost: number;
  /**
   * Metered calls claudish made itself for this session (`addSideCost`). In no
   * tracker's own total: `accumulateBoth` assigns that from cumulative tokens, so
   * a cost added there is lost on the next turn. Apart from `totalCost`, because
   * any of it makes the session not free. The file's `total_cost` is the sum.
   */
  sideCost: number;
  billedInputTokens: number;
  outputTokens: number;
  /** Per tracker, its latest request context plus its cumulative output; summed. */
  totalTokens: number;
  toolCalls: Map<string, number>;
  startedAt: number;
  /**
   * A turn's input went unpriced because its count was an estimate, so
   * `totalCost` is too low and stays marked `is_estimated`. Per file, like the
   * total it qualifies.
   */
  hasUnpricedInput?: true;
  /** Part of `totalCost` was charged at an estimated price, so it stays marked `is_estimated`. */
  hasEstimatedCharge?: true;
  /**
   * The last in-band API error a request of this file wrote (`recordInBandApiError`),
   * published as `in_band_api_error`. Per file, like the totals, so a /model switch to
   * another tracker keeps it.
   */
  inBandApiError?: InBandApiErrorRecord;
}

const tokenFileTotals = new Map<string, TokenFileTotals>();

/**
 * Ends the session on the token file at `path`: its totals start from zero for
 * the next tracker that writes it. A proxy calls this at shutdown, so a process
 * that builds proxies one after another (`serve` rebuilding, the probe proxy)
 * never carries one proxy's figures into the next on the same port.
 */
export function clearTokenFileTotals(path: string): void {
  tokenFileTotals.delete(path);
}

/** What one tracker had already added to its token file's totals. */
interface ReportedTotals {
  totalCost: number;
  billedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCalls: Map<string, number>;
}

/**
 * Every cost-bearing update below takes an optional `billing`: the decision of
 * the request whose usage it records (`RequestBilling`, decided when that
 * request was signed). Absent, pricing falls back to `isSubscriptionProvider`,
 * which for a credential-decided provider (`openai-codex`) reads the
 * process-wide last-signed arm. The tracker never stores it: one tracker is
 * shared by every request of its handler, so a stored arm would be the same
 * race one level down.
 */
export class TokenTracker {
  private port: number;
  private config: TokenTrackerConfig;
  private sessionTotalCost = 0;
  private sessionInputTokens = 0;
  private sessionOutputTokens = 0;
  /**
   * The input-token count from the MOST RECENT request, verbatim — never a
   * high-water mark. `sessionInputTokens` is a billing baseline that the
   * delta-aware strategy deliberately refuses to lower (see updateWithDelta),
   * so it is the wrong number to show a user or to seed a placeholder with.
   */
  private lastInputTokens = 0;
  /** Override model name in status line (e.g., after capacity fallback) */
  private modelNameOverride: string | undefined;
  /**
   * Plan usage for the subscription this session is SPENDING, published under
   * the `plan` key for status lines. Held in memory and serialized by
   * writeFile — never fetched there, so publishing costs no extra I/O.
   */
  private planUsage: PlanUsage | undefined;
  /** Last plan written, so setPlanUsage can write on change only. */
  private lastPlanSerialized = "";
  /** The pooled allowance's latest evaluation (allowance §3.3), published under `allowance`. */
  private allowanceLabel: AllowanceLabel | undefined;
  private lastAllowanceSerialized = "";
  /**
   * Tool calls the model emitted this session, by tool name.
   *
   * Counted at the point a tool call is COMPLETE (name known, arguments closed),
   * never per streamed fragment — an `input_json_delta` path would count one
   * `Edit` twenty times. The session summary renders this as a distribution, which
   * is why the per-name breakdown is kept rather than a bare total: "47 calls" is a
   * number, "Read 18 · Edit 12 · Bash 9" is a shape.
   */
  private toolCallsByName = new Map<string, number>();
  /**
   * Wall-clock start of this tracker, i.e. of the proxied session.
   *
   * The token file already carries `updated_at`; a duration needs both ends. Taken
   * at construction because that is when the proxy begins serving, which is the
   * span the user experiences as "the session".
   */
  private readonly startedAt = Date.now();
  /**
   * Every input token this session was BILLED for, summed across turns.
   *
   * Distinct from `sessionInputTokens`, which most strategies ASSIGN rather than
   * accumulate because it answers "how full is the context right now" for the status
   * line. `sessionTotalCost` meanwhile accumulates, so the two are on different bases —
   * a ten-turn session holds one turn's input against ten turns of cost.
   *
   * That mismatch is invisible for the status line and fatal for a savings comparison:
   * pricing one turn of input at Sonnet's rate and subtracting ten turns of real cost
   * understates the saving and can invert its sign, reporting "over by $X" for a session
   * that in fact saved money. This counter is the honest denominator, and it mirrors
   * whatever each strategy actually charged for — the delta on the delta-aware path, the
   * full context on the assignment paths, the running total on accumulate-both.
   */
  private sessionBilledInputTokens = 0;
  /**
   * Cache-read tokens summed across the session, for the accumulate-both
   * strategy ALONE.
   *
   * That strategy ASSIGNS `sessionTotalCost` from cumulative totals rather than
   * accumulating per-turn costs, so a per-turn discount subtracted there is
   * simply overwritten on the next turn. The discount has to be recomputed from
   * a cumulative cache-read total to survive, which is what this counter is.
   * Every other strategy accumulates and needs no such counter.
   */
  private sessionCacheReadTokens = 0;
  /** A turn's input went unpriced because its count was an estimate (`chargedInput`). */
  private unpricedInput = false;
  /** This tracker's share already added to its token file's totals (`tokenFileTotals`). */
  private reported: ReportedTotals = {
    totalCost: 0,
    billedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    toolCalls: new Map(),
  };

  constructor(port: number, config: TokenTrackerConfig) {
    this.port = port;
    this.config = config;
  }

  /**
   * Record one COMPLETED tool call. Unnamed calls are counted under `unknown`
   * rather than dropped: a tool call whose name never arrived is still a tool call,
   * and silently discarding it would make the summary's total disagree with the
   * transcript.
   */
  recordToolUse(name: string): void {
    const trimmed = name.trim();
    // A tool name is an identifier. A name that is not one did not come from a
    // tool: it is text a parser swallowed, and it can carry ARGUMENT VALUES.
    // This map is written to `stats/*.json` and printed in the session summary,
    // neither of which is a redacted surface, so the value must not land here.
    // The call is still counted, under `malformed`, so the total keeps agreeing
    // with the transcript.
    const key = !trimmed ? "unknown" : TOOL_NAME_SHAPE.test(trimmed) ? trimmed : "malformed";
    this.toolCallsByName.set(key, (this.toolCallsByName.get(key) ?? 0) + 1);
  }

  /** Total completed tool calls this session. */
  getToolCallCount(): number {
    let n = 0;
    for (const v of this.toolCallsByName.values()) n += v;
    return n;
  }

  /** Per-tool counts, descending by count. */
  getToolCalls(): Array<{ name: string; count: number }> {
    return [...this.toolCallsByName]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  /** Set an override model name (shown in status line instead of original) */
  setActiveModelName(name: string): void {
    this.modelNameOverride = name;
  }

  /** Update provider display name (e.g., after OAuth resolves the tier) */
  setProviderDisplayName(name: string): void {
    this.config.providerDisplayName = name;
  }

  /**
   * Record plan usage for the provider being spent.
   *
   * Writes the file when the value actually CHANGES, and only then.
   *
   * An earlier version stored without writing, on the reasoning that writeFile
   * already runs on every token update so the next one would pick it up free.
   * That left two holes. A background poll that resolves after a turn's final
   * token write published nothing until the *next* turn — and for a provider
   * polled every 5 minutes on an idle session, that could be never. Worse, an
   * expired reading was only dropped at write time, so a stale `plan` sat in
   * the file indefinitely and the frozen consumer rendered it as current, which
   * is exactly the failure the omit-when-stale rule exists to prevent.
   *
   * Change-triggered is still effectively free: a plan changes at most once per
   * scrape or poll interval, not once per token, so this adds a write every few
   * minutes rather than the per-delta amplification the original note feared.
   */
  setPlanUsage(plan: PlanUsage | undefined): void {
    const next = plan ? JSON.stringify(plan) : "";
    if (next === this.lastPlanSerialized) return;
    this.planUsage = plan;
    this.lastPlanSerialized = next;
    this.rewrite();
  }

  /**
   * Record the pooled allowance's latest evaluation (allowance §3.3). Written on
   * change; the key is omitted once the evaluation is older than
   * ALLOWANCE_LABEL_STALE_MS, the same omit-if-stale rule as `plan`. Epochs
   * only: the status line formats the relative text at render time.
   */
  setAllowanceLabel(label: AllowanceLabel | undefined): void {
    const next = label ? JSON.stringify(label) : "";
    if (next === this.lastAllowanceSerialized) return;
    this.allowanceLabel = label;
    this.lastAllowanceSerialized = next;
    this.rewrite();
  }

  /**
   * Record that a request of this session ended its stream in an in-band API error
   * (`onApiError`, the `[API Error: <code> <message>]` text block), and write the file.
   * Only the code and the time are kept: the message is upstream text and the token file
   * is not a redacted surface. The code is stored as `inBandErrorCodeKey` keys it (its
   * first word, or `malformed` when that is not an identifier or redaction changes it), the key a marker's parsed
   * code is compared by. A team slot or one-shot session reads a marker block as an `api_error` only with this
   * record, since a model can write the same text.
   */
  recordInBandApiError(code: string): void {
    if (this.config.writesTokenFile === false) return;
    const totals = this.fileTotals(resolveTokenFilePath(this.port));
    totals.inBandApiError = { code: inBandErrorCodeKey(code), at: new Date().toISOString() };
    this.rewrite();
  }

  /** Force rewrite the token file with current state */
  rewrite(): void {
    this.writeFile(this.getLastInputTokens(), this.sessionOutputTokens);
  }

  /**
   * Standard update: assign input (latest context), accumulate output.
   * Used by most remote providers (Gemini, AnthropicCompat, Vertex, RemoteProvider, etc.)
   *
   * `turnPricing`, when given, prices this turn instead of the session model's
   * pricing: a caller that knows the turn's price band (the Claude API meter)
   * passes it, and the token file publishes the same rates.
   */
  update(
    inputTokens: number,
    outputTokens: number,
    detail?: UsageCacheDetail,
    billing?: RequestBilling,
    turnPricing?: ModelPricing
  ): void {
    this.sessionInputTokens = inputTokens;
    this.lastInputTokens = inputTokens;
    this.sessionOutputTokens += outputTokens;
    this.sessionCacheReadTokens += detail?.cacheReadTokens ?? 0;

    const pricing = turnPricing ?? this.getPricing(billing);
    const charged = this.chargedInput(inputTokens, pricing, detail);
    this.sessionBilledInputTokens += charged;
    // This strategy charges the whole context every turn, so the whole context
    // is what the cache discount is clamped against.
    this.sessionTotalCost += computeTurnCost(pricing, charged, outputTokens, detail);

    this.writeFile(inputTokens, this.sessionOutputTokens, pricing.isEstimate, pricing);
  }

  /**
   * A turn of the same session on ANOTHER model (a subagent or background turn),
   * priced by the caller at that model's rate: its cost, billed input, cache
   * reads and output are added, and the token file is written. The context
   * figures (`sessionInputTokens`, `lastInputTokens`) are left alone: they
   * describe the main conversation, which this turn is not part of.
   */
  addSideTurn(
    cost: number,
    inputTokens: number,
    outputTokens: number,
    detail?: UsageCacheDetail
  ): void {
    this.sessionTotalCost += cost;
    this.sessionBilledInputTokens += inputTokens;
    this.sessionCacheReadTokens += detail?.cacheReadTokens ?? 0;
    this.sessionOutputTokens += outputTokens;
    this.writeFile(this.getLastInputTokens(), this.sessionOutputTokens);
  }

  /**
   * Add the cost of a metered call claudish made for this session on another
   * model, such as an image description. Cost only: its tokens are not the
   * conversation's. The session is then no longer free, whatever its main model is.
   */
  addSideCost(cost: number): void {
    if (this.config.writesTokenFile === false || !(cost > 0)) return;
    this.fileTotals(resolveTokenFilePath(this.port)).sideCost += cost;
    this.rewrite();
  }

  /**
   * Accumulate both input and output tokens.
   * Used by OllamaCloud where cost is calculated on cumulative totals.
   */
  accumulateBoth(
    inputTokens: number,
    outputTokens: number,
    detail?: UsageCacheDetail,
    billing?: RequestBilling
  ): void {
    this.sessionInputTokens += inputTokens;
    this.lastInputTokens = this.sessionInputTokens;
    this.sessionOutputTokens += outputTokens;
    this.sessionCacheReadTokens += detail?.cacheReadTokens ?? 0;

    const pricing = this.getPricing(billing);
    // ASSIGNED from cumulative totals, so the discount must be cumulative too: a
    // per-turn subtraction here would be thrown away by the next turn's
    // assignment. `sessionCacheReadTokens` is the running total, clamped against
    // the running input total this line is already pricing.
    const cost =
      (this.sessionInputTokens / 1_000_000) * pricing.inputCostPer1M +
      (this.sessionOutputTokens / 1_000_000) * pricing.outputCostPer1M -
      this.cacheReadDiscount(pricing, this.sessionInputTokens, {
        cacheReadTokens: this.sessionCacheReadTokens,
        cacheCreationTokens: 0,
      });
    // OllamaCloud recalculates total cost each time (not incremental)
    this.sessionTotalCost = cost;
    // Assigned, not accumulated, for the same reason the cost above is: this strategy
    // already sums input itself, so `+=` here would count every earlier turn again.
    this.sessionBilledInputTokens = this.sessionInputTokens;

    this.writeFile(this.sessionInputTokens, this.sessionOutputTokens, pricing.isEstimate, pricing);
  }

  /**
   * Charge input that an EARLIER upstream leg of the current request already
   * consumed: cost and the billed-input counter only.
   *
   * A Responses turn whose leg was retried (a stalled or degenerate leg, see
   * `responses-turn.ts`) sent the same body more than once. The last leg is
   * charged by the strategy as usual (`onTokenUpdate`); each earlier leg was a
   * separate upstream request that the provider billed in full (minus cache),
   * and nothing else in the session will ever charge it. Strategy-independent
   * on purpose: under `delta-aware` the last leg is still charged only its
   * growth over the session high-water, which is that strategy's model of the
   * conversation, not of a retry.
   *
   * Never touches the context figures (`sessionInputTokens`, `lastInputTokens`)
   * or output, and does not write the token file: the strategy update that
   * follows does. The cache discount uses the same clamp as `update()`, so a
   * retry that re-sent a cached body is charged as cached.
   */
  addBilledInputTokens(
    inputTokens: number,
    detail?: UsageCacheDetail,
    billing?: RequestBilling
  ): void {
    if (!(inputTokens > 0)) return;
    this.sessionBilledInputTokens += inputTokens;
    this.sessionCacheReadTokens += detail?.cacheReadTokens ?? 0;
    const pricing = this.getPricing(billing);
    this.sessionTotalCost +=
      (inputTokens / 1_000_000) * pricing.inputCostPer1M -
      this.cacheReadDiscount(pricing, inputTokens, detail);
  }

  /**
   * The part of `inputTokens` a turn is charged for: all of it, or none when the
   * count is an estimate. An estimate on a model whose input costs money is
   * remembered, and marks the session's total as estimated; a subscription or a
   * free model misses no cost and is not marked.
   */
  private chargedInput(
    inputTokens: number,
    pricing: ModelPricing,
    detail?: UsageCacheDetail
  ): number {
    if (!detail?.inputEstimated) return inputTokens;
    if (pricing.inputCostPer1M > 0) this.unpricedInput = true;
    return 0;
  }

  /**
   * Delta-aware update with race-condition detection for concurrent conversations.
   * Used by OpenAI handler where multiple conversations may share one handler.
   *
   * inputTokens = full context size from the API (not incremental)
   * Only charges for the delta (new tokens added since last request).
   */
  updateWithDelta(
    inputTokens: number,
    outputTokens: number,
    detail?: UsageCacheDetail,
    billing?: RequestBilling
  ): void {
    let incrementalInputTokens: number;

    // The status file always reports THIS request's context, even when the
    // billing baseline below refuses to move.
    this.lastInputTokens = inputTokens;

    if (inputTokens >= this.sessionInputTokens) {
      // Normal: context grew (continuation)
      incrementalInputTokens = inputTokens - this.sessionInputTokens;
      this.sessionInputTokens = inputTokens;
    } else if (inputTokens < this.sessionInputTokens * 0.5) {
      // Different conversation with much smaller context. The baseline is left
      // where it is on purpose: a concurrent conversation must not reset the
      // main thread's billing high-water and get its own growth charged twice.
      // A compaction lands here too — hence the separate lastInputTokens, which
      // is what the status line reads. Conflating them pinned the status bar at
      // the pre-compaction peak forever ("0% context left" after a clean
      // /compact) because the file was written with a Math.max().
      incrementalInputTokens = inputTokens;
      log(
        `[TokenTracker] Detected concurrent conversation (${inputTokens} < ${this.sessionInputTokens}), charging full input`
      );
    } else {
      // Ambiguous decrease — charge full and update
      incrementalInputTokens = inputTokens;
      this.sessionInputTokens = inputTokens;
      log(
        `[TokenTracker] Ambiguous token decrease (${inputTokens} vs ${this.sessionInputTokens}), charging full input`
      );
    }

    this.sessionOutputTokens += outputTokens;
    this.sessionCacheReadTokens += detail?.cacheReadTokens ?? 0;

    const pricing = this.getPricing(billing);
    const charged = this.chargedInput(incrementalInputTokens, pricing, detail);
    this.sessionBilledInputTokens += charged;
    // The clamp matters MOST here: this strategy charges only the growth, which
    // on a cached continuation is a handful of tokens against a cache read of
    // tens of thousands. Discounting the raw cache-read count would make the
    // turn cost negative. See cacheReadDiscount for the measured capture.
    const cost =
      (charged / 1_000_000) * pricing.inputCostPer1M +
      (outputTokens / 1_000_000) * pricing.outputCostPer1M -
      this.cacheReadDiscount(pricing, charged, detail);
    this.sessionTotalCost += cost;

    this.writeFile(inputTokens, this.sessionOutputTokens, pricing.isEstimate, pricing);
  }

  /**
   * Update with actual cost from the API (e.g., OpenRouter returns cost directly).
   * Falls back to calculated cost when actualCost is 0 or unavailable.
   */
  updateWithActualCost(
    inputTokens: number,
    outputTokens: number,
    actualCost: number | undefined,
    detail?: UsageCacheDetail,
    billing?: RequestBilling
  ): void {
    this.sessionInputTokens = inputTokens;
    this.lastInputTokens = inputTokens;
    this.sessionOutputTokens += outputTokens;
    this.sessionBilledInputTokens += inputTokens;
    this.sessionCacheReadTokens += detail?.cacheReadTokens ?? 0;

    if (typeof actualCost === "number" && actualCost > 0) {
      // NO DISCOUNT on this branch. The provider's own figure is already net of
      // whatever caching it applied; subtracting a cache discount from it would
      // double-count the saving and under-report real spend.
      this.sessionTotalCost += actualCost;
      log(`[TokenTracker] Actual cost from API: $${actualCost.toFixed(6)}`);
    } else {
      // The computed fallback is the `update` arithmetic, so it takes the
      // `update` treatment: full context charged, discount clamped against it.
      const pricing = this.getPricing(billing);
      const inputCost = (inputTokens / 1_000_000) * pricing.inputCostPer1M;
      const outputCost = (outputTokens / 1_000_000) * pricing.outputCostPer1M;
      this.sessionTotalCost +=
        inputCost + outputCost - this.cacheReadDiscount(pricing, inputTokens, detail);
    }

    this.writeFile(inputTokens, this.sessionOutputTokens, undefined, this.getPricing(billing));
  }

  /**
   * For local models: assign input (API reports full context), accumulate output.
   * Cost is always 0 for local models.
   */
  updateLocal(inputTokens: number, outputTokens: number, _detail?: UsageCacheDetail): void {
    // No discount: local models have no pricing at all, so there is nothing to
    // discount. The parameter exists only so every strategy shares one shape and
    // the caller does not have to know which ones care.
    if (inputTokens > 0) {
      this.sessionInputTokens = inputTokens;
      this.lastInputTokens = inputTokens;
    }
    this.sessionOutputTokens += outputTokens;
    this.sessionBilledInputTokens += inputTokens;
    // Local models are free
    this.writeFile(this.sessionInputTokens, this.sessionOutputTokens);
  }

  /** Update just the context window (e.g., after fetching from model API) */
  setContextWindow(contextWindow: number): void {
    this.config.contextWindow = contextWindow;
  }

  /** Current context window in tokens. 0 means "not resolved yet / unknown". */
  getContextWindow(): number {
    return this.config.contextWindow;
  }

  /** Get the current session total cost */
  getTotalCost(): number {
    return this.sessionTotalCost;
  }

  /** Whether the total cost lacks the input of a turn that has a price: 0 is then not "free". */
  hasUnpricedInput(): boolean {
    return this.unpricedInput;
  }

  /** Get current session input tokens (billing baseline — may lag a compaction) */
  getInputTokens(): number {
    return this.sessionInputTokens;
  }

  /**
   * Input tokens from the most recent request — the live context size.
   * Use this for anything user-facing or for seeding a placeholder; use
   * getInputTokens() only for cost accounting.
   */
  getLastInputTokens(): number {
    return this.lastInputTokens || this.sessionInputTokens;
  }

  /** Get current session output tokens */
  getOutputTokens(): number {
    return this.sessionOutputTokens;
  }

  private getPricing(billing?: RequestBilling): ModelPricing {
    return getModelPricing(this.config.providerName, this.config.modelName, billing);
  }

  /** Instance shim over `computeCacheReadDiscount` — see that function. */
  private cacheReadDiscount(
    pricing: ModelPricing,
    billedInputTokens: number,
    detail?: UsageCacheDetail
  ): number {
    return computeCacheReadDiscount(pricing, billedInputTokens, detail);
  }

  private getDisplayName(): string {
    if (this.config.providerDisplayName) return this.config.providerDisplayName;
    const name = this.config.providerName;
    if (name === "opencode-zen") return "Zen";
    if (name === "glm") return "GLM";
    if (name === "openai") return "OpenAI";
    return name.charAt(0).toUpperCase() + name.slice(1);
  }

  /** The totals of the token file at `path`, created empty on first use. */
  private fileTotals(path: string): TokenFileTotals {
    let totals = tokenFileTotals.get(path);
    if (!totals) {
      totals = {
        totalCost: 0,
        sideCost: 0,
        billedInputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        toolCalls: new Map(),
        startedAt: this.startedAt,
      };
      tokenFileTotals.set(path, totals);
    }
    return totals;
  }

  /**
   * Adds what this tracker charged since its last write to the totals of the
   * token file at `path`, and returns those totals. Deltas, never this
   * tracker's whole figures, so trackers sharing a file sum without overlap.
   * `inputTokens` is the context of the request being written: this tracker's
   * `total_tokens` share is that context plus its own cumulative output.
   * `isEstimate` says that the price of what is added is an estimate.
   */
  private addToFileTotals(
    path: string,
    inputTokens: number,
    isEstimate?: boolean
  ): TokenFileTotals {
    const totals = this.fileTotals(path);
    totals.startedAt = Math.min(totals.startedAt, this.startedAt);
    totals.totalCost += this.sessionTotalCost - this.reported.totalCost;
    totals.billedInputTokens += this.sessionBilledInputTokens - this.reported.billedInputTokens;
    totals.outputTokens += this.sessionOutputTokens - this.reported.outputTokens;
    if (this.unpricedInput) totals.hasUnpricedInput = true;
    if (isEstimate && this.sessionTotalCost > this.reported.totalCost) {
      totals.hasEstimatedCharge = true;
    }
    const ownTotalTokens = inputTokens + this.sessionOutputTokens;
    totals.totalTokens += ownTotalTokens - this.reported.totalTokens;
    for (const [name, count] of this.toolCallsByName) {
      const delta = count - (this.reported.toolCalls.get(name) ?? 0);
      if (delta !== 0) totals.toolCalls.set(name, (totals.toolCalls.get(name) ?? 0) + delta);
    }
    this.reported = {
      totalCost: this.sessionTotalCost,
      billedInputTokens: this.sessionBilledInputTokens,
      outputTokens: this.sessionOutputTokens,
      totalTokens: ownTotalTokens,
      toolCalls: new Map(this.toolCallsByName),
    };
    return totals;
  }

  /**
   * Writes the token file. `inputTokens` is this request's context; the
   * session figures come from the file's totals across every tracker writing
   * it (`addToFileTotals`), so `_outputTokens`, this tracker's own count, only
   * documents what each caller hands over.
   */
  private writeFile(
    inputTokens: number,
    _outputTokens: number,
    isEstimate?: boolean,
    requestPricing?: ModelPricing
  ): void {
    // The choke point of every write: each update path ends here.
    if (this.config.writesTokenFile === false) return;
    try {
      // The ONE rule the status line and the end-of-session summary read by.
      const outPath = resolveTokenFilePath(this.port);
      const totals = this.addToFileTotals(outPath, inputTokens, isEstimate);
      const outputTokens = totals.outputTokens;
      const total = totals.totalTokens;
      const cw = this.config.contextWindow;
      // Context occupancy is the CURRENT conversation size, which is `inputTokens` —
      // every strategy passes the latest request's context here (see lastInputTokens).
      // `outputTokens` is a session-CUMULATIVE counter, so folding it in made this
      // percentage decay with session AGE instead of with context use: once lifetime
      // output passed the window the value pinned at 0 and stopped carrying any signal.
      // Measured on a 3-day session: input 94,018 against a 372,000 window, output
      // 2,280,419 cumulative — reported 0% left when 75% was free, which is why a
      // 200K compaction clamp went unnoticed for three days. `total` stays cumulative
      // for `total_tokens`, which is a billing figure and genuinely session-wide: the
      // file's sum over every tracker of its latest context plus its own output.
      //
      // context_left_percent: -1 means "unknown" (no catalog entry for this model)
      const leftPct =
        cw > 0 ? Math.max(0, Math.min(100, Math.round(((cw - inputTokens) / cw) * 100))) : -1;

      // The pricing of the update that is writing, when it has one, so the
      // published rates match the request just charged.
      const pricing = requestPricing ?? this.getPricing();
      const isFreeModel =
        pricing.isFree || (pricing.inputCostPer1M === 0 && pricing.outputCostPer1M === 0);

      const data: Record<string, any> = {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: total,
        total_cost: totals.totalCost + totals.sideCost,
        ...(totals.sideCost > 0 ? { side_cost: totals.sideCost } : {}),
        context_window: cw > 0 ? cw : "unknown",
        context_left_percent: leftPct,
        provider_name: this.getDisplayName(),
        updated_at: Date.now(),
        // The totals cover the whole session, so a free model or a subscription in use now
        // does not make a session free that an earlier turn or a side call was charged in.
        is_free:
          isFreeModel &&
          totals.totalCost === 0 &&
          totals.sideCost === 0 &&
          !totals.hasUnpricedInput,
        is_estimated: isEstimate || totals.hasUnpricedInput || totals.hasEstimatedCharge || false,
        // Session-summary fields. The status line ignores both; they exist because
        // the token file is the only durable record of a session that survives the
        // proxy exiting, and the summary is printed AFTER shutdown (see
        // `session/session-summary.ts`). `started_at` pairs with `updated_at` to
        // give a duration; `tool_calls` is the distribution, not just a total.
        started_at: totals.startedAt,
        tool_calls: [...totals.toolCalls]
          .filter(([, count]) => count > 0)
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
        // The savings baseline's denominator. `input_tokens` above is the CURRENT
        // context (assigned, for the status line's occupancy bar); this is the
        // cumulative billed volume. Pricing the former against a cumulative
        // `total_cost` compares one turn to N and can invert the sign of the result.
        billed_input_tokens: totals.billedInputTokens,
        // The per-million RATES, not a split of the total. Cost accumulates through four
        // different strategies above (standard, accumulate-both, delta-aware,
        // actual-cost), so maintaining a parallel input/output split in each would be
        // four chances to drift from `total_cost`. Publishing the rates lets the summary
        // derive the split and rescale it to whatever `total_cost` actually says, which
        // stays correct even on the actual-cost path where the provider's billed figure
        // overrides our arithmetic entirely.
        input_per_m: pricing.inputCostPer1M,
        output_per_m: pricing.outputCostPer1M,
      };
      // model_name is ALWAYS written, not just when a fallback override is active.
      // The status line's fallback for a missing key is $CLAUDISH_ACTIVE_MODEL_NAME,
      // which is the full routed spec (`qtoken@qwen3.7-plus`) — rendered next to the
      // provider label that produces "Alibaba Token Plan qtoken@qwen3.7-plus". The override
      // still wins when set, because a capacity fallback legitimately needs to show
      // the SUBSTITUTED model rather than the one the user asked for.
      const displayModel = stripProviderPrefix(
        this.modelNameOverride || this.config.modelName || ""
      );
      if (displayModel) {
        data.model_name = displayModel;
      }
      // Plan usage for the subscription actually being spent. Status lines
      // render this INSTEAD of Anthropic's rate limits, which under claudish
      // describe an account the session is not using.
      //
      // Stale readings are OMITTED rather than flagged. The consumer
      // (statusline.sh) reads only `.plan.label` and `.plan.windows[]` and
      // ignores keys it does not know — so a `stale: true` field would be
      // dropped while the numbers beside it still rendered as current. Absence
      // is the only signal the frozen contract can carry, and the consumer
      // already degrades silently on it.
      if (this.planUsage && !isPlanStale(this.planUsage)) {
        data.plan = {
          label: this.planUsage.label,
          windows: this.planUsage.windows,
          source: this.planUsage.source,
        };
      }

      const allowance = this.allowanceLabel;
      if (allowance && Date.now() - allowance.observedAt <= ALLOWANCE_LABEL_STALE_MS) {
        data.allowance = {
          level: allowance.level,
          remainingPct: allowance.remainingPct,
          gapStartSec: allowance.gapStartSec,
          gapEndSec: allowance.gapEndSec,
        };
      }

      if (totals.inBandApiError) data.in_band_api_error = { ...totals.inBandApiError };

      // CLAUDISH_TOKEN_FILE lets a parent process dictate where these stats land.
      // The default path is keyed to a port the child picks for itself, so an
      // orchestrator spawning N children has no way to tell which file belongs
      // to which model. Pointing each child at a known path is what makes
      // per-model token/cost reporting possible.
      // A temp file and a rename, never an in-place rewrite: a reader (a team slot's
      // settle read of `in_band_api_error`, the status line) that lands during the write
      // sees the whole old file or the whole new one. A truncated file parses as "not
      // written yet", and the error record it held would be lost to that read.
      writeFileAtomic(outPath, JSON.stringify(data));
    } catch (e) {
      log(`[TokenTracker] Error writing token file: ${e}`);
    }
  }
}

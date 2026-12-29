/**
 * GrokModelDialect — Layer 2 dialect for xAI Grok models.
 *
 * Maps Claude Code's effort to xAI's `reasoning_effort`, and drops it for a model that refuses it.
 */

import { log } from "../logger.js";
import {
  type AdapterResult,
  BaseAPIFormat,
  type EffortLevel,
  matchesModelFamily,
} from "./base-api-format.js";
import {
  acceptsReasoningEffort,
  acceptsReasoningEffortValue,
  fallbackReasoningEffortValue,
  isReasoningEffortRejection,
  rejectedReasoningEffortValue,
  rememberReasoningEffortRejected,
  rememberReasoningEffortValueRejected,
} from "./grok-effort-support.js";
import { lookupModel } from "./model-catalog.js";

export class GrokModelDialect extends BaseAPIFormat {
  /** A call that is written as text stays text: no parser would run what is taken out here. */
  processTextContent(textContent: string, _accumulatedText: string): AdapterResult {
    return { cleanedText: textContent, extractedToolCalls: [], wasTransformed: false };
  }

  /**
   * Handle request preparation — map Claude Code's effort to xAI
   * `reasoning_effort`.
   *
   * Gating is OPTIMISTIC and self-healing (see `grok-effort-support.ts` for the
   * measurements). This replaced an allowlist that decided the unknown case by
   * stripping: correct for every model it named, and silently wrong for every
   * model xAI shipped afterwards. `grok-4.6` was the casualty — it accepts the
   * parameter, never received it, and therefore ran at the provider's default
   * (near-`high`) tier with no way for the user to turn it down.
   */
  protected override applyNativeReasoning(request: any, originalRequest: any): any {
    const effort = this.resolveEffortLevel(originalRequest);

    if (effort) {
      const value = this.effortToReasoningEffort(effort);
      if (value) {
        request.reasoning_effort = value;
        log(`[GrokModelDialect] reasoning_effort -> ${value} (from ${effort}) for ${this.modelId}`);
      } else {
        log(
          `[GrokModelDialect] Model ${this.modelId} does not accept reasoning_effort — stripping.`
        );
        if (request.reasoning_effort !== undefined) delete request.reasoning_effort;
      }
    }

    // Always remove raw thinking object for Grok to avoid API errors.
    if (request.thinking) delete request.thinking;

    return request;
  }

  /**
   * Map a canonical effort level to a Grok `reasoning_effort` value, or
   * undefined when this model does NOT accept the param (→ strip).
   *
   * Gates, most authoritative first:
   *   1. `acceptsReasoningEffort` — does this model take the parameter at all?
   *      Live evidence, then the hosted catalog, then optimistic name rules.
   *   2. The catalog's advertised ladder — clamp into `efforts[]` rather than
   *      guess. This is what makes a NEW model work without a claudish release:
   *      grok-4.6 advertises `xhigh/high/medium/low` (no `none`) and grok-4.3
   *      advertises `none`, and both come from the catalog, not from source.
   *   3. `acceptsReasoningEffortValue` — a value the live API has rejected this
   *      session, which covers a catalog that is cold, stale, or absent.
   */
  private effortToReasoningEffort(effort: EffortLevel): string | undefined {
    if (!acceptsReasoningEffort(this.modelId)) {
      return undefined; // positive evidence of rejection → strip
    }

    let value: string;

    // CATALOG FIRST — same rule OpenAIAPIFormat follows, and for the same
    // measured reason: a name rule is wrong in both directions.
    const reasoning = this.lookupReasoningCapability();
    const clamped = reasoning ? this.clampToAdvertisedEffort(effort, reasoning) : undefined;
    if (clamped) {
      value = clamped;
    } else {
      const model = this.modelId.toLowerCase();
      // grok-3-mini tier: low | high only. A documented, still-accurate ladder
      // for a legacy family that the catalog has no entry for.
      const isMini = model.includes("mini");
      if (isMini) {
        switch (effort) {
          case "high":
          case "xhigh":
          case "max":
            value = "high";
            break;
          default:
            // none/minimal/low/medium → low (mini has no none/medium).
            value = "low";
        }
      } else {
        switch (effort) {
          case "none":
            value = "none";
            break;
          case "minimal":
          case "low":
            value = "low";
            break;
          case "medium":
            value = "medium";
            break;
          default:
            value = "high";
        }
      }
    }

    // Step down past any value this model has already rejected this session.
    // Bounded by fallbackReasoningEffortValue always moving toward less
    // reasoning and terminating at null.
    let guard = 0;
    while (!acceptsReasoningEffortValue(this.modelId, value) && guard++ < 8) {
      const next = fallbackReasoningEffortValue(value);
      if (!next) return undefined; // nothing weaker left → send no param at all
      value = next;
    }

    return value;
  }

  /**
   * Recover from an upstream 4xx that rejected our optional reasoning parameter.
   *
   * Returns a payload to retry ONCE, or null when the error is not a parameter
   * rejection we can act on. This is what makes the optimistic default safe: an
   * unknown model costs at most one recovered round-trip instead of silently
   * losing its effort control forever.
   *
   * Narrowness matters — `grok-4.20-multi-agent-0309` also 400s, but because
   * multi-agent models are not served on chat completions at all. Retrying that
   * without the parameter fails identically, so it must not match here.
   */
  override recoverFromRejection(
    payload: any,
    errorText: string
  ): { payload: any; note: string } | null {
    if (payload?.reasoning_effort !== undefined) {
      // Case 1: the model does not take the parameter at all → drop it for good.
      if (isReasoningEffortRejection(errorText)) {
        rememberReasoningEffortRejected(this.modelId);
        const next = { ...payload };
        delete next.reasoning_effort;
        return { payload: next, note: `dropped reasoning_effort for ${this.modelId}` };
      }

      // Case 2: the parameter is fine but this VALUE is not → step down one rung.
      const rejected = rejectedReasoningEffortValue(errorText);
      if (rejected) {
        rememberReasoningEffortValueRejected(this.modelId, rejected);
        const fallback = fallbackReasoningEffortValue(rejected);
        const next = { ...payload };
        if (fallback) {
          next.reasoning_effort = fallback;
          return {
            payload: next,
            note: `reasoning_effort "${rejected}" -> "${fallback}" for ${this.modelId}`,
          };
        }
        delete next.reasoning_effort;
        return { payload: next, note: `dropped unsupported reasoning_effort for ${this.modelId}` };
      }
    }

    // Not about reasoning_effort (or none was sent): let the base try its own
    // speculative parameters. Dropping this delegation would silently remove
    // stop/top_p recovery for every grok model.
    return super.recoverFromRejection(payload, errorText);
  }

  shouldHandle(modelId: string): boolean {
    return matchesModelFamily(modelId, "grok") || modelId.toLowerCase().includes("x-ai/");
  }

  getName(): string {
    return "GrokModelDialect";
  }

  override getContextWindow(): number {
    return lookupModel(this.modelId)?.contextWindow ?? 0;
  }
}

// Backward-compatible alias
/** @deprecated Use GrokModelDialect */
export { GrokModelDialect as GrokAdapter };

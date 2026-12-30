/**
 * The turn driver: one downstream Claude message, built from one or more
 * upstream Responses legs.
 *
 * The leg parser (`responses-leg.ts`) turns one upstream body into Claude SSE
 * and reports how it ended; this decides how the MESSAGE ends (the stop_reason or
 * an SSE `error`) and fires the usage callback that records the request's stats
 * exactly once.
 *
 * ── RETRY WITHIN THE TURN ────────────────────────────────────────────────────
 *
 * About 1% of ChatGPT Codex turns end with a degenerate `parallel` wrapper
 * (parallel-wrapper.ts), usually after a 361-484 s keepalive-only stall. With
 * `retry.stall` armed (stall-guard.ts), a leg with no output item 150 s after
 * its headers is cut off too. A provider can also fail inside the 200 stream: an
 * overload or server error event, a dropped socket, a body that stops with no
 * terminal event. When the caller passes `retry`, such a leg is retried by
 * issuing the same body again while the downstream message stays open; the next
 * leg continues at the next block index:
 *
 *   | trigger                     | retried while the message holds | wait        |
 *   |-----------------------------|---------------------------------|-------------|
 *   | degenerate wrapper, stall   | no tool_use                     | none        |
 *   | transient error, cut stream | no tool_use and no visible text | 3 s, 15 s   |
 *
 * Silence after a leg's first output (`streamStall`) counts as a cut stream.
 *
 * A started tool_use is never followed by a retry: re-emitting could run a
 * side-effecting Bash twice.
 *
 * ── A BROKEN TURN ────────────────────────────────────────────────────────────
 *
 * A failure that is not retried, or that outlived its retries, ends by the one
 * rule every parser shares (broken-ending.ts), and is reported through
 * `onApiError` so the caller records the turn as failed.
 *
 * NOT done in 7b (the status is already flushed), NOT in FallbackHandler (a
 * model fault must never move a subscription user onto a metered hop), NOT in
 * the transport.
 *
 * ── CODE MODE (`openai-codex`, `codeMode` hooks present) ─────────────────────
 *
 * A leg can end on an exec call (never emitted as a block). The hooks run the
 * script and answer with one of two steps:
 *   - emit-tool-uses: the script blocked on nested tool calls → each becomes a
 *     whole tool_use block, the turn's Responses items are stored, and the
 *     message ends `tool_use` (Claude Code runs them; the next request resumes
 *     the script);
 *   - continue: the script finished without blocking → another leg whose body
 *     is the previous leg's body with this leg's items and the exec call +
 *     output appended to `input`.
 * Bounded by MAX_LEGS_PER_TURN. A retry inside a code-mode turn re-sends the
 * CURRENT leg's body, not the first one.
 */

import {
  type CodeModeTurnHooks,
  type ExecTurnStep,
  type ResponsesItem,
  relayNestedInput,
} from "../../../../code-mode/types.js";
import { log } from "../../../../logger.js";
import type { LegResponse } from "../../responses-leg-issuer.js";
import type { UsageCacheDetail } from "../../token-tracker.js";
import { brokenEnding } from "../broken-ending.js";
import type { ClaudeSseSink } from "./claude-sse-sink.js";
import {
  type LegOutcome,
  type ResponsesLegContext,
  type Usage,
  parseResponsesLeg,
} from "./responses-leg.js";
import { type StallClock, type StallPolicy, systemStallClock } from "./stall-guard.js";

/** Retries per leg position: 3 attempts in all. */
export const MAX_LEG_RETRIES = 2;

/**
 * The wait before each retry of a transient failure: the head sniffer's first two
 * waits. A stall or a degenerate wrapper is retried at once, because the provider
 * was working and has capacity.
 */
const TRANSIENT_RETRY_DELAYS_MS = [3_000, 15_000];

/**
 * Code mode: upstream legs one downstream message may use — continuations
 * after an exec that did not block AND retries. It also bounds the execs
 * answered inside one message, since each of those adds a leg. Reaching it
 * ends the message with {@link CODE_MODE_STOP_TEXT}.
 */
export const MAX_LEGS_PER_TURN = 6;
export const CODE_MODE_STOP_TEXT = `\n\n[claudish: stopped after ${MAX_LEGS_PER_TURN} upstream requests in one code-mode turn]`;

type RetryDecision = "finish" | "retry" | "stop-attempts";

/** An outcome that leaves the message without the provider's own finish. */
type BrokenOutcome = Extract<
  LegOutcome,
  { kind: "api-error" | "stream-error" | "degenerate-wrapper" | "stall" }
>;

/** What broke, for the caller's record (`code`, `detail`) and for the client (`message`). */
interface TurnFailure {
  code: string;
  detail: string;
  message: string;
  type: "api_error" | "overloaded_error" | "invalid_request_error";
}

/** The next leg's response, or undefined when the turn has ended instead. */
type NextLeg = { response: Response; headersAt: number; release: () => void } | undefined;

/** The trigger in words, for the log line and the exhaustion error. */
function triggerLabel(outcome: BrokenOutcome): string {
  if (outcome.kind === "stall") return `stall ${Math.round(outcome.afterMs / 1000)}s`;
  if (outcome.kind === "degenerate-wrapper") return `degenerate ${outcome.bytes}B`;
  if (outcome.kind === "api-error") return `upstream ${outcome.code}`;
  return `stream error (${outcome.error})`;
}

/** The outcomes another attempt can fix only after a wait. An exec call cut off is not one: Claude Code asks again. */
function isTransientFailure(outcome: BrokenOutcome): boolean {
  if (outcome.kind === "api-error") return outcome.transient;
  return outcome.kind === "stream-error" && !outcome.openExec;
}

/** The model or its backend got stuck: another attempt is worth making at once. */
function isModelFault(outcome: BrokenOutcome): boolean {
  return outcome.kind === "degenerate-wrapper" || outcome.kind === "stall";
}

function failureOf(
  outcome: BrokenOutcome,
  attempts: number,
  opts: ResponsesTurnOptions
): TurnFailure {
  const suffix = attempts > 1 ? ` after ${attempts} attempts` : "";
  const inBrackets = suffix && ` (${suffix.trim()})`;
  const failure = (code: string, message: string): TurnFailure => ({
    code,
    detail: message,
    message: message + suffix,
    type: "api_error",
  });
  switch (outcome.kind) {
    case "stall":
      return failure("stream_stalled", `no output for ${Math.round(outcome.afterMs / 1000)} s`);
    case "degenerate-wrapper":
      return failure(
        "degenerate_tool_call",
        attempts > 1
          ? "degenerate parallel tool wrapper"
          : `degenerate parallel tool wrapper (${outcome.reason}, ${outcome.bytes} bytes)`
      );
    case "stream-error":
      return {
        ...failure("stream_error", `Stream error: ${outcome.error}`),
        message: `Stream error: ${outcome.error}${inBrackets}`,
      };
    case "api-error":
      if (!outcome.transient) {
        return {
          code: outcome.code,
          detail: outcome.message,
          message: terminalMessage(outcome.code, outcome.message, opts),
          type: "invalid_request_error",
        };
      }
      return {
        code: outcome.code,
        detail: outcome.message,
        message: withCode(outcome.code, outcome.message) + inBrackets,
        type: outcome.overloaded ? "overloaded_error" : "api_error",
      };
  }
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

export interface ResponsesTurnOptions
  extends Omit<ResponsesLegContext, "sink" | "codeMode" | "drainClock"> {
  /** Code mode for this turn (architecture §5.11). Absent ⇒ exec calls are ignored, as before. */
  codeMode?: CodeModeTurnHooks;
  /**
   * Real per-provider context window (tokens) for the model on THIS backend.
   * Used only to make the overflow message specific; omit/0 → left out.
   */
  contextWindow?: number;
  /** An in-stream API error (it rides an HTTP 200, invisible to status). */
  onApiError?: (code: string, message: string) => void;
  /**
   * Fires the request's stats record; called at most once per turn, LAST, with
   * the final leg's input (the context figure), the output of every leg, and
   * the final leg's cached counts.
   */
  onTokenUpdate?: (input: number, output: number, detail?: UsageCacheDetail) => void;
  /** Absent ⇒ one leg per turn, exactly as before retries existed. */
  retry?: ResponsesRetryOptions;
  /**
   * Fires FIRST at turn end, once for each earlier leg of a retried turn that
   * reported usage: that leg's own input (and cache detail). Each was a separate
   * upstream request, billed in full at the price of its own size; nothing else
   * will ever charge it.
   */
  onExtraBilledInput?: (inputTokens: number, detail?: UsageCacheDetail) => void;
  /** Fires after onExtraBilledInput and before onTokenUpdate. */
  onTurnSummary?: (s: { legs: number; legRetries: number }) => void;
  /**
   * Fires after onTurnSummary and before onTokenUpdate, under the same
   * conditions: the turn's billed usage summed over EVERY leg that reported it,
   * cache detail included, plus the final leg's input (the context figure). The
   * usage ledger reads it; stats and cost keep reading the two callbacks above.
   */
  onTurnBilled?: (u: TurnBilledUsage) => void;
}

/** One Responses turn's billed usage, over every leg. */
export interface TurnBilledUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  finalInput: number;
}

export interface ResponsesRetryOptions {
  /** Issue leg 2..n of this turn: `undefined` body ⇒ the primary request's body. */
  issueLeg: (body: unknown | undefined, signal: AbortSignal) => Promise<LegResponse>;
  /** Retries per leg position. Default {@link MAX_LEG_RETRIES}. */
  maxLegRetries?: number;
  /**
   * Abort a leg with no output item for too long (stall-guard.ts): attempts
   * 1..n-1 use `thresholdMs`, the final attempt `finalThresholdMs`. Absent or
   * `thresholdMs: 0` ⇒ unarmed.
   */
  stall?: StallPolicy;
  /** When the FIRST leg's response headers arrived (the stall clock's zero). */
  firstHeadersAt?: number;
  /** The stall guard's clock; tests inject a fake one. Default wall clock. */
  stallClock?: StallClock;
  /**
   * The primary request's upstream body (an object with an `input` array). A
   * code-mode continuation leg appends to it; absent ⇒ no continuation leg can
   * be built and an exec that did not block ends the message with an error.
   */
  primaryBody?: () => unknown;
}

/** `<code>: <text>`, or the text alone when the provider named no code. */
function withCode(code: string, text: string): string {
  return code ? `${code}: ${text}` : text;
}

/** What the user reads for a terminal error; context overflow gets an actionable message. */
function terminalMessage(code: string, message: string, opts: ResponsesTurnOptions): string {
  // Context-overflow gets an actionable message (with the real per-backend cap
  // when known) instead of the bare error code — otherwise the user just sees a
  // cryptic `context_length_exceeded` and a stuck session (/compact re-sends the
  // same oversized input).
  const isCtxOverflow =
    code === "context_length_exceeded" ||
    /context (length|window)|exceeds? the context|too long|maximum context/i.test(message);
  if (!isCtxOverflow) return withCode(code, message);
  const cap =
    opts.contextWindow && opts.contextWindow > 0
      ? ` ~${Math.round(opts.contextWindow / 1000)}K tokens`
      : "";
  return withCode(
    code,
    `Context limit reached. This model's backend enforces a smaller context window${cap} than its API spec. ` +
      "Run /clear to start fresh (/compact will also fail — it re-sends the full conversation), " +
      `or route the model via \`oai@${opts.modelName}\` to use the full-size window.`
  );
}

/**
 * The stop_reason for a turn whose last leg completed.
 *
 * A truncated turn must NOT be reported as a finished tool call. OpenAI emits
 * the partial function_call arguments it managed to produce, so "tool_use"
 * makes the client execute a tool with malformed JSON (InputValidationError).
 * Anthropic's contract for a cut-off turn is stop_reason "max_tokens", which is
 * the honest label here.
 *
 * The label alone does not stop Claude Code from running the partial call; the
 * leg leaves that block without a `content_block_stop`, and Claude Code drops an
 * open block. An `error` event would be wrong here: max_output_tokens is
 * deterministic, so the client would retry a request that truncates again.
 */
function stopReasonFor(incomplete: string | undefined, hasToolUse: boolean): string {
  if (incomplete) return incomplete === "content_filter" ? "refusal" : "max_tokens";
  return hasToolUse ? "tool_use" : "end_turn";
}

class ResponsesTurn {
  /** One entry per leg, in order; undefined for a leg that reported no usage. */
  private readonly legUsages: Array<Usage | undefined> = [];
  /** Retries in the whole turn (telemetry). */
  private legRetries = 0;
  /** Retries at the current leg position (a code-mode continuation starts a new one). */
  private positionRetries = 0;
  private usageReported = false;
  /** The current leg's body; undefined ⇒ the primary request's (`issueLeg(undefined)`). */
  private currentBody: unknown = undefined;
  /** Code mode: the Responses items of earlier legs of this message, interstitial execs included. */
  private readonly turnItems: ResponsesItem[] = [];

  constructor(
    private readonly sink: ClaudeSseSink,
    private readonly opts: ResponsesTurnOptions
  ) {}

  private get lastUsage(): Usage | undefined {
    return this.legUsages[this.legUsages.length - 1];
  }

  private get totalOutputTokens(): number {
    return sum(this.legUsages.map((u) => u?.outputTokens ?? 0));
  }

  /** Context figure = the final leg's input; output = every leg's output. */
  private get wireUsage(): { input_tokens: number; output_tokens: number } {
    return {
      input_tokens: this.lastUsage?.inputTokens ?? 0,
      output_tokens: this.totalOutputTokens,
    };
  }

  /**
   * Report the turn's usage, once, in this order:
   *  1. `onExtraBilledInput`, once per EARLIER leg that reported usage;
   *  2. `onTurnSummary`, then `onTurnBilled` (every leg's billed usage);
   *  3. `onTokenUpdate(final leg's input, every leg's output, final leg's cached
   *     counts)`, which fires the request's one stats record — so that record
   *     already holds 1 and 2.
   * After a client disconnect nothing fires unless a leg had reported usage:
   * what was billed is billed, but a turn cut off before any usage arrived has
   * no figure worth recording.
   */
  private reportUsage(): void {
    if (this.usageReported) return;
    this.usageReported = true;
    const reported = this.legUsages.filter((u): u is Usage => u !== undefined);
    if (this.sink.isCancelled && reported.length === 0) {
      log("[ResponsesSSE] client disconnected before usage arrived; no token update");
      return;
    }
    const earlier = this.legUsages.slice(0, -1).filter((u): u is Usage => u !== undefined);
    for (const leg of earlier) {
      if (leg.inputTokens > 0) this.opts.onExtraBilledInput?.(leg.inputTokens, leg.cacheDetail);
    }
    this.opts.onTurnSummary?.({ legs: this.legUsages.length, legRetries: this.legRetries });
    this.opts.onTurnBilled?.({
      input: sum(reported.map((u) => u.inputTokens)),
      cacheRead: sum(reported.map((u) => u.cacheDetail?.cacheReadTokens ?? 0)),
      cacheWrite: sum(reported.map((u) => u.cacheDetail?.cacheCreationTokens ?? 0)),
      output: this.totalOutputTokens,
      finalInput: this.lastUsage?.inputTokens ?? 0,
    });
    this.opts.onTokenUpdate?.(
      this.lastUsage?.inputTokens ?? 0,
      this.totalOutputTokens,
      this.lastUsage?.cacheDetail
    );
  }

  async run(firstResponse: Response): Promise<void> {
    try {
      let response = firstResponse;
      let release = this.opts.streamStall?.release;
      let headersAt =
        this.opts.retry?.firstHeadersAt ?? (this.opts.retry?.stallClock ?? systemStallClock).now();
      while (true) {
        const outcome = await parseResponsesLeg(response, {
          ...this.opts,
          sink: this.sink,
          stall: this.stallFor(headersAt),
          streamStall: this.opts.streamStall && { ...this.opts.streamStall, release },
          codeMode: this.opts.codeMode !== undefined,
          // The drain runs on the stall guard's clock, so one fake clock drives both.
          drainClock: this.opts.retry?.stallClock,
        });
        this.legUsages.push("usage" in outcome ? outcome.usage : undefined);
        const next =
          outcome.kind === "exec" ? await this.onExec(outcome) : await this.afterLeg(outcome);
        if (!next) return;
        response = next.response;
        headersAt = next.headersAt;
        release = next.release;
      }
    } catch (error) {
      this.failTurn(error);
    } finally {
      this.sink.close();
    }
  }

  /**
   * A callback threw (`primaryBody`, `onApiError`, a usage or raw
   * hook); the leg itself never throws. A message with no ending yet still
   * gets one: closed without `message_stop` or `error`, the non-streamed path
   * folded it into a silent 200 partial.
   */
  private failTurn(error: unknown): void {
    log(`[ResponsesSSE] Stream error: ${error}`);
    if (!this.sink.hasEnded && !this.sink.isCancelled) {
      this.sink.endWithError(`claudish: the turn failed: ${error}`);
    }
    try {
      this.reportUsage();
    } catch (err) {
      log(`[ResponsesSSE] reporting usage failed: ${err}`);
    }
  }

  /** A leg that did not end on an exec call: finish, retry, or end the message otherwise. */
  private async afterLeg(outcome: Exclude<LegOutcome, { kind: "exec" }>): Promise<NextLeg> {
    if (outcome.kind === "done") {
      await this.finishDone(outcome);
      return undefined;
    }
    if (outcome.kind === "cancelled") {
      this.reportUsage();
      return undefined;
    }
    const decision = this.retryDecision(outcome);
    if (decision === "retry") return this.issueRetry(outcome);
    if (decision === "stop-attempts") await this.stopAttempts();
    else await this.finishBroken(outcome);
    return undefined;
  }

  private retryDecision(outcome: BrokenOutcome): RetryDecision {
    const retry = this.opts.retry;
    if (!retry || this.sink.hasToolUse) return "finish";
    const transient = isTransientFailure(outcome);
    if (transient ? this.sink.hasVisibleText : !isModelFault(outcome)) return "finish";
    if (this.positionRetries >= (retry.maxLegRetries ?? MAX_LEG_RETRIES)) return "finish";
    if (this.opts.codeMode && this.legUsages.length >= MAX_LEGS_PER_TURN) return "stop-attempts";
    return "retry";
  }

  // ─── code mode ──────────────────────────────────────────────────────

  /** Store this message's Responses items (code mode); a throwing hook changes nothing. */
  private recordTurn(finalItems: ResponsesItem[]): void {
    const hooks = this.opts.codeMode;
    if (!hooks) return;
    const items = [...this.turnItems, ...finalItems];
    if (items.length === 0) return;
    try {
      hooks.onTurnEnd({
        anchor: this.sink.firstToolUseId,
        items,
        texts: this.sink.textBlocks(),
      });
    } catch (err) {
      log(`[ResponsesTurn] storing the turn record failed: ${err}`);
    }
  }

  /** The legs bound was reached: a visible note, then `end_turn`. */
  private async stopAttempts(): Promise<void> {
    log(`[ResponsesTurn] code-mode bound reached after ${this.legUsages.length} leg(s)`);
    const idx = this.sink.nextIndex();
    this.sink.startBlock(idx, { type: "text", text: "" });
    this.sink.delta(idx, { type: "text_delta", text: CODE_MODE_STOP_TEXT });
    this.sink.stopBlock(idx);
    this.recordTurn([]);
    await this.finishCompleted("end_turn");
  }

  private abandon(callId: string): void {
    try {
      this.opts.codeMode?.onTurnAbandoned(callId);
    } catch (err) {
      log(`[ResponsesTurn] abandoning exec ${callId} failed: ${err}`);
    }
  }

  /** A leg ended on an exec call: run it through the hooks. */
  private async onExec(outcome: Extract<LegOutcome, { kind: "exec" }>): Promise<NextLeg> {
    const hooks = this.opts.codeMode;
    if (!hooks || this.sink.signal.aborted) {
      this.reportUsage();
      return undefined;
    }
    let step: ExecTurnStep;
    try {
      step = await hooks.onExecCall({
        callId: outcome.callId,
        input: outcome.input,
        precedingItems: outcome.precedingItems,
        truncated: outcome.truncated,
      });
    } catch (err) {
      log(`[ResponsesTurn] exec ${outcome.callId} failed in claudish: ${err}`);
      this.sink.endWithError(`claudish could not run the exec call: ${err}`);
      this.reportUsage();
      return undefined;
    }
    if (step.kind === "emit-tool-uses") {
      await this.emitNested(outcome, step.blocks);
      return undefined;
    }
    return this.continueAfterExec(outcome, step.appendItems);
  }

  /** The script blocked: its calls become tool_use blocks and the message ends `tool_use`. */
  private async emitNested(
    outcome: Extract<LegOutcome, { kind: "exec" }>,
    blocks: Extract<ExecTurnStep, { kind: "emit-tool-uses" }>["blocks"]
  ): Promise<void> {
    if (this.sink.signal.aborted) {
      this.abandon(outcome.callId);
      this.reportUsage();
      return;
    }
    if (this.sink.hasIncompleteToolBlock) {
      // A classic block of this leg was cut off: the message ends with an SSE
      // `error` (finishCompleted's rule), so Claude Code never sees this batch
      // and its retry starts a new upstream turn — end the script now.
      log(`[ResponsesTurn] exec ${outcome.callId} blocked beside a cut-off tool_use → error event`);
      this.abandon(outcome.callId);
      this.sink.endWithError("a tool call was cut off before the exec call");
      this.reportUsage();
      return;
    }
    for (const block of blocks) {
      this.sink.emitToolUse(
        block.id,
        block.name,
        relayNestedInput(block, (_name, args) => args)
      );
    }
    log(`[ResponsesTurn] exec ${outcome.callId} relayed as ${blocks.length} tool_use block(s)`);
    this.recordTurn(outcome.precedingItems);
    if (this.sink.isCancelled) {
      // Claude Code never saw the batch: its retry starts a new upstream turn.
      this.abandon(outcome.callId);
      this.reportUsage();
      return;
    }
    await this.finishCompleted("tool_use");
  }

  /** The script finished without blocking: another leg carries its output to the model. */
  private async continueAfterExec(
    outcome: Extract<LegOutcome, { kind: "exec" }>,
    appendItems: ResponsesItem[]
  ): Promise<NextLeg> {
    if (this.sink.hasToolUse) {
      // A stray classic call already went out in this message: no further leg.
      if (this.sink.hasIncompleteToolBlock) {
        // Never a tool_use finish over a cut-off block (the cut-off rule).
        log(`[ResponsesTurn] exec ${outcome.callId} after a cut-off tool_use → error event`);
        this.sink.endWithError("a tool call was cut off before the exec call");
        this.reportUsage();
        return undefined;
      }
      log(`[ResponsesTurn] exec ${outcome.callId} after a tool_use block — ending tool_use`);
      // The exec ran: its call and output belong to this message's history,
      // or the model's next input lacks its own script and that script's result.
      this.recordTurn([...outcome.precedingItems, ...appendItems]);
      await this.finishCompleted("tool_use");
      return undefined;
    }
    this.turnItems.push(...outcome.precedingItems, ...appendItems);
    if (this.legUsages.length >= MAX_LEGS_PER_TURN) {
      await this.stopAttempts();
      return undefined;
    }
    const retry = this.opts.retry;
    const base = (this.currentBody ?? retry?.primaryBody?.()) as
      | { input?: unknown; [field: string]: unknown }
      | undefined;
    if (!retry || !base || typeof base !== "object" || !Array.isArray(base.input)) {
      log("[ResponsesTurn] code-mode continuation has no request body → error event");
      this.sink.endWithError("claudish: the code-mode continuation has no request body");
      this.reportUsage();
      return undefined;
    }
    const body = { ...base, input: [...base.input, ...outcome.precedingItems, ...appendItems] };
    this.currentBody = body;
    this.positionRetries = 0;
    log(
      `[ResponsesTurn] exec ${outcome.callId} finished without tool calls — leg ${this.legUsages.length + 1}`
    );
    return this.issue(body);
  }

  /** Issue a leg with `body` (undefined ⇒ the primary body); undefined when the turn ended instead. */
  private async issue(body: unknown): Promise<NextLeg> {
    const retry = this.opts.retry;
    if (!retry || this.sink.signal.aborted) {
      this.reportUsage();
      return undefined;
    }
    // This leg's own: a stall that closes its connection leaves the next leg's alone.
    const stalled = new AbortController();
    const leg = await retry.issueLeg(body, AbortSignal.any([this.sink.signal, stalled.signal]));
    if (leg.kind === "ok") {
      return {
        response: leg.response,
        headersAt: leg.headersAt,
        release: () => stalled.abort(),
      };
    }
    if (leg.kind === "error") {
      await this.endBroken({
        code: "retry_failed",
        detail: leg.message,
        message: leg.message,
        type: "api_error",
      });
      return undefined;
    }
    this.reportUsage();
    return undefined;
  }

  /**
   * This leg's stall guard settings: the final attempt (no retry left) gets the
   * longer threshold, so no attempt is unbounded and the last one still has
   * room for a long reasoning phase.
   */
  private stallFor(headersAt: number): ResponsesLegContext["stall"] {
    const retry = this.opts.retry;
    const policy = retry?.stall;
    if (!retry || !policy || !("finalThresholdMs" in policy) || policy.thresholdMs <= 0) {
      return undefined;
    }
    const isFinal = this.positionRetries >= (retry.maxLegRetries ?? MAX_LEG_RETRIES);
    return {
      thresholdMs: isFinal ? policy.finalThresholdMs : policy.thresholdMs,
      headersAt,
      clock: retry.stallClock,
    };
  }

  /** Re-send the current leg's body (the primary one until a code-mode continuation). */
  private async issueRetry(outcome: BrokenOutcome): Promise<NextLeg> {
    const retry = this.opts.retry;
    if (!retry) return undefined;
    this.legRetries++;
    this.positionRetries++;
    const max = retry.maxLegRetries ?? MAX_LEG_RETRIES;
    const delays = TRANSIENT_RETRY_DELAYS_MS;
    const waitMs = isTransientFailure(outcome)
      ? delays[Math.min(this.positionRetries, delays.length) - 1]
      : 0;
    log(
      `[ResponsesTurn] ${triggerLabel(outcome)} — retry ${this.positionRetries}/${max}${waitMs ? ` in ${waitMs / 1000}s` : ""}`
    );
    if (waitMs > 0) await this.waitBeforeRetry(waitMs);
    return this.issue(this.currentBody);
  }

  /** Wait on the stall guard's clock; a client that leaves ends the wait at once. */
  private waitBeforeRetry(ms: number): Promise<void> {
    const clock = this.opts.retry?.stallClock ?? systemStallClock;
    const signal = this.sink.signal;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clock.clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = clock.setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * A completed turn. A `tool_use` finish over a call whose arguments never
   * became whole is a broken turn, whichever path got here.
   */
  private async finishCompleted(stopReason: string): Promise<void> {
    if (stopReason === "tool_use" && this.sink.hasIncompleteToolBlock) {
      const message = "a tool call was cut off mid-arguments";
      await this.endBroken({
        code: "tool_call_cut_off",
        detail: message,
        message,
        type: "api_error",
      });
      return;
    }
    await this.endMessage(stopReason);
  }

  /** `message_delta` + `message_stop`, usage, then the raw `providerStreamEnd` hooks. */
  private async endMessage(stopReason: string): Promise<void> {
    this.sink.endMessage(stopReason, this.wireUsage);
    this.reportUsage();
    if (this.opts.raw) await this.opts.raw.streamEnd();
  }

  private async finishDone(outcome: Extract<LegOutcome, { kind: "done" }>): Promise<void> {
    const stopReason = stopReasonFor(outcome.incomplete, this.sink.hasToolUse);
    if (outcome.incomplete) {
      log(`[ResponsesSSE] Truncated response (${outcome.incomplete}) → stop_reason=${stopReason}`);
    }
    this.recordTurn(outcome.items ?? []);
    await this.finishCompleted(stopReason);
  }

  private async finishBroken(outcome: BrokenOutcome): Promise<void> {
    const failure = failureOf(outcome, this.positionRetries + 1, this.opts);
    // Code mode: a cut exec call never became a block and never ran, so the message
    // holds no trace of it and ends like any other. The calls that did complete stand,
    // so their history does too.
    if (this.sink.hasCompletedToolBlock) this.recordTurn([]);
    await this.endBroken(failure);
  }

  /**
   * End a message the provider did not finish, by what Claude Code already holds
   * (broken-ending.ts). A tool block cut mid-arguments is already on the wire
   * without its stop, and stays that way.
   */
  private async endBroken(failure: TurnFailure): Promise<void> {
    const ending = brokenEnding({
      errorType: failure.type,
      completeToolCall: this.sink.hasCompletedToolBlock,
      // Claude Code stops an interactive session on an error after a finished text
      // block, white space included. After max_tokens it goes on by itself.
      visibleText: this.sink.hasVisibleText || this.sink.hasFinishedText,
    });
    log(`[ResponsesTurn] ${failure.message} → ${ending}`);
    this.opts.onApiError?.(failure.code, failure.detail);
    if (ending === "tool_use" || ending === "max_tokens") {
      await this.endMessage(ending);
      return;
    }
    if (ending === "terminal-error") this.sink.endWithTerminalError(failure.message);
    else this.sink.endWithError(failure.message, failure.type);
    this.reportUsage();
  }
}

/**
 * Drive one downstream Claude message from `firstResponse`. Never throws; the
 * sink is closed when this resolves.
 */
export function runResponsesTurn(
  sink: ClaudeSseSink,
  firstResponse: Response,
  opts: ResponsesTurnOptions
): Promise<void> {
  return new ResponsesTurn(sink, opts).run(firstResponse);
}

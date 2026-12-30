/**
 * One upstream Responses body → Claude SSE events (through the sink) → one
 * LegOutcome.
 *
 * A LEG is one upstream HTTP response. A turn (one downstream Claude message,
 * `responses-turn.ts`) has one leg, or more when the driver retries a stalled or
 * degenerate leg. Everything here is per leg and discarded when the leg ends:
 * function-call accumulators, this leg's open blocks, pending reasoning, the
 * incomplete reason, held `parallel` wrappers and usage. Block indices,
 * message lifecycle and tool block states belong to the turn and live on the
 * sink.
 *
 * Every leg closes the blocks it opened before it returns, except a tool call
 * that was cut off, so the driver always starts the next leg, or writes the
 * ending, from a clean slate. How
 * the MESSAGE ends is the driver's decision, never the leg's.
 *
 * The Responses API events handled:
 *   response.output_text.delta → content text
 *   response.output_item.added → new item (function_call, reasoning)
 *   response.function_call_arguments.delta / .done → tool arguments
 *   response.reasoning_summary_text.delta / reasoning_text.delta → thinking output
 *   response.output_item.done → close tool_use block
 *   response.completed / response.done / response.incomplete → final usage
 *   error / response.failed → in-stream API error
 */

import {
  type CachedReasoningItem,
  type ReplayItem,
  rememberFinalNotes,
  rememberItemsForCall,
  rememberReasoningForCall,
} from "../../../../adapters/reasoning-cache.js";
import type { ResponsesItem } from "../../../../code-mode/types.js";
import type { RawStreamTap } from "../../../../hooks/raw.js";
import { getLogLevel, log } from "../../../../logger.js";
import { readStreamError } from "../../stream-head-sniffer.js";
import type { UsageCacheDetail } from "../../token-tracker.js";
import { formatRawSseLogPayload } from "../openai-sse.js";
import { sseDataPayload } from "../sse-line.js";
import { StallWatch, type StreamStall, isFilled } from "../stream-stall.js";
import type { UpstreamReaderSlot } from "../upstream-cancel.js";
import type { ClaudeSseSink } from "./claude-sse-sink.js";
import {
  type ParallelWrapperCall,
  isParallelWrapperName,
  parseParallelWrapper,
} from "./parallel-wrapper.js";
import {
  type StallClock,
  StallGuard,
  isOutputBearingEvent,
  systemStallClock,
} from "./stall-guard.js";

/** One leg's usage, read from `response.completed` / `.incomplete`. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** From `input_tokens_details.cached_tokens` when the backend reports it. */
  cacheDetail?: UsageCacheDetail;
}

/**
 * How long a leg keeps reading once its outcome is decided: after a whole exec call for the
 * terminal event's usage (it arrives milliseconds later), after a terminal event for the
 * end of the body.
 */
export const EXEC_DRAIN_MS = 10_000;

/** The events that say the provider is done with the response. */
const TERMINAL_EVENTS = new Set([
  "response.completed",
  "response.done",
  "response.incomplete",
  "response.failed",
  "error",
]);

/** Why a `parallel` wrapper was judged degenerate. */
export type DegenerateReason = "unparseable" | "shape" | "empty" | "incomplete";

export type LegOutcome =
  | {
      kind: "done";
      usage?: Usage;
      incomplete?: string;
      /** Code mode only: this leg's assistant text and reasoning items, in order. */
      items?: ResponsesItem[];
    }
  | {
      /** Code mode: the leg ended on an exec call (never emitted as a block). */
      kind: "exec";
      callId: string;
      input: string;
      precedingItems: ResponsesItem[];
      usage?: Usage;
      /** `response.incomplete` cut the exec input: it is never run. */
      truncated: boolean;
    }
  | { kind: "stall"; afterMs: number }
  | {
      kind: "degenerate-wrapper";
      bytes: number;
      reason: DegenerateReason;
      usage?: Usage;
    }
  | {
      kind: "api-error";
      code: string;
      message: string;
      /** The same request can succeed on another attempt (`readStreamError`). */
      transient: boolean;
      /** The provider said it is out of capacity. */
      overloaded: boolean;
      usage?: Usage;
    }
  | {
      /** The socket died, or the body ended before the response was finished. */
      kind: "stream-error";
      error: unknown;
      /** Code mode: the socket died while the exec input streamed (never a block, never run). */
      openExec?: boolean;
      usage?: Usage;
    }
  | { kind: "cancelled"; usage?: Usage };

export interface ResponsesLegContext {
  sink: ClaudeSseSink;
  modelName: string;
  toolNameMap?: Map<string, string>;
  /** Claude Code's own tool names; see isParallelWrapperName. */
  declaredToolNames: string[];
  /**
   * The raw-tier tap (`providerChunk`), shared by every leg of the turn. The
   * Responses API has no `delta` object of its own, so the event stands in for
   * both. Tool-argument interception is not this parser's job: it happens at
   * the hook response seam, above every parser.
   */
  raw?: RawStreamTap | null;
  /**
   * This leg's stall guard (stall-guard.ts): fires `thresholdMs` after
   * `headersAt` (this leg's response headers, on `clock`) unless an
   * output-bearing event arrived first. Absent or 0 ⇒ unarmed.
   */
  stall?: { thresholdMs: number; headersAt: number; clock?: StallClock };
  /**
   * The limit on silence AFTER this leg's first output, independent of `stall`; absent is
   * no limit. A leg it ends is a dropped connection, not a `stall` outcome: that one is
   * retried even when the user has text, which would repeat it.
   */
  streamStall?: StreamStall;
  /**
   * Code mode is on for this turn: a `custom_tool_call` named `exec` is held
   * (never a block) and ends the leg as an `exec` outcome. Off ⇒ such items are
   * ignored, exactly as before code mode existed.
   */
  codeMode?: boolean;
  /**
   * Who sends this response: provider name and wire model id. The reasoning and
   * the notes before a tool call are recorded under it for the next request.
   * Absent ⇒ the notes are not recorded, and the reasoning names no origin.
   */
  replayOrigin?: string;
  /** The clock of the EXEC_DRAIN_MS drain; tests inject a fake one. Default wall clock. */
  drainClock?: StallClock;
}

/** A held exec call (code mode). */
type HeldExec = {
  callId: string;
  itemId?: string;
  acc: string;
  doneInput?: string;
  /** Set at `output_item.done`: the input is whole. */
  final?: string;
};

type FnCall = {
  name: string;
  arguments: string;
  index: number;
  claudeId?: string;
  /**
   * Bytes of `arguments` already sent downstream as `input_json_delta`. Zero
   * for every call of a Codex multi-call turn, which streams no argument
   * deltas at all.
   */
  forwardedBytes: number;
  /** `response.function_call_arguments.done`'s complete argument string. */
  doneArgs?: string;
};

/**
 * A `parallel` wrapper call being accumulated without a content_block_start
 * (see parallel-wrapper.ts).
 */
type HeldWrapper = {
  claudeBaseId: string;
  arguments: string;
  doneArgs?: string;
  /** The reasoning that led to the wrapper, bound to its first expanded call only. */
  reasoning: CachedReasoningItem[];
  /** The same reasoning with the notes around it, in order. */
  items: ReplayItem[];
};

/** Internal: a leg-ending decision reached inside the event dispatch. */
type Stop = { stop: LegOutcome };

// biome-ignore lint/suspicious/noExplicitAny: Responses events are untyped JSON
type ResponsesEvent = any;

/**
 * Whether a reasoning item carries anything a later request can replay: the
 * encrypted payload OpenAI returns, or plaintext content parts. DeepSeek and
 * DashScope reason in the open — `content: [{type: "reasoning_text", …}]` and
 * no `encrypted_content` — and DeepSeek refuses a tool-call continuation that
 * does not pass that reasoning back, so plaintext items are kept too.
 */
function hasReplayableReasoning(item: ResponsesEvent): boolean {
  if (item?.type !== "reasoning") return false;
  if (item.encrypted_content) return true;
  return Array.isArray(item.content) && item.content.length > 0;
}

/** Read `usage` from a Responses usage object; undefined when it carries none. */
function readUsage(raw: ResponsesEvent, prior?: Usage, keepPrior = false): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const input = raw.input_tokens || (keepPrior ? (prior?.inputTokens ?? 0) : 0);
  const output = raw.output_tokens || (keepPrior ? (prior?.outputTokens ?? 0) : 0);
  const cached = raw.input_tokens_details?.cached_tokens;
  const usage: Usage = { inputTokens: input, outputTokens: output };
  if (typeof cached === "number" && cached > 0) {
    usage.cacheDetail = { cacheReadTokens: cached, cacheCreationTokens: 0 };
  }
  return usage;
}

/**
 * Whether an event after the first output shows the provider at work: a delta that carries
 * something, or any other event about an output item (whole arguments, a hosted tool's steps).
 */
function isProgress(event: ResponsesEvent): boolean {
  if (String(event?.type).endsWith(".delta")) return isFilled(event.delta);
  return isFilled(event?.item_id) || isFilled(event?.item);
}

class ResponsesLeg {
  private textIdx = -1;
  private reasoningIdx = -1;
  // OpenAI splits a reasoning summary into parts (summary_index 0, 1, 2, …),
  // each a bolded section. The paragraph break between parts is structural —
  // it is NOT in the text deltas — so tracking the index lets us re-insert it,
  // otherwise "**A**" + "**B**" render as one smashed "**A****B**".
  private lastSummaryIndex = -1;
  // Set when OpenAI reports the response was cut short (response.incomplete).
  private incompleteReason: string | null = null;
  // Reasoning items seen since the last function call. OpenAI emits them just
  // before the call they informed; we hand them to the cache keyed by that call
  // so the next request can replay them (see reasoning-cache.ts).
  private pendingReasoning: CachedReasoningItem[] = [];
  // The same reasoning items and the notes between them, in arrival order.
  // Empty when `recordOrigin` is unset.
  private pendingItems: ReplayItem[] = [];
  /**
   * The origin the items before a call are recorded under. Unset in code mode,
   * whose turn records already keep the items in order.
   */
  private readonly recordOrigin: string | undefined;
  /** The response made a function call, a parallel wrapper included. */
  private sawCall = false;
  private usage: Usage | undefined;
  // Keyed by BOTH call_id and item_id, so the same FnCall object appears under
  // two keys — never derive a count from this map's size.
  private readonly functionCalls = new Map<string, FnCall>();
  // Tool blocks that have been started but not yet stopped, in emission order.
  private readonly openToolBlocks = new Set<FnCall>();
  private readonly heldWrappers = new Map<string, HeldWrapper>();
  // Code mode only: the held exec call, and this leg's assistant text and
  // reasoning items in order (an exec's precedingItems; a turn record's items).
  private heldExec: HeldExec | undefined;
  private readonly items: ResponsesItem[] = [];
  private drainTimer: unknown;
  /** A degenerate wrapper held until the terminal event (`holdDegenerate`). */
  private heldDegenerate: { reason: DegenerateReason; bytes: number } | undefined;
  private cancelReader: (() => void) | undefined;
  /** Runs from the first output-bearing event to the terminal event or the end of the leg. */
  private silence: StallWatch | undefined;
  /** The provider finished the response: a terminal event or `[DONE]` was read. */
  private sawTerminal = false;

  constructor(private readonly ctx: ResponsesLegContext) {
    this.recordOrigin = ctx.codeMode ? undefined : ctx.replayOrigin;
  }

  /** The exec outcome for a held exec whose input is whole. */
  private execOutcome(truncated: boolean): LegOutcome {
    const held = this.heldExec as HeldExec;
    return {
      kind: "exec",
      callId: held.callId,
      input: held.final ?? held.doneInput ?? held.acc,
      precedingItems: [...this.items],
      usage: this.usage,
      truncated,
    };
  }

  /**
   * The leg's outcome is decided (a whole exec call, a degenerate wrapper, a terminal
   * event): keep reading only for the usage and for trailing events, at most EXEC_DRAIN_MS.
   */
  private startDrain(what: string): void {
    if (this.drainTimer !== undefined) return;
    this.drainTimer = this.drainClock.setTimeout(() => {
      log(`[ResponsesSSE] stream still open ${EXEC_DRAIN_MS} ms after the ${what}; ending the leg`);
      this.cancelReader?.();
    }, EXEC_DRAIN_MS);
  }

  /** The provider finished the response: silence is no stall now, and the socket may stay open. */
  private onTerminal(): void {
    this.sawTerminal = true;
    this.silence?.stop();
    this.startDrain("terminal event");
  }

  /**
   * A wrapper judged degenerate at its `output_item.done`: never emitted, and
   * the leg ends degenerate — but only after the terminal event, which carries
   * the usage the provider billed (V0-21.sse: `response.incomplete` six lines
   * after the wrapper, 39,429 input tokens that an immediate stop discarded).
   */
  private holdDegenerate(reason: DegenerateReason, bytes: number): undefined {
    log(
      `[ResponsesSSE] degenerate parallel wrapper (${reason}, ${bytes} bytes); draining for usage`
    );
    this.heldDegenerate = { reason, bytes };
    this.startDrain("degenerate wrapper");
    return undefined;
  }

  /** The held degenerate wrapper is the leg's outcome (the body ended, or the drain gave up). */
  private endHeldDegenerate(): LegOutcome {
    const held = this.heldDegenerate as { reason: DegenerateReason; bytes: number };
    this.closeAll();
    return this.degenerate(held.reason, held.bytes);
  }

  /** While a degenerate wrapper is held: only the terminal event (and its usage) matters. */
  private drainDegenerate(event: ResponsesEvent): Stop | undefined {
    const held = this.heldDegenerate as { reason: DegenerateReason; bytes: number };
    switch (event.type) {
      case "response.completed":
      case "response.done":
        this.usage = readUsage(event.response?.usage ?? event.usage) ?? this.usage;
        break;
      case "response.incomplete":
        if (event.response?.usage) this.usage = readUsage(event.response.usage, this.usage, true);
        break;
      case "error":
      case "response.failed":
        break;
      default:
        return undefined;
    }
    return { stop: this.degenerate(held.reason, held.bytes) };
  }

  private get drainClock(): StallClock {
    return this.ctx.drainClock ?? systemStallClock;
  }

  private get sink(): ClaudeSseSink {
    return this.ctx.sink;
  }

  private decodeToolName(name: string): string {
    return this.ctx.toolNameMap?.get(name) || name;
  }

  async run(response: Response): Promise<LegOutcome> {
    const reader = response.body?.getReader();
    if (!reader) {
      return { kind: "stream-error", error: new Error("No response body") };
    }
    const signal = this.sink.signal;
    const onAbort = () => {
      reader.cancel().catch(() => {});
    };
    this.cancelReader = () => {
      reader.cancel().catch(() => {});
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    // A fired guard cancels the reader; the pending read then settles and the
    // leg reports `stall` instead of how the cut-short stream looked.
    let stalledAfterMs: number | undefined;
    const stall = this.ctx.stall;
    const guard =
      stall && stall.thresholdMs > 0
        ? new StallGuard(
            stall.thresholdMs,
            stall.headersAt,
            (afterMs) => {
              stalledAfterMs = afterMs;
              log(`[ResponsesTurn] no output item ${Math.round(afterMs / 1000)}s after headers`);
              reader.cancel().catch(() => {});
            },
            stall.clock
          )
        : undefined;
    const stalled = (): LegOutcome | undefined => {
      if (stalledAfterMs === undefined || signal.aborted) return undefined;
      this.closeAll();
      return { kind: "stall", afterMs: stalledAfterMs };
    };

    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        // A cancelled reader answers `done`; the catch below treats it as a dropped socket.
        if (done && this.silence?.message) throw new Error(this.silence.message);
        if (done) break;
        this.sink.touch();

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const stop = await this.readLine(line, reader, guard);
          if (stop) {
            this.closeAll();
            // Awaited: the next leg is never issued while this stream is open.
            await reader.cancel().catch(() => {});
            return stop.stop;
          }
        }
      }
      // A last event with no newline after it is still an event.
      if (!signal.aborted && stalledAfterMs === undefined) {
        const stop = await this.readLine(buffer + decoder.decode(), reader, guard);
        if (stop) {
          this.closeAll();
          return stop.stop;
        }
      }
    } catch (error) {
      if (signal.aborted) return { kind: "cancelled", usage: this.usage };
      const stalledOutcome = stalled();
      if (stalledOutcome) return stalledOutcome;
      if (this.heldExec?.final !== undefined) {
        // The exec call was whole before the socket died: run it.
        this.closeAll();
        return this.execOutcome(false);
      }
      // The wrapper was already judged; the drain only waited for usage.
      if (this.heldDegenerate) return this.endHeldDegenerate();
      log(`[ResponsesSSE] Stream error: ${error}`);
      // The provider had finished: only the closing of the socket went wrong.
      if (this.sawTerminal) return this.endOfBody();
      this.closeAll();
      return {
        kind: "stream-error",
        error: this.silence?.message ?? error,
        ...(this.heldExec ? { openExec: true } : {}),
        usage: this.usage,
      };
    } finally {
      guard?.disarm();
      this.silence?.stop();
      signal.removeEventListener("abort", onAbort);
      if (this.drainTimer !== undefined) this.drainClock.clearTimeout(this.drainTimer);
    }

    if (signal.aborted) return { kind: "cancelled", usage: this.usage };
    return stalled() ?? this.endOfBody();
  }

  /**
   * One line of the body. A malformed frame, or a handler or raw hook that
   * throws on one event, costs that event only, never the turn.
   */
  private async readLine(
    line: string,
    reader: UpstreamReaderSlot["reader"],
    guard: StallGuard | undefined
  ): Promise<Stop | undefined> {
    const data = sseDataPayload(line);
    if (data === null) return undefined;
    if (data === "[DONE]") {
      this.onTerminal();
      return undefined;
    }
    // Raw capture, greppable into test data: the same contract as
    // [SSE:openai] / [SSE:anthropic] in the sibling parsers.
    if (getLogLevel() === "debug") {
      log(`[SSE:responses] ${formatRawSseLogPayload(data)}`);
    }
    try {
      const event = JSON.parse(data);
      const isOutput = isOutputBearingEvent(event?.type);
      if (isOutput) guard?.disarm();
      if (this.silence) {
        if (isProgress(event)) this.silence.content();
      } else if (isOutput && !this.sawTerminal) {
        this.silence = new StallWatch(this.ctx.streamStall, { reader });
      }
      return await this.dispatch(event);
    } catch (parseError) {
      log(`[ResponsesSSE] Parse error: ${parseError}`);
      return undefined;
    }
  }

  /** The body ended without a stop: how the leg ended. */
  private endOfBody(): LegOutcome {
    if (this.heldDegenerate) return this.endHeldDegenerate();
    if (this.heldExec) {
      this.closeAll();
      if (this.heldExec.final !== undefined) return this.execOutcome(false);
      // The body ended inside the exec call: nothing whole to run.
      log("[ResponsesSSE] stream ended inside the exec call");
      return {
        kind: "stream-error",
        error: new Error("the stream ended inside the exec call"),
        openExec: true,
        usage: this.usage,
      };
    }

    // The stream ended while a wrapper was still held: its arguments were never
    // completed, so there is nothing valid to expand.
    const unfinished = this.heldWrappers.values().next().value;
    if (unfinished) {
      this.closeAll();
      return this.degenerate("incomplete", (unfinished.doneArgs ?? unfinished.arguments).length);
    }

    this.closeAll();
    if (!this.sawTerminal) {
      log("[ResponsesSSE] stream ended with no terminal event");
      return {
        kind: "stream-error",
        error: new Error("the provider's stream ended before the response was finished"),
        usage: this.usage,
      };
    }
    return {
      kind: "done",
      usage: this.usage,
      ...(this.incompleteReason ? { incomplete: this.incompleteReason } : {}),
      ...(this.ctx.codeMode ? { items: [...this.items] } : {}),
    };
  }

  private degenerate(reason: DegenerateReason, bytes: number): LegOutcome {
    log(`[ResponsesSSE] degenerate parallel wrapper (${reason}, ${bytes} bytes)`);
    return { kind: "degenerate-wrapper", reason, bytes, usage: this.usage };
  }

  private async dispatch(parsed: ResponsesEvent): Promise<Stop | undefined> {
    // Raw-tier tap, before anything reads the event: what it returns is the
    // committed object, and every read below is of it. The Responses API has
    // no `delta` object of its own, so the event stands in for both.
    const event = this.ctx.raw ? this.ctx.raw.chunk(parsed, (e: ResponsesEvent) => e) : parsed;
    if (TERMINAL_EVENTS.has(event?.type)) this.onTerminal();
    if (getLogLevel() === "debug" && event.type) {
      log(`[ResponsesSSE] Event: ${event.type}`);
    }
    if (this.heldDegenerate) return this.drainDegenerate(event);

    switch (event.type) {
      case "response.output_text.delta":
        this.onTextDelta(event);
        return undefined;
      case "response.output_item.added":
        this.onItemAdded(event);
        return undefined;
      case "response.reasoning_summary_text.delta":
      // The RAW reasoning text (DashScope, open-weight models) rather than a
      // summary of it; a thinking block all the same.
      case "response.reasoning_text.delta":
        this.onReasoningDelta(event);
        return undefined;
      case "response.function_call_arguments.delta":
        this.onArgumentsDelta(event);
        return undefined;
      case "response.function_call_arguments.done":
        this.onArgumentsDone(event);
        return undefined;
      case "response.custom_tool_call_input.delta":
      case "response.custom_tool_call_input.done":
        this.onExecInput(event);
        return undefined;
      case "response.output_item.done":
        return this.onItemDone(event);
      case "response.incomplete":
        return this.onIncomplete(event);
      case "response.completed":
      case "response.done":
        this.usage = readUsage(event.response?.usage ?? event.usage) ?? this.usage;
        // A whole exec call needs nothing after the terminal event's usage.
        if (this.heldExec?.final !== undefined) return { stop: this.execOutcome(false) };
        // A call takes the notes before it; with no call they are the final message,
        // unless the provider says here that the response did not complete.
        if (
          this.recordOrigin &&
          !this.sawCall &&
          (event.response?.status ?? "completed") === "completed"
        ) {
          rememberFinalNotes(this.recordOrigin, this.pendingItems);
        }
        return undefined;
      case "error":
      case "response.failed": {
        const { code, type, message, retryable } = readStreamError(event);
        log(`[ResponsesSSE] API error: ${code || type} - ${message}`);
        return {
          stop: {
            kind: "api-error",
            code: code || type,
            message,
            transient: retryable,
            overloaded: /overloaded|slow_down/.test(`${code} ${type}`),
            usage: this.usage,
          },
        };
      }
      default:
        return undefined;
    }
  }

  private onTextDelta(event: ResponsesEvent): void {
    this.closeReasoning();
    if (this.textIdx < 0) {
      this.textIdx = this.sink.nextIndex();
      this.sink.startBlock(this.textIdx, { type: "text", text: "" });
    }
    this.sink.delta(this.textIdx, { type: "text_delta", text: event.delta || "" });
  }

  /** Code mode: the held exec's streamed input (`.delta`) or its whole input (`.done`). */
  private onExecInput(event: ResponsesEvent): void {
    const held = this.heldExec;
    if (!held) return;
    const id = event.item_id ?? event.call_id;
    if (id !== undefined && id !== held.itemId && id !== held.callId) return;
    if (event.type === "response.custom_tool_call_input.delta") held.acc += event.delta || "";
    else if (typeof event.input === "string") held.doneInput = event.input;
  }

  /** Code mode: the held exec's `output_item.done` makes its input whole; other items are recorded. */
  private onCodeModeItemDone(item: ResponsesEvent): boolean {
    if (item?.type !== "custom_tool_call") {
      this.recordItem(item);
      return false;
    }
    const held = this.heldExec;
    if (held && (item.call_id === held.callId || item.id === held.itemId)) {
      // The provider cut this input at its own limit: the script stays unfinished.
      if (item.status === "incomplete") return true;
      const itemInput = typeof item.input === "string" ? item.input : undefined;
      held.final = held.doneInput ?? itemInput ?? held.acc;
      this.startDrain("exec call");
    }
    return true;
  }

  /** Code mode: hold the exec call. The text and reasoning before it are closed, never reopened. */
  private onCustomToolCallAdded(item: ResponsesEvent): void {
    if (item.name !== "exec" || this.heldExec) {
      log(`[ResponsesSSE] ignoring custom_tool_call ${item.name ?? ""} (not the exec call)`);
      return;
    }
    this.closeReasoning();
    this.closeText();
    this.heldExec = {
      callId: item.call_id || item.id,
      itemId: item.id,
      acc: typeof item.input === "string" ? item.input : "",
    };
    log(`[ResponsesSSE] holding exec call ${this.heldExec.callId}`);
  }

  /** Code mode: an assistant message or reasoning item, kept verbatim for the turn's items. */
  private recordItem(item: ResponsesEvent): void {
    if (item?.type === "message" && item.role === "assistant" && Array.isArray(item.content)) {
      const content = item.content
        .filter((p: ResponsesEvent) => p?.type === "output_text" && typeof p.text === "string")
        .map((p: ResponsesEvent) => ({ type: "output_text", text: p.text }));
      if (content.length === 0) return;
      const message: ResponsesItem = { type: "message", role: "assistant", content };
      if (typeof item.phase === "string") message.phase = item.phase;
      this.items.push(message);
    } else if (hasReplayableReasoning(item)) {
      this.items.push({
        type: "reasoning",
        content: item.content ?? [],
        encrypted_content: item.encrypted_content,
        summary: item.summary ?? [],
      });
    }
  }

  /** A note that carries text, kept for the call it precedes. */
  private keepNote(item: ResponsesEvent): void {
    if (item?.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) {
      return;
    }
    const text = item.content
      .filter((p: ResponsesEvent) => p?.type === "output_text" && typeof p.text === "string")
      .map((p: ResponsesEvent) => p.text)
      .join("");
    if (!text) return;
    this.pendingItems.push({
      type: "message",
      text,
      ...(typeof item.phase === "string" ? { phase: item.phase } : {}),
    });
  }

  /** The items since the last call. Every call takes them, so none is replayed twice. */
  private takePendingItems(): ReplayItem[] {
    const items = this.pendingItems;
    this.pendingItems = [];
    return items;
  }

  private rememberItems(callId: string, items: ReplayItem[]): void {
    if (this.recordOrigin) rememberItemsForCall(callId, this.recordOrigin, items);
  }

  private onItemAdded(event: ResponsesEvent): void {
    if (this.ctx.codeMode && event.item?.type === "custom_tool_call") {
      this.onCustomToolCallAdded(event.item);
      return;
    }
    if (event.item?.type !== "function_call") return;
    this.sawCall = true;
    const itemId = event.item.id;
    const openaiCallId = event.item.call_id || itemId;
    const callId = openaiCallId.startsWith("toolu_")
      ? openaiCallId
      : `toolu_${openaiCallId.replace(/^fc_/, "")}`;
    const rawFnName = event.item.name || "";
    const fnName = this.decodeToolName(rawFnName);

    if (isParallelWrapperName(fnName, this.ctx.declaredToolNames)) {
      // HOLD: no content_block_start until the arguments are judged. The
      // reasoning so far belongs to the wrapper, not to a later call.
      const held: HeldWrapper = {
        claudeBaseId: callId,
        arguments: "",
        reasoning: this.pendingReasoning,
        items: this.takePendingItems(),
      };
      this.pendingReasoning = [];
      this.heldWrappers.set(openaiCallId, held);
      if (itemId && itemId !== openaiCallId) this.heldWrappers.set(itemId, held);
      log(`[ResponsesSSE] holding parallel wrapper ${rawFnName}`);
      return;
    }

    this.closeReasoning();
    this.closeText();

    const fnCall: FnCall = {
      name: fnName,
      arguments: "",
      index: this.sink.nextIndex(),
      claudeId: callId,
      forwardedBytes: 0,
    };
    this.functionCalls.set(openaiCallId, fnCall);
    if (itemId && itemId !== openaiCallId) this.functionCalls.set(itemId, fnCall);
    this.openToolBlocks.add(fnCall);

    // Bind the reasoning that led to this call, keyed by the id the client
    // will echo back, so the next request can replay it.
    if (this.pendingReasoning.length > 0) {
      rememberReasoningForCall(callId, this.pendingReasoning, this.ctx.replayOrigin);
      this.pendingReasoning = [];
    }
    this.rememberItems(callId, this.takePendingItems());

    this.sink.startToolBlock(fnCall.index, callId, fnName);
  }

  private onReasoningDelta(event: ResponsesEvent): void {
    // Reasoning is the model's chain of thought, not its answer — it belongs
    // in a thinking block, or Claude Code renders it as the reply.
    const summaryIndex =
      typeof event.summary_index === "number"
        ? event.summary_index
        : typeof event.content_index === "number"
          ? event.content_index
          : 0;
    if (this.reasoningIdx < 0) {
      this.closeText();
      this.reasoningIdx = this.sink.nextIndex();
      this.lastSummaryIndex = summaryIndex;
      this.sink.startBlock(this.reasoningIdx, { type: "thinking", thinking: "" });
    } else if (summaryIndex !== this.lastSummaryIndex) {
      // New summary section — restore the paragraph break OpenAI represents
      // structurally rather than in the text stream.
      this.lastSummaryIndex = summaryIndex;
      this.sink.delta(this.reasoningIdx, { type: "thinking_delta", thinking: "\n\n" });
    }
    this.sink.delta(this.reasoningIdx, { type: "thinking_delta", thinking: event.delta || "" });
  }

  private onArgumentsDelta(event: ResponsesEvent): void {
    const callId = event.call_id || event.item_id;
    const fnCall = this.functionCalls.get(callId);
    if (!fnCall) {
      const held = this.heldWrappers.get(callId);
      if (held) held.arguments += event.delta || "";
      return;
    }
    fnCall.arguments += event.delta || "";
    this.sink.delta(fnCall.index, { type: "input_json_delta", partial_json: event.delta || "" });
    fnCall.forwardedBytes += (event.delta || "").length;
  }

  private onArgumentsDone(event: ResponsesEvent): void {
    // The complete argument string. The Codex backend sends a multi-call turn
    // with NO argument deltas, so for those calls this (or the item at
    // output_item.done) is the only copy of the arguments.
    if (typeof event.arguments !== "string") return;
    const fnCall = this.functionCalls.get(event.call_id) || this.functionCalls.get(event.item_id);
    if (fnCall) {
      fnCall.doneArgs = event.arguments;
      return;
    }
    const held = this.heldWrappers.get(event.call_id) || this.heldWrappers.get(event.item_id);
    if (held) held.doneArgs = event.arguments;
  }

  private onItemDone(event: ResponsesEvent): Stop | undefined {
    const item = event.item;
    if (hasReplayableReasoning(item)) {
      // Keep the item verbatim (minus the id, which the Responses API does not
      // require on replay and which buildPayload strips).
      const reasoning: CachedReasoningItem = {
        type: "reasoning",
        content: item.content ?? [],
        encrypted_content: item.encrypted_content,
        summary: item.summary ?? [],
      };
      this.pendingReasoning.push(reasoning);
      if (this.recordOrigin) this.pendingItems.push(reasoning);
    }
    if (this.recordOrigin) this.keepNote(item);
    if (this.ctx.codeMode && this.onCodeModeItemDone(item)) return undefined;
    if (item?.type !== "function_call") return undefined;

    const callId = item.call_id || item.id;
    const itemArgs = typeof item.arguments === "string" ? item.arguments : undefined;

    const held = this.heldWrappers.get(callId) || this.heldWrappers.get(item.id);
    if (held) {
      this.heldWrappers.delete(callId);
      this.heldWrappers.delete(item.id);
      const final = held.doneArgs ?? itemArgs ?? held.arguments;
      const parsed = parseParallelWrapper(final, (n) => this.decodeToolName(n));
      if (!parsed.ok) return this.holdDegenerate(parsed.reason, final.length);
      this.emitExpandedWrapper(held, parsed.calls);
      return undefined;
    }

    const fnCall = this.functionCalls.get(callId) || this.functionCalls.get(item.id);
    if (!fnCall || !this.openToolBlocks.has(fnCall)) return undefined;
    const final = fnCall.doneArgs ?? itemArgs ?? fnCall.arguments;
    this.emitUnforwardedArguments(fnCall, final, fnCall.doneArgs !== undefined ? "done" : "item");
    // An incomplete item was cut inside its arguments: it stays open, like a call that
    // never got its item.done (see closeAll).
    if (item.status === "incomplete") return undefined;
    this.sink.markToolArgsComplete(fnCall.index);
    this.sink.stopToolBlock(fnCall.index);
    this.openToolBlocks.delete(fnCall);
    return undefined;
  }

  private onIncomplete(event: ResponsesEvent): Stop | undefined {
    // The reason lives at response.incomplete_details.reason — reading
    // event.reason always yielded "unknown".
    this.incompleteReason = event.response?.incomplete_details?.reason ?? event.reason ?? "unknown";
    log(`[ResponsesSSE] Response incomplete: ${this.incompleteReason}`);
    if (event.response?.usage) {
      this.usage = readUsage(event.response.usage, this.usage, true);
    }
    // Code mode: an exec whose input was still streaming is cut, and never run.
    if (this.heldExec) {
      const truncated = this.heldExec.final === undefined;
      if (truncated) log("[ResponsesSSE] exec input cut by response.incomplete; not run");
      return { stop: this.execOutcome(truncated) };
    }
    // A wrapper still held when the response is cut short never got its
    // arguments judged: degenerate by definition.
    const pending = this.heldWrappers.values().next().value;
    if (pending) {
      return {
        stop: this.degenerate("incomplete", (pending.doneArgs ?? pending.arguments).length),
      };
    }
    return undefined;
  }

  /**
   * Emit a valid wrapper's entries as ordinary tool_use blocks, one complete
   * argument delta each. The
   * wrapper's reasoning and notes are remembered under the FIRST expanded id
   * only, so the next request replays them exactly once, before that call.
   */
  private emitExpandedWrapper(held: HeldWrapper, calls: ParallelWrapperCall[]): void {
    this.closeReasoning();
    this.closeText();
    calls.forEach((call, k) => {
      const id = `${held.claudeBaseId}_p${k}`;
      const args = call.arguments;
      const index = this.sink.nextIndex();
      this.sink.startToolBlock(index, id, call.name);
      this.sink.delta(index, { type: "input_json_delta", partial_json: args });
      this.sink.markToolArgsComplete(index);
      this.sink.stopToolBlock(index);
      if (k === 0 && held.reasoning.length > 0) {
        rememberReasoningForCall(id, held.reasoning, this.ctx.replayOrigin);
      }
      if (k === 0) this.rememberItems(id, held.items);
    });
    log(`[ResponsesSSE] parallel wrapper expanded into ${calls.length} tool_use block(s)`);
  }

  /**
   * At `output_item.done` of a call, send whatever part of the
   * final arguments the deltas did not carry. The Codex backend sends every
   * call of a multi-call turn with ZERO argument deltas: the arguments exist
   * only in `function_call_arguments.done` and the done item, so forwarding
   * from deltas alone handed Claude Code `{}` and it answered
   * `InputValidationError: ... The required parameter 'file_path' is missing`.
   * A native `openai@` call streams every byte as deltas, and its final string
   * equals what was forwarded, so nothing more goes out for it.
   */
  private emitUnforwardedArguments(fnCall: FnCall, final: string, source: "done" | "item"): void {
    const emit = (partial: string) => {
      this.sink.delta(fnCall.index, { type: "input_json_delta", partial_json: partial });
      fnCall.forwardedBytes += partial.length;
    };
    if (fnCall.forwardedBytes === 0) {
      if (final) {
        emit(final);
        log(
          `[ResponsesSSE] zero-delta function_call ${fnCall.name}: emitted ${final.length} bytes from ${source}`
        );
      }
      return;
    }
    const forwarded = fnCall.arguments;
    if (final === forwarded) return;
    if (final.startsWith(forwarded)) {
      const suffix = final.slice(forwarded.length);
      emit(suffix);
      log(
        `[ResponsesSSE] function_call ${fnCall.name}: emitted ${suffix.length}-byte suffix the deltas did not carry`
      );
      return;
    }
    log(`[ResponsesSSE] done arguments diverge from streamed deltas for ${fnCall.name}`);
  }

  private closeReasoning(): void {
    if (this.reasoningIdx >= 0) {
      this.sink.stopBlock(this.reasoningIdx);
      this.reasoningIdx = -1;
    }
  }

  private closeText(): void {
    if (this.textIdx >= 0) {
      this.sink.stopBlock(this.textIdx);
      this.textIdx = -1;
    }
  }

  /**
   * The leg is over. A call that never reached `output_item.done` has already
   * streamed its fragments, and gets no `content_block_stop`: Claude Code runs a
   * stopped block, truncated JSON included, and drops an open one. The sink keeps
   * it as an incomplete block.
   */
  private closeAll(): void {
    this.closeReasoning();
    this.closeText();
    this.openToolBlocks.clear();
  }
}

/**
 * Parse one upstream Responses body into Claude SSE on `ctx.sink` and report
 * how the leg ended. Never throws; never writes a message ending.
 */
export function parseResponsesLeg(
  response: Response,
  ctx: ResponsesLegContext
): Promise<LegOutcome> {
  return new ResponsesLeg(ctx).run(response);
}

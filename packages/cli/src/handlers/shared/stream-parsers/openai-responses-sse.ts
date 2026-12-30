/**
 * OpenAI Responses API SSE → Claude SSE stream parser.
 *
 * Handles Codex models that use /v1/responses instead of /v1/chat/completions.
 * The Responses API has different event types:
 *   response.output_text.delta → content text
 *   response.output_item.added → new item (function_call, reasoning)
 *   response.function_call_arguments.delta → tool argument streaming
 *   response.reasoning_summary_text.delta → thinking output (a `thinking` block, #1819)
 *   response.output_item.done → close tool_use block
 *   response.completed / response.done → final usage
 */

import type { Context } from "hono";
import { log, getLogLevel } from "../../../logger.js";
import { wrapAnthropicError } from "../anthropic-error.js";
import { keyedRequestNumberFor, requestNumberFor } from "../../../fork/middleware/request-logger.js";
import { overflowReportedTokens, overflowReportFloor } from "../overflow-report-floor.js";
import { createResponseCapture } from "../response-capture.js";
import { responsesReasoningMarkerLine, ttftMarkerLine } from "../traffic-markers.js";
import { isPolicyRefusal, logPolicyRefusal } from "./policy-refusal.js";
import { sseDataPayload } from "./sse-line.js";
import { toAnthropicUsage } from "./usage-cache-split.js";
import { carriedSignature, codexReasoningReplayEnabled } from "../thinking-signature.js";

/**
 * Extract the token counts named by a context-overflow error.
 *
 * The Responses backend states both numbers in prose, e.g. "This model's
 * maximum context length is 272000 tokens. However, your messages resulted in
 * 285000 tokens." We need the used count because the error path reports
 * `usage 0+0` (no `response.completed` ever arrives), and a zero tells Claude
 * Code the conversation is EMPTY: its context gauge resets, auto-compact never
 * fires, the session stays in overflow, and every later turn fails the same
 * way — which reads to the user as "the agent ignores my messages"
 * (gpt-5.6-sol lane report, 2026-08-27).
 *
 * When the used count is absent but the limit is stated, the limit is a valid
 * lower bound — we overflowed it by definition — and is enough to trip
 * auto-compact. Returns undefined for every other error, which keeps its
 * existing behavior untouched.
 */
export function parseContextOverflow(
  message: string,
  code?: string
): { used?: number; limit?: number } | undefined {
  const msg = message || "";
  const isOverflow =
    code === "context_length_exceeded" ||
    /context length|context window|maximum context|too many tokens/i.test(msg);
  if (!isOverflow) return undefined;

  const limitMatch =
    msg.match(/maximum context length is (\d+)/i) || msg.match(/context window of (\d+)/i);
  const usedMatch =
    msg.match(/resulted in (\d+) tokens/i) ||
    msg.match(/requested (\d+) tokens/i) ||
    msg.match(/input of (\d+) tokens/i);
  const limit = limitMatch ? Number(limitMatch[1]) : undefined;
  const used = usedMatch ? Number(usedMatch[1]) : limit;
  return { used, limit };
}

type StreamReadError = {
  isSocketClose: boolean;
  detail: string;
};

function classifyStreamReadError(error: unknown): StreamReadError {
  const details: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; current != null && depth < 4 && !seen.has(current); depth++) {
    seen.add(current);
    if (current instanceof Error) {
      details.push(`${current.name}: ${current.message}`);
    } else {
      details.push(String(current));
    }

    const code =
      typeof current === "object" && current !== null && "code" in current
        ? String((current as { code?: unknown }).code || "")
        : "";
    if (code) details.push(`code=${code}`);
    current =
      typeof current === "object" && current !== null && "cause" in current
        ? (current as { cause?: unknown }).cause
        : null;
  }

  const detail = details.join(" <- ").slice(0, 300);
  const isSocketClose =
    /socket.*closed|connection (?:was )?closed|connection reset/i.test(detail) ||
    /(?:^|\W)(?:ECONNRESET|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE)(?:$|\W)/i.test(detail);
  return { isSocketClose, detail };
}

/**
 * #115: the Responses wire reports the cached share of the prompt inside
 * usage.input_tokens_details.cached_tokens. Mirror the chat-completions lane
 * (#99/#101): clamp to the prompt, net it out of input_tokens, surface it as
 * cache_read_input_tokens. A gross input double-counts on the client's context
 * gauge, which sums the fields.
 */
function readCacheReadTokens(
  usage: { input_tokens_details?: { cached_tokens?: unknown } },
  promptTokens: number
): number {
  const raw = Number(usage.input_tokens_details?.cached_tokens) || 0;
  return Math.min(Math.max(raw, 0), promptTokens);
}

export function createResponsesStreamHandler(
  c: Context,
  response: Response,
  opts: {
    modelName: string;
    onTokenUpdate?: (input: number, output: number) => void;
    toolNameMap?: Map<string, string>;
    /** dispatch → upstream headers latency, from ComposedHandler (for [ttft]). */
    headerLatencyMs?: number;
    /**
     * Transparent in-stream retry (2026-09-02 Sol crashes): re-issues the SAME
     * upstream request. Called ONLY when a retryable error event (server_error…)
     * arrives while ZERO content blocks have been emitted to the client — from
     * the client's perspective nothing happened (it saw only message_start +
     * pings). Returns null / throws → the original error is surfaced as before.
     */
    retryUpstream?: () => Promise<Response | null>;
    /** Backoff before each transparent-retry attempt (tests inject millisecond delays). */
    retryBackoffMs?: readonly number[];
    /** Provider id for the [PolicyRefusal] counting marker (#65 AC2, #41/#60). */
    providerName?: string;
    /**
     * #1566 — the client asked `stream:false`: ComposedHandler buffers this upstream
     * stream into one JSON message instead of forwarding it. The [ttft] marker says
     * so (` sync`); absent = streamed, the line byte-identical to before.
     */
    clientSync?: boolean;
    /**
     * #1208 — how many `reasoning` items the REQUEST of this stream replayed
     * with their `encrypted_content` (`countReplayedReasoningItems`, handed by
     * ComposedHandler from the body it sent). Printed as `replayed=` on the
     * REASONING marker, beside what the backend gave: the two together are the
     * measurement read on the hub after deployment.
     */
    replayedReasoning?: number;
  }
): Response {
  let reader = response.body?.getReader();
  if (!reader) {
    return c.json(wrapAnthropicError(500, "No response body"), 500) as any;
  }

  const encoder = new TextEncoder();
  // `let`: re-created on a transparent-retry reader swap — a TextDecoder keeps
  // partial multi-byte state across decode(stream:true) calls, and bytes from
  // the OLD stream must not leak into the first chunk of the new one.
  let decoder = new TextDecoder();
  // TTFT anchors — headers arrived when this handler was built; the first
  // upstream `data:` line completes the measurement. reqN resolved from the
  // request object itself (assigned at ingestion): the global counter read at
  // this point returns whichever request is CURRENT while this one waited for
  // headers — under concurrency every handler in a window would log the same
  // latest number.
  const tHeaders = performance.now();
  const reqN = requestNumberFor(c.req);
  // Response capture for the Sol/Codex lane (#90). This parser used to emit its
  // own stdout marker but write NO resp-*.sse file, so every capture-based
  // analysis (traffic-summary, traffic-consumption, the #60 report) was blind to
  // the lane: the corpus had no rows for it at all. The [resp] marker now comes
  // from the capture, at CLOSE — the one position that also fires on a hung
  // stream, where the old completion-only marker never did.
  // #1697 — the same capture feeds the usage ledger (status/provider/header
  // latency handed once, here, where the caller knows them).
  const cap = createResponseCapture("responses", opts.modelName, true, reqN, {
    status: response.status,
    ledgerReqN: keyedRequestNumberFor(c.req),
    provider: opts.providerName,
    headerLatencyMs: opts.headerLatencyMs,
  });
  // #1208: what the RAW Responses wire offered as reasoning — counted HERE, where
  // the upstream events still exist. A resp-*.sse capture cannot answer it: the
  // file holds this parser's OUTPUT (Anthropic frames), which never carry a
  // reasoning item, so "0 captures hold encrypted_content" says nothing about
  // the backend (that reading was published on 2026-12-06 and retracted on the
  // issue on 08/12). `items` = reasoning items observed (deduped by id when the
  // wire states one — the terminal response.output repeats them), `encrypted` =
  // how many carried a NON-EMPTY encrypted_content, `encChars` = their total
  // length, `summary` = reasoning_summary deltas seen.
  // `carried` (#1208, the writer of the round trip): those non-empty blobs in
  // output order, deduped by value — the same item arrives on
  // `response.output_item.done` AND in the terminal `response.output`, and a
  // wire that states no id must not double either. Read here, on the reasoning
  // item's terminal event; handed to the client by `emitCarriedReasoning`.
  const reasoning: {
    itemIds: Set<string>;
    items: number;
    encrypted: number;
    encChars: number;
    summary: number;
    emitted: boolean;
    carried: string[];
    carriedSeen: Set<string>;
  } = {
    itemIds: new Set<string>(),
    items: 0,
    encrypted: 0,
    encChars: 0,
    summary: 0,
    emitted: false,
    carried: [],
    carriedSeen: new Set<string>(),
  };
  const tallyReasoningItem = (item: Record<string, unknown> | undefined): void => {
    if (!item || item.type !== "reasoning") return;
    if (typeof item.id === "string" && item.id) {
      if (reasoning.itemIds.has(item.id)) return;
      reasoning.itemIds.add(item.id);
    }
    reasoning.items++;
    const enc = item.encrypted_content;
    if (typeof enc === "string" && enc.length > 0) {
      reasoning.encrypted++;
      reasoning.encChars += enc.length;
      if (codexReasoningReplayEnabled() && !reasoning.carriedSeen.has(enc)) {
        reasoning.carriedSeen.add(enc);
        reasoning.carried.push(enc);
      }
    }
  };
  // A transparent retry replaces the upstream attempt: the numbers must describe
  // the attempt that SERVED this stream, not the one that died before it. The
  // carried blobs are that attempt's too — a dead attempt's reasoning belongs
  // to a response the client never held.
  const resetReasoningTally = (): void => {
    reasoning.itemIds.clear();
    reasoning.items = 0;
    reasoning.encrypted = 0;
    reasoning.encChars = 0;
    reasoning.summary = 0;
    reasoning.carried.length = 0;
    reasoning.carriedSeen.clear();
  };
  const emitReasoningMarker = (): void => {
    if (reasoning.emitted) return;
    reasoning.emitted = true;
    try {
      process.stdout.write(
        responsesReasoningMarkerLine(
          opts.modelName,
          reqN,
          reasoning.items,
          reasoning.encrypted,
          reasoning.encChars,
          reasoning.summary,
          opts.replayedReasoning ?? 0
        )
      );
    } catch {
      // A diagnostic line never finalizes (or fails) a stream.
    }
  };
  // Every close path already goes through the capture's done() — normal,
  // api-error, interrupted, client-cancel — so the tally rides that hook and is
  // emitted exactly once per stream.
  const closeCapture = (extra?: Record<string, unknown>): void => {
    cap.done(extra);
    emitReasoningMarker();
  };
  // Populated on a context-overflow refusal so the capture file carries the same
  // reported/synthetic counts the live marker prints.
  let overflowInfo: Record<string, unknown> | undefined;
  let ttftLogged = false;

  let buffer = "";
  // Block-index bookkeeping: one monotonic counter. Indices handed to the
  // client MUST be sequential (0,1,2,…) per message — the Anthropic SSE
  // contract keys content blocks by index and consumers rebuild them
  // positionally. The previous arithmetic (blockIndex + functionCalls.size +
  // (hasTextContent?1:0)) skipped an index on every parallel tool call after
  // the first (text at 0, tools at 1, 3, 4…), firing on nearly every agentic
  // turn of the Codex lane.
  let nextBlockIndex = 0;
  let textBlockIndex: number | null = null;
  // #1819: the reasoning summary's own block — a `thinking` block, the shape
  // this file's header always announced and the one every other reasoning lane
  // speaks (block-writer `openThinking`). It used to ride `textBlockIndex`:
  // the summary left as ANSWER text, fused with the answer when that had
  // already started, and the client echoed it back as the assistant's own
  // words. One prose block at a time: opening one kind closes the other.
  let thinkingBlockIndex: number | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  // Answer text OR summary prose was emitted. Its ONE reader is the
  // EOF-WITHOUT-COMPLETION marker (`text=`), where it means "the client had
  // received prose before the body ended": a summary keeps setting it, so the
  // marker means the same thing on both sides of #1819's change of block type.
  let hasTextContent = false;
  let hasToolUse = false;
  let lastActivity = Date.now();
  let pingInterval: ReturnType<typeof setInterval> | null = null;
  let isClosed = false;
  let completed = false;
  let incompleteReason: string | null = null;
  let dataEvents = 0;
  let totalBytes = 0;
  // Transparent-retry state: bounded, and only while nothing is client-visible.
  let retryAttempts = 0;
  const FAST_RETRY_BACKOFF_MS = [1_000, 3_000];
  // Match the patient admission-overload budget in ComposedHandler. The Responses
  // backend may emit response.created before rejecting with server_is_overloaded,
  // which makes the start peek classify the stream as healthy. Five coordinators
  // hit that exact gap within five minutes on 2026-09-10.
  const OVERLOAD_RETRY_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 80_000, 150_000];
  // server_error = the observed OpenAI transient (2026-09-02: 10 hits in 3h,
  // each one killing an agent turn). Deterministic codes are excluded — a
  // retry would fail identically and just burn the attempt.
  const RETRYABLE_ERROR_CODES = new Set([
    "server_error",
    "server_is_overloaded",
    "internal_error",
    "temporarily_unavailable",
    "overloaded_error",
    // invalid_prompt is OpenAI's usage-policy moderation flag and it is
    // probabilistic: the identical prompt usually passes a plain retry
    // (2026-09-10 02:10Z: a single flag on the opus cascade's cx@gpt-5.6-sol
    // step killed the session turn). A genuinely malformed prompt burns the
    // same two fast attempts (~4s) and then surfaces identically.
    "invalid_prompt",
  ]);

  // Track function calls being streamed
  interface FnCallState {
    name: string;
    arguments: string;
    index: number;
    claudeId?: string;
    /** `output_index` of the response's output array, when the wire states it. */
    outputIndex?: number;
  }
  const functionCalls: Map<string, FnCallState> = new Map();
  // #1039: the arguments events do not always carry a call id or an item id —
  // the documented `response.function_call_arguments.delta` carries
  // `item_id` + `output_index` and nothing else, and a compatible backend may
  // omit `item_id` too. Key the same FnCallState by output_index so a delta
  // whose only identity is its position still lands on its block.
  const functionCallsByOutputIndex: Map<number, FnCallState> = new Map();
  const closedFunctionBlocks = new Set<number>();
  // #1039: one line per unmatched identity — a dropped delta used to vanish
  // without a trace, which is how three tool calls were billed and delivered
  // empty. Deduped so a broken identity cannot flood the log per delta.
  const unmatchedArgumentDeltas = new Set<string>();

  // #1039: resolve the function call an upstream event refers to, whichever
  // identity field the provider filled in. The events do NOT share one form:
  // `output_item.added/done` carry `item.id` and `item.call_id`; the argument
  // events carry `item_id` (plus `output_index`), and some carry the position
  // alone. Main matched `call_id || item_id` only, so every multi-call turn
  // whose deltas used another form closed its blocks empty.
  const resolveFunctionCall = (ids: {
    callId?: unknown;
    itemId?: unknown;
    outputIndex?: unknown;
  }): FnCallState | undefined => {
    for (const key of [ids.callId, ids.itemId]) {
      if (typeof key === "string" && key) {
        const found = functionCalls.get(key);
        if (found) return found;
      }
    }
    if (typeof ids.outputIndex === "number") {
      return functionCallsByOutputIndex.get(ids.outputIndex);
    }
    return undefined;
  };

  // Terminal usage shape, ONE derivation point for all six emission sites
  // (#186). The parser accumulates the Responses wire's numbers into locals
  // as the events arrive (response.completed sets them, response.incomplete
  // updates them, an overflow error synthesizes them), so this rebuilds the
  // wire-shaped object and hands it to the shared shaper — `toAnthropicUsage`
  // owns the fullyCached rule and the three-key contract, same as the
  // chat-completions lane since #179. `cacheReadTokens` arrives here already
  // clamped by `readCacheReadTokens`; the shaper's own clamp is idempotent on
  // it. cache_creation stays 0 on this lane (the Responses API reports no
  // cache-write signal) — explicit, so the client's raw three-way sum can
  // never see `undefined`.
  const finalUsage = () =>
    toAnthropicUsage({
      input_tokens: inputTokens,
      input_tokens_details: { cached_tokens: cacheReadTokens },
      output_tokens: outputTokens,
    });

  const stream = new ReadableStream({
    start: async (controller) => {
      // Diagnostic tap (no-op unless CLAUDISH_CAPTURE_DIR is set): mirror every
      // outgoing byte into the response capture, so the Sol/Codex lane lands in
      // the corpus and a hung stream stays visible offline.
      const _origEnqueue = controller.enqueue.bind(controller);
      controller.enqueue = ((chunk: any) => {
        cap.tap(chunk);
        return _origEnqueue(chunk);
      }) as typeof controller.enqueue;

      const send = (event: string, data: any, opts?: { seed?: boolean }) => {
        if (!isClosed) {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          // #1697 — the usage ledger reads the frame the client just received.
          // #2103 — `seed`: the proxy's own synthetic start carries a stand-in,
          // never the provider's measurement.
          if (event === "message_start" || event === "message_delta") cap.usageFrame(data, opts);
        }
      };

      // #1819 — one prose block at a time, the block-writer rule
      // (block-writer.ts): opening one kind closes the other, and every close
      // path stops both. Each is a no-op when its block is not open.
      const closeTextBlock = () => {
        if (textBlockIndex === null) return;
        send("content_block_stop", { type: "content_block_stop", index: textBlockIndex });
        textBlockIndex = null;
      };
      const closeThinkingBlock = () => {
        if (thinkingBlockIndex === null) return;
        send("content_block_stop", { type: "content_block_stop", index: thinkingBlockIndex });
        thinkingBlockIndex = null;
      };
      const closeOpenBlocks = () => {
        closeTextBlock();
        closeThinkingBlock();
        for (const fnCall of new Set(functionCalls.values())) {
          if (!closedFunctionBlocks.has(fnCall.index)) {
            send("content_block_stop", { type: "content_block_stop", index: fnCall.index });
            closedFunctionBlocks.add(fnCall.index);
          }
        }
      };

      // #1208 — the writer: each encrypted reasoning item of the turn is handed
      // to the client as ONE thinking block, EMPTY of text, whose `signature`
      // carries the blob under the namespace the native path strips (#1221).
      // An Anthropic-shaped thinking block is the shape Claude Code echoes back
      // untouched, so the blob rides the client's own history to the next
      // request, where the Codex adapter replays it as a `reasoning` item.
      //
      // WHEN is the whole design point. The issue proposed emitting on the
      // reasoning item's terminal event; that event precedes the turn's text
      // and tool items, and a content block emitted there closes the
      // transparent-retry window (`retryBeforeVisibleContent` is legal only
      // while zero blocks were emitted). OpenAI's server_error arrives after
      // the first events (1-54 s, measured 2026-09-02) — i.e. after a
      // reasoning item is done, before the answer starts — and every such
      // failure would become a dead agent turn with a dead attempt's blob left
      // in the history. So the block is handed over ONLY once the stream can no
      // longer be retried: on the terminal completion events, after the turn's
      // own blocks (it takes the next index), and on a body that ends without
      // a terminal event (that stream closes as a complete `end_turn` message).
      // Never on an error or an interruption: the turn is lost either way.
      let carriedHandedOver = false;
      const handOverCarriedReasoning = (): void => {
        if (carriedHandedOver) return;
        carriedHandedOver = true;
        for (const blob of reasoning.carried) {
          const index = nextBlockIndex++;
          send("content_block_start", {
            type: "content_block_start",
            index,
            content_block: { type: "thinking", thinking: "" },
          });
          send("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "signature_delta", signature: carriedSignature(blob) },
          });
          send("content_block_stop", { type: "content_block_stop", index });
        }
      };

      const finishInterruptedStream = (error: unknown) => {
        if (isClosed) return;
        const { detail } = classifyStreamReadError(error);
        log(`[ResponsesSSE] Stream error model=${opts.modelName} reqN=${reqN}: ${detail}`, true);
        if (pingInterval) {
          clearInterval(pingInterval);
          pingInterval = null;
        }

        try {
          closeOpenBlocks();
          const errorIdx = nextBlockIndex++;
          send("content_block_start", {
            type: "content_block_start",
            index: errorIdx,
            content_block: { type: "text", text: "" },
          });
          send("content_block_delta", {
            type: "content_block_delta",
            index: errorIdx,
            delta: {
              type: "text_delta",
              text: "\n\n[The connection to the model provider was interrupted. This is usually temporary — please retry.]",
            },
          });
          send("content_block_stop", { type: "content_block_stop", index: errorIdx });
          send("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: finalUsage(),
          });
          send("message_stop", { type: "message_stop" });
        } catch {
          // The downstream may already be gone. Never let finalization throw.
        }

        isClosed = true;
        if (opts.onTokenUpdate) opts.onTokenUpdate(inputTokens, outputTokens);
        closeCapture({
          closed: true,
          stop_reason: "interrupted",
          path: "interrupted",
          detail,
          tools: functionCalls.size,
          usage: finalUsage(),
        });
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      const retryBeforeVisibleContent = async (
        label: string,
        retryBackoff: readonly number[]
      ): Promise<boolean> => {
        if (
          !opts.retryUpstream ||
          retryAttempts >= retryBackoff.length ||
          nextBlockIndex !== 0 ||
          textBlockIndex !== null ||
          thinkingBlockIndex !== null ||
          functionCalls.size !== 0
        ) {
          return false;
        }

        retryAttempts++;
        const configuredBackoff = opts.retryBackoffMs?.[retryAttempts - 1];
        const backoffMs =
          configuredBackoff ??
          retryBackoff[retryAttempts - 1] + Math.floor(Math.random() * 1_000);
        log(
          `[ResponsesSSE] ${label} before any client-visible block — transparent retry ${retryAttempts}/${retryBackoff.length} in ${backoffMs}ms (reqN=${reqN})`,
          true
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));

        let retryResp: Response | null = null;
        try {
          retryResp = await opts.retryUpstream();
        } catch (retryError) {
          log(
            `[ResponsesSSE] retry fetch failed (reqN=${reqN}): ${classifyStreamReadError(retryError).detail}`
          );
        }
        if (!retryResp?.ok || !retryResp.body) return false;

        try {
          await reader?.cancel();
        } catch {
          // old upstream body — best-effort release
        }
        reader = retryResp.body.getReader();
        buffer = "";
        decoder = new TextDecoder();
        resetReasoningTally();
        return true;
      };

      send(
        "message_start",
        {
          type: "message_start",
          message: {
            // Random suffix: Date.now() alone collides for handlers built in the
            // same millisecond (common under the parallel sub-agent bursts).
            id: `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
            type: "message",
            role: "assistant",
            content: [],
            model: opts.modelName,
            stop_reason: null,
            stop_sequence: null,
            // #186: the seed carries BOTH cache counters at an explicit 0. The
            // client's per-key usage merge takes a delta only when it is > 0 and
            // falls back to this seed otherwise — an absent key makes that
            // fallback `undefined`, and the raw three-way sum that feeds the
            // context meter and auto-compaction turns into NaN. NOT
            // messageStartUsage(): that helper seeds input_tokens to the prior
            // turn's count or 100 (S4-b) while this lane seeds 0 — #186's AC2
            // forbids changing that number as a side effect, so the divergence
            // stays until it is ruled on separately.
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        },
        // #2103 — this usage is the SEED, not a measurement: the ledger must
        // say the size is unknown instead of carrying the stand-in.
        { seed: true }
      );
      send("ping", { type: "ping" });

      pingInterval = setInterval(() => {
        if (!isClosed && Date.now() - lastActivity > 1000) {
          send("ping", { type: "ping" });
        }
      }, 1000);

      try {
        // readLoop: a transparent retry swaps the upstream reader and restarts here.
        readLoop: while (true) {
          // ReadableStreamReadResult isn't declared under the current lib —
          // the structural shape is identical.
          let readResult: { done: boolean; value?: Uint8Array };
          try {
            readResult = await reader!.read();
          } catch (readError) {
            const classified = classifyStreamReadError(readError);
            if (
              classified.isSocketClose &&
              (await retryBeforeVisibleContent("socket close", FAST_RETRY_BACKOFF_MS))
            ) {
              continue readLoop;
            }
            finishInterruptedStream(readError);
            return;
          }
          const { done, value } = readResult;
          if (done) break;
          lastActivity = Date.now();

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            const data = sseDataPayload(line);
            if (data === null) continue;
            dataEvents++;
            totalBytes += line.length;
            if (!ttftLogged) {
              ttftLogged = true;
              process.stdout.write(
                ttftMarkerLine(
                  "responses",
                  opts.modelName,
                  reqN,
                  opts.headerLatencyMs,
                  Math.round(performance.now() - tHeaders),
                  { sync: opts.clientSync }
                )
              );
            }
            if (data === "[DONE]") continue;

            try {
              const event = JSON.parse(data);

              if (getLogLevel() === "debug" && event.type) {
                log(`[ResponsesSSE] Event: ${event.type}`);
              }

              if (event.type === "response.output_text.delta") {
                if (textBlockIndex === null) {
                  // #1819: the answer never fuses into the summary's block.
                  closeThinkingBlock();
                  textBlockIndex = nextBlockIndex++;
                  send("content_block_start", {
                    type: "content_block_start",
                    index: textBlockIndex,
                    content_block: { type: "text", text: "" },
                  });
                  hasTextContent = true;
                }
                send("content_block_delta", {
                  type: "content_block_delta",
                  index: textBlockIndex,
                  delta: { type: "text_delta", text: event.delta || "" },
                });
              } else if (event.type === "response.output_item.added") {
                if (event.item?.type === "function_call") {
                  const itemId = event.item.id;
                  const openaiCallId = event.item.call_id || itemId;
                  const callId = openaiCallId.startsWith("toolu_")
                    ? openaiCallId
                    : `toolu_${openaiCallId.replace(/^fc_/, "")}`;
                  const rawFnName = event.item.name || "";
                  const fnName = opts.toolNameMap?.get(rawFnName) || rawFnName;
                  // Close the text block (if open) BEFORE taking the next
                  // index, so text+tools yields 0,1,2,… with no gap and the
                  // text block is stopped exactly once (#1819: the summary's
                  // block too).
                  closeTextBlock();
                  closeThinkingBlock();
                  const fnIndex = nextBlockIndex++;

                  const fnCallData: FnCallState = {
                    name: fnName,
                    arguments: "",
                    index: fnIndex,
                    claudeId: callId,
                  };
                  // Same expression as the done carrier below: the index may sit
                  // at the top level OR on the item (review N6, 14/11).
                  const addedOutputIndex = event.output_index ?? event.item.output_index;
                  if (typeof addedOutputIndex === "number") {
                    fnCallData.outputIndex = addedOutputIndex;
                    functionCallsByOutputIndex.set(addedOutputIndex, fnCallData);
                  }

                  functionCalls.set(openaiCallId, fnCallData);
                  if (itemId && itemId !== openaiCallId) {
                    functionCalls.set(itemId, fnCallData);
                  }

                  send("content_block_start", {
                    type: "content_block_start",
                    index: fnIndex,
                    content_block: { type: "tool_use", id: callId, name: fnName, input: {} },
                  });
                  hasToolUse = true;
                  // #1039 review (14/11, B1): arguments carried on the ADDED item
                  // are deliberately NOT emitted here. No guard can prevent the
                  // double-emit — no delta has arrived when the block opens, and
                  // the delta branch below appends to the same buffer, so a
                  // provider repeating the full string as its first delta makes
                  // the client assemble `<added><delta>`: invalid JSON on the
                  // stream path, and `[{}]` through collectAnthropicSseToMessage
                  // (the collector's JSON.parse falls back to {}). The complete-
                  // string carriers — function_call_arguments.done,
                  // output_item.done and response.completed — are guarded by
                  // `!fnCall.arguments` and cover every shape that carries the
                  // full string.
                }
              } else if (event.type === "response.reasoning_summary_text.delta") {
                reasoning.summary++;
                if (thinkingBlockIndex === null) {
                  // #1819 (site 2 of #1208) — the summary is the model's
                  // REASONING, not its answer: it leaves as a `thinking` block,
                  // the house shape of every other reasoning lane. As answer
                  // text it prefixed the answer, fused with it when the answer
                  // had already started, and rode the client's own history back
                  // as the assistant's words. A thinking block is not replayed
                  // by the Codex reader (only a CARRIED signature is), so the
                  // next request carries the answer alone — the summary is
                  // still not sent back to the backend (that replay is a
                  // separate decision, unmeasured).
                  //
                  // WHEN is unchanged: live, as the deltas arrive. The block is
                  // client-visible, so it closes the transparent-retry window
                  // exactly as the text block did before.
                  closeTextBlock();
                  thinkingBlockIndex = nextBlockIndex++;
                  send("content_block_start", {
                    type: "content_block_start",
                    index: thinkingBlockIndex,
                    content_block: { type: "thinking", thinking: "" },
                  });
                  hasTextContent = true;
                }
                send("content_block_delta", {
                  type: "content_block_delta",
                  index: thinkingBlockIndex,
                  delta: { type: "thinking_delta", thinking: event.delta || "" },
                });
              } else if (event.type === "response.function_call_arguments.delta") {
                const fnCall = resolveFunctionCall({
                  callId: event.call_id,
                  itemId: event.item_id,
                  outputIndex: event.output_index,
                });
                if (fnCall && !closedFunctionBlocks.has(fnCall.index)) {
                  fnCall.arguments += event.delta || "";
                  send("content_block_delta", {
                    type: "content_block_delta",
                    index: fnCall.index,
                    delta: { type: "input_json_delta", partial_json: event.delta || "" },
                  });
                } else if (fnCall) {
                  // The block was already closed (out-of-order wire): a delta
                  // after content_block_stop is not legal on the Anthropic
                  // wire. Name it rather than emit a protocol violation — once
                  // per block, so a late tail cannot flood the log.
                  const identity = `after-stop:${fnCall.index}`;
                  if (!unmatchedArgumentDeltas.has(identity)) {
                    unmatchedArgumentDeltas.add(identity);
                    log(
                      `[ResponsesSSE] ARG-DELTA-AFTER-STOP model=${opts.modelName} reqN=${reqN} index=${fnCall.index} dropped=${String(event.delta || "").length}B`,
                      true
                    );
                  }
                } else {
                  // #1039: this used to be a silent drop. One line per identity,
                  // greppable: it is the field that names the wire shape a
                  // future occurrence actually used.
                  const rawIdentity = String(
                    event.call_id ?? event.item_id ?? `output_index:${event.output_index ?? "?"}`
                  );
                  // Provider ids are unbounded on the wire; the log line is not
                  // (review N3, 14/11).
                  const identity =
                    rawIdentity.length > 64 ? `${rawIdentity.slice(0, 64)}...` : rawIdentity;
                  if (!unmatchedArgumentDeltas.has(identity)) {
                    unmatchedArgumentDeltas.add(identity);
                    log(
                      `[ResponsesSSE] ARG-DELTA-UNMATCHED model=${opts.modelName} reqN=${reqN} id=${identity} output_index=${event.output_index ?? "?"} deltaLen=${String(event.delta || "").length} registered=${functionCalls.size}`,
                      true
                    );
                  }
                }
              } else if (event.type === "response.function_call_arguments.done") {
                // #1039: the event that carries the COMPLETE argument string —
                // this parser had no branch for it at all, so a provider that
                // streams nothing but this event delivered empty tool inputs.
                const fnCall = resolveFunctionCall({
                  callId: event.call_id,
                  itemId: event.item_id,
                  outputIndex: event.output_index,
                });
                const full = typeof event.arguments === "string" ? event.arguments : "";
                if (fnCall && full && !fnCall.arguments && !closedFunctionBlocks.has(fnCall.index)) {
                  fnCall.arguments = full;
                  send("content_block_delta", {
                    type: "content_block_delta",
                    index: fnCall.index,
                    delta: { type: "input_json_delta", partial_json: full },
                  });
                } else if (fnCall && full && fnCall.arguments && fnCall.arguments !== full) {
                  // Deltas are already client-visible and disagree with the
                  // terminal string; what the client holds is the stream.
                  log(
                    `[ResponsesSSE] ARG-DONE-MISMATCH model=${opts.modelName} reqN=${reqN} index=${fnCall.index} streamed=${fnCall.arguments.length}B done=${full.length}B`,
                    true
                  );
                }
              } else if (event.type === "response.output_item.done") {
                tallyReasoningItem(event.item);
                if (event.item?.type === "function_call") {
                  const fnCall = resolveFunctionCall({
                    callId: event.item.call_id,
                    itemId: event.item.id,
                    outputIndex: event.output_index ?? event.item.output_index,
                  });
                  if (fnCall && !closedFunctionBlocks.has(fnCall.index)) {
                    // #1039: the completed item carries the authoritative
                    // argument string, and main never read it. Emit what the
                    // client is owed BEFORE the stop — once the block is
                    // closed, a delta is not legal.
                    const itemArgs =
                      typeof event.item.arguments === "string" ? event.item.arguments : "";
                    if (!fnCall.arguments && itemArgs) {
                      fnCall.arguments = itemArgs;
                      send("content_block_delta", {
                        type: "content_block_delta",
                        index: fnCall.index,
                        delta: { type: "input_json_delta", partial_json: itemArgs },
                      });
                    } else if (fnCall.arguments && itemArgs && fnCall.arguments !== itemArgs) {
                      // Partial deltas are already client-visible and the terminal
                      // string disagrees: the client keeps what it streamed. Say
                      // so — this used to drop in silence (review N1, 14/11).
                      // One line per EVENT, deliberately not deduped: unlike the
                      // per-delta sites, this fires at most once per terminal
                      // carrier (review N4, 14/11).
                      log(
                        `[ResponsesSSE] ARG-DONE-MISMATCH model=${opts.modelName} reqN=${reqN} index=${fnCall.index} via=item.done streamed=${fnCall.arguments.length}B done=${itemArgs.length}B`,
                        true
                      );
                    }
                    send("content_block_stop", { type: "content_block_stop", index: fnCall.index });
                    closedFunctionBlocks.add(fnCall.index);
                  }
                }
              } else if (event.type === "response.incomplete") {
                // A started block must stop before message_stop — the invariant
                // this PR states, applied to incomplete too: it is a terminal
                // event, and leaving the block unstopped desyncs the client
                // (review N2, 14/11).
                closeOpenBlocks();
                handOverCarriedReasoning();
                const reason = event.reason || "unknown";
                incompleteReason = reason;
                log(
                  `[ResponsesSSE] INCOMPLETE model=${opts.modelName} reqN=${reqN} reason=${reason}`,
                  true
                );
                if (event.response?.usage) {
                  inputTokens = event.response.usage.input_tokens || inputTokens;
                  outputTokens = event.response.usage.output_tokens || outputTokens;
                  cacheReadTokens = readCacheReadTokens(event.response.usage, inputTokens);
                }
              } else if (event.type === "response.completed" || event.type === "response.done") {
                if (event.response?.usage) {
                  inputTokens = event.response.usage.input_tokens || 0;
                  outputTokens = event.response.usage.output_tokens || 0;
                  cacheReadTokens = readCacheReadTokens(event.response.usage, inputTokens);
                } else if (event.usage) {
                  inputTokens = event.usage.input_tokens || 0;
                  outputTokens = event.usage.output_tokens || 0;
                  cacheReadTokens = readCacheReadTokens(event.usage, inputTokens);
                }
                completed = true;
                // #1039: the response object carries the terminal output array —
                // the last place a function call's arguments can live. Main never
                // read it, so a provider that delivers arguments only here closed
                // every block empty. Fill what is still empty, then close every
                // block still open: `response.completed` is the terminal event,
                // and a started block must stop before message_stop.
                const completedOutput = event.response?.output ?? event.output;
                if (Array.isArray(completedOutput)) {
                  for (const item of completedOutput) {
                    tallyReasoningItem(item);
                    if (item?.type !== "function_call") continue;
                    const fnCall = resolveFunctionCall({
                      callId: item.call_id,
                      itemId: item.id,
                      outputIndex: item.output_index,
                    });
                    if (!fnCall) continue;
                    const itemArgs = typeof item.arguments === "string" ? item.arguments : "";
                    if (!fnCall.arguments && itemArgs) {
                      if (closedFunctionBlocks.has(fnCall.index)) {
                        // Fourth shape: the block was already closed empty by a
                        // done item that carried no arguments. Nothing legal can
                        // re-open it — name it so the shape is visible.
                        // One line per EVENT, deliberately not deduped: this
                        // fires at most once per completed item (review N4, 14/11).
                        log(
                          `[ResponsesSSE] ARG-LATE-COMPLETED model=${opts.modelName} reqN=${reqN} index=${fnCall.index} args=${itemArgs.length}B dropped-after-stop`,
                          true
                        );
                      } else {
                        fnCall.arguments = itemArgs;
                        send("content_block_delta", {
                          type: "content_block_delta",
                          index: fnCall.index,
                          delta: { type: "input_json_delta", partial_json: itemArgs },
                        });
                      }
                    } else if (fnCall.arguments && itemArgs && fnCall.arguments !== itemArgs) {
                      // Same class as the item.done site: the client keeps its
                      // stream, and the disagreement is said, lengths only
                      // (review N1, 14/11).
                      log(
                        `[ResponsesSSE] ARG-DONE-MISMATCH model=${opts.modelName} reqN=${reqN} index=${fnCall.index} via=completed streamed=${fnCall.arguments.length}B done=${itemArgs.length}B`,
                        true
                      );
                    }
                  }
                }
                closeOpenBlocks();
                handOverCarriedReasoning();
                // No [resp] marker here. The marker is emitted once, at CLOSE, by
                // the response capture: emitting one here as well would double
                // every count in traffic-live.ps1 ($responses matches /\[resp\]/),
                // and this site cannot report a hang — it only runs on success.
              } else if (event.type === "error" || event.type === "response.failed") {
                const err = event.error || event.response?.error || {};
                const errMsg = err.message || event.message || "Unknown API error";
                const errCode = err.code || event.code || "";
                log(
                  `[ResponsesSSE] API error model=${opts.modelName} reqN=${reqN} code=${errCode} msg=${errMsg}`,
                  true
                );

                // Transient upstream failure with nothing client-visible yet:
                // retry transparently. OpenAI server_error arrives 1-54s AFTER
                // the first event (measured 2026-09-02) — far outside the peek
                // window — and every surfaced one kills the agent turn, forcing
                // a manual relaunch that re-uploads the full ~100-190k-token
                // context. Safe ONLY while zero content blocks were emitted
                // (nextBlockIndex === 0, no open text block, no tool calls):
                // past that, a retry would duplicate client-visible content.
                const retryBackoff =
                  errCode === "server_is_overloaded" || errCode === "overloaded_error"
                    ? OVERLOAD_RETRY_BACKOFF_MS
                    : FAST_RETRY_BACKOFF_MS;

                // Policy-class refusal counting marker (#65 AC2): one line per
                // detected refusal, before the retry decision — retries surface
                // here too, so the count reflects upstream flags, not outcomes.
                if (isPolicyRefusal(errCode, errMsg)) {
                  const willRetry =
                    !!opts.retryUpstream &&
                    retryAttempts < retryBackoff.length &&
                    nextBlockIndex === 0 &&
                    textBlockIndex === null &&
                    thinkingBlockIndex === null &&
                    functionCalls.size === 0;
                  logPolicyRefusal({
                    lane: "responses",
                    model: opts.modelName,
                    provider: opts.providerName,
                    attempt: retryAttempts + 1,
                    action: willRetry ? "retry" : "surface",
                  });
                }

                if (
                  RETRYABLE_ERROR_CODES.has(errCode) &&
                  (await retryBeforeVisibleContent(errCode, retryBackoff))
                ) {
                  continue readLoop;
                }

                // A context overflow must not be reported as `usage 0+0`: see
                // parseContextOverflow above — a zero wedges the client's
                // auto-compact and the session never recovers on its own.
                //
                // The provider does not always state the counts. OpenAI's
                // "…exceeds the context window of this model" names neither the
                // used count nor the limit (gpt-5.6-sol, 2026-09-11), so
                // extraction yields nothing — and a truthiness-guarded assignment
                // then left the report at its 0 initializer, reproducing the very
                // wedge this branch exists to prevent. The floor bounds the report
                // from below whatever the body does or does not say.
                const overflow = parseContextOverflow(errMsg, errCode);
                if (overflow) {
                  inputTokens = overflowReportedTokens(overflow.used, 0, overflowReportFloor());
                  // `synthetic` marks a count the floor (not the body) produced, so
                  // downstream aggregators of `usage` can exclude it in one grep.
                  const synthetic = inputTokens > (overflow.used ?? 0);
                  overflowInfo = {
                    used: overflow.used ?? null,
                    limit: overflow.limit ?? null,
                    reported: inputTokens,
                    synthetic,
                  };
                  // Deliberately NOT a `[resp]` line: traffic-live.ps1 counts
                  // /\[resp\]/ and this is one response, already counted once by
                  // the capture marker at close. `synthetic=` stays greppable,
                  // which is the contract that field exists for.
                  process.stdout.write(
                    `  [ResponsesSSE] CONTEXT-OVERFLOW model=${opts.modelName} reqN=${reqN} used=${overflow.used ?? "?"} limit=${overflow.limit ?? "?"} reported=${inputTokens} synthetic=${synthetic}
`
                  );
                }

                closeOpenBlocks();

                const errorIdx = nextBlockIndex++;
                send("content_block_start", {
                  type: "content_block_start",
                  index: errorIdx,
                  content_block: { type: "text", text: "" },
                });
                send("content_block_delta", {
                  type: "content_block_delta",
                  index: errorIdx,
                  delta: { type: "text_delta", text: `\n\n[API Error: ${errCode} ${errMsg}]` },
                });
                send("content_block_stop", { type: "content_block_stop", index: errorIdx });

                send("message_delta", {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: finalUsage(),
                });
                send("message_stop", { type: "message_stop" });
                isClosed = true;
                if (pingInterval) {
                  clearInterval(pingInterval);
                  pingInterval = null;
                }
                if (opts.onTokenUpdate) opts.onTokenUpdate(inputTokens, outputTokens);
                closeCapture({
                  closed: true,
                  stop_reason: "end_turn",
                  path: "api-error",
                  error: errCode,
                  tools: functionCalls.size,
                  overflow: overflowInfo,
                  usage: finalUsage(),
                });
                controller.close();
                return;
              }
            } catch (parseError) {
              log(`[ResponsesSSE] Parse error: ${parseError}`);
            }
          }
        }

        if (pingInterval) {
          clearInterval(pingInterval);
          pingInterval = null;
        }

        if (!completed && incompleteReason === null) {
          // Early EOF: OpenAI closed the body WITHOUT a response.completed/done,
          // response.incomplete, or error event. Previously this was silently
          // treated as a normal completion (empty end_turn message) — the
          // "Connection lost mid-response" class the client sees as a killed
          // turn. Inventory it now: success vs. premature end must be visible.
          log(
            `[ResponsesSSE] EOF-WITHOUT-COMPLETION model=${opts.modelName} reqN=${reqN} events=${dataEvents} bytes=${totalBytes} input=${inputTokens} output=${outputTokens} text=${hasTextContent} tools=${hasToolUse}`,
            true
          );
        }

        closeTextBlock();
        closeThinkingBlock();
        // Idempotent: a stream that completed already handed the blobs over in
        // the terminal branch. This covers a body that ends without one.
        handOverCarriedReasoning();

        const stopReason = hasToolUse ? "tool_use" : "end_turn";
        send("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: finalUsage(),
        });
        send("message_stop", { type: "message_stop" });

        isClosed = true;
        if (opts.onTokenUpdate) opts.onTokenUpdate(inputTokens, outputTokens);
        closeCapture({
          closed: true,
          stop_reason: stopReason,
          path: "normal",
          tools: functionCalls.size,
          usage: finalUsage(),
        });
        controller.close();
      } catch (error) {
        finishInterruptedStream(error);
      }
    },
    // Client disconnected before the stream ended: no terminal event was sent, so
    // this is the one path that legitimately reports closed=false. The capture is
    // closed out anyway — a cancelled Sol/Codex stream belongs in the corpus, not
    // missing from it — and the ping interval is cleared here, which it was not
    // before (it kept firing for the life of the process).
    cancel() {
      closeCapture({ closed: false, stop_reason: "client-cancel", path: "cancel" });
      isClosed = true;
      if (pingInterval) {
        clearInterval(pingInterval);
        pingInterval = null;
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

/**
 * Anthropic SSE passthrough stream parser.
 *
 * For providers that speak native Anthropic format (MiniMax, Kimi, Z.AI),
 * this is a near-identity transform — the response is already in Claude SSE format.
 * Only light fixups are needed (e.g., ensuring message IDs, merging usage data).
 *
 * When `filterThinking` is enabled (via adapter.shouldFilterThinking()), thinking
 * blocks are stripped from the stream and content block indices are re-numbered.
 */

import type { Context } from "hono";
import type { BaseAPIFormat } from "../../../adapters/base-api-format.js";
import { log } from "../../../logger.js";
import { redactForClient } from "../../../redact.js";
import type { UsageCacheDetail } from "../token-tracker.js";
import { type StreamErrorType, brokenEnding, streamErrorType } from "./broken-ending.js";
import { sseDataPayload } from "./sse-line.js";
import { StallWatch, type StreamStall } from "./stream-stall.js";
import { type UpstreamReaderSlot, cancelEndsUpstreamWork } from "./upstream-cancel.js";

interface AnthropicPassthroughOpts {
  modelName: string;
  onTokenUpdate?: (input: number, output: number, detail?: UsageCacheDetail) => void;
  /** Optional adapter — used to check shouldFilterThinking(). */
  adapter?: BaseAPIFormat;
  /**
   * Called once per `tool_use` block start, for the token tracker's tool count.
   * Tool-argument interception is not this parser's job: it happens at the hook
   * response seam, above every parser.
   */
  onToolCallObserved?: (name: string) => void;
  /**
   * The stream broke before the provider finished it: the error type, or
   * `stream_cut` when it only stopped, and the message. Called before
   * `onTokenUpdate`, which completes the turn's record.
   */
  onApiError?: (code: string, message: string) => void;
  /** The limit on a stream without content; absent is no limit. */
  stall?: StreamStall;
}

/** Stop reasons that end a turn wherever it is, inside a tool call too. */
const CUT_STOP_REASONS = new Set(["max_tokens", "model_context_window_exceeded", "refusal"]);

function isWholeDataLine(line: string): boolean {
  const payload = sseDataPayload(line);
  if (payload === null) return false;
  try {
    JSON.parse(payload);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pass through an Anthropic-format SSE stream with minimal fixups.
 * The response body is already Claude-compatible SSE events.
 *
 * When adapter.shouldFilterThinking() returns true, thinking blocks are
 * stripped and content block indices are re-numbered so downstream consumers
 * see a contiguous sequence (0, 1, 2, ...).
 */
export function createAnthropicPassthroughStream(
  c: Context,
  response: Response,
  opts: AnthropicPassthroughOpts
): Response {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let isClosed = false;
  // Set by `cancel()` only: the client went away (see `endCancelled`).
  let cancelled = false;
  let lastActivity = Date.now();
  let pingInterval: ReturnType<typeof setInterval> | null = null;

  const filterThinking = opts.adapter?.shouldFilterThinking() ?? false;

  /**
   * An `event:` line held back until we know whether its `data:` line survives.
   *
   * An SSE frame is `event: X\ndata: {...}\n\n`, and the event line arrives
   * FIRST. Any filter that drops a data line must therefore drop the event line
   * that introduced it, or the client receives an event with no data. Claude
   * Code rejects that outright — the whole turn dies with
   * `Could not parse message into JSON: From chunk: [ "event:content_block_start" ]`.
   * Since the verdict isn't known until the data line is read, the event line is
   * buffered for exactly one line rather than emitted eagerly.
   *
   * Set on BOTH paths. It used to be filter-only, on the reasoning that only
   * the thinking filter ever dropped a frame — which stopped being true once
   * the index layer began dropping orphans, something it does on the unfiltered
   * path as well. Surviving frames are unaffected: `flushPendingEvent` runs
   * immediately before every enqueue, so the bytes leave in the same order they
   * always did. Verified by diffing the whole wire for both production fixtures
   * across both paths: the only difference is the removal of headerless
   * `event:` lines and the stray blank separators of dropped frames.
   */
  let pendingEventLine: string | null = null;

  // ── terminal-event bookkeeping ────────────────────────────────────────────
  // Scoped here rather than inside start()'s try block, because the catch has to
  // be able to FINISH a turn the upstream abandoned, and everything it needs to
  // do that used to live where it could not reach it. One instance per request:
  // createAnthropicPassthroughStream is called per request.
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let stopReason: string | null = null;
  /** Upstream opened the message. If not, a synthetic close needs its own message_start. */
  let sawMessageStart = false;
  /** Upstream already closed the message — never emit a second terminal pair. */
  let sawMessageStop = false;
  /** Open content blocks: EMITTED index (post thinking-block renumbering) to block type. */
  const openBlocks = new Map<number, string>();
  /** Highest emitted block index so far. */
  let highestSeenIndex = -1;
  /** A content block of any type was closed. */
  let blockFinished = false;
  /** Upstream closed a tool block, so its arguments are whole. */
  let completeToolCall = false;
  /** Argument JSON of the open tool blocks, by emitted index. */
  const toolArguments = new Map<number, string>();
  /**
   * The stop of a tool block whose arguments do not parse, held until the next event
   * tells whether the provider cut the call at its output limit.
   */
  let heldToolStop: { data: any; frame: string } | null = null;
  /**
   * The client got text the user can see, or a finished text block: Claude Code stops an
   * interactive session on an error after one, white space included.
   */
  let visibleText = false;
  /** A data line went out whose blank separator has not. */
  let insideFrame = false;
  /** `endBrokenStream` has run. */
  let ended = false;

  /**
   * Hand the turn's usage to the tracker. Anthropic's `input_tokens` counts only
   * what missed the cache, but the tracker's input number is the context occupancy
   * the status line renders and the whole prompt the turn is charged for, so it is the
   * three input counters summed. The cached part goes in the third argument, where
   * only the cost arithmetic sees it: the split openai-sse reports for its providers.
   */
  const reportUsage = (): void => {
    opts.onTokenUpdate?.(inputTokens + cacheReadTokens + cacheCreationTokens, outputTokens, {
      cacheReadTokens,
      cacheCreationTokens,
    });
  };

  /**
   * Record just enough of the message lifecycle to close the turn honestly.
   *
   * Called from every site that emits a data frame — there are three, because the
   * thinking filter's renumbering path enqueues directly rather than through
   * `enqueueData`. `emittedIndex` is the index as the CLIENT sees it, which is why
   * it is passed in rather than read off `data`.
   */
  const noteLifecycle = (data: any, emittedIndex: number | null): void => {
    switch (data?.type) {
      case "message_start":
        sawMessageStart = true;
        break;
      case "message_stop":
        sawMessageStop = true;
        break;
      case "content_block_start":
        if (emittedIndex !== null) openBlocks.set(emittedIndex, String(data.content_block?.type));
        if (data.content_block?.type === "text" && data.content_block.text?.trim())
          visibleText = true;
        break;
      case "content_block_delta":
        if (data.delta?.type === "text_delta" && data.delta.text?.trim()) visibleText = true;
        if (emittedIndex !== null && data.delta?.type === "input_json_delta") {
          toolArguments.set(
            emittedIndex,
            (toolArguments.get(emittedIndex) ?? "") + (data.delta.partial_json ?? "")
          );
        }
        break;
      case "content_block_stop":
        if (emittedIndex !== null) {
          if (openBlocks.get(emittedIndex) === "tool_use") completeToolCall = true;
          if (openBlocks.get(emittedIndex) === "text") visibleText = true;
          openBlocks.delete(emittedIndex);
        }
        blockFinished = true;
        break;
      default:
        break;
    }
  };

  /** Emit a held `event:` line. Call immediately before emitting its data line. */
  const flushPendingEvent = (controller: any): void => {
    if (pendingEventLine !== null && !isClosed) {
      controller.enqueue(encoder.encode(`${pendingEventLine}\n`));
    }
    pendingEventLine = null;
  };

  /** Enqueue a parsed data line, preceded by its held `event:` line. */
  const enqueueData = (controller: any, data: any, line: string): void => {
    if (isClosed) return;
    flushPendingEvent(controller);
    controller.enqueue(encoder.encode(`${line}\n`));
    insideFrame = true;
    noteLifecycle(data, typeof data?.index === "number" ? data.index : null);
  };

  /**
   * Whether this frame is the stop of a tool block with arguments that do not parse.
   * No arguments at all are a valid call with an empty input.
   */
  const stopsUnparsedCall = (data: any): boolean => {
    if (data.type !== "content_block_stop" || openBlocks.get(data.index) !== "tool_use") {
      return false;
    }
    try {
      JSON.parse(toolArguments.get(data.index) || "{}");
      return false;
    } catch {
      return true;
    }
  };

  /**
   * Settle a held stop before the next event goes out. A turn that ends at a limit cut
   * the call: Claude Code runs a closed tool block, truncated JSON included, and drops
   * an open one, so the stop is dropped. Before any other event it goes out as it came.
   */
  const settleHeldStop = (controller: any, next: any): void => {
    if (!heldToolStop || isClosed || next?.type === "ping") return;
    const { data, frame } = heldToolStop;
    heldToolStop = null;
    if (next?.type === "message_delta" && CUT_STOP_REASONS.has(next.delta?.stop_reason)) {
      log(`[AnthropicSSE] Tool call at index ${data.index} was cut at a limit; not closed`);
      return;
    }
    controller.enqueue(encoder.encode(frame));
    noteLifecycle(data, data.index);
  };

  /** Finish a frame upstream left without its blank separator, so the next one is its own. */
  const endFrame = (controller: any): void => {
    if (insideFrame) controller.enqueue(encoder.encode("\n"));
    insideFrame = false;
    pendingEventLine = null;
  };

  /**
   * End a turn upstream broke: with an error it sent inside the stream, or, when
   * `error` is absent, by a dropped socket or a body that just stopped. The ending is
   * chosen by `broken-ending.ts`. A stop reason upstream already sent is the turn's own
   * ending: only `message_stop` is missing, and nothing failed.
   *
   * Everything is built with JSON.stringify rather than string interpolation: custom
   * endpoints allow arbitrary model names, and one quote or backslash in a hand-built
   * literal produces JSON the client cannot parse.
   */
  const endBrokenStream = (controller: any, message: string, error?: unknown): void => {
    if (isClosed || sawMessageStop || ended) return;
    ended = true;
    const send = (data: { type: string; [key: string]: unknown }): void => {
      controller.enqueue(encoder.encode(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`));
    };
    const sendError = (type: StreamErrorType): void =>
      send({ type: "error", error: { type, message: redactForClient(message) } });

    const errorType = error ? streamErrorType(error) : null;
    let ending: string | null = null;
    if (stopReason === null) {
      ending = brokenEnding({ errorType, completeToolCall, visibleText });
      log(
        `[AnthropicSSE] Stream error (${errorType ?? "stream_cut"}), ending ${ending}: ${message}`
      );
      try {
        opts.onApiError?.(errorType ?? "stream_cut", message);
      } catch (e) {
        log(`[AnthropicSSE] onApiError threw: ${e}`);
      }
    }
    try {
      endFrame(controller);
      if (ending === "retryable-error") {
        sendError(errorType ?? "api_error");
        return;
      }
      for (const [index, kind] of openBlocks) {
        // Claude Code runs a closed tool block and drops an open one.
        if (kind.endsWith("tool_use")) continue;
        send({ type: "content_block_stop", index });
        blockFinished = true;
      }
      if (ending === "terminal-error") {
        // Claude Code shows this error only after a finished block; before one it
        // sends the same refused request again.
        if (!blockFinished) {
          if (!sawMessageStart) {
            send({
              type: "message_start",
              message: {
                id: `msg_${Date.now()}`,
                type: "message",
                role: "assistant",
                content: [],
                model: opts.modelName,
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: inputTokens, output_tokens: outputTokens },
              },
            });
          }
          const index = highestSeenIndex + 1;
          send({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
          send({ type: "content_block_stop", index });
        }
        sendError("invalid_request_error");
        return;
      }
      if (ending !== null) {
        send({
          type: "message_delta",
          delta: { stop_reason: ending, stop_sequence: null },
          usage: {
            ...(inputTokens > 0 ? { input_tokens: inputTokens } : {}),
            output_tokens: outputTokens,
          },
        });
      }
      send({ type: "message_stop" });
      sawMessageStop = true;
    } catch {
      // The controller may already be errored by whatever aborted the stream.
      // Failing to emit the ending must not mask the original error.
    }
  };

  /** End on an error object upstream put inside the stream, and close. */
  const endOnStreamError = (controller: any, error: any): void => {
    const message = [error, error.message].find((m) => typeof m === "string" && m);
    endBrokenStream(controller, message ?? JSON.stringify(error), error);
    try {
      reportUsage();
    } finally {
      isClosed = true;
      if (pingInterval) {
        clearInterval(pingInterval);
        pingInterval = null;
      }
      controller.close();
    }
  };

  /**
   * The end of a stream the CLIENT cancelled: the upstream reader was cancelled
   * under the loop, so its read ended (or threw) without upstream ending the
   * turn. No turn-end hook, no stream-error log; usage only when upstream sent
   * some (message_start carries input_tokens, so a started turn usually has it).
   */
  const endCancelled = (): void => {
    const sawUsage =
      inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheCreationTokens > 0;
    log(
      `[AnthropicSSE] Client cancelled the stream for ${opts.modelName}; usage ${sawUsage ? "reported" : "not received, not recorded"}`
    );
    if (sawUsage) reportUsage();
    if (pingInterval) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
  };

  /** A block's start and deltas are content, also when the client never gets them. */
  const isContent = (data: any): boolean =>
    data?.type === "content_block_start" || data?.type === "content_block_delta";

  const upstream: UpstreamReaderSlot = {};
  return c.body(
    new ReadableStream(
      cancelEndsUpstreamWork<Uint8Array>(upstream, {
        async start(controller) {
          const sendPing = () => {
            if (!isClosed) {
              controller.enqueue(encoder.encode('event: ping\ndata: {"type":"ping"}\n\n'));
            }
          };

          sendPing();

          pingInterval = setInterval(() => {
            if (!isClosed && Date.now() - lastActivity > 1000) {
              sendPing();
            }
          }, 1000);

          const stall = new StallWatch(opts.stall, upstream);
          try {
            const reader = response.body!.getReader();
            upstream.reader = reader;
            let buffer = "";

            let totalLines = 0;
            let textChunks = 0;
            let toolUseBlocks = 0;

            // Thinking-block filtering state
            let insideThinkingBlock = false;
            /** How many thinking blocks have been suppressed so far. */
            let thinkingBlocksSuppressed = 0;
            /** A frame was just dropped — swallow its trailing blank separator too. */
            let suppressedFrame = false;

            /**
             * Original → remapped index for blocks whose content_block_start
             * index jumped (e.g. z.ai 0 → 2). Every later frame of that block
             * (deltas, stop) still carries the original index, so the remap
             * must follow the block until it closes.
             */
            const remappedBlocks = new Map<number, number>();
            const trackIndex = (idx: number) => {
              if (idx > highestSeenIndex) highestSeenIndex = idx;
            };

            /**
             * THE single index-mapping layer. Every indexed content_block frame
             * goes through here, on both the thinking-filtered and unfiltered
             * paths, because Claude Code's rule is the same either way: a delta
             * or stop may only name an index some `content_block_start` already
             * opened, and the opened indices must run 0,1,2,… with no gaps.
             *
             * Three upstream shapes it repairs:
             *   - a start whose index jumps (z.ai sends 0 then 2) is remapped to
             *     the next sequential slot, and the mapping is remembered so the
             *     block's own deltas and stop follow it;
             *   - a delta or stop naming a block that was never opened (MiniMax
             *     emits an implicit signature block with no start) is DROPPED
             *     whole rather than clamped, since re-attaching it to another
             *     block would corrupt that block's content;
             *   - a suppressed thinking block simply never calls `trackIndex`,
             *     so the next real block lands on the slot the suppressed one
             *     would have taken. That is why no "subtract the suppressed
             *     count" arithmetic is needed: the renumbering falls out of
             *     `highestSeenIndex` instead of being counted separately.
             *
             * Emitting through `enqueueData` with the REWRITTEN object matters:
             * it records lifecycle against the index the client actually saw,
             * which is what `endBrokenStream` later closes.
             */
            const emitIndexed = (controller: any, data: any, line: string): void => {
              settleHeldStop(controller, data);
              if (typeof data.index !== "number") {
                enqueueData(controller, data, line);
                return;
              }

              if (data.type === "content_block_start") {
                const expected = highestSeenIndex + 1;
                if (data.index !== expected) {
                  log(
                    `[AnthropicSSE] content_block_start index ${data.index} remapped to ${expected} (model=${opts.modelName})`
                  );
                  remappedBlocks.set(data.index, expected);
                  const remapped = { ...data, index: expected };
                  enqueueData(controller, remapped, `data: ${JSON.stringify(remapped)}`);
                } else {
                  enqueueData(controller, data, line);
                }
                trackIndex(expected);
                return;
              }

              const remapped = remappedBlocks.get(data.index);
              if (data.type === "content_block_stop") remappedBlocks.delete(data.index);
              const emitted = remapped === undefined ? data : { ...data, index: remapped };
              if (stopsUnparsedCall(emitted)) {
                const header = pendingEventLine === null ? "" : `${pendingEventLine}\n`;
                heldToolStop = {
                  data: emitted,
                  frame: `${header}data: ${JSON.stringify(emitted)}\n\n`,
                };
                pendingEventLine = null;
                suppressedFrame = true;
              } else if (remapped !== undefined) {
                enqueueData(controller, emitted, `data: ${JSON.stringify(emitted)}`);
              } else if (data.index > highestSeenIndex) {
                log(
                  `[AnthropicSSE] Dropping orphan ${data.type} at index ${data.index} (no open block — model=${opts.modelName})`
                );
                pendingEventLine = null; // swallow the event: line too
                suppressedFrame = true; // ...and the blank separator that follows it
              } else {
                enqueueData(controller, data, line);
              }
            };

            /** Why the body ended, when it was not a clean close. */
            let readError: unknown;
            let bodyEnded = false;
            while (!bodyEnded) {
              const { done, value } = await reader.read().catch((e: unknown) => {
                readError = e;
                return { done: true, value: undefined };
              });
              bodyEnded = done;
              buffer += decoder.decode(value, { stream: !done });
              lastActivity = Date.now();
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";
              // The last line may have no line break; one that was cut inside is dropped.
              if (done && isWholeDataLine(buffer)) lines.push(buffer);

              for (const line of lines) {
                totalLines++;

                // Tolerates both `data: {...}` and the bare `data:{...}` form.
                const payload = sseDataPayload(line);

                // ── Thinking-block filtering ──────────────────────────────
                if (filterThinking && payload !== null) {
                  try {
                    const data = JSON.parse(payload);
                    if (isContent(data)) stall.content();

                    // ── In-stream error detection (GitHub #106) ──
                    // Some anthropic-compat providers (Z.AI, MiniMax, Kimi) return
                    // HTTP 200 with {"error":{...}} embedded in the SSE payload.
                    // Detect and surface as a proper error event.
                    if (data.error) {
                      if (!isClosed) endOnStreamError(controller, data.error);
                      return; // stop processing further lines
                    }

                    // Track: entering a thinking block
                    if (
                      data.type === "content_block_start" &&
                      data.content_block?.type === "thinking"
                    ) {
                      insideThinkingBlock = true;
                      thinkingBlocksSuppressed++;
                      log(`[AnthropicSSE] Filtering thinking block at index ${data.index}`);
                      pendingEventLine = null;
                      suppressedFrame = true;
                      continue; // suppress this line
                    }

                    // Track: exiting a thinking block
                    if (insideThinkingBlock && data.type === "content_block_stop") {
                      insideThinkingBlock = false;
                      pendingEventLine = null;
                      suppressedFrame = true;
                      continue; // suppress this line
                    }

                    // Suppress all deltas while inside a thinking block
                    // (thinking_delta, signature_delta)
                    if (insideThinkingBlock) {
                      pendingEventLine = null;
                      suppressedFrame = true;
                      continue;
                    }

                    // Renumber whatever survived the thinking filter through the
                    // SAME index-mapping layer the unfiltered path uses. No
                    // `continue` here: frames must fall through to the
                    // usage/text tracking below, which still reads the ORIGINAL
                    // data rather than the rewritten frame.
                    emitIndexed(controller, data, line);
                  } catch {
                    // Unparseable — pass through
                    if (!isClosed) {
                      flushPendingEvent(controller);
                      controller.enqueue(encoder.encode(`${line}\n`));
                    }
                  }
                } else {
                  // Non-data lines (event: lines, blank lines) or no filtering
                  if (!filterThinking && payload !== null) {
                    // Parse data lines BEFORE enqueuing to detect in-stream errors
                    try {
                      const data = JSON.parse(payload);
                      if (isContent(data)) stall.content();

                      // ── In-stream error detection (GitHub #106) ──
                      if (data.error) {
                        if (!isClosed) endOnStreamError(controller, data.error);
                        return; // stop processing further lines
                      }

                      // No error — check index bounds before passing through.
                      emitIndexed(controller, data, line);

                      // Usage/debug tracking, in its OWN try. The outer catch
                      // re-enqueues the raw line, which is right for a data line
                      // that would not parse — but by this point the frame has
                      // already been emitted, rewritten, or deliberately dropped.
                      // Letting a tracking throw reach that catch emits it a
                      // second time: a double frame, or a resurrected orphan
                      // carrying the very index the layer just removed. The
                      // filtered path already isolates its tracking this way.
                      try {
                        if (data.message?.usage) {
                          inputTokens = data.message.usage.input_tokens || inputTokens;
                          outputTokens = data.message.usage.output_tokens || outputTokens;
                          cacheReadTokens =
                            data.message.usage.cache_read_input_tokens || cacheReadTokens;
                          cacheCreationTokens =
                            data.message.usage.cache_creation_input_tokens || cacheCreationTokens;
                        }
                        if (data.usage) {
                          inputTokens = data.usage.input_tokens || inputTokens;
                          outputTokens = data.usage.output_tokens || outputTokens;
                          cacheReadTokens = data.usage.cache_read_input_tokens || cacheReadTokens;
                          cacheCreationTokens =
                            data.usage.cache_creation_input_tokens || cacheCreationTokens;
                        }
                        if (
                          data.type === "content_block_delta" &&
                          data.delta?.type === "text_delta"
                        ) {
                          const txt = data.delta.text || "";
                          textChunks++;
                          log(
                            `[AnthropicSSE] Text chunk: "${txt.substring(0, 30).replace(/\n/g, "\\n")}" (${txt.length} chars)`
                          );
                        }
                        if (
                          data.type === "content_block_start" &&
                          data.content_block?.type === "tool_use"
                        ) {
                          toolUseBlocks++;
                          opts.onToolCallObserved?.(data.content_block.name);
                          log(`[AnthropicSSE] Tool use: ${data.content_block.name}`);
                        }
                        if (data.type === "message_delta" && data.delta?.stop_reason) {
                          stopReason = data.delta.stop_reason;
                        }
                      } catch {
                        // Observation must never change the wire.
                      }
                    } catch {
                      // Unparseable data line — pass through
                      if (!isClosed) {
                        controller.enqueue(encoder.encode(`${line}\n`));
                      }
                    }
                  } else {
                    // Non-data line — an `event:` header or the blank separator —
                    // on EITHER path.
                    //
                    // The header is held for exactly one line because its `data:`
                    // line may still be dropped, and a header already on the wire
                    // cannot be recalled. Claude Code rejects a header with no
                    // body outright: `Could not parse message into JSON: From
                    // chunk: [ "event:content_block_start" ]` kills the whole turn.
                    //
                    // This used to be conditional on `filterThinking`, on the
                    // reasoning that only the thinking filter ever dropped a
                    // frame. That stopped being true when the index layer began
                    // dropping orphans, which it does on BOTH paths — and the
                    // unfiltered one is the common case for z.ai, Kimi and qwen,
                    // i.e. exactly the providers whose jumped indices the layer
                    // exists to repair. Measured before this change: an orphaned
                    // delta+stop pair left two bare `event:` lines on the wire.
                    if (line.startsWith("event:")) {
                      pendingEventLine = line;
                    } else if (line.trim() === "" && suppressedFrame) {
                      suppressedFrame = false; // swallow the dropped frame's separator
                    } else if (!isClosed) {
                      controller.enqueue(encoder.encode(`${line}\n`));
                      if (line.trim() === "") insideFrame = false;
                    }
                  }
                }

                // ── Usage/debug tracking for filtered path ────────────────
                // We need this even when filtering, but the data was already parsed
                // above in the filterThinking branch. Re-parse for tracking only.
                if (filterThinking && payload !== null) {
                  try {
                    const data = JSON.parse(payload);
                    if (data.message?.usage) {
                      inputTokens = data.message.usage.input_tokens || inputTokens;
                      outputTokens = data.message.usage.output_tokens || outputTokens;
                      cacheReadTokens =
                        data.message.usage.cache_read_input_tokens || cacheReadTokens;
                      cacheCreationTokens =
                        data.message.usage.cache_creation_input_tokens || cacheCreationTokens;
                    }
                    if (data.usage) {
                      inputTokens = data.usage.input_tokens || inputTokens;
                      outputTokens = data.usage.output_tokens || outputTokens;
                      cacheReadTokens = data.usage.cache_read_input_tokens || cacheReadTokens;
                      cacheCreationTokens =
                        data.usage.cache_creation_input_tokens || cacheCreationTokens;
                    }
                    if (data.type === "content_block_delta" && data.delta?.type === "text_delta") {
                      textChunks++;
                    }
                    if (
                      data.type === "content_block_start" &&
                      data.content_block?.type === "tool_use"
                    ) {
                      toolUseBlocks++;
                      opts.onToolCallObserved?.(data.content_block.name);
                      log(`[AnthropicSSE] Tool use: ${data.content_block.name}`);
                    }
                    if (data.type === "message_delta" && data.delta?.stop_reason) {
                      stopReason = data.delta.stop_reason;
                    }
                  } catch {}
                }
              }
            }

            stall.stop();
            if (cancelled) {
              endCancelled();
              return;
            }

            endBrokenStream(
              controller,
              stall.message ??
                (readError === undefined
                  ? "The provider closed the stream before it finished its answer."
                  : `The provider's stream broke before it finished its answer: ${readError}`)
            );
            if (!isClosed) endFrame(controller);
            log(
              `[AnthropicSSE] Stream complete for ${opts.modelName}: ${totalLines} lines, ${textChunks} text chunks, ${toolUseBlocks} tool_use blocks, stop_reason=${stopReason}${filterThinking ? `, filtered ${thinkingBlocksSuppressed} thinking blocks` : ""}`
            );

            reportUsage();

            if (!isClosed) {
              isClosed = true;
              if (pingInterval) {
                clearInterval(pingInterval);
                pingInterval = null;
              }
              controller.close();
            }
          } catch (e) {
            if (cancelled) {
              endCancelled();
              return;
            }
            log(`[AnthropicSSE] Stream error: ${e}`);
            // End the turn first, then close, and still report the tokens.
            endBrokenStream(controller, `The provider's stream could not be read: ${e}`);
            try {
              reportUsage();
            } catch {}
            if (!isClosed) {
              isClosed = true;
              if (pingInterval) {
                clearInterval(pingInterval);
                pingInterval = null;
              }
              controller.close();
            }
          } finally {
            stall.stop();
          }
        },
        // Downstream went away: cancelEndsUpstreamWork cancels the upstream reader
        // after this and resolves only once the read loop above has settled.
        cancel() {
          cancelled = true;
          isClosed = true;
          if (pingInterval) {
            clearInterval(pingInterval);
            pingInterval = null;
          }
        },
      })
    ),
    {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    }
  );
}

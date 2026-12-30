/**
 * Gemini SSE → Claude SSE stream parser.
 *
 * Gemini streams SSE with `data: {"candidates": [{"content": {"parts": [...]}}]}`.
 * Handles: text, thinking (the `thought: true` flag / thoughtText), functionCall with thoughtSignature,
 * usageMetadata, and finishReason. CodeAssist variant wraps response in {response: {...}}.
 */

import type { Context } from "hono";
import type { BaseAPIFormat } from "../../../adapters/base-api-format.js";
import type { RawStreamTap } from "../../../hooks/raw.js";
import { log } from "../../../logger.js";
import { redactForClient } from "../../../redact.js";
import { brokenEnding, streamErrorType } from "./broken-ending.js";
import { geminiOutputTokens } from "./gemini-usage.js";
import { messageStartUsage } from "./message-start-usage.js";
import { describeInStreamError } from "./openai-sse.js";
import { sseDataPayload } from "./sse-line.js";
import { StallWatch, type StreamStall } from "./stream-stall.js";
import {
  type ParserSource,
  type UpstreamReaderSlot,
  cancelEndsUpstreamWork,
} from "./upstream-cancel.js";

const CUT_MESSAGE = "The provider closed the stream before it finished its answer.";

/** Finish reasons by which the provider refuses the content: the same request fails again. */
const REFUSAL_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "LANGUAGE",
]);

export interface GeminiSseOptions {
  modelName: string;
  adapter?: BaseAPIFormat;
  /** The raw-tier tap; this wire calls only its `providerStreamEnd`. */
  raw?: RawStreamTap | null;
  onTokenUpdate?: (input: number, output: number) => void;
  /** Store tool call info (id, name, thoughtSignature) for future request context */
  onToolCall?: (
    toolId: string,
    name: string,
    thoughtSignature?: string,
    /** The id the provider gave the call (`functionCall.id`), when it gave one. */
    callId?: string
  ) => void;
  /**
   * Called once per `tool_use` block, for the token tracker's tool count.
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

  /** Last request's context size — seeds message_start.usage (see message-start-usage.ts) */
  priorInputTokens?: number;
  /** CodeAssist wraps chunks in {response: {...}} */
  unwrapResponse?: boolean;
  /**
   * Maps an upstream tool name back to the one Claude Code declared, undoing a
   * provider-native tool-name alias (`tool-name-alias.ts`). Identity when the
   * route uses no alias — which is every route but `antigravity`. The restored
   * name reaches the `tool_use` block and `onToolCallObserved`; `onToolCall`
   * (the adapter's history store) gets the upstream name unchanged.
   */
  mapToolName?: (upstreamName: string) => string;
  /**
   * Maps a call's arguments back to the argument names Claude Code declared,
   * undoing the same alias. Given the upstream tool name. Identity when unset.
   */
  mapToolArguments?: (upstreamName: string, args: unknown) => unknown;
}

export function createGeminiSseStream(
  _c: Context,
  response: Response,
  opts: GeminiSseOptions
): Response {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let isClosed = false;
  // Set by `cancel()` only: the client went away (see finalize).
  let cancelled = false;
  let pingInterval: ReturnType<typeof setInterval> | null = null;

  const upstream: UpstreamReaderSlot = {};
  const source: ParserSource<Uint8Array> = {
    async start(controller) {
      const send = (event: string, data: any) => {
        if (!isClosed) {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        }
      };

      const msgId = `msg_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      let usage: any = null;
      let finalized = false;
      let textStarted = false;
      let textIdx = -1;
      let thinkingStarted = false;
      let thinkingIdx = -1;
      let curIdx = 0;
      const toolCalls = new Map<number, any>();
      let accumulatedText = "";
      let lastActivity = Date.now();
      /** Upstream finishReason was MAX_TOKENS — the turn was cut off, not completed. */
      let truncated = false;

      send("message_start", {
        type: "message_start",
        message: {
          id: msgId,
          type: "message",
          role: "assistant",
          content: [],
          model: opts.modelName,
          stop_reason: null,
          stop_sequence: null,
          usage: messageStartUsage(opts.priorInputTokens),
        },
      });
      send("ping", { type: "ping" });

      pingInterval = setInterval(() => {
        if (!isClosed && Date.now() - lastActivity > 1000) {
          send("ping", { type: "ping" });
        }
      }, 1000);

      // Kept out of finalize() so it can run from a `finally`. finalize() guards
      // re-entry on `finalized`, so a throw part-way through (the raw tap's
      // streamEnd is an await on hook code) used to leave the controller open and the
      // ping interval running forever — the outer catch re-called finalize() and
      // it returned at the guard. Safe to call more than once.
      const teardown = () => {
        if (!isClosed) {
          isClosed = true;
          try {
            controller.close();
          } catch {}
        }
        if (pingInterval) {
          clearInterval(pingInterval);
          pingInterval = null;
        }
      };

      /**
       * `reason` is "done" only when the provider said that the answer is finished.
       * `error` is the provider's error object; a cut stream has none.
       */
      const finalize = async (reason: "done" | "broken", err = "", error?: unknown) => {
        stall.stop();
        // A repeat call still tears down: the first may have thrown before
        // reaching its own `finally`.
        if (finalized) {
          teardown();
          return;
        }
        finalized = true;

        // The client cancelled: the upstream reader was cancelled under the loop,
        // so its read ended without the provider ending the turn. No turn-end
        // hook and no zero-token update; usage only when the provider sent it.
        if (cancelled) {
          try {
            log(
              `[GeminiSSE] Client cancelled the stream for ${opts.modelName} (loop ended: ${reason}); usage ${usage ? "reported" : "not received, not recorded"}`
            );
            if (usage && opts.onTokenUpdate) {
              opts.onTokenUpdate(usage.promptTokenCount || 0, geminiOutputTokens(usage));
            }
          } finally {
            teardown();
          }
          return;
        }

        const errorType = error ? streamErrorType(error) : null;
        const ending =
          reason === "broken"
            ? brokenEnding({
                errorType,
                completeToolCall: toolCalls.size > 0,
                visibleText: accumulatedText.trim() !== "",
              })
            : null;

        try {
          // Claude Code retries an error only while no block is finished.
          if (ending !== "retryable-error") {
            if (thinkingStarted) {
              send("content_block_stop", { type: "content_block_stop", index: thinkingIdx });
            }
            if (textStarted) {
              send("content_block_stop", { type: "content_block_stop", index: textIdx });
            }
          }
          // It shows a terminal error only after a finished block.
          if (ending === "terminal-error" && curIdx === 0) {
            send("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            });
            send("content_block_stop", { type: "content_block_stop", index: 0 });
          }

          if (opts.raw) await opts.raw.streamEnd();

          const inputTokens = usage?.promptTokenCount || 0;
          const outputTokens = geminiOutputTokens(usage);

          if (usage) {
            log(`[GeminiSSE] Usage: prompt=${inputTokens}, completion=${outputTokens}`);
          }

          if (ending) {
            log(
              `[GeminiSSE] Stream error (${errorType ?? "stream_cut"}), ending ${ending}: ${err}`
            );
            try {
              opts.onApiError?.(errorType ?? "stream_cut", err);
            } catch (e) {
              log(`[GeminiSSE] onApiError threw: ${e}`);
            }
          }

          if (opts.onTokenUpdate) {
            opts.onTokenUpdate(inputTokens, outputTokens);
          }

          if (ending === "terminal-error" || ending === "retryable-error") {
            const type =
              ending === "terminal-error" ? "invalid_request_error" : (errorType ?? "api_error");
            send("error", { type: "error", error: { type, message: redactForClient(err) } });
          } else {
            const hasToolCalls = toolCalls.size > 0;
            // Anthropic's contract for a cut-off turn is "max_tokens". Reporting
            // "end_turn" presents a truncated answer — or an empty one, when a
            // thinking model spent the whole budget reasoning — as the model's
            // complete final word.
            const stopReason =
              ending ?? (truncated ? "max_tokens" : hasToolCalls ? "tool_use" : "end_turn");
            if (truncated) {
              log("[GeminiSSE] finishReason=MAX_TOKENS → stop_reason=max_tokens");
            }
            send("message_delta", {
              type: "message_delta",
              delta: { stop_reason: stopReason, stop_sequence: null },
              // input_tokens rides the delta so the client learns the real context
              // size — without it Claude Code keeps message_start's estimate and
              // auto-compaction never arms. See message-start-usage.ts.
              usage: {
                ...(inputTokens > 0 ? { input_tokens: inputTokens } : {}),
                output_tokens: outputTokens,
              },
            });
            send("message_stop", { type: "message_stop" });
          }
        } finally {
          teardown();
        }
      };

      const stall = new StallWatch(opts.stall, upstream);
      try {
        const reader = response.body!.getReader();
        upstream.reader = reader;
        let buffer = "";

        let bodyEnded = false;
        while (!bodyEnded) {
          const { done, value } = await reader.read();
          bodyEnded = done;
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";
          // The last line may have no line break.
          if (done) lines.push(buffer);

          for (const line of lines) {
            const dataStr = line.trim() ? sseDataPayload(line) : null;
            if (dataStr === null) continue;
            if (dataStr === "[DONE]") {
              await finalize("broken", CUT_MESSAGE);
              return;
            }

            try {
              const chunk = JSON.parse(dataStr);

              // CodeAssist wraps in {response: {...}}, standard Gemini doesn't
              const responseData = opts.unwrapResponse ? chunk.response || chunk : chunk;

              if (responseData.usageMetadata) {
                usage = responseData.usageMetadata;
              }

              const error = chunk.error ?? responseData.error;
              if (error) {
                await finalize("broken", describeInStreamError({ error }), error);
                return;
              }

              const blocked = responseData.promptFeedback;
              if (blocked?.blockReason) {
                await finalize(
                  "broken",
                  [
                    `The provider blocked the prompt: ${blocked.blockReason}.`,
                    blocked.blockReasonMessage,
                  ]
                    .filter(Boolean)
                    .join(" "),
                  { type: "invalid_request_error" }
                );
                return;
              }

              const candidate = responseData.candidates?.[0];
              if (candidate?.content?.parts) {
                for (const part of candidate.content.parts) {
                  lastActivity = Date.now();
                  // Any part, one with only a thoughtSignature or an image included.
                  stall.content();

                  // Handle thinking/reasoning text.
                  //
                  // `thought` is a BOOLEAN FLAG on the part — the reasoning text
                  // itself rides in `part.text`. Treating the flag as content
                  // emitted the literal `true` into a thinking_delta AND let the
                  // reasoning fall through to the visible-text branch below.
                  // (`thoughtText` is a non-standard variant kept for backends
                  // that send one.)
                  const isThoughtPart = part.thought === true;
                  const thinkingContent = isThoughtPart ? (part.text ?? "") : part.thoughtText;

                  if (thinkingContent) {
                    if (!thinkingStarted) {
                      thinkingIdx = curIdx++;
                      send("content_block_start", {
                        type: "content_block_start",
                        index: thinkingIdx,
                        content_block: { type: "thinking", thinking: "" },
                      });
                      thinkingStarted = true;
                    }
                    send("content_block_delta", {
                      type: "content_block_delta",
                      index: thinkingIdx,
                      delta: { type: "thinking_delta", thinking: thinkingContent },
                    });
                  }

                  // Handle regular text (a thought part's text was emitted above)
                  if (part.text && !isThoughtPart) {
                    // Close thinking block before text
                    if (thinkingStarted) {
                      send("content_block_stop", {
                        type: "content_block_stop",
                        index: thinkingIdx,
                      });
                      thinkingStarted = false;
                    }

                    let cleanedText = part.text;
                    if (opts.adapter) {
                      const res = opts.adapter.processTextContent(part.text, accumulatedText);
                      cleanedText = res.cleanedText || "";
                      // An adapter that consumes ALL the visible text yields a
                      // turn with no content block, which is indistinguishable
                      // downstream from "the model said nothing" — a blank answer
                      // that still reports success. Non-empty in, non-empty out.
                      if (!cleanedText) {
                        log(
                          `[gemini-sse] adapter emptied ${part.text.length} chars of visible text — passing the original through`
                        );
                        cleanedText = part.text;
                      }
                      accumulatedText += cleanedText;
                    } else {
                      accumulatedText += cleanedText;
                    }

                    if (cleanedText) {
                      if (!textStarted) {
                        textIdx = curIdx++;
                        send("content_block_start", {
                          type: "content_block_start",
                          index: textIdx,
                          content_block: { type: "text", text: "" },
                        });
                        textStarted = true;
                      }
                      send("content_block_delta", {
                        type: "content_block_delta",
                        index: textIdx,
                        delta: { type: "text_delta", text: cleanedText },
                      });
                    }
                  }

                  // Handle function calls
                  if (part.functionCall) {
                    if (thinkingStarted) {
                      send("content_block_stop", {
                        type: "content_block_stop",
                        index: thinkingIdx,
                      });
                      thinkingStarted = false;
                    }
                    if (textStarted) {
                      send("content_block_stop", { type: "content_block_stop", index: textIdx });
                      textStarted = false;
                    }

                    const toolIdx = toolCalls.size;
                    const toolId = `toolu_${Date.now()}_${toolIdx}`;
                    const blockIndex = curIdx++;
                    // Claude Code and the tool-count observer get the name the
                    // request declared. The adapter's history store gets the WIRE
                    // name: the next request renames this call again on the way
                    // out, and its functionResponse must carry that same name.
                    const toolName = opts.mapToolName
                      ? opts.mapToolName(part.functionCall.name)
                      : part.functionCall.name;
                    opts.onToolCallObserved?.(toolName);
                    const upstreamArgs = part.functionCall.args || {};
                    const args = JSON.stringify(
                      opts.mapToolArguments
                        ? opts.mapToolArguments(part.functionCall.name, upstreamArgs)
                        : upstreamArgs
                    );

                    const t = {
                      id: toolId,
                      name: toolName,
                      blockIndex,
                      started: true,
                      closed: false,
                    };
                    toolCalls.set(toolIdx, t);

                    // Store tool call info + thoughtSignature for future requests
                    if (opts.onToolCall) {
                      opts.onToolCall(
                        toolId,
                        part.functionCall.name,
                        part.thoughtSignature,
                        typeof part.functionCall.id === "string" ? part.functionCall.id : undefined
                      );
                    }

                    send("content_block_start", {
                      type: "content_block_start",
                      index: blockIndex,
                      content_block: { type: "tool_use", id: toolId, name: toolName },
                    });
                    send("content_block_delta", {
                      type: "content_block_delta",
                      index: blockIndex,
                      delta: { type: "input_json_delta", partial_json: args },
                    });
                    send("content_block_stop", { type: "content_block_stop", index: blockIndex });
                    t.closed = true;
                  }
                }
              }

              // Check for finish reason. MAX_TOKENS must stay distinguishable from
              // STOP all the way into finalize() — collapsing both into "done"
              // reported a cut-off turn as a completed one.
              if (candidate?.finishReason) {
                if (candidate.finishReason === "STOP" || candidate.finishReason === "MAX_TOKENS") {
                  truncated = candidate.finishReason === "MAX_TOKENS";
                  await finalize("done");
                  return;
                }
                await finalize(
                  "broken",
                  [
                    `The provider stopped the answer: ${candidate.finishReason}.`,
                    candidate.finishMessage,
                  ]
                    .filter(Boolean)
                    .join(" "),
                  {
                    type: REFUSAL_REASONS.has(candidate.finishReason)
                      ? "invalid_request_error"
                      : "api_error",
                  }
                );
                return;
              }
            } catch (e) {
              log(`[GeminiSSE] Parse error: ${e}`);
            }
          }
        }

        await finalize("broken", stall.message ?? CUT_MESSAGE);
      } catch (e) {
        await finalize("broken", `The provider's stream broke before it finished its answer: ${e}`);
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
  };
  const stream = new ReadableStream(cancelEndsUpstreamWork(upstream, source));

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

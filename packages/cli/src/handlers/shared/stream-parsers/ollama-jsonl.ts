/**
 * Ollama JSONL → Claude SSE stream parser.
 *
 * Ollama sends line-by-line JSON (NOT SSE):
 *   {"message": {"thinking": "hm"}, "done": false}
 *   {"message": {"content": "hello"}, "done": false}
 *   {"message": {"tool_calls": [{"function": {"name": "f", "arguments": {}}}]}, "done": false}
 *   {"done": true, "done_reason": "stop", "prompt_eval_count": N, "eval_count": M}
 *
 * A call is whole on its line, so a call whose line was cut is never sent on.
 *
 * Converts to Claude SSE (message_start, content_block_start/delta/stop, message_stop).
 */

import type { Context } from "hono";
import { log } from "../../../logger.js";
import { redactForClient } from "../../../redact.js";
import { brokenEnding, streamErrorType } from "./broken-ending.js";
import { messageStartUsage } from "./message-start-usage.js";
import { describeInStreamError } from "./openai-sse.js";
import { StallWatch, type StreamStall, isFilled } from "./stream-stall.js";
import {
  type ParserSource,
  type UpstreamReaderSlot,
  cancelEndsUpstreamWork,
} from "./upstream-cancel.js";

const CUT_MESSAGE = "The provider closed the stream before it finished its answer.";

const isObject = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseLine(line: string): Record<string, any> | null {
  try {
    const chunk = JSON.parse(line);
    if (isObject(chunk)) return chunk;
  } catch {}
  log(`[OllamaJSONL] Skipped a line that is not a JSON object (${line.length} characters)`);
  return null;
}

export function createOllamaJsonlStream(
  _c: Context,
  response: Response,
  opts: {
    modelName: string;
    onTokenUpdate?: (input: number, output: number) => void;
    /** Called once per `tool_use` block, for the token tracker's tool count. */
    onToolCallObserved?: (name: string) => void;
    /**
     * The stream broke before the provider finished it: the error type, or
     * `stream_cut` when it only stopped, and the message. Called before
     * `onTokenUpdate`, which completes the turn's record.
     */
    onApiError?: (code: string, message: string) => void;
    /** Last request's context size — seeds message_start.usage (see message-start-usage.ts) */
    priorInputTokens?: number;
    /** The limit on a stream without content; absent is no limit. */
    stall?: StreamStall;
  }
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
      let openBlock: { kind: "text" | "thinking"; index: number } | null = null;
      let nextIndex = 0;
      /**
       * The client got text the user can see, or a finished text block: Claude Code stops an
       * interactive session on an error after one, white space included.
       */
      let visibleText = false;
      let toolCallCount = 0;
      /** `done_reason` was `length`: the turn was cut off, not completed. */
      let truncated = false;
      let promptTokens = 0;
      let completionTokens = 0;
      let lastActivity = Date.now();

      // Send initial message_start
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

      // Keepalive ping
      pingInterval = setInterval(() => {
        if (!isClosed && Date.now() - lastActivity > 1000) {
          send("ping", { type: "ping" });
        }
      }, 1000);

      // `isClosed` used to double as the re-entry guard, which made a throw
      // part-way through finalize() worse than a leak: isClosed was still false,
      // so the catch at the bottom re-ran the WHOLE body and emitted a second
      // message_delta / message_stop. A dedicated `finalized` flag separates
      // "already emitted the terminal events" from "controller is shut", and
      // teardown runs from a `finally` so the ping interval always clears.
      let finalized = false;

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

      const closeBlock = () => {
        if (!openBlock) return;
        if (openBlock.kind === "text") visibleText = true;
        send("content_block_stop", { type: "content_block_stop", index: openBlock.index });
        openBlock = null;
      };

      const append = (kind: "text" | "thinking", content: string) => {
        if (openBlock?.kind !== kind) {
          closeBlock();
          openBlock = { kind, index: nextIndex++ };
          send("content_block_start", {
            type: "content_block_start",
            index: openBlock.index,
            content_block: { type: kind, [kind]: "" },
          });
        }
        if (kind === "text" && content.trim()) visibleText = true;
        send("content_block_delta", {
          type: "content_block_delta",
          index: openBlock.index,
          delta: { type: `${kind}_delta`, [kind]: content },
        });
      };

      const sendToolCall = (call: any) => {
        const name = call?.function?.name;
        const args = call?.function?.arguments ?? {};
        if (typeof name !== "string" || !name || !isObject(args)) {
          log("[OllamaJSONL] Skipped a tool call with no name or with unreadable arguments");
          return;
        }
        closeBlock();
        const index = nextIndex++;
        // The wire gives a call no id that is unique in the conversation.
        const id = `toolu_${Date.now()}_${Math.random().toString(36).slice(2)}_${toolCallCount++}`;
        opts.onToolCallObserved?.(name);
        send("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id, name },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(args) },
        });
        send("content_block_stop", { type: "content_block_stop", index });
      };

      /**
       * `reason` is "done" only when the provider said that the answer is finished.
       * `error` is the provider's error; a cut stream has none.
       */
      const finalize = (reason: "done" | "broken", err = "", error?: unknown) => {
        stall.stop();
        if (finalized) {
          teardown();
          return;
        }
        finalized = true;

        // The client cancelled: the read ended because claudish cancelled the
        // upstream reader, not because Ollama finished. Usage arrives only on the
        // `done` chunk, which finalizes before any cancel can, so nothing is
        // recorded here: no zero-token update over the real context figure.
        if (cancelled) {
          try {
            log(
              `[OllamaJSONL] Client cancelled the stream for ${opts.modelName} (loop ended: ${reason})`
            );
          } finally {
            teardown();
          }
          return;
        }

        const errorType = error ? streamErrorType(error) : null;
        const ending =
          reason === "broken"
            ? brokenEnding({ errorType, completeToolCall: toolCallCount > 0, visibleText })
            : null;

        try {
          // Claude Code retries an error only while no block is finished.
          if (ending !== "retryable-error") closeBlock();
          // It shows a terminal error only after a finished block.
          if (ending === "terminal-error" && nextIndex === 0) {
            send("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            });
            send("content_block_stop", { type: "content_block_stop", index: 0 });
          }

          if (ending === "terminal-error" || ending === "retryable-error") {
            const type =
              ending === "terminal-error" ? "invalid_request_error" : (errorType ?? "api_error");
            send("error", { type: "error", error: { type, message: redactForClient(err) } });
          } else {
            const stopReason =
              ending ?? (truncated ? "max_tokens" : toolCallCount > 0 ? "tool_use" : "end_turn");
            send("message_delta", {
              type: "message_delta",
              delta: { stop_reason: stopReason, stop_sequence: null },
              // Ollama reports the FULL context each turn in prompt_eval_count;
              // forwarding it lets Claude Code arm auto-compaction instead of
              // holding message_start's estimate. See message-start-usage.ts.
              usage: {
                ...(promptTokens > 0 ? { input_tokens: promptTokens } : {}),
                output_tokens: completionTokens,
              },
            });
            send("message_stop", { type: "message_stop" });
          }

          if (ending) {
            log(`[OllamaJSONL] Stream error (${errorType ?? "stream_cut"}), ending ${ending}`);
            try {
              opts.onApiError?.(errorType ?? "stream_cut", err);
            } catch (e) {
              log(`[OllamaJSONL] onApiError threw: ${e}`);
            }
          }

          if (opts.onTokenUpdate) {
            opts.onTokenUpdate(promptTokens, completionTokens);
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
            const chunk = line.trim() ? parseLine(line) : null;
            if (!chunk) continue;

            if (chunk.error) {
              finalize("broken", describeInStreamError(chunk), chunk.error);
              // The provider may hold the body open after its error.
              reader.cancel().catch(() => {});
              return;
            }

            const { thinking, content, tool_calls: toolCalls, images } = chunk.message ?? {};
            if (thinking || content || toolCalls) lastActivity = Date.now();
            if ([thinking, content, toolCalls, images].some(isFilled)) stall.content();
            if (thinking && typeof thinking === "string") append("thinking", thinking);
            if (content && typeof content === "string") append("text", content);
            for (const call of Array.isArray(toolCalls) ? toolCalls : []) sendToolCall(call);

            if (chunk.done) {
              if (chunk.prompt_eval_count) promptTokens = chunk.prompt_eval_count;
              if (chunk.eval_count) completionTokens = chunk.eval_count;
              truncated = chunk.done_reason === "length";
              log(`[OllamaJSONL] Done: prompt=${promptTokens}, completion=${completionTokens}`);
              finalize("done");
              return;
            }
          }
        }

        finalize("broken", stall.message ?? CUT_MESSAGE);
      } catch (error) {
        finalize("broken", `The provider's stream broke before it finished its answer: ${error}`);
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

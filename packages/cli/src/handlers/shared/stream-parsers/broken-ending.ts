/**
 * How a Claude message ends when the provider's stream broke before the provider
 * finished it: an error inside the stream, a dropped socket, a body that just stops.
 *
 * Claude Code reads the ending, not the cause, so the ending is chosen by what the
 * client already holds:
 *
 * | State, first match wins | Ending |
 * |---|---|
 * | a terminal error, no complete tool call | a finished block, then `invalid_request_error` |
 * | a complete tool call | `tool_use` |
 * | visible text | `max_tokens`: the client keeps the text and continues |
 * | nothing visible | a retryable SSE error: the client asks again |
 *
 * A tool block that is still open is never closed by any of them. Claude Code runs a
 * closed block, truncated JSON included, and drops an open one.
 */

/** The error types a client may get from inside a stream. */
export type StreamErrorType =
  | "api_error"
  | "overloaded_error"
  | "rate_limit_error"
  | "invalid_request_error"
  | "permission_error";

/**
 * Error codes the same request meets again on every attempt. They are named
 * because their messages can read like a transient fault ("please retry after
 * adding credits"), and a provider can put a retryable type beside them.
 */
export const TERMINAL_ERROR_CODES: ReadonlySet<string> = new Set([
  "context_length_exceeded",
  "invalid_prompt",
  "invalid_request_error",
  "cyber_policy",
  "content_policy_violation",
  "insufficient_quota",
  "credit_balance_exhausted",
  "billing_hard_limit_reached",
  "usage_not_included",
  "model_not_found",
]);

/** Error `type` values that are terminal unless the code says otherwise. */
export const TERMINAL_ERROR_TYPES: ReadonlySet<string> = new Set([
  "invalid_request_error",
  "invalid_request",
  "authentication_error",
  "permission_error",
]);

/** A rejected login, an unpaid account and a missing model, as a status or a type. */
const TERMINAL_STATUSES = new Set([
  "401",
  "402",
  "404",
  "authentication_error",
  "billing_error",
  "not_found_error",
]);

/**
 * Provider spellings of those types. Anything else is an `api_error`, which the client
 * retries. A terminal error is an `invalid_request_error`, a rejected login too: the
 * type decides the status of a non-streamed answer, and a fault inside a stream must
 * not become a 401.
 */
const ERROR_TYPES = new Map<string, StreamErrorType>([
  ["api_error", "api_error"],
  ["overloaded_error", "overloaded_error"],
  ["503", "overloaded_error"],
  ["529", "overloaded_error"],
  ["rate_limit_error", "rate_limit_error"],
  ["429", "rate_limit_error"],
  ["invalid_request", "invalid_request_error"],
  ["400", "invalid_request_error"],
  ["permission_error", "permission_error"],
  ["403", "permission_error"],
]);

/** Refusals by a content policy, in the names providers give them. */
const POLICY_REFUSAL = /policy|content_filter|data_inspection|moderation/i;

/** The type of an error object a provider sent inside a stream. */
export function streamErrorType(error: unknown): StreamErrorType {
  if (!error || typeof error !== "object") return "api_error";
  const { type, code } = error as { type?: unknown; code?: unknown };
  const labels = [type, code]
    .filter((label) => typeof label === "string" || typeof label === "number")
    .map(String);
  const terminal = (label: string) =>
    POLICY_REFUSAL.test(label) || TERMINAL_ERROR_CODES.has(label) || TERMINAL_STATUSES.has(label);
  if (labels.some(terminal)) return "invalid_request_error";
  for (const label of labels) {
    const known = ERROR_TYPES.get(label);
    if (known) return known;
  }
  return "api_error";
}

export type BrokenEnding = "terminal-error" | "tool_use" | "max_tokens" | "retryable-error";

export function brokenEnding(state: {
  /** The provider's error, or null when the stream was cut without one. */
  errorType: StreamErrorType | null;
  /** A tool block was closed by the provider: its arguments are whole. */
  completeToolCall: boolean;
  /** Text the user can see. Thinking is not. */
  visibleText: boolean;
}): BrokenEnding {
  const terminal =
    state.errorType === "invalid_request_error" || state.errorType === "permission_error";
  if (terminal && !state.completeToolCall) return "terminal-error";
  if (state.completeToolCall) return "tool_use";
  return state.visibleText ? "max_tokens" : "retryable-error";
}

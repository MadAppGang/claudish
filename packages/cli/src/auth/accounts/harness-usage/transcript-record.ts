/**
 * One line of a Claude Code transcript (`<configDir>/projects/**\/*.jsonl`) as
 * the usage of one API response. **Pure**: no I/O, no clock.
 *
 * It reads exactly ten fields of an assistant record: `type`, `requestId`,
 * `timestamp`, `sessionId`, `isSidechain` (read past, never kept), `message.model`,
 * `message.id` (read past, never kept), and the four counts of `message.usage`.
 * Nothing else of the line reaches the result: no content, no path, no cwd.
 * Claude Code writes one response as several records with the same
 * `requestId`; the feeder keeps the one with the most output tokens.
 */

import type { TokenCounts } from "../allowance/types.js";
import { MODEL_PATTERN, REQUEST_ID_PATTERN, SESSION_PATTERN } from "../ledger/ledger-row.js";

/** A line longer than this, in bytes, is skipped and counted, never parsed. */
export const HARNESS_LINE_MAX = 65_536;

export type TranscriptUsage = {
  requestId: string;
  at: number;
  sessionId: string | null;
  model: string;
  tokens: TokenCounts;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

const encoder = new TextEncoder();

/** Is `line` over {@link HARNESS_LINE_MAX} bytes? Counted only when its length leaves a doubt. */
export function overLineMax(line: string): boolean {
  if (line.length > HARNESS_LINE_MAX) return true;
  // A UTF-16 unit is at most 3 UTF-8 bytes.
  if (line.length * 3 <= HARNESS_LINE_MAX) return false;
  return encoder.encode(line).length > HARNESS_LINE_MAX;
}

/**
 * The usage of one assistant record, or null: another record type, a line that
 * is not JSON or is over {@link HARNESS_LINE_MAX} bytes, a missing or invalid
 * `requestId` or `timestamp`, or all four counts at zero. A model outside the
 * model-id pattern is `"other"`.
 */
export function transcriptUsageOf(line: string): TranscriptUsage | null {
  if (overLineMax(line)) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.type !== "assistant") return null;
  const requestId = value.requestId;
  if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId)) return null;
  if (typeof value.timestamp !== "string") return null;
  const at = Date.parse(value.timestamp);
  if (!Number.isFinite(at) || at < 0) return null;
  const message = isRecord(value.message) ? value.message : {};
  const usage = isRecord(message.usage) ? message.usage : {};
  const cacheWrite = countOf(usage.cache_creation_input_tokens);
  const split = isRecord(usage.cache_creation) ? usage.cache_creation : {};
  const cacheWrite1h = Math.min(cacheWrite, countOf(split.ephemeral_1h_input_tokens));
  const tokens: TokenCounts = {
    input: countOf(usage.input_tokens),
    cacheRead: countOf(usage.cache_read_input_tokens),
    cacheWrite,
    // Written only when non-zero: a row without it is the one an older reader parses.
    ...(cacheWrite1h > 0 ? { cacheWrite1h } : {}),
    output: countOf(usage.output_tokens),
  };
  if (tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output === 0) return null;
  const model =
    typeof message.model === "string" && MODEL_PATTERN.test(message.model)
      ? message.model
      : "other";
  return {
    requestId,
    at,
    sessionId:
      typeof value.sessionId === "string" && SESSION_PATTERN.test(value.sessionId)
        ? value.sessionId
        : null,
    model,
    tokens,
  };
}

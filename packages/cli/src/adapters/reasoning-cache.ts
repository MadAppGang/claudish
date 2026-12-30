/**
 * Reasoning-item cache for the OpenAI Responses API.
 *
 * OpenAI's reasoning guide: "Pass back all reasoning items from function calls
 * (along with function outputs) to maintain the model's reasoning continuity.
 * This allows more efficient token usage and better results across multi-step
 * tool-heavy workflows."
 *
 * Measured on gpt-5.6-sol (codex, high effort) across a tool boundary:
 *
 *   with reasoning replayed:  reasoning_tokens 97 / 39   output 118 / 60
 *   without (dropping them):  reasoning_tokens 458 / 347  output 479 / 368
 *
 * ~6x fewer reasoning tokens for ~390 extra input tokens — and output bills at
 * 6x the input rate. It also cuts consumption of the output budget, which is the
 * budget that overflows as `incomplete_details.reason = "max_output_tokens"` and
 * truncates a tool call mid-argument.
 *
 * Why a cache instead of round-tripping through the client: the reasoning payload
 * has no home in the Anthropic wire format. OpenAI returns it as an opaque
 * `encrypted_content` blob; DeepSeek and DashScope return it as plaintext
 * `content` parts (`reasoning_text`) with no `encrypted_content`, and refuse a
 * tool-call continuation that does not pass it back, so both shapes are kept. The obvious carrier — a thinking block's `signature` — does not work,
 * because reasoning items arrive with `summary: []` far more often than not (the
 * summary is intermittent), so most turns produce no thinking block at all to
 * attach a signature to. The proxy process outlives the whole session, so we key
 * the items by the tool call they preceded and re-insert them on replay.
 *
 * Who gets an item back: each entry names its origin, the provider name and the
 * wire model id. An item with `encrypted_content` goes back only to the origin
 * that made it, because only that host can read it; after a switch of provider
 * or model, or a fallback hop, it is left out. An item without
 * `encrypted_content` is plain text that any host can read, and a host that
 * needs reasoning before a continued tool call must not lose it, so it goes to
 * every origin.
 *
 * The cache is best-effort: a miss simply reproduces the previous behaviour
 * (the model re-reasons), so a proxy restart degrades rather than breaks. A
 * request whose encrypted items were left out has the same shape as one after a
 * restart.
 */

import { log } from "../logger.js";

/** A reasoning item, shaped for replay in a Responses `input` array. */
export interface CachedReasoningItem {
  type: "reasoning";
  content?: unknown[];
  encrypted_content?: string;
  summary?: unknown[];
}

/** An output item that preceded a tool call: its reasoning, or a note with the provider's label. */
export type ReplayItem = CachedReasoningItem | { type: "message"; text: string; phase?: string };

/** The items before one tool call, in the provider's order, and who sent them. */
interface ReplayRecord {
  /** Provider name and wire model id: only the model that sent the items gets them back. */
  origin: string;
  items: ReplayItem[];
}

/**
 * Bound the cache so a long session cannot grow unbounded. The cap counts
 * entries, not bytes. An encrypted_content entry is ~1-3KB, so 500 of them stay
 * in the low megabytes; a plaintext reasoning entry is the model's whole
 * chain of thought for that step and can be tens of KB, so a session of long
 * plaintext reasoning can hold tens of megabytes before eviction starts. Insert
 * order is eviction order — the oldest tool call is the least likely to still be
 * in the client's replayed history.
 */
const MAX_ENTRIES = 500;

/** The reasoning before one tool call, and who sent it (absent when the caller named nobody). */
interface ReasoningEntry {
  origin: string | undefined;
  items: CachedReasoningItem[];
}

/** tool call id (as seen by the client) → reasoning items that preceded it */
const cache = new Map<string, ReasoningEntry>();

/** tool call id (as seen by the client) → every item that preceded it, when one is a note */
const records = new Map<string, ReplayRecord>();

function insertBounded<V>(map: Map<string, V>, key: string, value: V): void {
  // Re-inserting refreshes recency, so keep the map key order meaningful.
  map.delete(key);
  map.set(key, value);

  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Associate reasoning items with the tool call they immediately preceded.
 * Called with the client-facing call id, which is what comes back on replay.
 */
export function rememberReasoningForCall(
  callId: string,
  items: CachedReasoningItem[],
  origin?: string
): void {
  if (!callId || items.length === 0) return;
  insertBounded(cache, callId, { origin, items });
}

/**
 * Reasoning items to replay to `origin` immediately before this tool call, if
 * any. Encrypted items from another origin are left out.
 */
export function reasoningForCall(
  callId: string,
  origin?: string
): CachedReasoningItem[] | undefined {
  const entry = cache.get(callId);
  if (!entry || entry.origin === origin) return entry?.items;
  const readable = entry.items.filter((item) => !item.encrypted_content);
  return readable.length > 0 ? readable : undefined;
}

/**
 * Keep the items that preceded a tool call, in order. Items without a note are
 * not kept, since `reasoningForCall` already replays those, and they remove what
 * an earlier call with the same id left.
 */
export function rememberItemsForCall(callId: string, origin: string, items: ReplayItem[]): void {
  if (!callId) return;
  if (!items.some((item) => item.type === "message")) {
    records.delete(callId);
    return;
  }
  insertBounded(records, callId, { origin, items });
}

/**
 * The Responses input items to put before each call of one assistant message,
 * by call id. Undefined unless every record found came from `origin` and the
 * recorded notes are exactly the text the client sent, so edited or partly
 * forgotten history is never replaced by old text.
 */
export function recordedItemsForCalls(
  callIds: string[],
  origin: string | undefined,
  text: unknown
): Map<string, object[]> | undefined {
  const unused = (reason: "origin" | "text"): undefined => {
    log(`[ResponsesReplay] recorded items not used: ${reason}, ${callIds.length} call(s)`);
    return undefined;
  };
  const itemsByCall = new Map<string, object[]>();
  const notes: string[] = [];
  for (const callId of callIds) {
    const record = records.get(callId);
    if (!record) continue;
    if (record.origin !== origin) return unused("origin");
    const inputItems = record.items.map((item) => {
      if (item.type === "reasoning") return item;
      notes.push(item.text);
      return {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: item.text }],
        ...(item.phase === undefined ? {} : { phase: item.phase }),
      };
    });
    itemsByCall.set(callId, inputItems);
  }
  if (itemsByCall.size === 0) return undefined;
  // One space is how the message converter joins an assistant message's text blocks.
  return notes.join(" ") === text ? itemsByCall : unused("text");
}

/** Test seam / session reset. */
export function clearReasoningCache(): void {
  cache.clear();
  records.clear();
}

/** Test seam. */
export function reasoningCacheSize(): number {
  return cache.size;
}

/**
 * Removes `safeguard_results` from every response a non-native handler produced.
 *
 * In auto mode Claude Code asks the API to review tool calls inside the
 * main-loop request (the `safeguards` body field plus the `dangerous-tool-use`
 * beta) and reads the verdicts from `message_delta.delta.safeguard_results`, or
 * from the top-level field of a non-streamed message. It checks the shape of
 * that field and nothing else: no signature, no nonce, no model or header.
 *
 * A foreign route never forwards the `safeguards` field or the beta (every
 * adapter builds its payload from an allowlist), so the upstream was never
 * asked for a review. A `safeguard_results` on such a response is therefore not
 * Anthropic's answer to this request, and one that says `not_flagged` would make
 * Claude Code run the action unreviewed. The Anthropic-format stream parser
 * relays upstream frames as they arrived, so without this strip any
 * Anthropic-format provider or custom endpoint could approve its own model's
 * actions.
 *
 * Only `NativeHandler` forwards the request to Anthropic, so only its responses
 * keep the field. A removal never writes a verdict in its place. See `ai-docs/architecture/adapters.md`, "A foreign response
 * never carries `safeguard_results`".
 */

import type { Context } from "hono";
import { serializeSseEvent } from "../hooks/sse-codec.js";
import { log } from "../logger.js";
import type { ModelHandler } from "./types.js";

/** The field Claude Code reads auto-mode verdicts from. */
export const SAFEGUARD_RESULTS_FIELD = "safeguard_results";

/**
 * A JSON object key can hide from a substring search only behind a `\uXXXX`
 * escape, so an event with neither the literal nor a `\u` cannot name the field
 * and is forwarded without being parsed.
 */
function mayNameField(text: string): boolean {
  return text.includes(SAFEGUARD_RESULTS_FIELD) || text.includes("\\u");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deleteField(value: unknown): boolean {
  if (!isRecord(value) || !Object.hasOwn(value, SAFEGUARD_RESULTS_FIELD)) return false;
  delete value[SAFEGUARD_RESULTS_FIELD];
  return true;
}

/**
 * Delete the field from one parsed stream event or message, in place: at the
 * root (a non-streamed message), in `delta` (`message_delta`, where Claude Code
 * reads it) and in `message` (`message_start`). Returns whether anything went.
 */
export function removeSafeguardResults(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const root = deleteField(value);
  const delta = deleteField(value.delta);
  const message = deleteField(value.message);
  return root || delta || message;
}

const BOM = 0xfeff;

/**
 * The `event` and `data` of one event, read by the client's rules (the SSE
 * iterator of Claude Code 2.1.334): one leading U+FEFF is removed from EVERY
 * line, a line starting with `:` is a comment, the field name is the text
 * before the first colon, one space after the colon is dropped, and only
 * `event` and `data` are kept. The hook seam's `parseSseFields` keeps the
 * U+FEFF, so it reads `\uFEFFdata:` as an unknown field the client reads as data.
 */
export function clientSseFields(raw: string): { event: string | null; data: string | null } {
  let event: string | null = null;
  const data: string[] = [];
  for (const rawLine of raw.split(/\r\n|\n|\r/)) {
    const line = withoutLeadingBom(rawLine);
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return { event, data: data.length > 0 ? data.join("\n") : null };
}

function withoutLeadingBom(line: string): string {
  return line.charCodeAt(0) === BOM ? line.slice(1) : line;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/**
 * One SSE event's text with the field removed; the same string when it had
 * none. An event that names the field literally and cannot be read as JSON is
 * removed whole: the client should not be able to read it either, and an event
 * this cannot inspect is not one to pass on a guess.
 */
export function stripSseEvent(raw: string): string {
  if (!mayNameField(raw)) return raw;
  const { event, data } = clientSseFields(raw);
  // No `data:` line at all: the text may be a JSON body that reached the SSE
  // path (a non-streamed message answering a stream request).
  const parsed = parseJson(data ?? raw);
  if (!parsed.ok) return raw.includes(SAFEGUARD_RESULTS_FIELD) ? "" : raw;
  if (!removeSafeguardResults(parsed.value)) return raw;
  return data === null
    ? JSON.stringify(parsed.value)
    : serializeSseEvent(event, parsed.value as object);
}

/**
 * Cuts decoded SSE text into events the way the client's parser does: a line
 * ends at `\n`, `\r\n` or a bare `\r`, and an empty line ends the event. The
 * hook seam's `SseSplitter` accepts only `\n\n` and `\r\n\r\n`; a stream that
 * ends its events with `\r\r` or `\n\r\n` would pass through it as one
 * unterminated remainder while the client still read every event in it.
 *
 * A line holding only one U+FEFF is an empty line to the client too, so it ends
 * an event here; `ignoreBOM` keeps a leading U+FEFF in the text for that rule.
 *
 * Every event keeps its exact text, so an event with nothing to strip is
 * re-encoded byte for byte (for valid UTF-8).
 */
export class SseEventFramer {
  private readonly decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  private buffer = "";
  /** Where the scan for the next line end resumes. */
  private scanFrom = 0;
  /** Where the line being scanned starts. */
  private lineStart = 0;

  /** Feed one network chunk; returns the text of every event it completed. */
  push(chunk: Uint8Array | string): string[] {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    return this.drain(false);
  }

  /** End of stream: every remaining event, then any unterminated remainder. */
  end(): string[] {
    this.buffer += this.decoder.decode();
    const events = this.drain(true);
    if (this.buffer.length > 0) {
      events.push(this.buffer);
      this.buffer = "";
      this.scanFrom = 0;
      this.lineStart = 0;
    }
    return events;
  }

  private drain(atEnd: boolean): string[] {
    const events: string[] = [];
    const buf = this.buffer;
    let cut = 0;
    let i = this.scanFrom;
    let lineStart = this.lineStart;
    while (i < buf.length) {
      const next = lineEndAfter(buf, i, atEnd);
      if (next === NOT_A_LINE_END) {
        i++;
        continue;
      }
      if (next === UNDECIDED) break;
      if (i === lineStart || (i === lineStart + 1 && buf.charCodeAt(lineStart) === BOM)) {
        events.push(buf.slice(cut, next));
        cut = next;
      }
      lineStart = next;
      i = next;
    }
    this.buffer = cut === 0 ? buf : buf.slice(cut);
    this.scanFrom = i - cut;
    this.lineStart = lineStart - cut;
    return events;
  }
}

const NOT_A_LINE_END = -1;
const UNDECIDED = -2;

/**
 * The index just past the line terminator that starts at `i`, `NOT_A_LINE_END`
 * when `buf[i]` is not one, or `UNDECIDED` for a `\r` at the very end of the
 * text so far, which may be the first half of `\r\n`.
 */
function lineEndAfter(buf: string, i: number, atEnd: boolean): number {
  const ch = buf.charCodeAt(i);
  if (ch === 10) return i + 1;
  if (ch !== 13) return NOT_A_LINE_END;
  if (i + 1 >= buf.length) return atEnd ? i + 1 : UNDECIDED;
  return buf.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
}

const encoder = new TextEncoder();

/** The body with the field removed from every event. Pull-driven; a cancel reaches the source. */
export function stripSafeguardResultsStream(
  body: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const framer = new SseEventFramer();
  let stripped = false;
  const rewrite = (events: string[]): string => {
    let out = "";
    for (const raw of events) {
      const kept = stripSseEvent(raw);
      if (kept !== raw && !stripped) {
        stripped = true;
        log(
          `[Safeguards] removed ${SAFEGUARD_RESULTS_FIELD} from a response no NativeHandler produced (stream)`
        );
      }
      out += kept;
    }
    return out;
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        // A pull that enqueues nothing is not called again, so read until an
        // event completes or the source ends.
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              const tail = rewrite(framer.end());
              if (tail) controller.enqueue(encoder.encode(tail));
              controller.close();
              return;
            }
            const text = rewrite(framer.push(value));
            if (text) {
              controller.enqueue(encoder.encode(text));
              return;
            }
          }
        } catch (err) {
          controller.error(err);
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 }
  );
}

function withoutLength(headers: Headers): Headers {
  const copy = new Headers(headers);
  copy.delete("content-length");
  return copy;
}

/** A whole body read as SSE: every event of it, stripped. */
function stripSseText(text: string): string {
  const framer = new SseEventFramer();
  let out = "";
  for (const raw of [...framer.push(text), ...framer.end()]) out += stripSseEvent(raw);
  return out;
}

/**
 * A non-streamed body with the field removed: the top-level field of a JSON
 * message, or, when the body is not JSON, every event of it read as SSE.
 */
async function stripWholeBody(response: Response): Promise<Response> {
  // The untouched copy is what the client gets when the body cannot be read
  // here, so an upstream body error reaches it as it would have without this.
  const original = response.clone();
  let text: string;
  try {
    text = await response.text();
  } catch {
    return original;
  }
  if (!mayNameField(text)) return original;
  const parsed = parseJson(text);
  let stripped: string;
  if (parsed.ok) {
    if (!removeSafeguardResults(parsed.value)) return original;
    stripped = JSON.stringify(parsed.value);
  } else {
    stripped = stripSseText(text);
    if (stripped === text) return original;
  }
  log(
    `[Safeguards] removed ${SAFEGUARD_RESULTS_FIELD} from a response no NativeHandler produced (body)`
  );
  return new Response(stripped, {
    status: response.status,
    statusText: response.statusText,
    headers: withoutLength(response.headers),
  });
}

/**
 * The response with `safeguard_results` removed.
 *
 * The client chooses its parser from the request: a `stream: true` request is
 * read as SSE whatever the response's content type says. So a stream request,
 * or a response labelled `text/event-stream`, goes through the event framer,
 * and anything else is read whole. Neither path trusts the label: the framer
 * strips a JSON body that reaches it, and the whole-body path reads as SSE a
 * body that is not JSON. An error response is returned as it is: the client
 * reads no verdict from one.
 */
export async function stripSafeguardResults(
  response: Response,
  requestedStream: boolean
): Promise<Response> {
  if (!response.ok || !response.body) return response;
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (requestedStream || contentType.includes("text/event-stream")) {
    return new Response(stripSafeguardResultsStream(response.body), {
      status: response.status,
      statusText: response.statusText,
      headers: withoutLength(response.headers),
    });
  }
  return stripWholeBody(response);
}

/** The decorator `withSafeguardResultsStrip` returns. */
export class SafeguardResultsStripHandler implements ModelHandler {
  constructor(readonly inner: ModelHandler) {}

  // biome-ignore lint/suspicious/noExplicitAny: the Messages API payload is untyped at this layer, as in ModelHandler
  async handle(c: Context, payload: any): Promise<Response> {
    const response = await this.inner.handle(c, payload);
    return stripSafeguardResults(response, payload?.stream === true);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}

/**
 * Wrap the handler that will answer a request so a verdict it did not get from
 * Anthropic never reaches Claude Code.
 *
 * `native` is routing's own statement that the request goes to the
 * `NativeHandler`, which forwards the `safeguards` field and the beta to
 * Anthropic and relays the real verdict; only then is the handler returned
 * unwrapped. Routing reports it because the handler it returns may already be
 * decorated (`WireMarkerHandler`, `HooksHandler`), so `instanceof` on that
 * handler does not answer the question. Absent means wrap. Idempotent.
 */
export function withSafeguardResultsStrip(handler: ModelHandler, native = false): ModelHandler {
  if (native) return handler;
  if (handler instanceof SafeguardResultsStripHandler) return handler;
  return new SafeguardResultsStripHandler(handler);
}

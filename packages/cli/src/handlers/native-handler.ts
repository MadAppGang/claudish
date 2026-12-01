import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { shellWord } from "../auth/accounts/account-label.js";
import { type FollowTrigger, getFollowTrigger } from "../auth/accounts/claude-follow-trigger.js";
import type { AccountsError } from "../auth/accounts/types.js";
import { isUnifiedQuotaRejection } from "../auth/accounts/usage/anthropic.js";
import { credentials } from "../auth/credentials/authority.js";
import { extractSessionId } from "../hooks/harness.js";
import { requestHooksOf } from "../hooks/request-stage.js";
import { log, maskCredential } from "../logger.js";
import { redactForClient } from "../redact.js";
import { resolveUpstreamUrl } from "../test-upstream.js";
import { ANTHROPIC_API_ORIGIN } from "./advisor-claude-route.js";
import { ADVISOR_SWAPPED_CONTEXT_KEY } from "./advisor-decorator.js";
import {
  loadAdvisorSwapConfig,
  logAdvisorEvent,
  stripAdvisorBeta,
} from "./native-handler-advisor.js";
import { statusToErrorType, wrapAnthropicError } from "./shared/anthropic-error.js";
import {
  type ForwardRequest,
  type NativeSigning,
  buildForwardRequest,
  inboundAuthHeaders,
  nativeSigningOf,
} from "./shared/anthropic-forward.js";
import { authVerdictHeaders } from "./shared/auth-failure.js";
import { signingSecretsOf } from "./shared/call-context.js";
import {
  type AnthropicUsage,
  type ClaudeApiMeter,
  type ClaudeApiTurn,
  mergeSseUsage,
} from "./shared/claude-api-usage.js";
import {
  type NativeAccountUse,
  bindInboundBearer,
  followClaudeCodeLogin,
  followWindowRetry,
  nativeCapacityError,
  reportNativeResponse,
  retryNativeAccount,
  selectNativeAccount,
} from "./shared/native-account-swap.js";
import { NativeLedger } from "./shared/native-ledger.js";
import {
  type UpstreamReaderSlot,
  cancelEndsUpstreamWork,
} from "./shared/stream-parsers/upstream-cancel.js";
import { stripUnsignedThinkingBlocks } from "./shared/thinking-signature.js";
import type { ModelHandler } from "./types.js";

/** One SSE line split into its field name and value (one leading space dropped), per the SSE spec. */
function sseField(line: string): { name: string; value: string } {
  const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
  const colon = bare.indexOf(":");
  if (colon < 0) return { name: bare, value: "" };
  const value = bare.slice(colon + 1);
  return { name: bare.slice(0, colon), value: value.startsWith(" ") ? value.slice(1) : value };
}

/**
 * Whether one complete SSE event is an error: its FINAL `event:` name is
 * `error` (the last `event:` field wins, wherever it sits relative to the
 * data), or its data payload is JSON whose `type` is `"error"` — the shape
 * Anthropic puts in an error frame even when no `event:` line names it.
 */
function isSseErrorEvent(lines: readonly string[]): boolean {
  let eventName = "";
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith(":")) continue; // comment
    const { name, value } = sseField(line);
    if (name === "event") eventName = value;
    else if (name === "data") data.push(value);
  }
  if (eventName.trim() === "error") return true;
  if (data.length === 0) return false;
  try {
    const parsed: unknown = JSON.parse(data.join("\n"));
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { type?: unknown }).type === "error"
    );
  } catch {
    return false;
  }
}

/**
 * The error type one complete SSE error event names (`overloaded_error`, the
 * `error.type` of its data), `"error"` when it names none, and undefined for an
 * event that is not an error.
 */
export function sseErrorTypeOf(lines: readonly string[]): string | undefined {
  if (!isSseErrorEvent(lines)) return undefined;
  const data = lines.filter((line) => sseField(line).name === "data").map((l) => sseField(l).value);
  try {
    const parsed = JSON.parse(data.join("\n")) as { error?: { type?: unknown } } | null;
    const type = parsed?.error?.type;
    return typeof type === "string" && type.length > 0 ? type : "error";
  } catch {
    return "error";
  }
}

/**
 * The lines of one complete SSE event (each without its "\n"; the blank
 * separator, when present, is the last), ready to forward. An error event's
 * `data:` lines carry upstream text that may echo the request's credential, so
 * each is passed through `redactForClient` (exact-value replacement, so the
 * JSON stays valid); every other line, and every line of a non-error event, is
 * returned unchanged, so the framing and the bytes are preserved.
 */
export function redactSseErrorEvent(lines: string[]): string[] {
  if (!isSseErrorEvent(lines)) return lines;
  return lines.map((line) => (sseField(line).name === "data" ? redactForClient(line) : line));
}

/**
 * The lines of one complete SSE event of a pooled request, which may echo the
 * bearer of an account the client never had. Every line is redacted, and so are the
 * event's `data:` values read together: as the JSON they form, where a bearer may be
 * escaped, and joined, where it may be split over two lines. A match there replaces
 * the `data:` lines by one. Nothing changes when nothing matches.
 */
export function redactPooledSseEvent(lines: string[]): string[] {
  const isData = (line: string) => !line.startsWith(":") && sseField(line).name === "data";
  const out = lines.map((line) => redactForClient(line));
  const values = lines.filter(isData).map((line) => sseField(line).value);
  if (values.length === 0) return out;
  const replacement = redactedData(values);
  if (replacement === null) return out;
  const first = lines.findIndex(isData);
  return out.flatMap((line, i) => {
    if (!isData(lines[i] as string)) return [line];
    if (i !== first) return [];
    return [`data: ${replacement}${(lines[i] as string).endsWith("\r") ? "\r" : ""}`];
  });
}

/** One event's `data:` values as one redacted value; null when they hold nothing to redact. */
function redactedData(values: string[]): string | null {
  const candidates: string[] = [];
  try {
    candidates.push(JSON.stringify(JSON.parse(values.join("\n"))));
  } catch {
    // Not JSON: only the joined text can be checked.
  }
  candidates.push(values.join(""));
  for (const text of candidates) {
    const redacted = redactForClient(text);
    if (redacted !== text) return redacted;
  }
  return null;
}

/**
 * The finished response headers of a pooled request: values redacted, and a header
 * whose NAME carries a bearer dropped. Names arrive lower-cased.
 */
function redactPooledHeaders(c: Context, headers: Record<string, string>): Record<string, string> {
  const bearers = [...signingSecretsOf(c).values]
    .filter((value) => value.length >= 8)
    .map((value) => value.toLowerCase());
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (bearers.some((bearer) => lower.includes(bearer))) continue;
    out[name] = redactForClient(value);
  }
  return out;
}

/** Drop a response that is not the answer. */
function discard(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

/**
 * Response headers the native path must pass through to Claude Code.
 *
 * `anthropic-ratelimit-unified-{5h,7d}-{utilization,reset}` plus `-status` and
 * `-representative-claim` are the ONLY report of a claude.ai plan window that
 * exists — there is no free endpoint to poll for it — so dropping them makes
 * plan usage unobservable and makes a quota 429 indistinguishable from a
 * per-minute one. The prefix is matched rather than the exact names, because the
 * window set is the vendor's to change.
 */
function collectRateLimitHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (
      lower.startsWith("anthropic-ratelimit-") ||
      lower === "retry-after" ||
      lower === "request-id" ||
      lower === "x-request-id"
    ) {
      out[lower] = value;
    }
  });
  return out;
}

export class NativeHandler implements ModelHandler {
  private apiKey?: string;
  private baseUrl: string;
  private advisorModels?: string[];
  private advisorCollector?: string | null;
  private meter?: ClaudeApiMeter;
  /** Starts automatic follow of Claude Code's login; the process's own unless injected. */
  private followTrigger?: FollowTrigger;

  /**
   * Who signs a request is decided per request by the proxy and set on its
   * context (`setNativeSigning`). `apiKey` serves only a request that carries no
   * signing (a direct caller): it is that request's `inbound` fallback key.
   *
   * `meter` is the Claude API launch's: every request signed with the launch's
   * key (`launch-key`) is recorded on it once its response ends. No other
   * request is metered here.
   */
  constructor(
    apiKey?: string,
    advisorModels?: string[],
    advisorCollector?: string | null,
    meter?: ClaudeApiMeter,
    options: { followTrigger?: FollowTrigger } = {}
  ) {
    this.apiKey = apiKey;
    this.meter = meter;
    this.followTrigger = options.followTrigger;
    // Always forward to the real Anthropic API (the origin the advisor's Claude
    // call uses too). `resolveUpstreamUrl` is a no-op unless
    // CLAUDISH_TEST_UPSTREAM names a LOOPBACK target, which is how the
    // mock-upstream e2e drives the real binary without a module mock.
    this.baseUrl = resolveUpstreamUrl(ANTHROPIC_API_ORIGIN);
    this.advisorModels = advisorModels;
    this.advisorCollector = advisorCollector;
  }

  async handle(c: Context, incoming: any): Promise<Response> {
    // Hook request stages A and B, first, and only when `withHooks` put the
    // request hooks on the context. A native request is never in a fallback
    // chain, but its payload object is shared with `withAdvisor`, so the stages
    // run on a copy-on-write VIEW: `system`, `messages` and `tools` are replaced
    // on the view, never mutated in place. With no conversion there is one tool
    // representation, so stage B applies to it alone.
    const payload = await this.applyRequestHooks(c, incoming);
    const target = payload.model;

    // Drop thinking blocks Anthropic cannot have signed, before anything else
    // reads the payload — so the advisor logging below dumps what actually goes
    // on the wire rather than what arrived.
    //
    // Foreign reasoning reaches the client as `{type:"thinking", signature:""}`
    // (openai-sse has no signature to give it), and a single mixed-provider
    // session then 400s every subsequent native turn with
    // "Invalid signature in thinking block". See thinking-signature.ts for why
    // this belongs on the native path only, and which case it deliberately
    // still misses.
    const strippedThinking = stripUnsignedThinkingBlocks(payload.messages);
    if (strippedThinking > 0) {
      log(
        `[Native] stripped ${strippedThinking} unsigned thinking block(s) from history for ${target} (foreign-provider origin)`
      );
    }

    // -------------------------------------------------------------------
    // Advisor. The swap, the response scan and the tool_result rewrite are
    // done ONCE per request by `withAdvisorSwap` (advisor-decorator.ts),
    // which the proxy wraps around whatever handler it resolved — this one
    // included. What stays here is the one thing a wrapper cannot reach: the
    // outbound headers. When the decorator swapped the advisor server tool
    // it sets `advisorSwapped` on the context, and the matching beta flag is
    // stripped below.
    // -------------------------------------------------------------------
    const advisorSwapped = c.get(ADVISOR_SWAPPED_CONTEXT_KEY) === true;

    const inboundAuth = inboundAuthHeaders(c.req.raw.headers);
    log("\n=== [NATIVE] Claude Code → Anthropic API Request ===");
    log(
      `[Native] x-api-key: ${inboundAuth["x-api-key"] ? maskCredential(inboundAuth["x-api-key"]) : "(not set)"}`
    );
    log(
      `[Native] authorization: ${inboundAuth.authorization ? maskCredential(inboundAuth.authorization) : "(not set)"}`
    );
    log(`Request body (Model: ${target}):`);
    log("=== End Request ===\n");

    // Claude Code's own headers, query parameter (`?beta=true`) and body bytes,
    // with every credential the request sends registered on its signing lease
    // for the lease's whole life (`releaseWhenBodyEnds`), so each log line and
    // each echoed error below is redacted against them.
    //
    // The body is decided and serialized ONCE here and reused byte-for-byte: a
    // retry that differs by a byte is a different request to the prompt cache
    // and to any signature the vendor computes over it. It is taken after the
    // thinking strip above, so a payload that strip, a hook stage or the
    // advisor decorator changed goes out in its new serialization.
    //
    // Who signs is the request's `NativeSigning` (see anthropic-forward.ts). On
    // `inbound`, a request that arrived with NO auth falls back to the api key
    // this handler was constructed with, else ANTHROPIC_API_KEY resolved through
    // the credential authority (env → config → op://). A Claude subscription
    // request (`login-only`) with no Claude login is answered here, 401, with no
    // upstream call: it is never signed with an API key.
    const signing = nativeSigningOf(c) ?? this.defaultSigning(target);
    const forward = await buildForwardRequest(c, payload, `${this.baseUrl}/v1/messages`, signing);
    // Metered when, and only when, the launch's key signs it: what decides is
    // the signer, never the credential the request arrived with.
    const meter = signing.kind === "launch-key" ? this.meter : undefined;
    if ("refused" in forward) {
      log(`[Native] refused: ${forward.refused}`);
      return c.json(
        wrapAnthropicError(401, redactForClient(forward.refused), "authentication_error"),
        401
      );
    }
    const { headers, url, body } = forward;
    const incomingBeta = headers["anthropic-beta"];
    if (incomingBeta && advisorSwapped) {
      // When we swap the advisor tool we must also strip the matching beta
      // flag; otherwise Anthropic rejects the request (beta enabled but no
      // matching server tool declared).
      const { stripped, changed } = stripAdvisorBeta(incomingBeta);
      if (changed) {
        log(
          `[Native][advisor-swap] stripped advisor-tool beta; before=${incomingBeta} after=${stripped ?? "(empty)"}`
        );
        logAdvisorEvent(loadAdvisorSwapConfig(this.advisorModels, this.advisorCollector), {
          kind: "beta_stripped",
          before: incomingBeta,
          after: stripped ?? "",
        });
      }
      if (stripped) headers["anthropic-beta"] = stripped;
      else delete headers["anthropic-beta"];
    }

    // Execute fetch
    const startedAt = performance.now();
    // Each request is metered once; the outer catch meters only what no
    // response path did.
    let metered = false;
    const meterTurn = (
      status: number,
      rest: Omit<ClaudeApiTurn, "model" | "status" | "latencyMs">
    ) => {
      metered = true;
      meter?.record({
        model: target,
        status,
        latencyMs: performance.now() - startedAt,
        ...rest,
      });
    };
    // The pooled sends' usage-ledger rows; a request the pool does not sign writes none.
    const ledger = new NativeLedger(extractSessionId(payload) ?? null, target);
    try {
      const sent = await this.send(c, forward, ledger, () =>
        fetch(url, {
          method: "POST",
          headers,
          body,
        })
      );
      if ("answer" in sent) return sent.answer;
      const anthropicResponse = sent.response;
      // Signed by the account pool: what it returns may echo a bearer the client
      // never had, so all of it is redacted, not only its errors.
      const pooled = sent.use !== undefined;
      const redactEvent = pooled ? redactPooledSseEvent : redactSseErrorEvent;
      const finishHeaders = (h: Record<string, string>) => (pooled ? redactPooledHeaders(c, h) : h);

      const contentType = anthropicResponse.headers.get("content-type") || "";

      // Rate-limit and correlation headers, harvested ABOVE the branch split so
      // both branches carry them. Anthropic reports plan usage in
      // `anthropic-ratelimit-unified-*` (utilization, reset, status,
      // representative-claim); dropping them left a status line with nothing to
      // read and left a 429 with no reset time to report. `request-id` is what
      // support asks for, and `retry-after` is the only honest input to a
      // client's own backoff.
      const passthrough = collectRateLimitHeaders(anthropicResponse.headers);

      // Handle streaming
      if (contentType.includes("text/event-stream")) {
        log("[Native] Streaming response detected");
        // A downstream cancel cancels this reader and waits for the loop below
        // (which logs the whole stream at its end) before it resolves.
        const upstream: UpstreamReaderSlot = {};
        let cancelled = false;
        // The usage the stream reports, for the meter: input and cache counts
        // on `message_start`, output on `message_delta`.
        const usage: AnthropicUsage = {};
        // The first error event the stream carried: Anthropic reports an
        // overload or a mid-stream failure inside an HTTP 200 stream.
        let streamErrorType: string | undefined;
        // The meter and the ledger read the stream's usage; nothing else does.
        const counted = meter !== undefined || ledger.pooled;
        const noteEvent = (event: readonly string[]) => {
          if (counted && streamErrorType === undefined) streamErrorType = sseErrorTypeOf(event);
        };
        return c.body(
          new ReadableStream(
            cancelEndsUpstreamWork<Uint8Array>(upstream, {
              async start(controller) {
                const reader = anthropicResponse.body?.getReader();
                if (!reader) throw new Error("No reader");
                upstream.reader = reader;

                const decoder = new TextDecoder();
                const encoder = new TextEncoder();
                // Bytes after the last newline, held until their line completes.
                let pending = "";
                // The complete lines of the current SSE event, held until its
                // blank separator: SSE fixes an event's type only at dispatch,
                // and `event:` may legally FOLLOW the `data:` it names, so no
                // line of an event can be forwarded before the whole event is
                // known (redactSseErrorEvent).
                let held: string[] = [];
                let eventLog = "";

                const forward = (lines: string[], text: string) => {
                  for (const line of lines) {
                    if (line.trim()) eventLog += `${line}\n`;
                    if (counted) mergeSseUsage(line, usage);
                  }
                  if (cancelled || !text) return;
                  controller.enqueue(encoder.encode(text));
                };
                // Forward the held event, plus `tail` (bytes with no newline
                // yet, only at the end of the stream). Every held line had its
                // own "\n", so the framing is rebuilt byte for byte.
                const flushHeld = (tail = "") => {
                  if (held.length === 0 && !tail) return;
                  const event = tail ? [...held, tail] : held;
                  noteEvent(event);
                  const lines = redactEvent(event);
                  held = [];
                  forward(lines, tail ? lines.join("\n") : `${lines.join("\n")}\n`);
                };

                try {
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;

                    const text = pending + decoder.decode(value, { stream: true });
                    const cut = text.lastIndexOf("\n");
                    if (cut < 0) {
                      pending = text;
                      continue;
                    }
                    pending = text.slice(cut + 1);
                    // Each complete event in this chunk is forwarded as soon as
                    // its blank separator arrives; an unfinished one stays held.
                    const lines: string[] = [];
                    let out = "";
                    for (const line of text.slice(0, cut).split("\n")) {
                      held.push(line);
                      if (line === "" || line === "\r") {
                        noteEvent(held);
                        const event = redactEvent(held);
                        held = [];
                        lines.push(...event);
                        out += `${event.join("\n")}\n`;
                      }
                    }
                    forward(lines, out);
                  }
                  flushHeld(pending + decoder.decode());
                  if (eventLog) log(eventLog);
                  meterTurn(anthropicResponse.status, {
                    usage,
                    cancelled,
                    ...(streamErrorType !== undefined ? { streamErrorType } : {}),
                  });
                  ledger.finish(
                    cancelled
                      ? "cancelled"
                      : anthropicResponse.ok && streamErrorType === undefined
                        ? "ok"
                        : "error",
                    usage
                  );
                  if (!cancelled) controller.close();
                } catch (e) {
                  // The lines already read are forwarded, as they were before
                  // events were held; the incomplete line is dropped.
                  try {
                    flushHeld();
                  } catch {}
                  if (eventLog) log(eventLog);
                  log(`[Native] Stream Error: ${redactForClient(String(e))}`);
                  meterTurn(
                    anthropicResponse.status,
                    cancelled
                      ? { usage, cancelled }
                      : {
                          usage,
                          error: e,
                          ...(streamErrorType !== undefined ? { streamErrorType } : {}),
                        }
                  );
                  ledger.finish(cancelled ? "cancelled" : "error", usage);
                  if (!cancelled) {
                    try {
                      controller.close();
                    } catch {}
                  }
                }
              },
              // Downstream went away: nothing more is enqueued, and the loop
              // above still logs what it read before cancelEndsUpstreamWork
              // resolves the cancel.
              cancel() {
                cancelled = true;
              },
            })
          ),
          {
            headers: finishHeaders({
              "Content-Type": contentType,
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              "anthropic-version": "2023-06-01",
              ...passthrough,
            }),
          }
        );
      }

      // Handle JSON. A non-success body is upstream text that may echo the
      // request's credential, so it is redacted before it is logged or returned;
      // a success body is parsed exactly as it arrived. A pooled request's body is
      // redacted below instead, after it was parsed and serialized, when no escape
      // can hide a bearer.
      const raw = await anthropicResponse.text();
      // biome-ignore lint/suspicious/noExplicitAny: the Messages API response is untyped at this layer
      let data: any;
      try {
        data = JSON.parse(anthropicResponse.ok || pooled ? raw : redactForClient(raw));
      } catch (parseError) {
        // A body that is not JSON (a gateway's HTML 502 page) keeps the status
        // that came with it.
        meterTurn(anthropicResponse.status, { error: parseError });
        ledger.finish("error");
        // The parser quotes part of the text, which redaction by value cannot match.
        throw pooled ? new Error("Anthropic's response is not JSON") : parseError;
      }
      meterTurn(anthropicResponse.status, anthropicResponse.ok ? { usage: data?.usage } : {});
      ledger.finish(
        anthropicResponse.ok ? "ok" : "error",
        anthropicResponse.ok ? data?.usage : undefined
      );
      log("\n=== [NATIVE] Response ===");
      log(JSON.stringify(data, null, 2));

      const responseHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        ...passthrough,
      };
      if (anthropicResponse.headers.has("anthropic-version")) {
        responseHeaders["anthropic-version"] = anthropicResponse.headers.get("anthropic-version")!;
      }

      if (pooled) {
        return c.body(redactForClient(JSON.stringify(data)), {
          status: anthropicResponse.status as any,
          headers: finishHeaders(responseHeaders),
        });
      }
      return c.json(data, { status: anthropicResponse.status as any, headers: responseHeaders });
    } catch (error) {
      const message = redactForClient(String(error));
      log(`[Native] Fetch Error: ${message}`);
      if (!metered) meterTurn(0, { error });
      ledger.finish("error");
      return c.json(wrapAnthropicError(500, message), 500);
    }
  }

  /**
   * Send the request, on an account of the pool when it takes part: one retry on
   * another account after a quota rejection, the same bytes, and every response
   * reported. `answer` is a response of claudish's own; `use` is absent when the
   * request went out exactly as it came.
   */
  private async send(
    c: Context,
    forward: ForwardRequest,
    ledger: NativeLedger,
    post: () => Promise<Response>
  ): Promise<{ response: Response; use?: NativeAccountUse } | { answer: Response }> {
    const selected = await selectNativeAccount(c, forward);
    if (selected.kind === "failed") return { answer: this.accountsAnswer(c, selected.error) };
    if (selected.kind === "none") {
      const response = await post();
      void bindInboundBearer(c, forward, response.status);
      if (this.followWindowAnswer(c, forward, response)) {
        discard(response);
        return { answer: this.capacityLeftAnswer(c) };
      }
      return { response };
    }
    const requestId = randomUUID();
    const report = (use: NativeAccountUse, response: Response) =>
      reportNativeResponse(use, response.status, response.headers, {
        requestId,
        observedAt: Date.now(),
      });
    let { use } = selected;
    log(`[Native] account ${use.lease.account.label} (${use.lease.source})`);
    let response = await post();
    ledger.observe(use, response);
    if (isUnifiedQuotaRejection(response.status, response.headers)) {
      await report(use, response);
      ledger.closeOpen("quota");
      const retried = await retryNativeAccount(c, forward, use);
      // No second send: the first rejection, already reported, is the answer.
      if (retried.kind === "none") {
        if (!this.followWindowAnswer(c, forward, response)) return { response, use };
        discard(response);
        return { answer: this.capacityLeftAnswer(c) };
      }
      discard(response);
      if (retried.kind === "failed") return { answer: this.accountsAnswer(c, retried.error) };
      use = retried.use;
      log(`[Native] retry on account ${use.lease.account.label} (${use.lease.source})`);
      response = await post();
      ledger.observe(use, response);
      if (isUnifiedQuotaRejection(response.status, response.headers)) {
        await report(use, response);
        ledger.closeOpen("quota");
        discard(response);
        const error = nativeCapacityError(use);
        return { answer: error ? this.accountsAnswer(c, error) : this.capacityLeftAnswer(c) };
      }
    }
    await report(use, response);
    if (response.status === 401 && use.lease.source === "store") {
      ledger.closeOpen("error");
      discard(response);
      return { answer: this.rejectedLoginAnswer(c, use.lease.account.label) };
    }
    followClaudeCodeLogin(use, response, this.followTrigger ?? getFollowTrigger());
    return { response, use };
  }

  /** A unified quota rejection to a bearer the follow window holds back. */
  private followWindowAnswer(c: Context, forward: ForwardRequest, response: Response): boolean {
    if (!isUnifiedQuotaRejection(response.status, response.headers)) return false;
    if (!followWindowRetry(c, forward)) return false;
    log("[Native] quota rejection inside the follow window: answered as a transient 429");
    return true;
  }

  /**
   * A pool that cannot serve. Never 401: Claude Code takes one for its own token's
   * failure and starts a login recovery of its own.
   */
  private accountsAnswer(c: Context, error: AccountsError): Response {
    const message = redactForClient(error.message);
    log(`[Native] accounts: ${message}`);
    const status = error.upstreamStatus === 401 ? 403 : (error.upstreamStatus ?? 503);
    const type = error.upstreamStatus === undefined ? "api_error" : statusToErrorType(status);
    // biome-ignore lint/suspicious/noExplicitAny: the status is the error's own
    return c.json(wrapAnthropicError(status, message, type), status as any);
  }

  /** The one retry is spent, and an account is left: the client's own retry may take it. */
  private capacityLeftAnswer(c: Context): Response {
    return c.json(
      wrapAnthropicError(
        429,
        "Claude account retry deferred; retry this request.",
        "rate_limit_error",
        429
      ),
      429,
      authVerdictHeaders("transient")
    );
  }

  private rejectedLoginAnswer(c: Context, label: string): Response {
    const message =
      `Anthropic rejected the stored login of Claude account ${label}. ` +
      `Run \`claudish login claude ${shellWord(label)}\`.`;
    return c.json(wrapAnthropicError(403, redactForClient(message), "permission_error"), 403);
  }

  /** `inbound` with this handler's key, then the credential authority, as the fallback. */
  private defaultSigning(model: string): NativeSigning {
    return {
      kind: "inbound",
      fallbackKey: async () => {
        if (this.apiKey) return this.apiKey;
        const auth = await credentials.getRequestAuth("native-anthropic", { model });
        return auth.headers["x-api-key"];
      },
    };
  }

  // biome-ignore lint/suspicious/noExplicitAny: the Messages API payload is untyped at this layer
  private async applyRequestHooks(c: Context, payload: any): Promise<any> {
    const hooks = requestHooksOf(c);
    if (!hooks || !payload || typeof payload !== "object") return payload;
    const view = { ...payload };
    const model = typeof payload.model === "string" ? payload.model : "";
    const scope = await hooks.beginAttempt(c, {
      claudeRequest: view,
      route: { modelId: model, provider: "anthropic", native: true },
      model,
      stream: payload.stream === true,
    });
    if (scope.hasToolDescriptionWork) {
      // Stage B replaces ELEMENTS of the array it is given; this one may still
      // be the shared payload's own. With no tools at all the actions are
      // journaled `unknown_tool` and the payload keeps having no `tools`.
      if (Array.isArray(view.tools)) view.tools = [...view.tools];
      scope.applyToolDescriptions(Array.isArray(view.tools) ? view.tools : [], null);
    }
    return view;
  }

  async shutdown(): Promise<void> {
    // No state to clean up
  }
}

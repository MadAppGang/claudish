/**
 * The status Claude Code gets for a refusal, chosen once at the outer edge of
 * `POST /v1/messages`, after the handler (a routing chain included) answered.
 *
 * Inside claudish a terminal refusal is a 400 carrying `upstream_status`: the
 * routing chain, the hop decision and the probe read that shape. Claude Code
 * reads a 400 as a request it can repair, and re-sends it with features removed:
 * 4 requests in `-p`, 10 in an interactive session, each as long as the first
 * (measured on 2.1.358). It takes a 424 as final after one request, keeps every
 * feature and shows the message; a 403 still costs a second request.
 *
 * Only a 400 that claudish built is rewritten, recognised by its own fields:
 *
 * | the 400 carries                        | Claude Code gets                  |
 * |----------------------------------------|-----------------------------------|
 * | `upstream_status` 401, 402 or 403      | 424                               |
 * | `upstream_status` 429                  | 429 with `x-should-retry: false`  |
 * | type `all_providers_failed`            | 424                               |
 * | the connection-fault marker            | 424                               |
 * | the stream-failure marker              | 424                               |
 *
 * The stream-failure marker is on a non-streamed answer built from a stream that
 * ended in an error; with a 400 the provider refused the request itself.
 *
 * Never 401: Claude Code takes one for a failure of its own login. The body is
 * unchanged, so the provider's message and `upstream_status` still arrive.
 */
import { extractUpstreamStatus } from "./anthropic-error.js";
import { hasConnectionFaultMarker, hasStreamFailureMarker } from "./recovery-marker.js";
import { CONTEXT_OVERFLOW_PHRASE } from "./request-shape.js";

const FINAL_STATUS = 424;

/**
 * `response` with the status Claude Code should see, or `response` itself when
 * nothing applies. `noRecovery` is the request's `x-claudish-no-recovery`
 * header: its senders (the probe, the advisor) read the internal 400.
 */
export async function withClientStatus(
  response: Response,
  noRecovery: string | undefined
): Promise<Response> {
  if (response.status !== 400 || noRecovery !== undefined) return response;
  const body = await response.clone().text();
  const status = clientStatusOf(response.headers, body);
  if (status === undefined) return response;
  const headers = new Headers(response.headers);
  if (status === 429) headers.set("x-should-retry", "false");
  return new Response(body, { status, headers });
}

function clientStatusOf(headers: Headers, body: string): number | undefined {
  // Claude Code recognises an oversized prompt by this phrase and handles it itself.
  if (body.includes(CONTEXT_OVERFLOW_PHRASE)) return undefined;
  if (hasConnectionFaultMarker(headers) || hasStreamFailureMarker(headers)) return FINAL_STATUS;
  switch (extractUpstreamStatus(body)) {
    case 401:
    case 402:
    case 403:
      return FINAL_STATUS;
    case 429:
      return 429;
  }
  return isExhaustedChain(body) ? FINAL_STATUS : undefined;
}

/** `FallbackHandler`'s combined answer when every hop of the chain failed. */
function isExhaustedChain(body: string): boolean {
  try {
    return JSON.parse(body)?.error?.type === "all_providers_failed";
  } catch {
    return false;
  }
}

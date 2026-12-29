/**
 * #2076 — a request received after the stop signal is refused, not served.
 *
 * Measured 28/12 on the hub (drained recreate, stop signal at 20:03:04Z, old
 * process gone at 20:03:35Z): the listening socket closes at the signal, but
 * the connections already open — the relays keep theirs — went on carrying
 * NEW requests for the whole 30-second grace. Of the 18 requests received
 * after the signal, 8 were served and 10 were cut mid-answer when the process
 * finally exited: more than half of the answers this restart cut were requests
 * it should never have accepted.
 *
 * THE RULE: from the first instruction of `shutdown()`, a request on an
 * inference route is answered with a plain 503 — `Retry-After: 5`,
 * `Connection: close`, a short labelled body — before any capture, any routing
 * and any provider call. A relay reads it as a failure of the hub itself and
 * serves the request locally (relay.ts: an UNMARKED 5xx falls through); a
 * direct client retries against the replacement process.
 *
 * "Received" means the request's head reached the server. A request whose head
 * landed BEFORE the signal is an in-progress request: it is read and served
 * inside the grace like any other (#630's bound).
 *
 * What this is NOT — deliberately an unmarked 503:
 *   - no `x-claudish-upstream-error` (#1213): that marker says "a live hub
 *     relayed its provider's failure" and makes a relay PASS the answer to its
 *     client. Here the hub is the failure, and the local fall-through is the
 *     point.
 *   - no `x-claudish-drain-freeze` (#318): that one is the drain's opt-in
 *     window, passed through for the drain's own reasons.
 *
 * The body is drained, on a bound, BEFORE the answer. #306 states the mild
 * reason (keep-alive hygiene); this gate has a harder one. It answers before
 * Hono runs, so nothing has read the request yet, and the server destroys the
 * incoming request right after an early response — a close taken with request
 * bytes still unread is a TCP reset, and the client then loses the 503 it was
 * owed and reports a transport error instead. A body that never completes (the
 * #630 shape) waits the bound and nothing more.
 *
 * Wording carries no quota, credit, limit or overload word: `isQuotaExhaustion`
 * must never arm a cascade on a restart. One limit is named rather than
 * hidden — `isTransientOverload` returns true on the STATUS 503 alone, before
 * it reads a single word, so no wording can keep a chained claudish from
 * classifying this answer as a provider overload. That is a property of the
 * status the issue chose, not of this text.
 *
 * One env name, the kill switch: `CLAUDISH_SHUTDOWN_REFUSE=0` restores
 * today's behaviour (served, then cut). Nothing else to configure.
 */

/** The inference routes. `/health` is deliberately absent: it keeps answering. */
const REFUSED_ROUTES: ReadonlySet<string> = new Set([
  "/v1/messages",
  "/v1/messages/count_tokens",
  "/v1/chat/completions",
]);

/** Greppable in a response corpus: one token that names this answer. */
export const SHUTDOWN_REFUSAL_LABEL = "shutdown-refuse";

const SHUTDOWN_REFUSAL_MESSAGE = `${SHUTDOWN_REFUSAL_LABEL}: the proxy received its stop signal before this request arrived, so the request was not served. Retry in a few seconds.`;

/**
 * How long the gate waits for a request body that is still arriving. Long
 * enough for a request on the hub's own network (milliseconds); past it the
 * answer goes out anyway, on a connection that closes.
 */
export const SHUTDOWN_REFUSAL_BODY_WAIT_MS = 1_500;

/** Read once per shutdown. Only the literal `0` turns the gate off. */
export function shutdownRefuseEnabled(): boolean {
  return (process.env.CLAUDISH_SHUTDOWN_REFUSE ?? "").trim() !== "0";
}

/** True for a request the gate refuses. Never throws. */
export function isShutdownRefusedRequest(req: Request): boolean {
  if (req.method !== "POST") return false;
  try {
    return REFUSED_ROUTES.has(new URL(req.url).pathname);
  } catch {
    // An unparsable URL is the router's business, never a ground to refuse.
    return false;
  }
}

/** The answer itself: a plain, unmarked 503. A fresh Response per request. */
export function buildShutdownRefusal(): Response {
  return new Response(
    JSON.stringify({
      type: "error",
      error: { type: "api_error", message: SHUTDOWN_REFUSAL_MESSAGE },
    }),
    {
      status: 503,
      headers: {
        "content-type": "application/json",
        "retry-after": "5",
        connection: "close",
      },
    }
  );
}

/**
 * Read and discard the request body, on a bound. Resolves when the body has
 * fully arrived or when the bound expires, whichever comes first; rejects when
 * the body breaks (the client went away). The timer is always cleared: a
 * pending one would hold the event loop of a process that is exiting.
 */
async function drainRequestBody(req: Request): Promise<void> {
  if (req.method === "GET" || req.method === "HEAD") return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      req.arrayBuffer().then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_REFUSAL_BODY_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The gate's answer to one request: drain what is arriving, then refuse.
 * Never throws — a body that breaks while draining changes nothing about the
 * answer owed.
 */
export async function refuseAfterStop(req: Request): Promise<Response> {
  try {
    await drainRequestBody(req);
  } catch {
    // Nobody is left to read the answer; it is sent all the same.
  }
  return buildShutdownRefusal();
}

/**
 * One line at the end of a shutdown that armed the gate: how many requests it
 * refused. stderr, for the reason `shutdown-die-log.ts` gives — the line must
 * survive the `process.exit()` that follows.
 */
export function emitShutdownRefusalCount(count: number): void {
  process.stderr.write(`[Shutdown] refused-after-signal=${count}\n`);
}

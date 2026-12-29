/**
 * #2076 — the shutdown refusal's own contract.
 *
 * The gate itself (a request received after the stop signal is refused before
 * Hono runs) is pinned through a real socket in
 * proxy-server-shutdown-refuse.test.ts. THIS file pins the answer it gives and
 * the two pure decisions around it, with no server and no clock but the drain's:
 *
 *   - the answer is a plain, UNMARKED 503 — no `x-claudish-upstream-error`
 *     (#1213: that marker makes a relay PASS a 5xx through; here the local
 *     fall-through is the point), no `x-claudish-drain-freeze` (#318);
 *   - its wording arms no cascade (`isQuotaExhaustion`) — and the one limit of
 *     issue #2076's point 3 is pinned as a measured fact, not hidden:
 *     `isTransientOverload` answers true on the STATUS 503 before it reads a
 *     word, so a chained claudish will classify this answer as an overload
 *     whatever the text says;
 *   - which requests the gate refuses (the three inference routes, POST only);
 *   - the body is drained BEFORE the answer, on a bound, and a body that breaks
 *     changes nothing about it;
 *   - one kill switch, read as the literal `0` and nothing else;
 *   - the one stderr line a shutdown that refused requests leaves behind.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { isQuotaExhaustion } from "../failover.js";
import { isTransientOverload } from "../../handlers/composed-handler.js";
import {
  isMarkedUpstreamError,
  UPSTREAM_ERROR_HEADER,
} from "../../handlers/shared/upstream-error-marker.js";
import {
  buildShutdownRefusal,
  emitShutdownRefusalCount,
  isShutdownRefusedRequest,
  refuseAfterStop,
  SHUTDOWN_REFUSAL_BODY_WAIT_MS,
  SHUTDOWN_REFUSAL_LABEL,
  shutdownRefuseEnabled,
} from "./shutdown-refusal.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("#2076 — the answer", () => {
  test("a plain 503: Retry-After 5, Connection: close, a short labelled JSON body", async () => {
    const res = buildShutdownRefusal();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(res.headers.get("connection")).toBe("close");
    expect(res.headers.get("content-type")).toBe("application/json");
    const text = await res.text();
    const parsed = JSON.parse(text) as { type: string; error: { type: string; message: string } };
    expect(parsed.type).toBe("error");
    expect(parsed.error.type).toBe("api_error");
    expect(parsed.error.message).toContain(SHUTDOWN_REFUSAL_LABEL);
    // Short: an answer a client reads in one datagram, whatever its MTU.
    expect(text.length).toBeLessThan(300);
  });

  test("unmarked on purpose — neither a relayed provider error nor a drain freeze", () => {
    const res = buildShutdownRefusal();
    expect(res.headers.get(UPSTREAM_ERROR_HEADER)).toBeNull();
    expect(res.headers.get("x-claudish-drain-freeze")).toBeNull();
    // The predicate a relay honours, on the real object: false. With the marker
    // added (the issue's second mutant) a relay would PASS this 503 to its
    // client instead of serving the request locally.
    expect(isMarkedUpstreamError(res)).toBe(false);
    // The mutant, built by hand: the same 503 WITH the marker is read as a
    // relayed error — which is exactly why the refusal must never carry it.
    const marked = new Response(res.body, {
      status: 503,
      headers: { [UPSTREAM_ERROR_HEADER]: "1" },
    });
    expect(isMarkedUpstreamError(marked)).toBe(true);
  });

  test("a fresh Response per request — one body is never streamed twice", async () => {
    const a = buildShutdownRefusal();
    const b = buildShutdownRefusal();
    expect(a).not.toBe(b);
    expect(await a.text()).toBe(await b.text());
  });

  test("the wording arms no cascade, and matches no classifier on a status that reads words", async () => {
    const text = await buildShutdownRefusal().text();
    const message = (JSON.parse(text) as { error: { message: string } }).error.message;

    // Never a quota wall: the load-bearing assertion of the budget failover —
    // on the status the refusal carries, and on the one status whose quota
    // reading is word-based (429), with the whole body and with the message.
    expect(isQuotaExhaustion(503, text)).toBe(false);
    expect(isQuotaExhaustion(503, message)).toBe(false);
    expect(isQuotaExhaustion(429, text)).toBe(false);
    expect(isQuotaExhaustion(429, message)).toBe(false);

    // Every word the two classifiers read, absent from the answer. One list,
    // read against the real predicates above and spelled out here so a wording
    // change that introduces one turns this red by name.
    const words = [
      "quota",
      "credit",
      "balance",
      "weekly",
      "usage limit",
      "plan limit",
      "exhaust",
      "exceed your account",
      "insufficient",
      "allocationquota",
      "upgrade your plan",
      "overloaded",
      "concurrency",
      "concurrent",
      "temporarily",
      "service may be",
      "try again later",
    ];
    const lower = text.toLowerCase();
    expect(words.filter((w) => lower.includes(w))).toEqual([]);

    // On a status where `isTransientOverload` READS the wording, the wording
    // does not match.
    expect(isTransientOverload(500, text)).toBe(false);
    expect(isTransientOverload(429, text)).toBe(false);
  });

  test("NAMED LIMIT (issue #2076, point 3): `isTransientOverload` is true here on the STATUS alone", async () => {
    // The issue asks that the wording never match `isTransientOverload`. It
    // cannot be satisfied by any wording on a 503: the predicate answers true
    // on the status before it reads a single word (composed-handler.ts). So a
    // claudish chained BEHIND this proxy — one whose provider endpoint is
    // another claudish — will classify the refusal as a transient overload.
    // This pin is the fact, kept visible on purpose: if it ever goes red the
    // limit is gone and the note in shutdown-refusal.ts is stale.
    const text = await buildShutdownRefusal().text();
    expect(isTransientOverload(buildShutdownRefusal().status, text)).toBe(true);
    // The control that makes it a status property and not a wording one: the
    // same text on a status the predicate reads words for does not match.
    expect(isTransientOverload(500, text)).toBe(false);
  });
});

describe("#2076 — which requests the gate refuses", () => {
  test("the three inference routes, POST only — never /health", () => {
    const post = (path: string) => new Request(`http://127.0.0.1:3000${path}`, { method: "POST" });
    const get = (path: string) => new Request(`http://127.0.0.1:3000${path}`, { method: "GET" });

    expect(isShutdownRefusedRequest(post("/v1/messages"))).toBe(true);
    expect(isShutdownRefusedRequest(post("/v1/messages/count_tokens"))).toBe(true);
    expect(isShutdownRefusedRequest(post("/v1/chat/completions"))).toBe(true);
    // A query string is not part of the route.
    expect(isShutdownRefusedRequest(post("/v1/messages?beta=true"))).toBe(true);

    expect(isShutdownRefusedRequest(get("/health"))).toBe(false);
    expect(isShutdownRefusedRequest(get("/v1/models"))).toBe(false);
    expect(isShutdownRefusedRequest(post("/health"))).toBe(false);
    expect(isShutdownRefusedRequest(post("/v1/models"))).toBe(false);
    // A GET on an inference route is not a request to serve — the router's.
    expect(isShutdownRefusedRequest(get("/v1/messages"))).toBe(false);
  });
});

describe("#2076 — the body is read before the answer", () => {
  test("the answer waits for the body: nothing is answered while bytes are still arriving", async () => {
    const order: string[] = [];
    let release: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        order.push("pull");
        return new Promise<void>((resolve) => {
          release = () => {
            order.push("released");
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
            resolve();
          };
        });
      },
    });
    const req = new Request("http://127.0.0.1:3000/v1/messages", {
      method: "POST",
      body,
      // A stream body needs half-duplex on every Fetch implementation.
      duplex: "half",
    } as RequestInit);
    const pending = refuseAfterStop(req).then((res) => {
      order.push("answered");
      return res;
    });

    await sleep(50);
    // The gate is reading the body and has not answered: an early answer would
    // have the server destroy a request whose bytes are still unread — a TCP
    // reset, and the client loses the 503 it was owed (the #306 hygiene, with
    // a harder reason). Mutant: drop the drain and this is red at this line.
    expect(order).toEqual(["pull"]);

    release!();
    const res = await pending;
    expect(order).toEqual(["pull", "released", "answered"]);
    expect(res.status).toBe(503);
  });

  test("a body that never completes waits the bound, and nothing more", async () => {
    // The #630 shape — a client that stopped mid-upload. The answer goes out
    // anyway, on a connection that closes.
    const body = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
    });
    const req = new Request("http://127.0.0.1:3000/v1/messages", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    const startedAt = performance.now();
    const res = await refuseAfterStop(req);
    const elapsed = performance.now() - startedAt;
    expect(res.status).toBe(503);
    expect(elapsed).toBeGreaterThanOrEqual(SHUTDOWN_REFUSAL_BODY_WAIT_MS - 50);
    expect(elapsed).toBeLessThan(SHUTDOWN_REFUSAL_BODY_WAIT_MS + 2_000);
  }, 10_000);

  test("a body that breaks while it is read still gets its answer — the gate never throws", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket gone"));
      },
    });
    const req = new Request("http://127.0.0.1:3000/v1/messages", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    const res = await refuseAfterStop(req);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain(SHUTDOWN_REFUSAL_LABEL);
  });

  test("nothing to read: a request without a body is answered without waiting", async () => {
    const startedAt = performance.now();
    const res = await refuseAfterStop(
      new Request("http://127.0.0.1:3000/v1/messages", { method: "POST" })
    );
    expect(res.status).toBe(503);
    expect(performance.now() - startedAt).toBeLessThan(SHUTDOWN_REFUSAL_BODY_WAIT_MS);
  });
});

describe("#2076 — the kill switch", () => {
  const saved = process.env.CLAUDISH_SHUTDOWN_REFUSE;
  // Computed delete on a variable key: the form biome's noDelete and
  // useLiteralKeys both let through.
  const unsetRefuseEnv = () => {
    const key = "CLAUDISH_SHUTDOWN_REFUSE";
    delete process.env[key];
  };
  afterEach(() => {
    if (saved === undefined) unsetRefuseEnv();
    else process.env.CLAUDISH_SHUTDOWN_REFUSE = saved;
  });

  test("armed by default — unset, empty or garbage all mean ON; only the literal `0` turns it off", () => {
    unsetRefuseEnv();
    expect(shutdownRefuseEnabled()).toBe(true);
    // Compose injects the empty form when the variable is unset (#310).
    process.env.CLAUDISH_SHUTDOWN_REFUSE = "";
    expect(shutdownRefuseEnabled()).toBe(true);
    for (const garbage of ["off", "no", "false", "1", "00", " 0x "]) {
      process.env.CLAUDISH_SHUTDOWN_REFUSE = garbage;
      expect(shutdownRefuseEnabled(), `garbage "${garbage}"`).toBe(true);
    }
    process.env.CLAUDISH_SHUTDOWN_REFUSE = "0";
    expect(shutdownRefuseEnabled()).toBe(false);
    process.env.CLAUDISH_SHUTDOWN_REFUSE = " 0 ";
    expect(shutdownRefuseEnabled()).toBe(false);
  });
});

describe("#2076 — the console line", () => {
  test("one stderr line, with the count — stderr because it must survive process.exit()", () => {
    const original = process.stderr.write;
    const written: string[] = [];
    process.stderr.write = ((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      emitShutdownRefusalCount(7);
    } finally {
      process.stderr.write = original;
    }
    expect(written).toEqual(["[Shutdown] refused-after-signal=7\n"]);
  });
});

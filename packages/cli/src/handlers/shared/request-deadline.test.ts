/** The pieces that tell a silent provider from an unreachable one. */
import { describe, expect, test } from "bun:test";
import { recoveryClock } from "../../recovery/clock.js";
import {
  buildNoAnswerMessage,
  classifyConnectionError,
  hostAcceptsConnection,
  markOwnTimeout,
  requestDeadlineWaitedMs,
} from "./connection-error.js";
import { decideHopFailure } from "./hop-decision.js";
import { requestDeadlineHeaders } from "./recovery-marker.js";
import { deadlineClamp } from "./transient-retry.js";

describe("requestDeadlineWaitedMs", () => {
  test("reads the wait off the deadline's own abort, also through a cause", async () => {
    const clamp = deadlineClamp(recoveryClock().now() + 30);
    const reason = await new Promise<unknown>((resolve) =>
      clamp.signal?.addEventListener("abort", () => resolve(clamp.signal?.reason))
    );
    const waited = requestDeadlineWaitedMs(reason) as number;
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThanOrEqual(30);
    expect(requestDeadlineWaitedMs(new Error("fetch failed", { cause: reason }))).toBe(waited);
    // Still a connection verdict, so a routing chain never advances on it.
    expect(classifyConnectionError(reason)).toEqual({ kind: "unreachable", code: "TimeoutError" });
  });

  test("is undefined for every other timeout", () => {
    const timeout = () => new DOMException("attempt cap", "TimeoutError");
    expect(requestDeadlineWaitedMs(markOwnTimeout(timeout()))).toBeUndefined();
    expect(requestDeadlineWaitedMs(timeout())).toBeUndefined();
    expect(requestDeadlineWaitedMs(undefined)).toBeUndefined();
  });
});

describe("buildNoAnswerMessage", () => {
  test("at the longest wait it promises no longer one", () => {
    const message = buildNoAnswerMessage("Kimi", 270_000, { limitMs: 270_000, maxMs: 270_000 });
    expect(message).toStartWith("Kimi sent no answer within 270 s.");
    expect(message).toContain("API_TIMEOUT_MS");
    expect(message).not.toMatch(/raise/i);
  });

  test("below it names the current value and the longest wait", () => {
    const message = buildNoAnswerMessage("Kimi", 30_000, {
      limitMs: 30_000,
      maxMs: 270_000,
      apiTimeoutMs: "60000",
    });
    expect(message).toStartWith("Kimi sent no answer within 30 s.");
    expect(message).toContain("API_TIMEOUT_MS=60000");
    expect(message).toMatch(/raise/i);
    expect(message).toContain("270 s");
  });
});

describe("hostAcceptsConnection", () => {
  test("true for a listening port, false once it is closed or the address is unusable", async () => {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const endpoint = `http://127.0.0.1:${server.port}/v1/messages`;
    expect(await hostAcceptsConnection(endpoint)).toBe(true);
    server.stop(true);
    expect(await hostAcceptsConnection(endpoint)).toBe(false);
    expect(await hostAcceptsConnection("not a url")).toBe(false);
  });
});

test("the deadline marker stops the chain whatever the body says", () => {
  expect(
    decideHopFailure({
      kind: "response",
      status: 504,
      headers: new Headers(requestDeadlineHeaders()),
      body: "quota usage limit",
      name: "openai",
    })
  ).toEqual({ action: "stop", reason: "request-deadline" });
});

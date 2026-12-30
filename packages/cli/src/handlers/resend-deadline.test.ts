/**
 * A provider that answers the first call and then goes silent on the call claudish
 * sends again. The request's one deadline covers that second call too, so Claude Code
 * gets the same named timeout as for a silent first call.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Context, Hono } from "hono";
import { GrokModelDialect } from "../adapters/grok-model-dialect.js";
import { FRAME_FLAG_END_OF_STREAM, FRAME_HEADER_BYTES } from "../providers/devin/proto-codec.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { envSnapshot } from "../recovery-contract/fixtures.js";
import { recoveryClock, resetRecoveryClock, setRecoveryClock } from "../recovery/clock.js";
import { ComposedHandler } from "./composed-handler.js";
import { deadlineClamp, inboundStartedAtPerf } from "./shared/transient-retry.js";

/** `API_TIMEOUT_MS` minus the 30 s margin, never under 15 s. */
const DEADLINE_MS = 15_000;
/** What each request has left of it: more than the 3 s a stream head waits before its re-send. */
const REMAINING_MS = 5_000;
/** Past the deadline: the request was not ended by it. */
const GIVE_UP_MS = REMAINING_MS + 4_000;
/** The dialect remembers a refused parameter per model id, so the id is this file's own. */
const MODEL = "grok-9-silent-resend";

const refusal = (status: number, message: string) =>
  Response.json({ error: { message } }, { status });

/** Date the request's arrival back, so that only `REMAINING_MS` of its deadline is left. */
function backdate(c: Context): void {
  const real = recoveryClock();
  setRecoveryClock({ ...real, now: () => real.now() - (DEADLINE_MS - REMAINING_MS) });
  try {
    inboundStartedAtPerf(c);
  } finally {
    resetRecoveryClock();
  }
}

/** One Connect frame that ends the stream with a retryable error. */
function devinOverload(): Response {
  const json = new TextEncoder().encode(
    JSON.stringify({ error: { code: "unavailable", message: "try again" } })
  );
  const frame = new Uint8Array(FRAME_HEADER_BYTES + json.length);
  frame[0] = FRAME_FLAG_END_OF_STREAM;
  new DataView(frame.buffer).setUint32(1, json.length);
  frame.set(json, FRAME_HEADER_BYTES);
  return new Response(frame);
}

const CODEX_OVERLOAD = `data: ${JSON.stringify({
  type: "response.failed",
  response: { error: { code: "server_is_overloaded", message: "try again" } },
})}\n\n`;

const SITES: Record<string, { format: string; first: () => Response }> = {
  "a refused parameter": {
    format: "openai-sse",
    first: () => refusal(400, `Model ${MODEL} does not support parameter reasoningEffort.`),
  },
  "a rejected login": { format: "openai-sse", first: () => refusal(401, "token expired") },
  "an overloaded Responses stream head": {
    format: "openai-responses-sse",
    first: () => new Response(CODEX_OVERLOAD, { headers: { "content-type": "text/event-stream" } }),
  },
  "an overloaded Devin stream head": { format: "connect-proto", first: devinOverload },
};

interface Outcome {
  status: number | "no answer";
  body: string;
  shouldRetry: string | null;
  calls: number;
}

const outcomes = new Map<string, Outcome>();
const servers: Array<{ stop(force: boolean): unknown }> = [];
let restoreEnv: () => void;

async function run(
  format: string,
  first: () => Response,
  second?: () => Response
): Promise<Outcome> {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: () => {
      const answer = [first, second][calls++];
      return answer ? answer() : new Promise<Response>(() => {});
    },
  });
  servers.push(server);
  const transport = {
    name: "silent",
    displayName: "Silent Provider",
    streamFormat: format,
    overrideStreamFormat: () => format,
    getEndpoint: () => server.url.href,
    getHeaders: async () => ({}),
    forceRefreshAuth: async () => {},
  } as unknown as ProviderTransport;
  const handler = new ComposedHandler(transport, MODEL, MODEL, 0, {
    dialect: new GrokModelDialect(MODEL),
  });
  const payload = {
    model: MODEL,
    max_tokens: 16,
    stream: true,
    output_config: { effort: "high" },
    ...(second && { top_p: 0.4, stop_sequences: ["END"] }),
    messages: [{ role: "user", content: "hi" }],
  };
  const app = new Hono();
  app.post("/", (c) => {
    backdate(c);
    return handler.handle(c, payload);
  });
  const answer = await Promise.race([
    app.request("/", { method: "POST" }),
    Bun.sleep(GIVE_UP_MS).then(() => undefined),
  ]);
  return {
    status: answer?.status ?? "no answer",
    body: (await answer?.text()) ?? "",
    shouldRetry: answer?.headers.get("x-should-retry") ?? null,
    calls,
  };
}

// Every site waits out the same deadline side by side, once for the file.
beforeAll(async () => {
  restoreEnv = envSnapshot(["API_TIMEOUT_MS", "CLAUDISH_RECOVERY"]);
  process.env.API_TIMEOUT_MS = "40000";
  delete process.env.CLAUDISH_RECOVERY;
  await Promise.all(
    Object.entries(SITES).map(async ([site, { format, first }]) => {
      outcomes.set(site, await run(format, first));
    })
  );
}, 30_000);

afterAll(() => {
  for (const server of servers) server.stop(true);
  restoreEnv();
});

for (const site of Object.keys(SITES)) {
  test(`silence after ${site} ends in the named timeout`, () => {
    const outcome = outcomes.get(site) as Outcome;
    expect(outcome.calls).toBe(2);
    expect(outcome.status).toBe(504);
    expect(outcome.shouldRetry).toBe("false");
    const { error } = JSON.parse(outcome.body);
    expect(error.type).toBe("timeout_error");
    expect(error.message).toMatch(/Silent Provider.*sent no answer within \d+ s\b/);
  });
}

describe("two refused parameters, one after the other", () => {
  test("silence after the second resend ends in the named timeout", async () => {
    const started = performance.now();
    const outcome = await run(
      "openai-sse",
      () => refusal(400, "Unknown parameter: 'top_p'"),
      () => refusal(400, "Unknown parameter: 'stop'")
    );
    expect(outcome.calls).toBe(3);
    expect(outcome.status).toBe(504);
    expect(outcome.shouldRetry).toBe("false");
    expect(outcome.body).toContain("sent no answer within");
    // One deadline for all three calls, not one for each.
    expect(performance.now() - started).toBeLessThan(GIVE_UP_MS);
  }, 15_000);
});

test("a call that starts after the deadline is not ended by it", () => {
  expect(deadlineClamp(recoveryClock().now() - 1).signal).toBeUndefined();
});

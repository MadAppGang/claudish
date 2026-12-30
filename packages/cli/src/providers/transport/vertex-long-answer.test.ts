/**
 * An answer that streams for longer than 30 seconds, through the whole request
 * path: ComposedHandler, the real Vertex transport and a loopback server.
 * ComposedHandler merges a transport's own signal into the fetch and disarms only
 * its own deadline when the headers arrive, so a transport signal would still cut
 * the body. Here the test itself ends every 30-second timeout, once the response has
 * started, and only then does the server send the rest of the answer.
 */
import { expect, spyOn, test } from "bun:test";
import type { Context } from "hono";
import type { VertexConfig } from "../../auth/vertex-auth.js";
import { isolatedFile } from "../../test-helpers/claude-behaviour.js";

await isolatedFile(import.meta, async () => {
  const { credentials } = await import("../../auth/credentials/authority.js");
  const { GeminiAPIFormat } = await import("../../adapters/gemini-api-format.js");
  const { ComposedHandler } = await import("../../handlers/composed-handler.js");
  const { VertexProviderTransport, parseVertexModel } = await import("./vertex-oauth.js");

  const PARTS = 6;

  /** Sends two parts at once and the others after `thirtySecondsPassed`. */
  function serveAnswer(thirtySecondsPassed: Promise<void>) {
    const encoder = new TextEncoder();
    return Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              try {
                for (let i = 0; i < PARTS; i++) {
                  if (i === 2) await thirtySecondsPassed;
                  const chunk = {
                    candidates: [
                      {
                        content: { role: "model", parts: [{ text: `part${i} ` }] },
                        ...(i === PARTS - 1 ? { finishReason: "STOP" } : {}),
                      },
                    ],
                    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 6 },
                  };
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                }
                controller.close();
              } catch {
                // The client stopped reading; its own assertion reports that.
              }
            },
          }),
          { headers: { "content-type": "text/event-stream" } }
        ),
    });
  }

  function context(): Context {
    return {
      req: {
        header: (name?: string) =>
          name === undefined ? {} : name === "x-claudish-no-recovery" ? "1" : undefined,
      },
      header() {},
      body: (body: BodyInit, init?: ResponseInit) => new Response(body, init),
      json: (body: unknown, status = 200) => Response.json(body, { status }),
    } as unknown as Context;
  }

  test("a Vertex answer longer than 30 seconds reaches the client whole", async () => {
    credentials.register(
      {
        catalogName: "vertex",
        isAvailable: async () => true,
        describeReadiness: async () => ({ readiness: "present" }),
        getRequestAuth: async () => ({ headers: { Authorization: "Bearer test-token" } }),
      },
      ["vertex"]
    );
    const thirtySeconds = new AbortController();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeouts = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 30_000 ? thirtySeconds.signal : realTimeout(ms)
    );
    let sendRest = () => {};
    const server = serveAnswer(
      new Promise((resolve) => {
        sendRest = resolve;
      })
    );
    const model = "gemini-2.5-flash";
    const transport = new VertexProviderTransport(
      { projectId: "test-project", location: "us-central1" } satisfies VertexConfig,
      parseVertexModel(model)
    );
    transport.getEndpoint = () => server.url.href;
    const handler = new ComposedHandler(transport, `v@${model}`, model, 0, {
      adapter: new GeminiAPIFormat(model),
    });
    try {
      const response = await handler.handle(context(), {
        model,
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      });
      thirtySeconds.abort(new DOMException("The operation timed out.", "TimeoutError"));
      sendRest();
      const events = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)));
      const text = events.map((e) => e.delta?.text ?? "").join("");

      expect(events.filter((e) => e.type === "error")).toEqual([]);
      expect(text).toContain(`part${PARTS - 1}`);
      expect(events.at(-1)?.type).toBe("message_stop");
    } finally {
      sendRest();
      await handler.shutdown();
      timeouts.mockRestore();
      server.stop(true);
    }
  });
});

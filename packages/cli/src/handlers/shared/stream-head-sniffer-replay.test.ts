import { expect, test } from "bun:test";
import { sniffResponsesStreamHead } from "./stream-head-sniffer.js";

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const CALL = { type: "function_call", id: "fc_1", call_id: "call_1", name: "Bash" };
const CHUNKS = [
  frame({ type: "response.created", response: { id: "r" } }),
  frame({ type: "response.output_item.added", item: CALL }),
  frame({
    type: "response.output_item.done",
    item: { ...CALL, arguments: '{"command":"ls"}' },
  }),
  frame({ type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 5 } } }),
];

/** An upstream whose later chunks are released by the test. */
function controlledUpstream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel() {
        cancelled = true;
      },
    })
  );
  return {
    response,
    push: (text: string) => controller.enqueue(new TextEncoder().encode(text)),
    close: () => controller.close(),
    fail: (error: unknown) => controller.error(error),
    wasCancelled: () => cancelled,
  };
}

async function sniffPastBudget(upstream: ReturnType<typeof controlledUpstream>, extended = false) {
  upstream.push(CHUNKS[0]);
  const verdict = await sniffResponsesStreamHead(upstream.response, {
    budgetMs: 20,
    extendedQuotaWatch: extended,
  });
  if (verdict.kind !== "clean") throw new Error(`expected clean, got ${verdict.kind}`);
  return verdict.response;
}

for (const extended of [false, true]) {
  test(`replays the chunk that arrives after the budget ended mid-read (extended=${extended})`, async () => {
    const upstream = controlledUpstream();
    const response = await sniffPastBudget(upstream, extended);
    for (const chunk of CHUNKS.slice(1)) upstream.push(chunk);
    upstream.close();
    expect(await response.text()).toBe(CHUNKS.join(""));
  });
}

test("an upstream failure on the read left pending by the budget reaches the replayed stream", async () => {
  const upstream = controlledUpstream();
  const response = await sniffPastBudget(upstream);
  upstream.fail(new TypeError("The socket connection was closed unexpectedly"));
  await expect(response.text()).rejects.toThrow("The socket connection was closed unexpectedly");
});

test("cancelling the replayed stream releases the upstream while a read is pending", async () => {
  const upstream = controlledUpstream();
  const response = await sniffPastBudget(upstream);
  await response.body?.cancel();
  expect(upstream.wasCancelled()).toBe(true);
});

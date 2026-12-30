import { describe, test, expect } from "bun:test";
import {
  anthropicMessageToChatCompletion,
  createOpenAIChatStreamFromAnthropic,
} from "./anthropic-to-openai.js";
import { collectAnthropicSseToMessage } from "./collect-sse-message.js";

/** Build a Response carrying an Anthropic SSE byte stream from a string. */
function sseResponse(sse: string): Response {
  const bytes = new TextEncoder().encode(sse);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

/** Drain an OpenAI-chunk stream to an array of parsed chunk objects + whether [DONE] terminated. */
async function drainOpenAIStream(resp: Response): Promise<{ chunks: any[]; done: boolean; raw: string }> {
  const reader = resp.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
  }
  const chunks: any[] = [];
  let sawDone = false;
  for (const part of text.split("\n\n")) {
    const line = part.split("\n").find((l) => l.startsWith("data:"));
    if (!line) continue;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      sawDone = true;
    } else {
      try {
        chunks.push(JSON.parse(payload));
      } catch {
        /* ignore */
      }
    }
  }
  return { chunks, done: sawDone, raw: text };
}

/**
 * Trimmed from hub capture `resp-1-r68954-2026-12-07T23-10-12-478Z-anthropic-k3.1-pro.sse`
 * (archive `captures-2026-12-07.7z`, 2026-12-07): event order and both usage frames verbatim,
 * the thinking deltas shortened to their first, the signature_delta dropped. A 323-token
 * prompt that the provider moved from "uncached" to "cache read" between the two frames —
 * the shape that reached an OpenAI client as `prompt_tokens: 0` (#1578 C).
 */
const FULLY_CACHED_KIMI_SSE = [
  "event: ping",
  'data: {"type":"ping"}',
  "",
  "event:message_start",
  'data: {"type":"message_start","message":{"id":"msg_SW55DUgAHhFx2pv3yLBFbedY","type":"message","role":"assistant","content":[],"model":"k3.1-pro","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":323,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0,"service_tier":"standard","inference_geo":"not_available"}}}',
  "",
  "event:content_block_start",
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}',
  "",
  "event:content_block_delta",
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"I"}}',
  "",
  "event:content_block_stop",
  'data: {"type":"content_block_stop","index":0}',
  "",
  "event:message_delta",
  'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens","stop_sequence":null},"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":323,"output_tokens":100,"output_tokens_details":{"thinking_tokens":84}}}',
  "",
  "event:message_stop",
  'data: {"type":"message_stop"}',
  "",
  "",
].join("\n");

// ── Non-streaming: message → chat.completion ────────────────────────────────

describe("anthropicMessageToChatCompletion", () => {
  test("text message → chat.completion with total_tokens", () => {
    const cc = anthropicMessageToChatCompletion(
      {
        id: "msg_1",
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Paris" }],
        usage: { input_tokens: 10, output_tokens: 3 },
      },
      "glm-5.2"
    );
    expect(cc.object).toBe("chat.completion");
    expect(cc.id).toBe("msg_1");
    expect(cc.model).toBe("glm-5.2");
    expect(cc.choices[0].message).toEqual({ role: "assistant", content: "Paris" });
    expect(cc.choices[0].finish_reason).toBe("stop");
    expect(cc.usage).toEqual({ prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 });
  });

  test("tool_use blocks → tool_calls with stringified arguments", () => {
    const cc = anthropicMessageToChatCompletion({
      id: "m",
      model: "m",
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "calling" },
        { type: "tool_use", id: "t1", name: "list", input: { path: "/x" } },
      ],
      usage: { input_tokens: 5, output_tokens: 5 },
    });
    expect(cc.choices[0].message.tool_calls[0]).toEqual({
      index: 0,
      id: "t1",
      type: "function",
      function: { name: "list", arguments: '{"path":"/x"}' },
    });
    expect(cc.choices[0].finish_reason).toBe("tool_calls");
  });

  test("thinking blocks → reasoning_content", () => {
    const cc = anthropicMessageToChatCompletion({
      id: "m",
      model: "m",
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "ok" },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    expect(cc.choices[0].message.reasoning_content).toBe("hmm");
  });

  test("empty content → null content, stop finish_reason default", () => {
    const cc = anthropicMessageToChatCompletion({ id: "m", model: "m", content: [], usage: {} });
    expect(cc.choices[0].message.content).toBeNull();
    expect(cc.choices[0].finish_reason).toBe("stop");
    expect(cc.usage.total_tokens).toBe(0);
  });

  // ── #1578 C: prompt_tokens is the WHOLE prompt, cache counters included ──
  // Usage blocks are read verbatim from the hub's response captures of 2026-12-07
  // (archive captures-2026-12-07.7z, parser=anthropic, model=k3.1-pro).

  test("a turn served entirely from cache reports its prompt, not prompt_tokens: 0 (#1578 C)", () => {
    // resp-1-r68954-2026-12-07T23-10-12-478Z-anthropic-k3.1-pro.sse, terminal message_delta.
    const cc = anthropicMessageToChatCompletion({
      id: "msg_SW55DUgAHhFx2pv3yLBFbedY",
      model: "k3.1-pro",
      stop_reason: "max_tokens",
      content: [{ type: "thinking", thinking: "I" }],
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 323,
        output_tokens: 100,
      },
    });
    expect(cc.choices[0].finish_reason).toBe("length");
    expect(cc.usage).toEqual({
      prompt_tokens: 323,
      completion_tokens: 100,
      total_tokens: 423,
      prompt_tokens_details: { cached_tokens: 323 },
    });
  });

  test("an uncached remainder and its cache counters add back to the whole prompt (#1578 C)", () => {
    // resp-1-r71545-2026-12-07T23-43-50-537Z-anthropic-k3.1-pro.sse, terminal message_delta.
    const mix = anthropicMessageToChatCompletion({
      id: "msg_1x2Mw2Xz7HeQRii9bBVpV1Ar",
      model: "k3.1-pro",
      stop_reason: "tool_use",
      content: [],
      usage: {
        input_tokens: 716,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 45729,
        output_tokens: 237,
      },
    });
    expect(mix.usage).toEqual({
      prompt_tokens: 46445,
      completion_tokens: 237,
      total_tokens: 46682,
      prompt_tokens_details: { cached_tokens: 45729 },
    });
    // The native lane's shape: a turn that also WROTE to the cache.
    const creating = anthropicMessageToChatCompletion({
      id: "m",
      model: "m",
      content: [],
      usage: { input_tokens: 3, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 5 },
    });
    expect(creating.usage).toEqual({
      prompt_tokens: 3003,
      completion_tokens: 5,
      total_tokens: 3008,
      // The 1000 tokens WRITTEN to the cache were not read from it.
      prompt_tokens_details: { cached_tokens: 2000 },
    });
  });

  test("cached_tokens: a reported 0 is kept, an unreported counter stays absent", () => {
    const of = (usage: any) =>
      anthropicMessageToChatCompletion({ id: "m", model: "m", content: [], usage }).usage;
    expect(
      of({ input_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 })
        .prompt_tokens_details
    ).toEqual({ cached_tokens: 0 });
    expect(of({ input_tokens: 9, output_tokens: 1 })).not.toHaveProperty("prompt_tokens_details");
    expect(of({ input_tokens: 9, cache_read_input_tokens: null, output_tokens: 1 })).not.toHaveProperty(
      "prompt_tokens_details"
    );
  });

  test("stream:false through the production collector: same prompt, same total (#1578 C)", async () => {
    // The route's non-streaming path is collector → translator (proxy-server.ts, /v1/chat/completions).
    const message = await collectAnthropicSseToMessage(sseResponse(FULLY_CACHED_KIMI_SSE), "k3.1-pro");
    expect(message.stop_reason).toBe("max_tokens");
    expect(message.usage).toMatchObject({ input_tokens: 0, cache_read_input_tokens: 323 });
    const cc = anthropicMessageToChatCompletion(message, "k3.1-pro");
    expect(cc.choices[0].finish_reason).toBe("length");
    expect(cc.usage).toEqual({
      prompt_tokens: 323,
      completion_tokens: 100,
      total_tokens: 423,
      prompt_tokens_details: { cached_tokens: 323 },
    });
  });
});

// ── Streaming: Anthropic SSE → OpenAI chunk SSE ─────────────────────────────

describe("createOpenAIChatStreamFromAnthropic", () => {
  // #1578 C: the fixture FULLY_CACHED_KIMI_SSE sits at module scope — the non-streaming
  // suite replays it through the production collector.
  const TEXT_SSE = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_42","model":"glm-5.2","usage":{"input_tokens":7,"output_tokens":0}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" world"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join("\n");

  test("emits role chunk, text deltas, terminal finish_reason, and [DONE]", async () => {
    const out = await drainOpenAIStream(createOpenAIChatStreamFromAnthropic(sseResponse(TEXT_SSE)));
    expect(out.done).toBe(true);
    const deltas = out.chunks.map((c) => c.choices[0].delta);
    expect(deltas[0]).toEqual({ role: "assistant", content: "" });
    const content = deltas.map((d) => d.content ?? "").join("");
    expect(content).toBe("Hello world");
    const terminal = out.chunks[out.chunks.length - 1];
    expect(terminal.choices[0].finish_reason).toBe("stop");
    expect(terminal.model).toBe("glm-5.2");
    expect(terminal.usage).toEqual({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 });
  });

  test("a stream served entirely from cache ends with prompt_tokens = its prompt, not 0 (#1578 C)", async () => {
    const out = await drainOpenAIStream(
      createOpenAIChatStreamFromAnthropic(sseResponse(FULLY_CACHED_KIMI_SSE), "k3.1-pro")
    );
    expect(out.done).toBe(true);
    const terminal = out.chunks[out.chunks.length - 1];
    expect(terminal.choices[0].finish_reason).toBe("length");
    expect(terminal.usage).toEqual({
      prompt_tokens: 323,
      completion_tokens: 100,
      total_tokens: 423,
      prompt_tokens_details: { cached_tokens: 323 },
    });
  });

  test("a message_delta carrying only output_tokens keeps the start frame's input counters (#1578 C)", async () => {
    const sse = [
      "event: message_start",
      'data: {"type":"message_start","message":{"id":"m","model":"k3.1-pro","usage":{"input_tokens":716,"cache_creation_input_tokens":0,"cache_read_input_tokens":45729,"output_tokens":0}}}',
      "",
      "event: message_delta",
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":237}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
      "",
    ].join("\n");
    const out = await drainOpenAIStream(createOpenAIChatStreamFromAnthropic(sseResponse(sse)));
    expect(out.chunks[out.chunks.length - 1].usage).toEqual({
      prompt_tokens: 46445,
      completion_tokens: 237,
      total_tokens: 46682,
      prompt_tokens_details: { cached_tokens: 45729 },
    });
  });

  const TOOL_SSE = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"m","model":"glm-5.2","usage":{"input_tokens":3,"output_tokens":0}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call_1","name":"list"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"/tmp\\"}"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join("\n");

  test("tool_use stream → tool_calls opener + argument fragments + finish tool_calls", async () => {
    const out = await drainOpenAIStream(createOpenAIChatStreamFromAnthropic(sseResponse(TOOL_SSE)));
    const toolOpener = out.chunks.find((c) => c.choices[0].delta.tool_calls?.length);
    expect(toolOpener.choices[0].delta.tool_calls[0]).toMatchObject({
      index: 0,
      id: "call_1",
      type: "function",
      function: { name: "list", arguments: "" },
    });
    const argFragments = out.chunks
      .filter((c) => c.choices[0].delta.tool_calls?.[0]?.function?.arguments)
      .map((c) => c.choices[0].delta.tool_calls[0].function.arguments)
      .join("");
    expect(argFragments).toBe('{"path":"/tmp"}');
    const terminal = out.chunks[out.chunks.length - 1];
    expect(terminal.choices[0].finish_reason).toBe("tool_calls");
  });

  const THINKING_SSE = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"m","model":"m","usage":{"input_tokens":1,"output_tokens":0}}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"deducing"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"answer"}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join("\n");

  test("thinking_delta → reasoning_content in chunk delta", async () => {
    const out = await drainOpenAIStream(createOpenAIChatStreamFromAnthropic(sseResponse(THINKING_SSE)));
    const reasoning = out.chunks
      .map((c) => c.choices[0].delta.reasoning_content ?? "")
      .join("");
    expect(reasoning).toBe("deducing");
    const text = out.chunks.map((c) => c.choices[0].delta.content ?? "").join("");
    expect(text).toBe("answer");
  });

  test("degrades cleanly on an empty/missing body (never hangs)", async () => {
    const resp = new Response(null);
    const out = await drainOpenAIStream(createOpenAIChatStreamFromAnthropic(resp, "glm-5.2"));
    expect(out.done).toBe(true);
    expect(out.chunks.length).toBeGreaterThanOrEqual(1);
    expect(out.chunks[out.chunks.length - 1].choices[0].finish_reason).toBe("stop");
  });

  test("malformed stream still terminates with [DONE]", async () => {
    const resp = sseResponse("not valid sse at all {{{");
    const out = await drainOpenAIStream(createOpenAIChatStreamFromAnthropic(resp, "m"));
    expect(out.done).toBe(true);
  });
});

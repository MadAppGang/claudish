/**
 * How the Anthropic passthrough ends a stream the provider broke: an in-stream
 * error event, a dropped socket, or a body that just stops. Claude Code runs every
 * tool block that was closed, keeps text only under a real ending, and stops the
 * turn on an error that follows a finished block, so each state needs its own ending.
 */

import { describe, expect, test } from "bun:test";
import { sseResponseToJson } from "../collect-sse-message.js";
import { createAnthropicPassthroughStream } from "./anthropic-sse.js";

const ctx: any = { body: (stream: any, init: any) => new Response(stream, init) };
const encoder = new TextEncoder();

const frame = (data: { type: string; [key: string]: unknown }) =>
  `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const START = frame({
  type: "message_start",
  message: { id: "msg_up", role: "assistant", content: [], usage: { input_tokens: 12 } },
});
const open = (index: number, content_block: unknown) =>
  frame({ type: "content_block_start", index, content_block });
const openText = (index: number) => open(index, { type: "text", text: "" });
const openThinking = (index: number) => open(index, { type: "thinking", thinking: "" });
const openTool = (index: number) =>
  open(index, { type: "tool_use", id: `toolu_${index}`, name: "Bash", input: {} });
const delta = (index: number, value: unknown) =>
  frame({ type: "content_block_delta", index, delta: value });
const text = (index: number, value: string) => delta(index, { type: "text_delta", text: value });
const thinking = (index: number, value: string) =>
  delta(index, { type: "thinking_delta", thinking: value });
const json = (index: number, value: string) =>
  delta(index, { type: "input_json_delta", partial_json: value });
const stop = (index: number) => frame({ type: "content_block_stop", index });
const messageDelta = (stop_reason: string) =>
  frame({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 9 } });
const MESSAGE_STOP = frame({ type: "message_stop" });
const errorEvent = (error: unknown) => frame({ type: "error", error });

const CUT_CALL = '{"command":"rm -rf /tmp/x';
const WHOLE_CALL = '{"command":"ls"}';

/** The frames one per read, then a clean end of the body or a socket error. */
function upstream(frames: string[], ending: "close" | "drop"): Response {
  let i = 0;
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (i < frames.length) controller.enqueue(encoder.encode(frames[i++]));
          else if (ending === "close") controller.close();
          else controller.error(new Error("The socket connection was closed unexpectedly"));
        },
      },
      { highWaterMark: 0 }
    )
  );
}

interface Replay {
  /** One token per event the client gets; pings are left out. */
  events: string[];
  failures: Array<[string, string]>;
  /** The order of the failure record and the usage report. */
  calls: string[];
  raw: string;
}

async function replay(
  frames: string[],
  ending: "close" | "drop" = "close",
  filterThinking = false
): Promise<Replay> {
  const failures: Array<[string, string]> = [];
  const calls: string[] = [];
  const raw = await createAnthropicPassthroughStream(ctx, upstream(frames, ending), {
    modelName: "k3",
    adapter: { shouldFilterThinking: () => filterThinking } as any,
    onTokenUpdate: () => calls.push("usage"),
    onApiError: (code, message) => {
      calls.push("failure");
      failures.push([code, message]);
    },
  }).text();
  const events = raw
    .split("\n\n")
    .flatMap((part) => part.split("\n").filter((line) => line.startsWith("data:")))
    .map((line) => JSON.parse(line.slice(5)))
    .filter((data) => data.type !== "ping")
    .map((data) => {
      if (data.type === "content_block_start")
        return `open${data.index}:${data.content_block.type}`;
      if (data.type === "content_block_delta") return `delta${data.index}`;
      if (data.type === "content_block_stop") return `stop${data.index}`;
      if (data.type === "message_delta") return `end:${data.delta.stop_reason}`;
      if (data.type === "error") return `error:${data.error.type}:${data.error.message}`;
      return data.type;
    });
  return { events, failures, calls, raw };
}

const TAIL = (reason: string) => [`end:${reason}`, "message_stop"];

for (const filterThinking of [false, true]) {
  describe(`broken stream, thinking filter ${filterThinking ? "on" : "off"}`, () => {
    const run = (frames: string[], ending?: "close" | "drop") =>
      replay(frames, ending, filterThinking);

    for (const ending of ["close", "drop"] as const) {
      test(`${ending} with visible text: the text is closed and the turn is cut off`, async () => {
        const open = await run([START, openText(0), text(0, "long answer ")], ending);
        expect(open.events).toEqual([
          "message_start",
          "open0:text",
          "delta0",
          "stop0",
          ...TAIL("max_tokens"),
        ]);
        expect(open.failures).toHaveLength(1);
        const closed = await run([START, openText(0), text(0, "long answer "), stop(0)], ending);
        expect(closed.events).toEqual(open.events);
      });

      test(`${ending} before any output: an api_error, never an empty answer`, async () => {
        for (const frames of [[], [START], [START, openText(0)]]) {
          const r = await run(frames, ending);
          expect(r.events.at(-1)).toMatch(/^error:api_error:./);
          expect(r.events).not.toContain("message_stop");
          expect(r.failures).toHaveLength(1);
        }
      });

      test(`${ending} inside the only tool call: the call is never closed`, async () => {
        const r = await run([START, openTool(0), json(0, CUT_CALL)], ending);
        expect(r.events.slice(0, 3)).toEqual(["message_start", "open0:tool_use", "delta0"]);
        expect(r.events).toHaveLength(4);
        expect(r.events[3]).toMatch(/^error:api_error:/);
      });

      test(`${ending} inside a tool call after text: max_tokens, the call stays open`, async () => {
        const r = await run(
          [START, openText(0), text(0, "ok"), stop(0), openTool(1), json(1, CUT_CALL)],
          ending
        );
        expect(r.events).not.toContain("stop1");
        expect(r.events.slice(-2)).toEqual(TAIL("max_tokens"));
      });

      test(`${ending} after a complete tool call: tool_use`, async () => {
        const r = await run([START, openTool(0), json(0, WHOLE_CALL), stop(0)], ending);
        expect(r.events.slice(-3)).toEqual(["stop0", ...TAIL("tool_use")]);
        expect(r.failures).toHaveLength(1);
      });

      test(`${ending} after the provider's stop reason: only message_stop is added`, async () => {
        const r = await run(
          [START, openText(0), text(0, "done"), stop(0), messageDelta("end_turn")],
          ending
        );
        expect(r.events.slice(-3)).toEqual(["stop0", ...TAIL("end_turn")]);
        expect(r.failures).toEqual([]);
      });
    }

    test("white space in an open block is nothing: the client asks again", async () => {
      const r = await run([START, openText(0), text(0, "\n \n")]);
      expect(r.events.slice(0, -1)).toEqual(["message_start", "open0:text", "delta0"]);
      expect(r.events.at(-1)).toMatch(/^error:api_error:/);
    });

    test("white space in a closed block cuts the turn off: an error there would stop the session", async () => {
      const r = await run([START, openText(0), text(0, "\n"), stop(0), openTool(1)]);
      expect(r.events.slice(-2)).toEqual(TAIL("max_tokens"));
    });

    test("a call cut at the output limit stays open although the provider stops it", async () => {
      const cut = [START, openTool(0), json(0, CUT_CALL), stop(0)];
      const alone = await run([...cut, messageDelta("max_tokens"), MESSAGE_STOP]);
      expect(alone.events).toEqual([
        "message_start",
        "open0:tool_use",
        "delta0",
        ...TAIL("max_tokens"),
      ]);
      expect(alone.failures).toEqual([]);
      // A ping between the two decides nothing.
      const pinged = await run([
        ...cut,
        frame({ type: "ping" }),
        messageDelta("max_tokens"),
        MESSAGE_STOP,
      ]);
      expect(pinged.events).toEqual(alone.events);
      // The provider breaks before it says why the turn ended.
      const dropped = await run(cut, "drop");
      expect(dropped.events).not.toContain("stop0");
      expect(dropped.events.at(-1)).toMatch(/^error:api_error:/);
    });

    test("bad JSON in a turn that did not hit a limit is closed, in the provider's order", async () => {
      const frames = [START, openTool(0), json(0, CUT_CALL), stop(0)];
      const last = await run([...frames, messageDelta("tool_use"), MESSAGE_STOP]);
      expect(last.raw).toEndWith(
        [...frames.slice(1), messageDelta("tool_use"), MESSAGE_STOP].join("")
      );
      const more = await run([
        ...frames,
        openText(1),
        text(1, "ok"),
        stop(1),
        messageDelta("max_tokens"),
        MESSAGE_STOP,
      ]);
      expect(more.events.slice(1, 5)).toEqual(["open0:tool_use", "delta0", "stop0", "open1:text"]);
    });

    test("at the output limit a call whose arguments parse, or that has none, is closed", async () => {
      for (const args of [[json(0, WHOLE_CALL)], []]) {
        const r = await run([
          START,
          openTool(0),
          ...args,
          stop(0),
          messageDelta("max_tokens"),
          MESSAGE_STOP,
        ]);
        expect(r.events).toContain("stop0");
      }
    });

    test("a complete call beside an unfinished one: tool_use, the unfinished stays open", async () => {
      const r = await run(
        [START, openTool(0), json(0, CUT_CALL), openTool(1), json(1, WHOLE_CALL), stop(1)],
        "drop"
      );
      expect(r.events).not.toContain("stop0");
      expect(r.events.slice(-3)).toEqual(["stop1", ...TAIL("tool_use")]);
    });

    test("text left open under a later open call is closed by its own index", async () => {
      const r = await run(
        [START, openText(0), text(0, "ok"), openTool(1), json(1, CUT_CALL)],
        "drop"
      );
      expect(r.events.filter((e) => e.startsWith("stop"))).toEqual(["stop0"]);
      expect(r.events.slice(-2)).toEqual(TAIL("max_tokens"));
    });

    test("a transient error event after text keeps the text and records the provider's type", async () => {
      const r = await run([
        START,
        openText(0),
        text(0, "long answer "),
        errorEvent({ type: "overloaded_error", message: "busy" }),
      ]);
      expect(r.events.slice(-3)).toEqual(["stop0", ...TAIL("max_tokens")]);
      expect(r.failures).toEqual([["overloaded_error", "busy"]]);
    });

    test.each([
      [{ type: "overloaded_error", message: "m" }, "overloaded_error"],
      [{ type: "rate_limit_error", message: "m" }, "rate_limit_error"],
      [{ type: "api_error", message: "m" }, "api_error"],
      [{ type: "made_up", message: "m" }, "api_error"],
      [{ code: "1305", message: "m" }, "api_error"],
    ])("error event before output: %p is sent as %s", async (error, type) => {
      const r = await run([START, errorEvent(error)]);
      expect(r.events).toEqual(["message_start", `error:${type}:m`]);
      expect(r.failures).toEqual([[type, "m"]]);
    });

    test.each([
      { type: "invalid_request_error", message: "m" },
      { type: "permission_error", message: "m" },
      { type: "content_filter", message: "m" },
      { type: "authentication_error", message: "m" },
      { type: "billing_error", message: "m" },
      { type: "api_error", code: "insufficient_quota", message: "m" },
      { type: "error", code: 404, message: "m" },
    ])("terminal error %p ends as invalid_request_error after a finished block", async (error) => {
      const before = await run([START, errorEvent(error)]);
      expect(before.events).toEqual([
        "message_start",
        "open0:text",
        "stop0",
        "error:invalid_request_error:m",
      ]);
      const after = await run([START, openText(0), text(0, "part"), errorEvent(error)]);
      expect(after.events).toEqual([
        "message_start",
        "open0:text",
        "delta0",
        "stop0",
        "error:invalid_request_error:m",
      ]);
    });

    test("a terminal error beside a complete tool call ends as tool_use", async () => {
      const r = await run([
        START,
        openTool(0),
        json(0, WHOLE_CALL),
        stop(0),
        errorEvent({ type: "invalid_request_error", message: "m" }),
      ]);
      expect(r.events.slice(-2)).toEqual(TAIL("tool_use"));
      expect(r.failures).toEqual([["invalid_request_error", "m"]]);
    });

    test("the failure is recorded before the usage report, which closes the turn's record", async () => {
      const cut = await run([START, openText(0), text(0, "ok")], "drop");
      expect(cut.calls).toEqual(["failure", "usage"]);
      const refused = await run([START, errorEvent({ type: "api_error", message: "m" })]);
      expect(refused.calls).toEqual(["failure", "usage"]);
    });
  });
}

test("hidden thinking is not output: a drop after it is an api_error", async () => {
  const r = await replay([START, openThinking(0), thinking(0, "hm"), stop(0)], "drop", true);
  expect(r.events).toHaveLength(2);
  expect(r.events[1]).toMatch(/^error:api_error:/);
});

describe("the last line of a body that has no line break", () => {
  test("an error frame is read", async () => {
    const last = errorEvent({ type: "overloaded_error", message: "busy" }).trimEnd();
    const r = await replay([START, last]);
    expect(r.events).toEqual(["message_start", "error:overloaded_error:busy"]);
  });

  test("message_stop is forwarded as a whole event, so the turn is complete", async () => {
    const r = await replay([
      START,
      openText(0),
      text(0, "done"),
      stop(0),
      messageDelta("end_turn"),
      frame({ type: "message_stop" }).trimEnd(),
    ]);
    expect(r.events.slice(-2)).toEqual(TAIL("end_turn"));
    expect(r.raw.endsWith("\n\n")).toBe(true);
    expect(r.failures).toEqual([]);
  });

  test("half a frame is dropped, not forwarded", async () => {
    const r = await replay([START, openText(0), text(0, "ok"), 'event: x\ndata: {"type":"conte']);
    expect(r.raw).not.toContain('"conte\n');
    expect(r.events.slice(-2)).toEqual(TAIL("max_tokens"));
  });
});

describe("the non-streamed form", () => {
  const asJson = async (frames: string[], ending: "close" | "drop") => {
    const sse = createAnthropicPassthroughStream(ctx, upstream(frames, ending), {
      modelName: "k3",
    });
    const response = await sseResponseToJson(sse, "k3");
    return { status: response.status, body: (await response.json()) as any };
  };

  test("a truncated call is not turned into a call with empty input", async () => {
    const r = await asJson(
      [START, openText(0), text(0, "ok"), stop(0), openTool(1), json(1, CUT_CALL)],
      "drop"
    );
    expect(r.status).toBe(200);
    expect(r.body.content).toEqual([{ type: "text", text: "ok" }]);
    expect(r.body.stop_reason).toBe("max_tokens");
  });

  test("a stream with no output is an error, not an empty answer", async () => {
    for (const ending of ["close", "drop"] as const) {
      const r = await asJson([START], ending);
      expect(r.status).toBe(500);
      expect(r.body.error.type).toBe("api_error");
    }
  });
});

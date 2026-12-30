// Code mode (`openai-codex`) builds the Responses `input` from Claude Code's own
// messages, not from the converted ones. These tests send content the wire has
// no type for (a `developer` message, an unknown block, an empty text block)
// through `ComposedHandler` and read that `input`. They also check that such
// content breaks neither the lookup of an earlier turn's record nor the resume
// of a suspended script.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { CodexAPIFormat } from "../adapters/codex-api-format.js";
import { clearReasoningCache } from "../adapters/reasoning-cache.js";
import { getCodeModeStores, resetCodeModeStores } from "../code-mode/stores.js";
import { toolResultText } from "../code-mode/tool-results.js";
import * as logger from "../logger.js";
import { clearCodexModelsMemo } from "../providers/codex-models-discovery.js";
import type { ResolvedConnection } from "../providers/connection-resolver.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { itemEvents, nextInput, readCapture, sseBody } from "../test-helpers/responses-replay.js";
import { ComposedHandler, type ComposedHandlerOptions } from "./composed-handler.js";
import { _resetRefusedControlsForTest } from "./shared/refused-controls.js";

const readData = (path: string) =>
  readFileSync(new URL(`../test-fixtures/${path}`, import.meta.url), "utf8");
const MODELS = JSON.parse(readData("code-mode/codex-models-response.json"));
/** Ends on an exec script that calls `exec_command` twice, then once more. */
const EXEC_TURN = readData("sse-responses/codex-exec-turn1.sse");
/** A text answer. */
const ANSWER_TURN = readData("sse-responses/codex-exec-turn2.sse");
const MODEL = "gpt-6.1-sol";
const ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";

const realFetch = globalThis.fetch;
const handlers: ComposedHandler[] = [];
beforeEach(() => {
  clearCodexModelsMemo();
  resetCodeModeStores();
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  clearCodexModelsMemo();
  for (const handler of handlers.splice(0)) await handler.shutdown();
  resetCodeModeStores();
});

type Message = { role: string; content: unknown };

/** One conversation: each `send` is one request, answered by the next of `answers`. */
function conversation(
  answers: (string | Response)[],
  options: Pick<ComposedHandlerOptions, "connection" | "catalogCachePath" | "modelParams"> = {}
) {
  const sent: any[] = [];
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/codex/models")) return Response.json(MODELS);
    if (url !== ENDPOINT) throw new Error("unexpected request");
    const answer = answers[sent.length];
    sent.push(JSON.parse(String(init?.body)));
    if (answer === undefined) throw new Error("no answer left for this request");
    if (answer instanceof Response) return answer;
    return new Response(answer, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const token = `tok_${crypto.randomUUID().replaceAll("-", "").slice(0, 22)}`;
  const transport = {
    name: "openai-codex",
    displayName: "Codex",
    streamFormat: "openai-responses-sse",
    getEndpoint: () => ENDPOINT,
    getHeaders: async (_request: unknown, binding: any) => ({ ...(binding?.auth?.headers ?? {}) }),
    refreshAuth: async () => ({
      auth: {
        arm: "oauth",
        endpoint: ENDPOINT,
        headers: { Authorization: `Bearer ${token}`, "chatgpt-account-id": "account-content" },
      },
    }),
  } as unknown as ProviderTransport;
  const byModel = new Map<string, ComposedHandler>();
  /** One handler per model, as the proxy keeps them; the login and the session are shared. */
  const handlerFor = (model: string): ComposedHandler => {
    let handler = byModel.get(model);
    if (!handler) {
      handler = new ComposedHandler(transport, `openai-codex@${model}`, model, 0, {
        adapter: new CodexAPIFormat(model),
        codeMode: "on",
        ...options,
      });
      byModel.set(model, handler);
      handlers.push(handler);
    }
    return handler;
  };
  const session = crypto.randomUUID();

  const send = async (messages: Message[], extra: object = {}, model = MODEL) => {
    const handler = handlerFor(model);
    const app = new Hono();
    app.post("/", (c) =>
      handler.handle(c, {
        model,
        stream: true,
        max_tokens: 1000,
        system: "BASE-SYSTEM",
        tools: [
          {
            name: "exec_command",
            description: "Runs a command.",
            input_schema: { type: "object", properties: { cmd: { type: "string" } } },
          },
        ],
        metadata: { user_id: JSON.stringify({ session_id: session }) },
        messages: structuredClone(messages),
        ...extra,
      })
    );
    // At "debug" the handler also logs the last user message.
    const level = spyOn(logger, "getLogLevel").mockReturnValue("info");
    const logged = spyOn(logger, "log");
    try {
      const response = await app.request("/", { method: "POST" });
      const reply = assistantMessage(await response.text());
      return { reply, lines: logged.mock.calls.map((call) => String(call[0])) };
    } finally {
      logged.mockRestore();
      level.mockRestore();
    }
  };
  return { sent, send };
}

/** The assistant message Claude Code keeps from one SSE answer. */
function assistantMessage(sse: string): { role: "assistant"; content: any[] } {
  const blocks: any[] = [];
  const json: string[] = [];
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const event = JSON.parse(line.slice(6));
    if (event.type === "error") throw new Error("the answer is an error event");
    if (event.type === "content_block_start") {
      blocks[event.index] = structuredClone(event.content_block);
      json[event.index] = "";
    } else if (event.type === "content_block_delta") {
      if (event.delta.type === "text_delta") blocks[event.index].text += event.delta.text;
      if (event.delta.type === "input_json_delta") json[event.index] += event.delta.partial_json;
    }
  }
  blocks.forEach((block, i) => {
    if (block?.type === "tool_use") block.input = JSON.parse(json[i] || "{}");
  });
  return { role: "assistant", content: blocks.filter(Boolean) };
}

const toolUses = (message: { content: any[] }) =>
  message.content.filter((block) => block.type === "tool_use");
const resultsFor = (message: { content: any[] }) =>
  toolUses(message).map((use, i) => ({
    type: "tool_result",
    tool_use_id: use.id,
    content: `RESULT-${use.id.slice(-1)}-${i}`,
  }));

/** The input items that hold `marker`. */
const itemsWith = (input: any[], marker: string) =>
  input.filter((item) => JSON.stringify(item).includes(marker));
const notSentLines = (lines: string[]) => lines.filter((line) => line.includes("not sent:"));

const FIRST_USER: Message = {
  role: "user",
  content: [
    { type: "text", text: "USER-TEXT-MARK" },
    { type: "something_new", text: "NEW-BLOCK-MARK" },
    { type: "opaque_new", data: "OPAQUE-PAYLOAD-MARK" },
    { type: "text", text: "" },
  ],
};
const DEVELOPER: Message = { role: "developer", content: "DEVELOPER-ROLE-MARK" };

/** The user text of FIRST_USER and DEVELOPER is in `input`, and no part is empty. */
function expectUserContent(input: any[]) {
  const text = JSON.stringify(input);
  const at = ["USER-TEXT-MARK", "NEW-BLOCK-MARK", "DEVELOPER-ROLE-MARK"].map((m) =>
    text.indexOf(m)
  );
  expect({ missing: at.includes(-1), at }).toEqual({
    missing: false,
    at: [...at].sort((a, b) => a - b),
  });
  for (const marker of ["NEW-BLOCK-MARK", "DEVELOPER-ROLE-MARK"]) {
    expect(itemsWith(input, marker).map((item) => item.role)).toEqual(["user"]);
  }
  expect(text).not.toContain('"text":""');
  expect(text).not.toContain("OPAQUE-PAYLOAD-MARK");
}

describe("code mode: content the wire has no type for", () => {
  test("a developer message, an unknown block and an empty text block in one request", async () => {
    const { sent, send } = conversation([ANSWER_TURN]);
    const { lines } = await send([FIRST_USER, DEVELOPER]);
    expect(sent).toHaveLength(1);
    // The exec tool shows that this body is a code-mode one.
    expect(JSON.stringify(sent[0])).toContain('"name":"exec"');
    expectUserContent(sent[0].input);
    expect(notSentLines(lines)).toHaveLength(1);
    expect(notSentLines(lines)[0]).toContain("opaque_new x1");
    expect(lines.filter((line) => line.includes("OPAQUE-PAYLOAD-MARK"))).toEqual([]);
  }, 20_000);

  test("the next request finds the record of the turn that answered such content", async () => {
    const { sent, send } = conversation([ANSWER_TURN, ANSWER_TURN]);
    const opening = [FIRST_USER, DEVELOPER];
    const { reply } = await send(opening);
    const lookup = spyOn(getCodeModeStores().turns, "get");
    try {
      await send([...opening, reply, { role: "user", content: "NEXT-TURN" }]);
      const found = lookup.mock.results.map((result) => (result.value as any)?.items?.length ?? 0);
      expect(found).toEqual([1]);
    } finally {
      lookup.mockRestore();
    }
    expect(sent).toHaveLength(2);
    // The record's items are replayed after exactly what the first request sent.
    expect(sent[1].input.slice(0, sent[0].input.length)).toEqual(sent[0].input);
    expectUserContent(sent[1].input);
    expect(JSON.stringify(sent[1].input)).toContain("NEXT-TURN");
  }, 20_000);

  test("a suspended script resumes with a developer message after its results", async () => {
    const { sent, send } = conversation([EXEC_TURN, ANSWER_TURN]);
    const messages: Message[] = [FIRST_USER, DEVELOPER];
    const first = (await send(messages)).reply;
    expect(toolUses(first)).toHaveLength(2);

    messages.push(
      first,
      {
        role: "user",
        content: [
          ...resultsFor(first),
          { type: "something_new", text: "BESIDE-RESULTS-MARK" },
          { type: "text", text: "" },
        ],
      },
      { role: "developer", content: "AFTER-RESULTS-MARK" }
    );
    const second = (await send(messages)).reply;
    // The script ran on to its third call with no upstream request.
    expect(toolUses(second)).toHaveLength(1);
    expect(sent).toHaveLength(1);

    messages.push(second, { role: "user", content: resultsFor(second) });
    await send(messages);
    expect(sent).toHaveLength(2);
    const { input } = sent[1];
    const outputs = input.filter((item: any) => item.type === "custom_tool_call_output");
    expect(outputs).toHaveLength(1);
    expect(JSON.stringify(outputs[0])).toContain("Script completed");
    expectUserContent(input);
    expect(itemsWith(input, "BESIDE-RESULTS-MARK")).toHaveLength(1);
    expect(itemsWith(input, "AFTER-RESULTS-MARK")).toHaveLength(1);
  }, 20_000);

  test("thinking is counted only in a message that has no turn record", async () => {
    const { send } = conversation([ANSWER_TURN, ANSWER_TURN]);
    const thinking = { type: "thinking", thinking: "THINKING-MARK", signature: "sig" };
    const opening: Message[] = [
      { role: "user", content: "ask" },
      { role: "assistant", content: [thinking, { type: "text", text: "from another process" }] },
      { role: "user", content: "ask again" },
    ];
    const first = await send(opening);
    const second = await send([
      ...opening,
      { role: "assistant", content: [thinking, ...first.reply.content] },
      { role: "user", content: "and again" },
    ]);
    for (const { lines } of [first, second]) {
      expect(notSentLines(lines)).toHaveLength(1);
      expect(notSentLines(lines)[0]).toContain("thinking x1");
      expect(lines.filter((line) => line.includes("THINKING-MARK"))).toEqual([]);
    }
  }, 20_000);
});

describe("code mode: a classic request after a script", () => {
  test("the script's encrypted reasoning is replayed to the same origin and to no other", async () => {
    clearReasoningCache();
    const reasoning = itemEvents(
      readCapture("muse-wonder-full-1.0-commentary-then-call.sse"),
      "reasoning"
    );
    const { send } = conversation([sseBody(reasoning) + EXEC_TURN]);
    const { reply } = await send([{ role: "user", content: "ask" }]);
    const reasoningFor = (origin: string) =>
      nextInput(reply.content, origin).filter((item) => item.type === "reasoning");
    expect(reasoningFor(`openai-codex|${MODEL}`)).toHaveLength(1);
    expect(reasoningFor("openai-codex|gpt-6.1-luna")).toEqual([]);
    clearReasoningCache();
  }, 20_000);
});

describe("code mode: --model-params replaces the model", () => {
  test("the script's encrypted reasoning belongs to the model that was sent, in both shapes", async () => {
    clearReasoningCache();
    const SENT_MODEL = "gpt-5.6-luna";
    const reasoning = itemEvents(
      readCapture("muse-wonder-full-1.0-commentary-then-call.sse"),
      "reasoning"
    );
    const liteRefused = Response.json(
      { error: { message: "Unsupported parameter: reasoning.context" } },
      { status: 400 }
    );
    // The refused lite request is sent again in the classic shape.
    const { sent, send } = conversation([liteRefused, sseBody(reasoning) + EXEC_TURN], {
      modelParams: { model: SENT_MODEL },
    });
    const { reply } = await send([{ role: "user", content: "ask" }]);
    expect(sent.map((body) => [body.model, body.reasoning?.context !== undefined])).toEqual([
      [SENT_MODEL, true],
      [SENT_MODEL, false],
    ]);
    const reasoningFor = (origin: string) =>
      nextInput(reply.content, origin).filter((item) => item.type === "reasoning");
    expect(reasoningFor(`openai-codex|${SENT_MODEL}`)).toHaveLength(1);
    expect(reasoningFor(`openai-codex|${MODEL}`)).toEqual([]);
    clearReasoningCache();
  }, 20_000);
});

describe("code mode: a switch between two models of one account", () => {
  const OTHER_MODEL = "gpt-6-luna";
  /** A captured turn with a captured reasoning item of its own in front. */
  const withReasoning = (value: string, turn: string) =>
    sseBody(
      itemEvents(readCapture("muse-wonder-full-1.0-commentary-then-call.sse"), "reasoning")
    ).replaceAll("ENCRYPTED_REASONING_PLACEHOLDER", value) + turn;
  const encryptedIn = (input: any[]) =>
    input.flatMap((item) => (item.encrypted_content ? [item.encrypted_content] : []));
  const phasesIn = (input: any[]) => input.flatMap((item) => (item.phase ? [item.phase] : []));
  const callIds = (input: any[], type: string) =>
    input.filter((item) => item.type === type).map((item) => item.call_id);

  test("each model gets only its own encrypted reasoning and phase, and every script", async () => {
    const { sent, send } = conversation([
      withReasoning("A-ANSWER", ANSWER_TURN),
      withReasoning("A-SCRIPT", EXEC_TURN),
      withReasoning("B-ANSWER", ANSWER_TURN),
      ANSWER_TURN,
    ]);
    const messages: Message[] = [{ role: "user", content: "ask" }];
    messages.push((await send(messages)).reply, { role: "user", content: "read the files" });
    // The script blocks twice; its second batch comes back with no upstream request.
    for (let batch = 0; batch < 2; batch++) {
      const { reply } = await send(messages);
      messages.push(reply, { role: "user", content: resultsFor(reply) });
    }
    expect(sent).toHaveLength(2);

    messages.push((await send(messages, {}, OTHER_MODEL)).reply, {
      role: "user",
      content: "go on",
    });
    await send(messages);
    expect(sent.map((body) => body.model)).toEqual([MODEL, MODEL, OTHER_MODEL, MODEL]);

    const other = sent[2].input;
    expect(encryptedIn(other)).toEqual([]);
    expect(phasesIn(other)).toEqual([]);
    expect(callIds(other, "custom_tool_call")).toHaveLength(1);
    expect(callIds(other, "custom_tool_call_output")).toEqual(callIds(other, "custom_tool_call"));

    const back = sent[3].input;
    expect(encryptedIn(back)).toEqual(["A-ANSWER", "A-SCRIPT"]);
    expect(phasesIn(back)).toEqual(["final_answer", "commentary"]);
    expect(callIds(back, "custom_tool_call_output")).toEqual(callIds(back, "custom_tool_call"));
    // The first model's earlier request is an exact prefix of this one.
    expect(JSON.stringify(back.slice(0, sent[1].input.length))).toBe(JSON.stringify(sent[1].input));
  }, 20_000);
});

describe("code mode: failed tool results", () => {
  const orphan = (id: string, content: unknown, failed: boolean) => ({
    type: "tool_result",
    tool_use_id: id,
    content,
    ...(failed && { is_error: true }),
  });

  test("a failed result that answers no call says so, a good one does not", async () => {
    const { sent, send } = conversation([ANSWER_TURN]);
    await send([
      {
        role: "user",
        content: [
          orphan("toolu_gone_1", "boom", true),
          orphan("toolu_gone_2", [], true),
          orphan("toolu_gone_3", "fine", false),
          { type: "text", text: "go on" },
        ],
      },
    ]);
    const texts = sent[0].input.flatMap((item: any) =>
      item.role === "user" ? item.content.map((part: any) => part.text) : []
    );
    expect(texts).toEqual([
      "[Tool Result]: [Tool error] boom",
      "[Tool Result]: [Tool error] The call failed and returned no text.",
      "[Tool Result]: fine",
      "go on",
    ]);
  }, 20_000);

  test("a result written because the session ended is still recognized", async () => {
    const { sent, send } = conversation([EXEC_TURN, ANSWER_TURN]);
    const opening: Message[] = [{ role: "user", content: "ask" }];
    const { reply } = await send(opening);
    // The process that ran the script is gone, and so is its record.
    resetCodeModeStores();
    const ended =
      "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown.]";
    await send([
      ...opening,
      reply,
      {
        role: "user",
        content: toolUses(reply).map((use) => orphan(use.id, ended, true)),
      },
      { role: "assistant", content: [{ type: "text", text: "No response requested." }] },
      { role: "user", content: "go on" },
    ]);
    const outputs = sent[1].input.filter((item: any) => item.type === "custom_tool_call_output");
    expect(outputs).toHaveLength(1);
    const output = JSON.stringify(outputs[0]);
    expect(output).toContain("the session ended before these calls' results were recorded");
    expect(output).toContain("rejected:");
    expect(output).not.toContain("[Tool error]");
  }, 20_000);
});

describe("code mode: a split tool round", () => {
  test("its input is built from the messages as Claude Code sent them", async () => {
    const { sent, send } = conversation([ANSWER_TURN]);
    const call = (id: string) => ({
      type: "tool_use",
      id,
      name: "exec_command",
      input: { cmd: id },
    });
    const result = (id: string, content: string) => ({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content }],
    });
    await send([
      { role: "user", content: "GO" },
      { role: "assistant", content: [call("toolu_a"), call("toolu_b"), call("toolu_c")] },
      result("toolu_b", "RESULT-B"),
      { role: "user", content: "MID" },
      result("toolu_a", "RESULT-A"),
    ]);
    // The developer items (tools, instructions) are the same for every history.
    const history = sent[0].input.filter((item: any) => item.role !== "developer");
    expect(history).toMatchInlineSnapshot(`
      [
        {
          "content": [
            {
              "text": "GO",
              "type": "input_text",
            },
          ],
          "role": "user",
          "type": "message",
        },
        {
          "call_id": "call_6c1995410172e5bef27aff1742600f25",
          "input": 
      "const r = await Promise.allSettled([
        tools.exec_command({"cmd":"toolu_a"}),
        tools.exec_command({"cmd":"toolu_b"}),
        tools.exec_command({"cmd":"toolu_c"})
      ]);
      for (const x of r) text(x.status === "fulfilled" ? x.value : "Error: " + x.reason);"
      ,
          "name": "exec",
          "type": "custom_tool_call",
        },
        {
          "call_id": "call_6c1995410172e5bef27aff1742600f25",
          "output": [
            {
              "text": 
      "Script completed
      Wall time unknown
      Output:
      "
      ,
              "type": "input_text",
            },
            {
              "text": "RESULT-A",
              "type": "input_text",
            },
            {
              "text": "RESULT-B",
              "type": "input_text",
            },
            {
              "text": "Error: no tool_result returned",
              "type": "input_text",
            },
          ],
          "type": "custom_tool_call_output",
        },
        {
          "content": [
            {
              "text": "MID",
              "type": "input_text",
            },
          ],
          "role": "user",
          "type": "message",
        },
      ]
    `);
  }, 20_000);
});

describe("code mode: a PDF is always a note", () => {
  const NOTE = "[document omitted: this model does not accept document input]";
  const pdf = {
    type: "document",
    title: "TITLE-MARK.pdf",
    source: { type: "base64", media_type: "application/pdf", data: "UERGLURBVEE=" },
  };

  for (const inputModalities of [["text", "file"], ["text"]]) {
    test(`the model's input is ${inputModalities.join(" and ")}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "code-mode-documents-"));
      try {
        const catalogCachePath = join(dir, "catalog.json");
        writeFileSync(
          catalogCachePath,
          JSON.stringify({
            version: 3,
            catalogGenerationId: "documents-test",
            lastUpdated: new Date().toISOString(),
            entries: [{ modelId: MODEL, aliases: [], inputModalities }],
            models: [],
            plans: [],
          })
        );
        const connection: ResolvedConnection = {
          provider: "openai-codex",
          modelId: MODEL,
          externalModelId: MODEL,
          generationId: "documents-test",
          route: { routeId: "documents-test", routeProfileId: "test" },
          profile: { kind: "direct", apis: { responses: { baseUrl: ENDPOINT } } },
          wire: {
            status: "known",
            api: "responses",
            tokenParam: { status: "not_applicable" },
            toolsWithReasoning: "ok",
            reasoning: { status: "not_applicable" },
            speed: { status: "not_applicable" },
            evidence: [],
          },
        };
        const { sent, send } = conversation([ANSWER_TURN], { connection, catalogCachePath });
        const call = { type: "tool_use", id: "toolu_a", name: "exec_command", input: { cmd: "a" } };
        const { lines } = await send([
          { role: "user", content: [{ type: "text", text: "SEE" }, pdf] },
          { role: "assistant", content: [call] },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_a", content: [pdf] },
              { type: "tool_result", tool_use_id: "toolu_gone", content: [pdf], is_error: true },
            ],
          },
        ]);
        const { input } = sent[0];
        const body = JSON.stringify(input);
        expect(body).toContain('"name":"exec"');
        expect(body).not.toMatch(/UERGLURBVEE|TITLE-MARK|input_file/);
        expect(lines.filter((l) => /UERGLURBVEE|TITLE-MARK/.test(l))).toEqual([]);
        const users = input.filter((item: any) => item.role === "user");
        expect(users.map((item: any) => item.content.map((p: any) => p.text))).toEqual([
          ["SEE", NOTE],
          [`[Tool Result]: [Tool error] ${NOTE}`],
        ]);
        const output = input.find((item: any) => item.type === "custom_tool_call_output");
        expect(output.output.at(-1)).toEqual({ type: "input_text", text: NOTE });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20_000);
  }
});

describe("code mode: one PDF object as the content of a tool result", () => {
  test("it is a note, for a good, a failed and an unanswered result", async () => {
    const pdf = {
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "UERGLURBVEE=" },
    };
    const { sent, send } = conversation([ANSWER_TURN]);
    const call = (id: string) => ({ type: "tool_use", id, name: "exec_command", input: {} });
    await send([
      { role: "user", content: "GO" },
      { role: "assistant", content: [call("toolu_a"), call("toolu_b")] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_a", content: pdf },
          { type: "tool_result", tool_use_id: "toolu_b", content: pdf, is_error: true },
          { type: "tool_result", tool_use_id: "toolu_gone", content: pdf },
        ],
      },
    ]);
    const NOTE = "[document omitted: this model does not accept document input]";
    const body = JSON.stringify(sent[0].input);
    expect(body).not.toContain("UERGLURBVEE");
    const output = sent[0].input.find((item: any) => item.type === "custom_tool_call_output");
    expect(output.output.slice(1).map((p: any) => p.text)).toEqual([NOTE, `Error: ${NOTE}`]);
    expect(body).toContain(`[Tool Result]: ${NOTE}`);
  }, 20_000);

  test("the reader of a result takes it as a list of one", () => {
    const block = (content: unknown) =>
      toolResultText({ type: "tool_result", tool_use_id: "a", content } as any);
    expect(block({ type: "document", source: { type: "base64", data: "UERGLURBVEE=" } })).toBe(
      "[document omitted: this model does not accept document input]"
    );
    expect(block({ type: "row", n: 7 })).toBe('{"type":"row","n":7}');
  });
});

describe("code mode: a refused control and a refused lite shape in one turn", () => {
  test("the classic body does not bring the refused control back", async () => {
    _resetRefusedControlsForTest();
    const refusal = (message: string) => Response.json({ error: { message } }, { status: 400 });
    const { sent, send } = conversation([
      refusal("Unsupported parameter: 'top_p'"),
      refusal("reasoning.context is not supported"),
      ANSWER_TURN,
    ]);
    try {
      await send([{ role: "user", content: "GO" }], {
        top_p: 0.4,
        output_config: { effort: "high" },
      });
      expect(sent.map((body) => body.top_p)).toEqual([0.4, undefined, undefined]);
      expect(sent.map((body) => body.tools !== undefined)).toEqual([false, false, true]);
    } finally {
      _resetRefusedControlsForTest();
    }
  }, 20_000);
});

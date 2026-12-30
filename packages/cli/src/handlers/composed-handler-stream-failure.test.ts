/**
 * A provider stream on the chat or the Gemini wire that breaks after visible text ends
 * for the client as a cut-off answer, and is still recorded as a failed request.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");

const scratch = mkdtempSync(join(tmpdir(), "claudish-stream-failure-"));
const testEnv: Record<string, string> = {
  HOME: join(scratch, "home"),
  CLAUDE_CONFIG_DIR: join(scratch, "claude-config"),
  CLAUDISH_DISABLE_KEYCHAIN: "1",
  CLAUDISH_ACCOUNT_STORE: "file",
  CLAUDISH_ACCOUNTS_DIR: join(scratch, "accounts"),
  CLAUDISH_ALLOWANCE_LEDGER: "on",
  CLAUDISH_TOKEN_FILE: join(scratch, "tokens.json"),
};
const savedEnv = Object.keys(testEnv).map((key) => [key, process.env[key]] as const);
Object.assign(process.env, testEnv);
mkdirSync(testEnv.HOME, { recursive: true });

const { DefaultAPIFormat } = await import("../adapters/base-api-format.js");
const { GeminiAPIFormat } = await import("../adapters/gemini-api-format.js");
const { ComposedHandler } = await import("./composed-handler.js");
const { flushUsageLedger } = await import("../auth/accounts/ledger/ledger-writer.js");
const { SINGLE_LOGIN_LEDGER_PROVIDERS } = await import("../auth/accounts/ledger/ledger-row.js");
type ProviderTransport = import("../providers/transport/types.js").ProviderTransport;
type Context = import("hono").Context;

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const chat = (delta: unknown, finish_reason: string | null) =>
  frame({ choices: [{ delta, finish_reason }] });
const gemini = (candidate: unknown) => frame({ candidates: [candidate] });

/** Per wire: a stream that breaks after text, and the frame that would have ended it. */
const WIRES = {
  "openai-sse": {
    Format: DefaultAPIFormat,
    cut: chat({ content: "half an answer" }, null),
    ending: chat({}, "stop"),
  },
  "gemini-sse": {
    Format: GeminiAPIFormat,
    cut: gemini({ content: { parts: [{ text: "half an answer" }] } }),
    ending: gemini({ finishReason: "STOP" }),
  },
};
type Wire = keyof typeof WIRES;

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => {
    const [, wire, whole] = new URL(req.url).pathname.split("/");
    const { cut, ending } = WIRES[wire as Wire];
    return new Response(whole ? cut + ending : cut, {
      headers: { "Content-Type": "text/event-stream" },
    });
  },
});

afterAll(() => {
  upstream.stop(true);
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

function makeContext(): Context {
  const vars = new Map<string, unknown>();
  return {
    get: (key: string) => vars.get(key),
    set: (key: string, value: unknown) => vars.set(key, value),
    req: { header: () => ({}), raw: { headers: new Headers() } },
    header: () => {},
    body: (body: BodyInit | null, init?: ResponseInit) => new Response(body, init),
    json: (body: unknown, status?: number) =>
      new Response(JSON.stringify(body), { status: status ?? 200 }),
  } as unknown as Context;
}

/** The client's answer and the outcome of the request's ledger row. */
async function serve(wire: Wire, path: string, session: string) {
  const transport = {
    name: [...SINGLE_LOGIN_LEDGER_PROVIDERS][0],
    displayName: "Local upstream",
    streamFormat: wire,
    getEndpoint: () => `http://127.0.0.1:${upstream.port}${path}`,
    getHeaders: async () => ({}),
    transformPayload: (payload: unknown) => payload,
  } as unknown as ProviderTransport;
  const handler = new ComposedHandler(transport, "test-model", "test-model", 8080, {
    adapter: new WIRES[wire].Format("test-model"),
  });
  const response = await handler.handle(makeContext(), {
    model: "test-model",
    max_tokens: 64,
    stream: true,
    metadata: { user_id: JSON.stringify({ session_id: session }) },
    messages: [{ role: "user", content: "hello" }],
  });
  const answer = await response.text();
  await flushUsageLedger();
  const raw = join(testEnv.CLAUDISH_ACCOUNTS_DIR, "usage", "raw");
  const outcomes = readdirSync(raw)
    .flatMap((name) => readFileSync(join(raw, name), "utf8").trim().split("\n"))
    .map((line) => JSON.parse(line))
    .filter((row) => row.session === session)
    .map((row) => row.outcome);
  return { answer, outcomes };
}

for (const wire of Object.keys(WIRES) as Wire[]) {
  test(`${wire}: a stream that breaks after visible text is recorded as a failure`, async () => {
    const { answer, outcomes } = await serve(wire, `/${wire}`, `cut-${wire}`);
    expect(answer).toContain("half an answer");
    expect(answer).toContain('"stop_reason":"max_tokens"');
    expect(outcomes).toEqual(["error"]);
  });

  test(`${wire}: the same stream with its ending is recorded as ok`, async () => {
    const { answer, outcomes } = await serve(wire, `/${wire}/whole`, `whole-${wire}`);
    expect(answer).toContain("half an answer");
    expect(answer).toContain('"stop_reason":"end_turn"');
    expect(outcomes).toEqual(["ok"]);
  });
}

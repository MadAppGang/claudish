/**
 * A request a single-login provider of the account verb table serves writes one
 * usage-ledger row for its one account, `default`, with no label, and
 * `claudish stats <provider>` then shows it. A metered provider writes none.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const ENV_KEYS = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
  "CLAUDISH_ALLOWANCE_LEDGER",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, beforeEach, describe, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");

const scratch = mkdtempSync(join(tmpdir(), "claudish-single-login-ledger-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";
process.env.CLAUDISH_ALLOWANCE_LEDGER = "on";

const { GeminiAPIFormat } = await import("../adapters/gemini-api-format.js");
const { ComposedHandler } = await import("./composed-handler.js");
const { flushUsageLedger } = await import("../auth/accounts/ledger/ledger-writer.js");
const { SINGLE_LOGIN_LEDGER_PROVIDERS } = await import("../auth/accounts/ledger/ledger-row.js");
const { statsOutput } = await import("../accounts-cli/views/stats-view.js");
type ProviderTransport = import("../providers/transport/types.js").ProviderTransport;
type Context = import("hono").Context;
type StatsEvent = import("../stats-otlp.js").StatsEvent;

const realFetch = globalThis.fetch;
let accountsDir = "";
let n = 0;

beforeEach(() => {
  accountsDir = join(scratch, `accounts-${++n}`);
  process.env.CLAUDISH_ACCOUNTS_DIR = accountsDir;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const SIGNED_BEARER = "Bearer single-login-access-token-value";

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

function transportNamed(providerName: string): ProviderTransport {
  globalThis.fetch = (async () => {
    const chunk = `data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 },
    })}\n\n`;
    return new Response(chunk, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return {
    name: providerName,
    displayName: providerName,
    streamFormat: "gemini-sse",
    getEndpoint: () => "http://localhost/v1/stream",
    getHeaders: async () => ({ Authorization: SIGNED_BEARER }),
    transformPayload: (p: unknown) => p,
  } as unknown as ProviderTransport;
}

async function serve(providerName: string, model = "test-model-1") {
  const handler = new ComposedHandler(transportNamed(providerName), model, model, 8080, {
    // Without it the Gemini frames would go to the chat parser.
    adapter: new GeminiAPIFormat(model),
  });
  const response = await handler.handle(makeContext(), {
    model,
    max_tokens: 64,
    stream: true,
    metadata: { user_id: JSON.stringify({ session_id: "s-123" }) },
    messages: [{ role: "user", content: "hello" }],
  });
  await response.text();
  await flushUsageLedger();
}

function rawRows(): Record<string, unknown>[] {
  const raw = join(accountsDir, "usage", "raw");
  let names: string[] = [];
  try {
    names = readdirSync(raw);
  } catch {
    return [];
  }
  return names
    .flatMap((name) => readFileSync(join(raw, name), "utf8").trim().split("\n"))
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

describe("single-login providers write usage-ledger rows", () => {
  for (const provider of SINGLE_LOGIN_LEDGER_PROVIDERS) {
    test(`${provider}: one row for the account default, no label, no credential`, async () => {
      await serve(provider);
      const rows = rawRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: "response",
        provider,
        accountId: "default",
        label: null,
        session: "s-123",
        model: "test-model-1",
        outcome: "ok",
        windows: null,
      });
      // The request's billed input, as the handler counted it.
      expect(rows[0]?.inTok).toBeGreaterThan(0);
      expect(rows[0]?.finalInTok).toBeGreaterThan(0);
      const bytes = JSON.stringify(rows);
      expect(bytes).not.toContain("single-login-access-token-value");

      const lines = (await statsOutput(provider, undefined, { json: false })) as string[];
      const text = lines.join("\n");
      expect(text).not.toContain("no usage records yet");
      expect(text).toContain("1 request");
      expect(text).toContain("test-model-1");
    });
  }

  test("StatsEvent has no field for an account, a label or a credential", () => {
    // A field named after any of them fails to compile here.
    type Identity = Extract<
      keyof StatsEvent,
      `${string}label${string}` | `${string}account${string}` | `${string}credential${string}`
    >;
    const noIdentity: [Identity] extends [never] ? true : never = true;
    expect(noIdentity).toBe(true);
  });

  test("a metered provider writes no row", async () => {
    await serve("gemini");
    expect(rawRows()).toEqual([]);
  });
});

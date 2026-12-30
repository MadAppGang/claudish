/**
 * The status line's window on a Codex account pool: a request that moves to another
 * account in the middle of a turn shows the window of the account that answered. Also
 * the id an account's row is looked up by: the one the request sends.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CodexAPIFormat } from "../adapters/codex-api-format.js";
import { accountKeyFromBinding } from "../code-mode/ids.js";
import { getCodexModelInfo } from "../providers/codex-models-discovery.js";
import { codexWireSlug } from "../providers/codex-wire-slug.js";
import { resolveConnection } from "../providers/connection-resolver.js";
import { OpenAICodexTransport } from "../providers/transport/openai-codex.js";
import type { AuthBinding } from "../providers/transport/types.js";
import { buildKnownWireHandler } from "../providers/wire-handler.js";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  type CodexAccounts,
  RECORDED_CATALOG,
  chatgptId,
  installCodexAccounts,
  modelsAnswer,
  uninstallCodexAccounts,
} from "../test-helpers/codex-window.js";
import { ComposedHandler } from "./composed-handler.js";

const ANSWER = readFileSync(
  join(import.meta.dir, "../test-fixtures/sse-responses/gpt-5.6-sol-responses-turn1.sse"),
  "utf8"
);
const PROVIDER = {
  name: "openai-codex",
  baseUrl: "https://api.openai.com",
  apiPath: "/v1/responses",
  apiKeyEnvVar: "OPENAI_CODEX_API_KEY",
  prefixes: ["cx@"],
};
const WINDOWS: Record<string, number> = {
  [chatgptId(ACCOUNT_A)]: 500_000,
  [chatgptId(ACCOUNT_B)]: 272_000,
};

let adapterWindow = 200_000;
/** ChatGPT account ids whose `/models` read fails. */
const unlisted = new Set<string>();

const realFetch = globalThis.fetch;
const savedTokenFile = process.env.CLAUDISH_TOKEN_FILE;
let accounts: CodexAccounts;
let tokenFile = "";
/** `<ChatGPT account id> <model>` of every inference request. */
let sent: string[] = [];

const context = {
  req: {
    header: (name?: string) =>
      name === undefined ? {} : name === "x-claudish-no-recovery" ? "1" : undefined,
  },
  header() {},
  body: (body: BodyInit, init?: ResponseInit) => new Response(body, init),
  json: (body: unknown, status = 200) => Response.json(body, { status }),
} as unknown as Parameters<ComposedHandler["handle"]>[0];
const request = () => ({
  model: "gpt-6.1-sol",
  max_tokens: 16,
  stream: true,
  messages: [{ role: "user", content: "hi" }],
});

function serve(answer: (account: string) => Response): void {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const account = new Headers(init?.headers).get("chatgpt-account-id") as string;
    if (String(input).includes("/codex/models")) {
      if (unlisted.has(account)) return new Response(null, { status: 503 });
      return modelsAnswer({ "gpt-6.1-sol": WINDOWS[account] });
    }
    sent.push(`${account} ${JSON.parse(String(init?.body)).model}`);
    return answer(account);
  }) as unknown as typeof fetch;
}

function readList(id: string): Promise<unknown> {
  const binding: AuthBinding = {
    auth: {
      arm: "oauth",
      endpoint: "https://chatgpt.com/backend-api/codex/responses",
      headers: { Authorization: `Bearer access-${id}`, "chatgpt-account-id": chatgptId(id) },
    },
  };
  return getCodexModelInfo("", binding, accountKeyFromBinding(binding) as string, {
    accountOnly: true,
  });
}

beforeEach(() => {
  sent = [];
  unlisted.clear();
  accounts = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
  tokenFile = join(accounts.dir, "tokens.json");
  process.env.CLAUDISH_TOKEN_FILE = tokenFile;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (savedTokenFile === undefined) delete process.env.CLAUDISH_TOKEN_FILE;
  else process.env.CLAUDISH_TOKEN_FILE = savedTokenFile;
  uninstallCodexAccounts();
});

/** An adapter that knows the model's window itself, as a fallback value. */
class SizedAdapter extends CodexAPIFormat {
  override getContextWindow(): number {
    return adapterWindow;
  }
}

function handlerFor(transport = new OpenAICodexTransport(PROVIDER, "gpt-6.1-sol", "")) {
  return new ComposedHandler(transport, "cx@gpt-6.1-sol", "gpt-6.1-sol", 0, {
    codeMode: "off",
    adapter: new SizedAdapter("gpt-6.1-sol"),
    tokenStrategy: "delta-aware",
  });
}

const answered = () => new Response(ANSWER, { headers: { "content-type": "text/event-stream" } });

/** One whole turn; the window the status line then shows. */
async function shownAfterTurn(handler: ComposedHandler): Promise<unknown> {
  const response = await handler.handle(context, request());
  await response.text();
  expect(response.status).toBe(200);
  return JSON.parse(readFileSync(tokenFile, "utf8")).context_window;
}

/** The first `turns` requests of account A are answered; the next one is over its quota. */
function serveUntilQuota(turns: number): void {
  let left = turns;
  serve((account) => {
    if (account !== chatgptId(ACCOUNT_A) || left-- > 0) return answered();
    const resets_at = Math.floor(Date.now() / 1000) + 3600;
    const message = "You have hit your usage limit";
    return Response.json(
      { error: { type: "usage_limit_reached", message, resets_at } },
      { status: 429 }
    );
  });
}

test("a turn that moves to another account shows that account's window", async () => {
  serveUntilQuota(0);
  await Promise.all([readList(ACCOUNT_A), readList(ACCOUNT_B)]);
  const handler = handlerFor();
  try {
    expect(await shownAfterTurn(handler)).toBe(272_000);
    expect(sent).toEqual([
      `${chatgptId(ACCOUNT_A)} gpt-6.1-sol`,
      `${chatgptId(ACCOUNT_B)} gpt-6.1-sol`,
    ]);
  } finally {
    await handler.shutdown();
  }
});

for (const [known, shown] of [
  [200_000, 200_000],
  [0, "unknown"],
] as const) {
  test(`a move to an account with no known window shows the adapter's ${shown}`, async () => {
    adapterWindow = known;
    serveUntilQuota(1);
    unlisted.add(chatgptId(ACCOUNT_B));
    await readList(ACCOUNT_A);
    const handler = handlerFor();
    try {
      expect(await shownAfterTurn(handler)).toBe(500_000);
      expect(await shownAfterTurn(handler)).toBe(shown);
      expect(sent.at(-1)).toBe(`${chatgptId(ACCOUNT_B)} gpt-6.1-sol`);
    } finally {
      await handler.shutdown();
    }
  });
}

test("a transport that answers 0 keeps the window it gave before", async () => {
  serveUntilQuota(2);
  const transport = new OpenAICodexTransport(PROVIDER, "gpt-6.1-sol", "");
  const windows = [300_000, 0];
  transport.getContextWindow = () => windows.shift() ?? 0;
  const handler = handlerFor(transport);
  try {
    expect(await shownAfterTurn(handler)).toBe(300_000);
    expect(await shownAfterTurn(handler)).toBe(300_000);
  } finally {
    await handler.shutdown();
  }
});

for (const name of ["gpt-6.1-sol", "openai/gpt-6.1-sol", "sol-next"]) {
  test(`${name} is looked up by the id the request sends`, async () => {
    const catalog = JSON.parse(readFileSync(RECORDED_CATALOG, "utf8"));
    catalog.entries
      .find((entry: { modelId: string }) => entry.modelId === "gpt-6.1-sol")
      .aliases.push("sol-next");
    const cachePath = join(accounts.dir, "catalog.json");
    writeFileSync(cachePath, JSON.stringify(catalog));
    const found = resolveConnection("openai-codex", name, cachePath);
    if (!found.ok || found.connection.wire.status !== "known") throw new Error("no connection");
    const handler = buildKnownWireHandler(
      {
        provider: PROVIDER,
        modelName: name,
        apiKey: "",
        targetModel: `cx@${name}`,
        port: 0,
        sharedOpts: { codeMode: "off" },
      } as unknown as Parameters<typeof buildKnownWireHandler>[0],
      "openai-codex",
      found.connection,
      found.connection.wire
    );
    if (!handler) throw new Error("no handler");
    serve(() => new Response("no", { status: 400 }));
    try {
      await handler.handle(context, request());
      expect(sent[0]).toBe(`${chatgptId(ACCOUNT_A)} ${codexWireSlug(name, cachePath)}`);
    } finally {
      await handler.shutdown();
    }
  });
}

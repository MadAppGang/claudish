/**
 * The launch window of a `cx@` model: the one the signed-in ChatGPT account's own
 * `/models` list publishes, over the recorded answer and a recorded catalog generation
 * whose Codex connection of gpt-6.1-sol has no window of its own.
 */
import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KeychainTokenStore, type StoredTokenRecord } from "./auth/accounts/token-store.js";
import type { RequestAuth } from "./auth/credentials/types.js";
import { computeMainThreadContextWindow, resolveContextWindowEnv } from "./claude-runner.js";
import { accountKeyForId } from "./code-mode/ids.js";
import { prepareCodeModeRequest } from "./code-mode/request.js";
import { readCodexLaunchAccount } from "./providers/codex-launch-window.js";
import { getCodexModelInfo, memoisedCodexModelInfo } from "./providers/codex-models-discovery.js";
import { decideCodexSpeed } from "./providers/codex-service-tier.js";
import { setKeychainTestDeps } from "./providers/keychain.js";
import * as routing from "./providers/routing-rules.js";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  RECORDED_CATALOG,
  chatgptId,
  installCodexAccounts,
  material,
  modelsAnswer,
  recordedModels,
  refOf,
  uninstallCodexAccounts,
} from "./test-helpers/codex-window.js";
import type { ClaudishConfig } from "./types.js";

const ACCOUNT_WINDOW = 500_000;
const CATALOG_WINDOW = 1_050_000;

const realFetch = globalThis.fetch;
const savedKey = process.env.OPENAI_CODEX_API_KEY;
/** The ChatGPT account id of every `/models` read. */
let asked: string[] = [];

function answerModels(answer: (account: string) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("/codex/models")) throw new Error(`unexpected request: ${url}`);
    const account = new Headers(init?.headers).get("chatgpt-account-id") ?? "none";
    asked.push(account);
    return answer(account);
  }) as unknown as typeof fetch;
}

function launch(config: Partial<ClaudishConfig>): Promise<number> {
  return computeMainThreadContextWindow(config as ClaudishConfig, RECORDED_CATALOG);
}

beforeEach(() => {
  asked = [];
  answerModels(() => recordedModels());
});
afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = realFetch;
  if (savedKey === undefined) delete process.env.OPENAI_CODEX_API_KEY;
  else process.env.OPENAI_CODEX_API_KEY = savedKey;
  uninstallCodexAccounts();
});

for (const [model, window] of [
  ["cx@gpt-6.1-sol", ACCOUNT_WINDOW],
  ["cx@openai/gpt-6.1-sol", ACCOUNT_WINDOW],
  ["cx@gpt-6.1-sol#fast", ACCOUNT_WINDOW],
  ["cx@gpt-6-luna", 272_000],
] as const) {
  test(`${model} starts with the account's window`, async () => {
    installCodexAccounts([ACCOUNT_A]);
    expect(await launch({ model })).toBe(window);
    expect(asked).toEqual([chatgptId(ACCOUNT_A)]);
  });
}

test("a bare name routed to Codex starts with the account's window", async () => {
  installCodexAccounts([ACCOUNT_A]);
  const route = spyOn(routing, "route").mockResolvedValue({
    kind: "ok",
    primary: { provider: "openai-codex", modelSpec: "cx@gpt-6.1-sol", displayName: "Codex" },
    fallbacks: [],
  } as unknown as Awaited<ReturnType<typeof routing.route>>);
  try {
    expect(await launch({ model: "gpt-6.1-sol" })).toBe(ACCOUNT_WINDOW);
  } finally {
    route.mockRestore();
  }
});

test("Claude Code is told the account's window", async () => {
  installCodexAccounts([ACCOUNT_A]);
  const { vars } = resolveContextWindowEnv(await launch({ model: "cx@gpt-6.1-sol" }), {});
  expect(vars).toEqual({
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(ACCOUNT_WINDOW),
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(ACCOUNT_WINDOW),
  });
});

test("a user who sets both variables keeps a window larger than the account's", async () => {
  installCodexAccounts([ACCOUNT_A]);
  const { vars } = resolveContextWindowEnv(await launch({ model: "cx@gpt-6-luna" }), {
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "800000",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "800000",
  });
  expect(vars).toEqual({});
});

test("three cx@ roles cause one read, and the smallest window wins", async () => {
  const accounts = installCodexAccounts([ACCOUNT_A]);
  const window = await launch({
    model: "cx@gpt-6.1-sol",
    modelOpus: "cx@gpt-6-luna",
    modelSonnet: "cx@gpt-6.1-sol",
  });
  expect(window).toBe(272_000);
  expect(asked).toHaveLength(1);
  expect(accounts.reads).toEqual([`file:${ACCOUNT_A}`]);
});

test("the window comes from the list of the account the pool selects", async () => {
  const accounts = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
  await accounts.state.markExhausted(refOf(ACCOUNT_A), Date.now() + 3_600_000);
  answerModels((account) =>
    modelsAnswer({ "gpt-6.1-sol": account === chatgptId(ACCOUNT_B) ? 300_000 : 400_000 })
  );
  expect(await launch({ model: "cx@gpt-6.1-sol" })).toBe(300_000);
  expect(asked).toEqual([chatgptId(ACCOUNT_B)]);
});

test("a variant row does not lower the plain id's window", async () => {
  installCodexAccounts([ACCOUNT_A]);
  answerModels(() => modelsAnswer({ "gpt-6.1-sol:tee": 1_000, "gpt-6.1-sol": 400_000 }));
  expect(await launch({ model: "cx@gpt-6.1-sol" })).toBe(400_000);
});

test("a list with only the variant row leaves the catalog's window", async () => {
  installCodexAccounts([ACCOUNT_A]);
  answerModels(() => modelsAnswer({ "gpt-6.1-sol:tee": 1_000 }));
  expect(await launch({ model: "cx@gpt-6.1-sol" })).toBe(CATALOG_WINDOW);
  expect(asked).toHaveLength(1);
});

for (const [name, answer] of [
  ["HTTP 401", () => new Response(null, { status: 401 })],
  ["HTTP 500", () => new Response(null, { status: 500 })],
  ["an unreadable body", () => new Response("not json")],
  ["no usable value", () => modelsAnswer({ "gpt-6.1-sol": 0 })],
  ["an unreachable host", () => Promise.reject(new TypeError("no route to host"))],
] as const) {
  test(`${name} leaves the catalog's window`, async () => {
    const accounts = installCodexAccounts([ACCOUNT_A]);
    answerModels(answer);
    const before = accounts.state.read().state;
    expect(await launch({ model: "cx@gpt-6.1-sol" })).toBe(CATALOG_WINDOW);
    expect(asked).toHaveLength(1);
    // The login is not marked and no account becomes the active one.
    expect(accounts.state.read().state).toEqual(before);
  });
}

test("a list that does not come leaves the catalog's window after 2 s for three roles", async () => {
  installCodexAccounts([ACCOUNT_A]);
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  answerModels(() => {
    started();
    return new Promise<Response>(() => {});
  });
  jest.useFakeTimers();
  let settled = false;
  const window = launch({
    model: "cx@gpt-6.1-sol",
    modelOpus: "cx@gpt-6.1-sol",
    modelSonnet: "cx@gpt-6.1-sol",
  }).finally(() => {
    settled = true;
  });
  await Promise.race([reading, window]);
  jest.advanceTimersByTime(1_999);
  for (let n = 0; n < 50; n++) await Promise.resolve();
  expect(settled).toBe(false);
  jest.advanceTimersByTime(1);
  expect(await window).toBe(CATALOG_WINDOW);
  expect(asked).toHaveLength(1);
});

test("a login store that does not answer is inside the same 2 s", async () => {
  const accounts = installCodexAccounts([ACCOUNT_A]);
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  spyOn(accounts.pool, "peekSelectedToken").mockImplementation(() => {
    started();
    return new Promise(() => {});
  });
  jest.useFakeTimers();
  const window = launch({ model: "cx@gpt-6.1-sol" });
  await Promise.race([reading, window]);
  jest.advanceTimersByTime(2_000);
  expect(await window).toBe(CATALOG_WINDOW);
  expect(asked).toEqual([]);
});

test("with only an API key the catalog's window stays and nothing is read", async () => {
  const accounts = installCodexAccounts([]);
  process.env.OPENAI_CODEX_API_KEY = "test-key";
  expect(await launch({ model: "cx@gpt-6.1-sol" })).toBe(CATALOG_WINDOW);
  expect(asked).toEqual([]);
  expect(accounts.reads).toEqual([]);
});

test("the Codex CLI's cache, which names no account, does not size a launch", async () => {
  installCodexAccounts([ACCOUNT_A]);
  const codexHome = join(process.env.HOME as string, ".codex");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, "models_cache.json"), await recordedModels().text());
  answerModels(() => new Response(null, { status: 503 }));
  expect(await launch({ model: "cx@gpt-6.1-sol" })).toBe(CATALOG_WINDOW);
});

test("another provider reads no Codex list", async () => {
  installCodexAccounts([ACCOUNT_A]);
  expect(await launch({ model: "oai@gpt-6.1-sol" })).toBe(CATALOG_WINDOW);
  expect(asked).toEqual([]);
});

/** Keychain accounts whose `security` read takes `ms`, and blocks when it is synchronous. */
function installKeychainAccounts(ms: number) {
  const accounts = installCodexAccounts(
    [ACCOUNT_A],
    () => new KeychainTokenStore({ env: {} as NodeJS.ProcessEnv })
  );
  accounts.writeAccounts([ACCOUNT_A], "keychain");
  const stored = { code: 0, stdout: `${JSON.stringify(material(ACCOUNT_A))}\n`, stderr: "" };
  const calls: string[] = [];
  setKeychainTestDeps({
    platform: () => "darwin",
    run: () => {
      calls.push("sync");
      Bun.sleepSync(ms);
      return stored;
    },
    runAsync: async () => {
      calls.push("async");
      await Bun.sleep(ms);
      return stored;
    },
  });
  return { accounts, calls };
}

test("a Keychain slower than the bound holds the launch for 2 s only", async () => {
  const { calls } = installKeychainAccounts(4_000);
  const start = performance.now();
  expect(await launch({ model: "cx@gpt-6.1-sol" })).toBe(CATALOG_WINDOW);
  expect(performance.now() - start).toBeLessThan(2_700);
  expect(calls).toEqual(["async"]);
  expect(asked).toEqual([]);
}, 10_000);

test("one Keychain read serves the launch, also for an account marked for a login", async () => {
  const { accounts, calls } = installKeychainAccounts(0);
  await accounts.state.setNeedsReauth(refOf(ACCOUNT_A), {
    since: Date.now() - 1_000,
    attempts: 1,
    lastReason: "invalid_grant",
    failedGeneration: 1,
    failedFingerprint: "an-older-login",
  });
  expect(await launch({ model: "cx@gpt-6.1-sol" })).toBe(ACCOUNT_WINDOW);
  expect(calls).toEqual(["async"]);
  // The first request then finds the login in the store's burst memo.
  await accounts.pool.acquire();
  expect(calls).toEqual(["async"]);
});

const KEY_A = accountKeyForId(chatgptId(ACCOUNT_A));
const AUTH_A: RequestAuth = {
  arm: "oauth",
  endpoint: "https://chatgpt.com/backend-api/codex/responses",
  headers: {
    Authorization: `Bearer access-${ACCOUNT_A}`,
    "chatgpt-account-id": chatgptId(ACCOUNT_A),
  },
};

test("after a failed launch read, #fast asks once and gets its tier", async () => {
  installCodexAccounts([ACCOUNT_A]);
  answerModels(() => new Response(null, { status: 503 }));
  await readCodexLaunchAccount();
  answerModels(() => recordedModels());
  const info = await getCodexModelInfo("gpt-6.1-sol", { auth: AUTH_A }, KEY_A, {
    accountOnly: true,
  });
  expect(asked).toHaveLength(2);
  const outcome = decideCodexSpeed({ value: "fast", explicit: true }, info);
  expect([outcome.tier, outcome.refusal]).toEqual(["priority", undefined]);
});

test("after a failed launch read, code mode asks once and decides from the list", async () => {
  installCodexAccounts([ACCOUNT_A]);
  answerModels(() => new Response(null, { status: 503 }));
  await readCodexLaunchAccount();
  answerModels(() => recordedModels());
  const { decision } = await prepareCodeModeRequest({
    providerName: "openai-codex",
    binding: { auth: AUTH_A },
    api: "responses",
    setting: "auto",
    liteFallbackActive: false,
    model: "gpt-6.1-sol",
    claudeRequest: {
      metadata: { user_id: "user_x_account__session_5b0b4c2e-6a52-4f0e-9d8e-0123456789ab" },
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "Read", description: "Read a file", input_schema: { type: "object" } }],
    },
    payload: { model: "gpt-6.1-sol", input: [] },
  } as unknown as Parameters<typeof prepareCodeModeRequest>[0]);
  expect(asked).toHaveLength(2);
  expect(decision.reason).not.toBe("discovery-unknown");
});

/** A launch whose first login read is released only after the bound. */
async function launchWithLateLogin(login: StoredTokenRecord | null) {
  const accounts = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
  const reading = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<StoredTokenRecord | null>();
  accounts.onRead = () => {
    reading.resolve();
    return answer.promise;
  };
  jest.useFakeTimers();
  const window = launch({ model: "cx@gpt-6.1-sol" });
  await reading.promise;
  jest.advanceTimersByTime(2_000);
  expect(await window).toBe(CATALOG_WINDOW);
  // Real timers bring the real clock back, so keep the time at which the bound ended.
  const late = Date.now();
  jest.useRealTimers();
  const clock = spyOn(Date, "now").mockReturnValue(late);
  answer.resolve(login);
  await Bun.sleep(50);
  clock.mockRestore();
  return accounts;
}

test("a login read after the bound starts no list read", async () => {
  const { reads } = await launchWithLateLogin(material(ACCOUNT_A));
  expect(reads).toEqual([`file:${ACCOUNT_A}`]);
  expect(asked).toEqual([]);
});

test("a login that fails after the bound starts no read of the next account", async () => {
  const { reads } = await launchWithLateLogin(null);
  expect(reads).toEqual([`file:${ACCOUNT_A}`]);
  expect(asked).toEqual([]);
});

test("a list asked before the bound and answered after it still fills the memo", async () => {
  installCodexAccounts([ACCOUNT_A]);
  const reading = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  answerModels(() => {
    reading.resolve();
    return answer.promise;
  });
  jest.useFakeTimers();
  const window = launch({ model: "cx@gpt-6.1-sol" });
  await reading.promise;
  jest.advanceTimersByTime(2_000);
  expect(await window).toBe(CATALOG_WINDOW);
  answer.resolve(recordedModels());
  jest.useRealTimers();
  await Bun.sleep(20);
  expect(memoisedCodexModelInfo("gpt-6.1-sol", KEY_A)?.contextWindow).toBe(ACCOUNT_WINDOW);
});

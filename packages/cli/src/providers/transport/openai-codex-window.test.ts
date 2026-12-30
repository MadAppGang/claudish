/**
 * `getContextWindow` of the Codex transport: the window the account that signed last
 * publishes, and the catalog's window for an API key or an account not read yet.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { credentials } from "../../auth/credentials/authority.js";
import type { CredentialProvider, RequestAuth } from "../../auth/credentials/types.js";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  type CodexAccounts,
  RECORDED_CATALOG,
  chatgptId,
  installCodexAccounts,
  modelsAnswer,
  uninstallCodexAccounts,
} from "../../test-helpers/codex-window.js";
import { ALL_MODELS_CACHE_PATH, _clearAllModelsCacheMemo } from "../all-models-cache.js";
import { OpenAICodexTransport } from "./openai-codex.js";

const CATALOG_WINDOW = 1_050_000;
const provider: RemoteProvider = {
  name: "openai-codex",
  baseUrl: "https://api.openai.com",
  apiPath: "/v1/responses",
  apiKeyEnvVar: "OPENAI_CODEX_API_KEY",
  prefixes: ["cx@"],
};

const realFetch = globalThis.fetch;
let accounts: CodexAccounts;
let original: CredentialProvider | undefined;
let signed: RequestAuth;
let asked: string[] = [];

const oauth = (id: string): RequestAuth => ({
  arm: "oauth",
  endpoint: "https://chatgpt.com/backend-api/codex/responses",
  headers: { Authorization: `Bearer access-${id}`, "chatgpt-account-id": chatgptId(id) },
});

function transport(model = "gpt-6.1-sol") {
  const t = new OpenAICodexTransport(provider, model, "");
  return {
    window: () => t.getContextWindow(),
    /** One signed request, as ComposedHandler signs it, then the list's answer. */
    sign: async (auth: RequestAuth) => {
      signed = auth;
      await t.signRequest({ selectionContext: accounts.pool.createSelectionContext() });
    },
    signOutsideRequest: async (auth: RequestAuth) => {
      signed = auth;
      await t.signRequest({});
    },
  };
}

beforeAll(() => {
  // The transport reads the catalog at its fixed path, under this run's temporary home.
  if (!ALL_MODELS_CACHE_PATH.includes(tmpdir().replace(/\/$/, ""))) {
    throw new Error(`not a temporary home: ${ALL_MODELS_CACHE_PATH}`);
  }
  mkdirSync(dirname(ALL_MODELS_CACHE_PATH), { recursive: true });
  copyFileSync(RECORDED_CATALOG, ALL_MODELS_CACHE_PATH);
  _clearAllModelsCacheMemo();
});
afterAll(() => {
  rmSync(ALL_MODELS_CACHE_PATH, { force: true });
  _clearAllModelsCacheMemo();
});
beforeEach(() => {
  asked = [];
  // Rows only decide whether an API-key artifact is accepted; the credential is a fake.
  accounts = installCodexAccounts([]);
  original = credentials.get("openai-codex");
  credentials.register({
    catalogName: "openai-codex",
    isAvailable: async () => true,
    getRequestAuth: async () => signed,
  });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (!String(input).includes("/codex/models")) throw new Error("unexpected request");
    const account = new Headers(init?.headers).get("chatgpt-account-id") ?? "none";
    asked.push(account);
    return modelsAnswer({ "gpt-6.1-sol": account === chatgptId(ACCOUNT_A) ? 500_000 : 272_000 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (original) credentials.register(original);
  uninstallCodexAccounts();
});

test("the first turn on an unread account shows the catalog's window, the next its own", async () => {
  const t = transport();
  await t.sign(oauth(ACCOUNT_A));
  expect(t.window()).toBe(CATALOG_WINDOW);
  await Bun.sleep(0);
  await t.sign(oauth(ACCOUNT_A));
  expect(t.window()).toBe(500_000);
  expect(asked).toEqual([chatgptId(ACCOUNT_A)]);
});

test("the window follows the account that signs, and an API key has the catalog's", async () => {
  const t = transport();
  for (const id of [ACCOUNT_A, ACCOUNT_B]) await t.sign(oauth(id));
  await Bun.sleep(0);
  await t.sign(oauth(ACCOUNT_A));
  expect(t.window()).toBe(500_000);
  await t.sign(oauth(ACCOUNT_B));
  expect(t.window()).toBe(272_000);
  await t.sign({ arm: "api-key", headers: {} });
  expect(t.window()).toBe(CATALOG_WINDOW);
  expect(asked).toEqual([chatgptId(ACCOUNT_A), chatgptId(ACCOUNT_B)]);
});

test("a vendor-prefixed name finds the row of the id the request sends", async () => {
  const t = transport("openai/gpt-6.1-sol");
  await t.sign(oauth(ACCOUNT_A));
  await Bun.sleep(0);
  expect(t.window()).toBe(500_000);
});

test("signing does not wait for the list, and a failed list changes nothing", async () => {
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
  const hanging = transport();
  await hanging.sign(oauth(ACCOUNT_A));
  expect(hanging.window()).toBe(CATALOG_WINDOW);
  globalThis.fetch = (async () => new Response(null, { status: 401 })) as unknown as typeof fetch;
  const refused = transport();
  await refused.sign(oauth(ACCOUNT_B));
  await Bun.sleep(0);
  await refused.sign(oauth(ACCOUNT_B));
  expect(refused.window()).toBe(CATALOG_WINDOW);
});

test("a sign outside a request reads no list", async () => {
  const t = transport();
  await t.signOutsideRequest(oauth(ACCOUNT_A));
  await Bun.sleep(0);
  expect(asked).toEqual([]);
  expect(t.window()).toBe(CATALOG_WINDOW);
});

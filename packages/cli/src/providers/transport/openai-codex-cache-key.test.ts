/**
 * Regression coverage for OpenAI Codex prompt-cache affinity.
 *
 * The cache-routing key must stay stable for a Claude Code conversation across
 * transport instances and process restarts without exposing the raw session id.
 * Every request also needs a fallback key, while explicit caller keys and the
 * existing model/auth payload transforms must continue to win where applicable.
 *
 * Hermetic: a fake `openai-codex` credential is registered on the REAL authority
 * and delegates to `getRequestAuthMock`, matching the sibling OAuth transport
 * test, so no real credentials, filesystem, or network are touched. The real
 * credential is re-registered in afterAll. Never `mock.module()` the authority:
 * Bun keeps that replacement for the rest of the process, and every later file
 * that imports `credentials` got a fake with no `register`.
 * Both arms are modelled as the artifacts the real halves return (`arm` included);
 * the api-key half never throws, so nothing here pretends it does. See the sibling
 * file's header for why that distinction is load-bearing.
 *
 * The two tests that call signRequest() write the process-wide signed-arm record;
 * the afterEach clears it. See the sibling file's afterEach.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountRegistry,
  getAccountRegistry,
  setAccountRegistryForTests,
} from "../../auth/accounts/registry.js";
import { CodexOAuth } from "../../auth/codex-oauth.js";
import { credentials } from "../../auth/credentials/authority.js";
import { clearSignedArm } from "../../auth/credentials/billing-probe.js";
import { CodexOAuthHalf } from "../../auth/credentials/codex-credential.js";
import type { CredentialProvider } from "../../auth/credentials/types.js";
import type { RemoteProvider } from "../../handlers/shared/remote-provider-types.js";
import { OpenAICodexTransport } from "./openai-codex.js";

const FAKE_TOKEN = "codex-oauth-token-abc";
const FAKE_ACCOUNT = "acct-123";
const CODEX_ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";

const CODEX_OAUTH_AUTH = {
  // Stamped by CodexOAuthHalf; this is what signRequest reads to record the SUB
  // billing arm. A fixture without it is not the OAuth artifact.
  arm: "oauth" as const,
  headers: {
    Authorization: `Bearer ${FAKE_TOKEN}`,
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    accept: "text/event-stream",
    "chatgpt-account-id": FAKE_ACCOUNT,
    "x-conversation-id": "claudish-session",
    "x-session-id": "claudish-session",
  },
  endpoint: CODEX_ENDPOINT,
  transformPayload: (payload: any) => ({
    ...payload,
    store: false,
    include: ["reasoning.encrypted_content"],
  }),
};

/** What ApiKeyCredentialProvider.getRequestAuth() returns: marked, no endpoint. */
const API_KEY_AUTH = {
  arm: "api-key" as const,
  headers: { Authorization: "Bearer sk-codex-key" },
};

let getRequestAuthMock = mock(async (_name: string, _ctx: any) => CODEX_OAUTH_AUTH as any);

// Registered under "openai-codex" ONLY; the authority consumes the name in its
// registry lookup, so the fake passes it on. See the sibling file.
const fakeCodexCredential: CredentialProvider = {
  catalogName: "openai-codex",
  isAvailable: async () => true,
  describeReadiness: async () => ({ readiness: "present" }),
  getRequestAuth: (ctx) => getRequestAuthMock("openai-codex", ctx),
};

let realCodexCredential: CredentialProvider | undefined;

// The account list must not come from this machine. A configured Codex pool
// in ~/.claudish/config.json makes poolConfigured() true, and signRequest then
// refuses the api-key arm with MeteredEscapeError (MTL-354 item 3).
let machineRegistry: AccountRegistry | undefined;
let registryHome: string | undefined;
beforeAll(() => {
  machineRegistry = getAccountRegistry();
  registryHome = mkdtempSync(join(tmpdir(), "claudish-codex-cache-key-"));
  const emptyConfig = join(registryHome, "config.json");
  writeFileSync(emptyConfig, "{}\n");
  const legacyPath = join(registryHome, "no-legacy-codex-oauth.json");
  setAccountRegistryForTests(
    new AccountRegistry({ configPath: () => emptyConfig, legacyCodexPath: () => legacyPath })
  );
});
afterAll(() => {
  setAccountRegistryForTests(machineRegistry ?? null);
  if (registryHome) rmSync(registryHome, { recursive: true, force: true });
});

beforeAll(() => {
  realCodexCredential = credentials.get("openai-codex");
  if (!realCodexCredential) {
    throw new Error("the authority has no openai-codex credential to restore after this file");
  }
  credentials.register(fakeCodexCredential, ["openai-codex"]);
  credentials.invalidate("openai-codex");
});

afterAll(() => {
  // Put the real credential back so no later file in the Bun run signs with the fake.
  if (realCodexCredential) credentials.register(realCodexCredential, ["openai-codex"]);
  credentials.invalidate("openai-codex");
});

const provider: RemoteProvider = {
  name: "openai-codex",
  baseUrl: "https://api.openai.com",
  apiPath: "/v1/responses",
  apiKeyEnvVar: "OPENAI_CODEX_API_KEY",
  prefixes: ["cx@", "codex@"],
};

function createTransport(): InstanceType<typeof OpenAICodexTransport> {
  return new OpenAICodexTransport(provider, "gpt-5.1-codex", "sk-codex-key");
}

function requestForSession(sessionId: string): any {
  return {
    metadata: {
      user_id: JSON.stringify({
        device_id: "device-123",
        account_uuid: "",
        session_id: sessionId,
      }),
    },
  };
}

function promptCacheKey(payload: any): string {
  expect(typeof payload.prompt_cache_key).toBe("string");
  expect(payload.prompt_cache_key.length).toBeGreaterThan(0);
  expect(payload.prompt_cache_key.startsWith("claudish_")).toBe(true);
  return payload.prompt_cache_key;
}

beforeEach(() => {
  getRequestAuthMock = mock(async (_name: string, _ctx: any) => CODEX_OAUTH_AUTH as any);
});

afterEach(() => {
  mock.restore();
  // signRequest() always records a billing arm; this suite is about cache keys
  // and must not decide billing for the next file in the Bun run.
  clearSignedArm("openai-codex");
});

describe("OpenAICodexTransport prompt_cache_key", () => {
  test("is stable for one session across calls and transport instances without exposing the id", () => {
    const sessionId = "019c7f9e-1111-7000-8000-111111111111";
    const claudeRequest = requestForSession(sessionId);
    const firstTransport = createTransport();
    const secondTransport = createTransport();

    const firstKey = promptCacheKey(
      firstTransport.transformPayload({ input: "one" }, claudeRequest)
    );
    const repeatedKey = promptCacheKey(
      firstTransport.transformPayload({ input: "two" }, claudeRequest)
    );
    const restartedKey = promptCacheKey(
      secondTransport.transformPayload({ input: "three" }, claudeRequest)
    );

    expect(repeatedKey).toBe(firstKey);
    expect(restartedKey).toBe(firstKey);
    expect(firstKey.includes(sessionId)).toBe(false);
  });

  test("isolates different session ids", () => {
    const transport = createTransport();
    const firstKey = promptCacheKey(
      transport.transformPayload(
        { input: "one" },
        requestForSession("019c7f9e-2222-7000-8000-222222222222")
      )
    );
    const secondKey = promptCacheKey(
      transport.transformPayload(
        { input: "two" },
        requestForSession("019c7f9e-3333-7000-8000-333333333333")
      )
    );

    expect(secondKey).not.toBe(firstKey);
  });

  test("emits a fallback key without valid session metadata", () => {
    const transport = createTransport();
    const requests = [undefined, {}, { metadata: { user_id: "plain-non-json-user-id" } }];

    for (const claudeRequest of requests) {
      promptCacheKey(transport.transformPayload({ input: "fallback" }, claudeRequest));
    }
  });

  test("preserves an explicit incoming key", () => {
    const explicitKey = "caller-supplied-cache-key";
    const out = createTransport().transformPayload(
      { input: "explicit", prompt_cache_key: explicitKey },
      requestForSession("019c7f9e-4444-7000-8000-444444444444")
    );

    expect(out.prompt_cache_key).toBe(explicitKey);
  });

  test("coexists with model normalization and OAuth payload transforms", async () => {
    const transport = createTransport();
    const auth = await transport.signRequest({});

    const out = transport.transformPayload(
      { model: "cx@gpt-5.1-codex", input: "oauth" },
      requestForSession("019c7f9e-5555-7000-8000-555555555555"),
      { auth }
    );

    expect(out.model).toBe("gpt-5.1-codex");
    promptCacheKey(out);
    expect(out.store).toBe(false);
    expect(out.include).toEqual(["reasoning.encrypted_content"]);
    expect(getRequestAuthMock).toHaveBeenCalledTimes(1);
    expect(getRequestAuthMock.mock.calls[0][0]).toBe("openai-codex");
  });

  test("emits a key on the non-OAuth api-key path", async () => {
    // The api-key half's real return: a marked, endpoint-less artifact. Not a
    // throw — the composite falls THROUGH to this half rather than failing.
    getRequestAuthMock = mock(async () => API_KEY_AUTH);
    const transport = createTransport();
    const auth = await transport.signRequest({});

    const out = transport.transformPayload(
      { input: "api-key" },
      requestForSession("019c7f9e-6666-7000-8000-666666666666"),
      { auth }
    );

    promptCacheKey(out);
    expect(out.store).toBeUndefined();
    expect(out.include).toBeUndefined();
  });
});

// Codex cache affinity follows the session-id header.
describe("OpenAICodexTransport session-id header on the OAuth path", () => {
  /**
   * The artifact the REAL CodexOAuthHalf signs, so the headers its
   * buildOAuthHeaders produces are what getHeaders sees. The CodexOAuth
   * singleton is an in-memory fake (as in codex-credential.test.ts): no
   * credential file, Keychain or network is read.
   */
  async function realOAuthArtifact(): Promise<any> {
    const fakeOAuth = {
      hasCredentials: () => true,
      async getAccessToken(): Promise<string> {
        return FAKE_TOKEN;
      },
      async forceRefresh(): Promise<string> {
        return FAKE_TOKEN;
      },
      getAccountId: () => FAKE_ACCOUNT,
    };
    const singleton = CodexOAuth as unknown as { instance: CodexOAuth | null };
    const previous = singleton.instance;
    singleton.instance = fakeOAuth as unknown as CodexOAuth;
    try {
      return await new CodexOAuthHalf().getRequestAuth({ model: "gpt-5.1-codex" });
    } finally {
      singleton.instance = previous;
    }
  }

  async function oauthHeadersFor(
    transport: InstanceType<typeof OpenAICodexTransport>,
    claudeRequest: any
  ): Promise<{ headers: Record<string, string>; cacheKey: string }> {
    const artifact = await realOAuthArtifact();
    getRequestAuthMock = mock(async () => artifact);
    const auth = await transport.signRequest({});
    const headers = await transport.getHeaders(claudeRequest, { auth });
    const cacheKey = promptCacheKey(
      transport.transformPayload({ input: "x" }, claudeRequest, { auth })
    );
    return { headers, cacheKey };
  }

  test("should send session-id and thread-id equal to prompt_cache_key when signed with OAuth", async () => {
    const claudeRequest = requestForSession("019c7f9e-7777-7000-8000-777777777777");
    const { headers, cacheKey } = await oauthHeadersFor(createTransport(), claudeRequest);

    expect(headers["session-id"]).toBe(cacheKey);
    expect(headers["thread-id"]).toBe(cacheKey);
  });

  test("should keep session-id per conversation when session ids differ or repeat", async () => {
    const requestA = requestForSession("019c7f9e-8888-7000-8000-888888888888");
    const requestB = requestForSession("019c7f9e-9999-7000-8000-999999999999");
    const transport = createTransport();

    const first = (await oauthHeadersFor(transport, requestA)).headers["session-id"];
    const repeated = (await oauthHeadersFor(transport, requestA)).headers["session-id"];
    const restarted = (await oauthHeadersFor(createTransport(), requestA)).headers["session-id"];
    const other = (await oauthHeadersFor(transport, requestB)).headers["session-id"];

    expect(typeof first).toBe("string");
    expect(repeated).toBe(first);
    expect(restarted).toBe(first);
    expect(other).not.toBe(first);
  });

  test("should send no constant claudish-session header when signed with OAuth", async () => {
    const claudeRequest = requestForSession("019c7f9e-aaaa-7000-8000-aaaaaaaaaaaa");
    const { headers } = await oauthHeadersFor(createTransport(), claudeRequest);

    expect(Object.values(headers)).not.toContain("claudish-session");
  });
});

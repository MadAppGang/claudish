import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactSigningValues } from "../../../redact.js";
import type { RequestAuth } from "../../credentials/types.js";
import {
  type CodexUsageRecord,
  codexUsageLine,
  codexUsageUrl,
  parseCodexUsageBody,
  readCodexAccountUsage,
} from "./codex-wham.js";

const NOW = 1_800_000_000_000;
const RESET_AT_S = 1_800_400_000;

const weeklyOnly = {
  plan_type: "pro",
  rate_limit: {
    primary_window: {
      used_percent: 3,
      limit_window_seconds: 604800,
      reset_after_seconds: 400000,
      reset_at: RESET_AT_S,
    },
    secondary_window: null,
  },
  credits: { has_credits: false },
};

const twoWindows = {
  plan_type: "plus",
  rate_limit: {
    primary_window: { used_percent: 41.5, limit_window_seconds: 18000, reset_after_seconds: 600 },
    secondary_window: { used_percent: 12, limit_window_seconds: 604800, reset_at: RESET_AT_S },
  },
};

describe("parseCodexUsageBody", () => {
  test("a weekly-only body gives one primary window with its real reset", () => {
    expect(parseCodexUsageBody(weeklyOnly, NOW)).toEqual({
      windows: [
        {
          slot: "primary",
          displayId: "7d",
          lengthMinutes: 10080,
          usedFraction: 0.03,
          resetAt: RESET_AT_S * 1000,
        },
      ],
      observedAt: NOW,
      label: "Codex Pro",
    });
  });

  test("two windows keep their slots; a missing reset_at falls back to reset_after_seconds", () => {
    const usage = parseCodexUsageBody(twoWindows, NOW);
    expect(usage?.windows).toEqual([
      {
        slot: "primary",
        displayId: "5h",
        lengthMinutes: 300,
        usedFraction: 0.415,
        resetAt: NOW + 600_000,
      },
      {
        slot: "secondary",
        displayId: "7d",
        lengthMinutes: 10080,
        usedFraction: 0.12,
        resetAt: RESET_AT_S * 1000,
      },
    ]);
    expect(usage?.label).toBe("Codex Plus");
  });

  test("missing or mistyped fields give no reading, never an invented number", () => {
    expect(parseCodexUsageBody(null, NOW)).toBeNull();
    expect(parseCodexUsageBody({ plan_type: "pro" }, NOW)).toBeNull();
    expect(parseCodexUsageBody({ rate_limit: [] }, NOW)).toBeNull();
    expect(
      parseCodexUsageBody({ rate_limit: { primary_window: { used_percent: "3" } } }, NOW)
    ).toBeNull();
    // A zero-length window is a slot the plan does not use.
    expect(
      parseCodexUsageBody(
        { rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 0 } } },
        NOW
      )
    ).toBeNull();
  });

  test("a window with no length or reset keeps only what the body stated", () => {
    const usage = parseCodexUsageBody(
      { rate_limit: { primary_window: { used_percent: 50 } } },
      NOW
    );
    expect(usage?.windows).toEqual([{ slot: "primary", displayId: "primary", usedFraction: 0.5 }]);
    // A plan name that is not a plain word is never printed.
    expect(parseCodexUsageBody({ ...weeklyOnly, plan_type: "pro\u001b[2J" }, NOW)?.label).toBe(
      "Codex"
    );
  });
});

describe("codexUsageUrl", () => {
  test("the ChatGPT backend reads /wham/usage, any other base /api/codex/usage", () => {
    expect(codexUsageUrl("https://chatgpt.com/backend-api/codex/responses")).toBe(
      "https://chatgpt.com/backend-api/wham/usage"
    );
    expect(codexUsageUrl("https://codex.example/v1/codex/responses")).toBe(
      "https://codex.example/v1/api/codex/usage"
    );
  });
});

describe("readCodexAccountUsage against a local fake", () => {
  const TOKEN = "fake-usage-access-token-0123456789";
  let server: ReturnType<typeof Bun.serve>;
  let mode: "weekly" | "two" | "malformed" | "401" = "weekly";
  const seen: Array<{
    path: string;
    method: string;
    auth: string | null;
    account: string | null;
    redacted: string;
  }> = [];

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seen.push({
          path: url.pathname,
          method: req.method,
          auth: req.headers.get("authorization"),
          account: req.headers.get("chatgpt-account-id"),
          // While the read is in flight its token is a live signing value.
          redacted: redactSigningValues(`echo ${TOKEN}`),
        });
        if (mode === "401") return new Response("token rejected", { status: 401 });
        if (mode === "malformed") return new Response("<html>not json</html>");
        return Response.json(mode === "two" ? twoWindows : weeklyOnly);
      },
    });
  });
  afterAll(() => server.stop(true));

  const account = { provider: "openai-codex" as const, id: "aaaaaaaaaaaa", label: "work" };
  const sign = async (): Promise<RequestAuth> => ({
    arm: "oauth",
    account,
    endpoint: `${server.url}backend-api/codex/responses`,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "chatgpt-account-id": "chatgpt-work",
      originator: "codex_cli_rs",
      accept: "text/event-stream",
    },
  });

  test("a GET to /wham/usage signed for the account gives its reading", async () => {
    mode = "weekly";
    seen.length = 0;
    const read = await readCodexAccountUsage(account, { sign, now: () => NOW });
    expect(read).toEqual({ kind: "usage", usage: parseCodexUsageBody(weeklyOnly, NOW)! });
    expect(seen).toEqual([
      {
        path: "/backend-api/wham/usage",
        method: "GET",
        auth: `Bearer ${TOKEN}`,
        account: "chatgpt-work",
        redacted: "echo [redacted]",
      },
    ]);
    // The lease is released once the read is over.
    expect(redactSigningValues(TOKEN)).toBe(TOKEN);
  });

  test("the two-window shape reads both windows", async () => {
    mode = "two";
    const read = await readCodexAccountUsage(account, { sign, now: () => NOW });
    expect(read.kind === "usage" && read.usage.windows.map((w) => w.displayId)).toEqual([
      "5h",
      "7d",
    ]);
  });

  test("a malformed body is no reading", async () => {
    mode = "malformed";
    expect(await readCodexAccountUsage(account, { sign })).toEqual({
      kind: "failed",
      reason: "malformed",
    });
  });

  test("a 401 carries the real status", async () => {
    mode = "401";
    expect(await readCodexAccountUsage(account, { sign })).toEqual({
      kind: "failed",
      reason: "http",
      status: 401,
    });
  });

  test("a closed port is unreachable, with no invented status", async () => {
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const url = `${closed.url}backend-api/codex/responses`;
    closed.stop(true);
    const read = await readCodexAccountUsage(account, {
      sign: async () => ({ ...(await sign()), endpoint: url }),
    });
    expect(read).toEqual({ kind: "failed", reason: "unreachable" });
  });

  test("a failed sign is not-signed; a sign for another account is never read", async () => {
    let fetched = 0;
    const fetchImpl = (async () => {
      fetched++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    expect(
      await readCodexAccountUsage(account, {
        sign: async () => {
          throw new Error("refresh rejected");
        },
        fetchImpl,
      })
    ).toEqual({ kind: "failed", reason: "not-signed" });
    expect(
      await readCodexAccountUsage(account, {
        sign: async () => ({ ...(await sign()), account: { ...account, id: "bbbbbbbbbbbb" } }),
        fetchImpl,
      })
    ).toEqual({ kind: "failed", reason: "wrong-account" });
    expect(fetched).toBe(0);
  });
});

describe("codexUsageLine", () => {
  const usage = parseCodexUsageBody(weeklyOnly, NOW)!;
  test("a reading prints its windows and resets", () => {
    const line = codexUsageLine({ kind: "recorded", usage, cleared: false }, NOW);
    expect(line).toMatch(/^Usage now: week 3% used, resets in \d+d( \d+h)?\.$/);
  });
  test("a spent account names the spent window and its reset", () => {
    const spent: CodexUsageRecord = {
      kind: "exhausted",
      usage: { ...usage, windows: [{ ...usage.windows[0]!, usedFraction: 1 }] },
      resetAt: RESET_AT_S * 1000,
      estimated: false,
    };
    expect(codexUsageLine(spent, NOW)).toStartWith("This account is at its week limit; resets ");
  });
  test("a failed read never claims a number", () => {
    expect(
      codexUsageLine({ kind: "failed", read: { kind: "failed", reason: "unreachable" } }, NOW)
    ).toBe("Could not read usage yet; it appears after the next request.");
  });
});

// Login, then the reading: recorded through the pool into state.json, shown by
// the account list. A subprocess gets HOME before Bun starts.
const program = String.raw`
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const { CodexAccountManagement } = await import(process.env.MANAGEMENT_URL);
const { FileTokenStore, LegacyCodexFileStore } = await import(process.env.TOKEN_URL);
const { StateStore } = await import(process.env.STATE_URL);
const { AccountPool } = await import(process.env.POOL_URL);
const { AccountRegistry } = await import(process.env.REGISTRY_URL);
const { accountView } = await import(process.env.VIEW_URL);
const { refreshCodexAccountUsage, codexUsageLine } = await import(process.env.WHAM_URL);
const realFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error("Network forbidden in usage tests"); };
const configPath = process.env.CLAUDISH_CONFIG;
mkdirSync(join(process.env.HOME, ".claudish"), {recursive: true});
writeFileSync(configPath, JSON.stringify({version:"1.0.0", defaultProfile:"default", profiles:{}}));
const percent = Number(process.env.PERCENT);
const resetAt = 4102444800; // 2100-01-01, seconds
let reads = 0;
const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  reads++;
  if (process.env.READ === "down") return new Response("down", { status: 503 });
  return Response.json({ plan_type: "pro", rate_limit: { primary_window: { used_percent: percent, limit_window_seconds: 604800, reset_at: resetAt }, secondary_window: null } });
} });
let now = 1700000000000;
const fileStore = new FileTokenStore();
const state = new StateStore({ now: () => now });
let seq = 0;
const deps = {
  configPath: () => configPath, now: () => now,
  newId: () => (++seq).toString(36).padStart(12, "a"),
  pkce: async () => ({credentials:{access_token:"test-access-" + seq, refresh_token:"test-refresh", expires_at:2000000000000}, identity:{chatgptAccountId:"identity-work", email:"work@example.com", plan:"Pro"}}),
  print: () => {}, confirm: async () => true, interactive: () => false,
  newStore: () => fileStore, store: kind => kind === "legacy-codex-file" ? new LegacyCodexFileStore() : fileStore,
  state, invalidate: () => {},
};
const manager = new CodexAccountManagement(deps);
await manager.run({verb:"add", label:"work"});
const ref = manager.loggedIn;
// A spent mark from before the login.
await state.markExhausted(ref, now + 86400000);
now += 1000;
await manager.loginCodex();
const account = manager.loggedIn;
now += 1000;
// A mark decided after the login (a 429 then): only a fresh reading can clear it.
if (process.env.MARK_AFTER) { await state.markExhausted(account, now + 86400000); now += 1000; }
const markedBefore = state.stateFor(account).state.exhaustedUntil ?? null;
const pool = new AccountPool("openai-codex", { state, now: () => now, registry: new AccountRegistry({ configPath: () => configPath }) });
const record = await refreshCodexAccountUsage(account, {
  pool, now: () => now, fetchImpl: realFetch,
  sign: async () => ({ arm: "oauth", account, endpoint: listener.url + "backend-api/codex/responses", headers: { Authorization: "Bearer test-access-token-xyz" } }),
});
const description = pool.describe();
const view = accountView(description.accounts[0], description, now);
const fresh = JSON.parse(readFileSync(join(process.env.CLAUDISH_ACCOUNTS_DIR, "state.json"), "utf8"));
const node = Object.values(fresh.providers?.["openai-codex"]?.accounts ?? fresh.accounts ?? {})[0] ?? null;
listener.stop(true);
console.log("RESULT " + JSON.stringify({ markedBefore, reads, kind: record.kind, line: codexUsageLine(record, now), status: view.status, usage: view.usage, exhaustedUntil: pool.observationState(account).exhaustedUntil, resetAtMs: resetAt * 1000, node }));
`;

async function loginThenRead(env: Record<string, string>): Promise<any> {
  const root = mkdtempSync(join(tmpdir(), "claudish-wham-login-"));
  try {
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: {
        ...process.env,
        HOME: root,
        CLAUDISH_CONFIG: join(root, "config.json"),
        CLAUDISH_ACCOUNTS_DIR: join(root, "accounts"),
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        CLAUDISH_DISABLE_CATALOG_WARM: "1",
        CLAUDISH_ACCOUNTS_FAULT: "",
        CLAUDISH_TEST_UPSTREAM: "",
        MANAGEMENT_URL: new URL("../management.js", import.meta.url).href,
        TOKEN_URL: new URL("../token-store.js", import.meta.url).href,
        STATE_URL: new URL("../state-store.js", import.meta.url).href,
        POOL_URL: new URL("../pool.js", import.meta.url).href,
        REGISTRY_URL: new URL("../registry.js", import.meta.url).href,
        VIEW_URL: new URL("../account-view.js", import.meta.url).href,
        WHAM_URL: new URL("./codex-wham.js", import.meta.url).href,
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, stdout + stderr).toBe(0);
    const result = stdout.split("\n").find((line) => line.startsWith("RESULT "));
    expect(result, stdout + stderr).toBeDefined();
    return JSON.parse(result!.slice(7));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the reading after a login", () => {
  test("login + 3% reads ready with usage 7d 3%", async () => {
    const result = await loginThenRead({ PERCENT: "3" });
    expect(result.reads).toBe(1);
    expect(result.kind).toBe("recorded");
    expect(result.line).toMatch(/^Usage now: week 3% used, resets in \d+d( \d+h)?\.$/);
    expect(result.status).toMatch(/^(active|ready)$/);
    expect(result.usage).toEqual({
      kind: "windows",
      windows: [
        {
          name: "week",
          usedPercent: 3,
          resetsIn: expect.stringMatching(/^\d+d( \d+h)?$/),
          resetsInMs: expect.any(Number),
          text: expect.stringMatching(/^week 3% used, resets in \d+d( \d+h)?$/),
          overThreshold: false,
          // The reading's own reset (2100-01-01): a week or more away reads as its day and month.
          detail: expect.stringMatching(/^week 3% used, resets in \d+d( \d+h)? \(\d{1,2} \w{3}\)$/),
        },
      ],
    });
    expect(result.exhaustedUntil).toBeUndefined();
  });

  test("login + 100% reads exhausted until the vendor's own reset", async () => {
    const result = await loginThenRead({ PERCENT: "100" });
    expect(result.reads).toBe(1);
    expect(result.kind).toBe("exhausted");
    expect(result.line).toStartWith("This account is at its week limit; resets ");
    expect(result.status).toBe("exhausted");
    expect(result.exhaustedUntil).toBe(result.resetAtMs);
  });

  test("a failed read leaves the login's state: usage unknown, not exhausted", async () => {
    const result = await loginThenRead({ PERCENT: "3", READ: "down" });
    expect(result.reads).toBe(1);
    expect(result.kind).toBe("failed");
    expect(result.line).toBe("Could not read usage yet; it appears after the next request.");
    expect(result.status).toMatch(/^(active|ready)$/);
    expect(result.exhaustedUntil).toBeUndefined();
  });

  test("a reading below 100% clears an exhaustion mark still in the future (vendor reset)", async () => {
    const result = await loginThenRead({ PERCENT: "3", MARK_AFTER: "1" });
    expect(result.markedBefore).not.toBeNull();
    expect(result.kind).toBe("recorded");
    expect(result.status).toMatch(/^(active|ready)$/);
    expect(result.exhaustedUntil).toBeUndefined();
  });
});

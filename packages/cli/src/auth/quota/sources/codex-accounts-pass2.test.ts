import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// `claudish usage codex`: one read-only usage read per configured account,
// signed for that account through the Codex transport and the account pool.
// A subprocess gets HOME before Bun starts; tokens live in file stores only.
const src = resolve(import.meta.dir, "../../..");
const program = String.raw`
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const src = process.env.TEST_SRC;
const configPath = process.env.CLAUDISH_CONFIG;
mkdirSync(join(process.env.HOME, ".claudish"), { recursive: true });
writeFileSync(configPath, JSON.stringify({ version: "1.0.0", defaultProfile: "default", profiles: {} }));
const { CodexAccountManagement } = await import(src + "/auth/accounts/management.ts");
const { FileTokenStore } = await import(src + "/auth/accounts/token-store.ts");
const { getStateStore } = await import(src + "/auth/accounts/state-store.ts");
const fileStore = new FileTokenStore();
let seq = 0, identity;
const manager = new CodexAccountManagement({
  configPath: () => configPath,
  newId: () => (++seq).toString(36).padStart(12, "a"),
  pkce: async () => ({ credentials: { access_token: "quota-test-access-" + identity, refresh_token: "quota-test-refresh-" + identity, expires_at: Date.now() + 86400000 }, identity: { chatgptAccountId: "chatgpt-" + identity, email: identity + "@example.com", plan: "Pro" } }),
  print: () => {}, confirm: async () => true, interactive: () => false,
  newStore: () => fileStore, store: () => fileStore, state: getStateStore(),
});
for (const label of ["work", "home"]) { identity = label; await manager.run({ verb: "add", label }); }

const seen = [];
const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  const url = new URL(req.url);
  const auth = req.headers.get("authorization");
  seen.push({ method: req.method, path: url.pathname, auth, account: req.headers.get("chatgpt-account-id") });
  if (process.env.SCENARIO === "one-down" && auth === "Bearer quota-test-access-home") return new Response("rejected", { status: 401 });
  const pct = auth === "Bearer quota-test-access-work" ? 3 : 100;
  return Response.json({ plan_type: "pro", rate_limit: { primary_window: { used_percent: pct, limit_window_seconds: 604800, reset_at: 4102444800 }, secondary_window: null } });
} });
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== "https://chatgpt.com") throw new Error("unexpected target " + url.href);
  return realFetch(new URL(url.pathname, listener.url), init);
};
const { codexQuotaAdapter } = await import(src + "/auth/quota/sources/codex.ts");
const { getAccountPool } = await import(src + "/auth/accounts/pool.ts");
const { AccountRegistry, setAccountRegistryForTests } = await import(src + "/auth/accounts/registry.ts");
setAccountRegistryForTests(new AccountRegistry({ configPath: () => configPath }));
try {
  const readings = await codexQuotaAdapter.fetchAccounts();
  const pool = getAccountPool("openai-codex");
  const marks = pool.accounts().map((r) => [r.label, pool.observationState({ provider: "openai-codex", id: r.id, label: r.label }).exhaustedUntil ?? null]);
  console.log("RESULT " + JSON.stringify({ readings, seen, marks }));
} finally { listener.stop(true); }
`;

async function run(scenario: string): Promise<any> {
  const root = mkdtempSync(join(tmpdir(), "claudish-quota-accounts-"));
  try {
    const child = Bun.spawn([process.execPath, "-e", program], {
      cwd: resolve(src, ".."),
      env: {
        ...process.env,
        HOME: root,
        TEST_SRC: src,
        SCENARIO: scenario,
        CLAUDISH_CONFIG: join(root, "config.json"),
        CLAUDISH_ACCOUNTS_DIR: join(root, "accounts"),
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        CLAUDISH_DISABLE_CATALOG_WARM: "1",
        CLAUDISH_ACCOUNTS_FAULT: "",
        CLAUDISH_TEST_UPSTREAM: "",
        OPENAI_CODEX_API_KEY: "",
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
    const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
    expect(line, stdout + stderr).toBeDefined();
    return JSON.parse(line!.slice(7));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("quota codex reads each of two accounts once, signed for that account", async () => {
  const result = await run("two");
  expect(result.seen).toEqual([
    {
      method: "GET",
      path: "/backend-api/wham/usage",
      auth: "Bearer quota-test-access-work",
      account: "chatgpt-work",
    },
    {
      method: "GET",
      path: "/backend-api/wham/usage",
      auth: "Bearer quota-test-access-home",
      account: "chatgpt-home",
    },
  ]);
  expect(result.readings.map((r: any) => [r.account, r.plan?.windows])).toEqual([
    ["work", [{ id: "7d", used_pct: 3, resets_at: "2100-01-01T00:00:00.000Z" }]],
    ["home", [{ id: "7d", used_pct: 100, resets_at: "2100-01-01T00:00:00.000Z" }]],
  ]);
  // The spent account is marked exhausted until the vendor's own reset.
  expect(result.marks).toEqual([
    ["work", null],
    ["home", 4102444800000],
  ]);
});

test("one account's failed read is reported for it alone", async () => {
  const result = await run("one-down");
  expect(result.seen).toHaveLength(2);
  expect(result.readings[0].plan.windows[0].used_pct).toBe(3);
  expect(result.readings[1]).toEqual({ account: "home", error: "Could not read usage." });
  expect(result.marks[1]).toEqual(["home", null]);
});

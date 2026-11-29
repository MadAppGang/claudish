import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `claudish login codex [label]`: the label picks the account to log in.
// A subprocess gets HOME before Bun starts; only injected file stores handle credentials.
const program = String.raw`
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const { CodexAccountManagement } = await import(process.env.MANAGEMENT_URL);
const { FileTokenStore, LegacyCodexFileStore } = await import(process.env.TOKEN_URL);
const { StateStore } = await import(process.env.STATE_URL);
const { accountTokenPath } = await import(process.env.PATHS_URL);
globalThis.fetch = () => { throw new Error("Network forbidden in login-label tests"); };
const configPath = process.env.CLAUDISH_CONFIG;
mkdirSync(join(process.env.HOME, ".claudish"), {recursive: true});
writeFileSync(configPath, JSON.stringify({version:"1.0.0", defaultProfile:"default", profiles:{}}));
const rows = () => JSON.parse(readFileSync(configPath, "utf8")).subscriptionAccounts?.["openai-codex"]?.accounts ?? [];
const fileStore = new FileTokenStore();
const legacyStore = new LegacyCodexFileStore();
let seq = 0, pkceCount = 0, chooserCount = 0;
let identity = {chatgptAccountId:"identity-work", email:"work@example.com", plan:"Pro"};
const login = value => ({credentials:{access_token:"test-access-" + pkceCount, refresh_token:"test-refresh-" + pkceCount, expires_at:2000000000000}, identity:value});
const deps = {
  configPath: () => configPath, now: () => 1700000000000,
  newId: () => (++seq).toString(36).padStart(12, "a"),
  pkce: async () => { pkceCount++; return login(identity); },
  print: () => {},
  confirm: async () => true,
  interactive: () => false,
  chooseAccount: async () => { chooserCount++; throw new Error("a labelled login must not ask"); },
  newStore: () => fileStore,
  store: kind => kind === "legacy-codex-file" ? legacyStore : fileStore,
  state: new StateStore(), invalidate: () => {},
};
const manager = new CodexAccountManagement(deps);
const add = async (label, id) => {
  identity = {chatgptAccountId:"identity-" + id, email:id + "@example.com", plan:"Pro"};
  return manager.run({verb:"add", label});
};
const failure = async action => { try { await action(); return null; } catch (e) { return e.message; } };
const tokens = () => rows().map(row => [row.label, readFileSync(accountTokenPath("openai-codex", row.id), "utf8")]);
const scenario = process.env.SCENARIO;
let result;
if (scenario === "two-label") {
  await add("work", "work");
  await add("spare", "spare");
  const before = tokens(), count = pkceCount;
  identity = {chatgptAccountId:"identity-spare", email:"spare@example.com", plan:"Pro"};
  const lines = await manager.loginCodex("spare");
  result = {lines, before, after:tokens(), logins:pkceCount - count, chooserCount};
} else if (scenario === "two-unknown") {
  await add("work", "work");
  await add("spare", "spare");
  const before = tokens(), count = pkceCount;
  const error = await failure(() => manager.loginCodex("nope"));
  result = {error, before, after:tokens(), logins:pkceCount - count};
} else if (scenario === "two-no-terminal") {
  await add("work", "work");
  await add("spare", "spare");
  const error = await failure(() => manager.loginCodex());
  result = {error, chooserCount};
} else if (scenario === "one-no-label") {
  await add("work", "work");
  const count = pkceCount;
  identity = {chatgptAccountId:"identity-work", email:"work@example.com", plan:"Pro"};
  const lines = await manager.loginCodex();
  result = {lines, logins:pkceCount - count};
} else if (scenario === "one-wrong-label") {
  await add("work", "work");
  const before = tokens(), count = pkceCount;
  const error = await failure(() => manager.loginCodex("home"));
  result = {error, before, after:tokens(), logins:pkceCount - count};
} else if (scenario === "none-label") {
  const error = await failure(() => manager.loginCodex("work"));
  result = {error, logins:pkceCount, rows:rows()};
} else if (scenario === "use") {
  await add("work", "work");
  await add("spare", "spare");
  const preferred = () => JSON.parse(readFileSync(configPath, "utf8")).subscriptionAccounts["openai-codex"].preferred ?? null;
  const ids = Object.fromEntries(rows().map(row => [row.label, row.id]));
  const lines = await manager.run({verb:"use", selector:"spare"});
  const afterUse = preferred();
  // The pool reads the preference from the account list's settings.
  const { AccountRegistry } = await import(new URL("./registry.js", process.env.MANAGEMENT_URL).href);
  const { AccountPool } = await import(new URL("./pool.js", process.env.MANAGEMENT_URL).href);
  const described = new AccountPool("openai-codex", { registry: new AccountRegistry({ configPath: () => configPath }), state: deps.state }).describe().preferred;
  const again = await manager.run({verb:"use", selector:"spare@example.com"});
  const unknown = await failure(() => manager.run({verb:"use", selector:"nope"}));
  await manager.run({verb:"disable", selector:"work"});
  const disabled = await failure(() => manager.run({verb:"use", selector:"work"}));
  await manager.run({verb:"remove", selector:"spare", yes:true});
  result = {ids, lines, afterUse, described, again, unknown, disabled, afterRemove:preferred()};
} else throw new Error("Unknown scenario " + scenario);
console.log("RESULT " + JSON.stringify(result));
`;

async function run(scenario: string): Promise<any> {
  const root = mkdtempSync(join(tmpdir(), "claudish-login-label-"));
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
        SCENARIO: scenario,
        MANAGEMENT_URL: new URL("./management.js", import.meta.url).href,
        TOKEN_URL: new URL("./token-store.js", import.meta.url).href,
        STATE_URL: new URL("./state-store.js", import.meta.url).href,
        PATHS_URL: new URL("./paths.js", import.meta.url).href,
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

test("with two accounts, a label logs in that account only, without asking", async () => {
  const r = await run("two-label");
  expect(r.logins).toBe(1);
  expect(r.chooserCount).toBe(0);
  expect(r.lines.join("\n")).toContain("spare");
  const [workBefore, spareBefore] = r.before;
  const [workAfter, spareAfter] = r.after;
  expect(workAfter).toEqual(workBefore);
  expect(spareAfter[1]).not.toBe(spareBefore[1]);
}, 30_000);

test("with two accounts, an unknown label refuses before the browser and lists the labels", async () => {
  const r = await run("two-unknown");
  expect(r.logins).toBe(0);
  expect(r.after).toEqual(r.before);
  expect(r.error).toBe("No Codex account is named nope. The accounts are: work, spare.");
}, 30_000);

test("with two accounts and no terminal, the refusal names `claudish login codex <label>`", async () => {
  const r = await run("two-no-terminal");
  expect(r.chooserCount).toBe(0);
  expect(r.error).toBe("Codex has 2 accounts; log one in with `claudish login codex <label>`.");
}, 30_000);

test("with one account, no label logs it in", async () => {
  const r = await run("one-no-label");
  expect(r.logins).toBe(1);
  expect(r.lines.join("\n")).toContain("work");
}, 30_000);

test("with one account, a label that is not its label refuses", async () => {
  const r = await run("one-wrong-label");
  expect(r.logins).toBe(0);
  expect(r.after).toEqual(r.before);
  expect(r.error).toBe("No Codex account is named home. The accounts are: work.");
}, 30_000);

test("with no account, a label refuses and names the unlabelled login", async () => {
  const r = await run("none-label");
  expect(r.logins).toBe(0);
  expect(r.rows).toEqual([]);
  expect(r.error).toBe(
    "There is no Codex account named work yet; run `claudish login codex` without a label."
  );
}, 30_000);

test("account use records the account tried first; unknown and disabled accounts refuse", async () => {
  const result = await run("use");
  expect(result.afterUse).toBe(result.ids.spare);
  expect(result.lines[0]).toContain("is now used first");
  // The same account again, by email: unchanged.
  expect(result.again[0]).toContain("is already used first");
  expect(result.unknown).toBe("No Codex account is named nope. The accounts are: work, spare.");
  expect(result.described).toBe(result.ids.spare);
  expect(result.disabled).toContain("is disabled; enable it first");
  // Removing the preferred account clears the preference.
  expect(result.afterRemove).toBeNull();
}, 30_000);

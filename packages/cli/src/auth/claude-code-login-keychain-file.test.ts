import { setKeychainTestDeps } from "../providers/keychain.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { mkdirSync, symlinkSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { ClaudeCodeItemTargetRefusedError, readClaudeCodeItem, startItemWriter } = await import(
  "./claude-code-credentials.js"
);
const { FakeClaudeCodeItem, claudeCodeItemFor } = await import("./claude-code-item.test-helper.js");

const MCP_ONLY = '{"mcpOAuth":{"example":{"configured":true}}}';
const MARKER = ["credential", "file", "marker"].join("-");
const FILE_LOGIN = JSON.stringify({ claudeAiOauth: null, note: MARKER });
const BROKEN = `{"note":"${MARKER}"`;
const ITEM = claudeCodeItemFor({
  access: ["fake", "access"].join("-"),
  refresh: ["fake", "refresh"].join("-"),
});

let fake: InstanceType<typeof FakeClaudeCodeItem>;
beforeEach(() => {
  fake = new FakeClaudeCodeItem({ backend: "login-keychain", item: ITEM });
});
afterEach(() => fake.cleanup());
afterAll(() => setKeychainTestDeps(null));

// REGRESSION: a .credentials.json that holds only MCP server logins refused every Claude switch.
test("an MCP-only file allows a read grant and the item is returned", async () => {
  writeFileSync(fake.credentialsFile, MCP_ONLY);
  const grant = fake.grant("read");

  expect(grant.binding.backend).toBe("login-keychain");
  expect((await readClaudeCodeItem(grant, grant.binding, 1_000))?.item).toEqual(ITEM);
  expect(fake.calls.map(({ op }) => op)).toEqual(["find-generic-password"]);
});

function expectRefusal(error: unknown, reason: string) {
  expect(fake.calls).toEqual([]);
  expect(error).toBeInstanceOf(ClaudeCodeItemTargetRefusedError);
  if (!(error instanceof ClaudeCodeItemTargetRefusedError)) throw error;
  expect(error.message).toContain(fake.credentialsFile);
  expect(error.message).not.toContain(MARKER);
  expect(error.message).toContain(reason);
}

async function refused(action: () => unknown | Promise<unknown>, reason: string) {
  const result = await Promise.resolve()
    .then(action)
    .then(
      () => ({ kind: "allowed" as const }),
      (error: unknown) => ({ kind: "refused" as const, error })
    );
  if (result.kind === "allowed") throw new Error("expected the item target to refuse access");
  expectRefusal(result.error, reason);
}

const MODES = ["read", "write"] as const;
for (const mode of MODES) {
  test(`${mode} grant allows an absent file`, () => {
    expect(fake.grant(mode).mode).toBe(mode);
    expect(fake.calls).toEqual([]);
  });

  test(`${mode} grant allows an empty object`, () => {
    writeFileSync(fake.credentialsFile, "{}");
    expect(fake.grant(mode).mode).toBe(mode);
    expect(fake.calls).toEqual([]);
  });

  test.each([
    ["Claude login", FILE_LOGIN, "holds a Claude login"],
    ["broken JSON", BROKEN, "could not be checked for a Claude login"],
    ["empty file", "", "could not be checked for a Claude login"],
  ])(`${mode} grant refuses %s without quoting file data`, async (_label, content, reason) => {
    writeFileSync(fake.credentialsFile, content);
    await refused(() => fake.grant(mode), reason);
  });

  test(`${mode} grant refuses a symlink even to an MCP-only file`, async () => {
    const target = join(fake.root, "mcp-only.json");
    writeFileSync(target, MCP_ONLY);
    symlinkSync(target, fake.credentialsFile);
    await refused(() => fake.grant(mode), "could not be checked for a Claude login");
  });

  test(`${mode} grant refuses a directory`, async () => {
    mkdirSync(fake.credentialsFile);
    await refused(() => fake.grant(mode), "could not be checked for a Claude login");
  });
}

test("an MCP-only file allows a write grant and an update to the item", async () => {
  writeFileSync(fake.credentialsFile, MCP_ONLY);
  const grant = fake.grant("write");
  const next = { ...ITEM, note: "updated" };
  const writer = await startItemWriter(grant, grant.binding, next);
  try {
    await writer.send();
    expect(await writer.exited).toBe(0);
    expect(fake.item()).toEqual(next);
    expect(fake.calls.map(({ op }) => op)).toEqual(["add-generic-password"]);
  } finally {
    await writer.abandon();
  }
});

test("the next read refuses after an MCP-only file gains a Claude login", async () => {
  writeFileSync(fake.credentialsFile, MCP_ONLY);
  const grant = fake.grant("read");
  writeFileSync(fake.credentialsFile, FILE_LOGIN);

  await refused(() => readClaudeCodeItem(grant, grant.binding, 1_000), "holds a Claude login");
});

test("writer start refuses after an MCP-only file gains a Claude login", async () => {
  writeFileSync(fake.credentialsFile, MCP_ONLY);
  const grant = fake.grant("write");
  writeFileSync(fake.credentialsFile, FILE_LOGIN);

  await refused(async () => {
    const writer = await startItemWriter(grant, grant.binding, ITEM);
    await writer.abandon();
  }, "holds a Claude login");
});

test("a started writer refuses to send after an MCP-only file gains a Claude login", async () => {
  writeFileSync(fake.credentialsFile, MCP_ONLY);
  const grant = fake.grant("write");
  const writer = await startItemWriter(grant, grant.binding, { ...ITEM, note: "not written" });
  try {
    writeFileSync(fake.credentialsFile, FILE_LOGIN);
    await refused(() => writer.send(), "holds a Claude login");
    expect(fake.item()).toEqual(ITEM);
  } finally {
    await writer.abandon();
  }
});

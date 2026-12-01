import { setKeychainTestDeps } from "../providers/keychain.js";
setKeychainTestDeps({
  run() {
    throw new Error("unexpected keychain run");
  },
  runAsync() {
    throw new Error("unexpected async keychain run");
  },
  spawnAsync() {
    throw new Error("unexpected keychain spawn");
  },
});
const { installScratch } = await import("./scratch.js");
installScratch();
const { afterAll, expect, test } = await import("bun:test");
const { H, T, T_TOKENS, switchSetup, runSwitch } = await import(
  "../auth/accounts/claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../auth/claude-code-item.test-helper.js");
const { ClaudeAccountImport } = await import("../auth/accounts/claude-import.js");
const { ClaudeAccountManagement, IMPORT_FIRST } = await import(
  "../auth/accounts/claude-management.js"
);
const { readClaudeCodeItem, itemFingerprints, withClaudeCodeLocks } = await import(
  "../auth/claude-code-credentials.js"
);
const { claudeCodeLockPaths } = await import("../auth/claude-code-facts.js");
const { recoverClaudeHandoff } = await import("../auth/accounts/claude-handoff.js");
const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
async function setup(opts: Parameters<typeof switchSetup>[0] = {}) {
  const s = await switchSetup(opts);
  setups.push(s);
  return s;
}
afterAll(() => {
  for (const s of setups) s.fake.cleanup();
  setKeychainTestDeps(null);
});

test.each(["late read", "late send", "live writer"])(
  "REQ-33: %s preserves the item or leaves its locks and journal",
  async (kind) => {
    const s = await setup(
      kind === "late read" ? { delayMs: 2100 } : kind === "live writer" ? { writerHangs: true } : {}
    );
    const before = s.fake.raw();
    if (kind === "late send") {
      const commit = s.state.commitOwnership.bind(s.state);
      s.state.commitOwnership = async (mutate, opts) => {
        await commit(mutate, opts);
        if (s.state.ownershipSnapshot({ force: true }).handoff) s.fake.clock += 3050;
      };
    }
    const err = await runSwitch(s).then(
      () => null,
      (e) => e
    );
    expect(err?.exitCode).toBe(kind === "live writer" ? 3 : 1);
    const snap = s.state.ownershipSnapshot({ force: true });
    const locks = claudeCodeLockPaths(s.fake.configDir);
    if (kind === "live writer") {
      expect(snap.handoff).toMatchObject({ from: H, to: T });
      expect(locks.every((p) => existsSync(p))).toBe(true);
    } else {
      expect(snap.handoff).toBeUndefined();
      expect(s.fake.raw()).toBe(before);
      expect(locks.some((p) => existsSync(p))).toBe(false);
    }
  }
);
test("REQ-33: a hold past ten seconds leaves every acquired directory in place", async () => {
  const s = await setup();
  const g = s.fake.grant("write");
  const paths = claudeCodeLockPaths(g.binding.configDir);
  await withClaudeCodeLocks(g, g.binding, { firstWaitMs: 0, laterWaitMs: 0 }, async () => {
    expect(paths.every((p) => existsSync(p))).toBe(true);
    s.fake.clock += 10001;
  });
  expect(paths.every((p) => existsSync(p))).toBe(true);
});
async function openJournal(s: Setup) {
  const grant = s.fake.grant("write");
  const held = itemFingerprints(await readClaudeCodeItem(grant, grant.binding, 1000))!;
  const next = claudeCodeItemFor(T_TOKENS);
  const target = itemFingerprints({
    raw: JSON.stringify(next),
    item: next,
    oauth: next.claudeAiOauth as Record<string, unknown>,
  })!;
  await s.state.commitOwnership((doc) => {
    doc.handoff = {
      version: 1,
      id: crypto.randomUUID(),
      provider: "native-anthropic",
      from: H,
      to: T,
      writer: { pid: 1987654321, started: "Mon Dec  1 00:00:00 2026" },
      target: grant.binding,
      itemBefore: { ...held, otherKeys: {} },
      toAfter: target,
      itemCreated: s.fake.createdAt(),
    };
  });
}
test.each([false, true])(
  "REQ-34: adoption binds the item and names the displaced login (journal %s)",
  async (journal) => {
    const s = await setup();
    const grant = s.fake.grant("write");
    if (journal) await openJournal(s);
    const other = claudeCodeItemFor({
      ...T_TOKENS,
      access: "rotated-test-access",
      refresh: "rotated-test-refresh",
    });
    s.fake.setItem(other);
    if (journal)
      expect(await recoverClaudeHandoff({ grant, deps: s.deps })).toBe("other-item-state");
    const expected = itemFingerprints(await readClaudeCodeItem(grant, grant.binding, 1000))!;
    const { AccountRegistry } = await import("../auth/accounts/registry.js");
    const registry = new AccountRegistry({ env: s.env, configPath: () => s.config });
    const records = registry.snapshot("native-anthropic").accounts["native-anthropic"];
    const target = records.find((r) => r.id === T)!;
    const label = records.find((r) => r.id === H)!.label;
    const profile = {
      accountUuid: target.identity.accountUuid!,
      email: "target@example.invalid",
      plan: "max",
    };
    const lines: string[] = [];
    const importer = new ClaudeAccountImport({
      ...s.deps,
      grant,
      profile: async () => profile,
      newStore: () => s.store,
      print: (line) => lines.push(line),
    });
    const output = await importer.run();
    const snap = s.state.ownershipSnapshot({ force: true });
    expect(snap.accounts[T]).toMatchObject({
      owner: "claude-code",
      heldItem: grant.binding,
      boundAccess: expected.access,
    });
    expect(snap.accounts[H]?.owner).toBeUndefined();
    expect(snap.handoff).toBeUndefined();

    expect([...lines, ...output].join("\n")).toContain("login claude " + label);
  }
);
test.each(["add before import", "login held", "login in handoff"])(
  "REQ-35: refuses %s without changing the registered accounts",
  async (kind) => {
    const s = await setup();
    if (kind === "add before import") writeFileSync(s.config, "{}");
    if (kind === "login in handoff") await openJournal(s);
    const before = readFileSync(s.config);
    const manager = new ClaudeAccountManagement({
      ...s.deps,
      grant: s.fake.grant("read"),
      login: async () => {
        throw new Error("unexpected interactive login");
      },
    });
    const op =
      kind === "add before import"
        ? manager.run({ verb: "add", label: "new" })
        : manager.run({ verb: "login", id: kind === "login held" ? H : T });
    if (kind === "add before import") await expect(op).rejects.toThrow(IMPORT_FIRST);
    else await expect(op).rejects.toThrow(kind === "login held" ? /Claude Code/i : /resume/i);
    expect(readFileSync(s.config)).toEqual(before);
  }
);

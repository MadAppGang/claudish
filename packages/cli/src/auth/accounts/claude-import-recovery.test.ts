/**
 * Recovery of an account claudish holds after Claude Code's own `/login`
 * replaced its login: the login in Claude Code's item is now that account's,
 * claudish's stored copy is stale and marked for a new login, so the account
 * reads `relogin required`. `add claude --from-claude-code` adopts the item's
 * login for that same row: Claude Code holds it from then on, the mark is gone,
 * and the account reads `active` again. The item is only read.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { readFileSync, writeFileSync } = await import("node:fs");
const { H, T, T_BLOCK, T_TOKENS, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { claudeCodeGlobalConfigPath } = await import("../claude-code-facts.js");
const { ClaudeAccountImport } = await import("./claude-import.js");
const { claudeOwnership } = await import("./claude-ownership.js");
const { claudeAccountNode } = await import("./state-store.js");
const { fingerprintOf } = await import("./token-store.js");
const { tableRowOf } = await import("../../accounts-cli/views/usage-view.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
type Row = Parameters<typeof tableRowOf>[0];
type View = Parameters<typeof tableRowOf>[1];

const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

/** The login Claude Code's `/login` wrote for T's account. */
const T_NEW = { access: "sk-ant-oat-target-relogin", refresh: "sk-ant-ort-target-relogin" };
/** A login of an account no row is. */
const U_TOKENS = { access: "sk-ant-oat-unregistered", refresh: "sk-ant-ort-unregistered" };
const U_UUID = "cccccccc-unregistered-uuid";
const U_ID = "dddddddddddd";

const PROFILES: Record<string, { accountUuid: string; organizationUuid: string; email: string }> = {
  [T_NEW.access]: {
    accountUuid: T_BLOCK.accountUuid,
    organizationUuid: T_BLOCK.organizationUuid,
    email: T_BLOCK.emailAddress,
  },
  [U_TOKENS.access]: {
    accountUuid: U_UUID,
    organizationUuid: "unregistered-org",
    email: "unregistered@example.invalid",
  },
};
const profile = async (access: string) => {
  const found = PROFILES[access];
  if (!found) throw new Error("unexpected profile read");
  return found;
};

const REF = { provider: "native-anthropic" as const, id: T, label: "target" };

/**
 * T is claudish's, with a stored login whose refresh Anthropic refused (the
 * `needsReauth` mark a failed refresh writes); Claude Code's item and its
 * config file now hold `item` and `shown`, as Claude Code's `/login` leaves them.
 */
async function staleHeldRow(
  item: { access: string; refresh: string },
  shown: { accountUuid: string; organizationUuid: string; emailAddress: string }
) {
  const s = await switchSetup();
  setups.push(s);
  await s.state.commitOwnership(
    (doc) => {
      claudeAccountNode(doc, T).needsReauth = {
        since: 1_700_000_000_000,
        attempts: 1,
        lastReason: "invalid_grant",
        failedGeneration: 1,
        failedFingerprint: fingerprintOf(T_TOKENS.refresh),
      };
    },
    { deadline: Date.now() + 5_000 }
  );
  s.fake.setItem(claudeCodeItemFor(item));
  writeFileSync(
    claudeCodeGlobalConfigPath(s.env),
    `${JSON.stringify({ numStartups: 2, oauthAccount: shown }, null, 2)}\n`
  );
  const stored = await s.store.read(REF, { uncached: true });
  return { s, stored, itemBefore: s.fake.raw() };
}

function configRows(s: Setup): { id: string; label: string; identity?: Record<string, unknown> }[] {
  return JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"]
    .accounts;
}

function accountState(s: Setup, id: string) {
  return s.state.read(true).state.providers["native-anthropic"]?.accounts[id] ?? {};
}

/** T's status cell as `usage claude` computes it, from the files as they stand. */
function statusOf(s: Setup, id: string, shown: { accountUuid: string; organizationUuid: string }) {
  const record = configRows(s).find((r) => r.id === id);
  const row = {
    ref: { provider: "native-anthropic", id },
    record: { identity: record?.identity ?? {} },
    state: accountState(s, id),
    holder: claudeOwnership(s.state.ownershipSnapshot({ force: true }), { ...REF, id }),
  } as unknown as Row;
  const view = {
    email: record?.identity?.email,
    label: record?.label ?? id,
    enabled: true,
    status: "ready",
    active: false,
    usage: { kind: "windows", windows: [] },
  } as unknown as View;
  return tableRowOf(row, view, undefined, shown).status;
}

function importer(s: Setup) {
  return new ClaudeAccountImport({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    newId: () => U_ID,
    profile,
    print: () => {},
  });
}

const T_SHOWN = {
  accountUuid: T_BLOCK.accountUuid,
  organizationUuid: T_BLOCK.organizationUuid,
  emailAddress: T_BLOCK.emailAddress,
};

test("a relogin-required row whose account Claude Code logged in again reads active after the import, on the same row", async () => {
  const { s, itemBefore } = await staleHeldRow(T_NEW, T_SHOWN);
  const rowsBefore = configRows(s);
  expect(statusOf(s, T, T_SHOWN)).toBe("relogin required");

  const lines = await importer(s).run();

  expect(lines).toEqual([`${T_BLOCK.emailAddress} is already added.`]);
  expect(statusOf(s, T, T_SHOWN)).toBe("active");
  expect(accountState(s, T).needsReauth).toBeUndefined();
  // The same row, under its id and label; no row added.
  const rowsAfter = configRows(s);
  expect(rowsAfter.map((r) => [r.id, r.label])).toEqual(rowsBefore.map((r) => [r.id, r.label]));
  // The item is read, never written.
  expect(s.fake.raw()).toBe(itemBefore);
  expect(s.fake.calls.some((c) => c.op === "add-generic-password")).toBe(false);
});

test("the recovered row becomes Claude Code's, bound to the item's access token; the row it held before becomes claudish's", async () => {
  const { s } = await staleHeldRow(T_NEW, T_SHOWN);
  expect(claudeOwnership(s.state.ownershipSnapshot({ force: true }), REF).kind).toBe("claudish");

  await importer(s).run();

  const snap = s.state.ownershipSnapshot({ force: true });
  expect(claudeOwnership(snap, REF)).toEqual({
    kind: "claude-code",
    item: s.fake.grant("read").binding,
  });
  expect(snap.accounts[T]?.boundAccess).toBe(fingerprintOf(T_NEW.access));
  expect(snap.accounts[H]?.owner).toBe("claudish");
  expect(snap.accounts[H]?.heldItem).toBeUndefined();
});

test("the import leaves the recovered row's stale stored login in place: Claude Code refreshes the item's, and claudish never signs from the store of a row Claude Code holds", async () => {
  const { s, stored } = await staleHeldRow(T_NEW, T_SHOWN);
  expect(stored?.refreshToken).toBe(T_TOKENS.refresh);

  await importer(s).run();

  expect(await s.store.read(REF, { uncached: true })).toEqual(stored);
  expect(claudeOwnership(s.state.ownershipSnapshot({ force: true }), REF).kind).toBe("claude-code");
});

test("an item holding another account adopts that account as a new row and leaves the relogin-required row untouched", async () => {
  const shown = {
    accountUuid: U_UUID,
    organizationUuid: "unregistered-org",
    emailAddress: "unregistered@example.invalid",
  };
  const { s, stored, itemBefore } = await staleHeldRow(U_TOKENS, shown);
  const markBefore = accountState(s, T).needsReauth;

  const lines = await importer(s).run();

  expect(lines).toEqual(["Added unregistered@example.invalid."]);
  const rows = configRows(s);
  expect(rows.map((r) => r.id)).toEqual([H, T, U_ID]);
  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts[U_ID]?.owner).toBe("claude-code");
  expect(snap.accounts[U_ID]?.boundAccess).toBe(fingerprintOf(U_TOKENS.access));
  expect((await s.store.read({ ...REF, id: U_ID }, { uncached: true }))?.refreshToken).toBe(
    U_TOKENS.refresh
  );
  // T keeps its stale login, its owner and its mark.
  expect(await s.store.read(REF, { uncached: true })).toEqual(stored);
  expect(claudeOwnership(snap, REF).kind).toBe("claudish");
  expect(accountState(s, T).needsReauth).toEqual(markBefore);
  expect(statusOf(s, T, shown)).toBe("relogin required");
  expect(s.fake.raw()).toBe(itemBefore);
});

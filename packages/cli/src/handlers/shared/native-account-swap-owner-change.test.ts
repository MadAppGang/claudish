/**
 * A store lease is decided on who holds the account when it is selected, and
 * the selection then awaits (`setActive` takes the state lock). An ownership
 * commit in that gap, such as a switch of another Claude Code's login to the
 * selected account, must keep claudish from signing with its copy.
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
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-owner-change-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { StateStore, claudeAccountNode } = await import("../../auth/accounts/state-store.js");
const { selectNativeAccount } = await import("./native-account-swap.js");
const { INBOUND_BEARER, T, T_ACCESS, bindingIn, inboundForward, nativeContext, nativePoolSetup } =
  await import("./native-account-swap.test-helper.js");

const setups: { cleanup(): void }[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  rmSync(scratch, { recursive: true, force: true });
});

test("control: T, held by claudish, signs with its stored login", async () => {
  const s = await nativePoolSetup();
  setups.push(s);
  const forward = inboundForward();
  const selected = await selectNativeAccount(nativeContext(s.b1), forward);
  expect(selected.kind).toBe("use");
  if (selected.kind !== "use") return;
  expect(selected.use.lease.account.id).toBe(T);
  expect(selected.use.lease.source).toBe("store");
  expect(forward.headers.authorization).toBe(`Bearer ${T_ACCESS}`);
});

test("T handed to another Claude Code while the lease awaits: its stored login never signs", async () => {
  // Another Claude Code's item: another config directory.
  const b2 = bindingIn(join(scratch, "config-two"));
  let other: InstanceType<typeof StateStore> | undefined;
  class SwitchedDuringSetActive extends StateStore {
    override async setActive(
      ...args: Parameters<InstanceType<typeof StateStore>["setActive"]>
    ): Promise<boolean> {
      // Another process's switch commits T as Claude Code's in another item.
      await other?.commitOwnership(
        (doc) => {
          const t = claudeAccountNode(doc, T);
          t.owner = "claude-code";
          t.heldItem = { ...b2 };
        },
        { deadline: Date.now() + 5_000 }
      );
      return super.setActive(...args);
    }
  }
  const s = await nativePoolSetup({
    makeState: (opts) => {
      other = new StateStore(opts);
      return new SwitchedDuringSetActive(opts);
    },
  });
  setups.push(s);
  const forward = inboundForward();
  const selected = await selectNativeAccount(nativeContext(s.b1), forward);
  if (selected.kind === "use") expect(selected.use.lease.source).not.toBe("store");
  expect(forward.headers.authorization).not.toBe(`Bearer ${T_ACCESS}`);
  expect(forward.headers.authorization).toBe(`Bearer ${INBOUND_BEARER}`);
});

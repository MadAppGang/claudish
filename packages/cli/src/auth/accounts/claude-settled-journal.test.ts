/**
 * A journal another process settled is not the journal this one decided on.
 * `add claude --from-claude-code`'s commit closes only the exact journal its recovery
 * kept (or none, when it kept none), and `switch claude` goes on when the
 * open switch it found was settled before its own recovery read it.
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
// Restored at the end: one Bun process runs every test file.
const ENV_KEYS = ["CLAUDISH_DISABLE_KEYCHAIN", "CLAUDISH_ACCOUNT_STORE", "CLAUDISH_ACCOUNTS_DIR"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-settled-journal-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { adoptItem } = await import("./claude-import.js");
const { H, T, runSwitch, switchSetup } = await import("./claude-handoff.test-helper.js");
const { OwnershipConflictError, StateStore, claudeAccountNode } = await import("./state-store.js");
const { fingerprintOf } = await import("./token-store.js");

const setups: Awaited<ReturnType<typeof switchSetup>>[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const binding = {
  backend: "keychain-file" as const,
  service: "Claude Code-credentials-0123abcd",
  keychainAccount: "tester",
  configDir: "/scratch/config",
  keychainFile: "/scratch/config/item.keychain-db",
};
const R = "cccccccccccc";

function settledDoc() {
  return {
    version: 1,
    providers: {
      "native-anthropic": {
        accounts: {
          [T]: { owner: "claude-code", heldItem: { ...binding } },
          [H]: { owner: "claudish" },
        },
      },
    },
  } as unknown as Parameters<typeof adoptItem>[0];
}

test("adoptItem refuses when the journal it kept was settled by another process", () => {
  const doc = settledDoc();
  const gates = new Set([R, H, T]);
  expect(() =>
    adoptItem(doc, binding, R, gates, fingerprintOf("sk-ant-oat-r"), {
      id: "journal-1",
      from: H,
      to: T,
    })
  ).toThrow(OwnershipConflictError);
});

test("adoptItem refuses when another journal is open in place of the one it kept", () => {
  const doc = settledDoc();
  (doc as Record<string, unknown>).handoff = { id: "journal-2", from: H, to: T };
  expect(() =>
    adoptItem(doc, binding, R, new Set([R, H, T]), "fp", { id: "journal-1", from: H, to: T })
  ).toThrow(OwnershipConflictError);
});

test("adoptItem closes the exact journal it kept", () => {
  const doc = settledDoc();
  (doc as Record<string, unknown>).handoff = { id: "journal-1", from: H, to: T };
  const displaced = adoptItem(doc, binding, R, new Set([R, H, T]), "fp", {
    id: "journal-1",
    from: H,
    to: T,
  });
  expect(displaced.sort()).toEqual([H, T].sort());
  expect((doc as Record<string, unknown>).handoff).toBeUndefined();
});

test("account use goes on when the open switch was settled before its recovery read it", async () => {
  const s = await switchSetup();
  setups.push(s);
  const statePath = s.state.path();
  // An earlier switch from H to T that wrote nothing, its writer ended.
  await s.state.commitOwnership(
    (doc) => {
      (doc as Record<string, unknown>).handoff = {
        version: 1,
        id: "journal-old",
        provider: "native-anthropic",
        from: H,
        to: T,
        writer: { pid: 79_999, started: "Mon Dec  1 00:00:00 2026" },
        target: { ...s.fake.grant("read").binding },
        itemBefore: { access: "x", refresh: "y", otherKeys: {} },
        toAfter: { access: "x2", refresh: "y2" },
      };
      claudeAccountNode(doc, T).owner = "claudish";
    },
    { deadline: Date.now() + 5_000 }
  );
  // Another process settles it after `switch` read it open, before its
  // recovery reads it.
  class SettledMeanwhile extends StateStore {
    private forced = 0;
    override ownershipSnapshot(opts: { force: boolean }) {
      if (opts.force && ++this.forced === 2) {
        const doc = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
        delete doc.handoff;
        writeFileSync(statePath, JSON.stringify(doc));
      }
      return super.ownershipSnapshot(opts);
    }
  }
  const state = new SettledMeanwhile({
    path: statePath,
    lockPath: join(s.env.CLAUDISH_ACCOUNTS_DIR as string, "state.lock"),
  });
  s.deps.state = state;
  const lines = await runSwitch(s);
  expect(lines[0]).toContain("Switched to target (active).");
});

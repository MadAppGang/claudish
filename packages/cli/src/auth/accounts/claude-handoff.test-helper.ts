/**
 * A whole `account use claude` switch over {@link FakeClaudeCodeItem}: a
 * temporary config with two Claude rows, H (the login Claude Code holds) and T
 * (one claudish holds, with a stored login), a file token store, a state store
 * and a token exchange that answers without a network.
 *
 * A test file installs a throwing `setKeychainTestDeps` before it imports this
 * module.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FakeClaudeCodeItem,
  type FakeClaudeCodeItemOptions,
  claudeCodeItemFor,
} from "../claude-code-item.test-helper.js";
import { type ClaudeHandoffDeps, runClaudeHandoff } from "./claude-handoff.js";
import { StateStore, claudeAccountNode } from "./state-store.js";
import type { TokenExchange } from "./token-manager.js";
import { FileTokenStore, type StoredTokenRecord, fingerprintOf } from "./token-store.js";

export const H = "aaaaaaaaaaaa";
export const T = "bbbbbbbbbbbb";

export const H_TOKENS = { access: "sk-ant-oat-held", refresh: "sk-ant-ort-held" };
export const T_TOKENS = { access: "sk-ant-oat-target-2", refresh: "sk-ant-ort-target-2" };

/** The harness fields a login writes, as a stored record keeps them. */
const HARNESS = {
  refreshTokenExpiresAt: 4_102_444_800_000,
  scopes: ["user:inference", "user:profile"],
  subscriptionType: "max",
  rateLimitTier: null,
};

export interface SwitchSetup {
  fake: FakeClaudeCodeItem;
  state: StateStore;
  store: FileTokenStore;
  env: NodeJS.ProcessEnv;
  config: string;
  deps: ClaudeHandoffDeps;
  /** Exits a fault would have ended the process with. */
  crashes: number[];
}

/** A switch from H to T, ready to run; the item holds H's login. */
export async function switchSetup(opts: FakeClaudeCodeItemOptions = {}): Promise<SwitchSetup> {
  const fake = new FakeClaudeCodeItem({
    backend: "keychain-file",
    item: claudeCodeItemFor(H_TOKENS),
    ...opts,
  });
  const accounts = join(fake.root, "accounts");
  mkdirSync(accounts, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...fake.env,
    CLAUDISH_ACCOUNTS_DIR: accounts,
    CLAUDISH_ACCOUNT_STORE: "file",
  };
  const config = join(fake.root, "config.json");
  const row = (id: string, label: string) => ({
    id,
    label,
    identity: { accountUuid: `${id}-uuid` },
    store: "file",
    enabled: true,
    addedAt: "2026-12-01T00:00:00.000Z",
  });
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          noticeAcceptedAt: "2026-12-01T00:00:00.000Z",
          accounts: [row(H, "held"), row(T, "target")],
        },
      },
    })
  );
  const state = new StateStore({
    path: join(accounts, "state.json"),
    lockPath: join(accounts, "state.lock"),
  });
  const store = new FileTokenStore({ env });
  const tRecord: StoredTokenRecord = {
    accessToken: "sk-ant-oat-target-1",
    refreshToken: "sk-ant-ort-target-1",
    expiresAt: Date.now() + 8 * 3_600_000,
    accountId: `${T}-uuid`,
    harness: { ...HARNESS },
    generation: 1,
    fingerprint: fingerprintOf("sk-ant-ort-target-1"),
    journal: null,
    updatedAt: Date.now(),
    writeId: "seed",
  };
  await store.write({ provider: "native-anthropic", id: T, label: "target" }, tRecord);
  const binding = fake.grant("read").binding;
  await state.commitOwnership(
    (doc) => {
      const h = claudeAccountNode(doc, H);
      h.owner = "claude-code";
      h.heldItem = { ...binding };
      h.boundAccess = fingerprintOf(H_TOKENS.access);
      claudeAccountNode(doc, T).owner = "claudish";
    },
    { deadline: Date.now() + 5_000 }
  );
  const exchange: TokenExchange = {
    refresh: async () => ({
      accessToken: T_TOKENS.access,
      refreshToken: T_TOKENS.refresh,
      expiresAt: Date.now() + 8 * 3_600_000,
    }),
  };
  const crashes: number[] = [];
  const deps: ClaudeHandoffDeps = {
    configPath: () => config,
    env,
    state,
    store: () => store,
    exchange,
    profile: async () => {
      throw new Error("the test reached the profile read");
    },
    confirm: async () => true,
    claudeCodeBinary: async () => "claude code",
    checkFacts: () => [],
    crash: async (code) => {
      crashes.push(code);
      throw new Error(`crashed with ${code}`);
    },
  };
  return { fake, state, store, env, config, deps, crashes };
}

/** Run the switch to T; resolves to its lines or rejects with its error. */
export function runSwitch(setup: SwitchSetup): Promise<string[]> {
  return runClaudeHandoff({
    to: { selector: "target", yes: true },
    grant: setup.fake.grant("write"),
    deps: setup.deps,
  });
}

/**
 * A Claude account pool on the native path over a temporary config: H, the
 * account Claude Code holds in item binding `B1` (its login bearer attributed),
 * and T, an account claudish holds with a stored login. The pool is installed
 * as the process pool, so `selectNativeAccount` and `retryNativeAccount` use it.
 *
 * A test file installs a throwing `setKeychainTestDeps` before it imports this
 * module.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "hono";
import { AccountPool, setAccountPoolForTests } from "../../auth/accounts/pool.js";
import { AccountRegistry } from "../../auth/accounts/registry.js";
import { StateStore, claudeAccountNode } from "../../auth/accounts/state-store.js";
import { FileTokenStore, fingerprintOf } from "../../auth/accounts/token-store.js";
import type { ItemBinding } from "../../auth/claude-code-facts.js";
import type { ForwardRequest } from "./anthropic-forward.js";
import { setNativePoolScope } from "./native-account-swap.js";

export const H = "aaaaaaaaaaaa";
export const T = "bbbbbbbbbbbb";
export const INBOUND_BEARER = "sk-ant-oat01-inbound-held-account";
export const T_ACCESS = "sk-ant-oat01-target-store";

export function bindingIn(configDir: string): ItemBinding {
  return {
    backend: "keychain-file",
    service: "Claude Code-credentials-0123abcd",
    keychainAccount: "tester",
    configDir,
    keychainFile: join(configDir, "item.keychain-db"),
  };
}

export interface NativePoolSetup {
  root: string;
  config: string;
  env: NodeJS.ProcessEnv;
  state: StateStore;
  pool: AccountPool;
  b1: ItemBinding;
  /** Another Claude Code's item: another config directory. */
  b2: ItemBinding;
  cleanup(): void;
}

export const S = "cccccccccccc";
export const S_ACCESS = "sk-ant-oat01-spare-store";

export interface NativePoolOptions {
  /** Builds the pool's state store, so a test can wrap one of its methods. */
  makeState?: (opts: ConstructorParameters<typeof StateStore>[0]) => StateStore;
  /** A third account S, held by claudish with a stored login, for a retry to take. */
  spare?: boolean;
}

export async function nativePoolSetup(opts: NativePoolOptions = {}): Promise<NativePoolSetup> {
  const makeState = opts.makeState ?? ((stateOpts) => new StateStore(stateOpts));
  const root = mkdtempSync(join(tmpdir(), "claudish-native-pool-"));
  const accounts = join(root, "accounts");
  const env: NodeJS.ProcessEnv = {
    HOME: join(root, "home"),
    CLAUDISH_ACCOUNTS_DIR: accounts,
    CLAUDISH_ACCOUNT_STORE: "file",
    CLAUDISH_DISABLE_KEYCHAIN: "1",
  };
  const config = join(root, "config.json");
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
          accounts: [row(T, "target"), row(H, "held"), ...(opts.spare ? [row(S, "spare")] : [])],
        },
      },
    })
  );
  const stateOpts = { path: join(accounts, "state.json"), lockPath: join(accounts, "state.lock") };
  const state = makeState(stateOpts);
  const store = new FileTokenStore({ env });
  const stored = async (id: string, label: string, access: string) =>
    store.write(
      { provider: "native-anthropic", id, label },
      {
        accessToken: access,
        refreshToken: `${access}-refresh`,
        expiresAt: Date.now() + 8 * 3_600_000,
        accountId: `${id}-uuid`,
        generation: 1,
        fingerprint: fingerprintOf(`${access}-refresh`),
        journal: null,
        updatedAt: Date.now(),
        writeId: "seed",
      }
    );
  await stored(T, "target", T_ACCESS);
  if (opts.spare) await stored(S, "spare", S_ACCESS);
  const b1 = bindingIn(join(root, "config-one"));
  const b2 = bindingIn(join(root, "config-two"));
  await new StateStore(stateOpts).commitOwnership(
    (doc) => {
      const h = claudeAccountNode(doc, H);
      h.owner = "claude-code";
      h.heldItem = { ...b1 };
      h.boundAccess = fingerprintOf(INBOUND_BEARER);
      claudeAccountNode(doc, T).owner = "claudish";
      if (opts.spare) claudeAccountNode(doc, S).owner = "claudish";
    },
    { deadline: Date.now() + 5_000 }
  );
  const registry = new AccountRegistry({ configPath: () => config, env });
  const pool = new AccountPool("native-anthropic", {
    registry,
    state,
    env,
    storeFactory: () => store,
  });
  setAccountPoolForTests("native-anthropic", pool);
  return {
    root,
    config,
    env,
    state,
    pool,
    b1,
    b2,
    cleanup: () => {
      setAccountPoolForTests("native-anthropic", null);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A stand-in for Hono's context of one native request on `item`'s launch. */
export function nativeContext(item: ItemBinding): Context {
  const vars = new Map<string, unknown>();
  const c = {
    get: (key: string) => vars.get(key),
    set: (key: string, value: unknown) => vars.set(key, value),
    req: { raw: { headers: new Headers({ authorization: `Bearer ${INBOUND_BEARER}` }) } },
  } as unknown as Context;
  setNativePoolScope(c, { item, follow: true });
  return c;
}

export function inboundForward(): ForwardRequest {
  return {
    headers: { authorization: `Bearer ${INBOUND_BEARER}` },
    url: "https://api.anthropic.com/v1/messages",
    body: "{}",
  };
}

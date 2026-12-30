/**
 * Two Codex accounts on in-memory token stores, and the recorded `/models` answer and
 * catalog generation, for the tests of the account's context window. No Keychain, no
 * network and no real login: `uninstall` puts every replaced seam back.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountPool,
  resetAccountPoolsForTests,
  setAccountPoolForTests,
} from "../auth/accounts/pool.js";
import { AccountRegistry, setAccountRegistryForTests } from "../auth/accounts/registry.js";
import { StateStore, setStateStoreForTests } from "../auth/accounts/state-store.js";
import {
  type StoredTokenRecord,
  type TokenStore,
  fingerprintOf,
} from "../auth/accounts/token-store.js";
import type { AccountRef } from "../auth/accounts/types.js";
import { clearSignedArm } from "../auth/credentials/billing-probe.js";
import { clearCodexModelsMemo } from "../providers/codex-models-discovery.js";
import { setKeychainTestDeps } from "../providers/keychain.js";

/** The first account in config order, so the one a fresh pool selects. */
export const ACCOUNT_A = "aaaaaaaaaaaa";
export const ACCOUNT_B = "bbbbbbbbbbbb";

const SRC = join(import.meta.dir, "..");
export const RECORDED_CATALOG = join(
  SRC,
  "test-fixtures/catalog-v3/wire-g-20261012101007285-7770c36e.json"
);
const RECORDED_MODELS = join(SRC, "test-fixtures/code-mode/codex-models-response.json");

/** The recorded answer: gpt-6.1-sol publishes 500000, every other model 272000. */
export function recordedModels(): Response {
  return new Response(readFileSync(RECORDED_MODELS, "utf8"), {
    headers: { "content-type": "application/json" },
  });
}

export function modelsAnswer(windows: Record<string, unknown>): Response {
  return Response.json({
    models: Object.entries(windows).map(([slug, context_window]) => ({ slug, context_window })),
  });
}

export function refOf(id: string): AccountRef {
  return { provider: "openai-codex", id, label: id.slice(0, 1) };
}

export function chatgptId(id: string): string {
  return `chatgpt-${id}`;
}

export function material(id: string): StoredTokenRecord {
  return {
    accessToken: `access-${id}`,
    refreshToken: `refresh-${id}`,
    expiresAt: Date.now() + 3_600_000,
    generation: 2,
    fingerprint: fingerprintOf(`refresh-${id}`),
    accountId: chatgptId(id),
    updatedAt: Date.now(),
  };
}

type TokenRead = StoredTokenRecord | null | undefined;

export interface CodexAccounts {
  dir: string;
  pool: AccountPool;
  state: StateStore;
  /** `<store>:<account id>` of every token store read. */
  reads: string[];
  /** Replace a token store read; undefined answers the account's own material. */
  onRead?: (store: string, id: string) => TokenRead | Promise<TokenRead>;
  writeAccounts(ids: string[], store?: string): void;
}

const dirs: string[] = [];

export function installCodexAccounts(
  ids: string[],
  /** The token store of every account, in place of the in-memory one. */
  store?: () => TokenStore
): CodexAccounts {
  const refuse = (): never => {
    throw new Error("a test reached the real security command");
  };
  setKeychainTestDeps({
    platform: () => "darwin",
    run: refuse,
    runAsync: refuse,
    spawnAsync: refuse,
  });
  const dir = mkdtempSync(join(tmpdir(), "claudish-codex-window-"));
  dirs.push(dir);
  const config = join(dir, "config.json");
  let generation = 0;
  const writeAccounts = (rows: string[], store = "file") =>
    writeFileSync(
      config,
      JSON.stringify({
        subscriptionAccounts: {
          "openai-codex": {
            generation: ++generation,
            accounts: rows.map((id) => ({
              id,
              label: refOf(id).label,
              store,
              identity: { chatgptAccountId: chatgptId(id) },
              addedAt: "2026-12-01T00:00:00Z",
            })),
          },
        },
      })
    );
  writeAccounts(ids);
  const env = { CLAUDISH_DISABLE_KEYCHAIN: "1", CLAUDISH_ACCOUNTS_DIR: join(dir, "accounts") };
  const state = new StateStore({
    path: join(dir, "state.json"),
    lockPath: join(dir, "state.lock"),
  });
  const registry = new AccountRegistry({
    configPath: () => config,
    legacyCodexPath: () => join(dir, "codex-oauth.json"),
    env,
  });
  const reads: string[] = [];
  const pool = new AccountPool("openai-codex", {
    registry,
    state,
    env,
    storeFactory: (record): TokenStore =>
      store?.() ?? {
        kind: "file",
        read: async (ref) => {
          reads.push(`${record.store}:${ref.id}`);
          const replaced = await accounts.onRead?.(record.store, ref.id);
          return replaced === undefined ? material(ref.id) : replaced;
        },
        write: async () => {},
        delete: async () => {},
        describe: () => "in-memory test store",
      },
  });
  const accounts: CodexAccounts = { dir, pool, state, reads, writeAccounts };
  setStateStoreForTests(state);
  setAccountRegistryForTests(registry);
  setAccountPoolForTests("openai-codex", pool);
  clearCodexModelsMemo();
  return accounts;
}

export function uninstallCodexAccounts(): void {
  setAccountRegistryForTests(null);
  resetAccountPoolsForTests();
  setStateStoreForTests(null);
  clearCodexModelsMemo();
  clearSignedArm("openai-codex");
  setKeychainTestDeps(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

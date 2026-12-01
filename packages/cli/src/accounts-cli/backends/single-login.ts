/**
 * A provider that keeps one login in its own credential file, behind the
 * account verbs as one account, `default`: `login` runs its OAuth login,
 * `remove` its logout, `usage` its quota adapter.
 *
 * Muse Code's logout removes claudish's own login AND its copy of the Muse
 * Code CLI's login, never the CLI's Keychain item.
 */

import type { AccountBackend, AccountRow } from "../backend.js";
import type { ProviderAccounts } from "../capabilities.js";
import { AccountCommandError } from "../errors.js";
import type { QuotaViewOptions } from "../views/quota-view.js";
import { translated } from "./pool-common.js";

interface OAuthInstance {
  login(): Promise<unknown>;
  logout(): Promise<void>;
}

interface SingleLogin {
  /** The routing prefix printed after a login. */
  prefix: string;
  /** The keys whose stored dynamic models catalogs a login or logout forgets. */
  registryKeys: readonly string[];
  instance(): Promise<OAuthInstance>;
  /** `logged in`, `not logged in`, …; read from files, asking the Keychain nothing where it can. */
  status(): Promise<string>;
}

const SINGLE_LOGINS: Record<string, SingleLogin> = {
  antigravity: {
    prefix: "ag@",
    registryKeys: ["antigravity"],
    instance: async () =>
      (await import("../../auth/antigravity-oauth.js")).AntigravityOAuth.getInstance(),
    status: async () => {
      const { hasOAuthCredentials } = await import("../../auth/oauth-registry.js");
      const { hasSharedAntigravityToken } = await import("../../auth/antigravity-token.js");
      // The token lives in the shared Keychain item, not a ~/.claudish file.
      return hasOAuthCredentials("antigravity") || hasSharedAntigravityToken()
        ? "logged in"
        : "not logged in";
    },
  },
  grok: {
    prefix: "gk@",
    registryKeys: ["grok-subscription"],
    instance: async () => (await import("../../auth/grok-oauth.js")).GrokOAuth.getInstance(),
    status: async () => fileStatus(["grok-subscription"]),
  },
  kimi: {
    prefix: "kc@",
    registryKeys: ["kimi", "kimi-coding"],
    instance: async () => (await import("../../auth/kimi-oauth.js")).KimiOAuth.getInstance(),
    status: async () => fileStatus(["kimi", "kimi-coding"]),
  },
  muse: {
    prefix: "muse@",
    registryKeys: ["meta-muse-code"],
    instance: async () =>
      (await import("../../auth/meta-muse-oauth.js")).MuseCodeOAuth.getInstance(),
    status: async () => {
      const { museCredentialStatusFromFiles } = await import(
        "../../providers/meta-muse/muse-credentials.js"
      );
      const status = museCredentialStatusFromFiles();
      return status === "own-login"
        ? "logged in"
        : status === "borrowed-copy"
          ? "using a copy of the Muse Code CLI login"
          : "not logged in";
    },
  },
};

async function fileStatus(keys: readonly string[]): Promise<string> {
  const { hasOAuthCredentials } = await import("../../auth/oauth-registry.js");
  return keys.some((key) => hasOAuthCredentials(key)) ? "logged in" : "not logged in";
}

/**
 * A login or logout replaces the account behind these claudish providers, so
 * their stored dynamic models catalogs go with it. Best effort: a new login
 * derives a new account key, so a list that survives is never read for it.
 */
async function forgetStoredModelLists(keys: readonly string[]): Promise<void> {
  try {
    const { forgetAccountModelsLists } = await import("../../providers/dynamic-models-catalog.js");
    for (const key of keys) forgetAccountModelsLists(key);
  } catch {
    // The login itself succeeded; nothing here may turn it into a failure.
  }
}

/** The single-login entry for a table key, or undefined for a pooled provider. */
export function singleLoginOf(key: string): SingleLogin | undefined {
  return SINGLE_LOGINS[key];
}

export function singleLoginBackend(
  entry: ProviderAccounts,
  deps: {
    quotaLines?: (providerId: string, o?: QuotaViewOptions) => Promise<string[]>;
    quotaReading?: (providerId: string, o?: QuotaViewOptions) => Promise<object>;
  } = {}
): AccountBackend {
  const login = SINGLE_LOGINS[entry.key];
  if (!login) throw new Error(`${entry.key} keeps several accounts, not one login.`);
  const row = async (): Promise<AccountRow> => ({
    id: "default",
    label: "default",
    table: { account: "default", windows: [], status: await login.status() },
  });
  return {
    rows: async () => [await row()],
    signIn: () =>
      translated(async () => {
        await (await login.instance()).login();
        await forgetStoredModelLists(login.registryKeys);
        return [
          `${entry.displayName}: logged in.`,
          `You can now use: claudish --model ${login.prefix}<model>`,
        ];
      }),
    remove: () =>
      translated(async () => {
        await (await login.instance()).logout();
        await forgetStoredModelLists(login.registryKeys);
        return [`${entry.displayName}: login removed.`];
      }),
    usage: async (_ref, o) => {
      const adapter = entry.usage?.quotaAdapter;
      if (!adapter) throw new AccountCommandError(1, "publishes no usage to read.");
      if (o.overview) return [];
      const view = { loginName: entry.key };
      if (o.json) {
        const read = deps.quotaReading ?? (await import("../views/quota-view.js")).quotaReading;
        return read(adapter, view);
      }
      const read = deps.quotaLines ?? (await import("../views/quota-view.js")).quotaLines;
      return read(adapter, view);
    },
    stats: async (_ref, o) =>
      (await import("../views/stats-view.js")).statsOutput(entry.provider, undefined, o),
  };
}

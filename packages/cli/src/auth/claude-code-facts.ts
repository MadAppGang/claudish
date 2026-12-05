/**
 * Facts about the INSTALLED Claude Code binary that claudish has to agree with.
 *
 * These are measured from the binary's strings, not documented anywhere, so each
 * one carries the version it was measured against. A claudish that guesses wrong
 * here does not error — it silently looks in the wrong place and reports "no
 * login", which is the failure mode this file exists to make visible.
 *
 * Measured against **Claude Code 2.1.268**, except the `CLAUDE_CONFIG_DIR`
 * rule ({@link claudeCodeConfigDir}), measured on **Claude Code 2.1.325**.
 *
 * `.claude.json` with `CLAUDE_CONFIG_DIR` set to the empty string, measured on
 * Claude Code 2.1.325: the config dir is the working directory (backups land in
 * `<cwd>/backups/`), but `.claude.json` stays at `~/.claude.json` under `HOME`,
 * as when the variable is unset.
 */

import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** The Claude Code version these facts were measured against. */
export const CLAUDE_CODE_FACTS_VERSION = "2.1.268";

/** Service name with no config-dir suffix — the default-config-dir case. */
const BASE_KEYCHAIN_SERVICE = "Claude Code";

/**
 * The directory Claude Code keeps its config and file-backed login in, measured
 * on Claude Code 2.1.325: `CLAUDE_CONFIG_DIR` when it is set to any string,
 * empty and whitespace-only included, taken exactly as given; else `.claude`
 * under `HOME`. The directory is NFC-normalized and then resolved against `cwd`,
 * as the binary does, so `""` names `cwd` itself and `" /x "` keeps its spaces.
 */
export function claudeCodeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): string {
  const dir = env.CLAUDE_CONFIG_DIR ?? join(env.HOME ? env.HOME : homedir(), ".claude");
  return resolve(cwd, dir.normalize("NFC"));
}

/** `sha256(configDir)` truncated to 8 hex characters, as the binary does. */
function configDirHash(configDir: string): string {
  return createHash("sha256").update(configDir).digest("hex").slice(0, 8);
}

/** The JSON key inside Claude Code's OAuth Keychain item holding the OAuth block. */
export const CLAUDE_CODE_OAUTH_ITEM_KEY = "claudeAiOauth";

/**
 * The macOS Keychain services Claude Code's secure storage uses, measured on
 * Claude Code 2.1.312 (ai-docs/reports/claude-oauth-facts-2026-10-29.md, F1,
 * F4, F15): `Claude Code<kind>` plus `-<sha256(dir)[0:8]>` AFTER the kind.
 * `kind` is `-credentials` for the claude.ai OAuth item and empty for the
 * API-key item (a stored Console key). The suffix is decided by
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR` when it is set (empty: no suffix), else it
 * appears whenever `CLAUDE_CONFIG_DIR` is non-empty, even when that names the
 * default directory.
 *
 * Whether the hashed directory is the raw value or a resolved path is not
 * settled, so each plausible spelling is a candidate; a presence probe over
 * all of them costs no secret read.
 */
export function claudeCodeSecureStorageServices(
  kind: "-credentials" | "",
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): string[] {
  const base = `${BASE_KEYCHAIN_SERVICE}${kind}`;
  const secure = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const spellings =
    secure !== undefined
      ? secure
        ? [secure]
        : []
      : env.CLAUDE_CONFIG_DIR
        ? [
            env.CLAUDE_CONFIG_DIR,
            claudeCodeConfigDir(env, cwd),
            env.CLAUDE_CONFIG_DIR.replace(/\/+$/, ""),
          ]
        : [];
  if (spellings.length === 0) return [base];
  return [...new Set(spellings.map((dir) => `${base}-${configDirHash(dir.normalize("NFC"))}`))];
}

/**
 * Claude Code's global config file, where a Console login keeps its key
 * (`primaryApiKey`): `<CLAUDE_CONFIG_DIR>/.claude.json` when that is set to a
 * non-empty value, else `~/.claude.json` under `HOME`. Both measured on Claude
 * Code 2.1.325, the empty value included: it moves the config dir to the working
 * directory but leaves `.claude.json` under `HOME`.
 *
 * Two more rules, read from Claude Code 2.1.333 (`nE`, `Rln`, `SD`; the
 * `account` facts): a non-empty legacy `<config dir>/.config.json` is the file
 * instead, and a custom OAuth URL (`CLAUDE_CODE_CUSTOM_OAUTH_URL`) names it
 * `.claude-custom-oauth.json`.
 */
export function claudeCodeGlobalConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): string {
  const legacy = resolve(claudeCodeConfigDir(env, cwd), ".config.json");
  try {
    const stat = statSync(legacy);
    if (stat.isFile() && stat.size > 0) return legacy;
  } catch {
    // No legacy file: the usual one.
  }
  const name = `.claude${env.CLAUDE_CODE_CUSTOM_OAUTH_URL ? "-custom-oauth" : ""}.json`;
  return env.CLAUDE_CONFIG_DIR
    ? resolve(claudeCodeConfigDir(env, cwd), name)
    : resolve(env.HOME || homedir(), name);
}

// ---------------------------------------------------------------------------
// The login: client id, URLs, scopes
// ---------------------------------------------------------------------------

/**
 * How each fact below was established:
 *
 * - **live**: observed on a running Claude Code, version 2.1.332.
 * - **static**: read in the binary's JavaScript, no request sent. Version 2.1.332
 *   unless the fact says otherwise.
 *
 * `claude-code-facts-check.ts` compares an installed binary with them.
 */
export const CLAUDE_CODE_STATIC_FACTS_VERSION = "2.1.332";

/** Claude Code's production OAuth client id. Static. */
export const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

/** The refresh, a JSON POST. Static. */
export const CLAUDE_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";

/**
 * The account a token belongs to: `GET` with the bearer. Claude Code reads it
 * only with a login whose scopes include `user:profile`, and accepts an answer
 * that has `account.uuid`, `account.email` and `organization.uuid`. The plan
 * fields ({@link CLAUDE_CODE_OAUTH_FIELDS}) are optional in it. Static; no
 * answer was observed.
 */
export const CLAUDE_OAUTH_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

/**
 * The `anthropic-beta` value Claude Code sends with a claude.ai login's bearer
 * on its own API reads (the usage read below among them). Static.
 */
export const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";

/**
 * A login's plan windows, read without a model request: `GET` with the bearer
 * and {@link CLAUDE_OAUTH_BETA}, `Content-Type: application/json`, on Claude
 * Code's 5 s timeout. The query is Claude Code's `windows` read, which leaves
 * out its spend fields. Static, 2.1.331 to 2.1.333; no answer was observed.
 *
 * The answer is an object keyed by window name ({@link CLAUDE_USAGE_WINDOWS} and
 * per-model weekly windows); each window is `{utilization, resets_at}`, both
 * nullable: `utilization` is the percentage used, 0 to 100, and `resets_at` an
 * ISO 8601 time.
 */
export const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?skip_spend=1";

/** How long Claude Code waits for the usage read. Static. */
export const CLAUDE_OAUTH_USAGE_TIMEOUT_MS = 5000;

/**
 * The usage answer's plan windows and the window name claudish records each
 * under, the one the unified rate-limit headers use (`usage/anthropic.ts`). The
 * per-model weekly windows (`seven_day_opus`, `seven_day_sonnet`,
 * `seven_day_oauth_apps`) are parts of `seven_day`, not windows of the plan, and
 * are not read. Static.
 */
/**
 * The plan name Claude Code shows: the profile's `organization.plan_display_name`,
 * kept only when it matches this pattern, is shown as `Claude <name>`. Static,
 * from Claude Code's own code (the `plan display name` facts).
 */
export const CLAUDE_PLAN_DISPLAY_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N} .+-]{0,38}[\p{L}\p{N}+])?$/u;

/**
 * The name Claude Code shows for a subscription with no plan display name, by
 * the organization type the profile reports (`claude_team`). Claude Code shows
 * `Claude Team` and `Claude Enterprise` for these (2.1.333, static). Only the
 * types the profile sends without a display name are listed: a Max or Pro
 * subscription carries one (`Ultra`), so a missing name there means it was not
 * read yet, and naming it by type would show the wrong plan.
 */
export const CLAUDE_SUBSCRIPTION_NAMES: Readonly<Record<string, string>> = {
  claude_team: "Team",
  claude_enterprise: "Enterprise",
};

export const CLAUDE_USAGE_WINDOWS: Readonly<Record<string, { slot: string; minutes: number }>> = {
  five_hour: { slot: "5h", minutes: 300 },
  seven_day: { slot: "7d", minutes: 10_080 },
};

/** The scopes every refresh asks for. Static. */
export const CLAUDE_REFRESH_SCOPES: readonly string[] = [
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
  "user:plugins",
];

/** A refresh also asks for each of these the stored login already has. Static. */
export const CLAUDE_REFRESH_SCOPES_IF_GRANTED: readonly string[] = [
  "user:projects:read",
  "user:projects:write",
  "user:privacy_consents:write",
];

// ---------------------------------------------------------------------------
// The item: what a login writes, and which item it is
// ---------------------------------------------------------------------------

/** Where a Claude Code login takes the value of one stored field. */
export interface ClaudeCodeOAuthField {
  name: string;
  source: "exchange" | "profile" | "constant";
  from: string;
  /** Left out of the JSON when it has no value. */
  optional: boolean;
}

/**
 * Every field Claude Code's login writes into `claudeAiOauth`, in its order.
 * Static. `refreshTokenExpiresAt` falls back to
 * {@link CLAUDE_LOGIN_REFRESH_LIFETIME_MS} at a login; a refresh never extends
 * it. A null `subscriptionType` is written without its two companions. When the
 * refresh token ends, Claude Code blanks the tokens in place and may add
 * `loginEnded`, which no login writes.
 */
export const CLAUDE_CODE_OAUTH_FIELDS: readonly ClaudeCodeOAuthField[] = [
  { name: "accessToken", source: "exchange", from: "access_token", optional: false },
  { name: "refreshToken", source: "exchange", from: "refresh_token", optional: false },
  { name: "expiresAt", source: "exchange", from: "now + expires_in * 1000", optional: false },
  {
    name: "refreshTokenExpiresAt",
    source: "exchange",
    from: "now + refresh_token_expires_in * 1000",
    optional: false,
  },
  { name: "scopes", source: "exchange", from: "scope, split on spaces", optional: false },
  {
    name: "subscriptionType",
    source: "profile",
    from: "organization.organization_type, through CLAUDE_SUBSCRIPTION_TYPES; else null",
    optional: false,
  },
  {
    name: "subscriptionTypeSource",
    source: "constant",
    from: '"sign_in" when the profile answer had an Anthropic request-id header, else "profile"',
    optional: true,
  },
  {
    name: "subscriptionTypeVerifiedAt",
    source: "constant",
    from: "written by a later profile read, never by a login",
    optional: true,
  },
  {
    name: "rateLimitTier",
    source: "profile",
    from: "organization.rate_limit_tier; else null",
    optional: false,
  },
  {
    name: "clientId",
    source: "constant",
    from: "only a login with another OAuth client; absent for Claude Code's own",
    optional: true,
  },
  {
    name: "accountUuid",
    source: "profile",
    from: "account.uuid; else the exchange's account.uuid",
    optional: true,
  },
  {
    name: "organizationUuid",
    source: "profile",
    from: "organization.uuid; else the exchange's organization.uuid",
    optional: true,
  },
];

/**
 * The other keys of the item that belong to the account signed in: the ones
 * Claude Code removes together with {@link CLAUDE_CODE_OAUTH_ITEM_KEY}. The list
 * differs between versions, so this holds every version's keys together: 2.1.336
 * added `trustedDeviceByAccount` and `removedHybridSignIn`. Static.
 */
export const CLAUDE_ACCOUNT_BOUND_KEYS: readonly string[] = [
  "organizationUuid",
  "trustedDeviceToken",
  "trustedDeviceEnrolledAfterRefusalAtMs",
  "trustedDeviceByAccount",
  "enterpriseGateway",
  "designOauth",
  "chatHistoryOauth",
  "cloudSessionsOauth",
  "cloudSessionsSignInEnded",
  "hybridOauth",
  "removedHybridSignIn",
  "hybridGatewayAuth",
  "hybridGatewayIdp",
];

/**
 * One login item and the directory its locks live in. Two bindings name the same
 * item only when every field is equal.
 */
export interface ItemBinding {
  backend: "login-keychain" | "keychain-file" | "credentials-file";
  service: string;
  keychainAccount: string;
  /** A realpath. */
  configDir: string;
  /** A realpath; `keychain-file` only. */
  keychainFile?: string;
}

/**
 * Where Claude Code's login item is reached. `CLAUDISH_KEYCHAIN_FILE` decides
 * first, empty included, so a process given a keychain file never reaches the
 * login keychain; then `CLAUDISH_DISABLE_KEYCHAIN=1`, the one backend that is
 * not macOS only.
 */
export function claudeCodeItemBackend(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): ItemBinding["backend"] | null {
  if (env.CLAUDISH_KEYCHAIN_FILE !== undefined)
    return platform === "darwin" ? "keychain-file" : null;
  if (env.CLAUDISH_DISABLE_KEYCHAIN === "1") return "credentials-file";
  return platform === "darwin" ? "login-keychain" : null;
}

/** Account names Claude Code uses as they are; it replaces any other. Static. */
const KEYCHAIN_ACCOUNT = /^[a-zA-Z0-9._-]+$/;

/**
 * The binding of the item a Claude Code started with `env` in `cwd` would use,
 * or null when that is not one certain item: no backend, several candidate
 * services, an empty `CLAUDE_CONFIG_DIR` (the unsuffixed item with the working
 * directory's locks), a `CLAUDE_SECURESTORAGE_CONFIG_DIR` that is not the config
 * directory, a path that does not exist, or a `$USER` Claude Code replaces.
 */
export function claudeCodeItemBinding(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  deps: { platform?: NodeJS.Platform; realpath?: (path: string) => string } = {}
): ItemBinding | null {
  const backend = claudeCodeItemBackend(env, deps.platform);
  if (backend === null || env.CLAUDE_CONFIG_DIR === "") return null;
  const services = claudeCodeSecureStorageServices("-credentials", env, cwd);
  if (services.length !== 1) return null;
  const keychainAccount = env.USER;
  if (keychainAccount === undefined || !KEYCHAIN_ACCOUNT.test(keychainAccount)) return null;

  const real = (path: string) => realpathOrNull(path, deps.realpath ?? realpathSync);
  const configDir = real(claudeCodeConfigDir(env, cwd));
  if (configDir === null) return null;
  const secure = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  if (secure !== undefined) {
    if (secure === "" || real(resolve(cwd, secure.normalize("NFC"))) !== configDir) return null;
  }

  const binding: ItemBinding = { backend, service: services[0], keychainAccount, configDir };
  if (backend !== "keychain-file") return binding;
  // A relative path would name another file after a chdir.
  const file = env.CLAUDISH_KEYCHAIN_FILE ?? "";
  const keychainFile = isAbsolute(file) ? real(file) : null;
  return keychainFile === null ? null : { ...binding, keychainFile };
}

function realpathOrNull(path: string, realpath: (path: string) => string): string | null {
  try {
    return realpath(path);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The locks
// ---------------------------------------------------------------------------

/**
 * The lock directories Claude Code takes around a change of its login, in its
 * order: the refresh lock, the older refresh lock beside the directory, the lock
 * around every write of the item. Live: it waits on each of them and writes the
 * item never while one is younger than its stale time. A directory nobody renews
 * is replaced after 60 s (both refresh locks) or 15 s (the write lock).
 */
export function claudeCodeLockPaths(configDir: string): [string, string, string] {
  return [
    join(configDir, ".oauth_refresh.lock"),
    // Claude Code falls back to the path as given when it has no realpath.
    `${realpathOrNull(configDir, realpathSync) ?? configDir}.lock`,
    join(configDir, ".storage-write.lock"),
  ];
}

/** The code that decides how the locks behave; `claude-code-facts-check.ts` cuts it. */
export type ClaudeCodeLockWindow =
  | "refresh lock options"
  | "refresh lock taker"
  | "write lock"
  | "write lock caller"
  | "write lines";

export interface ClaudeCodeLockFacts {
  /** The version whose lock behaviour was observed on a running Claude Code. */
  liveVersion: string;
  /** The version the hashes were read from. */
  hashedVersion: string;
  /** Each window's accepted hashes: one per version whose change was read and found harmless. */
  windows: Record<ClaudeCodeLockWindow, string | readonly string[]>;
  counts: Record<string, number>;
}

/**
 * SHA-256 of each window's normalized text with the normalized code of every
 * helper it calls and the declaration of every literal constant it reads, and
 * how often each literal occurs in the binary's JavaScript. Static, and of the
 * version whose lock behaviour was observed.
 */
export const CLAUDE_CODE_LOCK_FACTS: ClaudeCodeLockFacts = {
  liveVersion: "2.1.332",
  hashedVersion: CLAUDE_CODE_STATIC_FACTS_VERSION,
  windows: {
    // 2.1.337 reads the lock file name from a constant, hashed with the window
    // (still ".oauth_refresh.lock", stale 60000, update 5000), and adds
    // `parentPid` to the owner record, which claudish never reads.
    "refresh lock options": [
      "28651da91ca1d46111721a67db089ceeba02fef23fc9d1178dc5f448e8731181",
      "ecf2a7fcc6712dd224fd558318b1aa5a68656dff0fd1855e07e81718148f658d",
    ],
    "refresh lock taker": [
      "bf3982f3299d1fe0e3e702cb7e178adf33005c3a2d517e9313bfee9014b51bdf",
      "b85dfe3b0f0940b6838553ffbcbfb13d6762733a17e0b1f867bc714e0ab19eac",
    ],
    "write lock": "2cbebe4ac067a26d5eaaccb6c6a7b7e0dd1dad272bf640afeef6339c41ce9fa6",
    "write lock caller": "85142557cab21c7adc9c2a3f7a2033c04cc2ff90b679eb36549b45cd70fb184a",
    "write lines": "a5068f4b87e4a06234f330d972fe177ff6f4a57ef9692cfc0a532e6ac808dbde",
  },
  counts: {
    "add-generic-password": 8,
    ".storage-write": 2,
  },
};

/**
 * The fields Claude Code's own sign-in writes into `oauthAccount`, in its
 * order; `displayName`, `fullName` and `profileFetchedAt` follow only when set.
 * Read from Claude Code 2.1.333 (facts group `account`).
 */
export const CLAUDE_CODE_CONFIG_ACCOUNT_FIELDS = [
  "accountUuid",
  "emailAddress",
  "organizationUuid",
  "hasExtraUsageEnabled",
  "billingType",
  "accountCreatedAt",
  "subscriptionCreatedAt",
  "ccOnboardingFlags",
  "claudeCodeTrialEndsAt",
  "claudeCodeTrialDurationDays",
  "seatTier",
  "singleSeatTeam",
  "planDisplayName",
] as const;

/**
 * Claude Code reads the profile again when `oauthAccount.profileFetchedAt` is
 * older than this, or when one of {@link CLAUDE_CODE_PROFILE_REREAD_FIELDS} is
 * missing from the block.
 */
export const CLAUDE_CODE_PROFILE_MAX_AGE_MS = 86_400_000;

export const CLAUDE_CODE_PROFILE_REREAD_FIELDS = [
  "billingType",
  "accountCreatedAt",
  "subscriptionCreatedAt",
  "ccOnboardingFlags",
] as const;

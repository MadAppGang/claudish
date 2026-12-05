/**
 * Compares one Claude Code binary with the facts claudish depends on
 * (`claude-code-facts.ts`). Pure: the caller reads the binary (latin1) and
 * passes its text; nothing here touches a file, a process or the network.
 *
 * Claude Code is a Bun executable: every module's JavaScript sits in the file as
 * text, starting with `// @bun` and ending with a NUL, beside a bytecode copy
 * whose string table repeats the same literals. Only the JavaScript is read, so
 * the string table can neither satisfy a fact nor change an occurrence count.
 * The minifier renames identifiers in every build; string literals, numbers and
 * property names survive, and those are what a fact is matched on.
 *
 * A match says the code read here is the code that was read before. It says
 * nothing about code further out, and nothing about a server.
 */

import { createHash } from "node:crypto";
import {
  CLAUDE_ACCOUNT_BOUND_KEYS,
  CLAUDE_CODE_CONFIG_ACCOUNT_FIELDS,
  CLAUDE_CODE_LOCK_FACTS,
  CLAUDE_CODE_OAUTH_FIELDS,
  CLAUDE_CODE_OAUTH_ITEM_KEY,
  CLAUDE_CODE_PROFILE_MAX_AGE_MS,
  CLAUDE_CODE_PROFILE_REREAD_FIELDS,
  CLAUDE_OAUTH_BETA,
  CLAUDE_OAUTH_CLIENT_ID,
  CLAUDE_OAUTH_PROFILE_URL,
  CLAUDE_OAUTH_TOKEN_URL,
  CLAUDE_OAUTH_USAGE_TIMEOUT_MS,
  CLAUDE_OAUTH_USAGE_URL,
  CLAUDE_PLAN_DISPLAY_NAME,
  CLAUDE_REFRESH_SCOPES,
  CLAUDE_REFRESH_SCOPES_IF_GRANTED,
  CLAUDE_USAGE_WINDOWS,
  type ClaudeCodeLockFacts,
  type ClaudeCodeLockWindow,
} from "./claude-code-facts.js";

export interface ClaudeCodeFactMismatch {
  group: "login" | "item" | "usage" | "locks" | "account";
  name: string;
  expected: string;
}

/** Every fact the binary does not carry, by group and name; empty when all match. */
export function checkClaudeCodeFacts(
  binaryText: string,
  lockFacts: ClaudeCodeLockFacts = CLAUDE_CODE_LOCK_FACTS
): ClaudeCodeFactMismatch[] {
  const source = javascriptOf(binaryText);
  const mismatches: ClaudeCodeFactMismatch[] = [];
  for (const fact of TEXT_FACTS) {
    if (!matchesNear(source, fact)) {
      mismatches.push({ group: fact.group, name: fact.name, expected: fact.expected });
    }
  }
  mismatches.push(...scopeMismatches(source));
  mismatches.push(...accountBoundKeyMismatches(source));
  const found = lockReadingOf(source);
  for (const [name, expected] of Object.entries(lockFacts.windows)) {
    const accepted: readonly string[] = typeof expected === "string" ? [expected] : expected;
    const hash = found.windows[name as ClaudeCodeLockWindow];
    if (hash === null || !accepted.includes(hash)) {
      mismatches.push({ group: "locks", name, expected: accepted.join(" or ") });
    }
  }
  for (const [literal, expected] of Object.entries(lockFacts.counts)) {
    if (countOf(source, literal) !== expected) {
      mismatches.push({
        group: "locks",
        name: `occurrences of ${literal}`,
        expected: String(expected),
      });
    }
  }
  return mismatches;
}

/**
 * The `locks` windows of one binary: the normalized-text hash of each, null when
 * it cannot be cut (its anchor is absent or not unique), and the occurrence
 * counts. The values a new Claude Code version is recorded with.
 */
export function readClaudeCodeLocks(binaryText: string): {
  windows: Record<ClaudeCodeLockWindow, string | null>;
  counts: Record<string, number>;
} {
  const source = javascriptOf(binaryText);
  const counts: Record<string, number> = {};
  for (const literal of Object.keys(CLAUDE_CODE_LOCK_FACTS.counts)) {
    counts[literal] = countOf(source, literal);
  }
  return { windows: lockReadingOf(source).windows, counts };
}

/** The normalized text of each `locks` window, for reading what changed. */
export function claudeCodeLockWindowTexts(
  binaryText: string
): Record<ClaudeCodeLockWindow, string | null> {
  return lockReadingOf(javascriptOf(binaryText)).texts;
}

// ---------------------------------------------------------------------------
// The JavaScript of the binary
// ---------------------------------------------------------------------------

const MODULE_MARK = "// @bun";
const MODULE_SEPARATOR = "\0";

/** Every module's JavaScript, NUL-separated; the whole text when it has no module mark. */
function javascriptOf(text: string): string {
  const modules: string[] = [];
  let at = text.indexOf(MODULE_MARK);
  if (at === -1) return text;
  while (at !== -1) {
    const next = text.indexOf(MODULE_MARK, at + MODULE_MARK.length);
    const nul = text.indexOf(MODULE_SEPARATOR, at);
    const end = Math.min(next === -1 ? text.length : next, nul === -1 ? text.length : nul);
    modules.push(text.slice(at, end));
    at = next;
  }
  return modules.join(MODULE_SEPARATOR);
}

/** The module holding `at`, as its text and the offset of `at` inside it. */
function moduleAt(source: string, at: number): { text: string; offset: number; start: number } {
  const start = source.lastIndexOf(MODULE_SEPARATOR, at) + 1;
  const end = source.indexOf(MODULE_SEPARATOR, at);
  return { text: source.slice(start, end === -1 ? source.length : end), offset: at - start, start };
}

function offsetsOf(source: string, literal: string): number[] {
  const offsets: number[] = [];
  for (let at = source.indexOf(literal); at !== -1; at = source.indexOf(literal, at + 1)) {
    offsets.push(at);
  }
  return offsets;
}

function countOf(source: string, literal: string): number {
  return offsetsOf(source, literal).length;
}

// ---------------------------------------------------------------------------
// Groups `login`, `item` and `usage`: one pattern per fact
// ---------------------------------------------------------------------------

type TextFactGroup = "login" | "item" | "usage" | "account";

interface TextFact {
  group: TextFactGroup;
  name: string;
  /** Said to the user, so it names the fact and not the pattern. */
  expected: string;
  /** A literal of the fact, to find it by before the pattern runs. */
  near: string;
  /** Omitted: the literal itself is the fact. */
  pattern?: RegExp;
  /** A further test of the pattern's match against the whole source. */
  verify?: (match: RegExpExecArray, source: string) => boolean;
}

/** Characters read before and after a fact's literal. */
const NEAR_BEFORE = 700;
const NEAR_AFTER = 900;

/** A minified identifier. */
const ID = "[A-Za-z_$][\\w$]*";

/** `#` stands for one identifier and `@` for one that is captured; the rest is literal. */
function shape(text: string): RegExp {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped.replaceAll("#", ID).replaceAll("@", `(${ID})`));
}

function matchesNear(source: string, fact: TextFact): boolean {
  const { pattern } = fact;
  const offsets = offsetsOf(source, fact.near);
  if (!pattern) return offsets.length > 0;
  return offsets.some((at) => {
    const window = source.slice(Math.max(0, at - NEAR_BEFORE), at + fact.near.length + NEAR_AFTER);
    const match = pattern.exec(window);
    return match !== null && (fact.verify?.(match, source) ?? true);
  });
}

function literalFact(group: TextFactGroup, name: string, literal: string): TextFact {
  return { group, name, expected: literal, near: literal };
}

const PROFILE_PATH = new URL(CLAUDE_OAUTH_PROFILE_URL).pathname;

const USAGE_URL = new URL(CLAUDE_OAUTH_USAGE_URL);
const USAGE_PATH = `${USAGE_URL.pathname}${USAGE_URL.search}`;

/**
 * The usage read: its path, Claude Code's own request (a GET on the first-party
 * client with its default host, `BASE_API_URL`, and default auth), the headers
 * that default auth gives a claude.ai login, and the answer's window shape.
 */
const USAGE_FACTS: readonly TextFact[] = [
  literalFact("usage", "usage URL", `return"${USAGE_PATH}"`),
  {
    group: "usage",
    name: "usage request",
    expected: `GET, Content-Type application/json, ${CLAUDE_OAUTH_USAGE_TIMEOUT_MS} ms`,
    near: "fetchUtilization: GET ",
    pattern: shape(
      `fetchUtilization: GET \${#} (attempt \${#})\`);try{let #=await #.get(#,{timeout:${CLAUDE_OAUTH_USAGE_TIMEOUT_MS},headers:{"Content-Type":"application/json"},refreshOAuth:!0`
    ),
  },
  {
    group: "usage",
    name: "usage bearer and beta",
    expected: "Authorization: Bearer <access token>, anthropic-beta",
    near: '"no_oauth_token"',
    pattern: shape(
      'error:"No OAuth token available",reasonCode:"no_oauth_token"};return{headers:{Authorization:`Bearer ${#.accessToken}`,"anthropic-beta":#}}'
    ),
  },
  literalFact("usage", "OAuth beta", `="${CLAUDE_OAUTH_BETA}"`),
  {
    group: "usage",
    name: "usage window fields",
    expected: "utilization (percent, 0-100) and resets_at (ISO 8601), both nullable",
    near: '"Percentage of the window used, 0-100."',
    pattern: shape(
      'utilization:#().nullable().describe("Percentage of the window used, 0-100."),resets_at:#().nullable().describe("ISO 8601 timestamp when the window resets.")'
    ),
  },
  literalFact(
    "usage",
    "usage window names",
    `[${Object.keys(CLAUDE_USAGE_WINDOWS)
      .map((name) => `"${name}"`)
      .join(",")},"seven_day_oauth_apps","seven_day_opus","seven_day_sonnet"`
  ),
];

/**
 * Both shapes of the stored login: `sign_in` and `refresh` write the same object
 * literal, so its property order is the fact.
 */
const STORED_LOGIN = new RegExp(
  [
    `\\{accessToken:${ID}\\.accessToken,refreshToken:${ID}\\.refreshToken`,
    `expiresAt:${ID}\\.expiresAt,refreshTokenExpiresAt:.{1,160}?`,
    `scopes:${ID}\\.scopes,.{1,120}?,rateLimitTier:${ID}\\.rateLimitTier\\?\\?.{1,120}?`,
    `clientId:${ID}\\.clientId,accountUuid:${ID}\\?\\.accountUuid,organizationUuid:${ID}\\?\\.organizationUuid\\}`,
  ].join(",")
);

/** A shape followed, within `gap` characters, by another. */
function then(first: RegExp, second: RegExp, gap = 400): RegExp {
  return new RegExp(`${first.source}.{0,${gap}}?${second.source}`);
}

/**
 * Group `account`: what a switch relies on when it writes `oauthAccount` into
 * Claude Code's config file. Which file Claude Code reads, the lock its config
 * writer takes (proper-lockfile on `<file>.lock` with the default stale time),
 * the block's fields, when Claude Code reads the profile again, the guard on
 * its own profile write, and where `claude auth status` takes the account from.
 */
const ACCOUNT_FACTS: readonly TextFact[] = [
  {
    group: "account",
    name: "config file suffix",
    expected: "-custom-oauth when CLAUDE_CODE_CUSTOM_OAUTH_URL is set, none in production",
    near: 'if(process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL)return"-custom-oauth";',
    pattern: shape(
      'if(process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL)return"-custom-oauth";switch(#()){case"local":return"-local-oauth";case"staging":return"-staging-oauth";case"prod":return""}'
    ),
  },
  {
    group: "account",
    name: "config file name",
    expected: ".claude<suffix>.json in CLAUDE_CONFIG_DIR, else the home directory",
    near: "=`.claude${",
    pattern: shape("{let #=`.claude${#()}.json`;return #(process.env.CLAUDE_CONFIG_DIR||#(),#)}"),
  },
  {
    group: "account",
    name: "legacy config file",
    expected: "a non-empty .config.json in the config directory is read first",
    near: '".config.json"),configPath:',
    pattern: then(
      shape(
        '{legacyPath:#(#(),".config.json"),configPath:#(process.env.CLAUDE_CONFIG_DIR||#(),`.claude${#()}.json`)}'
      ),
      shape('if(#==="")#=#(#,"utf8")')
    ),
  },
  {
    group: "account",
    name: "config lock",
    expected: "<config file>.lock, with no stale time of its own",
    near: "`Config lock compromised: ${",
    pattern: new RegExp(
      `let (${ID})=\`\\$\\{(${ID})\\}\\.lock\`.{0,200}?=await ${ID}\\(\\2,\\{lockfilePath:\\1,(?:(?!stale:)[^{}]){0,200}?onCompromised:`
    ),
  },
  {
    group: "account",
    name: "oauthAccount fields",
    expected: `${CLAUDE_CODE_CONFIG_ACCOUNT_FIELDS.join(", ")}, then displayName, fullName, profileFetchedAt`,
    near: "{isSameAccountSignIn:",
    pattern: shape(
      `let #={${CLAUDE_CODE_CONFIG_ACCOUNT_FIELDS.map((field) => `${field}:#`).join(",")}??void 0};if(#)#.displayName=#;if(#)#.fullName=#;if(#!==void 0)#.profileFetchedAt=#;`
    ),
  },
  {
    group: "account",
    name: "profile re-read",
    expected: `profileFetchedAt older than ${CLAUDE_CODE_PROFILE_MAX_AGE_MS} ms, or no ${CLAUDE_CODE_PROFILE_REREAD_FIELDS.join(", ")}`,
    near: ".oauthAccount?.profileFetchedAt,",
    pattern: then(
      shape("#=#.oauthAccount?.profileFetchedAt,#=#!==void 0&&Date.now()-#<@,"),
      shape(
        `if(#.oauthAccount&&!#&&${CLAUDE_CODE_PROFILE_REREAD_FIELDS.map((field) => `#.oauthAccount.${field}!==void 0`).join("&&")}&&#&&!#`
      ),
      600
    ),
    verify: (match, source) =>
      new RegExp(
        `[\\s,;{]${escapeRegExp(match[1] ?? "")}=${CLAUDE_CODE_PROFILE_MAX_AGE_MS}[,;]`
      ).test(source),
  },
  {
    group: "account",
    name: "profile write guard",
    expected:
      "Claude Code merges a profile into oauthAccount only when account and organization match",
    near: '"tengu_oauth_refresh_profile_merge_skipped"',
    pattern: shape(
      "let #=#.oauthAccount,#=#&&#&&#&&#.accountUuid===#.uuid&&#.organizationUuid===#.uuid;return #=Boolean(#)&&!#,#?{...#,oauthAccount:{...#,...#}}:#}"
    ),
  },
  {
    group: "account",
    name: "auth status account",
    expected:
      "email, orgId and orgName from oauthAccount; storedLoginOrganizationUuid from the login item",
    near: ".storedLoginOrganizationUuid=",
    pattern: new RegExp(
      `${ID}\\.email=(${ID})\\?\\.emailAddress\\?\\?null,${ID}\\.orgId=\\1\\?\\.organizationUuid\\?\\?null,${ID}\\.orgName=\\1\\?\\.organizationName\\?\\?null,.{0,200}?(?!\\1\\.)(${ID})\\.organizationUuid!==void 0\\)${ID}\\.storedLoginOrganizationUuid=\\2\\.organizationUuid`
    ),
  },
];

const TEXT_FACTS: readonly TextFact[] = [
  literalFact("login", "client id", `CLIENT_ID:"${CLAUDE_OAUTH_CLIENT_ID}"`),
  literalFact("login", "token URL", `TOKEN_URL:"${CLAUDE_OAUTH_TOKEN_URL}"`),
  literalFact(
    "login",
    "profile URL host",
    `BASE_API_URL:"${new URL(CLAUDE_OAUTH_PROFILE_URL).origin}"`
  ),
  {
    group: "login",
    name: "profile URL path",
    expected: PROFILE_PATH,
    near: `${PROFILE_PATH}\``,
    pattern: shape(`=\`\${#().BASE_API_URL}${PROFILE_PATH}\``),
  },
  {
    group: "login",
    name: "profile fields",
    expected: "account.uuid, account.email, organization.uuid",
    near: "organization:",
    pattern: shape(
      "#({account:#({uuid:#(),email:#()}).passthrough(),organization:#({uuid:#()}).passthrough()}).passthrough()"
    ),
  },
  {
    group: "login",
    name: "profile plan fields",
    expected: "organization.organization_type, organization.rate_limit_tier",
    near: "?.organization_type)",
    pattern: shape(
      "{subscriptionType:#(#?.organization?.organization_type),rateLimitTier:#?.organization?.rate_limit_tier??null"
    ),
  },
  {
    group: "login",
    name: "profile organization name",
    expected: "organization.name, shown as organizationName",
    near: "?.organization.name,accountEmail:",
    pattern: shape(
      "organizationName:#?.organizationName??#.profile?.organization.name,accountEmail:"
    ),
  },
  // The server's name wins: `Claude <planDisplayName>` when it passes the pattern below.
  {
    group: "login",
    name: "plan display name",
    expected: "Claude <organization.plan_display_name>, ahead of the subscription type",
    near: "?.planDisplayName;return ",
    pattern: shape("let @=#?.planDisplayName;return #&&!#()&&#()&&#(#)?`Claude ${#}`:null"),
  },
  {
    group: "login",
    name: "plan display name source",
    expected: "organization.plan_display_name of the profile",
    near: "?.organization?.plan_display_name;",
    pattern: shape("let #=#?.organization?.plan_display_name;if(#===void 0||#===null)return null"),
  },
  literalFact(
    "login",
    "plan display name pattern",
    `.regex(${CLAUDE_PLAN_DISPLAY_NAME.toString()})`
  ),
  literalFact(
    "login",
    "plan names",
    '[["claude_max","max"],["claude_pro","pro"],["claude_enterprise","enterprise"],["claude_team","team"]]'
  ),
  {
    group: "login",
    name: "refresh body",
    expected: "grant_type, refresh_token, client_id, scope",
    near: 'grant_type:"refresh_token"',
    pattern: shape(
      '{grant_type:"refresh_token",refresh_token:#,client_id:#??#().CLIENT_ID,scope:#.join(" ")}'
    ),
  },
  {
    group: "login",
    name: "refresh response",
    expected: "access_token, refresh_token kept when absent, expires_in, refresh_token_expires_in",
    near: "{access_token:",
    pattern: new RegExp(
      `\\{access_token:${ID},refresh_token:${ID}=${ID},expires_in:${ID}\\}.{1,160}?refresh_token_expires_in`
    ),
  },
  {
    group: "item",
    name: "service rule",
    expected: "Claude Code-credentials, suffixed with the config directory's hash",
    near: "process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR",
    pattern: shape(
      '=process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,#=#!==void 0?!#:!process.env.CLAUDE_CONFIG_DIR,#=#!==void 0?#.normalize("NFC"):#(),#=#?"":`-${#("sha256").update(#).digest("hex").substring(0,8)}`;return`Claude Code${#().OAUTH_FILE_SUFFIX}${#}${#}`'
    ),
  },
  literalFact("item", "service kind", '="-credentials"'),
  {
    group: "item",
    name: "account rule",
    expected: "$USER, claude-code-user when it has another character",
    near: '"claude-code-user"',
    pattern: shape(
      '=process.env.USER||#().username}catch{#="claude-code-user"}if(!#.test(#))return"claude-code-user"'
    ),
  },
  literalFact("item", "account characters", "=/^[a-zA-Z0-9._-]+$/"),
  {
    group: "item",
    name: "security read argv",
    expected: "find-generic-password -a <account> -w -s <service>",
    near: '"find-generic-password"',
    pattern: shape('"security",["find-generic-password","-a",#,"-w","-s",#]'),
  },
  {
    group: "item",
    name: "security write line",
    expected: "add-generic-password -U -a <account> -s <service> -X <hex>",
    near: "`add-generic-password -U",
    pattern: new RegExp(
      `\`add-generic-password -U -a "\\$\\{${ID}\\}" -s "\\$\\{${ID}\\}" -X "\\$\\{[^}]{1,40}\\}"\\n?`
    ),
  },
  literalFact("item", "write line limit", "=4032"),
  {
    group: "item",
    name: "item key",
    expected: CLAUDE_CODE_OAUTH_ITEM_KEY,
    near: `${CLAUDE_CODE_OAUTH_ITEM_KEY}:`,
    pattern: new RegExp(`\\{\\.\\.\\.[^{}]{1,40},${CLAUDE_CODE_OAUTH_ITEM_KEY}:`),
  },
  {
    group: "item",
    name: "claudeAiOauth fields",
    expected: CLAUDE_CODE_OAUTH_FIELDS.map((field) => field.name).join(", "),
    near: "organizationUuid:",
    pattern: STORED_LOGIN,
  },
  {
    group: "item",
    name: "claudeAiOauth plan source fields",
    expected: "subscriptionTypeSource, subscriptionTypeVerifiedAt",
    near: 'subscriptionTypeSource:"sign_in"}',
    pattern: shape(
      '{subscriptionType:#,subscriptionTypeSource:"profile",subscriptionTypeVerifiedAt:#.subscriptionTypeVerifiedAt}:{subscriptionType:#,subscriptionTypeSource:"sign_in"}'
    ),
  },
  ...USAGE_FACTS,
  ...ACCOUNT_FACTS,
];

// ---------------------------------------------------------------------------
// The scope lists, whose items are minified constants
// ---------------------------------------------------------------------------

/**
 * The lists are built from constants and from pushes gated on configuration
 * flags, so each is rebuilt from the module the way its code builds it.
 */
function scopeMismatches(source: string): ClaudeCodeFactMismatch[] {
  const read = readScopeLists(source);
  const mismatches: ClaudeCodeFactMismatch[] = [];
  const compare = (name: string, expected: readonly string[], found: string[] | null) => {
    if (found?.join(" ") === expected.join(" ")) return;
    mismatches.push({ group: "login", name, expected: expected.join(" ") });
  };
  compare("refresh scopes", CLAUDE_REFRESH_SCOPES, read?.refresh ?? null);
  compare(
    "conditional refresh scopes",
    CLAUDE_REFRESH_SCOPES_IF_GRANTED,
    read?.conditionalRefresh ?? null
  );
  return mismatches;
}

interface ScopeLists {
  login: string[];
  refresh: string[];
  conditionalRefresh: string[];
}

/** The scopes every login and refresh asks for, with the plugins scope behind its flag. */
const BASE_SCOPES = shape(
  "function @(){let #=#(),#=[...@];if(#.PLUGINS_SCOPE_REGISTERED)#.push(@);return"
);
/** The login's list: the Console's, then the base list, then the consents scope. */
const LOGIN_SCOPES = shape(
  "([...@,...@()]);if(#().PRIVACY_CONSENTS_SCOPE_REGISTERED)#.push(@);return"
);
const GRANTED_SCOPES = shape("{if(!Array.isArray(#))return[];let #=@;return #.filter");

const SCOPE_CONSTANT = new RegExp(`(${ID})="((?:user|org):[a-z_:]+)"`, "g");
const SCOPE_ITEM = `(?:"[^"]*"|${ID})`;
const SCOPE_ARRAY = new RegExp(`(${ID})=\\[(${SCOPE_ITEM}(?:,${SCOPE_ITEM})*)\\]`, "g");

function readScopeLists(source: string): ScopeLists | null {
  for (const at of offsetsOf(source, '="user:inference"')) {
    const { text, offset } = moduleAt(source, at);
    const lists = scopeListsIn(text.slice(Math.max(0, offset - 4000), offset + 6000));
    if (lists) return lists;
  }
  return null;
}

function scopeListsIn(code: string): ScopeLists | null {
  const base = code.match(BASE_SCOPES);
  const login = code.match(LOGIN_SCOPES);
  const granted = code.match(GRANTED_SCOPES);
  if (!base || !login || !granted || login[2] !== base[1]) return null;

  const constants = new Map<string, string>();
  for (const [, name, value] of code.matchAll(SCOPE_CONSTANT)) constants.set(name, value);
  const arrays = scopeArraysIn(code, constants);
  const list = arrays.get(base[2]);
  const console = arrays.get(login[1]);
  const conditionalRefresh = arrays.get(granted[1]);
  const plugins = constants.get(base[3]);
  const consents = constants.get(login[3]);
  if (!list || !console || !conditionalRefresh || !plugins || !consents) return null;

  const refresh = registered(code, "PLUGINS_SCOPE_REGISTERED") ? [...list, plugins] : list;
  const scopes = [...new Set([...console, ...refresh])];
  if (registered(code, "PRIVACY_CONSENTS_SCOPE_REGISTERED")) scopes.push(consents);
  return { login: scopes, refresh, conditionalRefresh };
}

/** The arrays of `code` whose items are all strings or string constants. */
function scopeArraysIn(code: string, constants: Map<string, string>): Map<string, string[]> {
  const arrays = new Map<string, string[]>();
  for (const [, name, body] of code.matchAll(SCOPE_ARRAY)) {
    const items = body
      .split(",")
      .map((item) => (item.startsWith('"') ? item.slice(1, -1) : constants.get(item)));
    if (items.every((value): value is string => value !== undefined)) arrays.set(name, items);
  }
  return arrays;
}

/** The first configuration in the module is production's. */
function registered(code: string, flag: string): boolean {
  return code.match(new RegExp(`${flag}:!([01])`))?.[1] === "0";
}

// ---------------------------------------------------------------------------
// The item's keys a sign-out removes
// ---------------------------------------------------------------------------

/**
 * The whole function that removes the login from a copy of the item, so a key
 * removed in another way cannot hide behind a chain that still matches.
 */
const REMOVAL = new RegExp(
  `\\{let (${ID})=\\{\\.\\.\\.${ID}\\};return delete \\1\\.${CLAUDE_CODE_OAUTH_ITEM_KEY}((?:,delete \\1\\.${ID})*),\\1\\}`,
  "g"
);

/**
 * A version passes when it has exactly one removal and every key it removes is
 * one claudish strips at a switch: stripping a key a version does not write
 * changes nothing, while a key claudish does not strip would carry the old
 * account's value into the new login. The check reads only what a version
 * removes at sign-out: it assumes a key a version no longer removes is a key it
 * no longer writes.
 */
export function accountBoundKeyMismatches(source: string): ClaudeCodeFactMismatch[] {
  const removals = [...source.matchAll(REMOVAL)];
  const found = removals.length === 1 ? accountBoundKeysOf(removals[0][2]) : null;
  if (found?.every((key) => CLAUDE_ACCOUNT_BOUND_KEYS.includes(key))) return [];
  return [
    {
      group: "item",
      name: "account-bound keys",
      expected: `a subset of: ${CLAUDE_ACCOUNT_BOUND_KEYS.join(", ")}`,
    },
  ];
}

/** The keys of `,delete o.a,delete o.b`, sorted: their order is not a fact. */
function accountBoundKeysOf(chain: string): string[] {
  return [...new Set([...chain.matchAll(/\.([\w$]+)/g)].map(([, key]) => key))].sort();
}

// ---------------------------------------------------------------------------
// Group `locks`: code windows
// ---------------------------------------------------------------------------

type LockWindowValues = Record<ClaudeCodeLockWindow, string | null>;

/**
 * Cuts the windows and follows the calls between them: an identifier that names
 * another window's function is written by its role, not by a number, so a caller
 * that calls something else has another text. Every other function a window
 * calls is a helper: its definition is found in the binary and its own
 * normalized code is part of the window's text (`windowText`), so a window that
 * calls another helper has another text too, and a window whose helper the
 * binary does not define is not cut.
 */
function lockReadingOf(source: string): { windows: LockWindowValues; texts: LockWindowValues } {
  const helpers = new HelperResolver(source);
  const roles = new Map<string, string>();
  const options = onlyFunctionAround(source, "OAuth refresh lock compromised: ");
  if (options) roles.set(options.name, "@refresh-lock-options");
  const acquire = onlyFunctionAround(source, "[secureStorage] write lock compromised: ");
  if (acquire) roles.set(acquire.name, "@with-write-lock");
  const writeLockName = acquire?.module.match(/([A-Za-z_$][\w$]*)="\.storage-write"/)?.[1];
  if (writeLockName) roles.set(writeLockName, "@write-lock-name");

  const optionRoles = only(roles, "@refresh-lock-options");
  const storageRoles = only(roles, "@with-write-lock", "@write-lock-name");
  const taker = onlyFunctionAround(source, '"tengu_oauth_refresh_legacy_lock_contended"');
  const writer = onlyFunctionAround(source, '"read_failed_skip_write"');
  const lines = acquire ? writeLinesOf(acquire.module, helpers) : null;

  const sameModule = (a: CutFunction | null, b: CutFunction | null) =>
    a !== null && b !== null && a.moduleStart === b.moduleStart;
  const cut = (fn: CutFunction | null, fnRoles: Map<string, string>) =>
    fn && windowText(fn.text, fnRoles, fn.module, helpers);
  const texts: LockWindowValues = {
    "refresh lock options": cut(options, new Map()),
    "refresh lock taker": sameModule(taker, options) ? cut(taker, optionRoles) : null,
    "write lock": cut(acquire, storageRoles),
    "write lock caller": sameModule(writer, acquire) ? cut(writer, storageRoles) : null,
    "write lines": lines,
  };
  const windows = {} as LockWindowValues;
  for (const [name, text] of Object.entries(texts)) {
    windows[name as ClaudeCodeLockWindow] =
      text === null ? null : createHash("sha256").update(text).digest("hex");
  }
  return { windows, texts };
}

function only(roles: Map<string, string>, ...wanted: string[]): Map<string, string> {
  return new Map([...roles].filter(([, role]) => wanted.includes(role)));
}

interface CutFunction {
  name: string;
  text: string;
  module: string;
  moduleStart: number;
}

/** The innermost named function around the only occurrence of `anchor`; null otherwise. */
function onlyFunctionAround(source: string, anchor: string): CutFunction | null {
  const offsets = offsetsOf(source, anchor);
  if (offsets.length !== 1) return null;
  const { text, offset, start } = moduleAt(source, offsets[0]);
  const around = functionAround(text, offset);
  return around && { ...around, module: text, moduleStart: start };
}

/** The innermost named function of `text` around `offset`; null when none is found. */
function functionAround(text: string, offset: number): { name: string; text: string } | null {
  const heads = /(?:async )?function ([A-Za-z_$][\w$]*)\(/g;
  // Far enough back for any window, and bounded so a missing head is cheap.
  const from = Math.max(0, offset - 4000);
  const before = [...text.slice(from, offset).matchAll(heads)].reverse();
  for (const head of before) {
    const at = from + head.index;
    const end = functionEnd(text, at);
    if (end !== null && end > offset) return { name: head[1], text: text.slice(at, end) };
  }
  return null;
}

/**
 * The innermost function or method of `text` around `offset`, written as a
 * `function` so its parameters read as bound: a head `name(…){` or
 * `function(…){` whose body holds `offset`. Null when none is found.
 */
function scopeAround(text: string, offset: number): string | null {
  const heads = /(?<![\w$.])([A-Za-z_$][\w$]*)\(/g;
  const from = Math.max(0, offset - 4000);
  const before = [...text.slice(from, offset).matchAll(heads)].reverse();
  for (const head of before) {
    const name = head[1];
    // `if(…){`, `catch(…){` and the like open a block, not a scope with parameters.
    if (name !== "function" && KEPT_IDENTIFIERS.has(name)) continue;
    const at = from + head.index;
    const tokens = [...tokensOf(text.slice(at, offset))];
    if (tokens[closingOf(tokens, 1) + 1]?.text !== "{") continue;
    const end = functionEnd(text, at);
    if (end === null || end <= offset) continue;
    const code = text.slice(at, end);
    return name === "function" ? code : `function ${code}`;
  }
  return null;
}

/** The offset after the closing brace of the function that starts at `start`. */
function functionEnd(text: string, start: number): number | null {
  // Braces inside the parameter list are destructuring, so the body is the first
  // brace outside parentheses, and it closes when no bracket is open.
  let open = 0;
  let body = false;
  for (const token of tokensOf(text.slice(start, start + 20000))) {
    if (token.kind !== "punctuation") continue;
    if (token.text === "{" && open === 0) body = true;
    if ("({[".includes(token.text)) open++;
    else if (")}]".includes(token.text)) open--;
    if (body && open === 0) return start + token.end;
  }
  return null;
}

/**
 * Every `add-generic-password -U` template of the module, with its helpers, in
 * order. A name the template reads that its enclosing function binds is local.
 */
function writeLinesOf(module: string, helpers: HelperResolver): string | null {
  const lines: string[] = [];
  for (const at of offsetsOf(module, "`add-generic-password -U")) {
    const [first] = tokensOf(module.slice(at, at + 2000));
    if (!first || first.kind !== "template") return null;
    const scope = scopeAround(module, at);
    const outerLocals = scope ? localNamesOf(flatTokensOf(scope)) : new Set<string>();
    const line = windowText(first.text, new Map(), module, helpers, outerLocals);
    if (line === null) return null;
    lines.push(line);
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

// ---------------------------------------------------------------------------
// The helpers a window calls
// ---------------------------------------------------------------------------

/** Functions the runtime defines; a module never does, so a call to one is not a helper. */
const RUNTIME_FUNCTIONS = new Set(
  (
    "setTimeout clearTimeout setInterval clearInterval setImmediate queueMicrotask parseInt " +
    "parseFloat isNaN isFinite encodeURIComponent decodeURIComponent structuredClone fetch " +
    "require Map Set WeakMap WeakSet RegExp Uint8Array TextEncoder TextDecoder Reflect BigInt URL"
  ).split(" ")
);

/** A module path inside the executable; any other import is the runtime's own. */
const CHUNK_PREFIX = "/$bunfs/";

/**
 * The window's normalized text, then one line per helper it calls, in order of
 * first call: `helper #n: <the helper's normalized code>`, or for a function
 * the runtime provides, `helper #n: import <name> from "<module>"`. Then one
 * line per constant it reads, in order of first read: `constant #n: <the
 * declaration>`, for a name bound to a single literal; a name it reads that is
 * bound to anything else adds no line. Null when the definition of a helper, or
 * of a name it reads, is absent or not unique.
 */
function windowText(
  text: string,
  roles: Map<string, string>,
  module: string,
  helpers: HelperResolver,
  outerLocals: ReadonlySet<string> = new Set()
): string | null {
  const numbers = new Map<string, string>();
  const lines = [normalize(text, roles, numbers)];
  const called = calledHelpers(text, roles);
  for (const name of called) {
    const definition = helpers.definitionOf(module, name);
    if (definition === null) return null;
    lines.push(`helper ${numbers.get(name) ?? name}: ${definition}`);
  }
  for (const name of readNames(text, roles, called)) {
    if (outerLocals.has(name)) continue;
    const definition = helpers.definitionOf(module, name);
    if (definition === null) return null;
    if (isLiteralBinding(definition)) {
      lines.push(`constant ${numbers.get(name) ?? name}: ${definition}`);
    }
  }
  return lines.join("\n");
}

/**
 * The free identifiers `text` reads without calling them, in order of first
 * read: not a member, not an object key, not a name it binds itself, not
 * another window's role.
 */
function readNames(text: string, roles: Map<string, string>, called: string[]): string[] {
  const tokens = flatTokensOf(text);
  const locals = localNamesOf(tokens);
  const read: string[] = [];
  tokens.forEach((token, i) => {
    const name = token.text;
    if (token.kind !== "identifier" || read.includes(name) || called.includes(name)) return;
    if (KEPT_IDENTIFIERS.has(name) || RUNTIME_FUNCTIONS.has(name)) return;
    if (roles.has(name) || locals.has(name)) return;
    const before = tokens[i - 1]?.text;
    const after = tokens[i + 1]?.text;
    if (before === "." || before === "?." || before === "function") return;
    // A call, or a method being defined.
    if (after === "(" || (after === "?." && tokens[i + 2]?.text === "(")) return;
    if (after === ":" && (before === "{" || before === ",")) return;
    read.push(name);
  });
  return read;
}

/** `#n = <literal>`: a string, a number, or a template with no substitution. */
function isLiteralBinding(definition: string): boolean {
  const tokens = [...tokensOf(definition)];
  const numbered = tokens[0]?.text === "#" && tokens[1]?.kind === "number";
  if (tokens.length !== 4 || !numbered || tokens[2].text !== "=") return false;
  const value = tokens[3];
  if (value.kind === "template") return substitutionsOf(value.text).length === 0;
  return value.kind === "string" || value.kind === "number";
}

/** The free identifiers `text` calls (`f(`, `f?.(`, `new F(`), in order of first call. */
function calledHelpers(text: string, roles: Map<string, string>): string[] {
  const tokens = flatTokensOf(text);
  const locals = localNamesOf(tokens);
  const called: string[] = [];
  tokens.forEach((token, i) => {
    const name = token.text;
    if (token.kind !== "identifier" || called.includes(name)) return;
    if (KEPT_IDENTIFIERS.has(name) || RUNTIME_FUNCTIONS.has(name)) return;
    if (roles.has(name) || locals.has(name)) return;
    const before = tokens[i - 1]?.text;
    if (before === "." || before === "?." || before === "function") return;
    const open = tokens[i + 1]?.text === "(" ? i + 1 : tokens[i + 1]?.text === "?." ? i + 2 : -1;
    if (open === -1 || tokens[open]?.text !== "(") return;
    // `name(…){` is a method being defined, not a call.
    if (tokens[closingOf(tokens, open) + 1]?.text === "{") return;
    called.push(name);
  });
  return called;
}

/** `text`'s tokens, each template's substitutions as tokens too, fenced by `;`. */
function flatTokensOf(text: string): Token[] {
  const out: Token[] = [];
  for (const token of tokensOf(text)) {
    if (token.kind !== "template") {
      out.push(token);
      continue;
    }
    for (const part of substitutionsOf(token.text)) {
      out.push({ kind: "punctuation", text: ";", end: 0 }, ...flatTokensOf(part));
    }
    out.push({ kind: "punctuation", text: ";", end: 0 });
  }
  return out;
}

/** The expression text of each `${…}` of a template literal. */
function substitutionsOf(template: string): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < template.length) {
    if (template[i] === "\\") i += 2;
    else if (template.startsWith("${", i)) {
      const end = substitutionEnd(template, i + 2) ?? template.length;
      parts.push(template.slice(i + 2, end - 1));
      i = end;
    } else i++;
  }
  return parts;
}

const OPENERS = "([{";
const CLOSERS = ")]}";

function isBracket(token: Token | undefined, set: string): boolean {
  return token !== undefined && token.kind === "punctuation" && set.includes(token.text);
}

/** The index of the bracket that closes the one at `open`; past the end when none does. */
function closingOf(tokens: Token[], open: number): number {
  let depth = 0;
  for (let j = open; j < tokens.length; j++) {
    if (isBracket(tokens[j], OPENERS)) depth++;
    else if (isBracket(tokens[j], CLOSERS) && --depth === 0) return j;
  }
  return tokens.length;
}

/** The index of the bracket that opens the one that closes at `close`; -1 when none does. */
function openingOf(tokens: Token[], close: number): number {
  let depth = 0;
  for (let j = close; j >= 0; j--) {
    if (isBracket(tokens[j], CLOSERS)) depth++;
    else if (isBracket(tokens[j], OPENERS) && --depth === 0) return j;
  }
  return -1;
}

const BINDING_BEFORE = new Set(["(", ",", "{", "[", "...", ":"]);

/**
 * The names `tokens` binds itself: function names and parameters, arrow
 * parameters, `catch` parameters and `let`/`const`/`var` declarations. Taking
 * too many only leaves a call unresolved as a local; it never adds a helper.
 */
function localNamesOf(tokens: Token[]): Set<string> {
  const locals = new Set<string>();
  const bindingsBetween = (from: number, to: number) => {
    for (let j = from + 1; j < to; j++) {
      const token = tokens[j];
      if (token.kind !== "identifier" || KEPT_IDENTIFIERS.has(token.text)) continue;
      if (BINDING_BEFORE.has(tokens[j - 1]?.text) && tokens[j + 1]?.text !== ":") {
        locals.add(token.text);
      }
    }
  };
  tokens.forEach((token, i) => {
    const next = tokens[i + 1];
    if (token.kind === "identifier" && token.text === "function") {
      let open = i + 1;
      if (next?.kind === "identifier") {
        locals.add(next.text);
        open++;
      }
      if (tokens[open]?.text === "(") bindingsBetween(open, closingOf(tokens, open));
    } else if (
      token.kind === "identifier" &&
      token.text === "catch" &&
      next?.text === "(" &&
      // `.catch(…)` is a call; only the statement binds its parameter.
      tokens[i - 1]?.text !== "." &&
      tokens[i - 1]?.text !== "?."
    ) {
      bindingsBetween(i + 1, closingOf(tokens, i + 1));
    } else if (token.text === "=" && next?.text === ">") {
      const before = tokens[i - 1];
      if (before?.text === ")") {
        const open = openingOf(tokens, i - 1);
        if (open !== -1) bindingsBetween(open, i - 1);
      } else if (before?.kind === "identifier") locals.add(before.text);
    } else if (token.kind === "identifier" && ["let", "const", "var"].includes(token.text)) {
      declaredFrom(tokens, i + 1, locals, bindingsBetween);
    }
  });
  return locals;
}

/** The names of one `let`/`const`/`var` declaration list that starts at `start`. */
function declaredFrom(
  tokens: Token[],
  start: number,
  locals: Set<string>,
  bindingsBetween: (from: number, to: number) => void
): void {
  let j = start;
  while (j < tokens.length) {
    const token = tokens[j];
    if (isBracket(token, "{[")) {
      const close = closingOf(tokens, j);
      bindingsBetween(j, close);
      j = close + 1;
    } else if (token.kind === "identifier") {
      locals.add(token.text);
      j++;
    } else return;
    // Past the initializer, to the `,` that starts the next declarator.
    let depth = 0;
    for (; j < tokens.length; j++) {
      if (isBracket(tokens[j], OPENERS)) depth++;
      else if (isBracket(tokens[j], CLOSERS) && --depth < 0) return;
      else if (depth === 0 && (tokens[j].text === ";" || tokens[j].text === ",")) break;
    }
    if (tokens[j]?.text !== ",") return;
    j++;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The `import{…}from"…"` specifiers of a module: local name to imported name and path. */
const IMPORT = /import\{([^}]*)\}from"([^"]+)"/g;
const EXPORT = /export\{([^}]*)\}/g;

/** `a` or `a as b`, split into the name on the left and the name on the right. */
function specifiersOf(list: string): { left: string; right: string }[] {
  return list
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => {
      const [left, right] = item.split(/\s+as\s+/);
      return { left, right: right ?? left };
    });
}

/**
 * Finds a called helper's definition. In the window's own module first: an
 * import (a chunk of the executable is followed to the module that exports the
 * name, a runtime module is named), else the one top-level `function`, `class`
 * or declaration of the name. A chunk is the one module that exports every name
 * any module imports from its path: the path itself changes with each build.
 */
class HelperResolver {
  private readonly modules: string[];
  private imported: Map<string, Set<string>> | null = null;
  private readonly exported = new Map<number, Map<string, string>>();
  private readonly chunks = new Map<string, string | null>();

  constructor(source: string) {
    this.modules = source.split(MODULE_SEPARATOR);
  }

  /** The helper's normalized code, or `import <name> from "<module>"`; null when not found once. */
  definitionOf(module: string, name: string, depth = 0): string | null {
    if (depth > 4) return null;
    const imported = importOf(module, name);
    if (imported) {
      if (!imported.path.startsWith(CHUNK_PREFIX)) {
        return `import ${imported.name} from "${imported.path}"`;
      }
      const chunk = this.chunkAt(imported.path);
      const local = chunk === null ? undefined : this.exportsOf(chunk).get(imported.name);
      return chunk === null || local === undefined
        ? null
        : this.definitionOf(this.modules[chunk], local, depth + 1);
    }
    const code = declarationOf(module, name);
    return code === null ? null : normalize(code, new Map());
  }

  private chunkAt(path: string): number | null {
    const known = this.chunks.get(path);
    if (known !== undefined) return known === null ? null : Number(known);
    const wanted = [...(this.importedNames().get(path) ?? [])];
    const found: number[] = [];
    if (wanted.length > 0) {
      for (let i = 0; i < this.modules.length; i++) {
        const exports = this.exportsOf(i);
        if (wanted.every((name) => exports.has(name))) found.push(i);
      }
    }
    const chunk = found.length === 1 ? found[0] : null;
    this.chunks.set(path, chunk === null ? null : String(chunk));
    return chunk;
  }

  /** Every name some module imports, by the chunk path it imports it from. */
  private importedNames(): Map<string, Set<string>> {
    if (this.imported) return this.imported;
    const imported = new Map<string, Set<string>>();
    for (const module of this.modules) {
      for (const [, list, path] of module.matchAll(IMPORT)) {
        if (!path.startsWith(CHUNK_PREFIX)) continue;
        let names = imported.get(path);
        if (!names) {
          names = new Set();
          imported.set(path, names);
        }
        for (const { left } of specifiersOf(list)) names.add(left);
      }
    }
    this.imported = imported;
    return imported;
  }

  /** A module's exports: exported name to local name. */
  private exportsOf(index: number): Map<string, string> {
    const known = this.exported.get(index);
    if (known) return known;
    const exports = new Map<string, string>();
    for (const [, list] of this.modules[index].matchAll(EXPORT)) {
      for (const { left, right } of specifiersOf(list)) exports.set(right, left);
    }
    this.exported.set(index, exports);
    return exports;
  }
}

function importOf(module: string, name: string): { name: string; path: string } | null {
  for (const [, list, path] of module.matchAll(IMPORT)) {
    for (const { left, right } of specifiersOf(list)) {
      if (right === name) return { name: left, path };
    }
  }
  return null;
}

/** The text of the only `function`, `class` or declaration of `name` in `module`; null otherwise. */
function declarationOf(module: string, name: string): string | null {
  const id = escapeRegExp(name);
  const functions = [...module.matchAll(new RegExp(`(?<![\\w$.])function ${id}\\(`, "g"))];
  const classes = [...module.matchAll(new RegExp(`(?<![\\w$.])class ${id}(?![\\w$])`, "g"))];
  const declarations = [
    ...module.matchAll(new RegExp(`(?:(?<![\\w$])(?:var|let|const) |,)${id}=(?![=>])`, "g")),
  ];
  if (functions.length + classes.length + declarations.length !== 1) return null;
  const [found] = [...functions, ...classes];
  if (found) {
    const end = functionEnd(module, found.index);
    return end === null ? null : module.slice(found.index, end);
  }
  const [declaration] = declarations;
  const start = declaration.index + declaration[0].length;
  const end = expressionEnd(module, start);
  return end === null ? null : `${name}=${module.slice(start, end)}`;
}

/** The offset after the expression that starts at `start`: its `,`, `;` or enclosing closer. */
function expressionEnd(text: string, start: number): number | null {
  let depth = 0;
  for (const token of tokensOf(text.slice(start, start + 20000))) {
    const closes = token.kind === "punctuation" && CLOSERS.includes(token.text);
    if (token.kind === "punctuation" && OPENERS.includes(token.text)) depth++;
    else if (closes && depth === 0) return start + token.end - token.text.length;
    else if (closes) depth--;
    else if (depth === 0 && (token.text === "," || token.text === ";")) {
      return start + token.end - token.text.length;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// A JavaScript tokenizer for minified code
// ---------------------------------------------------------------------------

interface Token {
  kind: "identifier" | "number" | "string" | "template" | "regex" | "punctuation";
  text: string;
  end: number;
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
const NUMBER = /(?:0[xXoObB][\da-fA-F_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/y;
const STRING = /"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'/y;
const REGEX = /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const PUNCTUATION = /\?\.(?!\d)|\.\.\.|[\s\S]/y;
const SPACE = /\s+/y;

/** Keywords after which a `/` starts a regular expression. */
const BEFORE_EXPRESSION = new Set(["return", "typeof", "case", "in", "of", "void", "delete"]);

function sticky(pattern: RegExp, text: string, at: number): string | null {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? null;
}

function* tokensOf(text: string): Generator<Token> {
  let at = 0;
  let previous: Token | null = null;
  while (at < text.length) {
    const space = sticky(SPACE, text, at);
    if (space) {
      at += space.length;
      continue;
    }
    const token = nextToken(text, at, previous);
    if (token === null) return;
    yield token;
    previous = token;
    at = token.end;
  }
}

function nextToken(text: string, at: number, previous: Token | null): Token | null {
  const of = (kind: Token["kind"], found: string | null): Token | null =>
    found ? { kind, text: found, end: at + found.length } : null;
  const char = text[at];
  if (char === "`") return of("template", templateAt(text, at));
  if (char === '"' || char === "'") return of("string", sticky(STRING, text, at));
  if (char === "/" && expectsExpression(previous)) {
    const regex = of("regex", sticky(REGEX, text, at));
    if (regex) return regex;
  }
  return (
    of("identifier", sticky(IDENTIFIER, text, at)) ??
    (/[\d.]/.test(char) && !/^\.\D/.test(text.slice(at, at + 2))
      ? of("number", sticky(NUMBER, text, at))
      : null) ??
    of("punctuation", sticky(PUNCTUATION, text, at))
  );
}

function expectsExpression(previous: Token | null): boolean {
  if (previous === null) return true;
  if (previous.kind === "identifier") return BEFORE_EXPRESSION.has(previous.text);
  if (previous.kind !== "punctuation") return false;
  return previous.text !== ")" && previous.text !== "]" && previous.text !== "}";
}

/** The whole template literal at `at`, its `${}` parts included; null when unterminated. */
function templateAt(text: string, at: number): string | null {
  let i = at + 1;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (text[i] === "`") return text.slice(at, i + 1);
    else if (text.startsWith("${", i)) {
      const end = substitutionEnd(text, i + 2);
      if (end === null) return null;
      i = end;
    } else i++;
  }
  return null;
}

/** The offset after the `}` that closes a substitution whose expression starts at `start`. */
function substitutionEnd(text: string, start: number): number | null {
  let depth = 0;
  for (const token of tokensOf(text.slice(start, start + 20000))) {
    if (token.text === "{") depth++;
    else if (token.text === "}" && depth-- === 0) return start + token.end;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

/** Names a minifier leaves alone; any other identifier is numbered by first use. */
const KEPT_IDENTIFIERS = new Set(
  (
    "async await break case catch class const continue default delete do else export extends " +
    "false finally for function get if in instanceof let new null of return set static super " +
    "switch this throw true try typeof undefined var void while yield " +
    "AbortController Array Boolean Buffer Date Error JSON Math Number Object Promise String " +
    "Symbol process"
  ).split(" ")
);

/**
 * `text` with every minified identifier replaced by its position number, and one
 * in `roles` by its role. String literals, template text, numbers, regular
 * expressions, keywords and property names stay as they are. `numbers` receives
 * the number each identifier was given.
 */
function normalize(
  text: string,
  roles: Map<string, string>,
  numbers: Map<string, string> = new Map()
): string {
  const rename = (name: string): string => {
    const role = roles.get(name);
    if (role !== undefined) return role;
    const known = numbers.get(name);
    if (known !== undefined) return known;
    const numbered = `#${numbers.size}`;
    numbers.set(name, numbered);
    return numbered;
  };
  return renamed(text, rename);
}

function renamed(text: string, rename: (name: string) => string): string {
  const tokens = [...tokensOf(text)];
  return tokens
    .map((token, i) => {
      if (token.kind === "template") return renamedTemplate(token.text, rename);
      if (token.kind !== "identifier" || KEPT_IDENTIFIERS.has(token.text)) return token.text;
      const before = tokens[i - 1]?.text;
      const after = tokens[i + 1]?.text;
      const isMember = before === "." || before === "?.";
      const isKey = after === ":" && (before === "{" || before === ",");
      return isMember || isKey ? token.text : rename(token.text);
    })
    .join(" ");
}

function renamedTemplate(text: string, rename: (name: string) => string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\") {
      out += text.slice(i, i + 2);
      i += 2;
    } else if (text.startsWith("${", i)) {
      const end = substitutionEnd(text, i + 2) ?? text.length;
      out += `\${${renamed(text.slice(i + 2, end - 1), rename)}}`;
      i = end;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

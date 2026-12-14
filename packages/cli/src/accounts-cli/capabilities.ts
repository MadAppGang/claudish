/**
 * The capability table: every claudish provider whose login claudish keeps,
 * the names it answers to, and the account verbs it supports.
 *
 * A pooled provider keeps several accounts in claudish's account token store;
 * a single-login provider keeps its one login in its own credential file and is
 * shown as one account. A verb outside a row's set is refused with exactly one
 * line, `notSupportedLine`, before anything is read.
 *
 * This module imports nothing, so the verb-or-prompt predicate in `index.ts`
 * costs no module load.
 */

export type AccountVerb = "login" | "add" | "remove" | "switch" | "autoswitch" | "usage" | "stats";

export const ACCOUNT_VERBS: readonly AccountVerb[] = [
  "login",
  "add",
  "remove",
  "switch",
  "autoswitch",
  "usage",
  "stats",
];

export interface ProviderAccounts {
  /** The name printed in messages and the selector. */
  key: string;
  /** Every name the provider answers to, lower-case; includes `provider`. */
  names: readonly string[];
  /** The claudish provider. */
  provider: string;
  displayName: string;
  accounts: "pool" | "single";
  verbs: ReadonlySet<AccountVerb>;
  /** What `switch` changes: the head of the pool's priority order, or the harness's own login. */
  switchEffect: "priority" | "harness-login" | null;
  /** Where `usage` reads from; null when the provider publishes no usage surface. */
  usage: { stateWindows: boolean; quotaAdapter: string | null } | null;
}

const POOL_VERBS: ReadonlySet<AccountVerb> = new Set(ACCOUNT_VERBS);

export const ACCOUNT_PROVIDERS_TABLE: readonly ProviderAccounts[] = [
  {
    key: "claude",
    names: ["claude", "native-anthropic"],
    provider: "native-anthropic",
    displayName: "Claude",
    accounts: "pool",
    verbs: POOL_VERBS,
    switchEffect: "harness-login",
    usage: { stateWindows: true, quotaAdapter: null },
  },
  {
    key: "codex",
    names: ["codex", "openai-codex"],
    provider: "openai-codex",
    displayName: "OpenAI Codex (ChatGPT Plus/Pro)",
    accounts: "pool",
    // The pool moves to the next account on a quota answer by itself: there is no screen.
    verbs: new Set(ACCOUNT_VERBS.filter((verb) => verb !== "autoswitch")),
    switchEffect: "priority",
    usage: { stateWindows: true, quotaAdapter: "openai-codex" },
  },
  {
    key: "antigravity",
    names: ["antigravity"],
    provider: "antigravity",
    displayName: "Antigravity",
    accounts: "single",
    verbs: new Set<AccountVerb>(["login", "remove", "usage", "stats"]),
    switchEffect: null,
    usage: { stateWindows: false, quotaAdapter: "antigravity" },
  },
  {
    key: "grok",
    names: ["grok", "grok-subscription"],
    provider: "grok-subscription",
    displayName: "Grok Build (SuperGrok / X Premium+)",
    accounts: "single",
    verbs: new Set<AccountVerb>(["login", "remove", "usage", "stats"]),
    switchEffect: null,
    usage: { stateWindows: false, quotaAdapter: "grok-subscription" },
  },
  {
    key: "kimi",
    names: ["kimi", "kimi-coding"],
    provider: "kimi-coding",
    displayName: "Kimi / Moonshot AI",
    accounts: "single",
    verbs: new Set<AccountVerb>(["login", "remove", "stats"]),
    switchEffect: null,
    usage: null,
  },
  {
    key: "muse",
    names: ["muse", "meta-muse-code"],
    provider: "meta-muse-code",
    displayName: "Muse Code (Meta subscription)",
    accounts: "single",
    verbs: new Set<AccountVerb>(["login", "remove", "stats"]),
    switchEffect: null,
    usage: null,
  },
];

export function isAccountVerb(word: string | undefined): word is AccountVerb {
  return word !== undefined && (ACCOUNT_VERBS as readonly string[]).includes(word);
}

/** The table entry `name` names, case-insensitively; null for any other name. */
export function resolveProvider(name: string): ProviderAccounts | null {
  const lower = name.toLowerCase();
  return ACCOUNT_PROVIDERS_TABLE.find((entry) => entry.names.includes(lower)) ?? null;
}

/** The table entries that support `verb`, in table order. */
export function providersSupporting(verb: AccountVerb): ProviderAccounts[] {
  return ACCOUNT_PROVIDERS_TABLE.filter((entry) => entry.verbs.has(verb));
}

/** The one refusal for a verb outside a provider's set: no list of what it does support. */
export function notSupportedLine(verb: string, providerAsTyped: string): string {
  return `claudish ${verb} ${providerAsTyped}: not supported`;
}

export function unknownProviderLine(verb: string, providerAsTyped: string): string {
  const keys = ACCOUNT_PROVIDERS_TABLE.map((entry) => entry.key).join(", ");
  return `claudish ${verb} ${providerAsTyped}: unknown provider; accounts are kept for ${keys}.`;
}

import { CodexWindowSlotSchema, SubscriptionAccountsSchema } from "../../config-schema.js";
import { CLAUDE_USAGE_WINDOWS } from "../claude-code-facts.js";
import {
  ACCOUNT_ID_PATTERN,
  ACCOUNT_LABEL_PATTERN,
  ACCOUNT_PROVIDERS,
  type AccountProvider,
  type SubscriptionAccountsConfig,
  type SubscriptionAccountsEntry,
} from "./types.js";

export function isConfigObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldPath(segments: readonly PropertyKey[]): string {
  let out = "subscriptionAccounts";
  for (const segment of segments) {
    out += typeof segment === "number" ? `[${segment}]` : `[${JSON.stringify(String(segment))}]`;
  }
  return out;
}

const ANTHROPIC_WINDOW_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;

/** The window slots a Claude account's own maximum may name: the plan's windows. */
const CLAUDE_MAXIMUM_SLOTS: readonly string[] = Object.values(CLAUDE_USAGE_WINDOWS).map(
  (w) => w.slot
);

/**
 * Claude accounts follow the one Claude Code holds: no account is used first
 * by configuration, and selection is sticky only.
 */
function checkClaudeEntry(entry: SubscriptionAccountsEntry): void {
  if (entry.preferred !== undefined) {
    throw new Error(
      `${fieldPath(["native-anthropic", "preferred"])}: Claude accounts have no preferred ` +
        "account; the one Claude Code holds is used first"
    );
  }
  if (entry.strategy !== undefined && entry.strategy !== "sticky") {
    throw new Error(
      `${fieldPath(["native-anthropic", "strategy"])}: Claude accounts take only the sticky strategy`
    );
  }
}

function checkEntryInvariants(provider: AccountProvider, entry: SubscriptionAccountsEntry): void {
  const ids = new Map<string, number>();
  const labels = new Map<string, number>();
  let legacyRows = 0;
  entry.accounts.forEach((account, i) => {
    const at = (field: string) => fieldPath([provider, "accounts", i, field]);
    if (!ACCOUNT_ID_PATTERN.test(account.id)) {
      throw new Error(`${at("id")}: not a generated id (${ACCOUNT_ID_PATTERN.source})`);
    }
    if (!ACCOUNT_LABEL_PATTERN.test(account.label)) {
      throw new Error(`${at("label")}: not a valid label (${ACCOUNT_LABEL_PATTERN.source})`);
    }
    for (const [field, value, seen] of [
      ["id", account.id, ids],
      ["label", account.label, labels],
    ] as const) {
      const first = seen.get(value);
      if (first !== undefined) throw new Error(`${at(field)}: duplicates accounts[${first}]`);
      seen.set(value, i);
    }
    if (account.maxUsageByWindow !== undefined) {
      if (provider !== "native-anthropic") {
        throw new Error(`${at("maxUsageByWindow")}: only Claude accounts have a maximum`);
      }
      for (const [slot, value] of Object.entries(account.maxUsageByWindow)) {
        const path = fieldPath([provider, "accounts", i, "maxUsageByWindow", slot]);
        if (!CLAUDE_MAXIMUM_SLOTS.includes(slot)) {
          throw new Error(`${path}: not a usage window (${CLAUDE_MAXIMUM_SLOTS.join(", ")})`);
        }
        if (!(value > 0 && value <= 1)) {
          throw new Error(`${path}: a maximum is a fraction above 0 and at most 1`);
        }
      }
    }
    if (account.store === "legacy-codex-file") {
      if (provider !== "openai-codex") {
        throw new Error(`${at("store")}: the legacy store is the Codex credential file`);
      }
      if (++legacyRows > 1)
        throw new Error(
          `${at("store")}: only one account may use the legacy Codex file — it holds one refresh token`
        );
      if (entry.legacyCodexSuppressed)
        throw new Error(
          `${at("store")}: the legacy Codex file is suppressed; explicitly re-enroll it first`
        );
    }
  });
  if (provider === "native-anthropic") checkClaudeEntry(entry);
  if (provider !== "native-anthropic" && entry.follow !== undefined) {
    throw new Error(
      `${fieldPath([provider, "follow"])}: only Claude accounts follow Claude Code's login`
    );
  }
  if (provider !== "openai-codex" && entry.legacyCodexSuppressed !== undefined) {
    throw new Error(
      `${fieldPath([provider, "legacyCodexSuppressed"])}: only Codex has a legacy credential file`
    );
  }
  for (const key of Object.keys(entry.switchAtByWindow ?? {})) {
    const valid =
      provider === "openai-codex"
        ? CodexWindowSlotSchema.safeParse(key).success
        : ANTHROPIC_WINDOW_NAME.test(key);
    if (!valid)
      throw new Error(
        `${fieldPath([provider, "switchAtByWindow", key])}: no usage reading can carry this window`
      );
  }
}

/** Shared reader/writer validation. Reject the whole block, never drop a row. */
export function parseAccountsBlock(block: unknown): SubscriptionAccountsConfig {
  if (!isConfigObject(block)) throw new Error("subscriptionAccounts is not an object");
  const parsed = SubscriptionAccountsSchema.safeParse(block);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      issue ? `${fieldPath(issue.path)}: ${issue.message}` : "subscriptionAccounts is invalid"
    );
  }
  const settings: SubscriptionAccountsConfig = {};
  for (const provider of ACCOUNT_PROVIDERS) {
    const entry = parsed.data[provider];
    if (!entry) continue;
    checkEntryInvariants(provider, entry);
    settings[provider] = entry;
  }
  return settings;
}

const STRATEGY_NAMES: readonly string[] = ["sticky", "ebr", "lookahead"];

/**
 * The READER's view of the block: an unknown `strategy` (a typo such as
 * `"EBR"`) is removed, so it reads as `sticky`, and reported through
 * `onUnknown`. An advisory knob must never make the account list unreadable
 * and fail every pooled request. Writers keep the strict enum
 * (`validateRawConfig`). Returns `block` itself when nothing is unknown.
 */
export function withLenientStrategy(
  block: unknown,
  onUnknown: (provider: string, value: unknown) => void
): unknown {
  if (!isConfigObject(block)) return block;
  let copy: Record<string, unknown> | undefined;
  for (const provider of ACCOUNT_PROVIDERS) {
    const entry = block[provider];
    if (!isConfigObject(entry) || entry.strategy === undefined) continue;
    if (typeof entry.strategy === "string" && STRATEGY_NAMES.includes(entry.strategy)) continue;
    onUnknown(provider, entry.strategy);
    const { strategy: _dropped, ...rest } = entry;
    copy ??= { ...block };
    copy[provider] = rest;
  }
  return copy ?? block;
}

/** Validate raw JSON without replacing it with Zod's unknown-field-stripped copy. */
export function validateRawConfig(raw: unknown): asserts raw is Record<string, unknown> {
  if (!isConfigObject(raw)) throw new Error("config is not an object");
  if (raw.subscriptionAccounts !== undefined) parseAccountsBlock(raw.subscriptionAccounts);
}

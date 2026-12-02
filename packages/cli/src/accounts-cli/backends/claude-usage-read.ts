/**
 * Every Claude account's plan windows, read without a model request
 * (`fetchClaudeUsage`), for the selector and `claudish usage claude`.
 *
 * Which token reads a row follows the owner rule:
 *
 * - a row claudish holds: its own stored login, through the pool's token
 *   manager (`ownToken`), which may refresh it, since claudish holds it;
 * - a row Claude Code holds, or whose holder is unknown: never claudish's store
 *   and never a refresh. Claude Code's item is read once, under a read grant
 *   (`itemLogin`), and its access token reads only the row that item's login is
 *   (account and organization, `findClaudeRow`); a row Claude Code holds in
 *   another item is not read. Any other row's usage is unavailable.
 *
 * One request per row, no retry: a 401 is "unavailable". All rows are read at
 * once under one deadline; a row still unanswered then is unavailable, and the
 * read does not wait for it. A reading is recorded (`record`) so `claudish usage
 * claude` shows the same numbers. No token is ever part of what this returns.
 */

import { type ClaudeAccountKey, findClaudeRow } from "../../auth/accounts/claude-identity.js";
import { type Holder, sameItemBinding } from "../../auth/accounts/claude-ownership.js";
import { type AccountRef, type UsageSnapshot, printable } from "../../auth/accounts/types.js";
import type { ItemBinding } from "../../auth/claude-code-facts.js";
import type { ClaudeProfile, ClaudeUsageRead } from "../../auth/claude-oauth.js";
import { log } from "../../logger.js";

/** The whole read waits at most this long. */
export const CLAUDE_USAGE_DEADLINE_MS = 3_000;

export type ClaudeRowUsage =
  | { kind: "read"; usage: UsageSnapshot }
  | { kind: "unavailable"; reason: string };

export interface ClaudeUsageRow {
  ref: AccountRef;
  record: { id: string; identity: ClaudeAccountKey & { orgName?: string; planName?: string } };
  holder?: Holder;
}

export interface ClaudeUsageSources {
  /** The rows to read. */
  rows: readonly ClaudeUsageRow[];
  /** Every configured row, to tell which one the item's login is; default `rows`. */
  identities?: readonly { id: string; identity: ClaudeAccountKey & { email?: string } }[];
  /** A row claudish holds: its access token, or null when claudish no longer holds it. */
  ownToken(ref: AccountRef): Promise<string | null>;
  /** Claude Code's item, read under a read grant: its login and access token, or null. */
  itemLogin(): Promise<{
    key: ClaudeAccountKey | null;
    accessToken: string;
    binding: ItemBinding;
  } | null>;
  fetchUsage(accessToken: string): Promise<ClaudeUsageRead>;
  /**
   * A row with no plan name or no organization name: one profile read with
   * the token that reads its usage (`fetchClaudeProfile`, a fixed URL, no
   * retry), beside the usage read and under the same deadline. Absent: none.
   */
  fetchProfile?(accessToken: string): Promise<ClaudeProfile>;
  /**
   * Saves a profile's fields onto row `id`, only while the profile is that
   * row's login; false when nothing was saved.
   */
  saveIdentity?(id: string, profile: ClaudeProfile): Promise<boolean> | boolean;
  /** A debug-log line; default the debug log. */
  debug?: (line: string) => void;
  record(ref: AccountRef, usage: UsageSnapshot): Promise<void>;
  deadlineMs?: number;
}

/**
 * Why a row has no reading, in the words `usage --verbose` prints. Each names
 * one cause, so a reader can tell them apart; none carries a token.
 */
export const USAGE_REASON = {
  itemUnreadable: "Claude Code's login could not be read.",
  itemEmpty: "Claude Code has no login saved.",
  otherConfigDir: "Claude Code uses this account in another configuration folder.",
  unknownAccount:
    "Claude Code is logged in to an account claudish doesn't know, and claudish has no login for this one.",
  otherAccount: (who: string) =>
    `Claude Code is logged in to ${who}, and claudish has no login for this one.`,
  noLongerClaudish: "claudish no longer has this account's login.",
  loginUnusable: "claudish couldn't use this account's login.",
} as const;

async function tokenFor(
  row: ClaudeUsageRow,
  src: ClaudeUsageSources,
  item: () => ReturnType<ClaudeUsageSources["itemLogin"]>
): Promise<{ token: string } | { unavailable: string }> {
  const holder = row.holder ?? { kind: "unknown", reason: "owner-absent" };
  if (holder.kind === "claudish") {
    try {
      const token = await src.ownToken(row.ref);
      return token ? { token } : { unavailable: USAGE_REASON.noLongerClaudish };
    } catch {
      return { unavailable: USAGE_REASON.loginUnusable };
    }
  }
  let login: Awaited<ReturnType<ClaudeUsageSources["itemLogin"]>>;
  try {
    login = await item();
  } catch {
    return { unavailable: USAGE_REASON.itemUnreadable };
  }
  if (!login) return { unavailable: USAGE_REASON.itemEmpty };
  if (holder.kind === "claude-code" && !sameItemBinding(holder.item, login.binding)) {
    return { unavailable: USAGE_REASON.otherConfigDir };
  }
  const identities = src.identities ?? src.rows.map((r) => r.record);
  const itemRow = findClaudeRow(identities, login.key);
  if (itemRow?.id === row.record.id) return { token: login.accessToken };
  const who = itemRow && "email" in itemRow.identity ? itemRow.identity.email : undefined;
  return {
    unavailable:
      typeof who === "string" && who !== ""
        ? USAGE_REASON.otherAccount(printable(who))
        : itemRow
          ? USAGE_REASON.otherAccount("another account")
          : USAGE_REASON.unknownAccount,
  };
}

async function readRow(
  row: ClaudeUsageRow,
  src: ClaudeUsageSources,
  item: () => ReturnType<ClaudeUsageSources["itemLogin"]>
): Promise<ClaudeRowUsage> {
  const got = await tokenFor(row, src, item);
  const identity = row.record.identity;
  const wantsProfile = src.fetchProfile !== undefined && (!identity.planName || !identity.orgName);
  if ("unavailable" in got) {
    if (wantsProfile) debugOf(src)(`[usage] ${row.record.id}: no profile read: ${got.unavailable}`);
    return { kind: "unavailable", reason: got.unavailable };
  }
  const repair = wantsProfile ? repairIdentity(row, src, got.token) : Promise.resolve();
  const [read] = await Promise.all([src.fetchUsage(got.token), repair]);
  if (!read.ok) return { kind: "unavailable", reason: read.reason };
  try {
    await src.record(row.ref, read.usage);
  } catch {
    // Not recorded: the reading is still shown.
  }
  return { kind: "read", usage: read.usage };
}

function debugOf(src: ClaudeUsageSources): (line: string) => void {
  return src.debug ?? ((line) => log(line));
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The profile read of a row missing a display field; any failure leaves the
 * row as it is, and each one is written to the debug log.
 */
async function repairIdentity(
  row: ClaudeUsageRow,
  src: ClaudeUsageSources,
  token: string
): Promise<void> {
  const debug = debugOf(src);
  const id = row.record.id;
  let profile: ClaudeProfile | undefined;
  try {
    profile = await src.fetchProfile?.(token);
  } catch (err) {
    debug(`[usage] ${id}: profile read failed: ${messageOf(err)}`);
    return;
  }
  if (!profile) return;
  const missing = [
    ...(profile.planName ? [] : ["no plan name"]),
    ...(profile.orgName ? [] : ["no organization name"]),
  ];
  if (missing.length > 0) debug(`[usage] ${id}: the profile has ${missing.join(", ")}`);
  try {
    const saved = await src.saveIdentity?.(id, profile);
    if (saved === false) {
      debug(
        `[usage] ${id}: profile fields not saved: the profile is another login, or nothing changed`
      );
    }
  } catch (err) {
    debug(`[usage] ${id}: profile fields not saved: ${messageOf(err)}`);
  }
}

export async function readClaudeUsages(
  src: ClaudeUsageSources
): Promise<Map<string, ClaudeRowUsage>> {
  const deadlineMs = src.deadlineMs ?? CLAUDE_USAGE_DEADLINE_MS;
  let itemRead: ReturnType<ClaudeUsageSources["itemLogin"]> | undefined;
  const item = () => {
    itemRead ??= src.itemLogin();
    return itemRead;
  };
  const results = new Map<string, ClaudeRowUsage>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, deadlineMs);
  });
  const reads = src.rows.map(async (row) => {
    const usage = await readRow(row, src, item).catch(
      (): ClaudeRowUsage => ({ kind: "unavailable", reason: USAGE_REASON.loginUnusable })
    );
    results.set(row.ref.id, usage);
  });
  await Promise.race([Promise.all(reads), deadline]);
  if (timer) clearTimeout(timer);
  for (const row of src.rows) {
    if (!results.has(row.ref.id)) {
      results.set(row.ref.id, {
        kind: "unavailable",
        reason: `No answer from Anthropic within ${Math.round(deadlineMs / 100) / 10} s.`,
      });
    }
  }
  return new Map(results);
}

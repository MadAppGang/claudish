/**
 * Who holds a Claude account: the only definition of it. Pure.
 *
 * Two programs can refresh one Claude login, and the vendor rotates the refresh
 * token on each refresh, so the second one to present it loses the login. claudish
 * therefore signs with its own copy of an account, and refreshes it, only when a
 * durable, readable record says claudish holds it. Every other answer, `unknown`
 * included, leaves the account to Claude Code.
 *
 * The record is `state.json` as it is on DISK. This process's unwritten marks are
 * no evidence: no other process can see them.
 */

import type { ItemBinding } from "../claude-code-facts.js";
import type { AccountRef } from "./types.js";

/** Who may refresh an account. Absent in `state.json` means nobody is known to. */
export type AccountOwner = "claudish" | "claude-code";

/** The ownership fields of one account in `state.json`. */
export interface OwnershipFields {
  owner?: AccountOwner;
  /** The item Claude Code holds the account in; present exactly with `claude-code`. */
  heldItem?: ItemBinding;
  /** Fingerprint of the access token last proven to belong to this account. */
  boundAccess?: string;
}

/**
 * A change of the account in Claude Code's item, recorded from just before the
 * item is written until both owners are committed. No token material.
 */
export interface HandoffJournal {
  version: 1;
  id: string;
  provider: "native-anthropic";
  from: string;
  to: string;
  /** The process that can write the item. */
  writer: { pid: number; started: string };
  target: ItemBinding;
  itemBefore: { refresh: string; access: string; otherKeys: Record<string, string> };
  toAfter: { refresh: string; access: string };
  /**
   * The Keychain item's creation date read under the locks. A write that
   * updates the item keeps it; one that created a new item does not. Absent on
   * the credentials-file backend.
   */
  itemCreated?: string;
  /**
   * Claude Code's config file, whose `oauthAccount` the switch replaces with
   * T's once the item reads back as T's. Recovery that finds the item holding
   * T's login writes it there too.
   */
  configFile?: string;
  /**
   * The generation of H's stored record that step 8 saved from the item. When
   * the switch completes, that record is H's current login: H's
   * `storedLoginVerified`. Absent in a journal an older claudish wrote.
   */
  fromGeneration?: number;
}

export interface OwnershipSnapshot {
  readable: boolean;
  /** Why not `readable`: the file could not be read, or could not be understood. */
  failure?: "unreadable" | "corrupt";
  accounts: Record<string, OwnershipFields>;
  handoff?: Pick<HandoffJournal, "from" | "to">;
}

export type Holder =
  | { kind: "claudish" }
  | { kind: "claude-code"; item: ItemBinding }
  | { kind: "unknown"; reason: "state-unreadable" | "handoff-open" | "owner-absent" };

export function claudeOwnership(snapshot: OwnershipSnapshot, ref: AccountRef): Holder {
  if (!snapshot.readable) return { kind: "unknown", reason: "state-unreadable" };
  if (snapshot.handoff?.from === ref.id || snapshot.handoff?.to === ref.id) {
    return { kind: "unknown", reason: "handoff-open" };
  }
  const fields = snapshot.accounts[ref.id];
  if (fields?.owner === "claudish") return { kind: "claudish" };
  if (fields?.owner === "claude-code" && fields.heldItem) {
    return { kind: "claude-code", item: fields.heldItem };
  }
  return { kind: "unknown", reason: "owner-absent" };
}

/** May claudish read, send or refresh its own copy of the account? */
export function mayUseStore(holder: Holder): boolean {
  return holder.kind === "claudish";
}

/** Two bindings name one item only when every field is equal. */
export function sameItemBinding(a: ItemBinding, b: ItemBinding): boolean {
  return (
    a.backend === b.backend &&
    a.service === b.service &&
    a.keychainAccount === b.keychainAccount &&
    a.configDir === b.configDir &&
    a.keychainFile === b.keychainFile
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const BACKENDS: ReadonlySet<unknown> = new Set<ItemBinding["backend"]>([
  "login-keychain",
  "keychain-file",
  "credentials-file",
]);

/** A stored binding, or undefined when a field is missing or has another type. */
export function parseItemBinding(raw: unknown): ItemBinding | undefined {
  if (!isRecord(raw) || !BACKENDS.has(raw.backend)) return undefined;
  const { service, keychainAccount, configDir, keychainFile } = raw;
  if (
    typeof service !== "string" ||
    typeof keychainAccount !== "string" ||
    typeof configDir !== "string" ||
    (keychainFile !== undefined && typeof keychainFile !== "string")
  ) {
    return undefined;
  }
  return {
    backend: raw.backend as ItemBinding["backend"],
    service,
    keychainAccount,
    configDir,
    ...(keychainFile === undefined ? {} : { keychainFile }),
  };
}

function parseFields(raw: Record<string, unknown>): OwnershipFields {
  const heldItem = parseItemBinding(raw.heldItem);
  return {
    ...(raw.owner === "claudish" || raw.owner === "claude-code" ? { owner: raw.owner } : {}),
    ...(heldItem ? { heldItem } : {}),
    ...(typeof raw.boundAccess === "string" ? { boundAccess: raw.boundAccess } : {}),
  };
}

/**
 * The snapshot of one parsed `state.json`. A journal that does not name its two
 * accounts could be about any of them, so it makes the whole file unreadable.
 */
export function ownershipOfDocument(raw: Record<string, unknown>): OwnershipSnapshot {
  const handoff = raw.handoff ?? undefined;
  const named =
    isRecord(handoff) && typeof handoff.from === "string" && typeof handoff.to === "string"
      ? { from: handoff.from, to: handoff.to }
      : undefined;
  if (handoff !== undefined && !named) {
    return { readable: false, failure: "corrupt", accounts: {} };
  }
  const providers = isRecord(raw.providers) ? raw.providers : {};
  const provider = providers["native-anthropic"];
  const rows = isRecord(provider) && isRecord(provider.accounts) ? provider.accounts : {};
  const accounts: Record<string, OwnershipFields> = {};
  for (const [id, row] of Object.entries(rows)) {
    if (isRecord(row)) accounts[id] = parseFields(row);
  }
  return { readable: true, accounts, ...(named ? { handoff: named } : {}) };
}

/**
 * What one provider's account management offers the dispatcher. A pooled
 * provider wraps its account management; a single-login provider is one row,
 * `default`, over its existing login.
 */

import type { AccountMaximum, AccountMaximumChange } from "../auth/accounts/types.js";
import type { TableRow } from "./views/account-table.js";

/** One account as the dispatcher and the selector see it. */
export interface AccountRow {
  id: string;
  label: string;
  email?: string;
  /** The organization's name (a Claude account). */
  orgName?: string;
  /** The plan as shown (`Claude Max`). */
  plan?: string;
  /** The row as the accounts table draws it (`views/account-table.ts`). */
  table: TableRow;
  /** What the user must do about the account, when anything: `Log in again: …`. */
  problem?: string;
  /** Set when `switch claude` cannot take this row, with the reason. */
  notSwitchable?: string;
  enabled?: boolean;
  /** The account's own maximum, percent per window (a Claude account). */
  maximum?: AccountMaximum;
}

/** An account named by generated id. */
export interface AccountRef {
  id: string;
}

export type SignInTarget = { ref: AccountRef } | { newLabel?: string };

/**
 * Runs a provider's own login program (`claude auth login`); resolves to its
 * exit code. Handed to `signIn` when the login was started from the selector,
 * so its progress shows in a dialog instead of on the terminal.
 */
export type LoginRunner = (
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv
) => Promise<number>;

export interface AccountBackend {
  /** Throws when the account list cannot be read; an empty list is never a failed read. */
  rows(): Promise<AccountRow[]>;
  /**
   * The rows the selector shows, when they need more than {@link rows} (a
   * usage read). Reached only once the selector is to open.
   */
  selectorRows?(): Promise<AccountRow[]>;
  /**
   * `firstLogin`: `login <provider>` naming no account, with no account
   * configured; a provider with a login of its own for that case runs it.
   */
  /**
   * The account a browser login signs in to decides which row it updates or
   * adds, so `login` and `add` naming no account sign in at once, with no list.
   */
  loginDecidesAccount?: true;
  signIn(
    target: SignInTarget,
    o: { fromHarness: boolean; firstLogin?: boolean; runLogin?: LoginRunner }
  ): Promise<string[]>;
  edit?(ref: AccountRef, change: { enable: true } | { rename: string }): Promise<string[]>;
  remove(
    ref: AccountRef | undefined,
    o: { yes: boolean; disable: boolean; deleteFile: boolean }
  ): Promise<string[]>;
  switchTo?(
    ref: AccountRef,
    o: { yes: boolean; ifExhausted?: string; item?: string }
  ): Promise<string[]>;
  resume?(): Promise<string[]>;
  setFollow?(value: "on" | "off"): Promise<string[]>;
  /** Set or clear one account's own maximum per window; the lines say what it is now. */
  setMaximum?(ref: AccountRef, change: AccountMaximumChange): Promise<string[]>;
  usage?(
    ref: AccountRef | undefined,
    o: {
      refresh: boolean;
      json: boolean;
      /** Every provider at once: local reads only, no vendor call. */
      overview?: boolean;
      /** Each row's details, the pool's settings, and a live quota read where one exists. */
      verbose?: boolean;
      forecastMs?: number;
    }
  ): Promise<string[] | object>;
  stats(
    ref: AccountRef | undefined,
    o: { json: boolean; sinceMs?: number }
  ): Promise<string[] | object>;
}

/**
 * What one provider's account management offers the dispatcher. A pooled
 * provider wraps its account management; a single-login provider is one row,
 * `default`, over its existing login.
 */

/** One account as the dispatcher and the selector see it. */
export interface AccountRow {
  id: string;
  label: string;
  email?: string;
  /** The organization's name (a Claude account). */
  orgName?: string;
  /** The plan as shown (`Claude Max 20x`). */
  plan?: string;
  /** Usage columns, already worded (`5h 41% ↻14:05  7d 12% ↻Fri 09:00`). */
  usage?: string;
  /** `held by Claude Code`, `holder unknown: handoff open`. */
  holder?: string;
  /** `exhausted until 19:40`, `needs login`, `disabled`, `state unreadable`. */
  blocker?: string;
  /** Set when `switch claude` cannot take this row, with the reason. */
  notSwitchable?: string;
  enabled?: boolean;
}

/** An account named by generated id. */
export interface AccountRef {
  id: string;
}

export type SignInTarget = { ref: AccountRef } | { newLabel?: string };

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
  signIn(
    target: SignInTarget,
    o: { fromHarness: boolean; firstLogin?: boolean }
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
  usage?(
    ref: AccountRef | undefined,
    o: {
      refresh: boolean;
      json: boolean;
      /** Every provider at once: local reads only, no vendor call and no detail lines. */
      overview?: boolean;
      forecastMs?: number;
    }
  ): Promise<string[] | object>;
  stats(
    ref: AccountRef | undefined,
    o: { json: boolean; sinceMs?: number }
  ): Promise<string[] | object>;
}

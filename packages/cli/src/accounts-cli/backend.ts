/**
 * What one provider's account management offers the dispatcher. A pooled
 * provider wraps its account management; a single-login provider is one row,
 * `default`, over its existing login.
 */

import type { AllowanceView } from "../allowance-panel/view.js";
import type { LoginEndsView } from "../auth/accounts/account-view.js";
import type { SwitchAlert } from "../auth/accounts/switch-alert.js";
import type { HistorySpan, SwitchHistory } from "../auth/accounts/switch-history.js";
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
  /** Set when the account's login ends soon or has ended. */
  loginEnds?: LoginEndsView;
  /** Set when `switch claude` cannot take this row, with the reason. */
  notSwitchable?: string;
  enabled?: boolean;
  /** The account's own switch-at, percent per window (a Claude account). */
  maximum?: AccountMaximum;
}

/** An account named by generated id. */
export interface AccountRef {
  id: string;
}

export type SignInTarget = { ref: AccountRef } | { newLabel?: string };

/** The account whose login a sign-in saved. Not a statement about which account is active. */
export interface SignedInAccount {
  id: string;
  label: string;
  email?: string;
  orgName?: string;
  /** The login added the account; false when it was already listed. */
  added: boolean;
  /** The vendor answered 401 to the login: it is saved, but it does not work. */
  rejected?: boolean;
}

/**
 * Runs a provider's own login program (`claude auth login`); resolves to its
 * exit code. Handed to `signIn` when the login was started from the selector,
 * so its progress shows in a dialog instead of on the terminal. `note` is a line
 * the user must see before signing in.
 */
export type LoginRunner = (
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  note?: string
) => Promise<number>;

/**
 * Automatic switching as the live view shows it: on, off, stopped by a switch
 * whose outcome is unknown, or not applicable with fewer than two accounts.
 */
export type LiveFollowState = "on" | "off" | "stopped" | "single";

// ---------------------------------------------------------------------------
// The auto-switch screen: what it draws and what it answers. The screen
// (`picker/AutoSwitchScreen.tsx`) imports these, so `accounts-cli/` never
// imports `picker/` statically.
// ---------------------------------------------------------------------------

/** One account of the screen: its id, and how a prompt names it. */
/** A request the screen waits on: what it asked, of whom, and how to read the answer. */
export interface PendingSwitch {
  id: string;
  /** The owner's session name. */
  owner: string;
  kind: ScreenSwitchKind;
  /** The account's name, for `use`. */
  name?: string;
  /**
   * Run by this session with the screen open: `outcome` settles with the action, and its
   * `notice` is the line the screen shows. Never polled and never timed out; the screen does not
   * answer a key until it settled.
   */
  local?: true;
  outcome(id: string): Promise<ScreenSwitchOutcome | null>;
}

export interface AutoSwitchAccount {
  id: string;
  label: string;
  /** The row's own label, its identity email, organization and plan: the selected account's detail line. */
  alias?: string;
  email?: string;
  orgName?: string;
  plan?: string;
  /** Its login was rejected, has ended or ends soon: `l` logs in to it. */
  needsLogin?: true;
}

/** One refreshed screen. */
export interface AutoSwitchFrame {
  /** The panel's view; null when none is built yet or the report failed. */
  view: AllowanceView | null;
  /** The accounts in the panel's order (the view's), or the pool's order without a view. */
  accounts: AutoSwitchAccount[];
  follow: LiveFollowState;
  /** What automatic switching did in this refresh; shown until the next key. */
  event?: string;
  /** Switching does not work and sessions will stop for it: the red banner, until it is over. */
  alert?: SwitchAlert;
  /** Why the panel could not be drawn. */
  panelFailure?: string;
  /** How many accounts need a login, when any: with more than one, `g` logs in to all of them. */
  loginsNeeded?: number;
  /** Built from the stored readings while the usage reads run; the full refresh follows at once. */
  early?: true;
  /**
   * A switch happened since the last refresh: this frame is drawn from the new account, and the
   * next refresh, asked for at once, brings a fresh forecast.
   */
  forecastWanted?: true;
  /** When the forecast drawn was built, epoch ms; absent with no view. */
  forecastAt?: number;
}

export type AutoSwitchFrameResult =
  | { kind: "frame"; frame: AutoSwitchFrame }
  | { kind: "failed"; reason: string };

/** A switch-at for both windows, whole percents; `null` clears the window. */
export type SwitchAtAnswer = Required<AccountMaximumChange>;

export type AutoSwitchChoice =
  /** `esc`: back to the selector, the setting unchanged. */
  | { kind: "back" }
  /** `f` while automatic switching is on: turned off; the screen stays open. */
  | { kind: "stop" }
  /** `f` while it is off: turned on, the screen stays open. */
  | { kind: "start" }
  /** `⏎`: switch Claude Code's login to the selected account now; the screen stays open. */
  | { kind: "use"; id: string }
  /** `a`, offered when a login decides the account: log in to an account; the screen opens again. */
  | { kind: "add" }
  /** `l`, offered while the selected account needs a login: log in to it; the screen opens again. */
  | { kind: "login"; id: string }
  /** `g`, offered while several accounts need one: log in to each in turn; the screen opens again. */
  | { kind: "login-all" }
  /** `t` answered: the switch-at for all accounts. */
  | { kind: "switch-at"; scope: "all"; change: SwitchAtAnswer }
  /** `s` answered: the selected account's own switch-at. */
  | { kind: "switch-at"; scope: "account"; id: string; change: SwitchAtAnswer }
  /**
   * `[` / `]`: the selected account moved up or down the priority order, pinned (`focus` keeps the
   * cursor on it); `r` while pinned: back to the measured order (`order` null).
   */
  | { kind: "priority"; order: string[] | null; focus?: string }
  /** Ctrl+C: leave the command. */
  | { kind: "cancel" };

/**
 * The auto-switch screen's panel for one refresh: the allowance view of the
 * pool's report, with each view account's id in the view's order, or why the
 * report could not be built.
 */
export type LivePanel =
  | {
      kind: "view";
      view: AllowanceView;
      ids: string[];
      /** When the report drawn was built (the latest forecast's time when it was read), epoch ms. */
      computedAt: number;
    }
  | { kind: "failed"; reason: string };

/** One refresh of the live view: the rows, or why they could not be read. */
export type LiveRefresh =
  | {
      kind: "rows";
      rows: AccountRow[];
      follow: LiveFollowState;
      /** The account an automatic switch would move to; its row's status is `next`. */
      nextId?: string;
      /** What automatic switching did in this refresh, one line each. */
      events: string[];
      /** Switching does not work and sessions will stop for it. */
      alert?: SwitchAlert;
      /** Present when the refresh was asked for the panel. */
      panel?: LivePanel;
      /**
       * An early answer, built from the stored readings while the usage reads run: drawn at once,
       * never acted on, replaced by the full refresh (ask again to get it).
       */
      early?: true;
      /** A switch happened since the last refresh: ask again at once for a fresh forecast. */
      forecastWanted?: true;
    }
  | { kind: "failed"; reason: string };

/**
 * The live switch view's source: each refresh reads the usage again, takes the
 * automatic switch when it is due, and returns the rows. One object lives for
 * one selector session, across the actions chosen in it.
 */
export interface LiveAccounts {
  /** How often the view refreshes, in milliseconds. */
  readonly intervalMs: number;
  /**
   * Never rejects; a refresh asked for while one runs gets that one's result.
   * `panel`: also build the auto-switch screen's panel.
   */
  refresh(o?: { panel?: boolean }): Promise<LiveRefresh>;
  /**
   * The next panel built (the refresh in flight's, when it has not built its panel yet) is a
   * fresh forecast, not the latest one stored.
   */
  freshForecast?(): void;
  /** True when a switch committed since the last refresh read (a cheap read, for polling). */
  switchSeen?(): Promise<boolean>;
  /** The switch history of the last `days` days, from the usage store; null without one. */
  history?(days: HistorySpan): Promise<SwitchHistory | null>;
  /** Resolves once the refresh in flight, if any, has ended. */
  settle(): Promise<void>;
  /** True while an automatic switch runs. */
  switching(): boolean;
  /**
   * The step the refresh in flight is at, in words, for a screen that waits on it
   * (`Reading usage · 3 of 8 accounts`, `Building the forecast`); null when it is not known.
   */
  progress?(): string | null;
  /** Automatic switching now, read without a refresh. */
  followState?(): Promise<LiveFollowState>;
  /** Lines of automatic switches since the last call, oldest first; empties the list. */
  drain(): string[];
  /**
   * A change the screen runs while it stays open (a switch by hand, automatic switching on or
   * off): no automatic switch starts until `work` settled.
   */
  acting?(work: Promise<unknown>): void;
  /**
   * The one switcher (`auth/accounts/switcher.ts`) as the auto-switch screen uses it: the screen
   * claims it while open and stops it when it closes; while another session owns it, a manual
   * switch or automatic switching on or off is asked of that session instead of run here.
   */
  switcher?: ScreenSwitcher;
}

/** A switch the screen asks for: a manual switch to an account, or automatic switching on or off. */
export type ScreenSwitchKind = "use" | "follow-on" | "follow-off";

/** What became of asking: run it here (no other owner, or this process owns), or queued for the owner. */
export type ScreenSwitchAsk = { kind: "run-here" } | { kind: "queued"; id: string; owner: string };

/** What the owner did with a queued request; null while it waits. */
export type ScreenSwitchOutcome = {
  outcome: "done" | "refused" | "skipped" | "unknown" | "expired";
  reason?: string;
  /** The line to show as it is, for an action run here (`PendingSwitch.local`). */
  notice?: string;
};

export interface ScreenSwitcher {
  /**
   * Take the switching when no live session holds it; whether this process owns it. With
   * `requests: false` it is held but no other session's request runs, from when this resolves
   * until the next claim: they stay queued.
   */
  claim(o?: { requests?: boolean }): Promise<boolean>;
  /** Release it when held and stop serving requests; a later claim may take it again. */
  stop(): Promise<void>;
  request(kind: ScreenSwitchKind, accountId?: string): Promise<ScreenSwitchAsk>;
  outcome(id: string): Promise<ScreenSwitchOutcome | null>;
}

export interface AccountBackend {
  /** Throws when the account list cannot be read; an empty list is never a failed read. */
  rows(): Promise<AccountRow[]>;
  /**
   * The rows the selector shows, when they need more than {@link rows} (a
   * usage read). Reached only once the selector is to open.
   */
  selectorRows?(): Promise<AccountRow[]>;
  /**
   * Adopts the login another program put into the harness's own login, so the rows read next
   * name the account it holds now. Run before the selector or the auto-switch screen draws its
   * first frame. Never throws.
   */
  adoptLogin?(): Promise<void>;
  /**
   * True when a switch to an account may ask a question in the terminal (a notice not accepted
   * yet), so it cannot run behind an open screen. Absent: it never asks.
   */
  switchAsks?(): Promise<boolean>;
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
    o: {
      fromHarness: boolean;
      firstLogin?: boolean;
      runLogin?: LoginRunner;
      /** A line shown before the browser opens, such as which account to sign in to. */
      note?: string;
      /** Called once the login is saved, with the account the browser signed in to (Claude). */
      onAccount?: (account: SignedInAccount) => void;
    }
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
  /** Set or clear one account's own switch-at per window; the lines say what it is now. */
  setMaximum?(ref: AccountRef, change: AccountMaximumChange): Promise<string[]>;
  /** Set or clear the switch-at for all accounts per window; the lines say what it is now. */
  setSwitchAt?(change: AccountMaximumChange): Promise<string[]>;
  /** Pin the priority order (account ids, highest first), or go back to the measured one (null); the lines say so. */
  setPriority?(order: string[] | null): Promise<string[]>;
  /**
   * While automatic switching is on: tell Claude Code not to ask about any move between the pool's
   * accounts (its `approvedAccountMoves`); never throws, and a refusal is one debug line.
   */
  syncAccountMoves?(): Promise<void>;
  /** The live switch view's source; reached only once the selector is to open. */
  live?(): LiveAccounts;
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

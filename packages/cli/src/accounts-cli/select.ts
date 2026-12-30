/**
 * The selector the dispatcher opens when a command names no provider or no
 * account and both stdin and stdout are terminals (`selector-gate.ts`).
 *
 * The rows are built here, pure. The renderer is reached only through a
 * dynamic import of `picker/account-picker-run.js`, so OpenTUI stays out of
 * every path that does not open the selector.
 */

import type { HistoryView } from "../allowance-panel/history.js";
import type { AllowanceView } from "../allowance-panel/view.js";
import type { SwitchAlert } from "../auth/accounts/switch-alert.js";
import type { HistorySpan } from "../auth/accounts/switch-history.js";
import type {
  AccountRow,
  AutoSwitchAccount,
  AutoSwitchChoice,
  AutoSwitchFrameResult,
  LiveAccounts,
  LiveFollowState,
  LoginRunner,
  PendingSwitch,
} from "./backend.js";
import type { AccountVerb, ProviderAccounts } from "./capabilities.js";
import type { AccountChoice, SelectorExtras } from "./dispatch.js";
import { needsLogin, rowsToLogIn } from "./login-renewal.js";
import {
  type CellStyle,
  LOG_IN_AGAIN,
  type TableSegment,
  accountTable,
} from "./views/account-table.js";
import { historyViewOf } from "./views/history-view.js";

/** One cell of a row; a dim cell is shown in the subtle colour. */
export type SelectorCell = string | { text: string; dim: true };

/** A run of an aligned row's text; the same shape `picker/AccountPicker.tsx` renders. */
export interface SelectorSegment {
  text: string;
  dim: boolean;
  /**
   * A status the user must act on (`warn`), or the active account (`ok`); a
   * week's reset drawn as a badge (`badge-ok`, `badge-warn`).
   */
  tone?: SelectorTone;
  /** The table column the run belongs to, so a narrow dialog shortens the right one. */
  column?: string;
}

type SelectorTone = "warn" | "ok" | "badge-ok" | "badge-warn";

/** The table styles a selector run keeps as its tone. */
const TONES: ReadonlySet<CellStyle> = new Set<SelectorTone>([
  "warn",
  "ok",
  "badge-ok",
  "badge-warn",
]);

/** One selector row; the same shape `picker/AccountPicker.tsx` renders. */
export interface SelectorRow {
  id: string;
  label: string;
  columns: readonly SelectorCell[];
  /** The row already aligned with the others (the accounts table). */
  segments?: readonly SelectorSegment[];
  disabledReason?: string;
  detail?: string;
  /** How the removal question names the account; the label when absent. */
  name?: string;
}

/** Why `verb` cannot take `row`, or undefined when it can. */
function refusalFor(verb: AccountVerb, row: AccountRow): string | undefined {
  if (verb !== "switch") return undefined;
  if (row.notSwitchable) return row.notSwitchable;
  if (!row.enabled) return "disabled";
  return undefined;
}

function selectorSegments(segments: readonly TableSegment[]): SelectorSegment[] {
  return segments.map((s) => ({
    text: s.text,
    dim: s.style === "dim",
    ...(TONES.has(s.style) ? { tone: s.style as SelectorTone } : {}),
    ...(s.column ? { column: s.column } : {}),
  }));
}

/**
 * The accounts as the same table `claudish usage` prints (`account-table.ts`):
 * the header once, then one row per account. The email leads, so a narrow
 * terminal cuts a row from its end and the email is the last to go. A row the
 * verb cannot take says why; what the user must do about the focused row
 * (`Log in again: …`) shows under the list.
 */
export function accountPickerFor(
  verb: AccountVerb,
  rows: readonly AccountRow[]
): { header: SelectorSegment[]; rows: SelectorRow[] } {
  const [header = [], ...lines] = accountTable(rows.map((row) => row.table));
  return {
    header: selectorSegments(header),
    rows: rows.map((row, i) => {
      const reason = refusalFor(verb, row);
      return {
        id: row.id,
        label: row.label,
        columns: [],
        segments: selectorSegments(lines[i] ?? []),
        ...(reason === undefined ? {} : { disabledReason: reason }),
        ...(row.problem ? { detail: row.problem } : {}),
        ...(row.email ? { name: row.email } : {}),
      };
    }),
  };
}

/** The rows of {@link accountPickerFor}, without the header. */
export function pickerRowsFor(verb: AccountVerb, rows: readonly AccountRow[]): SelectorRow[] {
  return accountPickerFor(verb, rows).rows;
}

export function providerRowsFor(entries: readonly ProviderAccounts[]): SelectorRow[] {
  return entries.map((entry) => ({
    id: entry.key,
    label: entry.key,
    columns: [entry.key, entry.displayName],
  }));
}

/** Offers `New account…` for the verbs that can create one. */
function offersNew(verb: AccountVerb): boolean {
  return verb === "login" || verb === "add";
}

/** One refreshed screen of the live view, the shape `picker/live-refresh.ts` takes. */
export type LiveSelectorFrame =
  | {
      kind: "frame";
      frame: {
        header: SelectorSegment[];
        rows: SelectorRow[];
        follow: LiveFollowState;
        event?: string;
        alert?: SwitchAlert;
      };
    }
  | { kind: "failed"; reason: string };

/**
 * The selector's live source over the backend's: each refresh drawn as the
 * accounts table, the last line of what automatic switching did as the frame's
 * event. `onRows` receives each refresh's rows, so a choice is resolved
 * against the rows on screen.
 */
export function liveSourceFor(
  verb: AccountVerb,
  live: LiveAccounts,
  onRows: (rows: AccountRow[]) => void = () => {}
): {
  intervalMs: number;
  refresh(): Promise<LiveSelectorFrame>;
  settle(): Promise<void>;
  switching(): boolean;
} {
  return {
    intervalMs: live.intervalMs,
    refresh: async () => {
      const refreshed = await live.refresh();
      if (refreshed.kind === "failed") return refreshed;
      onRows(refreshed.rows);
      const table = accountPickerFor(verb, refreshed.rows);
      const event = refreshed.events[refreshed.events.length - 1];
      return {
        kind: "frame",
        frame: {
          header: table.header,
          rows: table.rows,
          follow: refreshed.follow,
          ...(event === undefined ? {} : { event }),
          ...(refreshed.alert ? { alert: refreshed.alert } : {}),
        },
      };
    },
    settle: () => live.settle(),
    switching: () => live.switching(),
  };
}

export async function selectAccount(
  input: {
    verb: AccountVerb;
    entry: ProviderAccounts;
    rows: AccountRow[];
  } & SelectorExtras
): Promise<AccountChoice> {
  const { runAccountPicker } = await import("../picker/account-picker-run.js");
  const { ACCOUNT_LABEL_PATTERN } = await import("../auth/accounts/account-label.js");
  // The rows of the latest frame; a choice names a row of what is on screen.
  let latest: readonly AccountRow[] = input.rows;
  const live = input.live
    ? liveSourceFor(input.verb, input.live, (rows) => {
        latest = rows;
      })
    : undefined;
  const follow = input.live?.followState
    ? await input.live.followState().catch(() => undefined)
    : undefined;
  const table = accountPickerFor(input.verb, input.rows);
  const choice = await runAccountPicker({
    title: `${input.verb} ${input.entry.key}`,
    header: table.header,
    rows: table.rows,
    ...(input.notice === undefined ? {} : { notice: input.notice }),
    ...(input.noticeFailed ? { noticeFailed: true } : {}),
    ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
    ...(input.add ? { add: true } : {}),
    ...(input.remove ? { remove: true } : {}),
    ...(input.reorder ? { reorder: true } : {}),
    ...(live ? { live } : {}),
    ...(follow ? { follow } : {}),
    ...(offersNew(input.verb)
      ? {
          newAccount: {
            validate: (label: string) =>
              ACCOUNT_LABEL_PATTERN.test(label)
                ? null
                : "a name starts with a letter or digit; up to 64 of letters, digits, @+. -",
          },
        }
      : {}),
  });
  if (choice.kind === "cancel") return choice;
  if (
    choice.kind === "new" ||
    choice.kind === "add" ||
    choice.kind === "auto" ||
    choice.kind === "priority"
  )
    return choice;
  const byId = (r: AccountRow) => r.id === choice.id;
  const row =
    latest.find(byId) ??
    input.rows.find(byId) ??
    (input.reread ? (await input.reread().catch((): AccountRow[] => [])).find(byId) : undefined);
  if (!row) return { kind: "cancel" };
  return choice.kind === "remove" ? { kind: "remove", row } : { kind: "row", row };
}

/** An account as the auto-switch screen's prompts name it: the table's account name. */
/**
 * The panel's view with each account's login as its row has it: `log in again`, or when it ends
 * while that is near. The view's accounts are in the order of `ids`.
 */
function withLogins(
  view: AllowanceView,
  ids: readonly string[],
  rows: ReadonlyMap<string, AccountRow>
): AllowanceView {
  return {
    ...view,
    accounts: view.accounts.map((a, i) => {
      const { relogin: _relogin, loginEndsAt: _loginEndsAt, ...rest } = a;
      const id = ids[i];
      const row = id === undefined ? undefined : rows.get(id);
      if (row?.table.status === LOG_IN_AGAIN) return { ...rest, relogin: true };
      return row?.loginEnds ? { ...rest, loginEndsAt: row.loginEnds.at } : rest;
    }),
  };
}

function screenAccountOf(row: AccountRow): AutoSwitchAccount {
  return {
    id: row.id,
    label: row.table.account,
    alias: row.label,
    ...(row.email ? { email: row.email } : {}),
    ...(row.orgName ? { orgName: row.orgName } : {}),
    ...(row.plan ? { plan: row.plan } : {}),
    ...(needsLogin(row) ? { needsLogin: true as const } : {}),
  };
}

/**
 * The auto-switch screen's live source over the backend's: each refresh asks
 * for the panel too, and its accounts are the view's, in the view's order,
 * named as the rows name them. A refresh that carries no panel (one asked for
 * by the selector, still in flight), or a failed one, keeps the last view drawn;
 * a failed one also says why (`panelFailure`).
 */
export function autoSwitchSourceFor(live: LiveAccounts): {
  intervalMs: number;
  refresh(): Promise<AutoSwitchFrameResult>;
  settle(): Promise<void>;
  switching(): boolean;
  progress(): string | null;
  freshForecast(): void;
  switchSeen(): Promise<boolean>;
  history(days: HistorySpan): Promise<HistoryView | null>;
} {
  let lastView: AllowanceView | null = null;
  let lastIds: string[] | null = null;
  let lastAt: number | null = null;
  return {
    intervalMs: live.intervalMs,
    refresh: async () => {
      const refreshed = await live.refresh({ panel: true });
      if (refreshed.kind === "failed") return refreshed;
      const panel = refreshed.panel;
      // A failed panel keeps the last forecast drawn; the frame says why it was not redrawn.
      if (panel?.kind === "view") {
        lastView = panel.view;
        lastIds = panel.ids;
        lastAt = panel.computedAt;
      }
      const byId = new Map(refreshed.rows.map((row) => [row.id, row]));
      const accounts: AutoSwitchAccount[] = lastIds
        ? lastIds.map((id) => {
            const row = byId.get(id);
            return row ? screenAccountOf(row) : { id, label: id };
          })
        : refreshed.rows.map(screenAccountOf);
      const event = refreshed.events[refreshed.events.length - 1];
      const loginsNeeded = rowsToLogIn(refreshed.rows).length;
      return {
        kind: "frame",
        frame: {
          view: lastView && lastIds ? withLogins(lastView, lastIds, byId) : lastView,
          accounts,
          follow: refreshed.follow,
          ...(event === undefined ? {} : { event }),
          ...(refreshed.alert ? { alert: refreshed.alert } : {}),
          ...(panel?.kind === "failed" ? { panelFailure: panel.reason } : {}),
          ...(loginsNeeded > 0 ? { loginsNeeded } : {}),
          ...(refreshed.early ? { early: true as const } : {}),
          ...(refreshed.forecastWanted ? { forecastWanted: true as const } : {}),
          ...(lastView && lastAt !== null ? { forecastAt: lastAt } : {}),
        },
      };
    },
    settle: () => live.settle(),
    switching: () => live.switching(),
    progress: () => live.progress?.() ?? null,
    freshForecast: () => live.freshForecast?.(),
    switchSeen: () => (live.switchSeen ? live.switchSeen() : Promise.resolve(false)),
    // The history on the panel's numbering: none before the first view, or without a store.
    history: async (days) => {
      if (!live.history || !lastView || !lastIds) return null;
      const history = await live.history(days).catch(() => null);
      return history ? historyViewOf(history, lastView, lastIds) : null;
    },
  };
}

/**
 * The auto-switch screen's title: `autoswitch <provider>`, the command that opens it. Never the
 * selector's `switch <provider>`, so its loading frame does not read as the selector.
 */
export function autoSwitchTitle(provider: string): string {
  return `autoswitch ${provider}`;
}

/** Opens the auto-switch screen over `live`; reached only with a terminal on both sides. */
export async function openAutoSwitch(input: {
  entry: ProviderAccounts;
  rows: readonly AccountRow[];
  live: LiveAccounts;
  notice?: string;
  noticeFailed?: boolean;
  focusId?: string;
  pending?: PendingSwitch;
  add?: boolean;
  fresh?: boolean;
}): Promise<AutoSwitchChoice> {
  const { runAutoSwitchScreen } = await import("../picker/account-picker-run.js");
  const follow = input.live.followState
    ? await input.live.followState().catch(() => undefined)
    : undefined;
  const props = {
    title: autoSwitchTitle(input.entry.key),
    live: autoSwitchSourceFor(input.live),
    accounts: input.rows.map(screenAccountOf),
    ...(follow ? { follow } : {}),
    ...(input.notice === undefined ? {} : { notice: input.notice }),
    ...(input.noticeFailed ? { noticeFailed: true } : {}),
    ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
    ...(input.pending === undefined ? {} : { pending: input.pending }),
    ...(input.add === true ? { add: true } : {}),
    loginsNeeded: rowsToLogIn(input.rows).length,
  };
  return runAutoSwitchScreen(props, { fresh: input.fresh === true });
}

export async function selectProvider(
  verb: AccountVerb,
  entries: ProviderAccounts[]
): Promise<ProviderAccounts | null> {
  const { runAccountPicker } = await import("../picker/account-picker-run.js");
  const choice = await runAccountPicker({
    title: `${verb}: which provider?`,
    rows: providerRowsFor(entries),
  });
  if (choice.kind !== "row") return null;
  return entries.find((entry) => entry.key === choice.id) ?? null;
}

/**
 * The runner for a login started from a selector: the provider's own login
 * program under the login dialog titled `title`, the renderer reached through
 * a dynamic import as the selector's is.
 */
export function loginRunner(title: string): LoginRunner {
  return async (...call) => {
    const { runLoginDialog } = await import("../picker/login-dialog-run.js");
    return runLoginDialog(title, ...call);
  };
}

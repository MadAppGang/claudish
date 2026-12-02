/**
 * The selector the dispatcher opens when a command names no provider or no
 * account and both stdin and stdout are terminals (`selector-gate.ts`).
 *
 * The rows are built here, pure. The renderer is reached only through a
 * dynamic import of `picker/account-picker-run.js`, so OpenTUI stays out of
 * every path that does not open the selector.
 */

import type { AccountMaximum } from "../auth/accounts/types.js";
import type { AccountRow, LoginRunner } from "./backend.js";
import type { AccountVerb, ProviderAccounts } from "./capabilities.js";
import type { AccountChoice, SelectorExtras } from "./dispatch.js";
import { type TableSegment, accountTable } from "./views/account-table.js";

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
  tone?: "warn" | "ok" | "badge-ok" | "badge-warn";
  /** The table column the run belongs to, so a narrow dialog shortens the right one. */
  column?: string;
}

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
  /** The account's own maximum, percent per window; what the `maximum` form starts from. */
  maximum?: AccountMaximum;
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
    ...(s.style === "warn" || s.style === "ok" || s.style === "badge-ok" || s.style === "badge-warn"
      ? { tone: s.style }
      : {}),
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
        ...(row.maximum ? { maximum: row.maximum } : {}),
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

export async function selectAccount(
  input: {
    verb: AccountVerb;
    entry: ProviderAccounts;
    rows: AccountRow[];
  } & SelectorExtras
): Promise<AccountChoice> {
  const { runAccountPicker } = await import("../picker/account-picker-run.js");
  const { ACCOUNT_LABEL_PATTERN } = await import("../auth/accounts/account-label.js");
  const table = accountPickerFor(input.verb, input.rows);
  const choice = await runAccountPicker({
    title: `${input.verb} ${input.entry.key}`,
    header: table.header,
    rows: table.rows,
    ...(input.notice === undefined ? {} : { notice: input.notice }),
    ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
    ...(input.add ? { add: true } : {}),
    ...(input.remove ? { remove: true } : {}),
    ...(input.maximum ? { maximum: true } : {}),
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
  if (choice.kind === "new" || choice.kind === "add") return choice;
  const row = input.rows.find((r) => r.id === choice.id);
  if (!row) return { kind: "cancel" };
  if (choice.kind === "maximum") return { kind: "maximum", row, maximum: choice.maximum };
  return choice.kind === "remove" ? { kind: "remove", row } : { kind: "row", row };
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
  return async (binary, args, env) => {
    const { runLoginDialog } = await import("../picker/login-dialog-run.js");
    return runLoginDialog(title, binary, args, env);
  };
}

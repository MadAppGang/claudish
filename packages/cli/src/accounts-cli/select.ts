/**
 * The selector the dispatcher opens when a command names no provider or no
 * account and both stdin and stdout are terminals (`selector-gate.ts`).
 *
 * The rows are built here, pure. The renderer is reached only through a
 * dynamic import of `picker/account-picker-run.js`, so OpenTUI stays out of
 * every path that does not open the selector.
 */

import type { AccountRow } from "./backend.js";
import type { AccountVerb, ProviderAccounts } from "./capabilities.js";
import type { AccountChoice } from "./dispatch.js";

/** One selector row; the same shape `picker/AccountPicker.tsx` renders. */
export interface SelectorRow {
  id: string;
  label: string;
  columns: readonly string[];
  disabledReason?: string;
  detail?: string;
}

/** Why `verb` cannot take `row`, or undefined when it can. */
function refusalFor(verb: AccountVerb, row: AccountRow): string | undefined {
  if (verb !== "switch") return undefined;
  if (row.notSwitchable) return row.notSwitchable;
  if (!row.enabled) return "disabled";
  return undefined;
}

export function pickerRowsFor(verb: AccountVerb, rows: readonly AccountRow[]): SelectorRow[] {
  return rows.map((row) => {
    const reason = refusalFor(verb, row);
    return {
      id: row.id,
      label: row.label,
      columns: [row.label, row.plan ?? "", row.usage ?? "", row.blocker ?? row.holder ?? ""],
      ...(reason === undefined ? {} : { disabledReason: reason }),
      ...(row.email ? { detail: row.email } : {}),
    };
  });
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

export async function selectAccount(input: {
  verb: AccountVerb;
  entry: ProviderAccounts;
  rows: AccountRow[];
}): Promise<AccountChoice> {
  const { runAccountPicker } = await import("../picker/account-picker-run.js");
  const { ACCOUNT_LABEL_PATTERN } = await import("../auth/accounts/account-label.js");
  const choice = await runAccountPicker({
    title: `${input.verb} ${input.entry.key}`,
    rows: pickerRowsFor(input.verb, input.rows),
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
  if (choice.kind === "new") return choice;
  const row = input.rows.find((r) => r.id === choice.id);
  return row ? { kind: "row", row } : { kind: "cancel" };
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

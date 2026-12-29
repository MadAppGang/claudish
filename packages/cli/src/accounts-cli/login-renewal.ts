/**
 * Renews the logins that end soon, one browser sign-in after another.
 *
 * Only a browser sign-in starts a login's next term, and each one makes its
 * account the active one. So the active account is renewed last, and when its
 * own login does not end, claudish switches back to it at the end.
 */

import { LOGIN_ENDS_SOON_MS, formatResetsIn } from "../auth/accounts/account-view.js";
import type { AccountBackend, AccountRow, LoginRunner } from "./backend.js";
import { AccountCancelled, AccountCommandError } from "./errors.js";

const isActive = (row: AccountRow) => row.table.status === "active";
const nameOf = (row: AccountRow) => row.email ?? row.label;

/** The enabled rows whose login ends soon: the first to end first, the active one last. */
export function endingRows(rows: readonly AccountRow[]): AccountRow[] {
  return rows
    .filter((row) => row.enabled !== false && row.loginEnds !== undefined)
    .sort(
      (a, b) =>
        Number(isActive(a)) - Number(isActive(b)) || (a.loginEnds?.at ?? 0) - (b.loginEnds?.at ?? 0)
    );
}

/** The auto-switch screen's line while logins end soon; undefined when none does. */
export function loginsEndingNotice(rows: readonly AccountRow[], now: number): string | undefined {
  const ends = endingRows(rows).map((row) => row.loginEnds?.at ?? 0);
  if (ends.length === 0) return undefined;
  const first = Math.min(...ends);
  const ended = first <= now;
  const left = formatResetsIn(first, now);
  const what =
    ends.length === 1
      ? `1 login ${ended ? "has ended" : `ends in ${left}`}`
      : `${ends.length} logins end soon, the first ${ended ? "has ended" : `in ${left}`}`;
  return `${what}. Press l to log in again.`;
}

/**
 * Signs in to each ending account in turn, naming it before the browser opens.
 * The rows are read again before each one: a browser signed in to another
 * account renews that one, which is then skipped. A cancel or a failure stops
 * the run and keeps the logins renewed before it.
 */
export async function renewEndingLogins(
  backend: AccountBackend,
  o: { fromHarness: false; runLogin?: LoginRunner }
): Promise<string[]> {
  const before = await backend.rows();
  const ending = endingRows(before);
  if (ending.length === 0) {
    return [`No login ends within ${LOGIN_ENDS_SOON_MS / 86_400_000} days.`];
  }
  const active = before.find(isActive);
  const lines: string[] = [];
  let signedIn = false;
  let stopped: unknown;

  const stillEnds = async (id: string) =>
    endingRows(await backend.rows()).some((row) => row.id === id);
  for (const [i, row] of ending.entries()) {
    if (signedIn && !(await stillEnds(row.id))) continue;
    try {
      const note = `Login ${i + 1} of ${ending.length}: in the browser, sign in as ${nameOf(row)}.`;
      lines.push(...(await backend.signIn({ ref: { id: row.id } }, { ...o, note })));
      signedIn = true;
    } catch (err) {
      stopped = err;
      break;
    }
    if (await stillEnds(row.id)) {
      lines.push(`${nameOf(row)} was not renewed: the browser signed in to another account.`);
    }
  }

  // Nothing was signed in to, or the outcome is unknown: no switch on top of it.
  const unknown = stopped instanceof AccountCommandError && stopped.exitCode === 3;
  if (stopped !== undefined && (!signedIn || unknown)) throw withLines(stopped, lines);

  const after = await backend.rows();
  if (active && backend.switchTo && after.find(isActive)?.id !== active.id) {
    try {
      lines.push(...(await backend.switchTo({ id: active.id }, { yes: true })));
    } catch (err) {
      throw withLines(err, lines);
    }
  }
  if (stopped !== undefined && !(stopped instanceof AccountCancelled)) {
    throw withLines(stopped, lines);
  }
  const left = new Set(endingRows(after).map((row) => row.id));
  const renewed = ending.filter((row) => !left.has(row.id)).length;
  const count = `Renewed ${renewed} of ${ending.length} logins.`;
  lines.push(stopped === undefined ? count : `Stopped. ${count}`);
  return lines;
}

/** `err` with the lines printed before it; a cancel stays a cancel. */
function withLines(err: unknown, lines: readonly string[]): unknown {
  if (err instanceof AccountCancelled || lines.length === 0) return err;
  const exitCode = err instanceof AccountCommandError ? err.exitCode : 1;
  const own = err instanceof AccountCommandError ? err.stdout : [];
  const message = err instanceof Error ? err.message : String(err);
  return new AccountCommandError(exitCode, message, [...lines, ...own]);
}

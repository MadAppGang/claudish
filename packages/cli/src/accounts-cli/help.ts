/**
 * The help text of the account verbs.
 */

import type { AccountVerb } from "./capabilities.js";

const SYNOPSIS: Record<AccountVerb, string> = {
  login:
    "claudish login  [<provider>] [<account>] [--id <id>] [--enable | --rename <new>] [--from-claude-code]",
  add: "claudish add    [<provider>] [<account>] [--id <id>] [--enable | --rename <new>] [--from-claude-code]",
  remove:
    "claudish remove [<provider>] [<account>] [--id <id>] [--yes] [--disable | --delete-file]",
  switch:
    "claudish switch [<provider>] [<account>] [--id <id>] [--yes] | --resume | --follow on|off",
  usage:
    "claudish usage  [<provider>] [<account>] [--json] [--refresh] [--forecast [--horizon <h|d>]]",
  stats: "claudish stats  [<provider>] [<account>] [--json] [--since <h|d>]",
};

export const ACCOUNTS_HELP_BODY = `Providers: claude, codex (several accounts each); antigravity, grok, kimi, muse (one login each).
<account> is an account's label or its email; --id <generated-id> may replace or confirm it.
With no account named, a terminal opens a list to choose from; without a terminal the command
is refused with the accounts it could take.

login and add are one verb: an account that exists is signed in again, a new name is added.
  --enable             enable a disabled account (no browser)
  --rename <new>       rename an account (no browser)
  --from-claude-code   add the login Claude Code holds (claude; the default with no Claude account yet)
remove deletes an account, or a single-login provider's login.
  --disable            keep the account but stop using it
  --delete-file        required to remove the legacy Codex login (default, legacy-codex-file)
  --yes                skip the confirmation
switch codex makes claudish try that account first while it has allowance left.
switch claude changes the login of every Claude Code using that config directory, including
  sessions started outside claudish, to a Claude account claudish holds, and gives claudish the
  one it held.
  --resume             settle a switch that did not finish; turns automatic follow back on
  --follow on|off      with two or more Claude accounts, claudish switches Claude Code's login
                       by itself when the account it holds is exhausted (on by default). After
                       a switch whose outcome is unknown (exit 3), it stays suspended until
                       claudish switch claude --resume. off also stops a follow that has not
                       written Claude Code's login yet
usage shows what is left now: each account's windows, resets and blockers.
  --refresh            re-read the account list and state past every cache (no vendor call)
  --forecast           codex: the allowance trajectory, alerts and sessions
  --horizon <h|d>      how far ahead the forecast projects, 1h to 7d (default 7d)
stats shows what was spent: requests, outcomes and tokens per account, from the usage ledger.
  --since <h|d>        only records newer than this

Add only accounts you own; vendor terms may restrict switching between subscriptions.
Exit codes: 0 done or cancelled, 1 refused or failed, 2 usage error, 3 outcome unknown.
No token input or export.`;

export function accountHelp(verb?: AccountVerb): string {
  const lines = verb ? [SYNOPSIS[verb]] : Object.values(SYNOPSIS);
  return `Usage:\n${lines.map((line) => `  ${line}`).join("\n")}\n\n${ACCOUNTS_HELP_BODY}`;
}

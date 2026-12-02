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
    "claudish usage  [<provider>] [<account>] [--json] [--verbose] [--refresh] [--forecast [--horizon <h|d>]]",
  stats: "claudish stats  [<provider>] [<account>] [--json] [--since <h|d>]",
};

export const ACCOUNTS_HELP_BODY = `Providers: claude, codex (several accounts each); antigravity, grok, kimi, muse (one login each).
<account> is an account's name or its email; --id <generated-id> may replace or confirm it.
With no account named, a terminal opens a list to choose from. Without a terminal, name it.
active = the account Claude Code uses now.
relogin required = log in to the account again: claudish login claude.

login and add are one verb: an account that exists is logged in again, a new name is added.
  claude: runs Claude Code's own login (claude auth login --claudeai) in this terminal, and the
  account you log in to becomes active. No list opens first: an account already in the list
  gets the new login, and a new account is added, asking its name (the email is offered).
  --enable             turn a disabled account back on (no browser)
  --rename <new>       rename an account (no browser)
  --from-claude-code   add the account Claude Code uses now, with no browser (claude)
remove deletes an account, or a single-login provider's login.
  --disable            keep the account but stop using it
  --delete-file        needed to remove the old Codex login file (default, legacy-codex-file)
  --yes                skip the question
switch codex makes claudish try that account first while it has usage left.
switch claude makes the account active for every Claude Code on this computer, including
  sessions started outside claudish. Open sessions move to it within 30 seconds.
  An account marked relogin required is logged in instead, and becomes active.
  In the list, d removes the account under the cursor after asking (as remove --yes).
  --resume             finish a switch that stopped halfway; turns automatic switching back on
  --follow on|off      with two or more Claude accounts, claudish switches by itself when the
                       active account hits a limit (on by default). After a switch that
                       stopped halfway (exit 3) it waits for claudish switch claude --resume.
usage shows each account's usage now: percent used and time until it resets.
  5H, 7D = percent of the 5-hour and the 7-day limit used (time until it resets).
  ∞ = the window has not started, so none of it is used; - = no data.
  green 7D reset = under 30% of the week used and it resets within 2 days: use this account first.
  amber 7D reset = over 70% of the week used and more than 2 days left: it runs out before the reset.
  --verbose            each account's details and the switching settings
  --refresh            read the account list and saved usage again (asks no provider)
  --forecast           codex: where usage is heading, alerts and sessions
  --horizon <h|d>      how far ahead the forecast looks, 1h to 7d (default 7d)
stats shows what was spent: requests, outcomes and tokens per account.
  --since <h|d>        only records newer than this

Use only accounts you own and pay for.
Exit codes: 0 done or cancelled, 1 refused or failed, 2 usage error, 3 stopped halfway.
No token input or export.`;

export function accountHelp(verb?: AccountVerb): string {
  const lines = verb ? [SYNOPSIS[verb]] : Object.values(SYNOPSIS);
  return `Usage:\n${lines.map((line) => `  ${line}`).join("\n")}\n\n${ACCOUNTS_HELP_BODY}`;
}

/**
 * The help text of the account verbs.
 */

import type { AccountVerb } from "./capabilities.js";

const SYNOPSIS: Record<AccountVerb, string> = {
  login:
    "claudish login  [<provider>] [<account>] [--id <id>] [--enable | --rename <new>] [--from-claude-code] | --ending",
  add: "claudish add    [<provider>] [<account>] [--id <id>] [--enable | --rename <new>] [--from-claude-code]",
  remove:
    "claudish remove [<provider>] [<account>] [--id <id>] [--yes] [--disable | --delete-file]",
  switch:
    "claudish switch [<provider>] [<account>] [--id <id>] [--yes] | --resume | --follow on|off",
  autoswitch: "claudish autoswitch [claude]",
  usage:
    "claudish usage  [<provider>] [<account>] [--json] [--verbose] [--refresh] [--forecast [--horizon <h|d>]]",
  stats: "claudish stats  [<provider>] [<account>] [--json] [--since <h|d>]",
};

export const ACCOUNTS_HELP_BODY = `Providers: claude, codex (several accounts each); antigravity, grok, kimi, muse (one login each).
<account> is an account's name or its email; --id <generated-id> may replace or confirm it.
With no account named, a terminal opens a list to choose from. Without a terminal, name it.
active = the account Claude Code uses now.
log in again = claudish's login for the account was rejected: claudish login claude.
checking Claude Code's login = claudish is reading which account Claude Code holds.

login and add are one verb: an account that exists is logged in again, a new name is added.
  claude: runs Claude Code's own login (claude auth login --claudeai) in this terminal, and the
  account you log in to becomes active. No list opens first: an account already in the list
  gets the new login, and a new account is added, asking its name (the email is offered).
  --enable             turn a disabled account back on (no browser)
  --rename <new>       rename an account (no browser)
  --from-claude-code   add the account Claude Code uses now, with no browser (claude)
  --ending             log in again to every Claude account whose login ends within 3 days, one
                       after another; the account active now stays active at the end
A Claude login ends 30 days after its browser sign-in, however often it is used. claudish says so
  3 days before, in usage and on the auto-switch screen, where l runs login claude --ending.
remove deletes an account, or a single-login provider's login.
  --disable            keep the account but stop using it
  --delete-file        needed to remove the old Codex login file (default, legacy-codex-file)
  --yes                skip the question
switch codex makes claudish try that account first while it has usage left.
switch claude makes the account active for every Claude Code on this computer, including
  sessions started outside claudish. Open sessions move to it within 30 seconds.
  An account marked log in again is logged in instead, and becomes active.
  In the list, d removes the account under the cursor after asking (as remove --yes).
  --resume             finish a switch that stopped halfway; turns automatic switching back on
  --follow on|off      auto-switch: with two or more Claude accounts, claudish moves on when the
                       active account hits a limit (on by default). After a switch that
                       stopped halfway (exit 3) it waits for claudish switch claude --resume.
  In the list, f opens the auto-switch screen.
  While auto-switch is on, claudish tells Claude Code not to ask before a session continues in
  another of your accounts; if that cannot be written, Claude Code asks as before.
autoswitch asks which provider, listing the providers auto-switch covers (claude), then opens
  its auto-switch screen, turning automatic switching on (needs a terminal). There t sets the
  default threshold, s the selected account's usage threshold, and ⏎ uses the selected account
  now. Codex is not covered: its accounts take turns by themselves when one hits its limit.
  While auto-switch is on, claudish tells Claude Code not to ask before a session continues in
  another of your accounts; if that cannot be written, Claude Code asks as before.
usage shows each account's usage now: percent used and time until it resets.
  5H USED, 7D USED = percent of the 5-hour and the 7-day limit used (time until it resets).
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

# Several Codex subscriptions

**Use more than one ChatGPT subscription with `cx@` models, and see how much allowance you have left.**

claudish can hold several Codex (ChatGPT Plus/Pro/Team) accounts and switch between them. When one account's
usage window is nearly spent it moves to the next; when an account is refused for quota it marks it until its
reset and retries the request once on another account. It also keeps a local record of usage so it can show where
your allowance is going and warn you before it runs out.

Your existing `claudish login codex` keeps working unchanged. Nothing here happens until you add a second account.

---

## Add an account

```bash
claudish add codex
```

This opens a browser. Sign in with the ChatGPT account you want to add. claudish names the account after the
email of that login and never asks you for a name. If another account already has that email, the name becomes
`<email>-<plan>` (for example `jack@example.com-plus`), then `<email>-<plan>-2`, `-3` and so on. The first time
you add one, your existing login is kept as the account `default`.

To choose the name yourself, pass `--label`:

```bash
claudish add codex --label work
```

A label holds letters, digits, `_`, `@`, `+`, `.`, `-` and spaces, starts with a letter, digit or `_`, and has at
most 64 characters.

Add only accounts you own. Vendor terms may restrict switching between subscriptions.

## See your accounts

```bash
claudish usage
```

```
codex
  ○ default me@example.com plus  7d 41%
  ● jack@example.com team  5h 3% · 7d 1%  active
  switch at 100%
  strategy: sticky
```

Each account shows the email it signs in with (or its ChatGPT account id, when no email is known) unless the label
already is that email, the usage of its windows (the 5-hour and weekly limits the vendor reports) and when it was
last seen. `●` is the active account.

## How claudish picks an account

claudish fills accounts in a priority order: it uses as few accounts as it can, drains each as far as it goes and
leaves the rest untouched, so after a week or two you can see which account you do not need. The order is the
one you pinned, else the one claudish measured (the account that gives the most allowance per week first), else
the order of the account list. Each request goes to the first account in that order whose windows (the 5-hour one
and the weekly one) are all under their switch-at (99 % unless you set one: readings come in whole percent, so the
last percent is not usable). When that account reaches its switch-at, the next one serves; when a higher account
can serve again (its 5-hour window refilled), claudish goes back to it. If every account is over its switch-at, it
stays on the account in use while that one can still serve, and never moves to another account that is already
over. A lower `switchAt`, or a `switchAtByWindow` value per window, moves earlier.
Usage is read from every response, so it never spends allowance just to measure it.

A request that hits a quota error switches once to the next account. If every account is spent, you get an error
listing when each one resets.

`ebr` and `lookahead` are experimental strategies that try to spend first the allowance that is about to reset.
They are opt-in and do not yet beat `sticky` in simulation, so `sticky` stays the default. To try one, set
`"strategy": "lookahead"` under `subscriptionAccounts.openai-codex` in `~/.claudish/config.json`.

## Forecast and warnings

```bash
claudish usage codex --forecast
```

```
Codex allowance · 2 accounts · sticky
No projected gap.
[weekly graph: history, forecast band, resets, any projected block]
Sessions this window
  1  5292dca2   28 %  17.2k / 7   cx@gpt-6-astra  jack@example.com
  -  unattributed 17 %            (Codex CLI / ChatGPT app)
```

- The graph shows your remaining allowance over the coming week, with a likely range.
- The session list ranks Claude Code sessions by their share of the current window. "unattributed" is usage
  claudish did not route, such as the Codex CLI or the ChatGPT app.
- If your current pace would leave every account spent for a long stretch, a warning says when and what to do,
  for example "cut to 60 % of current rate until Sat 09:00, or pause 14 h". Headless runs print it on stderr once,
  and the status line can show it.

`--json` prints the same data (`claudish.allowance.v1`) for scripts. The MCP tool `allowance_status` returns it to
agents.

Forecasts start rough and improve as history builds up: with no history they use only the current window.

## Change or remove accounts

```bash
claudish login codex jack@example.com    # sign in again
claudish remove codex jack@example.com --disable   # stop using it, keep it configured
claudish login codex jack@example.com --enable
claudish remove codex jack@example.com
claudish login codex jack@example.com --rename work   # change only the name
```

Signing an account in again resets its recorded usage and its "spent until" mark: claudish reads its windows as
unknown until the next request reports them. This holds for `claudish login codex` without the Keychain too, where
the login file is the account. With two or more accounts, `claudish login codex` in a terminal asks which account to
sign in, or whether to add a new one; without a terminal it asks you to name one with
`claudish login codex <label>`. Choosing Cancel, pressing Ctrl+C, or declining the notice when adding, prints
`Cancelled; nothing was logged in.` and changes nothing. The label is optional with one account; a label no account
carries is refused before the browser opens, and the message lists the labels you have.

## Manage accounts in `claudish config`

On the Providers tab, OpenAI Codex with two or more accounts shows one row per account under its own row, in the
same columns as a provider: the label, the status (`ready`, `re-login`, `exhausted`, `disabled`), `🌐` and
`oauth···` for the login, and the email and plan as the description. A filled `●` marks the account used first
(below); with none chosen every account shows `○`. The arrow keys move through provider rows and account rows
alike, and the panel below shows the selected account's label, email, status, last contact and, per usage window,
how much is used and left and when it resets, for example `7d  43% used · 57% left · resets in 6d 15h (Fri 5 Dec
11:02)`. `claudish usage` prints the same window lines. With one account or none, the provider row looks
as before.

Opening the tab reads every account's usage from Codex in the background, and `r` reads it again. The reading
costs no quota: it is the same read-only call the Codex CLI's `/status` makes.

| Key | On the Codex row | On an account row |
|---|---|---|
| `l` | `claudish login codex` (asks which account) | `claudish login codex <label>` |
| `a` | `claudish add codex` | `claudish add codex` |
| `d` | — | asks `Remove Codex account <label> (<email>)? Its login is deleted. y/N`; only `y` removes |
| `p` | — | `claudish switch codex <label>` |
| `r` | reads every account's usage | reads every account's usage |

Each command runs in your terminal with the TUI closed, and the TUI comes back afterwards with the account rows
read again.

## Choose the account used first

```
claudish switch codex <label>
```

This moves the account to the top of a pinned priority order (the other accounts keep the order claudish used),
so claudish tries it first on every request while it has allowance left. When it is spent, needs a login, is
disabled or passes its switch threshold, the next account in the order serves, and claudish comes back to it as
soon as it can serve again. `usage` marks it `used first`. A disabled account cannot be chosen; enable it first.
Removing an account takes it out of the order. Delete `priority` from the account list in
`~/.claudish/config.json` to go back to the measured order.

## Usage after a login

After `claudish login codex` (with or without a label), claudish reads the account's current usage from Codex and
prints it, for example `Usage now: 7d 3% (resets 11:02 (in 150h 3m)).` Usage belongs to the ChatGPT account, so
logging in again does not reset it: an account that is still spent prints `Codex reports this account still spent
(7d 100%); resets …` and stays `exhausted` until then. If the reading fails, the login still succeeds and the usage
appears after the next request. `claudish usage codex` prints the same reading for every account.

Every command takes the label or the login's email. An exact label wins. Otherwise the email must match exactly one
account; if two accounts share it, the command fails and lists each label with its id, and you pass `--id <id>` to
pick one. Each command prints the label and id it resolved, so you can see which account it changed.

`rename` changes the label and nothing else: the account keeps its place, its enabled state, its stored login and its
usage history. A new label must be unused (upper and lower case count as the same). You can also rename the original
login `default`.

Disabling your last account does not fall back to an `OPENAI_CODEX_API_KEY`; Codex requests fail visibly instead,
so a subscription user is never moved to per-token billing by accident. Removing the original login needs
`--delete-file`.

## Privacy

The usage record lives in `~/.claudish/accounts/usage/` (mode 0600), on your machine only. It holds numbers,
model names, account labels and Claude Code session ids — never prompt text or tokens. Because the default label is
your login's email, the email appears in this record, in claudish's logs, in `usage` and `usage codex --forecast`
output, and in error messages. It does not appear in telemetry. Pass `--label` to use a name without your email. Raw rows are kept 30 days,
hourly totals after that. Set `CLAUDISH_ALLOWANCE_LEDGER=off` to stop recording.

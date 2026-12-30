# The interactive model picker

What bare `claudish` shows when no model was given: an OpenTUI dialog, in
`packages/cli/src/picker/`, launched by `selectModel` in `model-selector.ts`. This file records
why it has the shape it has. Colour and chip construction live in [`theming.md`](theming.md);
the provider list's derivation lives in [`routing.md`](routing.md).

## It is a dialog, not a dashboard

The first OpenTUI build was a full-screen two-pane dashboard: a provider rail beside a model
list, gradient context and price meters on every row, an aggregate panel. The owner rejected
it — *"no no no this is super unclear what is happening, that should be dialog style"* — and a
blind three-model panel agreed the FORM was the defect.

The cause is measurable. The house TUI guidance requires over half of a frame to be graphics
rows. On a screen whose content is a list, a row counts only if it carries a bar, so the gate
did not permit a meter per row, it required one. On the rejected capture 19 of 32 visible rows
read `1M`, and their meters were indistinguishable. **That density gate is for monitoring
surfaces a user lives in. A picker is a one-shot question; do not apply the gate to it.**

Three structural rules follow, and each removes a class of defect:

1. **Inline** — `screenMode: "main-screen"`, never the alternate screen. The shell prompt and
   the claudish banner stay above the dialog. (`@opentui/core@0.1.107` renamed
   `useAlternateScreen` to `screenMode`; the old key is silently ignored.) The model picker
   keeps its last frame (`clearOnShutdown: false`). The account selector clears it
   (`clearOnShutdown: true`, which ends with `ESC[H ESC[J`, measured under a pty): the row it
   returns runs a command on the same terminal at once (Claude Code's login prints its browser
   URL and code prompt), and over a kept frame those lines were written into the dialog's
   leftovers.

   A switch or login chosen in the account selector returns to it (`inSelector`,
   `accounts-cli/dispatch.ts`): the selector closes, the action runs on the clean terminal, then
   the selector opens again on a fresh read of the account list, with the action's result line
   dim under the rule, hidden after `NOTICE_MS` like a copy's notice, and the
   cursor on the account the action took. An action that failed (`noticeFailed`) shows its error
   whole instead: in the error colour, wrapped over as many rows as it needs
   (`picker/failed-notice.tsx`, counted in the dialog's height), until the next key. Esc ends it; every action's lines are printed once
   the selector is gone, and the exit code is the last action's. A command that names its
   account opens no selector and stays one-shot. `remove` stays one-shot too.

   `switch` on every provider with an account list offers `d  remove` in the hints. `d` asks in
   the status area (`Remove <email or name> from claudish? y yes · n no`); only `y` answers yes,
   and any other key ends the question with nothing done. Yes runs the same
   `backend.remove(ref, { yes: true, disable: false, deleteFile: false })` as `claudish remove
   <provider> <account> --yes`, then back to the selector with the backend's line (or its
   refusal, the row still listed) and the cursor on the row after the removed one, or the one
   before it when it was last. Which account may be removed is the backend's rule alone. The
   last account removed reopens the selector with no rows; Enter and `d` do nothing there, and
   `a` (Claude) still adds one.

   `switch` on a provider whose browser login decides the account (`loginDecidesAccount`, the
   Claude pool) offers `a  add` in the hints: the same `signIn({})` as `claudish add claude`,
   then back to the selector with the cursor on the row that was not listed before, or on the
   row the result line names (a login of an account already listed). `a` is a key of the list
   view only, so it is text in the new-name input. A provider whose new account needs a name
   first (Codex) offers no `a` in `switch`; its `login`/`add` keep the `New account…` row.

   A login started from a selector (a row or `a` in the account selector, or a provider chosen
   in the provider selector) runs Claude Code's `auth login` inside the login dialog
   (`picker/login-dialog-run.tsx`, `LoginDialog.tsx`), not on the terminal: the dispatcher hands
   `signIn` a `LoginRunner` (`loginRunner` in `accounts-cli/select.ts`), and `pool-claude.ts`
   passes it to `ClaudeHarnessLogin` as its `runLogin`. Only that step is in the dialog; the
   notice confirmation before it and a name question after it still ask on the terminal. The
   child runs with piped stdio, which Claude Code 2.1.334 supports (read from its bundled
   source, not measured live): with stdin or stdout not a terminal its readline runs with
   `terminal: false`, it prints `Opening browser to sign in…`, `If the browser didn't open,
   visit:` and the URL (wrapped in an OSC 8 link even when piped), then `Paste code here if
   prompted > ` with no newline, and reads the code as a plain line; closing stdin does not
   cancel a non-TTY login. `LoginOutput` drops escapes, starts a line after the prompt,
   redacts with `redactSecrets`, and the dialog wraps the URL whole, takes a typed or pasted
   code masked, copies the link on `^Y`, and stops the login on esc. A login that ends with 0
   closes the dialog after `CLOSE_AFTER_MS`; one that does not waits for a key. A command
   typed with its provider, or naming its account, keeps the login on the terminal; `login claude
   --ending` in a terminal uses the dialog.

   The guided login (`login claude --ending`, and `l` and `g` on the auto-switch screen;
   accounts.md § The guided login) puts a small screen before each dialog
   (`LoginStepScreen.tsx`, mounted by `login-step-run.tsx`): the status `2 of 4` (none for one
   account), what the last login did in its tone's colour, `Log in as <email>` with the email
   bold, and `⏎ log in`, `s skip`, `esc stop`. An email longer than the row wraps, never cut. A
   closing screen says how many are done and which were skipped; `⏎` or `esc` closes it. A skipped
   list longer than the terminal is cut, so the result line and `⏎ close` always show. On these
   screens `⏎` opens a browser, so keys typed before one is up are dropped, not carried over
   (`dropTypedInput` in `tui/runtime/screen-handover.ts`, `fresh` in `runScreen`), and the login
   dialog drops them too. So does the auto-switch screen when it opens after `l` or `g`, and only
   then: its `l`, `g` and `⏎` would act on a key meant for the login. Ctrl+C is never lost:
   typed or held before the renderer starts it interrupts claudish, and typed while the screen or the
   dialog starts it is replayed to it (`recordKeys`).
2. **One list, one cursor.** Two panes meant two cursors and only a border colour to say which
   one the keys drove — the literal cause of "unclear". A test counts exactly one `▶`.
3. **No per-row graphics.** Plain aligned columns; colour carries meaning only. The one meter
   left is the credential sweep's `done/total`, which is real progress over countable work.

   The live switch selector (`claudish switch claude`, `live` on `AccountPicker`) keeps this
   rule: plain `5H`/`7D` columns (`34% (2h 10m)`), the status column marks the account the
   automatic switch would move to as `next`, and `c` copies every column. Its usage view is a
   separate screen, below.

   The selector refreshes in `picker/live-refresh.ts`, started in an effect: one refresh at
   once, then one per `LIVE_REFRESH_MS` (60 s), never two in flight, nothing delivered after the
   stop. No key handler awaits it. Each frame replaces the rows and header and keeps the cursor
   on its account. The status adds ` · auto-switch on`, ` · auto-switch off` or
   ` · auto-switch stopped`. The notice line shows, in this order: `Finishing the automatic
   switch…` while a choice waits for a switch in flight, an action that failed, the line of a switch the view made
   (until the next key, not the 2 s timer), `Usage not refreshed: <reason>` until a good
   refresh, an action's result, and `Finish the switch: claudish switch claude --resume` while
   switching is stopped. Keys in the live list: `↑` `↓`, `⏎`, `esc`, Ctrl+C, `a`, `d`, `f`,
   `c`. `f` opens the auto-switch screen.

   **The auto-switch screen** (`picker/AutoSwitchScreen.tsx`, opened with `f` in the selector or
   `claudish autoswitch`) is the allowance panel, not a new design: it draws
   `forecastLines` from `allowance-panel/` (the same lines the MCP `allowance_status` `render`
   answer and the Codex panel draw), through `AllowancePanelView`, with the colours of
   `tokens.allowance` (`ALLOWANCE_DARK` or `ALLOWANCE_LIGHT`, read at render time). The view is
   `autoSwitchViewOf` (`accounts-cli/views/auto-switch-view.ts`): the Claude pool's report,
   the follow's next account, the default threshold in force and each account's own usage
   threshold (own values bold, values that follow the default dim, in the account list's
   `THRESHOLD` column as `90·100`; the panel draws no line of its own for the default). It refreshes on the same 60 s loop,
   reading the panel only while the screen is open (`refresh({ panel: true })`). The cursor
   marks a row of the account list (the panel's LEFT NOW section, headed `ACCOUNT`; the screen
   draws no separate account key) with `▶`. Under the list, after a rule, the selected account's
   fields (`Email`, `Name`, `Organization`, `Plan`; a missing one left out, the name when it is
   the email) in the selector's field block: `fieldLines` and `FieldRows` (`picker/field-lines.tsx`),
   which the selector's status area draws too. The ACCOUNT table fits like the selector's table,
   by one layout both call (`picker/field-layout.ts`): each screen holds a list of fields
   (`FieldSpec`: heading, label `columnLabel(heading)` for both the heading and the block, the
   value read from a row, dim or plain, `dropOrder`), and `layoutFields(fields, rows, baseWidth,
   maxWidth)` measures each from its real values (heading or widest value, plus the gap), keeps
   what fits, drops the lowest `dropOrder` first, and returns `columns` and `below` in list order.
   The selector's list is `SELECTOR_FIELDS` (ORGANIZATION, PLAN; PLAN drops first); the screen's is
   `AUTO_SWITCH_FIELDS`: EMAIL, NAME (the account's own name, headed as the selector heads it; a
   dim `–` where it has none), ORGANIZATION (dim) and PLAN, after the name and state, before 5H
   (`AccountColumn`, `accountColumns` of the panel input), dropping PLAN, ORGANIZATION, NAME, then
   EMAIL, last because the account column shows an account's own name when it has one. A new
   field is one more entry in a list. The field block lists only `below`; with nothing below it
   takes no rows. The table keeps its natural column
   widths; it is never spread to the panel's width. A value longer than the room left is cut with
   `…` (`cutFieldLine`), never wrapped. Under the table, a short terminal shows the fields that
   fit, the first ones first, and none (no rule) when not even one does. Keys (hints `↑↓ account`, `l log in`, `g log in all`, `⏎ use`, `a add`,
   `s threshold`, `t default threshold`, `f stop` or `f start`, `esc back`):
   `↑` `↓` choose the account, `l` (offered while the selected account needs a login) logs in to
   it, `g` (offered while more than one account does) logs in to all of them one by one, both with
   the screen closed, and it opens again after, `⏎` switches Claude Code's login to it now through the
   selector's own switch (the screen opens again; on the account in use the hint is left out
   and `⏎` does nothing), `a` (offered where a login decides the account, as in the selector:
   Claude) runs the selector's add, a login in its dialog with the screen closed, and the screen
   opens again on the account it added, so `claudish autoswitch` alone can add one, `s` asks that account's usage threshold, `t` the default threshold, `f`
   turns automatic switching off or on and the screen stays (it opens again with the setting:
   title, hint and, while off, the notice `Auto-switch is off: no account is switched
   automatically.`), only `esc` goes back (to the selector when the selector's `f` opened it; out of the command when `claudish autoswitch` did, which first asks `autoswitch: which provider?` in the provider selector, listing only the providers auto-switch covers (`providersSupporting("autoswitch")`: claude), then opens the screen alone, titled `autoswitch <provider>` so its loading frame never reads as the selector), Ctrl+C leaves. A threshold question asks the 5-hour window, then
   the 7 days, on the notice line (`Default threshold, 5 hours %:`, `Usage threshold for
   <label>, 7 days %:`); an empty answer clears the window, a whole percent 1 to 100 sets it,
   anything else ends the question with `A threshold is a whole percent from 1 to 100` and
   writes nothing. Keys typed while one screen hands the terminal to the next (selector →
   screen → selector) are held in raw mode and given to the next screen
   (`tui/runtime/screen-handover.ts`); a `⏎`, `l` or `g` answer is not held, since it may
   run Claude Code's login. The title's status ends with `· run by <session>`
   (`· run by this session`) while a session owns the switching for every session
   (accounts.md § One switcher); a `⏎` or `f` that another session must run is asked of it,
   and the notice line shows the request, then its answer. After that comes a freshness
   mark: `· refreshing…` while a refresh is in flight (`startLiveRefresh`'s `onStart`), else
   `· updated 12s ago` from the last good refresh. The screen redraws every `SCREEN_TICK_MS`
   (1 s) between refreshes, and the panel is recomputed from the screen's clock on each draw,
   so the mark, the NEXT SWITCH range and `usual: switch in` all move. The mark is added only
   when the title fits with it, so it is the first thing the title drops. The border title is
   one string in one colour, so the mark takes the status's colour. Until the first refresh lands the panel is
   a moving skeleton (`loadingLines`): a spinner and the refresh's step (`LiveSource.progress`,
   else `Reading usage and building the forecast`), one lane per account sweeping in its colour,
   and the ACCOUNT rows as shimmering placeholders; its frame timer (`LOADING_FRAME_MS`) runs only
   while loading; narrower than `COMPACT_COLUMNS` it is the spinner line alone. The same frame
   counter and the same effect then drive the active sweep (`allowance-panel/active-sweep.ts`):
   the loading lanes' light (a bold head, a tail tinted 0.25/0.5/0.68 toward the page, from
   `sweepHead` and `sweepTintAt`, the one copy of that math) laid over the whole block of the
   account in use, its week chart lane and its ACCOUNT row. The head is one panel column for both
   lines, so they are lit in the same cells on the same frame. Under the light a cell keeps its
   glyph and only its colour moves (toward the light, the head toward the text colour as well, and
   bold); only an idle `·` on the lane is drawn as the light itself (`━`). The label and the now
   line are never lit, and a lit cell never adds a legend entry (`adoptMarks`). The light is the
   account's colour up to the safe pace and the pace verdict's colour (`paceVerdict`,
   `verdictColor`) above it; it moves `spendStep` cells per frame, in proportion to the
   `last 2 hours` rate against the safe pace (1.4 at safe, within 0.3..4). The timer
   (`SPEND_FRAME_MS`, 80 ms) runs only while that rate is above zero and the history view is
   closed, and stops when the screen goes. Idle, nothing is lit and the block is drawn exactly as
   without a frame. The frame reaches the panel as `ForecastInput.spend`; the lines drawn for the
   mod pass none and never carry the light. The earlier five-cell `▁▂▃▅▇` ripple after the now
   mark is gone: the sweep replaces it. The first panel refresh also starts an early forecast from the stored readings,
   beside the usage reads (`early` on the refresh, never acted on: no switch, no line); it is
   drawn as soon as it is ready, titled `· last readings, refreshing…`, and the full refresh on fresh
   reads is asked for at once (`startLiveRefresh`'s `again`) and drawn over it. The full refresh
   builds its report only after the early one has ended, so the two never run at once. The live selector
   opens at once with the rows it has (also after a login) and reads usage in its own refresh,
   never first over an empty screen. A panel that
   cannot be built shows `Forecast not drawn: <reason>` and keeps the last panel.

   The panel's figures (the screen and the mod draw the same lines) follow these rules:
   - **LEFT is the real share left** of the window (100 − used), in LEFT NOW's gauges, the cards'
     badges and the mod's mini meters: at 80 % used with an own maximum of 80 it reads 20 % left,
     and outside use taking it to 85 % reads 15 %. What is left past the switch-at is the reserve.
   - **The reds are relative to the switch-at** (`allowance-panel/switch-at-scale.ts` reads them):
     at or past it, the strongest; within 5 points, medium; within 10, light: 99 / 94 / 89 at the
     default switch-at of 99 %. The switching rule computes them (`switchAtNearness` in `policy.ts`, filled in by
     `withSwitchAtScale`, `auth/accounts/switch-at-view.ts`, where the screen's backend and the MCP
     render build the view); the panel imports no switching module (`switch-rule-guard.test.ts`).
     The selector's `USED` columns keep Anthropic's raw percentages.
   - **THRESHOLD** shows `--` for 5H on an account with no 5-hour window open (`--·99`), as its
     gauge shows `∞`; a window with no value of its own reads the pool's value in force, the default
     switch-at (99) when none is set (`switchAtOptionsOf` resolves it through `thresholdFor`).
   - **NEXT SWITCH** labels its big number `switch in`, never "usual" (also `switch in 17h 1m`). Its
     chart is what the drawn path serves per hour for the next 7 days (`trajectory.hourly`, in
     tokens; `trajectory.hourlyFraction`, shares of an account's window, while no window size is
     measured), each column as tall as its busiest hour and in the colour of the account the drawn
     path serves from then, so a switch is a colour change. A report with neither leaves the future
     side empty. The real past use is on the left, on the same height scale, so it must be the same
     quantity as the future. Beside `trajectory.hourly` with evidence `partial` or `full`, whose
     level is this machine's ledger rate, the past is the ledger's hours (`usage`, all its accounts
     summed; `view.pastUse`), and without `usage` there is no past. In every other case
     (`window-only`, `trajectory.hourlyFraction`) the level is the windows' rate, and the past is the
     accounts' drops in remaining (`view.history`). The drops count every machine and book a whole
     reading gap into one hour: on a measured pool they put 621.5M tokens in one hour where the
     ledger's busiest hour had 53.4M, and beside them a predicted peak of 39.4M drew 1 of the
     chart's 16 levels (12 beside the ledger's hours). An hour with any use draws at least the
     lowest block; only an idle hour is blank. On a wide card, a big speedometer sits at the top
     right (`bigSpeedometer`: the small gauge's cells, colours and lit cells three rows tall and
     three columns per cell, the rate in big digits, `safe <rate>` under it), only where the block
     beside it keeps its room; the small gauge then gives way. Narrower, the small gauge. With no
     next switch the card is still drawn: its frame in the colour of the account in use, that
     account's chip and name with no arrow, `no switch this week` in place of the number and the
     side column, then the speedometer and the same chart. Where no card fits, and in the
     overview's short form, it is one line: the title, the account in use, `no switch this week`.
     A forecast that reaches less than 144 hours (`horizonHours`) says `no switch in the next
     <time>` instead. Where the report holds too little for a forecast (evidence `none` or
     `window-only`, no `switches`, or an empty `forecast`), the line is `not enough data to forecast
     yet`: no switch ahead then proves nothing. With evidence `window-only` the chart may still draw
     the simulated hours beside that line, since the simulation runs from the windows' rate. None of
     these lines is drawn while a takeover is still ahead (`sequenceAhead`): an account taking over
     again has no next switch of its own to count down to.
   - **Priority fill.** The accounts are listed in the order the switching rule uses them
     (`accounts[].priority`, sorted in `view-of-report.ts`; the screen's ids follow it,
     `viewAccountIds`); the selector lists them in the pinned order (`inPinnedOrder`, the account
     list's `priority`). In both, `[` / `]` move the account under the cursor one place and pin the
     new order (`setPriority` → `setClaudePriority`); on the screen `r` goes back to the measured
     order while one is pinned. The keys come last in the footer, so a narrow one cuts them first,
     never `esc`. LEFT NOW's USED/WK column is the tokens each account served in the last 7 days
     (`usedTokensWeek`). After it, `API $/WK`
     is what the account's last 7 days would cost on the metered Claude API (`apiPriceWeek`), the
     first column a narrow screen drops. No summary line sits
     under the chart: the LOST column already says which accounts the week leaves unused.
   - **A switch while the screen is open.** The screen reads the follow state's last switch every
     `SWITCH_POLL_MS` (2 s, a stat of `state.json`); a new one, or a change of the held account a
     refresh sees (a switch by hand), refreshes at once: the rows, the card, the band, the lanes and
     the `next` line are drawn from the new account in the next frame (the stored forecast under
     `view.realSwitch`), and that frame (`forecastWanted`) asks for the next refresh at once, which
     builds a fresh forecast.
   - **The latest forecast.** The panel draws the forecast the switcher builds every five minutes
     (`usage/latest-forecast.json`, `background-forecast.ts`) and the title says its age
     (` · forecast 3m ago`); `u` builds a fresh one (` · forecast updating…` until it lands). A
     latest file older than 11 minutes, or none, and the screen builds its own. While the rule
     fills by soonest reset (`trajectory.mode`), a dim line under the headline:
     `gap forecast this week · filling by soonest reset`.
   - **The tabs** (`tabBar`). Over the panel, one tab per forecast page (one `forecast` tab when
     the terminal fits it whole), then `history`; each tab on a fill of its own, the shown one
     inverted and bold. `tab` / `shift+tab` and the digit keys move between them, while the
     history is shown too, and the tabs stay the same there. With no history and one page there
     is no strip.
   - **The switch history.** The last tab, or `h`: the last 7 days (`historyLines`): an
     `active` row, a `switch` row of cause letters (L limit, M maximum, T threshold, R return,
     A automatic, U by hand, S by claudish with no cause recorded, ? no claudish record, ✕ refused,
     in the colour of the account switched to), one lane per account in the week chart's colours,
     then each account's weighted tokens per day. `d` toggles 14 days; `esc` returns to the panel,
     never out of the screen. Data: `allowance.md` § The switch history.
   - **The legend** (`legendLines`, `LEGEND` in `allowance-panel/forecast.ts`) sits under the
     section it explains, one blank line below it, with a dim `key` in the label column of its
     first line; the screen and the mod draw the same lines. It explains only the marks drawn, in
     groups: the lane's state (`▓ predicted`, `░ no data`, `╳ nothing left`, `━ exhausted until
     refill`), refills (`┃ weekly refill`, `◆ 5-hour refill`, `↻ refills in`) and switching (`├─┼─┤
     will switch, likely between`). An
     entry is its sample, one space, its words; 3 spaces between entries, 6 between groups. Whole
     groups share a line where they fit; a group too wide for a line wraps at an entry onto lines
     of its own, and an entry wider than a line is left out, never cut. Each sample is the chart's
     own segment (glyph, colour, bold), never a background: the switch window is the switch row's
     dim `├─┼─┤` with a bold `┼`, one segment per cell, and `↻` is the lost tag's colour. `▓` and
     `┃`, drawn in each account's colour, take the same rule on the neutral text colour.
     `legend.test.ts` checks each sample against the segments the strip draws.
   - **One prediction.** Every graph comes from the report's trajectory, and every drawing starts
     from ONE account in use (`currentAccount`): the latest takeover at or before now (the forecast
     drawn may be minutes old), a real switch after the report was built instead (`view.realSwitch`:
     the follow state's last switch, or a change of Claude Code's login the screen saw), else
     `trajectory.startAccountId` (`view.pathStart`), never the held flag. The NEXT SWITCH card's
     hand-off, the `next` line and the week chart's band and lanes all read it. No line says the
     forecast and Claude Code's login differ, and none says where the last switch went against the
     forecast: a difference that lasts is a state the switch resolves (the outcome rows keep the
     record); gaps from `trajectory.gaps`; the
     `+N accounts` tag from `trajectory.accountsNeeded`; the line under the chart (`this week: 4
     of 8 accounts in use · about NN% (N.NG tokens) of the allowance goes unused`) from
     `trajectory.weekUnused`. An idle account whose next refill is past the strip ends its lane
     with `−NN% lost ↻ in Nd`. `paceForecast`, the alerts' own gap runs and the slower scenario
     draw nothing (the `⅓ slower` row is gone); `one-prediction.guard.test.ts` names any other
     source `view-of-report.ts` reads.

**Centred.** `main-screen` gives the renderer the whole terminal (`CliRendererConfig` has no
`height` key), so a dialog drawn at row one leaves the rest blank. Every dialog sits inside
`Centred` (`chrome.tsx`): a full-size column box with `justifyContent` and `alignItems` set to
`center`, which centres a fixed-width, content-height dialog on both axes and centres it again on
a resize with no code. The model picker and the account selector (`AccountPicker.tsx`) share it.
The account selector's width is what its widest line needs (`accountDialogWidth`: a row with its
cursor and reason, the title and status, the hints), capped at the terminal less two columns on
each side; under 60 columns it takes the whole width. A table wider than the dialog drops whole
columns, PLAN first and then ORGANIZATION (`fitTable`, `SELECTOR_FIELDS`, `layoutFields`), and the focused row's
dropped values move to the line under the list (`Jack Rudenko · Ultra`). A cell is never shortened
with `…`: a usage cell cut to `5…` or a status cut to `R…` reads as a different value, while a
missing column reads as missing. Only a table still too wide after both drops is cut from its end,
so its first column, the email, is the last to go. `AccountPicker-fit.test.tsx` pins the order.
`AccountPicker-centred.test.tsx` measures the border box's offsets at 120x40 and 80x24 and after
a resize.

## The provider list is the default screen, and nothing is prefetched

An intermediate build opened on a flat cross-provider list and warmed the cloud models catalog
plus every credentialled provider's dynamic models catalog to fill it. The owner's
corrections: *"why we prefetching? we should not, as we show on demand"* and *"we should show a
list of providers by default and only when we go inside we load"*.

So startup does ONE thing — probe credentials, streaming each answer into the provider list as
it settles. `⏎` on a provider fetches that provider's models. `a` opens the cross-provider list
from one cached catalog fetch.

Opening the picker also reads the stored dynamic models catalogs from disk, with no network
call. As each credential probe settles present for a provider that keeps a stored list, the
picker starts a background refresh of that list (`refreshAccountModelsList`, trigger
`picker-open`, skipped for a list under 5 minutes old). No render waits for one: a list that
lands is shown through `onModelsListsChanged`, and the provider list stays the default screen.

Measured when the prefetch was removed: time to first screen
3915 ms → 1436 ms (commit `ff00f56`).

Only providers with a credential are listed. `k` reveals the rest, each saying why it is hidden
(`needs X_API_KEY`, or `not enabled in config` for a local provider, which is opt-in).

## An empty list must say WHY it is empty

The founding complaint: when discovery failed, the old picker showed *"fewer model names, like
the provider does not have any models"*. `buildDiscoveredModelRows` returned `[]` for five
different states, and the caller fell back to the catalog silently for all of them.

Two layers now carry the distinction instead of destroying it:

- **Discovery** returns a `ModelsCatalogOutcome` (`providers/model-discovery.ts`) —
  `served` (non-empty by construction), `failed` with one of seven failure kinds, or
  `unsupported` (nothing attempted, nothing wrong). `discoverProviderModelsCatalog` never
  rejects: every await is inside a `try`, because a live renderer has no stderr to absorb a
  rejection, and a stuck promise leaves a spinner running forever.
- **The registered fetchers** (Devin, Antigravity, Ollama) return a `FetcherResult`, not a bare
  array. As arrays they could only ever say "empty", so a stopped Ollama daemon and a
  logged-out Antigravity account both read as "this provider serves nothing".

The picker maps the outcome to a `PickerDiscoveryOutcome` and renders the non-`rows` variants
through `DiscoveryNotice.tsx` in three tiers: error (red), notice (warn), and nothing at all
for `unsupported` — about 25 providers declare no discovery, and a panel on the majority case
teaches users to ignore the panel. A fallback list says so three ways that derive from one
value: the dialog title (`live model list unavailable`), a per-row `catalog` mark, and a
sentence stating the rows *do not confirm access, so launching one may still fail*.

## The cross-provider list never leaves the machine

The flat list asks about every provider at once. Asking the network per provider was measured
at 10 018 ms for 22 concurrent queries, every one aborting on its shared timeout and returning
zero rows — "this provider has no models", manufactured by the fix for it (commit `43218b4`).
`CatalogClient.servedByVendor` answers from the local slim-catalog cache instead, using the
same route-binding rule as `modelsByVendor`'s own served-by filter, so the two cannot disagree.

## Claude has two rows: the Claude subscription and the Claude API

The provider list starts with two Claude rows (`PICKER_ORDER`, `model-selector.ts`): **Claude
subscription** (`native-anthropic`, Claude Code's own login) and **Claude API** (`anthropic`,
metered on the user's Anthropic API key). Each is an ordinary provider row, so every model row
carries its route in its spec, `claude@<wire id>` or `anthropic@<wire id>`
(`buildExplicitModelSpec`), in the provider view and in the `all models` view alike. A caller that
receives only the string keeps the choice: the launch, `claudish init`, `profile add` and
`profile edit`. The two rows of one model have different specs, so they never share a React key.

What picking a row starts is decided by the launch, not the picker (`launcher/claude-launch.ts`):
`--model claude@<id>` is a monitor session on Claude Code's own login, and `--model
anthropic@<id>` a monitor session that claudish's proxy signs with the key
([settings-env.md](settings-env.md)). A profile tier is a role mapping, not a launch: `claude@<id>`
in a tier is the native passthrough for that role, and `anthropic@<id>` a proxied hop claudish
signs, metered.

**One readiness rule for every picker.** `pickerProviderReady` (`providers/picker-readiness.ts`)
answers for the OpenTUI picker's credential sweep (`PickerDataSource.probeCredentials`) and for
`getProviderChoices`, which the classic picker (`CLAUDISH_PICKER=classic`) and the profile picker
use. Nothing else enumerates provider readiness for a picker.

- Claude subscription: `hasClaudeCodeLogin()` (`auth/claude-code-login.ts`): a real
  `CLAUDE_CODE_OAUTH_TOKEN`, a `~/.claude/.credentials.json` not proven to hold no Claude login
  (`claudeFileLogin`, keychain.md), or Claude Code's macOS Keychain item, probed by attributes
  only, so no access dialog opens. An Anthropic API key
  never makes this row ready, because the Claude subscription is never signed with one, and the
  credential authority is not asked about `native-anthropic`.
- Claude API and every other provider: the credential authority's `isAvailable`. For `anthropic`
  that is a key present in the environment, the config, the Keychain (by enumeration, never read:
  [keychain.md](keychain.md)) or 1Password. When the focused provider is missing and declares
  `vaultKeyReadAtUse`, the hint row names where claudish looked, `looked in: env, config,
  Keychain, 1Password` (`lookedInHint`, `picker/ModelPicker.tsx`, from `keySourcesSearched`). A
  login-backed provider gets no such line: its missing state is not about those stores.

**One billing label for every picker.** `displayBillingOf` (`model-selector.ts`) answers `sub` for
a `SUBSCRIPTION_PROVIDERS` member and for `native-anthropic`. The OpenTUI row prints `SUB` from it
(`billingModeOf`, `priceLabel` in `picker/rows.tsx`), and so does `resolveProviderDisplayPrice` for
the classic and profile pickers. It is display only: `calculateCost` never asks it.
`native-anthropic` stays out of `SUBSCRIPTION_PROVIDERS` because the advisor prices its Claude
API-key arm through `calculateCost("native-anthropic", …)`, which must stay metered.

**Each row lists its own connections.** The Claude subscription row lists the mapped catalog
connections bound to `anthropic/claude-code-subscription`, the Claude API row those bound to
`anthropic/direct-api`. `servedByVendor` and `filterToServedByProvider` (`providers/model-catalog.ts`)
count only `routeStatus === "mapped"` entries, the thesaurus' definition of a connection; an
unmapped `aggregators[]` entry is not one.

## Never open without a terminal

`cli.ts` sets `interactive` whenever no prompt was given, which includes `claudish < /dev/null`,
a CI runner and a detached run. Measured before the fix: a piped bare `claudish` wrote 195
bytes of menu and a cursor-hide escape into stdout, then blocked until killed at 45 s.

`tui/runtime/should-open-picker.ts` holds the gate as two pure predicates that are exact
complements over runs that need a model: `shouldOpenPicker` and `requiresExplicitModel`. No
input can skip the picker silently AND keep the error quiet. Every reason a run needs no model
(`--monitor`, a native `--advisor` session, `--model`, profile tiers) lives inside the shared
`noModelConfigured`, never as an extra condition at one call site — a term on one gate only is
how the two drift apart. The test enumerates the full 32-cell grid.

## Testing a TUI here

- **A `<span>` outside a `<text>` renders an error page while the process exits 0.** Only a
  screenshot catches it, so visual changes are verified by capture, not by exit code.
- Captures run with `CLAUDISH_DISABLE_OP=1 CLAUDISH_DISABLE_KEYCHAIN=1` so they cannot raise a
  1Password or Keychain prompt on the desktop. That leaves few providers with credentials.
- `CLAUDISH_PICKER_FIXTURE=<name>` swaps in `picker/fixtures/fixture-source.ts` to force the
  states a live provider cannot be made to produce (a held credential sweep, a discovery that
  never lands, a timeout). It forges the OUTCOME, never the data, and is reached only through a
  dynamic import, so `bun build --compile` never bundles it.
- `picker/no-terminal-writes.test.ts` forbids `process.stdout.write`, `process.stderr.write`
  and `console.*` inside `picker/` and `tui/`. A write behind a live renderer leaves ghost
  cells OpenTUI cannot invalidate, silently — and `setStderrQuiet(true)` is not a defence, as
  it gates only `logStderr`.
- `picker/import-direction.test.ts` keeps OpenTUI out of processes whose stdout is a
  protocol: `tui/` never imports `picker/`, and `model-selector.ts` reaches `picker/` only
  through a dynamic `await import()`.
- `C.*` and `tokens.*` are read at render time; see `theming.md` for why a module-level
  snapshot takes the dark palette on a light terminal.

## The compiled binary

OpenTUI is pinned at `0.1.107` because `release.yml` builds with `bun build --compile`, which
requires it. A locally compiled binary on Apple Silicon is killed on launch (`Killed: 9`, exit
137) until it is ad-hoc signed — `codesign --force --deep --sign - <binary>` — the same step
`release.yml` runs. That is macOS, not claudish. Verified 2026-09-23: the signed compiled
binary draws the picker.

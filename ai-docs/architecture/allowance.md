> The allowance model for a multi-subscription account pool: the usage ledger, the pure model under `auth/accounts/allowance/`, the one `Strategy` interface behind `sticky` / `ebr` / `lookahead`, the tournament and its gate (the default stays `sticky`), every adversarial trace with its figures, gap alerts and their measured cost, and why alerts under `lookahead` simulate `ebr`. Read before editing `auth/accounts/allowance/`, `ledger/`, `allowance-service.ts`, the pool's `rank` hook, or a surface that prints the allowance.

# The allowance model

A Codex account pool (`accounts.md`) holds several subscriptions, each with nested windows: a
weekly (7d) one and a 5h one, sometimes more. The pool's selection policy picks an account per
request from the headers' used fractions alone. The allowance model adds three things on top:

1. **A forecast** of demand by local hour of week, and of when the pool will be blocked (a gap).
2. **Alerts** before a gap, with a remedy ("cut to 60 % of the current rate until Sat 09:00, or
   pause 14 h"), on the stderr notice, the status line and the mod band.
3. **Optional selection strategies** that spend the allowance that expires first. They are opt-in;
   the default stays `sticky`, because no strategy has passed the gate (below).

The design and its two review rounds live in the session that built it
(`dev-feature-allowance-model-20261023-211643-3bfa7bbb`, gitignored). This file keeps what must
outlive it.

## Shape

```
            ┌──────────────── PURE (no I/O, injected now, seeded PRNG) ────────────────┐
ledger rows │ allowance/  observe/observeAll → AllowanceState → forecast / plan /       │
 + snapshots│   choose / gaps / alertStep / alerts / trajectory / contributions          │
            │   strategies/ sticky · ebr · lookahead — ONE Strategy interface, driven by │
            │   simulate.ts for alerts AND by pool.ts for requests                       │
            │ allowance/sim/  vendor emulator, traces, tournament, oracle (SAME API)     │
            └────────────────────────────────────────────────────────────────────────────┘
 I/O shell:  ledger/ (writer, reader) · allowance-service.ts (process singleton: lazy state,
             memo, plans off the request path, alert cadence, alert file, notice, label)
 seams:      ComposedHandler attempts → ledger · pool.evaluate() → SelectOptions.rank
 surfaces:   claudish usage codex --forecast [--json] · stderr notice · status line ·
             MCP allowance_status → mod band
```

**Usage is counted in plain tokens.** (The Claude pool's model weighs them, see the end of this
section; what is shown is plain for both pools.) One token is one token: every input token, cached or
not, plus every output token (`cuOf`, `allowance/constants.ts`). The model's fields are still
named `cu`, but they hold tokens; the report's unit is `tok` (`tok/h` for rates). Each ledger row
keeps its vendor's own counts, and the sum follows the vendor's meaning of `input`: Anthropic's
`input_tokens` excludes cache tokens (total = input + cacheRead + cacheWrite + output), OpenAI's
includes the cached ones (total = input + output).

The price weights this replaced (cache read 0.1, cache write 1.0 or 1.25, output 4 or 5) were
dropped because the user reads tokens: a speed of `1.5M cu/h` named a unit no one could check, and
the vendor does not publish the weights its limit meter uses anyway. The trade-off: the model
learns each window's capacity W in tokens, so when the share of cache reads changes (a longer
context, a cache that misses more) a token buys a different share of the window, and the forecast
is off until W learns again from new readings. Two figures follow from plain tokens: a request's
worst-case cost is its context plus the output estimate (`requestCostCu`), and `lookahead`'s
switch cost c_s is the whole context (`switchCostCu`), an upper bound kept so its hysteresis still
weighs something (in plain tokens the old account would have counted those tokens too).

The Claude pool's model does weigh them (`claudeTokenWeights`: a cache read is a tenth of an input
token). Those figures are for the model only. An `HourBucket` keeps the plain count beside the weighted
one (`tokens`, absent where they are equal), `plainRateSpans` is `rateSpans` over it, and the report
sends it as `burn.tokens`, which the view shows. Measured on one pool, the same week read 25M weighted
tok/h beside an account column that added up to 123M per hour.

**Claude calibration needs coverage.** A Claude account's use is seen only where claudish can
attribute it: proxied requests, and Claude Code's transcripts while two `item-login` observations
of its login item bracket the account (at most 2 h apart). The model folds those observations into
runs per item (`AllowanceState.itemRuns`), and for the Claude pool a calibration span counts only
inside a run of its account. Measured on the live 8-account pool (2026-12-02): before the rule,
two accounts' 7d W came out at 4.3M and 16.4M cu, from usage that rose 6 points over 12:40–14:57
while claudish saw 1.0M cu of proxied requests (Claude Code spent the rest on its own login before
any `item-login` row existed). The account the observations covered gave 490M cu, matching
2.5G tokens per week measured by hand (50.1M tokens moved its 7d from 92 % to 94 % in 15.9
minutes). The small W made the safe pace 32k cu/h against a real 2-hour speed of 1.5M cu/h, the
"47 times the safe pace" of the panel. An account with no covered span has no W of its own, and
Claude rows carry no plan class to pool one from, so the forecast then assumes equal capacity in
account fractions.

**Only read time is covered.** The observations say which account was in use, not that its
transcripts were read. A run of the account is therefore cut to its login item's read interval
(`AllowanceState.readIntervals`, below) and to the closed days marked as read in full
(`AllowanceState.readDays`, "The mark of a full read" below) before a span is tested against it (`coverageOf`,
`calibrate.ts`, the one place coverage is computed); an item with neither covers nothing. The interval starts
anew after 48 h without a run, the mark lasts: with the interval alone every measured size was gone after a
weekend, and a pool of two plans counted the smaller one as a whole allowance until both were measured
again. The intervals are those of `readIn`, so a day with a record the ledger did not take sizes nothing.
Without the cut, a span over use still to be read has the window's full rise and part of its tokens, and
sizes the account too small, with no error anywhere. The service reads the intervals and the marks BEFORE the
ledger at a load, and at a refresh sets new ones only together with the rows they speak for: the
other order trusts time whose rows are not folded yet. The Claude evaluation's `inputsKey` carries the
sizes, since an interval that grows can change them with no new row. Codex has no gate.

**Accounts are sized by plan, from measurement only.** A Claude account carries a plan group:
its stored `rateLimitTier` (e.g. `default_claude_max_20x`), else its `planName`, lower-cased and
kept only when it matches `PLAN_GROUP_PATTERN` (`claude-plan-group.ts`). An account with no
measured β of its own takes the mean of its group's own measurements as quality `peer`, which sizes
it; Codex keeps its plan-class prior. While any read account is measured, every read account is
counted in tokens (`sizeViews`, `capacity.ts`): its own β, else a peer's, else the pool's median
measured β as quality `assumed`, an explicit assumption the report names per account
(`accounts[].sizing`). An assumed size never loosens `hardFull`: a nearly full window of an
assumed account is still full for a request. No size ratio between plans is written anywhere. On
Jack's pool (2026-12-04) one max_20x account measured 5.09G tokens a week, its six max_20x peers
took that size, and the one max_5x account was assumed at the same median until it is measured.

**Four rules keep a Claude account's size from drifting by 2x.** A read-only pass over the live
8-account pool (2026-12-06) found same-plan max_20x sizes from 276M to 663M tokens a week, from
four separate causes. Each rule below is pinned by `allowance/calibration-sizing.test.ts`.

1. *A run of unchanged readings keeps its first and newest point* (`applySnapshot`, `state.ts`).
   Claude snapshots arrive about every 2 minutes, unchanged ones included, so `READINGS_MAX` (512)
   held only about 17 hours. An account whose climb ended earlier was left with 512 copies of one
   value, no span, and a peer size: jack@ read 380M as `peer`. The fold now slides the run's last
   point forward when the new reading has the same used fraction, the same rejected flag and a
   reset within `EPOCH_TOL_MS`, so the cap bounds change points, not time. The constant is
   unchanged. After the rule jack@ keeps 249 readings, 9 spans and Σ|Δu| = 0.92, and is
   `calibrated` at 464M.
2. *The Claude pool fits no drift term* (`fitSpans`, `calibrate.ts`). η exists to absorb use
   claudish did not see. On the Claude pool a span counts only inside an observation run, so every
   use inside it was seen, and a fitted η is noise. It doubled one account: three covered spans of
   0.10 over 30.9M, 24.3M and 40.5M tokens, in 1.7 h, 1.5 h and 1.0 h, fitted 663M where
   ΣΔu/Σcu gives 319M. Where coverage gates the spans, β = ΣΔu/Σcu and `etaIdentified` is false.
   Codex keeps η.
3. *The open tail counts with the closed spans* (`windowCalibration`). The use since the last
   closed span was measured too, but it counted only when no closed span existed. It now joins
   the fit when its cu > 0 and Δu ≥ 2 quanta: a closed 0.10 over 36.1M plus a tail of 0.08 over
   35.0M sizes at 0.18 / 71.1M (395M), not 361M. Quality still counts closed spans only (3 for
   `calibrated`). With no closed span the tail alone is the ratio Δu/cu, unweighted, as before.
4. *Claude readings are whole percents, and a flicker sizes no peer* (`readingsFromSnapshot`,
   `quantumOf` in `state.ts`, `sizesPeers` in `calibrate.ts`). Claude's utilization is a whole
   percent (`QUANTUM_CLAUDE` = 0.01), but readings claimed quantum 0. With δ = 0 a 2-point,
   8-minute open span became a `coarse` β and entered the same-plan peer mean, dragging it down
   for an account mostly used elsewhere. Claude readings now carry 0.01, and the fold lifts a
   ledger row stored as exact to 0.01, so rows written before the change read the same. The peer
   mean (`pooled`) takes only an account whose fitted spans add up to Σ|Δu| ≥ `CAL_MIN_DELTA`
   (`WindowCalibration.evidence`). Such an account still sizes itself: "second", with one 0.02
   span, reads 276M `coarse`, but it no longer moves its peers. The 2·quantum epoch test
   (`startsEpoch`) and the plan digest step (`viewsDigest`) now use 0.01 for Claude, and no test
   moved.

**A thinned run still has a value at every time in it** (`readAt`, `calibrate.ts`). Rule 1 drops the
readings inside a run of unchanged ones, and κ, the 5-hour share one weekly share takes, pairs the two
windows by reading time (`coObserved`). While the 5-hour value rose and the weekly one stood still, the
weekly reading of that time was gone and the pair was skipped: 1.74 of 3.11 of 5-hour rise on a real
account, whose κ came out at 3.0. A window's value between two kept readings that read the same (the
state's own test, `unchanged`) is that value; between two that differ it is not known and the pair is
skipped. On a copy of that account's ledger (2026-12-28) κ is now 6.1, over the 512 5-hour readings kept, against 6.8 over
every reading written. Codex reads κ the same way, and the lost rise made its κ too small as well.

Before and after rules 1 to 4 on the same ledger copy (2026-12-06), weekly tokens of the 7d window:

| Account | Before | After | Evidence after |
|---|---|---|---|
| i@madappgang | 663M calibrated | 313M calibrated | 3 spans, Σ\|Δu\| 0.38 |
| jack@madappgang | 380M peer | 464M calibrated | 9 spans, 0.92 |
| erudenko | 361M coarse | 397M coarse | 2 spans + tail, 0.27 |
| passflow | 380M peer | 500M coarse | 2 spans + tail, 0.24 |
| second | 276M coarse | 276M coarse | tail only, 0.02 (kept out of the peer mean) |
| 10x ulta, erule.biz | 380M peer | 406M peer | none: the mean of the four above |
| 10xlabs (max_5x) | assumed | assumed | none |

**Purity is enforced, not hoped for.** Nothing under `allowance/` may import `node:*`, call
`Date.now()`, `Math.random()`, `process` or `fetch`, or import outside `allowance/` except
`../types.js` and `../policy.js` (only `request.ts`, `strategies/sticky.ts` and `sim/`).
`allowance/purity.test.ts` parses the import graph and greps the tokens. The point is that the
simulator, the alerts and the pool all drive the same code: a rule tuned in the simulator is the
rule that runs.

## The usage ledger

`~/.claudish/accounts/usage/raw/YYYY-MM-DD.jsonl` (one UTC day per segment, 0600, appended) and
`usage/hourly/YYYY-MM-DD.jsonl` (the rollup of one closed day, one atomic rename). One row per
attempt (`ComposedHandler`), with the account, the Claude Code session id (stored locally in full,
cut to 8 characters on every surface), the model, the
selection reason, the token counts and each window's reading. Rows are built **only** from numbers,
closed sets and pattern-checked identifiers (`ledger-row.ts`): the plan type maps to a closed
`PlanClass`, labels pass `ACCOUNT_LABEL_PATTERN` (a label may be an email: personal data, not a secret), a session id must match `^[A-Za-z0-9-]{1,64}$`,
a model id `^[A-Za-z0-9._:/@-]{1,80}$`, else `"other"`. No body text, no header text, no project.
That is why the ledger needs no redaction pass (`adapters.md`, sink table).

**Every provider of the account verb table writes rows** (`LEDGER_PROVIDERS`, pinned to
`accounts-cli/capabilities.ts` by `ledger-providers-contract.test.ts`):

| Provider | Writer | Account id | Label | Windows |
|---|---|---|---|---|
| `openai-codex` | `ComposedHandler`, one row per pooled attempt (`AllowanceService.record`) | pooled id or `legacy-codex` | the account's, pattern-checked | Codex headers |
| `native-anthropic` | `NativeHandler` through `NativeLedger` (`handlers/shared/native-ledger.ts`): a quota rejection or a refused stored login at once, the answer when its body ends | pooled id | none (null) | `anthropic-ratelimit-unified-*` |
| `antigravity`, `grok-subscription`, `kimi-coding`, `meta-muse-code` | `ComposedHandler`, one row per request it signed, once the request is over | `default` | none (null) | none |

`accountIdFits` refuses a pooled id for a single login and `default` for a pool, when a row is
built and when it is parsed. The single-login rows go through `AllowanceService.recordHistory`,
which never feeds an allowance model: they are history for `claudish stats`, nothing plans on them.
The Claude rows feed the Claude pool's model (below). Kimi Code's `KIMI_CODING_API_KEY` buys the same Coding
Plan as the device-code login, so a request it signs is counted as the account `default` too. No
row and no `StatsEvent` field carries a credential; the only label a row may carry is a Codex
account's.

`parent` (optional, the session pattern) is the Claude Code conversation that delegated the session
through the MCP server. The server resolves it once per `create_session` / `team` call
(`parentSessionForCall`) and hands it to each pane child as `CLAUDISH_PARENT_SESSION`, a launch var
(deleted from Claude Code's environment, never settable from an env file); the child's
`AllowanceService` reads it once, only when `isPaneChild`, and drops a value that fails the pattern or
equals the row's own session. The key is omitted when null, so such rows are byte-identical to older
ones; a rollup takes its group's first non-null `parent` without changing its key or id. The report
cuts it to 8 characters (`sessions[].parent`). A day compacted by an older claudish loses it.

Raw days are kept 30 days and unlinked only once their hourly file exists; hourly files 180 days.
A day with an hourly file has its raw segment ignored, which makes every crash point safe without
an index. The writer never throws; its queue holds 1024 rows and drops the oldest. The ledger is
written whatever the strategy (the forecast needs it); `CLAUDISH_ALLOWANCE_LEDGER=off` writes
nothing.

A row is filed by the UTC day of its own `at`, which is the attempt's OPEN time, and written when the
response body ends: a request open across midnight UTC lands in yesterday's segment minutes after
midnight, possibly from another process. The service's load reads rollups up to `handoff` (the
whole hour of now − 48 h) and raw rows after it, and its live tail (`createLedgerTail`) starts at
`utcDay(handoff)`: it follows exactly the segments the load reads raw. A tail left at its default
(the load's own day) never folds that late row, while a fresh process does (MTL-324, fixed in
14.10.1). Starting the tail at the 42-day history bound was rejected: it follows ~30 retained raw
segments, including compacted days that a fresh load reads from their hourly files, so live would
exceed fresh there and an unreadable old segment re-read from offset 0 could outrun the fold's
4096-id dedup. The remaining live-vs-fresh gaps (the handoff day's hours before `handoff`, days
compacted after the load) are compaction-timing cases, MTL-325.

### The Claude pool's rows

`report({provider: "native-anthropic"})` builds the Claude pool's forecast from four row kinds:

- `response`: the proxied requests (`NativeLedger`), as above. A row may carry
  `upstreamRequestId`, Anthropic's `request-id` header when it matches `^req_[A-Za-z0-9]{1,64}$`;
  the transcript feeder skips that request.
- `snapshot`: one per Claude usage read (`pool.report` on a `usage` report,
  `AllowanceService.recordSnapshot`), the windows only. It is the model's reading when Claude Code
  runs on its own login and no proxied response carries headers.
- `harness-usage`: Claude Code's own responses, read from its transcripts by the feeder
  (`auth/accounts/harness-usage/`): numbers only (request id, time, session, model, four token
  counts), one row per request id (`h:<requestId>`), attributed to an account only when two
  `item-login` observations of its login item bracket it, at most 2 h apart (else "Rows without an
  account", below). The feeder is started only by a Claude report, never in a pane child, at most
  256 MB or 2 s of reading a run, lines over 64 KB skipped ("Many transcripts", below). A transcript
  restarts at byte 0 only when its inode changed or it is shorter than its offset, never for a changed
  device number (a restart of the Mac changes it for every file), and one that would start at 0 but
  was last modified over 48 h ago starts at its end. A session a native `response` row
  names within a day is skipped: claudish proxied it and recorded it itself.
- `item-login`: which account Claude Code's login item held, and when: `read` (the switch screen
  and the account selector, each read of the item), `switch` (a completed switch, its exact
  moment) and `inbound` (a native request whose bearer the pool attributed, at most once a minute
  per item and account). The item is named by `fnvHex` of its binding key, never a path. They are
  no spend: the model folds them only into coverage runs (`modelEventOf`), and the attribution and
  `readSwitchFacts` (`switch-rule.ts`, the MCP render's held account) read them.

**Many transcripts.** When a run ends on its budget, the service starts the next one in the background
until everything is read, one loop at a time, one lock hold per run; the report does not wait for
them. These runs are one feed (`harnessFeed`) over one listing, made by its first run. The cost to
avoid is the listing: with 9,396 transcripts in 10,168 folders and a load average of 45, a feed that
listed them again for every run, synchronously, with its 2 s counted from before the listing, read
nothing in most runs and blocked the event loop for 0.9 to 2.9 s in each. One shared listing reads
the same 9.2 GB in 36 runs and 20 s, and a pass with nothing new takes 0.7 s.

- The 2 s start at the first read, which is always made. So a run reads on or settles a transcript
  whatever the time before it took.
- The listing is asynchronous, 16 calls at a time (`LIST_CONCURRENCY`), and made before the lock is
  taken: the lock has no heartbeat and goes stale after 60 s, so a hold covers the reading only.
- A transcript is settled once it is read to its end, waits for an observation, is gone or cannot be
  read, and no later run of the feed opens it again. Without this, transcripts that wait could spend
  every run's budget, and one that cannot be read would keep the loop going.
- Before a transcript is read it is looked at again, because another process may have read past the
  listed size. A cursor past that size is never moved back for a transcript that only grew.
- The lock is taken over after 60 s. A run paused for longer (the Mac slept) asks before each batch of
  rows and before the cursor whether the lock is still its own, and writes nothing more when it is
  not: another process reads the same records, and both copies would count. A repeated read asks before
  it replaces a day. Both are run again.
- A run that finds the lock held (`busy`) is followed by another one; the first run of a report is
  not, since the process that holds the lock is reading.

**The read interval.** `usage/harness-cursor.json` keeps, beside each transcript's offset, one
`read: {from, to}` per login item (`harness-usage/cursor.ts`, `readIntervals`): the time in which
every record of the item's transcripts was read. Only a run that read everything there was moves it.
`to` becomes the time the feed's listing began (a transcript that appeared or grew during the feed
holds later records only, and the next feed reads them), held just before the oldest record that
still waits for its next observation, and held where it was while a transcript or its folder cannot
be read; it never moves back. A config folder that is gone counts as one that cannot be read while the
cursor names transcripts of it (a disk not mounted, a folder moved), also when it goes away between the
listing and the reading; one no transcript was ever seen in is an empty folder, and a single transcript
deleted from a folder that is there holds nothing left to read. Neither lets a day the item counts for be marked as read again in full. `from` stays while the old `to` is at most 48 h back, else it is the
listing's time less 48 h (what the backfill reads). An interval never ends before it starts: where that
start would lie after a held `to`, the interval stays as it was, and one in the file that does is ignored. A run a budget, the lock or an error ended changes no interval, and a run over
some items keeps the other items' intervals and offsets. A record of a day already compacted is
skipped, and `from` then moves to that day's end; an unfinished run remembers such a skip in the
cursor's `skipped`, for the next finished one. Until then no day before the end of `skipped` counts as
read, though the interval still covers it (`readIn`, `day-read.ts`: the mark, the unknown hours and
the repeated read all ask it). The same holds for a record the ledger had no room for,
its day's raw file being at `RAW_DAY_MAX_BYTES` (`rawDayFull`): the transcript's offset is past the record,
so only a repeated read of the closed day brings it back. While that day still runs the interval
stays where it was, and the skip stays in `skipped`.
Known limit: any other failed write to the ledger (a full disk, a permission) loses its rows, and the interval moves on over them.
Known limit: a request whose records two feeds read keeps the tokens of the first part (0 of 10,330 real requests).

**Rows without an account.** When the last observation before a record names a pool account but the
record is not bracketed (the ends disagree, are over 2 h apart, or nothing followed), some account of
the pool spent it and which one is not known. It is written with `accountId: null`
(`dropIsPoolUse`, `attribution.ts`). Dropping it made the pool's rate and forecast too low. It adds
to the pool's demand (`rateSpans`, the forecast, the hourly chart) and the pool's API price, and to no
account's served tokens, size, week total or price. Compaction keeps it as a `harness-rollup` with a
null account. The usage store holds it under the empty account id (`UNKNOWN_ACCOUNT`; its key column
is NOT NULL, so no migration) and answers null; readers must never print that as an account. A record
whose end names a login claudish does not know, or with no observation before it, is still dropped.

An account claudish does not hold (Claude Code holds it, or ownership is unknown) is no target of
the forecast's selection (`AccountView.eligible === false`); the account Claude Code holds in this
process's item stays the active one, so the forecast does not leave it at once.

Compaction keeps `snapshot` rows as the last one per hour, provider and account, and rolls
`harness-usage` rows into `harness-rollup` rows per hour, account, session and model. `item-login`
rows are not kept in the hourly file: they stay in the raw segment for its 30 days and in the usage
store for 43. The attribution reads only the last 48 h + 2 h; the model's load reads them back for the
days it takes from hourly files (`missingItemLogins`), since without them no span of a compacted day
is covered and every restart would lose the sizes measured there.
Known limit: after a restart, days older than 48 hours have one percentage per account and hour, so an account used in short sessions is sized less exactly (the smaller plan 0.67 before and 0.83 after, the pool's total 7.67 and 7.83 accounts, the last day's pace 112.8 % and 115.1 %, on a real ledger).

**A day is compacted only once it is read** (`compactionPlan`, `dayReads` in `ledger-writer.ts`). A
record of a compacted day can never be written, so with a feeder cursor present a closed day waits
until every known login item's `read.to` is at or past the day's end. Known items are those the cursor
names (`read`, or a transcript's entry) and those the day's own `item-login` rows name; the rows are
parsed only for a day that passes the cursor's check. No interval counts as not read. After
`READ_WAIT_DAYS` (7) the day is compacted anyway. An item the cursor still names and no feed reads any
more therefore delays every later day, each by those 7 days. Without a cursor file nothing is waited for.

**Which login items a day needs** (`countedItems`, `harness-usage/day-read.ts`). Whether a day was read
in full is asked of fewer items than the wait above. An item counts for a day when the day's own
`item-login` rows name it, or when the cursor names a transcript of it and the later of its interval's
end and its last login row is at most `READ_WAIT_DAYS` before the day's start. When every item the
cursor names counted, a config folder used in one feed and never again made all days since then
unknown, for good. Now it makes unknown at most the days up to 7 days after its last reading, and a folder
with no transcripts only the days its logins name. A compaction asks the usage store for that last login
row and does not wait for another process that writes to it (SQLite's wait held the event loop for 5 s)
or recovers a corrupt file (2 s):
every item the cursor names then counts, and a day left without the mark for that is known by the read
intervals or read again. Where no item counts, one read interval over the
whole day says it was read, also when the cursor names no transcript; without one the day is unknown.
The same rule decides the unknown hours, the mark below and which days can be read again.

**The mark of a full read.** A compaction that found the day read by that rule ends the hourly file with a
`harness-read` row; one forced by `READ_WAIT_DAYS` before that does not. A closed day is complete when
it is read by that rule or its file has the mark (`ledger/hourly-mark.ts`). The mark is in the day's file and not in the
cursor because the interval starts anew after 48 h without a run, and an older claudish rewrites
the cursor without the keys it does not know. The reader takes the file's last line only, so asking
14 days costs 14 reads of at most 4 KB, cached by inode, size and time. An older claudish skips the row as an
unknown kind.

**A compacted day that was not fully read is read again** (`harness-usage/reread.ts`,
`replaceHarnessDay`). The feeder skips every record of a compacted day, so without this such a day
stayed low for good: one summary held 48M weighted tokens where the transcripts on disk held 911M.

- **Which.** The compacted days of the last `REREAD_DAYS` (14) with no mark and outside the
  intervals. With no cursor file, none.
- **When.** After a feed that read everything, in the background (`AllowanceService.rereadDays`), in
  runs of the feeder's budget under the feeder's lock, none while the feeder reads. Never in a pane
  child, and no report waits for it. What was read is in memory until the last run, so a process that ends
  before leaves nothing behind and the next one starts over.
- **Attribution** is the feeder's, over the item logins of that time from the usage store or the raw
  segments. A proxied request is left out by its request id and by its session; the summary's own
  `rollup` rows name the sessions once the raw segment is gone. A request the raw segment has as
  Claude Code's own is left out by its request id only: its session may have gone through the proxy
  later that day, and by session a rewritten day once lost use it already counted. When the logins seen
  since no longer say whose such a request is, it keeps the account of its raw row, or none.
  When the raw row holds more output tokens, or as many and more input, than a transcript cut short
  since, its tokens stay: a repeated read never lowers what a request was counted at.
- **Publishing.** Under `compact.lock`, the file's `harness-rollup` rows are replaced as a whole, every
  other line is kept byte for byte, unknown kinds included, and the mark (`reread: true`) ends it, in
  one atomic rename. The same transcripts give the same bytes.
- **Left as it is**, and tried again after an hour (`COMPACT_FAILED_RETRY_MS`): no item counts for the
  day, or one does whose transcripts are not among the roots; a folder of an item that counts for it, or
  a transcript of one written since the day began, cannot be read or is gone (an item that does not
  count stops no day: one deleted config folder once stopped them all); Claude Code keeps the transcripts
  of an item that counts for it for less time (`cleanupPeriodDays`, 30 days
  by default, `claudeCodeTranscriptDays`); a request the raw segment names is in no transcript; the login
  of one of its requests the raw segment does not have is not observed again yet (`attributeAt` answers `"wait"`); or,
  with no raw segment, there would be fewer requests than before, no login was observed that day, or
  the summary has a `native-anthropic` rollup without a session. Such a rollup is requests claudish
  proxied that nothing left on disk names, so their transcripts would be counted a second time.
- **Known limit.** A request that arrives late for a day already marked complete stays out of that day:
  the mark says the day was read, so it is neither unknown nor read again.
- **Known limit.** Of two raw rows of one request with different tokens, a repeated read compares the last; the model counts the first.
- **In slices.** Rows are parsed and serialized `COMPACT_SLICE_ROWS` at a time with a yield between
  them. On 13 real days (23.7 GB of transcripts) one unsliced day blocked the event loop for 434 ms;
  on a synthetic day the longest block went from 692 to 71 ms, with the same bytes written.

**A reread day is read from its hourly file.** Its raw segment, kept 30 days, still holds the partial
figures. So the model's load takes the harness use of a day with `reread` from the hourly file, also
inside the last 48 h it otherwise reads raw, and a model loaded before the day was read again, by
any process, is loaded anew at its next refresh. Until that load is done the day stays unknown in that
process, whatever the file's mark or this process's read interval says, and with no cursor file yet
(`markUnknown`, which reads each day's mark once: a file replaced between two reads once passed as known): a request in flight puts the load off, and the
old partial figures were once shown as complete meanwhile. The old model answers while the new one loads.

**Unknown hours.** Every hour of a day that is not complete is unknown, and so are the hours of the
day in progress from where the reading stopped once that is over `USAGE_READ_FRESH_MS` ago
(`unknownSpans`). The service sets them as `AllowanceState.unknown`; the pure model leaves them out of
the tokens and of the hours in every rate, and out of the demand profile, level and variance, as it
leaves out a censored hour (`allowance/unknown.ts`). Before the first recorded hour nothing is
unknown. Only the Claude pool has them. An item that counts for a day and that this process has no
transcripts of keeps the day unknown: its use may be missing.

## The forecast history and its outcomes

What the forecast predicted is kept beside what really happened, so the prediction can be measured.
The pure part is `auth/accounts/forecast-history.ts`; the ledger stores its two row kinds and the
stats pipeline sends its two events. Both read only the one trajectory the panel draws
(`report.trajectory`), never `paceForecast`, the alerts' own runs or the slower scenario.

**`forecast` rows** (`forecastRowOf`): `at`, the horizon start (`forecastAt`, else `generatedAt`),
the next account (the first switch away from `trajectory.startAccountId`), that switch's usual /
soonest / latest times, the first gap's start and length in minutes (`trajectory.gaps`), the
week's unused share (`trajectory.weekUnused.unusedShare`), the strategy the trajectory simulates
(`alertModel`, else `strategy`) and the path count. A row is written only when it differs
materially from the LAST WRITTEN row (`materialChanges`, `shouldWriteForecast`), any of:

| Change | Threshold (named constant) |
|---|---|
| the next account | any change, including to or from none |
| the usual switch time | moves by more than max(`SWITCH_MOVE_MIN_MS` 15 min, `SWITCH_MOVE_SHARE` 10 % of the time until it as last written); appearing or disappearing |
| a gap | appears or disappears, or its length moves by more than `GAP_MOVE_MS` 15 min |
| the lost share | moves by more than `LOST_SHARE_MOVE` 5 points; appearing or disappearing |

The first forecast is always written (`first`). The 10 % is of the time until the switch as the
last row predicted it, so a move is judged against what was said, not against itself.

**`outcome` rows** (`outcomeRowOf`), at each real switch (the follow commit: `auto`; a manual
switch: `manual`): the time, from, to, the kind, and per look-back of 1 h, 6 h and 24 h
(`OUTCOME_LOOKBACKS_MS`) the forecast current then (the latest written at or before it): its time
error in whole minutes (real minus predicted usual; null when it predicted no switch) and whether
its next account is the one switched to. No forecast that old: null. `expectedMatched` compares
`to` with `lastFollow.expected`, the account the screen's forecast expected. An automatic
switch's row also carries its cause, `why` (`limit`, `maximum`, `threshold`, `return`);
a manual one, and every row written before the field, has none.

**`switch-refused` rows** (`recordSwitchRefused`, from the follow when the handoff refuses): the
decision time, from, to, the refusal's closed kind (`FOLLOW_REFUSAL_KINDS`) and the automatic
switch's cause. `state.json` keeps only the last five refusals and clears them at the next
switch; this row is what the switch history reads. Never read into the model.

Both kinds hold numbers, closed sets and pattern-checked ids only (`storableId`: the pool's id
pattern, `legacy-codex`, `default`; anything else, an email included, is stored as null).

**What is sent** (one `StatsEvent` field `event_kind`, `allowance.forecast` or `allowance.outcome`,
built by `forecastStatsOf` / `outcomeStatsOf` and passed to `recordStats`). One kind with a type
field rather than two kinds: both ride the one consent check, the one buffer and one branch of
`eventToLogRecord` (`allowanceLogRecord`), and share the pool fields; a dashboard splits them by the
record's body. An allowance record carries no `llm.*` attribute. Fields, all optional, each pushed in
`allowanceLogRecord` and listed in `stats-otlp.test.ts`'s exhaustive table: the provider, the pool
size, the next / from / to account as its 1-based POSITION in pool order with its plan's closed
bucket (`planBucketOf`: free, pro, plus, max, team, business, enterprise, other, unknown), the
switch times and gap as whole minutes from the event, the lost share, the strategy, the path count,
the changes that triggered the row, the switch kind, each look-back's error and match, and
`expectedMatched`.

**Never sent:** an account id, a label, an email, an organization, a plan's own text, a session id,
an absolute time other than the record's own timestamp. The local rows keep the pattern-checked
ids; the events replace them by positions.

**Consent:** the events follow the stats setting (`stats.enabled`, `CLAUDISH_STATS`): off sends and
buffers nothing; the ledger's rows are kept either way.

## The usage store

`auth/accounts/usage-store/usage-store.ts`: one SQLite file, `usage/usage.db` (bun:sqlite, WAL,
`synchronous = NORMAL`, 0600), DERIVED from the ledger. The ledger stays the source of truth:
nothing is written to the store that is not first a ledger row, and `rebuildUsageStore` builds it
again from the raw and hourly segments.

**Tables** (schema version in `schema_migrations`; `MIGRATIONS` is append-only, an entry is never
edited once shipped):

| Table | From | Kept |
|---|---|---|
| `usage_hourly` | per (file day, origin, provider, account, hour, source `proxy`/`harness`): requests and the five token counts (input, cacheRead, cacheWrite, cacheWrite1h, output) | 180 days |
| `forecasts`, `outcomes`, `switch_refusals` | the validated row as JSON, MIRRORED (still written to the ledger); validated again on read, so a rewritten file passes nothing on | 180 days |
| `written_ids`, `proxied_sessions` | the transcript feeder's dedup facts | 8 days |
| `item_logins` | item-login rows (the feeder's attribution, the switch history's moves, the model's load) | 43 days |
| `ledger_files` | per raw day the byte offset consumed; per hourly-only day its size | |

Numbers, closed sets and pattern-checked ids only: every value comes from a ledger row that passed
its schema.

**Feeding.** Pull, not push: `usageStore(env)` opens the process's one connection and syncs before
it answers. A sync takes `BEGIN IMMEDIATE` per day, re-reads the day's offset inside the
transaction, consumes the complete lines after it and moves the offset in the same transaction, so
the proxy, the screen, the background switcher and every team pane may sync at once and each line
counts once (`usage-store.test.ts` runs three writer processes). A request the ledger holds twice (two
feeds wrote it, one after losing the lock) counts once by its id, as in the model and in a day's summary. Known limit: in a new database, two equal
rows of a day over 8 days old that fall into two passes count twice, since ids are pruned between them. A partial trailing line waits for
the next sync; a segment that shrank is counted again from byte 0. One sync consumes at most
`SYNC_MAX_BYTES` (32 MiB), and `usageStore` runs up to eight, so a first build completes in one call.

**One origin per day.** A day's usage comes from its raw segment whenever the store has seen that
segment, and from its hourly rollups only when the raw segment was already gone at the first build.
When retention unlinks a raw day later, the store keeps its raw-origin rows: the rollups are never
added on top. Rows carry their file's day so a day resets as one unit. The exception is a day whose
transcripts were read again: its harness usage is dropped and taken from the hourly file
(`syncRereadDay`), its proxied usage stays from the raw segment. No migration: `ledger_files` then has the
day under both kinds.

**Never fatal.** A file SQLite calls corrupt (`quick_check`, `SQLITE_CORRUPT`, `SQLITE_NOTADB`) is
moved aside to `usage.db.corrupt` under `usage.db.lock` and rebuilt; a missing file is rebuilt; a
schema NEWER than this build is left alone and the caller reads the ledger (an older claudish beside
a newer one must not destroy the newer tables). Opening a new file from two processes at once can
answer `SQLITE_BUSY` without calling the busy handler (the journal-mode change), so the open
retries busy answers for `BUSY_TIMEOUT_MS`. A test with `NODE_ENV=test` and no
`CLAUDISH_ACCOUNTS_DIR` never opens a store.

**Readers.** The transcript feeder (`ledgerFacts`) reads its item logins, written ids and proxied
sessions from the store instead of parsing three days of raw ledger at every report; the forecast
history (`recordForecast`'s first read, `recordSwitchOutcome`) reads `forecasts`; the switch
history reads `usage_hourly`, `item_logins`, `outcomes` and `switch_refusals`. Each falls back to
the ledger when `usageStore` answers null.

**Not a reader: the model's load.** `load()` still folds 42 days of hourly files plus 48 h of raw
rows. The model folds sessions, models, exact response times and snapshot readings; the per-account
hourly aggregates hold none of those, and feeding them would change calibration and contributions.
After the load the model tails the ledger, so a refresh never parses it again. The one thing the load
takes from the store is `item_logins`, for the Claude pool and the days it reads from hourly files,
which hold none; the raw segments still on disk stand in when the store cannot be read. An
observation in both sources is folded once. The 43 days are the 42 the load reads and a day.

**Measured** on a copy of the author's ledger (44 MB raw over 30 days, 8 accounts, 2026-12-06):
first build 357 ms, a sync with nothing new 1.5 ms, the feeder's facts 14 ms against 101 ms for
its raw read (the same 51,349 ids and 4,372 logins). A report in a long-lived process went from
860-930 ms to 470-520 ms; the feeder's part from 155-208 ms to 14-22 ms. What remains is
`buildReport` (`contributions` about 370 ms, the trajectory about 280 ms), CPU over the folded
state, not the ledger.

**Not a reader: the API price.** The report's `apiPrice` (what the Claude pool's last 7 and 30
days would cost on the metered Claude API, `api-price.ts`, read by `AllowanceService.apiPriceNow`)
and each account's `apiPriceWeek` (the same rows' last 7 days grouped by the account that served
them, `apiPriceByAccount`, read by `apiPriceByAccountNow` from the same read) need each row's MODEL, and `usage_hourly` keys by provider, account, hour and source only. It
reads the ledger instead (`readLedger`, 30 days: hourly files for compacted days, raw segments for
the rest), at most once per 10 minutes. A request a raw segment holds twice counts once, its first row. Adding a model column means a new migration AND a
re-derivation of every day already consumed (offsets have moved past those lines), which the
append-only `MIGRATIONS` cannot do without resetting the raw-only tables. Prices come from the
cloud models catalog's `anthropic/direct-api` connections per model; a tiered connection at its
first tier; cache writes, the one-hour writes included, at the connection's published cache-write
price when it has one; when it has none (as of generation 2026-12 no Claude model's connection
publishes `cachedWrite`), at Anthropic's published prompt-caching multiples of the input price:
a five-minute write at 1.25 × (`CACHE_WRITE_5M_INPUT_MULTIPLE`), a one-hour write at 2 ×
(`CACHE_WRITE_1H_INPUT_MULTIPLE`). The ledger keeps the one-hour writes apart (`cacheWrite1h`,
recorded from the transcripts' `cache_creation.ephemeral_1h_input_tokens` and the proxy's usage),
so the split is priced, not assumed. Cache reads stay at the catalog's price. A model the catalog
does not price counts as `unpricedTokens` and adds nothing. The screen draws only the per-account week: LEFT NOW's
`API $/WK` column (`usdText`: cents under $100, whole dollars with separators from there; unpriced
tokens add nothing and carry no mark, so the figure is the priced part alone; a dim `–` where nothing of the account was priced), read by
`view-of-report.ts` from `accounts[].apiPriceWeek`. With per-account figures every account carries
one (no use in the week: `usd: null`). The column is the first a narrow screen drops
(`LEFT_RUNGS`), before THRESHOLD and USED/WK (the tokens each account served in the last 7 days). The pool-wide `apiPrice` stays in the report for its
other readers and is not drawn: a pool line under SPEED read as noise.

## The background forecast

`auth/accounts/background-forecast.ts`. The process holding the switcher lease (`switcher.ts`,
`SwitcherOptions.background`) builds the Claude pool's report every `BACKGROUND_FORECAST_MS`
(5 min) and once on taking the lease, and writes it to `usage/latest-forecast.json` (0600, atomic,
`{v, computedAt, build, report}`). A launch builds it through its own allowance service; the auto-switch
screen through the panel's report. A run is skipped while a request of the process is in flight
(`idle()`: the build holds the event loop for about half a second) and while the latest file is
younger than 90 % of the period (another process wrote it).

`build` is the writer's `buildIdentity()`: the claudish version plus the entry file's size and
mtime (the version alone when the entry cannot be stat'ed, as in a compiled binary). A file another
build wrote, or one with no `build`, reads as absent, both on the screen and in the lease holder's
fresh check: after an upgrade an older process still holding the lease had written its old
calculation (every account 349.6M/wk), and the new screen drew it until the next run replaced it.

The screen draws the latest forecast at once when it is at most `LATEST_FORECAST_MAX_AGE_MS` (11
min) old: reading and checking it against the report schema took 1-2 ms where building one took
482 ms. Its title says the age (` · forecast 3m ago`). `u` asks for a fresh one: the next panel is
built in the screen and written as the latest (` · forecast updating…` until it lands). With no
recent latest file the screen builds its own and writes it.

## The switch history

`auth/accounts/switch-history.ts` (data) and `allowance-panel/history.ts` (lines): the screen's
`h` view over the last 7 days, `d` for 14. Lanes per account from `usage_hourly` (both sources,
each token counted once, `plainTokens`), an `active` row of the account that served most per cell,
the `switch` row, and a table of tokens per account per day.

A switch is a move of a login item between two consecutive item-login observations. Its cause comes
from the outcome row of the same target at most `MATCH_MS` (10 min) away: the row's `why`, `auto`
for an automatic row without one, `manual`. A move with no outcome row is `claudish` when the
item-login row says claudish made it (cause `switch`), else `outside` (`?`, no claudish record:
`/login` in Claude Code, or an older claudish that wrote no outcome rows). Outcome rows without an
observed move and every `switch-refused` row are switches too.

Hours whose use is not known come as time spans in `unknown` (absent when there is none), by the rule
of the allowance report. Their cells have the dim `NO_DATA_MARK` (`╌`) in `active` and in every lane,
the table prints `no data` for a local day with any of them, and the legend explains the mark.

## The `Strategy` interface

```ts
export interface Strategy {
  readonly name: StrategyName | "governing-fefo" | "water-fill"; // the last two: sim baselines only
  plan?(input: PlanInput, cfg: AllowanceConfig): Plan;            // pure; may be expensive; NEVER on the request path
  needsReplan?(plan: Plan | null, input: DecisionInput, cfg: AllowanceConfig): boolean; // pure, cheap
  decide(input: DecisionInput, plan: Plan | null, cfg: AllowanceConfig): Decision;     // pure, O(accounts × windows)
}
```

| Strategy | `plan` | `decide` |
|---|---|---|
| `sticky` (default) | none | the REAL `policy.ts` `selectAccount` with no `rank`: the one switching rule below. The simulator calls the production function. |
| `ebr` | none | the usable account whose BINDING window resets first, then config order; a live thread stays put for `SWITCH_DWELL` (30 min) after its last switch |
| `lookahead` | an event-branching, depth-bounded (4) search over account SEQUENCES, branching at every reset, demand step and the thread's expected end; branch-and-bound, 4096-node budget | the plan's best first account, switching only when the gain is at least `SWITCH_HYSTERESIS` (2) × the switch cost (the context rebuilt as cache writes); `sticky`'s decision whenever the plan is stale or absent |

**No rule is claimed optimal.** Two review rounds each built a trace that beat the rule of the
time (R1 beat first-expiry-first; gpt #1 beat the fixed-prefix look-ahead). Online selection over
nested, resetting, partially observed windows has no known closed-form optimum. The tournament is
the only judge.

The ranker is total: `pool.evaluate()` passes `rank: safeRanker(...)` only when the strategy is not
`sticky` and no pin applies, and the ranker DECLINES (sticky decides) whenever the model is not
loaded, the plan is stale, or anything throws. A plan is never computed on the request path; a
stale-plan request is decided by `sticky` and counted (`staleDecisions`).

`strategy` is set by hand in `~/.claudish/config.json` at
`subscriptionAccounts["openai-codex"].strategy` or `subscriptionAccounts["native-anthropic"].strategy`;
`account status` prints it.

**The Claude pool under a ranker.** The proxy's selection is the same code for both pools: a
`strategy` other than `sticky` passes `rank` (`pool.evaluate`), and the ranker's choice wins over the
sticky rule; a ranker that declines leaves priority fill (the highest usable account in the order,
stay when every account is over). The switch screen's next account
(`nextFollowTarget`, through `switchFactsOf` and the live follow) takes the same ranker, built by
`AllowanceService.followRanker`: the screen is not on the request path, so a planning strategy with no
pool plan yet gets one made there first, and the screen names the account the proxy's plan would
(`strategy-follow-target.test.ts`). Under a ranker the proxy may serve from another account while the
one Claude Code holds is still under its switch-at; the login follow still moves Claude Code's login
only when the held account is spent.

### The one switching rule (`selectAccount`, every provider): the soonest refill first

The goal is that no allowance is thrown away at a refill while another account carries the load:
among the accounts that can serve, the one whose week refills soonest serves first. The pinned
order decides only between accounts that refill together.

Over generic windows (a short one up to 6 h, a period one: a week or a month; each optional):

1. **The order** (`switchOrderCompare` in `policy.ts`, the one place it is decided; the proxy's
   selection, the follow's `nextFollowTarget`, the follow child's and the proxy trigger's return
   check (`ranksBefore` → `ranksAhead`), the MCP switch rule and the forecast's `sticky` fill all
   call it). First the account whose weekly window (its longest live window of a day or more)
   refills soonest; refills within `REFILL_TIE_MS` (one hour, the grain the vendor resets on: two
   readings of one hourly refill differ by milliseconds and must never swap two accounts) are a
   tie; an account with no weekly reset known goes after every account with one. The tie is broken
   by the priority order: the pinned one (`subscriptionAccounts.<provider>.priority`, written by
   `setPriority` in `priority.ts`, a permutation of the enabled accounts); else the measured one
   (most weekly allowance first, `priority-measured.json`, written after each report); else config
   order. An enabled account the order does not name goes after every named one; a named id that
   is no longer configured is ignored. Clearing the pin (`setPriority(…, null)`, the screen's reset
   key) goes back to the measured order. The priority order alone (`order: "priority"`) is kept
   for the tournament's comparison only.
2. **Fill.** Each request takes the first account in the order with every live window under its
   switch-at (the account's own maximum, else the pool's value per window, else its one value, else
   99 %: 1 − the whole-percent reading quantum, for every provider). An account that cannot serve
   (spent at its switch-at or maximum, needing a login, excluded) is skipped as before.
3. **Hand over and return.** When that account reaches a switch-at on its short or period window,
   the next usable account in the order serves. When an account ahead in the order can serve again
   (its short window refilled), the next request goes back to it: the one preemption, at the cost of
   one cache rebuild per live session. It never returns to an account that refills later than the
   one in use. The screen's live follow (`liveFollowStep`, `why: "return"`) and
   the proxy's follow trigger (`followTriggerDecision`, `ranksBefore`) move Claude Code's login
   back the same way; the follow child accepts a held account that still serves only when the
   target comes before it (`followDecision`). **Never away from the user's pick**: an account the
   user chose by hand (`state.json` `manualPick`, `manual-pick.ts`: the selector, `switch claude
   <account>`, the screen's `use now`, or a login Claude Code got by itself that the follow
   adopted) is not left for a return while Claude Code holds it and it still serves; all three
   checks above refuse the return (`pickHolds`). A spent pick is still left (limit, maximum,
   switch-at), and every switch claudish makes on its own clears the pick (`withSwitchCompleted`
   without a pick). The forecast starts from it the same way: while Claude Code holds the pick,
   `configFor` passes it as `keep`, and the fill stays on it while it serves (`selectAccount`'s
   `keep`), so the next-switch strip never shows a return the follow would not make. Without a pick, the return happens as before.
   This was built after a return moved Claude Code's login off an account the user had just chosen,
   within a minute.
4. **Nothing usable**: stay on the account in use while no window of it is at 100 %, else on the
   account the harness's own login serves; else none. Never the least full.

**Gap-aware, measured and not shipped.** A mode that ranked by the soonest reset while the forecast
(a run under priority fill) gave a gap probability of 0.5 or more this week was built and compared
on 2026-12-06 (`ai-docs/reports/claude-pool-strategy-tournament-20261205.md`, § Gap-aware priority
fill). The forecast did not see the heavy-load gaps coming (pGap ≤ 0.07 in the 24 h before each,
0.30 at the gap hour), so the mode turned on only under over load, where it made the gap longer.
It was removed; plain priority fill is the rule. `expiry` and `config` remain as simulator
contestants only (`AllowanceConfig.selectionOrder`).

**The measured order.** `weeklyAllowance(view)` (`allowance/weekly.ts`) is the governing window's
size `1/β` scaled to seven days, from the account's own calibration or a same-plan peer's; an
assumed size or a prior does not rank. cu is weighted tokens for the Claude pool
(`cfg.tokenWeights`): each token type at the ratio of its catalog price to the input price on the
Claude API connections (`claude-token-weights.ts`, the median over the priced connections; a cache
read is about 0.1, a write 1.25, output 5), and the one-hour cache write (`cacheWrite1h`, recorded
by the transcript feeder and on proxy response rows as `cacheWrite1hTok`, each only when non-zero) at its own weight once the catalog prices it. Two accounts swap places
only when the gap exceeds both estimates' uncertainty (`measuredOrder`), so the order does not flip
as readings arrive. Fitting the type weights from usage deltas is identifiable only when the type
mix varies between spans; on the owner's ledger (96–98 % cache reads everywhere) it does not, so the
catalog ratios stand.

**The report** carries `accounts[].weeklyTokens`, `priority` (1-based place), `priorityPinned`,
and `unusedDays` (whole days since the account last served; the ledger's age for one that served
none). It carries no count of accounts needed this week: one drawn path's count disagreed with the
LOST column, which reads every path.

**LOST** (`accounts[].lostAtReset`, p50 over the paths; the table's LOST cell and the week chart's
`−N% lost` tag read the same value) is in points of the whole weekly window, the unit of 7D LEFT:
the share that refills unused, LEFT − (1 − mark) − the drain before the refill, floored at 0. The
reserve above the switch-at mark is kept on purpose and never counted as lost: 81 % left at an
80 % maximum, untouched, is −61. It was a share of the mark until 2026-12-10 (that account read
−76 next to 81 % left with nothing used, which read as 5 points of use).

The earlier rules stay selectable in the simulator only (`AllowanceConfig.selectionOrder`):
`expiry` (stay, then the earliest period reset; the 15.0.0 candidate measured in
`ai-docs/reports/claude-pool-strategy-tournament-20261205.md`) and `config` (stay, then config
order). The retired pool-level `preferred` account is migrated once to the head of a pin
(`migratePreferred`, on read and on the first account-list write); `claudish account use` /
`switch codex <account>` now moves the account to the head of the pinned order.

## Adversarial traces, with their figures

Served tasks. Hand figures were derived in the design and re-derived by `sim/oracle.ts` (exact
search, ≤ 12 requests × 3 accounts). The first tournament (below) executed every row and matched.

| Trace | Shape | sticky | ebr | lookahead | governing-fefo | oracle |
|---|---|---|---|---|---|---|
| R1 | A: 7d rem 2 (R h10), 5h rem 1 (R h5); B: 7d rem 2 (R h20), 5h rem 1 (R h1); order B, A; tasks at h0, h2, h3 | 3 | 3 | 3 | **2** | 3 |
| gpt #1 | A: 7d 2 (R h10), 5h 1 (R h2), 1h 1 (R h0.5); B: 7d 2.2 of 20 (89 % used), 5h 1 (R h1); tasks h0–h3 | 4 | **3** (gap h2→h6) | 4 | 3 | 4 |
| opus H1 | A: 7d 1 of 2 (R h100), 5h 1 (R h1); B: 7d 2 (R h5); tasks 1 at h0, 1 at h1, 3 at h50 | **4** (gap h50→h100) | **4** (gap h50→h100) | 5 | 5 | 5 |
| opus "choose" | X, Y, Z each with one 7d unit expiring at h1/h2/h3 and a fresh unit after; tasks at h0, h1, h2 and three at h10 (numbers built in step 2; the review gave none) | **4** (gap h10→h169) | 6 | 6 | 6 | 6 |

Gap and decision traces (every deployable strategy passes):

| Trace | Shape | Result |
|---|---|---|
| R2 | two weekly accounts, demand at 21 and 15 cu/h | 21: gaps [h9, h10] [h14, h100] [h104, h124]; 15: [h19–20, h100] [h106, h124]; CRITICAL on the long gap under every strategy (a short first gap never hides a long later one) |
| R3 | a 5h reset 1 min before the weekly reset | no switch onto the residual window (deliverable 0.0503) |
| gpt #8 | remaining 0.1, R h100, external drift 0.02 W/h, zero local demand | gap [h5, h100]; CRITICAL; remedy `not-addressable` / `external-use` |
| opus M4 | two disjoint 7d gaps (30 h at h20, 31 h at h60) whose lengths alternate between evaluations | one episode, one raise, no re-announcement |
| sliding release | a sliding 5h window releases each charge L later | remaining 0.6 at bucket 5 |
| window retired by complete snapshots | `observeAll` | 3 of 3 expectations hold |
| stripped headers | a response with no usable snapshot | the head stays 0.4 at h0; its 2000 cu still count as demand |

How to read opus H1: `ebr` spends A's only weekly unit at h0 (A's 5h binds first), so 3 tasks at
h50 meet one account: a 50 h gap until A's weekly reset. `lookahead` serves h0 and h1 from B, which
refills at h5 with nothing wasted, and serves all five. This is also the trace that shows why the
alert model must be the deployed strategy (next section but one).

## The tournament and its gate

`bun run sim:allowance` (`allowance/sim/cli.ts`) runs every contestant behind the one interface,
`sticky` as the real `selectAccount`, `ebr` and `lookahead` as the real `selectAccount` with `rank`
= the real `choose`. Every contestant sees only the rows a vendor emulator emits and its own
`observe` state; plans land `PLAN_LATENCY` late, as in production. Scenarios are a named list:
every adversarial trace; each demand profile (`steady`, `bursty`, `weekday-heavy`, `refactor-day`,
`over-subscribed`, `external-drift`) on two accounts whose weekly resets are 26 h apart; and
balance, size and window-semantics variants.

A contestant replaces `sticky` as the default only when ALL of these hold, per scenario, on paired
seeds: (1) every adversarial trace serves at least sticky's figure and the oracle's on R1, gpt #1
and opus H1, and every alert trace gives its expected result; (2) unserved cu ≤ sticky's at median
and p95, strictly lower on one `2× offset 26 h` steady or weekday-heavy; (3) demand-weighted blocked
hours ≤ sticky's; (4) waste is a tie-break only; (5) switches ≤ 1.2 × sticky + 1 per day; (6) on
`over-subscribed`, median WARN lead ≥ 24 h, false alarms ≤ 10 %, flaps 0 with clears > 0, missed
gaps 0; (7) plan time and `staleDecisions` reported. A trace found later joins `adversarial.ts` and
the gate reruns; a default that then fails goes back to `sticky` in that release.

**First result** (`ai-docs/benches/allowance-sim-2026-10-24/`, a smoke run of 1 seed × 7 days, not
the gate's 10 × 28): `lookahead` matches the oracle on every served trace; `sticky` loses opus H1
and opus "choose"; `ebr` loses gpt #1. On realistic scenarios the smart rules LOSE to sticky in most
cases:

| scenario (2 accounts) | sticky unserved Mcu | ebr Δ | lookahead Δ |
|---|---:|---:|---:|
| weekday-heavy · offset 26 h | 2.81 | −1.36 | −0.23 |
| over-subscribed · offset 26 h | 24.78 | −2.32 | −1.37 |
| steady · offset 26 h | 0.64 | +0.64 | +0.69 |
| steady · balanced | 0.64 | +0.64 | +0.81 |
| external-drift · offset 26 h | 0.87 | +0.60 | +0.87 |
| refactor-day · offset 26 h | 13.16 | +0.62 | +0.69 |
| weekday-heavy · 1 account | 1.53 | 0 | 0 |

Neither passes. They win where staggered resets meet real pressure and lose at moderate demand:
they switch to spend expiring allowance, pay the cache rebuild, and the moved demand then meets the
other account's tighter 5h window. Two suspected causes, to test before any tuning: forecast error
(22–40 %, and the plan stale on 4.6–8.9 % of `lookahead` decisions), and a simulated rebuild cost
above the model's prior. **The default stays `sticky`.** Next: the gate run (10 seeds × 28 days)
and a replay of the real ledger.

## Gap alerts

`alerts.ts` simulates demand `ρ·f_h` (the forecast's own factors, of the hour of the week, or of the
hour of the day for the Claude pool, at the long and the short burn rate) through `simulate` and returns every blocked run. WARN: a 7d gap ≥ 12 h starting within
72 h at both rates; CRITICAL: ≥ 24 h within 24 h. Entry needs two consecutive true evaluations,
exit two below the clear threshold for a hold time; a refire guard keys on the gap at raise, and
episodes are matched against every gap (opus M4). Monte Carlo paths (demand paths plus capacity
draws, one path set for every level) give `pGap` and the p10/p50/p90 of the gap's start, end and
length; the remedy is a scan over cut fractions and pauses. The evaluation runs every 5 minutes
off the request path, in slices (`alertsSliced` yields after each simulation), outside the lock on
`allowance-alerts.json`; the compare-and-set winner announces a transition once across processes.
A `GapEval` and the Monte Carlo payload are reused while their inputs key holds: the key holds each
burn rate at 1/8 octave (`rateBin`), because the open hour moved the short rate every minute and
the reuse never happened.

**The safe pace** (`burn.sustainable` in the report, `paceScan` in `alerts.ts`) is reported
whenever the status is `ok`, not only under an alert: the highest rate ρ whose `ρ·f` has no 7d gap
≥ 1 h over the alert horizon H, the remedy's own criterion. Under an active alert the shell takes
the top remedy (`cutToFraction × burn.long`, 0 for pause / not-addressable), so the band can check
`cutToPercent / 100 × burn.long` exactly. Without one: a gap at ρ_L runs the remedy's cut grid on
ρ_L (`cutScan`, shared with `remedyScan`), so the value does not jump when the alert is raised;
otherwise the anchor is max(ρ_L, ρ_C), ρ_C the pool's refill throughput (Σ capacity / governing
length). Anchoring at ρ_L alone made a light user's decaying rate pull the answer down with it
(64 × a tiny rate). A clean anchor doubles to 64 × and bisects 4 times (≈ 6 %); a gapping one
bisects down towards ρ_L. At most 11 `gapsOn`, only on the report's evaluation (`opts.pace`), and
reused while `inputsKey` holds; the result is kept as φ = rate / ρ_L and reported as φ × the
report's `burn.long`, which also converts W/h to tok/h in `account-fraction`.

**The safe pace the report shows comes from the trajectory's own run (one prediction).** On the
drawn path, with its own capacity draws and demand draw (common random numbers), the demand is
scaled by k; `safeMultiplier` finds the highest k with no gap starting inside the horizon (from 1,
doubling to 64 while clean, else down from 1; then 6 halvings), and `burn.sustainable` is k × the
drawn path's mean demand per hour (`trajectory.safeRate`, tokens; in account fractions k × the week
rate). The SPEED rows compare each rate with it (`paceVerdict`, `row.ts`): `slow` under 0.6×
(`SPEED_SLOW_SHARE`, where the speed bar is blue; drawn in the warn colour, since allowance left
unused expires as a loss), `fine` from there to safe, `a bit fast` above, `too fast` above 1.2×.
The gauge's under side does not follow the verdict: it keeps its log steps. So while the drawn path has no gap, safe is at least that path's own rate. `paceScan`
above (a steady rate in one deterministic run over the alert horizon) now feeds only the alerts'
remedies, never the panel. Measured on the owner's ledger (2026-12-06): the steady scan said 16.0M
weighted tok/h ("too fast" at 20M and 37M) while the forecast, whose mean hourly demand equals the
measured week rate (13.07M model, 13.19M sampled, 13.06M measured), had no gap; from the drawn
path, safe is 21.1M (k = 1.11 on a path drawn at about 19M/h): 37M too fast, 20M fine, 13M fine.
The search costs 8 one-path simulations, about 8 ms against the trajectory's 250 ms.

**The alert model is the deployed strategy.** The design's first revision forecast with `ebr`
while selection ran its look-ahead: on opus H1 that raises a false 50 h WARN (ebr spends A's only
weekly unit; the look-ahead saves it), and hysteresis holding a0 where ebr would switch can miss a
gap. So `gaps`, `alerts`, the trajectory and the remedy simulate `STRATEGIES[...]`, the object the
ranker calls.

### Except under `lookahead`: alerts simulate `ebr`

Measured on a dense state (5 Codex accounts, 7d + 5h windows, 21 days of the over-subscribed
trace, this machine):

| | sticky | ebr | lookahead |
|---|---|---|---|
| first raised evaluation (WARN + CRIT, remedy) | 400 ms, longest slice 79 ms | 390–489 ms, longest slice 96 ms | **3 696 ms**, longest slice 187 ms (24 s unsliced before) |
| next 5-minute evaluations (payload reused) | 4–7 ms | 3–6 ms | 3–6 ms |
| nothing raised (gap evaluation only) | 6–22 ms | 1–16 ms | 197 ms |

Budget: ≤ 0.5 s per evaluation. One `lookahead` `simulate` costs 50–70 ms here because it replans
hourly over up to 216 buckets, and the remedy scans alone are ~20 simulations, so no path count
fits: at 8 paths it would still be ≈ 1.6 s. Slicing keeps the event loop moving but cannot bring a
slice under 20 ms while the unit is one whole `simulate`.

So, **when `strategy` is `lookahead`, alerts and the trajectory simulate `ebr`**
(`alertStrategy`/`alertModelConfig` in `constants.ts`); selection still uses `lookahead`. The
trajectory follows the alerts so that the graph and the alert line on one screen come from one
model. `usage codex --forecast` prints `alerts simulate ebr (lookahead alert model pending)` under the
header. This reopens, for `lookahead` users only, exactly the disagreement above: on an opus-H1
shape the alert reports ebr's 50 h gap that `lookahead` will in fact avoid (a false WARN, the safe
direction), and a gap only `lookahead`'s hysteresis creates is not forecast. Lifted when a
per-bucket generator `simulate` (yield per bucket, shared with the search and `sim/run.ts`) brings
a cold `lookahead` evaluation under 0.5 s; the follow-up ticket carries that. The path count is
then `LOOKAHEAD_TRAJ_PATHS` (40), whose p10/p90 band is about ±5 percentile points against ±2 at
200.

On an 8-account Claude pool the gap is wider still (a measured pool, 191 hourly buckets, this
machine): one trajectory path (`simulate`) costs 37 ms under `sticky`, 2.7 ms under `ebr` and
**10.7 s** median (27 s max) under `lookahead`, which replans 372 times on the path (about 28 ms a
plan over 8 accounts). A whole `sticky` or `ebr` trajectory is about 0.6 s; a `lookahead` one at 40
paths would be about 7 minutes. So the Claude pool keeps the same rule: under `lookahead` the
forecast, the alerts and the switch sequence simulate `ebr`, and the report says so (`alertModel`).

## Measured budgets

| What | Measured | Budget |
|---|---|---|
| fold 1 639 events (`observeAll`) | 7.5 ms | — |
| `forecast` (216 h) | 46 ms | off path |
| `trajectory` (168 h, 200 paths × 2 with `slower`), live 2-account pool | 58-61 ms (28-30 ms before `slower`) | report path, every poll |
| ranking call `choose` (overlay + decide + report), 500 calls | p50 0.65 ms, p95 1.37 ms | < 2 ms ✓ |
| `planFor`, `lookahead`, depth 4, 7d + 5h, 40 calls | p50 6.8 ms, p95 43 ms, max 54 ms | < 20 ms ✗; accepted, off path; `PLAN_LATENCY` = 43 ms |
| alert evaluation | see the table above | ≤ 0.5 s ✓ sticky/ebr; lookahead → ebr's model |

## Surfaces

- `claudish usage codex --forecast [--json] [--horizon <1h–7d>] [--provider codex]`: header, alerts with
  binding windows and remedy, a 60 × 10 graph, the top 10 sessions by share plus the unattributed
  row. `--json` prints the `claudish.allowance.v1` report (`allowance-report-schema.ts`), validated
  before it is returned.
- The stderr notice: one line per raised, escalated or cleared transition, headless runs only
  (`logStderr` is quiet under an interactive Claude Code).
- The status line: a token-file key `allowance` with epochs, formatted at render time.
- MCP `allowance_status` (`mcp-sessions.md`): the same report wrapped in the mod contract's meta;
  the `allowance` capability and the mod's discovery lifecycle are in `pane-session.md`. The answer
  is model-visible: no project, session ids cut to 8 characters.

### The login overlay

A login (`accounts.md`, the `login` verb) records `loginAt` on the account's `state.json` node. A
login writes no ledger row (`LEDGER_OUTCOMES` is a closed set), so the service reads every account's
`loginAt` from `state.json` (as `report()` reads `active`) after each load and each fold, and drops,
in place, every window reading of the model state taken at or before it
(`dropReadingsBeforeLogin`). The forecast, the alert evaluation (gap alerts and the label), the
strategy's `decide`/`rank` and the report all read that one state, so none of them sees the
replaced credential's readings, and a pre-login row folded after the login is dropped too. That
account's windows read unknown until a request after the login writes a reading. Readings are
ascending, so an account with nothing to drop costs one compare per window.

Limits: only window readings go. `served` cu and the demand buckets stay, because they describe
claudish's own demand, not the credential. The ledger is not changed. An unreadable `state.json`
drops nothing, and a login lands in a running process at its next fold or evaluation, not at once.

### The switch sequence: one future (`trajectory.switches`)

`switches` is ONE path's takeovers, in its order and at its times (`switchesOf`): the path whose
takeover times lie nearest each likely account's median over all paths, an account the path lacks
counting its probability times the horizon. Each entry keeps the account's own spread
(p10/p25/p75/p90, kept on either side of the path's time), its likelihood curve and its probability
over all paths; `usual` is the path's time. Before, each account's own median was chained into one
sequence, which mixes futures: on Jack's pool (2026-12-05) accounts taking over in the same hour on
different paths read as legs of under a minute that no path has, and an account that had refilled
at +30 h showed a sub-minute leg at +49 h. `switch-sequence.test.ts` ("the sequence is one future
that really happens") fails with the chained medians. The switching rule is unchanged.

### The switch likelihood curve (`trajectory.switches[].likelihood`)

Each predicted switch carries `p[]`, the relative likelihood of the account's FIRST takeover per
hour, built in `trajectory.ts` (`likelihoodOf`) from the takeover times the trajectory's paths
already hold: no second simulation.

- **Smoothed, because the raw count is spikes.** About 60 of 200 paths take over, spread over about
  80 hours: an hourly count of mostly 0 or 1. A Gaussian kernel with Silverman's bandwidth
  (`0.9 × min(sd, IQR/1.34) × n^-0.2`, about 12 h on the live pool) turns it into a hill.
- **Counted, not smoothed, when the IQR is zero** (or the bandwidth is under 0.5 h). That is a
  takeover at a fixed reset: most paths in one hour plus stragglers. Silverman's usual fallback to
  the sd would let the stragglers spread the point mass into the hours BEFORE the reset, which
  cannot happen. `likelihood-of.contract.test.ts` L8b is the test; it fails with the sd fallback.
- **Peak 1, not sum 1.** A sum-1 density over 80 hours is about 0.004 per hour, and the 3 decimals
  the report sends keep almost nothing. The mass is `probability`.
- **The argmax is noise; show `usual`.** On the live pool both hills stayed within 5 % of their
  peak for 15-20 h. Inside that plateau the highest hour is sampling noise: switch 2's argmax sat
  5 h before its own p50 and before switch 1's argmax, while the medians (86, 94) and means (84.1,
  93.8) kept the order. The schema says so, so a reader draws shape only.
- **Size.** About 1 KB per switch (169 values); `trajectory` grew from 33.8 KB to 36.2 KB. Claude
  Code 2.1.312 returned a 36,132-character `allowance_status` answer inline and refused a
  59,907-character one, so the persist threshold lies between them.

### One run: what the panel reads (`pathOutlook`)

Every future the panel draws comes from the one trajectory run and its drawn path (the
representative path, `representativeResult`): the switches and takeovers, the out-of-service spans,
and, from `pathOutlook` (`trajectory.ts`):

- `trajectory.gaps`: the drawn path's own blocked runs (`SimResult.gaps`), each with the share of
  all paths blocked over it, the accounts whose windows block it, and a level (24 h or more:
  critical). No second, deterministic run at the week's pace feeds the panel; `paceForecast` stays
  for the alerts only.
- `trajectory.weekUnused`: the accounts the drawn path serves from in the coming week (n of N) and
  the allowance left unused at each account's next refill, below its switch-at mark (an account
  stopped at 99 % of a 99 % switch-at loses nothing); a refill beyond the horizon counts what the
  path leaves at its end.
- `trajectory.accountsNeeded`: how many accounts like the pool's typical one (median size to its
  switch-at) would serve the drawn path's unserved demand.
- `trajectory.hourly`: per hour of the horizon, the drawn path's served tokens by account (an hour
  split at a switch has two parts) and demand (served + unserved) p10/p50/p90 across all paths.
  Tokens only.
- `trajectory.hourlyFraction`: the same hours and parts where no window has a measured size, sent
  instead of `hourly`: each part is `accountFraction`, the share of one account's governing window
  served that hour, at 4 significant digits (rounded to a whole number it would be 0), with no
  demand. It is a sibling field because v1 fields are only added, and a reader of `hourly` requires
  `tokens`. Which of the two is sent follows the trajectory's own unit, not the report's `unit`,
  which comes from the stored forecast when there is one.

**The drawn path is a typical path.** Each account's median takeover is taken over ALL paths, a
path where it never takes over counting as the horizon's end; an account used on fewer than half
the paths is then not on the drawn path. Medians over only the paths that used an account chose
the heaviest paths: a measured 8-account pool drew a path with 54.7G of demand, above the 90th
percentile (49.1G), and every account emptied within days.

**The slower rerun is gone.** `trajectory.slower` reran every path at 2/3 of its demand for a panel
row that no longer exists; it doubled the trajectory's cost and nothing read it. Current reports
do not carry it; the schema keeps it optional for older ones.

### The Claude pool's forecast: the reported percentages

The accounts of a Claude pool are also signed in on other machines and phones. One machine's ledger
holds a part of their use, while every account reports the share of its weekly window that is used,
whoever used it.

**The level comes from the percentages.** Measured before the forecast was built, on the level alone (a
straight line over the next 3 days, no pattern of hours, the smaller plan counted as a quarter of the
larger one, 61 points of December 2026, mean use 1.59 accounts in 3 days): the reported percentages of the
last 7 days miss by 0.435 accounts on average (bias +0.01), this machine's tokens over a fixed account
size by 0.79 to 1.09 (bias −0.73 to −1.09). Three mixtures of the two (tokens since the last reading
added; a 3-day trend; tokens only raising the level) lowered the error in one half of the points and not
in the other. So **tokens never change the level**.

**The tokens give the hour-of-day pattern only** (`profileFor`, `profile.ts`). One machine's tokens show on
which weekdays that machine was used, not on which the accounts were. So the factor of an hour, and its
P(active), is the mean over the seven weekdays of the profile's values at that hour of day: any 24 hours
in a row have a mean factor of 1, and n whole days are forecast at n × 24 × the level, whichever weekday
they start on. The gap alerts read the same factors. Codex, whose tokens are all of its use, keeps the
hours of the week.

The figures below are of the forecast itself, replayed on a copy of real use: 61 forecasts 6 h apart
(45 for the next 7 days: the later ones have no 7 days after them yet), each against the use the percentages reported afterwards, in weekly allowances of the largest plan (mean
use in 3 days 1.63). The mean error is the mean absolute difference between the forecast's expected use of
the span and the real one.

| Mean error over the next | 1 day | 3 days | 7 days |
|---|---|---|---|
| hour-of-week factors (before) | 0.296 | 0.556 | 1.097 |
| hour-of-day factors (now) | 0.241 | 0.459 | 1.097 |
| no pattern | 0.241 | 0.459 | 1.097 |

Whole days cannot tell the last two rows apart: the pattern of the day only places the use inside it.

**The day-to-day spread comes from the percentages** (`poolSpread`, `pool-pace.ts`). The random paths
multiply each day by a factor of log-variance σ² (`dayVariance`), and the whole path by one of
`levelVariance`. Read from tokens, σ² measured how unevenly this machine was used, and the wide paths put
the median far below the mean. Neither variance reads tokens now:

- `reportedDays` takes the whole 24 h blocks back from the hour of the last input, at most 28. r is a
  block's reported use, e the mean reported use per day over the up to 7 days just before it. It stops at
  the first block with under 2 days of readings before it.
- σ² = (ν0·σ0² + Σ log²((r + c)/(e + c))) / (ν0 + n), with c 5 % of the level's use per day, so an idle day
  counts and stays finite. With no block, or no use, it is σ0². `levelVariance` is σ² over the days the
  reported week covers, 1 to 7.
- The sizes that turn percentages into allowances are still measured from tokens (`relativeSizes`).

The same replay. CRPS scores the whole spread of paths against the real use (0 is perfect, and it
is the mean error when there is no spread). The second figure is how far the median path is from the real
use on average.

| | 1 day | 3 days | 7 days |
|---|---|---|---|
| CRPS, spread from tokens, hours of the week (before) | 0.274 | 0.577 | 1.075 |
| CRPS, spread from percentages, hours of the day (now) | 0.192 | 0.336 | 0.719 |
| median path minus real use, before | −0.33 | −0.66 | −1.13 |
| median path minus real use, now | −0.16 | −0.19 | 0.00 |

- **Use** (`reportedUse`, `allowance/reported-use.ts`). Within one weekly window only a rise above the
  highest value so far is use; a lower later reading is an old answer. A rise is spread over the time
  since the highest value was last read. What was used after the last reading of a window that has
  refilled is not known: it is never added, and `hiddenUpTo` says the most it can be. An end unseen for
  no longer than the account's `freshFor` (below, for an account turned off too) hides nothing: every
  weekly reset falls between two readings, and on 7 days of real readings ends unseen for 0.00 to 3.44
  hours made up all of the 28.7 points the panel showed. A reading with no
  reset time belongs to the window open then.
  Known limit: the forecast starts from an account's newest reading, so an old answer that arrives late shows less used until the next one (1 point at most, 3 times for over 10 minutes in 128,585 real readings).
- **Not read lately.** An enabled account last read longer before the pool's last input than its shortest
  live window lasts (5 hours on a Claude plan; `freshFor`), and at least `USAGE_READ_FRESH_MS`, may
  have used, unseen, what was left at that reading and a whole allowance for each window that may have
  opened since, each for the part of its unseen time inside the week. That is in `hiddenUpTo` too. That window limits what a shorter pause can hide. An account with only a weekly window
  gets the same 5 hours (`WEEKLY_ONLY_UNREAD_MS`): seven of the eight accounts measured report no other
  window, and at 10 minutes (`USAGE_READ_FRESH_MS`) for them the ends of their windows left 17.3 of the 28.7
  points above, at 5 hours none. With 10 minutes the figure also jumped at short pauses: over those 7 days
  it changed by 3 points or more between two looks 10 minutes apart 34 times, and 11 times with 5 hours. Read again, the account's open window hides nothing; a late answer that names an
  earlier window's reset is no reading of it. An idle account is read as often as the one
  in use: over 7 days and 8 accounts the median and the 90th percentile between two readings were
  2 minutes, with 2 or 3 pauses of 6 to 51 hours per account while others were read. The panel says
  "The last 7 days may be up to N tok/h higher: claudish did not see all the use." from 5 % on.
- **Rates** (`reportedRates`). The last 168 and 24 hours over the hours covered since the first
  reading; null under 24 and 6 covered hours. Until then the pace is the open windows' own rate
  (`windowRates`), each account at its size, as in the pool's total. A disabled account's use counts, as it was used.
  Known limit: on the first day of an installation the `last day` row is judged against the safe pace of the windows' rate, which has no row.
  Known limit: at the first reading after a pause of hours the week is a little low until every account has been read.
- **Sizes** (`relativeSizes`). A smaller plan's weekly allowance is a part of a larger one's: 0.58 was
  measured between two plans here, where their names suggest 0.25. The figure is measured on each
  install, the median of each plan's own sizes, and is 1 until two plans are measured. Neither
  number is in the code.
- **Unit.** Everything is counted in weekly allowances of the pool's largest plan
  (`AccountView.share`). A 5-hour window is its κ of its account's week, κ measured from the
  percentages. The readings hold every device's use, so no drift is added to them.
- **Time.** The forecast is measured and simulated from the last input (`lastInputAt`: the newest
  reading of an enabled account, or its refill since), never from `now`. Time passing without an input changes no figure, except that an outage that is
  over leaves the gaps and the safe pace together.
- **One prediction.** One run at the reported pace is the drawn path, and its gaps, takeovers and
  hours are what the panel shows. The random paths give only the bands and likelihoods. The safe pace
  is searched with the same run (`safePaceFrom`): the level's own run decides which side of it the
  level is on, so the pace is above the safe pace exactly when the drawn path has a weekly gap within
  the horizon that is not over at `now`, which is the range the panel lists its gaps in. A 5-hour gap
  does not count. The accounts to add come from that run too.
- **Not under `lookahead`'s switch gate.** The opt-in strategy plans in shares while a request's cost
  is in tokens, so its gate does not pass and it stays sticky, as it did in account fractions.

**The report.** `burn.pool` has `week`, `day`, `safe` and `hiddenUpTo`, each a share of all enabled
accounts' weekly allowance per 7 days (1: all emptied each week), and `burn.reportedTo` the time of the
newest weekly reading. `burn.sustainable` is null, so an older reader draws the tokens and gives no
verdict on them. `burn.short`, `long`, `week` and `weekHours` stay this machine's tokens.
`trajectory.hourly` stays in them as well: the drawn path's shares times this machine's tokens per
share over the last 7 days. With no such figure the shares go out in `hourlyFraction`.

**Token sources.** Every reader of tokens takes them from `tokenSources` (`allowance/token-sources.ts`),
added up. Its one entry is this machine's ledger. The one exception is `spendingNow`, which asks which
account this machine is on.

**The screen.** Every speed is in tokens per hour. A share of all accounts' weekly allowance is no
number a person can check: a safe pace of 165 % is right (accounts refill inside the week) and looks
wrong. SPEED's rows are this Mac's last day and last 7 days, and the safe pace is in the same tokens:
`paceShare.safe` × this Mac's week ÷ `paceShare.week` (`poolPaceInTokens`, `row.ts`). It leaves the
other devices the share they had in the last 7 days. So the week's verdict is always the one the
percentages give, and the day's is the one its two shown numbers give; where the percentages of the
day say otherwise, a dim line says whether the accounts emptied faster or slower than this Mac's speed
shows. The gauges (`gaugePace`) read the same figures. Without a week of tokens there is no safe pace
in them, and no verdict. A safe share of 0 is a safe pace of 0, and known: nothing is left at any pace,
so any use is `too fast`. For Codex a safe pace of 0 is one not known. This Mac's
tokens over the last 2 hours are a dim row with no bar and no verdict: a pace is safe over days.
The 7-day speed can be over the sum of the `THIS MAC/WK` column: it also counts the use whose account
is not known, which no account's row can hold. Tokens elsewhere say once
that they are this Mac's: the chart's axis, the `THIS MAC/WK` column, the history's heading. Where the
hours ahead come as shares, the chart scales the past and the future each on its own peak.

The week chart's past tells this Mac's use from the other devices' (`pastCellsOf`, `forecast.ts`). An
account's percentage falls whoever uses it, so lanes filled from the percentages alone showed two
accounts in use at once for a whole day, where this Mac used one and another device the other. A lane is
`█` where the ledger has this Mac's tokens on the account (`view.hereUse`, from the report's `usage`),
`▂` where its percentage fell with none in the hours between the two readings, and `░` where some of
those hours' use, or its account, is not known. An account that both used in one cell shows as this
Mac's. The `active` row is the account this Mac used most, `switch` marks where it changed. Without
`hereUse` (Codex, whose own client's use claudish does not read, or an older report) a lane is `█` for
any fall, with no key entry.
Codex, and a report without `burn.pool`, are drawn in tokens as before.

### No forecast while its inputs are unread

A pace or a switch time computed from use still to be read, or with no account size, is wrong and
looks right. `allowance-panel/usage-read.ts` (`forecastHeld`, `drawnView`) is the one place the panel and
the row decide what is still drawn.

With `burn.pool` the forecast comes from the percentages, so only they hold it back: `burn.reportedTo`
null or over `USAGE_READ_FRESH_MS` (10 min) old. A pool being used is read every 1 to 5 minutes. Held
so, the panel shows no share an account loses at its refill either (the LOST column, the week chart,
the row's badge): that share is the same forecast's. This Mac's own rate stays, if it was read. Unread transcripts then hold nothing back: this Mac's rates
are not drawn, and the hours since the read stopped are hours with no data in the chart.

Without `burn.pool` (an older report) two other fields of the Claude report decide:

- `burn.readTo`: the earliest `to` of the login items the pool uses, null when one has none. The usage
  is unread when it is null or over `USAGE_READ_FRESH_MS` (10 min) old. Nothing predicted is drawn then,
  and no rate: no outage, card, `next`, SPEED, safe pace, accounts tag or switch time. The notice names
  the time it is read up to.
- `burn.sized`: the trajectory ran in tokens. While it is false the measured rates are drawn and
  nothing predicted. The switching rule's next account keeps its mark, without a time.

One notice shows at a time, the unread one first. The account table, its percentages and refill times,
`blockedNow` and the refused-switch banner always stay: they are readings, not a forecast. An absent
field (Codex, an older claudish) holds nothing back.

**A safe pace in tokens needs a forecast in tokens.** `burn.sustainable` is the trajectory's `safeRate`,
or null. In account fractions the demand comes from the windows' use since their refill, so a multiple of it is
no multiple of the ledger's tokens. Multiplying it by the week's rate gave, for one and the same week
of 10M tok/h, a safe pace of 639M tok/h with the windows at 0 % used, 5.5M at 1 % and 0 at 30 %.

**One outage sentence.** `gapLines` states the soonest gap with its remedy and counts the others in one
line. The accounts tag stands on the week row only, while that row is `a bit fast` or `too fast`: beside
a `slow` rate it asked for accounts the pace did not need.

### The rates: one computation (`rateSpans`)

`burn.short`, `burn.long` and `burn.week` are the model's tokens per hour (plain for Codex, weighted
for the Claude pool, whose plain ones are `burn.tokens`) over the last 2 hours, the last
day and the last 7 days (or since the ledger began, `burn.weekHours`; the label then names the true
span). The card, the SPEED rows, the safe pace's anchor and the alerts read them, and the
simulator's demand level is the same 7-day value (closed hours only, so the open hour moves the
displayed rates but never the forecast). The burn rates were once decayed means divided by the
hour-of-week profile: a quiet hour then read far above what was spent, and the card and the SPEED
rows disagreed with the plain spans the panel labelled them as. The window pace (`windowRates`) is
only the fallback with no ledger, and it adds the windows' use over ONE span (the longest elapsed):
summing each window's own average added a window opened two hours ago at its burst rate on top of
the others (477M tok/h against 167M on a measured pool).

For the Claude pool these rates are this machine's part of the use: its forecast reads the reported
percentages instead, and its card and SPEED turn the safe pace into this machine's tokens ("The Claude
pool's forecast").

Unknown hours ("The Claude pool's rows") are in neither the tokens nor the hours, so `burn.weekHours`
is the known hours, and a span with too few of them has a null rate, never 0. The alerts then
simulate the next longer span (`burnRates`). The week row keeps the label `last 7 days`: its span is
the known hours plus the unknown ones. A dim line under the SPEED rows names the local days left out,
up to three, else their count. One UTC day touches two local days in most time zones, so one missing
day may name two.

### Where the forecast starts (`trajectory.startAccountId`)

The paths start on the account the switching rule is sticky on (`stickyAccountOf`): `state.json`'s
active account while its `activeAt` (stamped at each lease on it) is within the hour, else the
account being spent now (`spendingNow`: the most tokens served in the last hour), else the account
Claude Code holds. A stale active account (Claude Code serving on its own login, no claudish
request) once started the forecast on an account nobody used while the held one drained.

### Hourly usage per account (`usage`)

14 days (`USAGE_HOURS`, 336) of the cu each account served per UTC hour (MTL-297), its own
`sections` entry so the band's `["trajectory"]` poll does not carry its bytes. It is still computed
on every report: `buildReport` builds `usage` unconditionally and MCP projects the sections after.

- **Source** `AccountTrack.served` (kept `DEMAND_WEEKS`), summed by `usageByHour`
  (`allowance/usage.ts`, pure); sessions are not the source, they are dropped after 8 idle days.
  Censoring is pool-level only, as in the state. A blockage still in progress (`censorOpenAt`, which
  only a successful response seals into `demand`) is projected onto the grid up to `now` at report
  time, never written to the state; it is disjoint from every sealed interval, so the two add,
  capped at 60, and the current cell is clipped at `now`.
- **Dense, one grid.** One `start`, then per account 336 integers: a zero cell costs 2 bytes and the
  reader indexes by hour. A positive cell is at least 1, so an hour an account served never reads as
  idle. Censored hours are sparse `[cell, minutes]` pairs. `coveredFrom` tells "idle" from "not
  recording yet": the first hour ANY ledger row was folded for (`AllowanceState.recordedFrom`:
  a response, rollup or `no-eligible`, zero cu included), clamped to `start`. Not `demand[0]`: a
  zero-cu response never creates a demand bucket while its rollup does, so coverage moved when a
  day was compacted. Forecast demand (`ledgerDays`) still reads `demand`.
- **Order.** `accounts[]` first, in order, all zeros when unused; then any disabled or removed
  account that served in the span. `unit` is always `tok`, even in `account-fraction`.
- **No account.** Use no account is known to have served (rows with a null account) is in no
  account's cells: it goes out as sparse `[cell, tokens]` pairs in `noAccount`, only when there is any
  (`HourBucket.noAccountCu`). All cells of an hour then add up to the demand the rates are measured on.
- **Unknown hours** go out as runs `[first cell, cells]` in `unknown`, only when there are any. The cells
  still hold the part that was read; a reader must not take it for the hour's use. The chart gives
  such a column the dim mark in place of a bar and leaves it out of its scale.
- **Reader.** The NEXT SWITCH card's chart draws it, all accounts and `noAccount` summed, as the past beside
  `trajectory.hourly` when `evidence` is `partial` or `full`: both are then this machine's tokens per
  hour. The drops in `trajectory.historyByAccount` are not: on a measured pool they put 621.5M
  tokens in one hour where the ledger's busiest hour had 53.4M, beside a predicted peak of 39.4M
  (`picker.md`, NEXT SWITCH).
- **Measured** (compact): 2,481 bytes for 2 accounts on a realistic 14 days, 6,250 when every cell
  has 8 digits; +3,060 per further 8-digit account, +707 per unused one, +387 for 48 censored hours.
- **Schema compatibility.** Without `sections`, `allowanceStatusAnswerSchema` requires only the six
  original sections (`ALLOWANCE_REPORT_SECTIONS_V1_BASE`), so an older claudish's full answer and
  the goldens magus copies keep validating; a section named in `sections` is always required.

### Rounded forecast quantiles

`trajectory.forecast[].p10/p50/p90` go out at 4 significant digits (`toSignificant`, in
`buildReport`); the pure trajectory and `spark48` keep full precision. Four digits cost the bytes of
three in cu and keep the worst error under 1 % of an hour's p10–p90 spread. Measured: the committed
2-account baseline 20,423 → 15,941 bytes; a saved live report (`account-fraction`, 169 entries)
20,536 → 14,227, which takes its trajectory-only answer from 36,312 to 30,003 characters, back
under Claude Code's inline threshold. `history`, `historyByAccount`, `burn` and `combined` are NOT
rounded: per-account history sums to `history` within 1e-9 and `sustainable = cutToPercent / 100 ×
burn.long` holds exactly, and both are published contracts (the user, 2026-10-29).

## Where to look

| Path | What |
|---|---|
| `auth/accounts/allowance/` | the pure model; `index.ts` lists its public API; `constants.ts` every default with its reason |
| `auth/accounts/allowance/strategies/` | `sticky`, `ebr`, `lookahead` (`search.ts`), the registry |
| `auth/accounts/allowance/sim/` | vendor emulator, `adversarial.ts`, `oracle.ts`, `tournament.ts`, `cli.ts` |
| `auth/accounts/ledger/` | row guards, writer, compaction, reader |
| `auth/accounts/harness-usage/` | the transcript feeder: attribution, cursor and read intervals |
| `allowance/reported-use.ts`, `allowance/pool-pace.ts` | the Claude pool's use, sizes and pace from the reported percentages |
| `allowance-panel/usage-read.ts` | when the panel holds the forecast back, and what it still draws |
| `auth/accounts/forecast-history.ts` | the forecast history: material-change thresholds, outcome rows, the stats events (positions, never ids) |
| `auth/accounts/usage-store/` | the SQLite store derived from the ledger: migrations, incremental sync, rebuild, recovery |
| `auth/accounts/background-forecast.ts` | the latest forecast file and the lease holder's 5-minute run |
| `auth/accounts/switch-history.ts`, `allowance-panel/history.ts` | the switch history and its lines |
| `auth/accounts/allowance-service.ts` | load, memo, plans, alert cadence, `report()`, `safeRanker` |
| `account-forecast-render.ts`, `accounts-cli/backends/pool-codex.ts` | the CLI view |
| `ai-docs/benches/allowance-sim-*/` | tournament runs; a default changes only with one |

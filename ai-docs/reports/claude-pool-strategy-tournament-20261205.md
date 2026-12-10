# Claude pool: today's rule, ebr and the new rule, compared (2026-12-05)

The question: does the new switching rule (Jack's decision of 2026-12-05: ebr made aware of the
short window, with no preemption) beat today's rule on a Claude pool like the owner's, and how does
it compare with plain ebr? The new rule is now the default in the one shared function
(`policy.ts` `selectAccount`); today's rule stays selectable only in the simulator
(`selectionOrder: "config"`).

## Verdict

The new rule is better than today's or equal on every scenario that matters, at the same number of
switches. At heavy load it removes today's gaps (3 hours, 5 sessions paused, down to 0) and cuts the
allowance lost at refills from 18.4 % to 12.8 %. Plain ebr loses still less at refills under load
(4.2 %) because it preempts, at 10–35 % more switches. Neither passes the October gate as written:
the new rule has one more blocked hour at the median on the over-subscribed scenario (48 against
47), and ebr has more blocked hours there too and too many switches with 5-hour windows at a quarter
of the week.

## The rules

- **Today (`order: "config"`)**: stay on the account in use while under its switch-at; else the
  preferred account; else the first under its switch-at in config order; else the least full.
- **Plain ebr**: the usable account whose binding window resets first, re-ranked at every request,
  with a 30-minute dwell (it preempts the account in use).
- **New (default)**: stay on the account in use until its short or period window reaches its
  switch-at; then the usable account whose period window resets first (ties: more left below the
  switch-at, then preferred, then config order); an account whose short window refilled is usable
  again; nothing usable: stay while the account in use can serve, never the least full. No
  preemption, so no dwell is needed. Default switch-at 99 % for every provider (1 − the
  whole-percent reading quantum).

## Scenarios and metrics

`CLAUDE_POOL_SCENARIOS` (`allowance/sim/scenarios.ts`): 8 accounts at the owner's measured sizes
(six at the peer size, one at 1.107×, one at 0.911×), weekly resets 21 h apart, every 5-hour window
unopened (first-use; its size assumed at a week / 8, and a week / 4 variant), the 99 % switch-at,
demand `diurnal` (10–02 UTC at 10× the night rate) or `bursty`, at 0.25 to 1.1 of the pool's weekly
allowance. The owner's measured use is 0.25–0.5 of it. 4 paired seeds × 14 days
(`scripts/allowance-claude-tournament.ts --seeds 4 --days 14`).

Hours with no account: every account at a limit or a request refused. Sessions paused: sessions
with a request no account served. Lost at refills: the weekly window's allowance left below its
switch-at mark at each reset, in account-weeks and as a share of the allowance bought.

## Results

| scenario | rule | gap hours med / p95 | paused sessions med / p95 | unserved % | lost (account-weeks · % bought) | switches / day |
|---|---|---|---|---|---|---|
| light 0.25 | today | 0 / 0 | 0 / 0 | 0 | 12.15 · 50.5 % | 1.9 |
| | ebr | 0 / 0 | 0 / 0 | 0 | 11.24 · 46.8 % | 2.6 |
| | new | 0 / 0 | 0 / 0 | 0 | 11.71 · 48.6 % | 2.3 |
| measured 0.45 | today | 0 / 0 | 0 / 0 | 0 | 9.42 · 38.8 % | 7.6 |
| | ebr | 0 / 0 | 0 / 0 | 0 | 7.24 · 30.1 % | 8.2 |
| | new | 0 / 0 | 0 / 0 | 0 | 7.91 · 32.8 % | 7.5 |
| heavy 0.75 | today | 3 / 5 | 5 / 13 | 0.77 | 4.54 · 18.4 % | 20.3 |
| | ebr | 0 / 0 | 0 / 0 | 0 | 1.01 · 4.2 % | 23.7 |
| | new | 0 / 0 | 0 / 0 | 0 | 3.18 · 12.8 % | 21.3 |
| over 1.1 | today | 47 / 50 | 160 / 163 | 12.37 | 0.40 · 1.6 % | 31.7 |
| | ebr | 46 / 49 | 153 / 175 | 11.91 | 0.15 · 0.6 % | 34.0 |
| | new | 48 / 54 | 164 / 178 | 11.38 | 0.12 · 0.5 % | 31.6 |
| bursty 0.45 | today | 0 / 0 | 0 / 0 | 0 | 9.34 · 38.5 % | 7.8 |
| | ebr | 0 / 0 | 0 / 0 | 0 | 7.24 · 30.1 % | 8.7 |
| | new | 0 / 0 | 0 / 0 | 0 | 8.16 · 33.8 % | 7.6 |
| heavy 0.75, 5h = week / 4 | today | 0 / 0 | 0 / 0 | 0 | 5.38 · 22.0 % | 7.5 |
| | ebr | 0 / 0 | 0 / 0 | 0 | 1.45 · 6.0 % | 10.2 |
| | new | 0 / 0 | 0 / 0 | 0 | 4.58 · 18.6 % | 7.6 |

## Replay of the owner's ledger

The owner's recorded Claude traffic, read only: 2026-12-02 11:53 → 2026-12-05 12:10 UTC, 261
sessions, each request replayed at its recorded time and size, each account starting at its first
recorded weekly reading (five of eight were 85–100 % used). The emulator meters with the
tournament's hidden weights; capacity in those units is each account's measured plain-token size
times this traffic's weighted share. The ledger has no no-eligible row: the owner had no gap.

| rule | gaps / paused | lost (account-weeks · % bought) | switches / day |
|---|---|---|---|
| today | 0 / 0 | 0.59 · 5.4 % | 72.5 |
| ebr | 0 / 0 | 0.36 · 3.3 % | 93.3 |
| new | 0 / 0 | 0.54 · 5.0 % | 85.8 |

## What the numbers say

- **New vs today.** The ranking by period reset spends the allowance closest to expiring first,
  which removes today's heavy-load gaps and lowers refill loss on every loaded scenario. Switches stay
  at today's level, because nothing preempts the account in use. On the over-subscribed scenario it
  serves the most demand, at one more blocked hour at the median.
- **ebr vs new.** ebr's lower refill loss under load comes from preemption: it takes the expiring
  account even while the current one still serves. That costs 10–35 % more switches, each a context
  rebuild. A bounded preemption (moving to an account whose period window resets within a few hours,
  only while the current one is far from its reset) is the measured option if the waste matters more
  than the switches; it would need its own run.
- **Lookahead** was not compared: it is no longer a switching strategy (it becomes the adviser). On
  8 accounts one lookahead simulation path costs 10.7 s (372 replans), so the forecast cannot
  simulate it on the report path either.

## Reproduce

```
bun packages/cli/scripts/allowance-claude-tournament.ts --seeds 4 --days 14 --jobs 3 --json out.json
bun packages/cli/scripts/allowance-claude-tournament.ts --replay ~/.claudish/accounts/usage/raw \
  --order <account ids in pool order> --sizes <weekly tokens per account> --json replay.json
```


## Priority fill against today and byExpiry (2026-12-06)

Contestants: `today` (stay, then config order), `expiry` (stay, then the earliest period reset),
`priority` (priority fill over the measured order: weekly capacity, most first). Pool moves count
once per move of the pool's account; the earlier "switches /day" counted every live session's
change (now the last column). A "return" is a move off an account that could still serve, priority
fill's one preemption; its cache rebuild is the extra weighted cu of every session's first request
after the move.

### Claude-pool scenarios, 4 seeds × 14 days

| scenario | strategy | hours with no account (med / p95) | sessions paused (med / p95, of N) | unserved % (med / p95) | lost at refills (account-weeks · % bought) | pool moves /day (5h · 7d · blocked · return) | cache rebuilt per return (weighted tokens) | accounts used /week | session account changes /day |
|---|---|---|---|---|---|---|---|---|---|
| claude-pool 8× · diurnal · light 0.25 | today | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 12.15 · 50.5 % | 1.0 (0.9 · 0.1 · 0.0 · 0.0) | — | 3.0 | 1.9 |
| claude-pool 8× · diurnal · light 0.25 | expiry | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 11.71 · 48.6 % | 1.1 (1.0 · 0.0 · 0.0 · 0.0) | — | 4.5 | 2.3 |
| claude-pool 8× · diurnal · light 0.25 | priority | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 12.75 · 52.4 % | 1.5 (0.6 · 0.1 · 0.0 · 0.7) | 0.08M | 2.8 | 1.7 |
| claude-pool 8× · diurnal · measured 0.45 | today | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 9.42 · 38.8 % | 3.3 (2.9 · 0.3 · 0.0 · 0.0) | — | 5.0 | 7.6 |
| claude-pool 8× · diurnal · measured 0.45 | expiry | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 7.91 · 32.8 % | 3.3 (3.1 · 0.2 · 0.0 · 0.0) | — | 6.5 | 7.5 |
| claude-pool 8× · diurnal · measured 0.45 | priority | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 9.78 · 39.9 % | 5.1 (2.5 · 0.5 · 0.0 · 2.3) | 0.09M | 5.5 | 8.3 |
| claude-pool 8× · diurnal · heavy 0.75 | today | 3 / 5 | 5 / 13 of 615 | 0.77 / 1.52 | 4.54 · 18.4 % | 7.3 (6.6 · 0.7 · 0.0 · 0.0) | — | 8.0 | 20.3 |
| claude-pool 8× · diurnal · heavy 0.75 | expiry | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 3.18 · 12.8 % | 7.4 (6.5 · 0.8 · 0.0 · 0.0) | — | 7.3 | 21.3 |
| claude-pool 8× · diurnal · heavy 0.75 | priority | 3 / 5 | 7 / 12 of 615 | 1.07 / 1.29 | 4.69 · 18.9 % | 10.8 (5.6 · 0.8 · 0.0 · 4.3) | 0.15M | 8.0 | 26.1 |
| claude-pool 8× · diurnal · over 1.1 | today | 47 / 50 | 160 / 163 of 885 | 12.37 / 13.90 | 0.40 · 1.6 % | 10.1 (8.6 · 1.5 · 0.0 · 0.0) | — | 8.0 | 31.7 |
| claude-pool 8× · diurnal · over 1.1 | expiry | 48 / 54 | 164 / 178 of 885 | 11.38 / 12.58 | 0.12 · 0.5 % | 10.2 (8.7 · 1.5 · 0.0 · 0.0) | — | 8.0 | 31.6 |
| claude-pool 8× · diurnal · over 1.1 | priority | 55 / 62 | 188 / 199 of 885 | 14.77 / 15.29 | 0.37 · 1.5 % | 13.5 (8.1 · 1.4 · 0.0 · 4.0) | 0.18M | 8.0 | 36.8 |
| claude-pool 8× · bursty · measured 0.45 | today | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 9.34 · 38.5 % | 3.3 (2.9 · 0.4 · 0.0 · 0.0) | — | 5.5 | 7.8 |
| claude-pool 8× · bursty · measured 0.45 | expiry | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 8.16 · 33.8 % | 3.1 (3.0 · 0.1 · 0.0 · 0.0) | — | 6.5 | 7.6 |
| claude-pool 8× · bursty · measured 0.45 | priority | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 9.58 · 39.1 % | 4.7 (2.3 · 0.4 · 0.0 · 1.9) | 0.14M | 6.0 | 9.5 |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | today | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 5.38 · 22.0 % | 2.6 (1.8 · 0.8 · 0.0 · 0.0) | — | 7.3 | 7.5 |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | expiry | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 4.58 · 18.6 % | 2.5 (1.7 · 0.9 · 0.0 · 0.0) | — | 6.8 | 7.6 |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | priority | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 5.68 · 22.9 % | 4.1 (1.5 · 0.9 · 0.0 · 1.8) | 0.20M | 7.0 | 10.3 |

- **expiry: does not pass**: 3 (more blocked) on claude-pool 8× · diurnal · over 1.1
- **priority: does not pass**: 5 (switches) on claude-pool 8× · diurnal · measured 0.45; 2 (more unserved) on claude-pool 8× · diurnal · heavy 0.75; 3 (more blocked) on claude-pool 8× · diurnal · heavy 0.75; 5 (switches) on claude-pool 8× · diurnal · heavy 0.75; 2 (more unserved) on claude-pool 8× · diurnal · over 1.1; 3 (more blocked) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4; 2 (never strictly less unserved than sticky)

### The owner's ledger, 2026-12-02 → 2026-12-05 (5h = week/8, assumed: 6 of 8 accounts never report a 5h window)

| scenario | strategy | hours with no account (med / p95) | sessions paused (med / p95, of N) | unserved % (med / p95) | lost at refills (account-weeks · % bought) | pool moves /day (5h · 7d · blocked · return) | cache rebuilt per return (weighted tokens) | accounts used /week | session account changes /day |
|---|---|---|---|---|---|---|---|---|---|
| replay · 2026-12-02T11:53 → 2026-12-05T14:51 · 5h = week × 0.125 | today | 3 / 3 | 41 / 41 of 284 | 5.63 / 5.63 | 0.86 · 7.9 % | 4.5 (3.0 · 1.5 · 0.0 · 0.0) | — | 7.0 | 88.5 |
| replay · 2026-12-02T11:53 → 2026-12-05T14:51 · 5h = week × 0.125 | expiry | 3 / 3 | 40 / 40 of 284 | 4.49 / 4.49 | 0.54 · 5.0 % | 4.5 (3.0 · 1.5 · 0.0 · 0.0) | — | 7.0 | 92.0 |
| replay · 2026-12-02T11:53 → 2026-12-05T14:51 · 5h = week × 0.125 | priority | 1 / 1 | 16 / 16 of 284 | 0.41 / 0.41 | 0.99 · 9.0 % | 6.3 (2.8 · 1.5 · 0.0 · 2.0) | 1.98M | 7.0 | 100.3 |

### The same with no 5h window

| scenario | strategy | hours with no account (med / p95) | sessions paused (med / p95, of N) | unserved % (med / p95) | lost at refills (account-weeks · % bought) | pool moves /day (5h · 7d · blocked · return) | cache rebuilt per return (weighted tokens) | accounts used /week | session account changes /day |
|---|---|---|---|---|---|---|---|---|---|
| replay · 2026-12-02T11:53 → 2026-12-05T14:51 · 5h = week × 10 | today | 0 / 0 | 0 / 0 of 284 | 0.00 / 0.00 | 1.09 · 10.0 % | 1.5 (0.0 · 1.5 · 0.0 · 0.0) | — | 5.0 | 35.8 |
| replay · 2026-12-02T11:53 → 2026-12-05T14:51 · 5h = week × 10 | expiry | 0 / 0 | 0 / 0 of 284 | 0.00 / 0.00 | 0.05 · 0.5 % | 1.8 (0.0 · 1.8 · 0.0 · 0.0) | — | 7.0 | 40.5 |
| replay · 2026-12-02T11:53 → 2026-12-05T14:51 · 5h = week × 10 | priority | 0 / 0 | 0 / 0 of 284 | 0.00 / 0.00 | 1.09 · 10.0 % | 1.5 (0.0 · 1.3 · 0.0 · 0.3) | 0.43M | 5.0 | 36.5 |

### Reading

- Accounts used per week: priority fill uses fewer than `expiry` in every scenario that leaves room
  (light 2.8 vs 4.5, measured 5.5 vs 6.5, bursty 6.0 vs 6.5; the replay with no 5h window 5 vs 7),
  and about as many as `today` (2.8 vs 3.0, 5.5 vs 5.0). With equal account sizes the measured order
  is config order, so it differs from `today` only by the return.
- The return costs: +0.7 to +4.3 pool moves a day in the scenarios, each rebuilding 0.08M–0.20M
  weighted tokens of cache; on the owner's replay 2 returns a day at about 2M each (his sessions
  carry large contexts).
- Under heavy and over load priority fill blocks more (heavy: 3 h / 7 sessions vs 0 for `expiry`;
  over: 55 h vs 47–48 h): it spends the top accounts' weeks first, so the week runs out on fewer
  accounts at once. On the owner's replay with the assumed 5h window it blocks least (1 h / 16
  sessions vs 3 h / 40–41), because the return puts load back on accounts whose 5h refilled.
- Lost at refills: `expiry` loses least everywhere (it is built to); priority fill loses about what
  `today` loses.


## Gap-aware priority fill (2026-12-06), not shipped

Removed after this comparison (Jack, 2026-12-06): plain priority fill is the rule; `today` and
`expiry` are comparison rules only.

`gap-aware`: priority fill that ranks by the soonest reset (`expiry`, no return) while its own
forecast, a run under priority fill from the path's current state every 3 h on 40 paths, gives a
gap probability this week of 0.5 or more (back below 0.2, a 3 h hold either way;
`selectionModeOf`).

### Claude-pool scenarios, 4 seeds × 14 days

| scenario | strategy | hours with no account (med / p95) | sessions paused (med / p95, of N) | unserved % (med / p95) | lost at refills (account-weeks · % bought) | pool moves /day (5h · 7d · blocked · return) | cache rebuilt per return (weighted tokens) | accounts used /week | session account changes /day | expiry h/week · mode flips/day |
|---|---|---|---|---|---|---|---|---|---|---|
| claude-pool 8× · diurnal · light 0.25 | today | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 12.15 · 50.5 % | 1.0 (0.9 · 0.1 · 0.0 · 0.0) | — | 3.0 | 1.9 | — |
| claude-pool 8× · diurnal · light 0.25 | expiry | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 11.71 · 48.6 % | 1.1 (1.0 · 0.0 · 0.0 · 0.0) | — | 4.5 | 2.3 | — |
| claude-pool 8× · diurnal · light 0.25 | priority | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 12.75 · 52.4 % | 1.5 (0.6 · 0.1 · 0.0 · 0.7) | 0.08M | 2.8 | 1.7 | — |
| claude-pool 8× · diurnal · light 0.25 | gap-aware | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 12.75 · 52.4 % | 1.5 (0.6 · 0.1 · 0.0 · 0.7) | 0.08M | 2.8 | 1.7 | 0.0 · 0.00 |
| claude-pool 8× · diurnal · measured 0.45 | today | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 9.42 · 38.8 % | 3.3 (2.9 · 0.3 · 0.0 · 0.0) | — | 5.0 | 7.6 | — |
| claude-pool 8× · diurnal · measured 0.45 | expiry | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 7.91 · 32.8 % | 3.3 (3.1 · 0.2 · 0.0 · 0.0) | — | 6.5 | 7.5 | — |
| claude-pool 8× · diurnal · measured 0.45 | priority | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 9.78 · 39.9 % | 5.1 (2.5 · 0.5 · 0.0 · 2.3) | 0.09M | 5.5 | 8.3 | — |
| claude-pool 8× · diurnal · measured 0.45 | gap-aware | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 9.78 · 39.9 % | 5.1 (2.5 · 0.5 · 0.0 · 2.3) | 0.09M | 5.5 | 8.3 | 0.0 · 0.00 |
| claude-pool 8× · diurnal · heavy 0.75 | today | 3 / 5 | 5 / 13 of 615 | 0.77 / 1.52 | 4.54 · 18.4 % | 7.3 (6.6 · 0.7 · 0.0 · 0.0) | — | 8.0 | 20.3 | — |
| claude-pool 8× · diurnal · heavy 0.75 | expiry | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 3.18 · 12.8 % | 7.4 (6.5 · 0.8 · 0.0 · 0.0) | — | 7.3 | 21.3 | — |
| claude-pool 8× · diurnal · heavy 0.75 | priority | 3 / 5 | 7 / 12 of 615 | 1.07 / 1.29 | 4.69 · 18.9 % | 10.8 (5.6 · 0.8 · 0.0 · 4.3) | 0.15M | 8.0 | 26.1 | — |
| claude-pool 8× · diurnal · heavy 0.75 | gap-aware | 3 / 5 | 7 / 12 of 615 | 1.07 / 1.29 | 4.69 · 18.9 % | 10.8 (5.6 · 0.8 · 0.0 · 4.3) | 0.15M | 8.0 | 26.1 | 0.0 · 0.00 |
| claude-pool 8× · diurnal · over 1.1 | today | 47 / 50 | 160 / 163 of 885 | 12.37 / 13.90 | 0.40 · 1.6 % | 10.1 (8.6 · 1.5 · 0.0 · 0.0) | — | 8.0 | 31.7 | — |
| claude-pool 8× · diurnal · over 1.1 | expiry | 48 / 54 | 164 / 178 of 885 | 11.38 / 12.58 | 0.12 · 0.5 % | 10.2 (8.7 · 1.5 · 0.0 · 0.0) | — | 8.0 | 31.6 | — |
| claude-pool 8× · diurnal · over 1.1 | priority | 55 / 62 | 188 / 199 of 885 | 14.77 / 15.29 | 0.37 · 1.5 % | 13.5 (8.1 · 1.4 · 0.0 · 4.0) | 0.18M | 8.0 | 36.8 | — |
| claude-pool 8× · diurnal · over 1.1 | gap-aware | 54 / 56 | 183 / 190 of 885 | 14.61 / 15.19 | 0.37 · 1.5 % | 13.2 (8.1 · 1.4 · 0.0 · 3.8) | 0.18M | 8.0 | 36.8 | 18.8 · 0.82 |
| claude-pool 8× · bursty · measured 0.45 | today | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 9.34 · 38.5 % | 3.3 (2.9 · 0.4 · 0.0 · 0.0) | — | 5.5 | 7.8 | — |
| claude-pool 8× · bursty · measured 0.45 | expiry | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 8.16 · 33.8 % | 3.1 (3.0 · 0.1 · 0.0 · 0.0) | — | 6.5 | 7.6 | — |
| claude-pool 8× · bursty · measured 0.45 | priority | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 9.58 · 39.1 % | 4.7 (2.3 · 0.4 · 0.0 · 1.9) | 0.14M | 6.0 | 9.5 | — |
| claude-pool 8× · bursty · measured 0.45 | gap-aware | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 9.58 · 39.1 % | 4.7 (2.3 · 0.4 · 0.0 · 1.9) | 0.14M | 6.0 | 9.5 | 0.0 · 0.00 |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | today | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 5.38 · 22.0 % | 2.6 (1.8 · 0.8 · 0.0 · 0.0) | — | 7.3 | 7.5 | — |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | expiry | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 4.58 · 18.6 % | 2.5 (1.7 · 0.9 · 0.0 · 0.0) | — | 6.8 | 7.6 | — |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | priority | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 5.68 · 22.9 % | 4.1 (1.5 · 0.9 · 0.0 · 1.8) | 0.20M | 7.0 | 10.3 | — |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | gap-aware | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 5.68 · 22.9 % | 4.1 (1.5 · 0.9 · 0.0 · 1.8) | 0.20M | 7.0 | 10.3 | 0.0 · 0.00 |

- **expiry: does not pass**: 3 (more blocked) on claude-pool 8× · diurnal · over 1.1
- **priority: does not pass**: 5 (switches) on claude-pool 8× · diurnal · measured 0.45; 2 (more unserved) on claude-pool 8× · diurnal · heavy 0.75; 3 (more blocked) on claude-pool 8× · diurnal · heavy 0.75; 5 (switches) on claude-pool 8× · diurnal · heavy 0.75; 2 (more unserved) on claude-pool 8× · diurnal · over 1.1; 3 (more blocked) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4; 2 (never strictly less unserved than sticky)
- **gap-aware: does not pass**: 5 (switches) on claude-pool 8× · diurnal · measured 0.45; 2 (more unserved) on claude-pool 8× · diurnal · heavy 0.75; 3 (more blocked) on claude-pool 8× · diurnal · heavy 0.75; 5 (switches) on claude-pool 8× · diurnal · heavy 0.75; 2 (more unserved) on claude-pool 8× · diurnal · over 1.1; 3 (more blocked) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4; 2 (never strictly less unserved than sticky)

## Gap-aware gate, against today

| scenario | unserved ≤ today | blocked ≤ today | moves ≤ 1.2× today + 1 | accounts/week ≤ expiry |
|---|---|---|---|---|
| claude-pool 8× · diurnal · light 0.25 | pass (0.00 vs 0.00 %) | pass (0.0 vs 0.0) | pass (1.5 vs 1.0) | pass (2.8 vs 4.5) |
| claude-pool 8× · diurnal · measured 0.45 | pass (0.00 vs 0.00 %) | pass (0.0 vs 0.0) | FAIL (5.1 vs 3.3) | pass (5.5 vs 6.5) |
| claude-pool 8× · diurnal · heavy 0.75 | FAIL (1.07 vs 0.77 %) | FAIL (4.6 vs 4.8) | FAIL (10.8 vs 7.3) | FAIL (8.0 vs 7.3) |
| claude-pool 8× · diurnal · over 1.1 | FAIL (14.61 vs 12.37 %) | FAIL (93.5 vs 84.7) | FAIL (13.2 vs 10.1) | pass (8.0 vs 8.0) |
| claude-pool 8× · bursty · measured 0.45 | pass (0.00 vs 0.00 %) | pass (0.0 vs 0.0) | pass (4.7 vs 3.3) | pass (6.0 vs 6.5) |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | pass (0.00 vs 0.00 %) | pass (0.0 vs 0.0) | FAIL (4.1 vs 2.6) | FAIL (7.0 vs 6.8) |

### The owner's ledger, 2026-12-02 → 2026-12-06 (5h = week/8, assumed)

| scenario | strategy | hours with no account (med / p95) | sessions paused (med / p95, of N) | unserved % (med / p95) | lost at refills (account-weeks · % bought) | pool moves /day (5h · 7d · blocked · return) | cache rebuilt per return (weighted tokens) | accounts used /week | session account changes /day | expiry h/week · mode flips/day |
|---|---|---|---|---|---|---|---|---|---|---|
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 0.125 | today | 3 / 3 | 42 / 42 of 310 | 5.49 / 5.49 | 0.86 · 7.9 % | 5.3 (3.8 · 1.5 · 0.0 · 0.0) | — | 7.0 | 102.3 | — |
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 0.125 | expiry | 4 / 4 | 42 / 42 of 310 | 5.15 / 5.15 | 0.54 · 5.0 % | 5.3 (3.8 · 1.5 · 0.0 · 0.0) | — | 7.0 | 103.5 | — |
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 0.125 | priority | 3 / 3 | 25 / 25 of 310 | 2.34 / 2.34 | 0.98 · 9.0 % | 7.0 (3.3 · 1.5 · 0.0 · 2.3) | 2.00M | 7.0 | 112.3 | — |
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 0.125 | gap-aware | 3 / 3 | 25 / 25 of 310 | 2.34 / 2.34 | 0.98 · 9.0 % | 7.0 (3.3 · 1.5 · 0.0 · 2.3) | 2.00M | 7.0 | 112.3 | 0.0 · 0.00 |


Gap-aware gate, against today:

| scenario | unserved ≤ today | blocked ≤ today | moves ≤ 1.2× today + 1 | accounts/week ≤ expiry |
|---|---|---|---|---|
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 0.125 | pass (2.34 vs 5.49 %) | pass (9.2 vs 10.1) | pass (7.0 vs 5.3) | pass (7.0 vs 7.0) |

### The same with no 5h window

| scenario | strategy | hours with no account (med / p95) | sessions paused (med / p95, of N) | unserved % (med / p95) | lost at refills (account-weeks · % bought) | pool moves /day (5h · 7d · blocked · return) | cache rebuilt per return (weighted tokens) | accounts used /week | session account changes /day | expiry h/week · mode flips/day |
|---|---|---|---|---|---|---|---|---|---|---|
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 10 | today | 0 / 0 | 0 / 0 of 310 | 0.00 / 0.00 | 1.09 · 10.0 % | 1.5 (0.0 · 1.5 · 0.0 · 0.0) | — | 5.0 | 36.8 | — |
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 10 | expiry | 0 / 0 | 0 / 0 of 310 | 0.00 / 0.00 | 0.05 · 0.5 % | 1.8 (0.0 · 1.8 · 0.0 · 0.0) | — | 7.0 | 40.8 | — |
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 10 | priority | 0 / 0 | 0 / 0 of 310 | 0.00 / 0.00 | 1.09 · 10.0 % | 1.5 (0.0 · 1.3 · 0.0 · 0.3) | 0.43M | 5.0 | 36.3 | — |
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 10 | gap-aware | 0 / 0 | 0 / 0 of 310 | 0.00 / 0.00 | 1.09 · 10.0 % | 1.5 (0.0 · 1.3 · 0.0 · 0.3) | 0.43M | 5.0 | 36.3 | 0.0 · 0.00 |


Gap-aware gate, against today:

| scenario | unserved ≤ today | blocked ≤ today | moves ≤ 1.2× today + 1 | accounts/week ≤ expiry |
|---|---|---|---|---|
| replay · 2026-12-02T11:53 → 2026-12-06T02:20 · 5h = week × 10 | pass (0.00 vs 0.00 %) | pass (0.0 vs 0.0) | pass (1.5 vs 1.5) | pass (5.0 vs 7.0) |

### Reading

- The mode turned on only under over load (18.8 h a week, 0.82 changes a day). In every other
  scenario and in both replays gap-aware made the same choices as priority fill.
- The heavy scenario's gaps (2-3 h, on 5h windows) were not forecast: on seed 1 the path's own
  forecast gave a gap probability of 0.00-0.07 in the 24 h before each blocked hour, and 0.30 only
  at the blocked hour itself (112 decisions, max 0.30). The forecast credits a short window only
  through a calibrated nesting ratio, so short-window gaps under rising load stay below the
  threshold until they happen.
- Under over load, ranking by the soonest reset did not shorten the gap (54 h vs 47-48 h): the gap
  there is total demand over total allowance, not the order of use.

## The switching order: the soonest weekly refill first (2026-12-10)

Contestants: `today` (stay, then config order), `priority` (the priority order alone, the rule
production ran until this change: `selectionOrder: "priority"`), `refill` (the switching order
production runs now: the soonest weekly refill first, refills within an hour a tie broken by the
measured order). 4 seeds × 14 days, `--jobs 2`.

| scenario | strategy | hours with no account (med / p95) | sessions paused (med / p95, of N) | unserved % (med / p95) | lost at refills (account-weeks · % bought) | pool moves /day (5h · 7d · blocked · return) | cache rebuilt per return (weighted tokens) | accounts used /week | session account changes /day |
|---|---|---|---|---|---|---|---|---|---|
| claude-pool 8× · diurnal · light 0.25 | today | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 12.15 · 50.5 % | 1.0 (0.9 · 0.1 · 0.0 · 0.0) | — | 3.0 | 1.9 |
| claude-pool 8× · diurnal · light 0.25 | priority | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 12.75 · 52.4 % | 1.5 (0.6 · 0.1 · 0.0 · 0.7) | 0.08M | 2.8 | 1.7 |
| claude-pool 8× · diurnal · light 0.25 | refill | 0 / 0 | 0 / 0 of 212 | 0.00 / 0.00 | 12.04 · 49.8 % | 1.9 (0.8 · 0.1 · 0.0 · 1.1) | 0.04M | 5.3 | 1.9 |
| claude-pool 8× · diurnal · measured 0.45 | today | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 9.42 · 38.8 % | 3.3 (2.9 · 0.3 · 0.0 · 0.0) | — | 5.0 | 7.6 |
| claude-pool 8× · diurnal · measured 0.45 | priority | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 9.78 · 39.9 % | 5.1 (2.5 · 0.5 · 0.0 · 2.3) | 0.09M | 5.5 | 8.3 |
| claude-pool 8× · diurnal · measured 0.45 | refill | 0 / 0 | 0 / 0 of 375 | 0.00 / 0.00 | 8.60 · 35.4 % | 5.0 (2.6 · 0.1 · 0.0 · 2.4) | 0.10M | 6.3 | 8.3 |
| claude-pool 8× · diurnal · heavy 0.75 | today | 3 / 5 | 5 / 13 of 615 | 0.77 / 1.52 | 4.54 · 18.4 % | 7.3 (6.6 · 0.7 · 0.0 · 0.0) | — | 8.0 | 20.3 |
| claude-pool 8× · diurnal · heavy 0.75 | priority | 3 / 5 | 7 / 12 of 615 | 1.07 / 1.29 | 4.69 · 18.9 % | 10.8 (5.6 · 0.8 · 0.0 · 4.3) | 0.15M | 8.0 | 26.1 |
| claude-pool 8× · diurnal · heavy 0.75 | refill | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 2.84 · 11.4 % | 11.0 (5.8 · 1.1 · 0.0 · 4.1) | 0.15M | 7.5 | 27.3 |
| claude-pool 8× · diurnal · over 1.1 | today | 47 / 50 | 160 / 163 of 885 | 12.37 / 13.90 | 0.40 · 1.6 % | 10.1 (8.6 · 1.5 · 0.0 · 0.0) | — | 8.0 | 31.7 |
| claude-pool 8× · diurnal · over 1.1 | priority | 55 / 62 | 188 / 199 of 885 | 14.77 / 15.29 | 0.37 · 1.5 % | 13.5 (8.1 · 1.4 · 0.0 · 4.0) | 0.18M | 8.0 | 36.8 |
| claude-pool 8× · diurnal · over 1.1 | refill | 54 / 58 | 183 / 199 of 885 | 13.12 / 14.19 | 0.15 · 0.6 % | 13.4 (8.1 · 1.6 · 0.0 · 3.4) | 0.19M | 8.0 | 36.1 |
| claude-pool 8× · bursty · measured 0.45 | today | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 9.34 · 38.5 % | 3.3 (2.9 · 0.4 · 0.0 · 0.0) | — | 5.5 | 7.8 |
| claude-pool 8× · bursty · measured 0.45 | priority | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 9.58 · 39.1 % | 4.7 (2.3 · 0.4 · 0.0 · 1.9) | 0.14M | 6.0 | 9.5 |
| claude-pool 8× · bursty · measured 0.45 | refill | 0 / 0 | 0 / 0 of 362 | 0.00 / 0.00 | 8.61 · 35.3 % | 5.3 (2.6 · 0.2 · 0.0 · 2.1) | 0.11M | 6.8 | 9.9 |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | today | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 5.38 · 22.0 % | 2.6 (1.8 · 0.8 · 0.0 · 0.0) | — | 7.3 | 7.5 |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | priority | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 5.68 · 22.9 % | 4.1 (1.5 · 0.9 · 0.0 · 1.8) | 0.20M | 7.0 | 10.3 |
| claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4 | refill | 0 / 0 | 0 / 0 of 615 | 0.00 / 0.00 | 5.00 · 20.4 % | 3.6 (1.3 · 1.0 · 0.0 · 1.3) | 0.17M | 7.0 | 9.1 |

- **expiry: does not pass**: 3 (more blocked) on claude-pool 8× · diurnal · over 1.1
- **priority: does not pass**: 5 (switches) on claude-pool 8× · diurnal · measured 0.45; 2 (more unserved) on claude-pool 8× · diurnal · heavy 0.75; 3 (more blocked) on claude-pool 8× · diurnal · heavy 0.75; 5 (switches) on claude-pool 8× · diurnal · heavy 0.75; 2 (more unserved) on claude-pool 8× · diurnal · over 1.1; 3 (more blocked) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · diurnal · heavy 0.75 · 5h = week/4; 2 (never strictly less unserved than sticky)
- **refill: does not pass**: 5 (switches) on claude-pool 8× · diurnal · measured 0.45; 5 (switches) on claude-pool 8× · diurnal · heavy 0.75; 2 (more unserved) on claude-pool 8× · diurnal · over 1.1; 3 (more blocked) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · diurnal · over 1.1; 5 (switches) on claude-pool 8× · bursty · measured 0.45

- Lost at refills falls in every scenario against `priority`: light 52.4 → 49.8 %, measured 39.9 →
  35.4 %, heavy 18.9 → 11.4 %, over 1.5 → 0.6 %, bursty 39.1 → 35.3 %, 5h = week/4 22.9 → 20.4 %.
- Heavy load: no hour with no account and no paused session (priority 3 h / 7 sessions); unserved
  1.07 → 0.00 %. Over load: unserved 14.77 → 13.12 %, blocked 55 → 54 h, still above `today`
  (12.37 %, 47 h).
- Pool moves stay about as many as `priority` (1.5 → 1.9 light, 5.1 → 5.0 measured, 10.8 → 11.0
  heavy), so item 5 of the gate (moves ≤ 1.2 × today + 1) still fails where it failed; accounts used
  per week rise (light 2.8 → 5.3), the cost of spending allowance before it expires.

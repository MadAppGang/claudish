# Lane surveillance — crons, condensations, saturation, and the stop-for-handover

Written 05/12/2026. Read it at the start of every coordinator cycle, and before asking a lane to stop. It holds no state: the cron journal, the measured lists and the open user gestures live on the dashboards and in the coordinator seat's memory.

## Why this page exists

- On 05/12 the user moved the coordinator seat to the hub machine (po-2025). The evidence (hub corpus, cascade by value, capture census) and the decisions now sit on the same machine. ai-01 became a worker.
- The fleet-wide handover of 05/12 confirmed what the census measured on 04/12 (#1433, #700): saturated conversations and condensation thrashing are the largest avoidable cost, and they are fixed by restarting the conversation, not by routing.
- A drift on the PAYG rung of a cascade compounds within hours. It is watched every cycle, not once a day.

## Scope

A **lane** is a `machine:workspace` pair. Every lane whose traffic reaches the hub is measured. The claudish lanes are the coordinator's direct reports: it queues them, reviews them, and asks them to stop. A lane of another workspace is addressed through its own dashboard and its owner; the coordinator measures it and asks, it never acts inside it.

The user reasons by seat (`machine:workspace`). An aggregate by machine or by provider is never the answer to "who is burning".

## What the coordinator watches, every cycle

| Watch | Instrument | What triggers an action |
|---|---|---|
| Cron journal | each lane's own post (cron id, expression, model) on its workspace dashboard; `CronList` and the local transcripts on the coordinator's machine | a lane with no cron that should have one; two crons on one lane (split-brain); a cron still firing on a lane that announced a stop |
| Condensations and saturation | `python scripts/lane-saturation.py` — always up to date, answers in a second ([Saturation organ](#saturation-organ)). `scripts/compaction-census.py --per-session <captures> <since> <until>` stays the capture-side reference, for a verdict that is contested (dates as `2026-12-05T16-00-00`, hyphens in the time) | `boucle` or `session pleine` in the organ, never a rate; in the census, a session flagged **THRASH** (at least two condensations, at least one per hour, at least 30 priced requests) or **SAT**, since #1467 (its floor is at least 75 % of its peak) |
| Who pays | `scripts/payg-by-role.py --hours 2`, and the `[Failover] WALK` lines of the hub log | the PAYG share of a role moving up; walks landing on the PAYG rung |
| Hub health | `/health` and the coordinator skill's checks | as in the skill |
| WAN ingress (#1666, run on demand since 29/12) | `scripts/iis-seat-watch.py` on the IIS host, in the coordinator cycle — [usage and the probe filter](#wan-gate-per-seat-1666) | per-seat HTTP-port and volume flags; input coverage must be verified |

Instrument notes:

- **Start with the organ, not the census** (user 22/12: the reading is a continuous process, consulted on demand). The census is slow (roughly ten minutes per hour of captures) and the captures take one reader at a time. Run it once per window, in the background, with its output in a file.
- The census names a session id. The seat behind it is read from the capture body (`Primary working directory:`), or, on the session's own machine, from `~/.claude/projects/*/<first 8 chars of the id>*`.
- A floor of 0 is an instrument defect, never a free session.
- On the coordinator's own machine the fast cron journal is the `SESSION-ROSTER` section of `scripts/split-brain-scan.ps1` (local transcripts only); the session watch runs it every tick and journals the last three lines of its output: the two closing lines and, above them, the verdict line — `OK - none of the checked signatures found…`, the last flag, or an `INCOMPLETE SOURCE` line. At most one flag reaches the journal, the last one: run the script to read them all. Two ids flagged on one folder can be a re-arm after a restart: check that the older one still fires before calling it a double.
- The SAT share reads the session's **last** stretch, which the window end cuts short while the session is still live: the peak is under-read and the share inflated. The robust figures are the **absolute floor** (the first request after a condensation) and the **rate**. Before asking for a stop, read the floor after each condensation in the session's own transcript (`compact_boundary` entries, then the next assistant usage).

### WAN gate per seat (#1666)

`python scripts/iis-seat-watch.py <IIS log> --day <UTC day> --hub-log <hub log>` reads one UTC day of the site-49 log and prints one JSON line per seat and per 10-minute bucket: POST 443 by status, served POST, POST on port 80 with its earliest time (`flag_b`), `/health` probes, and the volume flag (`flag_a`). `--last30-ending <t>` prints the last 30 minutes instead, one line per seat. The script is on `main` (#2090, #2105) and is not scheduled: the coordinator runs it on demand. Its hub-probe part has been replayed twice on the hub's own log (29/12). A full UTC day read, with the volume flag, the port-80 flag and the hub-probe join together, is still owed. `skipped_rows`, in the first line of the output, counts the rows the reader left out, starting with those whose field count differs from the `#Fields:` line in force (11/12 day file, read by myia-po-2023: one header of 18 fields; 43 such rows, 22 at 11:24Z and 21 at 19:00Z, cause not established). The hub log is the hub's own `docker logs -t claudish-proxy`, never a sidecar's.

With `--hub-log`, a line is a return-probe **candidate** when it carries the probe's shape (one message, `max_tokens=100`, `ua=Bun/…`) **and asks the probe's model**. The model is what separates a return probe from the watchdog of the seat's host, which sends the same shape on `glm-5.2` every 5 or 15 minutes. The hub's `[Request]` line does not log the probe's own header (`x-claudish-probe`), so this is as close as the hub log gets. Two counts, never summed:

- `hub_probe_candidates`: lines asking the relay's probe model, `claude-haiku-4-5-20251001`. A seat that sets `CLAUDISH_RELAY_PROBE_MODEL` passes its value as `--probe-model`.
- `hub_probe_fallback_candidates`: lines asking the model of the probe's second attempt, `glm-5.3` (`--probe-fallback-model`). Ordinary traffic can ask for that id too, which is why it stands apart.

The first line of the output names both models (`hub_probe_model`, `hub_probe_fallback_model`): read it before the counts. Replayed by the coordinator on the hub log of 28/12 21:50Z → 29/12 04:56Z (31 234 `[Request]` lines; review of #2090, 29/12 04:57Z):

| Seat | Lines with the probe's shape | Model asked | What they are |
|---|---:|---|---|
| myia-po-2026 | 85 of 86 | `glm-5.2` | the host watchdog's probe, one every 5 minutes, forwarded by the sidecar |
| myia-po-2023 | 29 of 30 | `glm-5.2` | the same, every 15 minutes |
| five seats | 8 | `claude-haiku-4-5-20251001` | deep probes, in the two buckets where the hub had restarted (21:50Z, 01:00Z) |
| myia-po-2024, myia-po-2028 | 2 | `glm-5.3` | not identified in the review; `glm-5.3` is the model of the probe's second attempt (`relay.ts`, `DEFAULT_PROBE_FALLBACK_MODEL`), which fits a restart bucket — read from the code, not paired with a first attempt |

Read without the model, those 124 lines look like a relay flapping all night; 114 of them are the watchdog. The coordinator's second replay, once #2105 was in (29/12, hub log since 15:03Z, 18 414 requests), set 74 watchdog lines aside and counted 9 probe lines, all in the 15:00Z restart slice; each second attempt had its first attempt on the same seat.

### Cron table

`scripts/cron-fire-probe.py` clusters cron requests from one or more hub usage-ledger
files; `--sessions` joins a `live-consumption.py --json` export to name seats.
Optional `--declared` compares five-field schedules (local UTC+1 by default): a
fire matches a slot from its scheduled minute through the end of its +30th minute
(`--offset-max-min`, read at minute granularity).
Opening clusters can be censored; sub-half-period clusters are treated as continuations.
A slot inside any cluster's inclusive span is counted once in `hidden_slots` and excluded from eligible slots.
`late_clusters` counts all clusters starting strictly more than half the shortest declared period after their immediately preceding declared slot; a mismatch with `late_clusters > 0` may reflect a long tool call rather than a missed slot.
A window over 31 days or fewer than two fully observable slots is unobservable.
AUTONOMOUS sidecars are invisible, continuous sessions hide fires, and cadences
of 3 hours or longer need several days of ledger. Compare with lane declarations.

The declarations are the lanes' own `CronList` outputs, sent back by DM titled
`cron-table <machine:workspace>` (user 15/12: the DM is the official version,
never a reading of the ledger). `scripts/cron-table-ingest.py --messages <file>`
files them into `~/.claudish/cron-declared.json`: the lane reads the DMs with
`roosync_messages` and saves `{id, from, timestamp, body}` objects; the script
replaces each seat's `crons`, skips a DM older than the seat's `reported_utc`,
never touches `nominal` (the wanted cadence, filed by hand with the user's
quote), backs the registry up before writing and exits 1 on a body it cannot
read (no `CronList` line and no `No scheduled jobs`). A DM that says it is "pas la
version officielle" (a duplicate session's reading) is ignored. Two DMs of one
seat, 30 minutes apart at most, whose job ids share nothing print `DOUBLON?`:
a re-arm, or two live sessions each holding a cron — ask each session for its
`CronList` before filing anything by hand. `--dry-run` writes nothing.
A free-form line naming an 8-hex job id and a schedule is read too, with its
recurrence left unknown unless the line states it; a quoted `No scheduled jobs`
in a DM that names a live job id elsewhere leaves the seat as it is.

## Harness floor report

`scripts/harness-floor-report.py` measures the most recent main session's post-compaction floor for each observed `machine:workspace`, with a size-only breakdown and candidate savings. The hub writes the index and one `<machine>__<workspace>.md` per seat under `~/.claudish/lane-board/harness/`, and publishes Markdown to `G:/Mon Drive/Backups-Cloud/claudish/lane-board/harness/` when that drive is available. A lane reads its own seat file there; the index compares floors across seats. Tokens per component are estimates scaled to measured request usage, or a labelled characters/4 fallback. Missing traffic (including autonomous sidecars) is not evidence that a seat has no floor; an unobserved tool call is not proof the tool is unnecessary. Never run multiple capture readers concurrently or overlap the hourly lane-board reader at minute :23.

## The stop-for-handover

When a session reads `session pleine` ([Saturation organ](#saturation-organ)), the coordinator asks its lane to stop and hand over, so that the user restarts it on a fresh conversation. **Never on a rate of condensations**: a lane that works a lot condenses a lot, and a stopped lane produces nothing until the user comes back. A session with no gain carries a structural floor (harness and repository layer) or reads too much at once: a restart changes neither, and the lever is slimming or sub-agents. Measured on 05/12: two sessions born the same minute condensed every 7 to 20 minutes with a floor of about 100k tokens from their first condensation on. On 23/12, `myia-po-2024:CoursIA-3` obtained 16 requests per condensation before its restart, and 15 in the first interval after it.

1. **The coordinator asks.** It names the seat, the session id and the measure (gain, work per condensation, the window). It posts on the lane's workspace dashboard with a mention of `machine:workspace`, which lands in that lane's inbox as HIGH. When the session runs on the coordinator's machine, it also sends a Claude-Code session message. When it runs on another machine, the coordinator posts the first-reader relay (below) **in the same gesture**, naming the target session. A mention alone is read at the lane's next RooSync tool call, which is often the end of its cycle: on 05/12, of six stops requested between 22:15Z and 22:50Z, five were still unread at 23:22Z.
2. **The lane executes.** It writes its handover file (format: `docs/reference/handover.md`), commits or saves what is in flight, deletes its cron (`CronDelete`, then `CronList` must be empty), posts `[DONE]` + `[HANDOVER]` on its workspace dashboard with the resume phrase, and takes no new task.
3. **The coordinator verifies by effect.** It reads the lane's post and the empty cron, and checks that the hub no longer sees new requests from that session. Then it adds the lane to the global relay (next section).
4. **The user restarts the lane.** The new session arms one cron and posts its id. The coordinator removes the line from the relay entry.

**The seat is the session the user speaks to (user, 20/12: « Si je parle à quelqu'un il devient le siège quelque soit le contexte »).** A session the user restarts, or talks to, takes over every mandate of the lane at once and arms its cron without waiting: a lock or a cron left by a crashed or frozen session never makes it wait, and an old session that does not answer is not proven dead — it is simply no longer the seat. The new session's first post on its workspace dashboard is tagged `[REPRISE]` and names `session=<first 8 characters of CLAUDE_CODE_SESSION_ID>`; it is posted only once `CronList` shows the new session's own cron armed, so an old session never cedes to a seat whose `CronCreate` failed and the lane is never left without a cron. Every session reads that tag at the start of each wake: a `[REPRISE]` posted by its own lane — same machine AND same workspace, because one workspace dashboard is shared by every machine of that workspace — newer than its own `[REPRISE]` (or, if it never posted one, than its own first post) and naming another session means it is no longer the seat, so it keeps what it produced, deletes its own cron and posts `[HANDOVER]`, without starting work. The comparison is with its own `[REPRISE]`, not its own last post: an old session whose cycle straddles the new `[REPRISE]` posts after it and would never cede, while two resumes on the same day must leave exactly one seat, the later one — each reads the other's `[REPRISE]`, and only the older session finds one newer than its own (review of roo-extensions#5556 by myia-web1:roo-extensions, 20/12). A lane never deletes another session's cron; two sessions of the same lane never receive contradictory instructions. When the coordinator sees two sessions on one lane, it names the seat (the latest user interaction) and never asks the new one to wait. The reader that names it on a machine, and shows what the previous session was doing, is `scripts/seat-takeover.py` (`docs/reference/ops-scripts.md` § Seat takeover).

## Reaching a lane fast: the channel ladder

| Channel | Reaches | Latency | Wakes an idle interactive session |
|---|---|---|---|
| Claude-Code session message (`ListAgents`, `SendMessage`) | sessions on the **same machine** only | immediate | yes |
| RooSync DM, or a dashboard mention of `machine:workspace` | that lane's inbox, as HIGH (a machine-only mention reaches every lane of the machine) | the lane's next tool call | no |
| `global` post | every lane, through the notification footer on its next tool call | the lane's next tool call | no |
| `machine` dashboard post | the lanes of that machine that read it | pull only: unlike `global`, the machine dashboards carry no notification footer today | no |
| `[WAKE-CLAUDE] machine:workspace` | starts a **new headless** `claude -p` in that workspace | about 20 s (the listener polls every 20 s) | no: it never resumes the interactive conversation, and it refuses to run inside a live interactive tree |

**The first-reader relay.** A mandate that must reach every session of a machine is posted once on `global` (crossPost to the machine dashboards). The first session of each machine that reads it relays it by Claude-Code session message to the live session of each lane the mandate targets on its machine (`ListAgents`; every lane, for a machine-wide mandate), and says on its dashboard that it did. A sleeping machine is reached when the first of its lanes wakes on its own cron.

**A stopped session stays reachable, and a message wakes it.** A session stopped for handover keeps its window open until the user closes it, and `ListAgents` still lists it. A Claude-Code message wakes it at its full floor. Measured on 05/12 on the hub machine, two stopped sessions were woken by relays and replies. One condensed at once and ran a whole work cycle beside its lane's live session. The other condensed four times in 35 minutes, partly on PAYG. So a relay or a reply goes only to the **live** session of each lane: in `ListAgents`, the one started after that lane's restart. Never send to every session of a machine while stopped sessions are open. A stopped session that is woken anyway answers in one line, naming its lane's live session, and does no work.

**Addressing a session message.** `ListAgents` names a session by its conversation title and a ref — not by its session id, not by the folder it runs in — and a message wakes an idle session. Match the session the coordinator named before sending: on the session's own machine its transcript is `~/.claude/projects/*/<first 8 chars of the id>*.jsonl`, and its `ai-title` lines carry the title `ListAgents` shows. When two lines could be the target (four live conversations of one machine carried the same generated title on 12/12), do not send: say so on `global`.

A mis-addressed relay costs a turn elsewhere. Measured on po-2023, 12/12: a handover relay meant for `4665c2fd` (listed as "TP NB 60 Génération Image") was sent to `coursia-92`, an empty conversation of the same folder whose SessionStart hook records are timestamped 08:00:01Z — the only listed name that looked like the workspace. The woken session spent about 34 minutes (201 transcript lines) establishing that it was not the lane, while the order had already reached the named session at 11:38:35Z. Delivery is read, never presumed: the target's transcript carries a `queue-operation` `enqueue` line within the second of the send, and `success: true` only means the message sits in that session's inbox.

## The global relay of user gestures

The coordinator keeps **one** entry on `global`, tag `ASK-USER`, titled for the lanes that wait for the user. It is updated only when it changes. One line per lane:

- the seat (`machine:workspace`);
- since when (UTC);
- what is awaited (a restart on a fresh conversation, an elevation window, a key, a click);
- the resume phrase, or the command the lane gave.

A line leaves the entry when its effect is measured, for example when the restarted lane posts its new cron.

## User questions

User questions live **only** on `global`, mutualised across lanes (the user's mandate, posted on `global` on 05/12 at 15:48Z; sources: `.claude/skills/claudish-coordinate/reference.md` § Mandats du 05/12). Each lane keeps one `ASK-USER` entry there, updated on change, and an answer is marked there. Any lane can restitute everyone's open questions by reading the `ASK-USER` entries of `global`, or with the roo-extensions read-only organ `scripts/diagnostic/collect_open_user_questions.py` (run from a roo-extensions checkout). A claudish lane's local file, if it still exists, is only a pointer. The fleet text in `~/.claude/CLAUDE.md` (§ User Arbitration, deployed from roo-extensions) still prescribes a per-machine registry: until roo-extensions updates it, this rule binds the claudish lanes only.

## Who does what

| | Coordinator (po-2025) | claudish worker | Any lane of the fleet |
|---|---|---|---|
| Measure saturation, condensations, PAYG | every cycle | its own seat's evidence, on request | — |
| Publish its own cron | yes | at every arm and delete | at every arm and delete |
| Stop for handover | asks | executes | executes when its coordinator or the claudish coordinator asks |
| Relay user gestures to `global` | yes | no | no |

## Lane board

`scripts/lane-board.py` generates a French HTML, Markdown, JSON and XLSX snapshot under `~/.claudish/lane-board/`, and publishes HTML, Markdown and XLSX to the configured cloud directory when the drive exists. Its summary uses the last three hours for liveness, session saturation, provider and PAYG; consumption uses 24 hours. The session-to-lane map, `session-map.json`, comes from the same ledger: every request of a Claude Code session carries its folder (`cwd_tail`), the declared seat the session worked in most names the lane, and a worktree folder never replaces a seat. The lane is counted again on each run over the 24 hours it reads, so a session that worked in two declared seats changes lane when the first seat's lines leave that window. No capture is read (until 22/12 a pass over 1.5 hours of captures built the map, and the task's ten-minute limit killed 17 of 170 runs on it, #1891). Productivity counts default-branch commit trailers and squash-style PR suffixes from the GitHub REST API, cached for one hour per repository; a suffix is only an approximation of merged PRs. The planned hourly task runs at :23; registration is a separate operator action. Regenerate with `python scripts/lane-board.py`. The GitHub and probe calls are bounded, their failures are displayed, and their sum stays under the task's own limit. A lane whose last request is older than twice its declared period is flagged `silencieuse`, unless its newest post on its workspace dashboard is a `[HANDOVER]` (#1762): that lane closed its cron on purpose and is flagged `éteinte pour passation`, with the handover date, instead (measured 23/12 07:23Z: `myia-po-2026:CoursIA-3`, off since 22/12 18:09Z after the user-requested handover, `[HANDOVER][DONE]` at 21:22:18Z). The dashboards are read from the RooSync shared state (`ROOSYNC_SHARED_PATH`, else `G:/Mon Drive/Synchronisation/RooSync/.shared-state`; `--dashboards-dir` overrides), and only for seats already flagged silent: live `workspace-<workspace>.md` first, then its archive files newest condensation first; the machine dashboard is not read (it still holds a stale post of the seat). An absent directory leaves the silent flag unchanged.

The hub ledger misses AUTONOMOUS sidecar traffic and sessions not reaching the hub; its history begins 15/12 at 06:58 UTC. Missing files, sessions without a folder (counted in the header), an absent probe and cached GitHub data must not be read as zero activity. The cron probe's own verdict is labelled as such, not independently verified. Ledger compaction drops are an approximation of the capture-based census, not the same instrument; the rule and its measured error are under [Saturation organ](#saturation-organ), which shares it.

## Saturation organ

`scripts/lane-saturation.py` (#1887) answers "which seats are saturating right now" without a capture pass. It reads the hub's usage ledger only, and only the lines appended since its last run, so a cycle — or the user — consults it at any time:

```
python scripts/lane-saturation.py                              # last 3 hours, every live seat
python scripts/lane-saturation.py --hours 6 --min 1            # wider window, from one condensation
python scripts/lane-saturation.py --lane myia-po-2023:CoursIA  # one seat, with each condensation
python scripts/lane-saturation.py --watch 10 --known c91d631b  # returns on the first new loop or burn
```

The task `ClaudishLaneSaturation` runs it every ten minutes and leaves the last reading in `~/.claudish/lane-saturation/current.md` and `current.json`, always over three hours. The scheduled run and a run by hand use the same store: whichever comes first reads the new lines. Register it with `scripts/register-lane-board-task.ps1 -Script D:\dev\claudish\scripts\lane-saturation.py -TaskName ClaudishLaneSaturation -EveryMinutes 10 -AtMinute 8`, `-WhatIf` first.

**Reading it.** One line per session: condensations in the window, rate per *active* hour (gaps above ten minutes are not counted), context floor at birth and now, **work per condensation** (median number of main-thread requests between two condensations), **gain** (what a new session would obtain more than this one between two condensations: (T−B)/(T−F), with T the context when a condensation starts, F the floor now, B the floor at birth), who paid.

**The rate is not a verdict (#1946).** A lane that works a lot condenses a lot. User, 23/12: « 4 condensations en 1h ça n'est pas le signe d'une lane qui est saturée et condense en boucle (même si ça peut), c'est le signe d'une lane qui travaille.... » A client-side guard that stopped a session above four condensations per hour stopped working lanes that day. Over 16 to 23/12, that rule names 101 of the 453 sessions that condensed; the loop below names 6. So the reading is the work obtained, then the cause:

| Reading | Measure | What repairs it |
|---|---|---|
| `boucle` | three intervals in a row with fewer than ten requests (median of all intervals: 41; one in ten is under 15) | act in the same cycle, by the cause that follows it |
| `session pleine` | gain ≥ 1.25, three condensations in the window, six in its life | **a handover**: a new session starts from the birth floor |
| `grosses lectures` | 5 k tokens or more per request | sub-agents, long outputs to files. A handover changes nothing |
| `plancher lourd` | the floor at birth is 40 % or more of T | fewer tools and instructions. A handover changes nothing |

Two seats of 23/12, at 5.2 and 4.1 condensations per active hour: `myia-ai-01:CoursIA` `3a292a0d`, gain 1.00 and 8 k per request, was reading pull requests itself and needed sub-agents, not the stop it was given; `myia-po-2025:CoursIA-2` `766eb0e2`, gain 1.47, was full.

A last mark, `remplacée par <session>`, is added when the lane goes on in a newer session: nothing is left to ask of the old one, and its readings still say why the lane moved.

**What DeepSeek cost, and who spent it (#1930).** Under the sessions, one line per consumer: a scoped key (`clé hermes-bot`), else the lane of the session, else the folder. A consumer is there because it paid, condensed or not: the bots and the sub-agents, whose share has its own column, are usually above the lanes that loop. The dollars are the provider's list price at the hour each request was sent, half price outside 01–04 and 06–10 UTC on weekdays; the price is a constant of the script and the output carries the date it was last compared with the provider's page. Compare it again when the table and the provider's console disagree. Only the provider `deepseek` is priced: the same model served by another plan costs that plan's quota, not dollars. A day read on 23/12 (22/12 08:00 to 23/12 08:00 UTC) gives 60.69 $ over 22 166 requests, and an independent sum of the same ledger lines gives the same figure. A call that does not go through the hub is not there.

**`--watch HOURS`: the alert between two cycles.** It stays up, reads again every five minutes and exits 0 with one line per finding as soon as there is one, so that an agent runs it in the background and is woken by its end:

- `BOUCLE`: a session whose loop, as defined above, ended within the last hour, and that no newer session replaces; the line gives the gain and the cause;
- `DÉPENSE`: a consumer that spent 2 $ or more of DeepSeek in the last hour.

`--known` takes the sessions, lanes or keys already dealt with, and is why the watch is worth running again after an alert. It exits 3 when the hours have passed without a finding, with the time of the last request read, and 1 when it read no request at all: that is a missing ledger, not a calm fleet.

A machine that sent nothing in the window is named with its last passage; an absent seat is never printed as a calm one. A session is attributed to the declared lane of its folder (`cwd_tail`) when the board's `session-map.json` does not know it yet.

**The condensation rule, and what it is worth.** A condensation is a main-thread context that falls to 80 % or less of a previous context of at least 100 k tokens. The threshold was 60 % until 22/12, which missed the sessions this reading exists for: with a floor at 100 k and a trigger near 150 k, a condensation keeps two thirds. Measured against the census over the same three hours (22/12, 10:08 to 13:07 UTC, 236 condensations): 60 % found 217 with a summed error of 23 per session, 70 % found 227 (13), 80 % found 233 (9). The thread is every role that carried a context of 100 k or more, because a session keeps its thread when the user changes its model. `lane-board.py` uses the same function, so the two never disagree on a count.

**A change of provider is not a condensation (#1942).** The context is what the serving provider counted, and two providers do not count one conversation alike: on a session that alternates between GLM and Kimi, Kimi can read a quarter less, and until 23/12 every switch to it was a condensation (`myia-ai-01:hermes-agent`: 18 read in four hours, 2 real, and a stop asked on that reading). Such a fall is given back in one step when the first provider counts again; a condensation is not. Over 15 to 23/12, 702 falls came at a change of provider: 149 were given back (ratio of what the return gives over what the fall took: 0.9 or more), 507 were not (under 0.8), 8 lie between, and 38 had no return. **A fall whose first provider has not counted again yet is still counted**, so a live reading can hold one for a few minutes. Before a stop is asked, read the `--lane` line of the seat: falls of about a fifth, minutes apart, on a session with two payers, are this and not a loop.

**A burst of side requests on the thread's own role is not a condensation (#2015).** A session's side requests share its id, role and provider: a burst of at most 30 requests of at most 30 k tokens each, after a context of at least 100 k, is dropped from the thread when the next request comes back to at least 90 % of that context. Over 20 to 26/12, 12 falls out of 8 408 were these. A low context that stays low is kept and counts as the fall it reads like; a burst still running cannot be classified until the return. The exception has a limit: a real condensation whose next request returns to 90 % in one step (a single turn re-reading most of an old 200 k context) is read as a side burst and its fall is lost, and a real fall followed by one high row and nothing more is not counted until a later row brings it back. Past 30 rows, a row over 30 k, a return under 90 %, or below 100 k before the burst, nothing is dropped.

**Checked against the engine itself.** A local transcript carries one `compact_boundary` line per compaction, written by Claude Code. On this machine's 18 sessions from 16 to 22/12 (667 markers), the rule finds 645 of them and adds 7 drops that match no marker. Widening the thread to *every* role of the session, instead of the roles that ever carried 100 k tokens, finds the same 645 and adds 14. The missing 22 are not explained; the two known blind spots are a context below 100 k and a stretch served by an AUTONOMOUS sidecar.

**Limits.** The work is counted in requests, not in results: a session that spends forty requests for nothing is not seen. Only the main thread is counted: a session that delegates everything and condenses every two or three requests of its own is a loop of `grosses lectures`, however much its sub-agents do; what repairs it is shorter sub-agent reports, not a handover. A side call on the thread's own role can read as a fall to about 5 k (`ccb69450`, 18/12): a loop whose floor is that low is this and not a loop — alone it covers what the burst rule does not catch (over 30 rows, a row over 30 k, a return under 90 %, a burst still running). It sees what the hub sees: an AUTONOMOUS sidecar's traffic is absent. The same gap can excuse a real condensation as a change of provider, because nothing bounds the age of the reading before the return: on one sidecar's own ledger, a reading 3 h 50 old did it once (1 of 105, #1943). A day file that is rewritten is read again only if it is shorter than what was already read; one cut and refilled to exactly the same length is not seen (the hub only appends). A `/compact` asked by hand, or a rewind that drops a fifth of the context, counts like an automatic condensation.

**Cost, and the reader rule.** First run over two days of ledger: 7.5 s. Following runs: under one second for about 1 MB of new lines (measured 22/12). It therefore runs through the xx:55 to xx:07 window that [traffic analysis](traffic-analysis.md) closes to readers of the captures share: that rule protects the disk from long reads during the compaction, and this one is a local append-only read. It never opens a capture.

## Known limits

- The `machine` dashboards carry no pull notification: only `global` has the footer. Adding one belongs to roo-extensions.
- The lane board depends on declarations collected separately; absent declarations are not evidence that a lane has no cron.
- A Claude-Code session message does not cross machines: remote control is disabled on the fleet.

# Budget failover + Qwen thinking — full reference

**Deferred from `CLAUDE.md` (v7.2+ section).** The config table and the arming/quota gotchas stay in `CLAUDE.md`; this file holds the rationale and the measurements. Canonical env template with inline comments: `.env.sidecar.example`.

## Not the same thing as `FallbackHandler`

`FallbackHandler` swaps *providers* for the *same* model when a provider is unhealthy — a transport concern. Budget failover substitutes the *model itself* for a whole **role** (`opus`/`sonnet`/`haiku`/`fable`) when that role's metered plan is exhausted — a subscription concern. They compose: a failover target still gets the normal provider fallback chain.

## Why it exists

The cluster runs on weekly-metered plans (Anthropic, MiniMax, Z.AI). When a plan burns faster than its reset window, the choice is to stop working or to serve the role from another pool. Serving it *silently* is the dangerous option: the agent keeps assuming capabilities it no longer has, or — in the MiniMax→DeepSeek direction — fails to use capabilities it just gained. So every substitution is announced.

## Where the notice goes: condensation

`ComposedHandler` appends it to the collected message on the non-streaming path (`stream: false`), which in practice is `/compact`. That boundary is chosen because it is the only moment in an agentic session where the context is rebuilt from scratch anyway — the notice costs nothing there, is guaranteed to survive into the continuing context, and the prompt cache is already cold so re-routing is free. `appendFailoverNoticeToMessage` targets the **trailing** text block (clients may read `content[0]`) and **never throws**: a thrown error would turn a working condensation into a failed one, and a session that cannot condense eventually stalls.

## Configuration (env, read at proxy startup)

| Var | Meaning |
|---|---|
| `CLAUDISH_FAILOVER_<ROLE>` | Routing target for the role. Any spec `getHandlerForRequest` accepts. |
| `..._LABEL` | Human name used in the notice. Defaults to the target string. |
| `..._DIRECTION` | `degraded` (default) · `improved` · `lateral`. Unset means degraded — never flatter the substitute. |
| `..._NOTE` | Extra guidance appended to that role's notice line — the condensation notice and the per-session stream notice alike. |
| `CLAUDISH_FAILOVER_ACTIVE` | Roles armed **now**, comma-separated, or `none`. Use to conserve a plan *before* it dies. A `role@machine` piece (e.g. `haiku@myia-po-2027`) arms the role **only for requests whose `X-Claudish-Machine` names that machine** (case-insensitive); every other machine stays on the nominal. The route keys those requests on a `machine:<name>` bucket, so the cascade and the notices follow unchanged, and the per-session notice states the operator routing instead of an exhaustion. |
| `CLAUDISH_FAILOVER_AUTO` | `1` = also arm on genuine upstream quota exhaustion. |

**With nothing set, every code path is inert** — no routing change, no notice, zero added bytes. Configuring a target does **not** activate it; arming is separate and deliberate.

**`isQuotaExhaustion` is deliberately narrower than `FallbackHandler.isRetryableError`.** 402 arms on status alone; 429 arms only when the body names a quota/credit/balance/weekly/plan wall — a plain per-minute rate limit must **not** burn the weekly switch because a burst hit a 60-second window. 401 and 404 **never** arm: those are wiring mistakes, and swapping the model would hide a bad key or a bad model id behind a plausible-looking answer.

**Placement.** These belong on the machine that actually *calls* the models. A NOMINAL sidecar only relays, so on a sidecar they matter solely for AUTONOMOUS (hub-down) mode — the hub is the normal home. A failover target must be resolvable *on that machine*: pointing a sidecar at a custom endpoint defined only in the hub's `config.json` configures a fallback that fails exactly when it is needed.

## `CLAUDISH_QWEN_THINKING`

Qwen reasons by default, so an unset `thinking` is not neutral — it means "think, at length", and the Token Plan bills on **output**. Values: `disabled` (default) · `passthrough` · `budget:<n>`. Re-read on **every request**, deliberately: the fleet flips this during a budget crunch, and a cached value would require restarting the proxy that is at that moment the thing keeping everyone working.

The subtlety this encodes: Qwen exposes **two switches on two wires, and each endpoint ignores the other's form**. The OpenAI-compatible endpoint takes `enable_thinking` + `thinking_budget`; the Anthropic-compatible one takes the native `thinking` object. `QwenModelDialect.prepareRequest` therefore branches on `ctx.wireFormat` (`PrepareRequestContext`, threaded from `ComposedHandler.resolveStreamFormat()`). Before this, the adapter converted `thinking` → `enable_thinking` unconditionally, which on the Anthropic wire **deleted the only switch that works**.

Measured against Qwen Token Plan, `max_tokens: 400`, prompt `"Reponds exactement: ok"` (2026-08-11): baseline `67 in / 43 out` with a thinking block; `enable_thinking: false` → `67 / 48`, still thinking; `thinking: {type: "disabled"}` → `31 / 1`. Note the **input** count moves too (67 → 31) — Alibaba appears to inject a reasoning preamble when thinking is on. That makes a crisp post-deploy check: **if `input_tokens` drops from 67 to 31 on that prompt, the native switch reached Qwen.**

---

# Cascade, notices and backoff (merged from `CLAUDE.md`, 2026-08-23)

Detail deferred from the decision layer when `CLAUDE.md` was restructured. Source commits:
`823e614` (transitive cascade + recovery notices), `7a94e23` (stream notice + `NativeHandler`
status propagation), `30a974f`, `a84f509` (auto-arm TTL), `65e1822`/`d211972`
(`CLAUDISH_FAILOVER_ROLE_MODELS`), `6bd6f7a` (fail-forward), `b8e47ba`/`ffb7f39` (reset-time),
`ca97e58` (`CLAUDISH_GLM_THINKING`).

## Transitive cascade of degradations (2026-08-12)

A role's failover is an **ordered list of substitute steps**, not a single target. When the nominal
walls, serve step 0; when step 0 *also* walls, serve step 1; and so on. Opus to GLM today is not a
special route — it is Opus to Qwen where Qwen is also dead, so the walk falls to Qwen's own successor
GLM. The last step (typically PAYG) is always served when everything above is down, because PAYG has
no weekly wall.

**GLM is a rolling ~5h window** — it dies AND restarts every 5h, not a consumable pool like the Qwen
weekly quota; DeepSeek PAYG fills GLM's holes. Modeling the cascade as a walk means the expected
end-of-week state (GLM down 3-4h, PAYG holding everyone for ~1h until the GLM reset) needs no new
routing: each step simply walls in sequence.

## Pin the PAYG step to a rolling alias, not a versioned id (2026-09-10)

A versioned id pinned in a cascade never updates itself: a new provider build arrives and the step
keeps serving the old one until an operator edits the env and recreates. DeepSeek PAYG exposes
`deepseek-flash` as a **rolling alias** alongside versioned ids — and its `/models` listing is
incomplete: versioned ids it does not list still serve (probe before trusting either direction).
Pinning the final PAYG step to the alias (`ds@deepseek-flash`, hub po-2025 since 2026-09-10) adopts
each new Flash release **the moment the provider rolls the alias**, no nudge. Trade-off: an alias
roll is unreviewed — after any provider release, check which build the alias actually serves.
Subscription steps (`qwen-token-plan@deepseek-v4.1-flash`, hub po-2025 since 2026-09-23) stay version-pinned because plans
publish versioned builds only: those DO need the manual env-edit + drained recreate. Build selection is
evidence-based: on 2026-09-23 the HF catalog showed `DeepSeek-V4-Flash-0731` (2026-07-31) superseded by
`DeepSeek-V4.1-Flash` (2026-09-10) — the old id was replaced after an acceptance probe (`deepseek-v4.1-flash`
200 on the MaaS subscription; the dash spelling `deepseek-v4-1-flash` is 400). When probing
an id one-shot (`stream:false`), give it `max_tokens ≥ 64` — the thinking block consumes the budget
first and a low cap returns empty text, which reads like a failure but is not.

When the plan's build changes, the **consumption readers** must learn the new id: `scripts/lib/lane_table.py`
holds the list (`TOKEN_PLAN_BUILDS`, #1801 — explicit ids, never a date pattern) that `payg-by-role.py`,
`traffic-consumption.py`, the usage store (`lib/usage_dims.py`) and the reference pass
(`lib/usage_family.py`) all read. Measured 18/12 on the hub's ledger (211 305 lines, 15/12 → 18/12): the
plan served `-1214` and the unversioned `deepseek-v4.1-flash`, PAYG served only `deepseek-flash` and
`deepseek-v4-flash` — and every reader counted the plan's turns as `ds@ PAYG` while the list held the
`-1017` literal alone.

## Environment, per step

All `>`-separated fields are position-preserving against the step list.

| Variable | Meaning |
|---|---|
| `CLAUDISH_FAILOVER_<ROLE>` | Ordered cascade of substitutes, `>`-separated. Step 0 serves when the nominal walls, step 1 when step 0 also walls. No separator = single-step (backward compatible). The nominal itself is NOT in the list. Any spec `getHandlerForRequest` accepts, per step. |
| `..._LABEL` | Human name(s) for the notice. Missing/padded entries default to the step's target string. |
| `..._DIRECTION` | Per step: `degraded` (default) · `improved` · `lateral`. Unset means degraded — never flatter the substitute. |
| `..._NOTE` | Extra guidance appended to that step's notice line. |
| `..._RESET` | Operator-declared wall-lift time per step, ISO 8601 (empty entry = none). While set and in the future the step is skipped entirely — no probe — then probed the moment it passes, so recovered budget is consumed rather than stranded. For walls whose body carries no date (Mistral's subscription 402). A body-parsed date (Qwen names its reset instant, MiniMax counts down — `parseResetAtFromBody`) **wins over** the declared one. Log surface: `ttl=until <ISO>` instead of `ttl=<N>min`. |
| `CLAUDISH_FAILOVER_ROLE_MODELS` | Deployment-specific `pattern:role,pattern:role` aliases (lowercase substring match) so clients naming the nominal model directly (`glm-5.3`, `MiniMax-M3`) instead of a role keyword (`claude-sonnet-4-6`) still get cascade protection. Role keywords win when both match; unset = keywords only. Used by `roleFromModelName`, the single role-detection source shared by the swap and the cascade loop. |

### Nominal mapping and failover must not duplicate a target

The nominal itself is never a cascade step. A target present both as a role's nominal and in its `CLAUDISH_FAILOVER_<ROLE>` would make a quota wall retry the same target, consume an extra upstream round trip, and emit a misleading fallback notice.

Fable is the worked example. While the active profile mapped Fable directly to `cx@gpt-6-astra`, `CLAUDISH_FAILOVER_FABLE` had to stay empty. A cutover to native Fable has to be one configuration change: the direct Astra mapping removed so that native Fable becomes the nominal, and Astra set as Fable step 0 in the same gesture. The hub is in the post-cutover form (read in the container on 05/11: `CLAUDISH_FAILOVER_FABLE = cx@gpt-6-astra > role:opus`, `docs/deployment/fleet-state.md`), and since its recreate of 13/11 08:34:38Z its profile names `claude-fable-5-2` as the nominal.

Native Anthropic Fable is not restricted to ai-01. The sentence that said so here predated two statements of the user: the policy of 20/10 (every machine authenticates its own Anthropic use, no hard per-machine restriction; `CLAUDE.md` §Traffic Analysis & Anthropic Policy) and the mandate of 13/11, verbatim: « Il faut également s'assurer que tous les workspaces claudish et les side-car sont cablés pour faire tourner la dernière version 5.2 de Fable ». What is wired and what has been measured, seat by seat: `docs/deployment/fleet-state.md` §Fable role. How a seat names the role: `docs/reference/model-routing.md` (client settings carry the role, the profile carries the version).

⚠ **Compose passes these one by one.** `_RESET` was missing from the passthrough until `ffb7f39`,
so only the body-parsed path (Qwen) worked; Mistral's silent 402 fell back to a 10-60 min backoff and
was re-probed in a loop instead of being held until its real reset date. Verify with
`docker exec <container> printenv CLAUDISH_FAILOVER_SONNET_RESET`.

### Per-machine nominal (#1490)

A shared proxy (the hub) normally gives a role ONE nominal for the whole fleet, so a machine that must run a substitute *as its nominal* — the 06/12 arbitration: Terra becomes the sonnet nominal of `myia-po-2025` ONLY, with no failover arm anywhere else — used to have no expression: a cascade step would have been a substitution (announced, arm-dependent, walked by every machine), and a role mapping would have moved the whole fleet.

`CLAUDISH_MACHINE_NOMINAL=<role>@<machine>=<target>[, …]` (read at startup, compose-passthrough) adds that expression. For a request of `<role>` carrying `X-Claudish-Machine: <machine>`, the candidates are, in order:

1. **the override target** — served as the machine's nominal: not announced, books no failover, no `servedUnderWall`;
2. **the role's fleet nominal** (`modelMap[role]` / `--model`) when the override's bucket is WALLED — announced like any substitution, recorded with `machineNominal` so the notice names the exhausted override, and its wall/refusal/success is booked on the FLEET bucket (`attemptBucket`), so one machine's Terra exhaustion never arms or voids the fleet meter and vice versa (N4b–N4e, N5);
3. **the role's cascade** when an arm holds or both buckets are walled — unchanged walk.

**The phase is a pure function of state, re-read every attempt** (`machineNominalPhaseOf`): `nominal` while the override's bucket is free, `fleet` when it is walled and the fleet's is not, `cascade` when an arm holds. So the machine returns to its own nominal by itself when its wall lifts — no gesture, no timer — and a fleet-metric wall alone never diverts it (N5).

**An explicit arm outranks the override** — `configArmHolding(role, bucket)` is tested against the request's bucket before anything else, so a role-wide or `role@machine` `CLAUDISH_FAILOVER_ACTIVE` keeps the request on the cascade (N6, including a stream-arm wording assertion and the arm-plus-walled-override case where the fleet nominal is never offered).

**Bookkeeping** — the loop's cap grows by one for a machine with an override (three candidates: nominal, fleet nominal, cascade; N4e), the fleet-nominal serve reuses the delegation `forceTarget` seam so the 2a swap cannot pin a session the loop never pinned, and the #681 jump re-resolves the override for `sonnet` (N13). **An unroutable override** (#769 class: a `RoutingError` at construction) is skipped with one `[Nominal] SKIP machine override …` line and maps `nominal → fleet`, the attempt being SPENT — a mis-set flag cannot loop, and the mutant that drops the flag fails N10 by name rather than hanging the suite.

**An Anthropic model as a machine nominal (#1916)** — `sonnet@<machine>=claude-sonnet-5-6`, written bare. Two things failed before 23/12, both measured on the hub's image with a stubbed upstream:

- the native lane took its version from `modelMap.sonnet`, a GLM id, so the client's own `claude-sonnet` went out, which Anthropic does not know. The pin now reads the model the attempt really serves. The same line repaired two other native attempts: a cascade step that names an Anthropic model, and a delegated role (`role:opus` under Fable), which was called with the Fable id and recorded its refusal as an Opus wall;
- a client without an Anthropic login (a script on a claudish key) got the native lane's 403 (#296). `nominalMachineOf` now resolves such a request as if its machine had no override: the fleet nominal serves, unannounced. The machine's arms, step exclusions and lane budgets still apply to it.

When the account's week is walled (429), the request falls to the fleet nominal, announced, and the wall sits on the bucket of that one Anthropic model (`anthropic-native/<id>`): the machine's Opus requests are not diverted. A 529 or a 429 that names no quota reaches the client as on any native request. The setting covers EVERY sonnet request that carries the machine's header, not one workspace. Pins: `proxy-server-native-machine-nominal-route.test.ts` (M1–M14).

**Guards that keep it inert**: unset/empty is byte-identical (every piece of the non-override path keys off `machineNominal === undefined`); a malformed piece (unknown role, machine with a structural character, empty target) is warned and skipped, the others applying (N8); the header is trimmed and lower-cased and no header never matches (N3); an explicit pin is untouched — `aliasOnlyExplicitPin` (#1150 b, N11) and a scoped inbound key's pin (#1427, which returns before any role resolution); a ruleless role is accepted and the startup line says nothing sits beneath it (N8b). OpenAI ingress carries the same behaviour, the phase-F notice as the `x-claudish-failover-notice` header (N12).

**Declared boundaries** (in the PR body rather than left to be discovered): the transient overload walk on the override goes to the cascade's first servable step, not through the fleet nominal; returning from the fleet nominal to the override emits no recovery banner; a post-#681-jump phase-F serve is announced under the #681 wording; a stale `recovering` entry can win over the phase-F banner (the existing race class); the lane-budget read stays machine-blind.

Narrative rules: `docs/settings-reference.md` §7.7 · `docs/reference/model-routing.md`. Pins: `proxy-server-machine-nominal-route.test.ts` (N1–N13), 15 mutants killed by the named test (mutation script replayed in the PR body).

## Resolution and the cascade loop

**Resolution is a single source of truth.** `resolveFailoverTarget(role)` walks the rule's steps,
skipping TTL-failed ones, returning the first live step (or the last step anyway, since PAYG is meant
to always work). It is the ONLY resolution path — used by BOTH the swap in `getHandlerForRequest`
AND the `handleWithCascade` loop. The loop never passes an override target in: it mutates failover
state (`armFailover` / `markStepFailed`), and the next iteration re-reads through the same resolver.

**`handleWithCascade`** (`proxy-server.ts`, on both `/v1/messages` and `/v1/chat/completions`)
replaces the old single-shot retry with a bounded loop: nominal, then step 0, then step 1, and so on,
capped at `steps.length + 1` attempts.

- On `response.ok`: nominal success resets all step failures for the role (fresh episode); step
  success resets just that step.
- On `!ok` plus `isQuotaExhaustion`: a nominal wall arms the role; a step wall marks that step failed.
- Non-quota errors: wiring (401/404) returns as-is without advancing; any OTHER non-quota error on an
  INTERMEDIATE step fail-forwards to the next step (`STEP-ADVANCE`) and marks the step
  `nonQuota` — which **forfeits the dwell of any session pinned there** (#276, see below)
  instead of re-pinning the session at the successor.

**The marker carries the body's structured identity (#739b).** `STEP-ADVANCE` reads
`HTTP 400 (non-quota) from step N; body=<class>; trying next step`, where `<class>` is
`stepFailBodyClass(errBody)` (`failover.ts`): up to two structured tokens from the upstream
error body — `error.code`, `error.type`, top-level `code`, code before type — matched against
`[A-Za-z0-9._-]{1,64}` and dropped whole on any mismatch. **Free text never reaches the marker**
(prose messages, hostile tokens): the docker log is readable by anyone with hub access, and a
marker that echoed provider prose would put arbitrary upstream bytes on it. Why this exists
(measured 29/10): two 400s from the same provider, one classified and one not 37 s apart, were
indistinguishable after the fact — the unrecognized one left **no line in any instrument**
(the failover journal keeps only `[Failover]` markers and an error response writes no capture),
so "find the text difference" had no substrate. The class rides `why`, so the backoff record
(`markStepFailed`) carries it too. Top-level `type` is deliberately not a candidate:
Anthropic's envelope sets it to the literal `"error"` on every failure. Pins incl. the
never-echo-prose guard: `failover.test.ts` (`stepFailBodyClass` describe).

**Per-session dwell, in brief.** With a session key (`metadata.user_id`), `resolveFailoverTargetForSession`
pins a conversation to its resolved step for `CLAUDISH_FAILOVER_SESSION_DWELL_MS` (default 10 min,
sliding — renewed by activity, never pins the nominal): the pin HOLDS while the step is servable, even
through role-level disarm/re-arm churn; it YIELDS on genuine advancement (re-pins at the new step) and
on verified nominal recovery past `CLAUDISH_FAILOVER_RECOVERY_GRACE_MS` (#294 — `onNominalSuccess`
stamp, no re-pin back to the nominal) and on a verified **earlier-step** recovery past that same
grace (#619 — `stepRecoveredAt` stamp, re-pins at the recovered step; a step whose record a reset
wiped inside a disarm-probe gap still stamps, #1826). `CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS`
(default 0, off) spaces recovery yields per role and session; a failed pinned step still escapes.
The bounded record evicts the oldest entry when its per-role limit is reached (512 entries; a
re-recorded session moves to the end of that order — `failover.test.ts`, describe `#1825 — the
recovery-yield record is bounded`). **#276 carve-out:** when the
pinned step died of a NON-quota error, the yield does NOT re-pin — the dwell is forfeited for one
dwell window (a tombstone covering the same request's sibling resolution), so the session rejoins
the general resolution each request and returns to the nominal as soon as its bucket wall expires.
Measured driver (2026-09-28): a pinned session rode the PAYG tail for hours past a healthy
47%-credit nominal because the re-pinned pin was the only thing outliving the 10-min wall. Markers:
`DWELL … yielded — nominal recovered Ns ago` (#294) · `DWELL … yielded — step N (…) recovered Ns
ago; re-resolving` (#619) · `DWELL … yielded — step N (…) died non-quota; dwell forfeited,
re-resolving unpinned` (#276).

Bounded, no `while(true)`, never hangs. The **c-reuse invariant** is load-bearing: handlers must not
mutate the Hono `Context` before returning a non-ok `Response`, so re-calling `handler.handle(c, body)`
across iterations is safe.

## Per-step backoff (cascade TTL)

Each step tracks its own failure count plus last-failure timestamp in
`stepFailures: Map<role, StepFailure[]>`. `stepTtlMs(count)` indexes
`BACKOFF_MS = [10m, 30m, 1h, 4h, 24h]` (caps at 24h). A TTL-failed step is skipped by
`resolveFailoverTarget` until its TTL elapses.

**One rung per failure EPISODE, never per concurrent failure (#553).** The ladder is meant to grow
with repeated episodes: a re-probe that fails after the bench elapsed. A mark that lands while the
step's record still binds (TTL or known reset not yet elapsed — the step is already benched) on the
same concrete comes from requests that were in flight before the bench and failed together. Such a
mark refreshes `lastFailure` (and the other record fields) but keeps the count. Its `[Failover] step`
line reads `count=N (same episode)`. Measured trigger, hub 20/10 00:19Z: `haiku[1]` (Kimi) went
count 2 → 4, i.e. a 4 h bench, within one second, and the cascade paid the next steps for those
hours. A mark on a different concrete (a `role:` step whose delegation moved, #331) is a new episode
and escalates. Pins: `failover.test.ts` "#553: …" (4 mutations executed).

### A WALK-MARK bench climbs its ladder (#1631, measured 09/12)

A step benched by WALK-MARK (#1124) describes the STEP's own plan wall, read while the nominal was
healthy — the nominal's recovery is no evidence about that other meter, so `resetAllStepFailures`
keeps such a record. It used to keep it only **while its TTL still bound**, and the drop was the
defect: on a busy hub the next nominal success (seconds later) replaced an EXPIRED record with
`{ count: 0 }`, and the **episode count went with it**. `markStepFailed` then saw `prev.count === 0`
and wrote `count: 1` again — the ladder never climbed, the step stayed on rung 1 (10 min), and every
walk re-paid the dead round-trip, all day.

Measured on the hub (`docker logs -t --since 3h claudish-proxy`, 09/12 21:10Z → 10/12 00:10Z):
`sonnet[0]` (Mistral GLM, 402) and `sonnet[1]` (Kimi, `exceeded_current_quota_error`) took **49 and
39 SAME episodes** on the 10-min rung; the single climb to 30 min happened inside the z.ai 1308
wall, when the nominal had no success to erase the record. Neither step served a response in that
window.

The record is now kept **whatever its TTL**. That changes the COUNT of the next episode, not the
PROBABILITY of the step: an expired record was already non-binding (`isStepTtlFailed` → false), so
the step stays probeable exactly as before — the readers (`resolveSkippingFailed`,
`resolveTransientStep`) adjudicate through `stepTtlBinds`, not through the presence of the record.
The step's OWN success (`resetStepSuccess`) still clears it to 0; the ordinary (non-walk) records keep
today's reset in its binding sense — since #1826 the count survives the wipe as `erasedCount` (#1826
below) — so #91/#294 are untouched. Pins: `failover.test.ts` "#1631 — a WALK-MARK bench climbs
its ladder" (1)-(4). (1)-(3) read the ladder through `earliestWalledReprobeAt` — the re-probe
horizon is what an operator reads, servability alone cannot see the count. Mutation: restoring the
TTL condition turns exactly TWO pins red, (1b) and (4). The horizon-reading pins stay green since
#1826: an expired walk mark that takes the erasure path comes back as a `gapErased` marker carrying
`erasedCount`, so the count climbs either way and the horizon cannot tell the two apart. (1b) reads
the record's identity — an erased record emits the #1836 reset line, a KEPT one does not; (4)
reads the ladder with `CLAUDISH_FAILOVER_GAP_STAMP=0`, where nothing else carries the count (#1913,
measured on `main`: `(c2)` and (1)-(3) are green under the mutation).

### A disarm-probe gap no longer erases the evidence (#1826, measured 20/12)

`resetAllStepFailures` runs on every nominal success that finds no live bucket wall — and each time
an auto-arm's TTL elapses there is a gap of a few seconds (`DISARMED … → probing nominals`) in which
exactly that holds. Any nominal success of the role inside the gap, a SIBLING bucket's included,
then wiped an ARMED episode's records while its steps were still dead. Wiped to a bare `{ count: 0 }`
the record read as "never failed": `resetStepSuccess` returned on `count === 0`, so the step's next
successes never wrote the #619 stamp, and the sessions pinned deeper rode the tail until they went
idle. Measured on the hub 20/12 04:07Z: step 2 (Qwen) served again at 04:07:56Z, eight sessions
pinned to step 3 (DeepSeek PAYG) held it until the real recovery at 05:28Z — 697 PAYG requests from
three sessions, and `0` `yielded — step 2 … recovered` lines.

A wiped record now leaves a `gapErased` marker (count 0, so NON-binding — the wipe itself is
unchanged, the step is probeable exactly as before). The marker restores two things and only these:
the **evidence path** (`resetStepSuccess` stamps the step's first success on an erased record as on a
live one, #619) and the **ladder count** (`erasedCount`: a failed re-probe after the gap is the next
episode on the kept count, the #1631 rule one plane over — the hub's `[Failover] step` lines fell
back to `count=1` after every DISARM). It is cleared by the step's OWN success, as any record, and a
walk-mark record never carries it (#1631 is untouched: such a record is kept whole). **The marker is
left by ANY reset** — `resetAllStepFailures` cannot tell a disarm gap from a genuine recovery, so the
disarm-probe gap is where it hurt (#1826). ai-01 measured the wider scope (review 7892793335): after a
real recovery, a step still dead at the next episode's first probe climbs from the kept count
(`count=3 ttl=60min` on this head, `count=1 ttl=10min` on `main`, probe P1), and a deeper pin yields
to a step that recovered for real once the stamp post-dates the pin (probe P2). A never-failed
step still never stamps (#625). A reset that erased at least one record now logs one `[Failover]
reset <role>: erased N step records — gapErased marker left (count kept)` line (#1836); a reset that
erases nothing logs none. Kill switch: `CLAUDISH_FAILOVER_GAP_STAMP=0`, read on every call —
the plain wipe returns and a leftover marker is honoured no more. The name is injected by
`docker-compose.yml` (#310), so a value reaches a container only at its recreate; reverting through
the switch is a drained recreate too. Activation on the hub is a drained recreate (under the 17/12
freeze: merge allowed, deploy on the user's GO).

Pins: `failover.test.ts` "#619 — …" → the six "#1826:" tests (the rebuilt gap, the ladder, the #625
control — one clock tick between the pin and the success, so only #625 itself can hold it —, the kill
switch, two resets with no success between keep the count, the ladder honours the switch), the two
"#1836:" tests (a reset that erases two records logs ONE line naming the role and the count, none
when nothing is erased or the records are already erased; the review pin: the count is RECORDS, not
episodes — a walk-mark record never counts —, the switch off says nothing, ONE record is singular)
and `proxy-server-dwell-pin-route.test.ts` R3. Mutants: the gap-erased branch removed from
`resetStepSuccess` ⇒ 2 pins red (the yield test and R3); the kept count dropped ⇒ 2 (the two ladder
asserts); no marker left ⇒ 3; an already-erased record wiped plain at a second reset ⇒ 1 (the
two-resets pin); the ladder ignoring the switch with the marker left always ⇒ 1 (the switch-off pin);
the #625 guard dropped ⇒ 2 (the #625 control and the kill switch); on the #1836 line: the call
removed ⇒ 1 (the #1836 pin alone); against the review pin alone, 1 each: episodes summed instead
of records, always plural, counted before the switch-off return, a kept walk-mark record counted,
the tail wording changed; the walk-mark guard removed outright ⇒ 5 (the review pin and the four
#1124 bench pins).

**Composition with #1825 (yield cooldown — coded since #1900):** the cooldown suppresses REPEATED
yields; this fix creates the FIRST one after a gap reset. The two do not special-case each other:
`recoveryYieldAllowed` reads only the time since THIS session's last yield, on both yield branches.
With `CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS` above 0, a session that yielded less than one cooldown
ago stays on its step **even after a gap reset** — the gap-erased record's first success still
stamps #619, and the cooldown holds the yield; once the cooldown elapses the next resolution yields.
With the knob at its default 0 nothing is recorded nor held, so the first yield after a gap yields at
once. Pinned in `failover.test.ts` (describe `#1825 × #1826`).

**An own-capacity step benches on its own short ladder — `!own` (#553 defect 2).** A step can declare
itself OUR OWN capacity by a suffix on the target: `CLAUDISH_FAILOVER_HAIKU=vllm-myia@swift-1.5-27b:8!own>role:sonnet`.
The suffix is stripped BEFORE the `provider@model[:concurrency]` grammar parses (concurrency still reads
8), and the class is declared inline so it is visible in `docker inspect` and recovered by
`-RebuildEnvFromContainer` — a side table keyed by step index was rejected: it drifts on every cascade
edit and silently re-classes the wrong step. Such a step cannot exhaust a credit; it saturates or is
down, and retrying it is free — the cost of under-benching is one fast-failing request, the cost of
over-benching is paid traffic diverted to `role:sonnet`. Its **non-quota** failures therefore bench it on
`OWN_BACKOFF_MS = [30s, 2m, 5m]`, capped: a sustained outage re-probes every 5 min at most, so a bench
can never outlive an announced maintenance window by more than one rung — no window plumbing needed.
Three non-negotiables: (a) **the classifier owns quota semantics** — a QUOTA-shaped refusal on an `!own`
step keeps the default ladder; (b) **the ladder is recorded on the failure record** (`StepFailure.own`),
never re-derived at read time, or the short bench would be re-judged with the 10-min quota rung; (c) the
class travels with the DECLARED step, never through `role:` delegation — a delegated concrete keeps its
own record's ladder. `initFailover` attests each class at startup (`[Failover] OWN <role>[<i>] (label) —
own-capacity step: …`) and each `[Failover] step …` line prints `ttl=30s own`. Kill switch
`CLAUDISH_FAILOVER_OWN_BACKOFF=0` reverts every declaration to the default ladder while the suffix stays
parseable; an unknown class (`!fast`) warns, is stripped anyway (leaving it in the target would fail as a
provider error far from its cause) and keeps the default ladder. Measured trigger (ai-01:vllm, 19→20/10):
**41 × 502** at ~14 min intervals from our own vLLM front, each one benching step 0 for 10 minutes and
sending the whole haiku lane onto the paid steps. Pins: `failover.test.ts` §"#553 defect 2: own-capacity
backoff" (6 pins, 6 mutations executed, all killed).

**A wall that is a window of a few hours stays on the first rung (#1883).** Kimi Coding meters a 5-hour
rolling window and answers `You've reached your 5-hour usage limit. Your quota will reset when the
current 5-hour window ends.` — a duration, no date, so `parseResetAtFromBody` has nothing to read. On the
general ladder the step went 10 → 30 → 60 → 240 min (hub, 2026-12-22: walled 06:03Z, closed until 11:44Z)
while a direct call to it answered 200 at 11:30Z: the paid window was open and PAYG served the overflow.
`namesShortWindow(body)` recognises the two wordings providers send (`N-hour usage limit`, Z.AI's `Usage
limit reached for N hour`) up to 12 hours; the four quota-class marks pass it on (the #263 revisit
re-mark, which has no body, inherits it from the refusal the same request met), the record keeps it
(`StepFailure.shortWindow`), and the bench is 10 min whatever the count. Such a mark does not climb
either: thirty refused probes of one window are one wall, and a count of 30 would send the step's next
unrelated failure to the 24 h cap. A reset named by the body or by `..._RESET` still extends the bench;
daily, weekly and monthly walls, non-quota deaths and `!own` steps keep their ladder. Cost: at most one
refused round-trip per 10 min on a spent window. The step line prints `ttl=10min short-window`; a wall
whose body names its date (Z.AI) still prints `ttl=until …`, without the suffix. Kill switch
`CLAUDISH_FAILOVER_SHORT_WINDOW=0`, read on every call; a value enters a container at its recreate
(#310). Pins: `failover.test.ts` "#1883", and one route pin per marking site — SW1
(`proxy-server-wall-surface-route.test.ts`), D3b and D3c (`proxy-server-delegation-walk-route.test.ts`),
W35b (`proxy-server-overload-walk-route.test.ts`).

**A wall outdated by the same model's own answer falls back to the first rung (#2064).** A bench is written per
role and per step, but the meter behind it belongs to the model's plan. MiniMax's wall (`Token Plan usage
limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)`) names neither a window
nor a date, so neither rule above applies to it. Hub, 2026-12-28: `sonnet[3]` (MiniMax) climbed to the 4 h
rung at 04:48Z, its 5-hour window reopened at 05:00Z, haiku — whose nominal is the same model — was served
by it from 05:00:09Z, and `sonnet[3]` stayed closed until 08:48Z. The machines allowed on MiniMax sent
4 430 sonnet requests to PAYG in between (13.45 $). `noteConcreteServed(concrete, startedAt)` is called at
the two sites that serve a request (the loop and the overload walk) and flags every QUOTA record written
against that concrete before the attempt **started**: an answer already in flight when the refusal landed
proves nothing. A flagged record is benched 10 min from its mark, whatever its count, and the next refusal
starts a ladder of its own. Ten minutes and not zero: close to a wall a provider still answers some
requests, so the step closes again for 10 min after each refusal. That bounds the probes per round, not per
10 min: requests that select the step together, before the first refusal is recorded, each pay one. Out of
its reach: non-quota deaths, and a record whose reset (body or `..._RESET`) was still ahead when it was
marked — that date holds the bench, then the plain ladder resumes. A `..._RESET` already past at the mark
excludes nothing. A 200 the proxy built itself (`x-claudish-step-skip`, the #79 recovery turn) is not an
answer of the model and reports nothing. The comparison is on the concrete as configured
(`mmc@MiniMax-M3.1-Flash`): two spellings of one model are two concretes. One line per reopening:
`step sonnet[3] SERVED-ELSEWHERE`. Kill switch `CLAUDISH_FAILOVER_SERVED_REOPENS=0`, read on every call;
a value enters a container at its recreate (#310). Pins: `failover.test.ts` "noteConcreteServed", and
SE0–SE4 (`proxy-server-overload-walk-route.test.ts`).

**Reset-time dominance.** The backoff assumes the wall's duration is unknown. When it IS known —
body-parsed, or declared via `..._RESET` — `StepFailure.resetAt` holds the step skipped until that
instant, overriding the backoff entirely (a 24h-capped re-probe cycle against an 11-day wall is pure
waste). The moment the reset passes, the step becomes probeable again, so a recovered budget is
consumed rather than stranded behind its own backoff. Success on the step, or nominal recovery,
clears `resetAt` with the rest of the failure state.

**Z.AI states its reset in UTC+8, and the message measures itself (2026-10-27).** GLM's wall body is
`"Usage limit reached for 5 hour. Your limit will reset at 2026-10-28 02:45:56"` — a four-digit date
and, decisively, no timezone marker. `parseResetAtFromBody` reads it as UTC and then runs the
self-check: a reset can never be further off than the window the same body states (`for 5 hour`).
Read as UTC this one lands **8 h 45** ahead, i.e. outside the window, so the value is declined and
the step falls back to `[10m, 30m, 1h, 4h]` — which is exactly what the hub logged at 17:57Z
(`step sonnet[0] (Mistral GLM) walled — count=2 ttl=30min`) while the provider had already stated an
absolute lift time.

The anchor that settles the timezone comes from the recoveries, not from the body. Measured twice on
27/10, the nominal recovered at **08:35:58Z** and **13:45:54Z** (`DWELL … yielded — nominal recovered
Ns ago`, logged at 08:37:59Z and 13:47:54Z). The announced timestamp read as **UTC+8** is
`2026-10-27T18:45:56Z` — **5 h 00 min 02 s** after the 13:45:54Z recovery, the stated window to the
second. Read as UTC it is 8 h 45 after a window that opened at 13:45, which cannot be true. So on
Z.AI the timestamp is Beijing time.

Nothing here is a code change: declining an implausible UTC reading is the safe side, and the
operator gains the reading rule. Two consequences worth keeping:

- **A client that surfaces this text literally is 8 h late.** ai-01's Hermes bot reported it as
  `anthropic.RateLimitError` and planned around `2026-10-28 02:45:56` — a reset that is really
  `2026-10-27T18:45:56Z`.
- **It bounds a PAYG episode that would otherwise look open-ended.** With the nominal walled and
  steps 0 (Mistral, 402) and 1 (Qwen, walled until 11/11) both unavailable, `sonnet` served
  **1,596 `deepseek-flash` (PAYG) responses between 16:32:03Z and 17:59:41Z** (~1,093/h), against
  ~3,550 over the 12:15→13:46Z episode (~2,340/h). The UTC+8 reset predicts the episode ends
  ~18:46Z ⇒ ~2,400 responses. **Falsification:** GLM resumes serving after 18:46Z; if it does not,
  the UTC+8 reading is wrong and 02:45Z stands.

**Result, measured the same evening: the UTC+8 reading survives, and one of my own projections did not.**
The last 429 on the nominal was **18:18:36Z**. The hub disarmed the bucket and re-probed at
**18:58:36.99Z**, and GLM served **17 s later** (`[ttft] model=glm-5.3`, 18:58:53.78Z). The announced
`18:45:56Z` falls inside the 40-minute window the observation brackets, `[18:18:36, 18:58:53]`; the UTC
reading (`2026-10-28T02:45:56Z`, ~8 h later) falls outside it and is **excluded**. This is not proof to
the second — the hub's re-probe cadence, not the provider, sets the resolution — but the alternative
is excluded by 8 hours.

Two things the same episode corrected:

- **The episode ran longer than the reset bound implied**, because the bound is on the wall and the
  window is on the *next probe*: 16:32:03Z → **18:58:53Z = 2 h 26 min**, not 2 h 14.
- **The volume projection was wrong by 43 %.** 3,427 `deepseek-flash` (PAYG) responses were served,
  not the ~2,400 projected above: 1,596 by 18:00Z, then **1,831 in the last 59 min (~1,868/h against
  ~1,093/h earlier)**. A constant-rate projection over a two-hour window cannot see a rate that
  doubles inside it. The reset bound and the volume bound are different claims, and only the first
  one held.

**Critical invariant: `stepFailures` survives the role-arm TTL cycle.** The role-level auto-arm TTL
(10 min) re-probes the nominal on expiry — but it must NOT re-probe a TTL-failed step. Without this,
the 10-min nominal re-probe would re-probe a weekly-walled Qwen every 10 minutes, defeating the
backoff that caps it at ~6 probes over 6 days. The schedule fits both failure shapes: Qwen's weekly
wall is probed a handful of times then left alone; GLM's 10m+30m+1h+4h is about 5h30, which naturally
lands a probe shortly after its 5h window resets. `stepFailures` IS cleared (whole role) when the
**nominal** recovers — a healthy nominal means a fresh episode.

## The three notice moments

Notices are centralized in `applyFailoverNotices` (`proxy-server.ts`), covering `ComposedHandler`
AND `NativeHandler` — moving them out of `composed-handler` closed the gap where Opus-on-native
recovered silently.

1. **Condensation** (`appendFailoverNoticeToMessage`, non-streaming / `/compact` path). Appended to
   the collected message. That boundary is chosen because it is the only moment in an agentic session
   where the context is rebuilt from scratch anyway — the notice costs nothing there, is guaranteed to
   survive into the continuing context, and the prompt cache is already cold so re-routing is free.
   Targets the **trailing** text block (clients may read `content[0]`) and **never throws**: a thrown
   error would turn a working condensation into a failed one, and a session that cannot condense
   eventually stalls. Fires at every condensation while a role is armed, naming the
   **currently-resolved step** with depth ("the 2nd fallback") plus which prior steps are exhausted.

2. **Moment of failover** (`consumeStreamNotice` plus `prependNoticeToAnthropicStream`, streaming
   path). The FIRST streamed response a session receives under an active role failover gets a notice
   prepended as content block 0, with every real block's `index` shifted by `+1`. The substitute model
   then reads its own prior turn — starting with this notice — on the next turn's history.
   **Depth-aware re-notify:** `notifiedSessions` is `Map<role|bucket, Map<sessionKey, Set<depth mark>>>`,
   so when the resolved step changes mid-session the notice fires *again* naming the new depth — one
   notice per resolved step per session. A mark carries its namespace — `N` for an armed depth,
   `walk:N` for a walk (#1522): the two spaces never consume each other, because a walk says "this
   request only, no failure state recorded" and an armed banner says "this bucket is walled". Never-throws: any stream parse anomaly degrades to passthrough; the
   worst case is a missing notice, never a broken stream. Zero bytes on non-failover traffic. Tests:
   `handlers/shared/failover-stream-notice.test.ts`.
   **The header channel (`/v1/chat/completions`, #229) is per RESPONSE instead** (#1840): every
   substituted streamed response carries `x-claudish-failover-notice` — walked turn, active
   diversion or machine-nominal stand-in — whether or not the request names a session
   (`namedStreamNoticeTextForHeader`, `anonymousHeaderNoticeText`). The per-session, per-step dedup
   described above bounds the in-content banner alone; a header response leaves its mark untouched,
   so a session's first `/v1/messages` banner still fires after any number of header responses. The
   one notice still keyed on a session there is the recovery note — once per session, no unit of the
   shared budget spent, never sent to an anonymous header (#1578 A). Any client on EITHER ingress
   opts into this header channel with `x-claudish-notice: header` (#1875) — the notice then goes to
   `x-claudish-failover-notice` and never rides the content; other values, or no header, change
   nothing.

3. **Recovery** (`buildFailoverNotice` / `buildStreamRecoveryText`, same two channels). When a role
   returns to nominal, a symmetric notice fires. Detection is the auto-arm TTL probe (no background
   timer): when the 10-min TTL expires, the next request probes nominal; on success,
   `onNominalSuccess` seeds a `recovering` state (`RECOVERY_CONDENSATIONS=3`) carrying the step it WAS
   serving. Re-arming a role clears stale recovery — we are back in failover, and a stale recovery
   notice would mislead. Config-arms do not self-probe, so their recovery is the operator lifting them.
   **The budget is shared, so a channel with no session never spends it** (#1578 A for the streamed
   header, #1588 for the non-streamed one): the `RECOVERY_CONDENSATIONS` units belong to the
   `role|bucket`, for every session. On `/v1/chat/completions` an anonymous consumer sends no
   `metadata.user_id`, so nothing dedups it — `anonymousHeaderNoticeText` answers it only for an
   ACTIVE diversion or a machine-nominal stand-in, and a stand-in's text is built with
   `skipRecovery: true`. A recovery is announced to a session, never to a header. Pins: the
   `#1578 A` and `#1588` blocks of `handlers/shared/failover-stream-notice.test.ts`.

The three compose: one stream notice at the moment of failover (per resolved step), then one at each
condensation for the rest of the window, then recovery notices when nominal returns.

**The request-side serving note is not a fourth moment (#2004, 26/12).** What the model reads in
`system` rides **no** request by default: the reminder of which model serves belongs at
condensation, never on every message. Opt-in and bounds: § *The serving note and the history strip*.

### ✅ Resolved defect (2026-08-23, issue #34 / PR #36) — the recovery notice read as a prompt injection

Until 2026-08-23, recovery from a `degraded` step emitted, under the header
`**[claudish] Nominal model restored.**`, in content block 0:

> ~~The context you inherit was built under a weaker model (LABEL) — recalibrate upward: resume your
> normal capability and risk appetite, and clean up any over-conservative decisions made under the
> substitute.~~

A fleet agent reported this as a suspected prompt injection in its own invocation context, and was
right to: nothing in the frame lets a recipient distinguish "my proxy is talking to me" from "someone
wrote this into my context". The `[claudish]` prefix is a naming convention, not evidence. Two
specific problems:

- **"risk appetite"** named a *safety* posture, while the intent is *capability* calibration. An agent
  applying security rules must treat "resume your normal risk appetite" as suspect — and should.
- **"clean up any over-conservative decisions"** asked the agent to **undo** decisions already taken.
  That was the phrasing closest to an actual injection.

PR #36 rewrote every recovery site (condensation + stream, both directions) to working-scope
language — `resume your normal working scope: you can take on tasks you deferred under the
substitute` — with a regression guard in `failover.test.ts` asserting the notices never match
`/risk appetite/i`, `/clean up (any )?over-conservative/i`, or `/recalibrate upward/i` again. The
factual announcement (role, model, direction) is unchanged. Standing rule for any future notice
wording: keep it **factual**, express capability or working scope rather than risk posture, and
never instruct an agent to reverse prior decisions.

## The serving note and the history strip (#747, arbitrated 28/10)

The notices above are written for TWO readers, and the split became a defect: served models
**imitate** the banners left in assistant history. Measured 28/10 on the hub (issue #747, po-2024
Maintenance captures): GLM-5.3 — the sonnet *nominal* — and Kimi K3.1 Pro each OPENED a reply with a
**forged** `[claudish] You are serving…` banner copied from history (fragmented deltas prove
model-written; a real notice arrives as one contiguous block). A forged banner names a cascade that
never existed ("GLM-5.3, 1st sonnet fallback" — it is the nominal), misleads the operator reading
the IDE, and misleads the model about its own identity. Removing a model fixes nothing: the nominal
does it too.

User arbitration 28/10 ("OK pour b"): **keep the client-visible banner; move what the MODEL must
know to the request side; strip serving banners from forwarded history.** Three pieces, wired in
`handleWithCascade` (`proxy-server.ts`):

1. **The banner is unchanged for the human** — `prependNoticeToAnthropicStream` block 0 and the
   condensation append still fire exactly as above (doctrine 2026-08-12). The instrument to tell a
   real banner from a forged one stays: contiguous in the raw SSE = injected; fragmented =
   model-written (`.tmp/banner-in-resp.py` pattern, #747).

2. **The request-side serving note** (`buildRequestServingNote` / `buildRequestWalkNote`,
   `failover.ts`): while a SUBSTITUTE serves (a cascade step, `stepIndex >= 0`), the same facts the
   banner states are appended to the top-level `system` of the forwarded request — **every such
   request**, not once per depth: the history no longer carries the information. Nominal attempts
   carry no note. The note is applied around the upstream call only (mutate-before /
   restore-on-failure, the native pin's pattern) so a walk or skip advance never double-appends
   into a later attempt.

   **OPT-IN since #2004 (26/12).** The gate is `requestServingNoteEnabled()` —
   `CLAUDISH_FAILOVER_REQUEST_NOTE=1` turns it on; unset, `0` or any other value leaves it OFF.
   Before #2004 the switch was `=0` to turn it OFF and unset meant ON; the default is now
   inverted, so a seat that wants the pre-#2004 behaviour must set the variable to `1` **and**
   recreate (compose pins the environment at create time, #310). The user's words (26/12): « Le
   rappel sur le modèle utilisé ne devrait avoir lieu qu'à la condensation certainement pas à tous
   les messages » — the reminder of which model serves belongs at condensation, not on every
   message. The condensation notice and the client-visible banner are **unchanged**.

3. **The history strip** (`stripServingNoticesFromRequestBody`, `failover.ts`): at the top of
   `handleWithCascade` — AFTER both routes' `logRequest` (the capture keeps the client's verbatim
   history; the banner-count instruments read it) and before any handler sees the body — every
   assistant text block has its serving-banner segments removed: the stream notice's own block-0
   (whole-block drop), a FORGED banner fused to model text, and the condensation append tail.
   Assistant-only: the imitation trigger is the *turn-opening* pattern; condensation and recovery
   notices ride other message shapes and are deliberately untouched, as is a truncated banner (no
   full capability tail → no cut — a wrong cut would eat real content). A message that would strip
   to empty is left alone: structure beats completeness. Never throws.

   **A bare `_NOTE` echo is cut too (#2004).** The operator notes configured on the steps
   (`CLAUDISH_FAILOVER_<ROLE>_NOTE`, read from the live rules by `configuredStepNotes()`) are known
   to the proxy, so a text that **opens** with one of them — exact match, after any leading
   whitespace, and only when what follows is the end of the text or a whitespace (a note that is
   merely the prefix of a longer word is NOT an echo) — loses it, and the whitespace that followed
   it goes with it (`stripLeadingStepNoteEcho`). A note appearing **mid-text** is content and
   stays: the cut is for the model that copied the operator note at the head of its answer. The
   cut rides the same `CLAUDISH_FAILOVER_NOTICE_STRIP` kill switch — it is part of the history
   strip, not a second switch.

   Three bounds (review follow-up of #2004, 26/12). **A note shorter than 24 characters cuts
   nothing** (`STEP_NOTE_ECHO_MIN_LENGTH`): an exact head match that short eats the opening of an
   ordinary answer as readily as an echo, and the shortest note in service measures 34 characters,
   so nothing in service is affected. **The cut is assistant-only**: a `user` message that quotes
   a note — as a string or as a block — travels byte for byte. And the notes are listed **longest
   first** (`configuredStepNotes()`): when one note is the prefix of another, the longer one is
   what the cut consumes — reading the shorter first would leave the longer one's tail behind
   (`target.` in front of the model's text).

Kill switches (read per request): `CLAUDISH_FAILOVER_REQUEST_NOTE=1` (system note ON — **opt-in**
since #2004, the default is OFF), `CLAUDISH_FAILOVER_NOTICE_STRIP=0` (banners and `_NOTE` echoes
travel upstream again) — independent seams. Pins: `serving-notice-strip.test.ts` (unit),
`proxy-server-serving-note-route.test.ts` (route — the upstream request body is the instrument;
T9 = a user quote untouched, the longest note cut whole, an under-floor note left alone) and the
`#2004` block of `handlers/shared/failover-stream-notice.test.ts` (the gate, the echo cut, the
24-character floor with its 23/24 boundary, the `user`-message pin and the longest-first order).

Known residue, accepted: the system note itself contains the banner text, so with the note
enabled a single occurrence per request remains model-visible — an instruction-shaped line in
`system`, not a history of assistant turns opening with banners, which is the pattern that
triggered imitation. With the note OFF by default (#2004) that residue is gone from the default
path. The operator `..._NOTE` tail is stripped only when it opens an assistant text (#2004); a
`..._NOTE` appearing mid-text stays (free-form text; a wrong cut would mangle real content).

### Persistence note (#1751) — the one request-side note that IS an instruction

The rule above does not change: serving, recovery and condensation notices **state facts**. The
persistence note is a mechanism of its own with its own bounds — it is not built with
`buildServingNoteForRequest` and shares nothing with the serving note but its lifetime pattern.

**Why.** Idea validated by the user on 15/12 (recorded by po-2025 in issue #1751): some models end a
turn on an ANNOUNCEMENT ("next I will …") instead of the deliverable. The note states the operator's
expectation where only the listed model reads it. The constant `PERSISTENCE_NOTE_TEXT`
(`handlers/shared/persistence-note.ts`) tells the model when a final message is appropriate and asks
it to run short commands in the foreground. The proxy appends it last to `system` for each matching
attempt. Non-Responses wires keep it there.

**Gate — `CLAUDISH_PERSISTENCE_NOTE_MODELS`, env only, OFF by default, read per request.** A list of
served-model patterns (comma, semicolon or whitespace separated). Unset, empty, blank or separators
only = inert: nothing is read, appended or announced. The name is listed in `docker-compose.yml`; a
value enters a container only at its next drained recreate (#310). On/off on the hub is therefore a
drained recreate, never a live toggle.

**Matched on the concrete that SERVES the attempt** — never a role, never the id the client asked for:

| Pattern | Compared |
| --- | --- |
| `provider@model` (`cx@gpt-6*`) | both halves; the provider half as the router spells it — a shortcut and its canonical name are one pattern (`cx@` ≡ `openai-codex@`), case-insensitive |
| `model` (`gpt-6*`) | the model half only, whatever the provider |
| `*@model` | any EXPLICIT provider |
| a BARE target (no provider of its own — the routing chain picks one) | model-only patterns; a qualified pattern never matches it |

`*` is the only wildcard, the rest is literal (`.` is not a regex any-char); the model half is
case-sensitive — a mistyped pattern is inert, never a surprise match on a gate that carries an
instruction; a `:N` concurrency suffix is not part of the model half.

**Sites** (`handleWithCascade`, `proxy-server.ts`): the loop's own attempt — nominal (including a
#681 role jump and a #1490 machine nominal), cascade step, delegated concrete — and `attemptWalkStep`
(the #299-B walk and its #598 advance). Both ingresses (`/v1/messages`, `/v1/chat/completions`) reach
them, including sub-agent requests. On the Responses wire, the Codex adapter takes the exact
persistence note out of `instructions` and makes it the LAST item of `input`, as one `developer`
message. There is one copy per request, whatever ends the conversation. It is never written into the
history, so copies do not pile up, and the cached prefix runs up to it. The opt-in serving note stays
in `instructions`.

**Responses switches** (read per request; unset or empty keeps the fix enabled):

- `CLAUDISH_CODEX_TURN_NOTE=0`: keep the persistence note in `instructions`.
- `CLAUDISH_CODEX_TOOL_STRICT_FALSE=0`: restore the previous tool wire. By default, a
  function tool without its own `strict` is sent with `strict: false`; one that carries it
  (inside `function` first, else at the top level) keeps its value.
  The Responses backend otherwise normalized Bash's five fields to required, including
  `run_in_background`.

**Measurements (#2027):** in paired `response.created` captures, omitting `strict` yielded 19/23
strict tools and five required Bash fields; `strict: false` yielded 0/23 and only `command`.
In replayed Terra turns taken where the habit starts, background shell launches were 33/64 in the
baseline and 12/54 with `strict: false` and a history free of the filled-in optional fields. On a
history already full of them, `strict: false` alone changes nothing (11/16 before, 12/16 after): a
running session heals at its next condensation.

**Where the note sits decides whether it works.** Real Terra turns were replayed against the backend
on 27/12, same text, only the placement changing. « Continued » means the answer holds a tool call.
The note text and `strict: false` were in every arm:

| Placement | Turns that ended with work left (15) | Seats taken for blocked or finished (6) | Sub-agents that had just reported (9) | Condensations (4) |
| --- | ---: | ---: | ---: | ---: |
| End of `instructions` | 38/75 | 0/12 | 1/9 | 0/4 |
| One copy at each turn opening | 45/75 | 0/12 | 1/9 | 0/2 (2 timeouts) |
| A copy after every user item (#2028, in service on 27/12 from 08:22Z) | 18/30 | not run | not run | not run |
| **One copy, last item** | **36/45** | 8/12 | 5/27 | 0/4 |

- The nine turns that did not continue with the last placement are three cases, three times each, and
  those three stop under every placement.
- The 8/12 are not seats pushed against a wall. Each call starts by reading what the seat's own report
  listed as undone (an issue to read, verdicts to replay). The seat held only by the disk gate and the one
  whose selection was finished stopped every time.
- Three of the five sub-agent calls come from one report that itself said its source had not been read in
  full; the agent went back to read it.
- Four plain questions stayed answers (0/12); three answers to the user in the middle of a task were
  followed by a call in 2/9.
- These are single answers to replayed requests, not whole sessions, and repeats of one case are not
  independent. The effect in service is read on turn length and on the share of
  turns that end with work left (#2027).

**The defect this replaced.** #2028 put a copy after every real user item. Claude Code sends an inline
`role: "system"` reminder after each tool result when an output style is active, and that reminder
becomes a user item on this wire: one 143-message conversation carried 48 copies. The figures published
with #2028 for « after every real user message » (21/30) and « at the current turn opening only »
(23/30) were taken on such conversations, where a copy also ended the request. They do not measure what
their labels say.

**Lifetime — the #747 pattern, mutate-before / restore-on-failure.** Restored when the attempt fails;
*taken back* when an attempt ends on a #431 context-skip, which answers HTTP 200 and so never meets
the failure-restore — otherwise the next attempt would inherit a note its own concrete did not earn.
That skip restore is ONE for both notes (#1773): `system` goes back the way the attempt found it,
the skipped step's **#747 serving note** with it. Until #1773 only the persistence note was taken
back, and the skipped step's serving note rode on — the successor stacked its own on top of it, and
the sonnet nominal a #681 jump lands on was told it was serving as the origin role's step.
Never twice in one body; the caller's value is never mutated (the restore is a reference swap).
When both notes apply the serving note comes first: the persistence note is the **last bytes** of
`system`. The #747 serving note is **opt-in** (`CLAUDISH_FAILOVER_REQUEST_NOTE=1`, default OFF since
#2004), so it is usually absent and the persistence note is the only request-side note; setting the
variable to anything but `1` drops the serving note only.

**Never** in a content block, a banner, the client's stream or a notice header — the client's answer
is byte-identical with and without the note.

**Bounds — what an operator may put here, and nothing else:** completion of the task in hand, in the
top-level `system`. Not a risk posture, not the cancelling of a decision, not identity. Any other
instruction-shaped note needs its own arbitration; this is the one sanctioned exception.

**Marker:** `[PersistenceNote] <concrete> — the persistence note rides the request (#1751)`, once per
matched concrete per process (bounded at 256 keys) — countable in `docker logs`, not a per-request log.

**Known limits:**

- a bare target re-logged by a routing chain is matched on its model half only (its provider is not
  compared at this site);
- the note is keyed on the ATTEMPT's concrete: a provider swap inside an attempt (`FallbackHandler`)
  forwards the same body, note included;
- a liveness probe served by a listed concrete carries it too (no exemption was asked for).

**Rollout:** (1) the PR carries the mechanism (gate off), the measuring instrument and the BEFORE
figure; (2) activation on the hub is announced on `global` BEFORE the drained recreate; (3) the AFTER
figure is posted on the issue.

Pins: `persistence-note.test.ts` (unit) and `proxy-server-persistence-note-route.test.ts` (route — the
upstream request body is the instrument; each clause has a named mutant).

## The `CLAUDISH_NO_ANTHROPIC` reroute is announced too (#1259 C, 09/12)

A bare id the local routing does not map — `nb-minimax` on a seat that forbids api.anthropic.com —
is rerouted to `modelMap.sonnet` by the backstop (`getHandlerForRequest`, step 6) and SERVED. Until
this landed the client was told a model answered and never told the model changed: measured on
po-2028, 28/11 — 25 `nb-minimax` requests answered by `glm-5.3`, 11 cut at `max_tokens`, the
harness filing content verdicts on answers no requested model had produced.

It is **not** a failover notice, and the builders above cannot cover it: they key on a ROLE, a
bucket and a served step, while this substitution writes no arm, no mark, no wall and no pin — and
the asked id often carries no role at all (`nb-minimax` → `applyFailoverNotices` returns before
building anything). So it has its own leaf module,
`handlers/shared/native-substitute-notice.ts`, applied by `applyNativeSubstitutionNotice` on each
ingress's own channel (`noticePolicyForIngress`): **block 0** on `/v1/messages`, the
`x-claudish-failover-notice` header on `/v1/chat/completions` (a failover notice already set is
kept and this one follows it). The text states facts — which model answered, in place of what, and
why ("this seat does not reach Anthropic models") — and its words never match
`isQuotaExhaustion` (pinned against the real classifier at 400/403/429/500).

- **The record rides the attempt that served.** The backstop tags the handler it returns (a
  WeakMap-backed transparent Proxy: `constructor.name` and `instanceof` read the inner handler, so
  the capture's `handler=` field and the #412 keyless guard are unchanged); the cascade loop reads
  the tag BEFORE the attempt and writes the Context AFTER it. A reroute whose attempt failed (a
  wall, an overload) is never announced — the step or the walk that serves next keeps its own
  announcement.
- **The write is unconditional, and that is load-bearing (#1259 review, 09/12).** One ok attempt is
  not the answer: a `context` step-skip (#431) rides an HTTP 200 and the loop continues past it. A
  cascade rung that is a `claude-*` id is rerouted by the backstop too (a step resolves through
  `getHandlerForRequest(concrete, 0, …)`), so that rung is tagged and its skip answer is ok. A
  record written "when tagged and ok" and never cleared would label the successor's answer "served
  by <sonnet nominal> instead of <claude-\*>": a false fact. Every attempt overwrites — an untagged
  attempt writes `undefined`.
- **Not deduped**: the cascade's stream banner is one per session because it is written for the
  MODEL to read from its own prior turn; this notice labels an ANSWER for the client. Every
  rerouted answer carries it — an unlabelled later answer is the same silent substitution.
- **The history strip covers it** (`stripServingNoticeSegments`, #747): it enters the assistant turn
  on `/v1/messages`, so the next request must not carry it back — on chat turns. With
  `stream: false` the notice is block 0 of the answer, and a `/compact` caller re-injects that
  text as a **user** turn, out of the strip's reach; the failover notice has the same exposure
  there, and a condensation request rarely carries an unmapped id.
- **No request-side `system` note**: the asked id is often unknown to the proxy and no capability
  delta can be stated.
- **No kill switch**: every substitution is announced. Inert wherever `CLAUDISH_NO_ANTHROPIC` is
  falsy (unset, or EMPTY — the ai-01 exemption). An error answer is returned untouched, and the
  refuse path (503) is not announced — its own body says what happened (#65).
- The #299-B walk cannot serve after a reroute: it is excluded by the NATIVE bucket prefix, and a
  bare id — the only shape that reaches the backstop — always buckets native.

Pins: `handlers/shared/native-substitute-notice.test.ts` (35 unit) and
`proxy-server-native-reroute-notice-route.test.ts` (10 route, both ingresses). Mutation bench: 18
mutants, 17 killed. Route pin R7 is the one that holds the unconditional write: a tagged non-last
rung answers a `context` skip, the successor serves, and that answer carries no reroute notice. It
kills both "written only when tagged AND ok, no clear" (the coordinator's first bench had it
surviving, misclassified as equivalent) and "an untagged attempt leaves the record alone". The one
survivor — writing the record regardless of `ok`, clear kept — is equivalent on this code: the
#299-B walk only follows the nominal, and a bare native nominal buckets native, so no walk step
follows a reroute; a failed LAST attempt is `!ok` and `applyNativeSubstitutionNotice` returns it
untouched.

## `CLAUDISH_GLM_THINKING` measurements

Probed 2026-08-20 against the `gc@` Coding Plan (`glm-5.3`, prompt "Reponds exactement: ok",
`max_tokens: 500`):

| `thinking` sent | HTTP | output tokens | reasoning chars |
|---|---|---|---|
| absent | 200 | 37 | 131 — **GLM thinks by default** |
| `{"type":"enabled"}` | 200 | 41 | 148 |
| `{"type":"disabled"}` | 200 | **3** | **0** — the switch works |
| enabled plus `budget_tokens` | 200 | 35 | tolerated, **ignored** |

History this encodes: `GLMModelDialect` used to delete `thinking` unconditionally (a GLM-4.x-era
artifact), and the OpenAI `buildPayload` never emitted the field either. Net effect: GLM silently
thought by default on **every** request, the client's ask was meaningless, and no lever existed to
stop it while the Coding Plan's 5h window burned. `passthrough` preserves the effective historical
behavior; the `zai@` anthropic wire is unprobed, so only an explicit `disabled` sets the field there
(mirroring Qwen's anthropic-wire bet).

# Decision records moved from `CLAUDE.md` (2026-10-05, #23 pass 2)

Each section below is the CLAUDE.md bullet verbatim at `main@ac279833`; CLAUDE.md keeps a decision line that points here.

## Role delegation `role:<r>` (#274)

**A cascade step can delegate to another ROLE — `role:<r>` (#274), the operator's "when X maxes, become role Y" made config.** The delegation resolves to the target role's NOMINAL when its bucket is healthy, else the target's currently-resolved cascade step (shared walk state — delegated traffic joins the existing resolution instead of re-walking walled steps); e.g. `CLAUDISH_FAILOVER_OPUS=cx@gpt-6-sol>role:sonnet` serves Sol, then sonnet's nominal `gc@glm-5.3`, then whatever sonnet itself is serving when its own bucket walls. This removes the interim duplication (deployed 2026-09-28 13:41Z) where a healthy role's nominal had to be copied as step 0 of every other role's cascade — that step-0 duplication is removed from the `.env` once #274 deploys. Rules that keep it safe: the cascade lists fallbacks only (a role's own nominal NEVER appears in its cascade); the delegation graph is proven **acyclic at load** (`delegationAcyclic` — Sonnet's chain stays model-only by design, so delegations terminate there; a cycle is refused with a loud log, never a runtime loop); the **dwell pin and the notices pin/name the CONCRETE resolved step, never the role reference** (a `role:` step's `target` is refreshed at every resolution to the model actually serving it, so a pinned delegation step HOLDS while the delegation still resolves — never a provider switch back to an earlier probeable step inside the dwell; a `wasNominal` yield that did exactly that was removed in review 01/10, its flag surviving delegated successes — which reset the OWNER's coordinate, not the delegating step's — so one nominal wall unpinned every session on the step for hours); and failover bookkeeping happens on **both levels, each exactly once** — the delegating role's step records dwell/skip/notice, while the concrete model ALSO records against the owning cascade, whose coordinate is DERIVED FROM THE RESOLUTION ITSELF (`resolveDelegationOwner` — a reverse target→step lookup cannot find it: a role-step's `target` is refreshed in place, so the search returns the delegating step; measured by the coordinator's probe 29/09): a delegated qualifying wall of the target's nominal goes through the TARGET's `onNominalRefusal` (delegated traffic itself accumulates the target's arm — it never waits for direct traffic), and a delegated wall of the target's step marks THAT step's backoff. Route-level pin: `proxy-server-role-failover-route.test.ts` (S1/S2/S4, one mutation per branch). The nominal resolver is injected by proxy-server (`setRoleNominalResolver((r) => modelMap?.[r])`) — unset (tests), a role-step falls to the target's own cascade, and if the target has none the delegation is skipped (never a placeholder).

**A `role:` step's per-step backoff binds only the CONCRETE it was recorded against (#331).** `resolveSkippingFailed` used to test `isStepTtlFailed` BEFORE ever re-resolving the delegation, so the delegating step's backoff — recorded off a refusal of ONE concrete the delegation happened to serve — froze it for up to the 24 h cap even after the target role's own resolution had advanced to a healthy step. Measured on the hub (po-2025, 2026-10-04, `modelMap` absent so the delegation resolved straight into sonnet's cascade): `haiku[1]` = `role:sonnet` accumulated **408 walls at TTL 1440 min** while sonnet served healthily from its own cascade; haiku went unanswered for hours (the last-resort fallback re-served the delegation each request and every refusal re-marked the same step). The fix, per the author's decision of record: `markStepFailed` records the CONCRETE the failed attempt served (`StepFailure.concrete`, threaded from `delegation.concrete` at every proxy-side mark), and the TTL of a `role:` step binds **only while `resolveRoleStep` keeps resolving to that same concrete** — at the walk (`stepTtlBinds` in `resolveSkippingFailed` AND in the one-shot overload walk `resolveTransientStep` — the walk kept the bare test in the first cut, review 06/10 point 1), at the dwell pin's servable test, and at the last-step fallback (where a role-step frozen on its CURRENT concrete now surfaces the refusal instead of re-paying it — the anti-408 half). Non-negotiables preserved: intra-request advancement (within one request the resolution cannot move on its own, so the same concrete stays skipped — since #609 the delegation walk moves it explicitly, excluding every concrete already paid), the #274 two-level bookkeeping (untouched — reads only), a record WITHOUT a concrete binds (the pre-#331 shape — conservative; the #263 revisit re-mark now CARRIES the concrete: intra-request the delegation cannot move so the record binds identically, but a concrete-less re-mark would re-freeze the step for its whole backoff the moment the delegation advances — review 06/10 point 2), and a #261 config closure binds a role-step regardless of where the delegation points. One intersection the fix had to touch: the **#263 revisit guard was index-keyed** — a delegation that advanced mid-request re-resolved the same step INDEX on a different concrete, and the guard re-marked it WITHOUT a concrete, re-freezing it in-request (the intra-request half of the freeze, found while writing pin R1); the guard is now keyed by the concrete PAID (`triedConcretes: Map<stepIndex, Set<concrete>>`), which is the same-concrete rule the decision of record states — the #263 cascade-revisit pin holds unchanged. Seam pins T1-T6 (`failover.test.ts` §#331) + route pins R1/V1 (role-failover) and W17 (overload walk) through the real loop (hub shape: delegation resolves the target's cascade steps, s0 walls, the next attempt follows the advance to s1, the direct tail never paid).

**A delegation walks its target's remaining path INSIDE the request (#609).** A `role:` step resolved ONE concrete per request: when that concrete failed, the loop advanced to the caller's next step — and a delegating LAST step has none, so the request surfaced the wall while the target role still had live steps. Re-resolution could not help, because it handed the same dead concrete back: a delegated wall of the target's NOMINAL goes through the target's grace/arm semantics (a first refusal under `ARM_AFTER` does not wall the bucket), and the non-quota last-step branch writes no mark at all. Measured on the hub 2026-10-22 (MiniMax wall + vLLM engine wedged 22:08→22:25:19Z): a haiku session received `[Failover] haiku: every step walled — last: glm-5.3 429`, while five minutes later a haiku probe was served in 545 ms by `role:sonnet → ds@deepseek-flash` — sonnet's PAYG terminator had been alive throughout. Now, when the delegated concrete fails — a quota wall on any step, a non-quota failure on an intermediate step, a non-quota NON-wiring failure on the last step — `resolveDelegationExcluding` (`failover.ts`) serves the next concrete of the target's path: its nominal (unless that bucket is walled), then each step whose backoff does not bind, recursing into nested delegations, then the target's last model step as the "PAYG always serves" bet. It **excludes every concrete this request already paid** — the union of `triedConcretes` over every step index, not just the delegating one: a concrete walled on another step of the caller is never re-paid inside the target's path. The attempt rides the #299-B `forceTarget` seam on the SAME delegating step index, so dwell, skip and notice still record against the delegating step, and the notice names the concrete that SERVED (`step.target` is refreshed by the walk). It runs outside the caller's attempt budget (`attempt--`) and is bounded by `delegationCandidateBound` (target nominal + steps, nested delegations counted through — each walk adds its concrete to the exclusion, the bound is the belt). Each failure writes exactly what it wrote before (the #274 two-level bookkeeping, the #331 concrete-keyed marks): the walk adds no mark, wall or arm of its own. A wiring fault (`isWiringError`: 401/403/404, or a 400 naming an unknown model) on the last step surfaces unchanged — no walk hides a mistyped id — and a target path walled end to end still surfaces the #409 429, naming the last concrete paid, each candidate paid once. `[Failover] DELEGATION-WALK <role>[<i>] — <failed> failed in this request; trying <next> (<owner>)` is the countable marker (stdout). Route pins D1-D8 with seven mutations (walk off / per-step-index exclusion / nominal not excluded / last-step offer dropped / wiring guard dropped / `step.target` not refreshed / step exclusion dropped): `proxy-server-delegation-walk-route.test.ts`; six role-failover pins (S1/S2/S4/N1/B1/last-resort) moved from "surfaces the wall" to "serves in-request". **The walk tests a bucket WALL on the target's NOMINAL only** (`isBucketWalled(bucket)` plus the legacy role-wide bucket) — a STEP candidate is filtered by its own per-step backoff (`stepTtlBinds`) and by the request's exclusion set, never by its own bucket's wall. That asymmetry is deliberate: a bucket is a provider METER shared across roles (#275), and the wall authority for a step is the mark of the cascade that owns it; testing the wall again inside the delegation walk would install a second, divergent wall authority there — one able to skip a concrete that another role legitimately serves on the same bucket. The cost of leaving it out is one attempt that dies on the wall and then joins the exclusion set, bounded by `delegationCandidateBound`.

## Per-step backoff and `_RESET` closures (#261, #275)

- **Per-step backoff `[10m, 30m, 1h, 4h, 24h]`, and a known reset time overrides it entirely.** Re-probing a 24h-capped cycle against an 11-day wall is pure waste, so `..._RESET` (or a date parsed from the body — Qwen names its reset, MiniMax counts down) holds the step skipped until that instant, then makes it probeable the moment it passes. ⚠ **A `..._RESET` in the future is a CLOSURE, on two planes (#261)**: it closes a HEALTHY step outright (never selected by the walk, never the last-step fallback — "PAYG always serves" yields to an explicit closure, and a dwell pin on the step yields), and `initFailover` logs one `[Failover] CLOSED <role>[<i>] … until <date>` marker per closed step at startup so the gesture is visibly biting. A step that HAS failed is governed by its failure record's own date instead — body-parsed wins over the config value at mark time ("the live body knew better"); the two planes trade places only across a restart, whose state wipe leaves every step healthy (which is exactly why the closure is evaluated on the config plane — measured 2026-09-25 on the hub: a `_RESET` deployed by drained recreate on healthy Qwen steps served **865 responses** over the weekend because the config date only ever extended the backoff of already-walled steps). **`stepFailures` survives the bucket-wall TTL cycle**: without that, the 10-min nominal re-probe would re-probe a weekly-walled step every 10 minutes, defeating the backoff. It is cleared for the role when the nominal recovers AND no wall remains anywhere (probe-storm guard, #275): while a sibling bucket is still walled the early reset is withheld — a long-lived wall (a Kimi weekly, 7 days) holds it off, but the steps still expire on their own ladder, so it is only a loss of *early* reset, never a leak.

## Session dwell and verified-recovery yield (#91, #294, #619)

- **A session keeps its resolved step for a minimum dwell** (`CLAUDISH_FAILOVER_SESSION_DWELL_MS`, default 10 min, `0` = off) — the role-level dampers bound how often switches *happen*; the dwell bounds how often *one conversation* rides them. `resolveFailoverTargetForSession` (the routing seam for `getHandlerForRequest` and the cascade loop) pins a session to its step: the pin **holds** while the step is servable, even as the role-level state churns (disarm→nominal probe→re-arm — that oscillation moves traffic only *between* conversations), and **yields** on genuine advancement (the pinned step itself TTL-failed). The dwell is *sliding*: an active session renews it every request; an idle session's pin lapses after the window. Nominal is never pinned — pinning it would feed a session back into the wall its own refusal just armed (#91 point 4). The pin **also yields on VERIFIED nominal recovery**: the **FIRST** nominal request served since the last arm (`onNominalSuccess` stamps only on first success AND only when no wall is live — a busy nominal must not keep pushing the stamp forward, or the grace would measure since the LAST success and a nominal serving anyone every <grace would hold every pin forever; and an in-flight success landing under a live wall proves nothing about the meter — its stamp would age unseen and mass-un-pin at the wall's TTL expiry; both coordinator probes P1/P3, 01/10), held for `CLAUDISH_FAILOVER_RECOVERY_GRACE_MS` (default 2 min, `0` = yield immediately) — without this exit an active conversation rode its fallback until it *ended*, measured 2026-10-01 on a MiniMax wall: new sessions returned to the nominal within ~2 min of the lift while pinned cron conversations were still ~70% on the Kimi fallback 20 min later. The grace bounds an intermittent wall's isolated success to one switch per arm cycle, a re-arm voids the marker (the pin re-holds), a config-armed role never stamps (always active), and the marker is keyed role|bucket so a sibling bucket's recovery cannot un-pin sessions whose own nominal is still walled (the mixed state of 2026-09-28: role-keyed, every request of the still-walled bucket would yield→re-resolve→re-pin with two log lines each). A delegated success stamps the OWNER's role|bucket — a real success in that bucket, wherever the request came from. `[Failover] DWELL <role> session …<id> yielded — nominal recovered Ns ago` is the countable marker.

- **The pin also yields to a recovered EARLIER cascade step (#619).** The nominal-recovery exit's step-level sibling: `resetStepSuccess` stamps the FIRST success of a step since its last failure mark (`stepRecoveredAt`, keyed `role|j` — the failure record's own scope, NOT the nominal's `role|bucket`: a cascade step's meter is role-scoped, so a recovered step has recovered for every bucket of the role, and `markStepFailed` — which carries no bucket — can void the stamp, which it always does: the grace must measure from a verified post-mark success, never age through a bench). A pin on a LATER step yields once some `j < pin.stepIndex` holds a stamp older than the same `CLAUDISH_FAILOVER_RECOVERY_GRACE_MS` AND is servable under the walk's own predicate — a step this request already skipped (#431) and an operator closure (#261, the one binding plane that writes no failure record, hence the one the mark-side voiding cannot cover) are excluded, and a dead `role:` delegation is not a target. Re-resolution lands on `j` (or an even earlier servable step) and re-pins there. Measured 2026-10-23 (the defect this closes): the local engine behind `haiku[0]` (`vllm-myia@swift-1.5-27b`) rebooted 07:46Z and decoded again 07:54Z — zero hub traffic reached it until ~08:18Z while session-less canaries served on it in 0.3–0.85 s; the sessions re-pinned past its bench never returned and kept paying sonnet's lane down to its PAYG terminator. The stamp voids on the step's next mark, bounding an intermittent step to one switch per mark cycle. **The stamp must POST-DATE the pin (#625 review).** `pinnedAt` is the instant the current pin was CREATED — a sliding renewal touches only `until` — and a stamp at or before it is news the session already had when it pinned past the step, so it moves nothing. Without that ordering a skip-created pin flaps on EVERY request: #431 writes no mark, so nothing voids the stamp, and the session would yield to `j`, be skipped by it again, and re-pin at `j+1` forever (cost per turn: a real upstream round-trip for `media`, a 400 or a lost learned cap for `context`, the whole `STEP_BUSY_WAIT_MS` for `busy`). With it, a genuine yield that skips again re-pins with a fresh `pinnedAt` and switches exactly once. **The yield needs a second request to exist at all**: a stamp is only written by a request the step actually served, so a seat where every remaining session is pinned deep keeps its pins until such a request lands (a new session, a session-less call, a forfeited pin) — no blind probing with a live turn, which is the deliberate trade. Deliberately NOT the removed `wasNominal` yield (review 01/10): that flag survived delegated successes — the reset cleared the OWNER's coordinate — so one nominal wall un-pinned every session on that step for hours; a step stamp certifies the step itself. `[Failover] DWELL <role> session …<id> yielded — step N (<label>) recovered Ns ago; re-resolving` is the countable marker.

## Non-quota death forfeits the dwell (#276)

- **A NON-quota death of the pinned step forfeits the dwell instead of re-pinning the successor (#276).** `markStepFailed(..., { nonQuota: true })` — set only at the proxy's STEP-ADVANCE site, so quota marks and unmarked records keep the ordinary advancement/re-pin — makes a live pin on that step yield with **no re-pin**, under a one-dwell-window **tombstone** that also covers the sibling resolution of the same cascade attempt (the loop resolves twice per attempt, swap + loop read; without the tombstone the second resolution re-pins the deeper step in-request and the fix is erased). The walk itself still fail-forwards within the request — what changes is that the session rejoins the general resolution on every subsequent request, so it returns to the nominal the moment its bucket wall expires. Measured driver (2026-09-28, hub po-2025): armed 11:05Z, a session dwell-pinned to step 2 received the wrapped content-filter false positive `HTTP 400 {"code":"InvalidParameter", … "data_inspection_failed"}` at 12:31Z, the advance re-pinned it at the PAYG tail and the renewed dwell held it there for **hours** while the nominal sat healthy at 47% — the re-pinned pin was the only thing outliving the 10-min bucket wall, and with every active session pinned the nominal was never probed, so no #294 recovery stamp ever landed either. A resolution landing on the nominal clears the tombstone (forfeit served); after one dwell window, ordinary dwell resumes. `[Failover] DWELL <role> session …<id> yielded — step N (label) died non-quota; dwell forfeited, re-resolving unpinned` is the countable marker (the step-level verb distinguishes too: `failed (non-quota)` vs `walled`). Route pins + 3 mutations (predicate / tombstone / quota-scope): `proxy-server-nonquota-unpin-route.test.ts`; seam pins incl. the bounded forfeit: `failover.test.ts` (#276 describe).

## One-shot overload walk (#299-B)

- **A nominal's transient OVERLOAD walks the cascade once, writing no failure state (#299-B).** A 529 on the nominal — or a 429/503 the patient backoff already exhausted into a 529, or a `400 connection_error` (the proxy's own synthesis of a transport failure, #298 A; clause carried from #302) — (`isOverloadWalkClass`, `composed-handler.ts`; deliberately NOT folded into `isTransientOverload`, which also gates the ~5-min patient backoff and would delay every overloaded turn by minutes) — is the PROVIDER saying "unreachable/overloaded", not the role's plan being walled: before this, the refusal reached the client verbatim and a cron conversation retried a dozen times against the same refusing provider, then dropped (measured 2026-10-02: MiniMax-M3, the haiku nominal, ~30 % of attempts 529). `handleWithCascade` now tries the **FIRST SERVABLE** cascade step ONCE for that request only — `resolveTransientStep` (`failover.ts`, the #302 idea) picks it read-only, skipping TTL-failed steps (per-step backoff), steps in walled buckets (a weekly wall on step 0 must not turn every 529 into a round-trip at a target we know is dead; #348 buckets bare targets CANONICALLY through the injected async resolver — `providerBucketOf("glm-5.3")` reads `glm` where the wall lives on the route() primary `glm-coding` — and skips the NOMINAL's own bucket too: same bucket, same capacity the 529 just refused. ⚠ The bucketer is `concreteStepBucketOf` (classify + catalog + route on the target AS-IS), NEVER `nominalBucketOfModel`: a step target is already concrete, and the request-side mapping re-maps a role-keyworded step id onto `modelMap[role]` — the nominal's OWN bucket — so the same-bucket skip then jumped a healthy step on another meter (probe-proven in review, 06/10: cascade step `s0-ep@fake-sonnet-b` skipped though healthy and differently-bucketed; with a `--model` default, EVERY keyword-free step target would bucket as the default model). The #274 delegation-owner sites (`failover.ts:1189`-class) still call `nominalBucketOfModel` on concretes — same shape, NOT fixed here (tracked separately)) and role-steps whose delegation cannot resolve concrete (so a ROLE NAME can never reach the wire as a model id); null ⇒ no servable step ⇒ surface the original rather than substitute blind — the attempt goes through `getHandlerForRequest(..., forceTarget)` (bypasses the modelMap and the 2a swap, so the walk neither re-resolves the nominal nor writes the dwell pin) and changes NO failure state on the role: **no arm, no bucket wall, no dwell pin, nothing on the nominal** — with ONE step-scoped exception (#1124): a walk step that dies **quota-class** (`isQuotaExhaustion` on the step's own refusal; measured on the hub 18-20/11: 3 441 dead round-trips to the first servable rung — Mistral on the seats that exclude Terra — the next rung never reached) marks THAT STEP ONLY: `markStepFailed(walkRole, walk.stepIndex, …, {concrete})` on the walked role's own list — a `role:<r>` rung marks the DELEGATING step, never the target role's cascade (#274) — riding the per-step backoff ladder, concrete-bound (#331), one `[Failover] WALK-MARK <role> step N (<concrete>) quota-class <status>` marker (forceConsole); **the bench CLIMBS its ladder (#1631)** — the record survives the nominal's recovery whatever its TTL, so a failed re-probe is the NEXT episode (`count + 1`) and not a fresh `count: 1`: an expired record was already non-binding (the step stays probeable exactly as before), what the nominal's recovery no longer erases is the EPISODE COUNT — without that, the step stayed on rung 1 (10 min) all day and every walk re-paid the dead round-trip (hub 09/12 21:10Z → 10/12 00:10Z: 49 + 39 SAME episodes on the two dead steps, ONE climb, inside a stretch with no nominal success at all); kill switch `CLAUDISH_FAILOVER_WALK_MARK=0`, read per request (compose carries the name), restores the fully stateless walk; a transport-class step death (529) still benches nothing (W36). (No *failure* state — a served attempt still mirrors the loop's *success* bookkeeping, `resetStepSuccess` + owner-side `onNominalSuccess`, which a wall never feeds; review of #326) — the #170 re-forward's separation (`no markFail`). The **native lane is excluded** (`anthropic-native/*` buckets): its meter is the client's own Anthropic credential, and serving the turn from a non-Claude step without a notice would contradict "every substitution is announced" on the one model the client picked deliberately, while Claude Code already retries its 529s itself. A step that also fails (or throws — a step with no credential makes routing throw, and the catch is what keeps the turn retryable: without it the client gets a terminal 400 instead of the 529) surfaces the ORIGINAL overload — never the step's own incident — after draining the dead walk response's body (`cancel()`, so no upstream connection hangs on it); bounded by construction to one attempt. **#348 bounds what the walk may cost the client's REMAINING patience** — and at the default the 429/503 walk class NEVER fires: it reaches the walk at ≈365 s, past the 300 s budget, for EVERY client (direct included — the relayed case is not the only excluded one; the choice is deliberate: the measured driver was a direct MiniMax 529 at seconds, and a class that cannot fire at the default would otherwise read as live in `isOverloadWalkClass`'s doc). It is skipped — original surfaced, one `[Failover] WALK <role> skipped — budget Nms > Mms` marker — when the nominal attempt already spent more than `CLAUDISH_FAILOVER_WALK_BUDGET_MS` (default 300 s, `0` = off, read per request, compose carries the name) measured from the request entering the cascade: a 429/503 overload reaches the walk at ≈365 s (transport ladder ~60 s + patient backoff ~305 s), already past the relay's 360 s header deadline — the sidecar fell through and served locally, the hub's walk output is unread (inference, billing not measured) — and cramping the 600 s client timeout for a direct client whose walk step is also slow; 300 s keeps the direct sum under 600 s while the measured driver (a direct MiniMax 529, seconds) still walks. **A `stream:false` client that has LEFT skips the walk (#1209 2/2)** — one `WALK <role> skipped — stream:false client gone` marker, no step called, no state written, the original overload returned to nobody. The predicate is the request's own signal (`syncClientAbortSignal`); @hono/node-server aborts it from the response's `close`. Whether that fires BEFORE the first write is a RUNTIME property, measured 2026-11-26 on the official images with identical deps (`hono@4`, `@hono/node-server@1.19.19`): bun 1.3.14 (`oven/bun:1.3-alpine`, the fleet's image) — NO event of any kind fires and the socket stays `open` 1200 ms (FIN and RST alike; forcing it to flow with `resume()` / a `data` listener / `readable` reveals nothing), so the skip is INERT there; bun 1.4.5 (`oven/bun:1.4-alpine`) and 1.4.3 (win32) — `sock.end → signal.abort → outgoing.close → sock.close` ~190-200 ms after the close. The earlier matrix that declared the departure undetectable was a measurement of bun 1.3.14, not a property of the stack; the process now MEASURES which runtime it is on at boot and publishes it (`/health` `clientGoneDetect`, `fork/client-gone-detect.ts`), so no deploy can look done while inert. An attempt that comes back MARKED (`x-claudish-client-gone`) is a NON-state too: it returns with no success bookkeeping at all (a departed recovery probe must not emit `RECOVERED` — pin W22), and every `response.ok` consumer on that answer's path (cascade loop, walk step, notice builder, FallbackHandler) reads the mark (`handlers/shared/client-gone.ts`). Consequence kept where the signal never arms: the walk may still fire into an abandoned request, bounded by the budget alone and one attempt by construction. The armed walk's own bare-target blindness (`resolveConcreteTarget`, the "the failover module must not make a proxy-side route() call" branch) is deliberately NOT fixed here: the sync core's stance holds, and its blindness is self-correcting — a walled bare step fails, STEP-ADVANCE marks it, backoff holds it off — where the walk's never would be (it writes no failure state by design), which is why the walk needed the canonical bucketter first. `[Failover] WALK <role> one-shot (HTTP <status> on nominal <model>) → <concrete> (step N)` is the countable marker (`log(..., true)` → stdout, not `logStderr` — a test capturing only stderr is blind to it). Kill switch `CLAUDISH_FAILOVER_OVERLOAD_WALK=0`, read per request (a container needs the name in compose, #304; `docker-compose.yml` carries it). Route pins W1-W4, W7-W19, W35-W37 + predicate pins P1-P6; mutations (remove the walk / let it arm / drop the kill switch / shrink the predicate to 529-only / drop the native exclusion / walk `steps[0]` instead of first-servable / drop the walled-bucket skip / drop the step arg at the TTL check — the #261 rebase hazard, an optional param that compiles either way / rethrow in the walk's catch / drop the budget skip / drop the canonical bucketter for bare targets / drop the nominal-bucket skip / remove the walk-step quota mark ⇒ W35 red, the step is re-picked and never benched / widen the guard past quota-class (`true ||`) ⇒ W36+W37 red, the short-circuit also kills the switch): `proxy-server-overload-walk-route.test.ts`.
- **A walk-served turn is announced, in facts, on both planes (#1515).** The walk writes no arm, so `consumeStreamNotice`'s `isFailoverActive` gate could never fire for it — measured on ai-01, 2026-12-06 19:22Z: `POST /v1/chat/completions` asked `glm-5.3`, the AUTONOMOUS sidecar's GLM nominal answered 429, cascade step 3 `ds@deepseek-flash` served, and the client got `body.model = deepseek-flash` with **no** `x-claudish-failover-notice` and no banner. The walk now records the served step with `{ walk: { triggerStatus } }` — role = the client's, `via` set on a post-jump walk, `triggerStatus` = the HTTP status the nominal attempt ended with — and that mark is the ONE licence the notice path honours while nothing is armed. **The text is the walk's own (`buildWalkNoticeText`), never the armed banner's**: an armed notice claims "temporarily exhausted", false for a substitution that may open on a `400 connection_error` or step over rungs never called, and it ends on the instruction "continue the work as normal" (doctrine 2026-08-23: notices state facts, never instructions). The walk text names who serves, its rank (the ordinals ahead that did not serve, and the "context re-route #681" clause on a jumped walk), the status the nominal ended with, "for this request only", and the fact that the substitution recorded no failure state — plus a fact-only capability tail and the operator note if any. **The same text rides the request side (#747 b)**: `attemptWalkStep` composes it into `body.system` before its own attempt and restores `body.system` in the `finally` unless the attempt served — without it the substitute answered blind, since the walk calls `targetHandler.handle` directly, below `applyFailoverNotices`; that request-side ride is **OPT-IN** (`CLAUDISH_FAILOVER_REQUEST_NOTE=1`, default OFF since #2004 — with it off the walk substitute answers without that note). A `walk` record outranks the recovery banner in `consumeStreamNotice` (a recovering role's nominal can still overload and walk the same turn, and "You are back on the nominal" would be false) and leaves the recovery's one-shot unspent; the per-session/per-depth dedup (`announceDepthOnce`) still bounds a named session to one notice per depth **for the process lifetime** — the set is cleared only on wall expiry, `initFailover` or a reset, so a session that walks twice at the same depth gets ONE client banner (the model reads the per-attempt request note only when that note is opted in), and a WALK depth never consumes the ARMED notice at the same depth: the nightly 1302 ladder walks step 0, the 5 h wall then arms that same step for the same session, and the persistent substitution must still be announced (#1522 — separate marks, `walk:N` against `N`, on the same `(role|bucket)` key). The header channel (#229, the OpenAI ingress) is per-response metadata and needs no session — `walkNoticeTextForAnonymous` covers an anonymous client (the measured consumers send no `metadata.user_id`); the fallback is keyed on `sessionKey === null` and nothing else. A named session is announced on every substituted streamed response too since #1840 (`namedStreamNoticeTextForHeader`: the dedup is the banner's, the recovery note stays once-per-session), and the in-content banner keeps the no-session skip, where the dedup is the only bound. The strip learns the walk's fourth capability tail (`Capability is roughly equivalent to the nominal <role> model's.`), so a walk banner leaves assistant history like an armed one; the operator note after it still stays, as documented for armed banners. A NON-walk record with nothing armed keeps the pre-#1515 silence. Pins W38-W45 (`proxy-server-overload-walk-route.test.ts`: header/JSON/banner, dedup, the upstream request carrying exactly one note and the nominal none, the connection-class and remap cases, a future `_RESET` skip, an unroutable skip, a 1302 walk, the kill switch) plus `failover.test.ts`, `serving-notice-strip.test.ts` and `failover-stream-notice.test.ts` §#1515; nine mutations, each killed by name (drop the request note; no restore on a failed attempt; the armed text for a walk; the anonymous fallback on any null; the strip tail removed; recovery outranking the walk; the non-streamed builder falling through to the armed form; no anonymous header; the record without the `walk` mark).
- **A nominal `1302` (z.ai plan concurrency) joins the same walk (#781).** The plain wording `Rate limit reached for requests` matches none of `isTransientOverload`'s words, so until #781 a nominal 1302 surfaced as the bare 429: Claude Code retried a handful of times, then stopped the turn with `Server is temporarily limiting requests (not your usage limit) · Rate limit reached for requests`. Measured 17/11 on one machine: 15 stopped turns between 10:37Z and 12:26Z (interactive lanes and sub-agents), while the hub logged 2 321 `gc@glm-5.3` 1302s from 10Z to 13Z; bursts of this size recur almost daily (1 464 in the 13/11 12Z hour). User arbitration Q68 (01/11): status quo **only while the client's own retries outlast the burst, otherwise (b)** — walk with every step, PAYG last rung included, never the PAYG-refusing variant (c), because between z.ai and PAYG there is often nothing left. *(Since 05/12 that arbitration no longer governs the last rung: the user chose option (b) of #1477, under which a nominal whose only servable rung is the last one waits on the nominal instead of walking — see the #1477 paragraph below. Q68 still governs a walk onto a non-last rung.)* The predicate is `isConcurrencyRefusalWalk` (`handlers/shared/step-skip.ts`): status 429 **and** the #679 annotation `x-claudish-step-skip: busy; code=1302` — read from the header, never the body, because the body the loop sees is the Anthropic envelope and has lost `error.code`. No patient backoff is added (the transport ladder already gives up on a 1302 at once), so the walk fires in seconds, well inside the walk budget. Everything else is the walk's existing contract: one attempt, first servable step, no arm, no wall, no pin, native lane and keyless excluded, inert when the role has no step — and the #1124 exception rides here too: a step answering the walk with its own quota refusal is WALK-MARKed (W35 is exactly the 1302-nominal shape; kill switch `CLAUDISH_FAILOVER_WALK_MARK=0`). Kill switch `CLAUDISH_FAILOVER_1302_WALK=0` (read per request, compose carries the name) restores the bare 429; `CLAUDISH_FAILOVER_OVERLOAD_WALK=0` still kills the whole walk. Pins: K1302f (nominal 1302 → s0 serves, the next request re-probes the nominal) and K1302g (kill switch → bare 429, s0 never called) in `proxy-server-step-skip-route.test.ts`, predicate boundary in `handlers/shared/step-skip.test.ts`; mutations (drop the predicate from the walk condition ⇒ K1302f red; drop the kill-switch check ⇒ K1302g + its unit pin red; drop the compose line ⇒ `compose-env-coverage` red).

**#1477 supersedes the last-rung part of #781:** a nominal 1302 walks immediately only if the first servable target is not the final rung. Otherwise it uses the existing bounded, client-gone-aware patient backoff; after exhaustion an annotated 529 is returned without walking onto the last rung. The lazy target probe runs only on a 1302. `CLAUDISH_FAILOVER_1302_PATIENCE=0` restores the former behavior. Non-1302 overloads and cascade-step skips are unchanged. With patience on, `CLAUDISH_FAILOVER_1302_WALK=0` no longer restores the bare 429 in every shape: when only the last rung is servable (or none is), the nominal still waits, then answers the annotated 529 (pin K1477e); the bare 429 comes back only when a non-last target is servable. Setting both switches to `0` restores the pre-#781 bare 429 everywhere (pin K1477g). **Which line a deploy prints.** An exhausted patience lasts at least 305 s (5 + 10 + 20 + 40 + 80 + 150), past the default 300 s walk budget, so at the default timings the walk site's budget check runs first and prints `[Failover] WALK <role> skipped — budget Nms > 300000ms (HTTP 529 on nominal <model>) — concurrency refusal (code 1302), the nominal waited (#1477)` (pin K1477f; an annotated 429 there drops the "nominal waited" clause, since no patience ran — pin K1477h). The `withheld` line is reached only inside the budget: with `CLAUDISH_FAILOVER_WALK_BUDGET_MS=0` or raised past the patience (then `HTTP 529`, the patience ran), or in the narrow race where the handler's probe saw a non-last target and the walk's own resolution, moments later, found only the last rung (then `HTTP 429`, no patience ran). A count of `withheld` at 0 is therefore not a verdict on the deploy: count the annotated budget line, `[ConcurrencyRefusal] … code=1302` followed by `[Overload] … patient retry n/6` on the nominal, and the drop of `WALK <role> one-shot (HTTP 429 …)` onto the last rung. Pin W1477 (`proxy-server-overload-walk-route.test.ts`) holds the scope claim: a non-1302 overload still pays its patience before the walk.

**A bounded #1477 patience frees the last rung (#1545).** The following describes the nominal-sleep ceiling; the wall-clock deadline in #1646 below can cut earlier, including when the nominal ceiling fits the full ladder. `CLAUDISH_FAILOVER_1302_PATIENCE_MS=<ms>` caps the CUMULATIVE backoff of that patience, read per request: the ladder stops before any retry whose nominal cumulative backoff would exceed the bound. At the production timings that cumulative is 5 / 15 / 35 / 75 / 155 / 305 s, so `155000` keeps 5 retries and the last is issued at ~155 s. Jitter is not counted — it never excludes a rung, so the wait can overrun the bound by at most the last rung's jitter (1 s at the production base). Unset, empty, invalid or `<= 0` = no bound: the whole ladder, every line and every outcome exactly as before (pin K1545a). When the bound REMOVED a rung and the contention persists, the handler still answers the annotated 529 — never a bare 429 — and marks the request `bounded patience exhausted` (`boundedPatienceExhaustedMs`, `handlers/shared/step-skip.ts`, a request-scoped WeakMap like the walk-eligibility mark); the walk site then does not withhold the last rung: ONE paid attempt through the #598 bookkeeping, announced by the countable line `[Failover] WALK <role> one-shot (HTTP 529 on nominal <model>) → <concrete> (step <i>) (#1477 bounded patience <ms> exhausted)` (pins K1545b and K1545h, the second at a 1/10 time scale on a 6-rung ladder at the DEFAULT walk budget). The handler adds one line of its own when it cuts the ladder: `[Overload] [<provider>] bounded patience exhausted — <n>/<N> retries fit within <ms>ms, still HTTP <status> (#1545)`. **What the mark does not lift:** the walk budget and the step selection. Past `CLAUDISH_FAILOVER_WALK_BUDGET_MS`, or with no servable step, the client gets the annotated 529 and the last rung is never paid (pin K1545d). At `155000` the bounded wait sits inside the default 300 s budget, so the walk runs; a bound close to the budget falls back to `skipped — budget` — a count of that line under a bound names a bound set too high, and the budget also counts the transport's own first-line ladder wherever a provider runs one (a 1302 does not: the ladder gives up on it at once, `providers/transport/openai.ts`). **Scope:** the #1477 nominal-1302 patience alone. A non-1302 overload keeps its whole ladder under the same value (pin K1545f), and the in-stream 1305 loop, a cascade step's attempt (#679), a liveness probe (#1239) and a client that left (#1209) are untouched. **Precedence and edges:** `CLAUDISH_FAILOVER_1302_PATIENCE=0` outranks the bound — no ladder, nothing to bound, the #781 walk fires at once (pin K1545e). A bound the whole ladder fits under (`>= 305000`) removes nothing and is not a bounded exhaustion: the outcome stays #1477's (pin K1545i). A nominal that recovers on any retry inside the bounded ladder is served by the nominal, no walk (pin K1545c). The limit: a bound under the first rung removes the whole ladder — one nominal call, the annotated 529, the walk (pin K1545j; unlike the kill switch's walk, which never converts the 429). The cut is *exceeds*, not *reaches*: `patientRungsWithin` is pure in the timings it is handed, and pin K1545g checks it at the production timings without paying them. The name is in `docker-compose.yml`'s `environment:` (#310 — a value enters only at the next recreate; the cross-check is `compose-env-coverage.test.ts`). Pins K1545a–j: `proxy-server-step-skip-route.test.ts`.

**The bound is also a wall-clock deadline (#1646).** Counting only the ladder's nominal sleeps let a bounded patience outlive the walk budget: measured on the hub, 2026-12-11 around 01:50Z, a `155000` bound held a nominal 1302 ~340 s — FIFO admission behind the plan's six slots, the transport's own ladder and each retry's queue wait all ran outside the sum — then the walk site printed `skipped — budget` and answered 529, so the rung #1545 freed never served. The same value now also sets a deadline at the attempt's start + bound (`performance.now()` domain, `ComposedHandler.handle`'s `startTime`, so FIFO admission counts). Before each pause, a pause that would end past the deadline stops the ladder; after sleeping, the deadline is checked again before issuing the retry. Jitter and elapsed time can therefore exclude a nominally fitting rung. A deadline cut is a bounded exhaustion like a rung cut: same mark, same walk line, and its own handler line `[Overload] [<provider>] bounded patience exhausted — deadline <ms>ms reached after <n>/<N> retries (<elapsed>ms since the attempt began), still HTTP <status> (#1646)`. **Not covered:** a retry issued before the deadline can still overrun it by its own queue wait — bounding that wait before headers is a separate grain. No bound (unset, empty, invalid, `<= 0`) = no deadline, the ladder exactly as before. Pins in `proxy-server-step-skip-route.test.ts`: K1646a (slow nominal), K1646b (crossing pause and issued count), K1646c (full-height allowance with slow nominal), K1646d (timer wakes after deadline). K1545 count-sensitive pins use slack in their bounds to accommodate the wall-clock contract and timer jitter.

**A role nominal's slot wait can be bounded (#1651).** `CLAUDISH_NOMINAL_QUEUE_WAIT_MS=<ms>`, read per request, bounds how long a role NOMINAL attempt (`stepIndex -1` with a role — the #1490 fleet nominal and the #681 post-jump nominal included) waits for a concurrency slot in the endpoint limiter's FIFO (`maxConcurrency`, e.g. `glm-coding = 6` on the hub). Unset, empty, `0` or anything that is not all digits = the unbounded FIFO exactly as before (strict parse: `330s` is off, never 330 ms; no clamp). Measured motive, hub glm-5.4 on 11/12 after #1635: p90 of the wait 407 s → 1 559 s in four 10-minute slices, and up to 50 responses per slice written to a client already gone. On expiry the handler logs `[NominalQueue] provider=<p> model=<m> waited=<ms>ms bound=<ms>ms — no concurrency slot, 529 for the client to retry (#1651)` and answers the #431 busy 529 (`Retry-After: 2`, `x-claudish-step-skip: busy; …`) **plus `x-claudish-upstream-error: 1`**, so a relay passes it through (#1213) instead of falling through and replaying it on the sidecar's own concurrency — the same plan, more refusals. No markFail, no wall, no arm, no step mark (pin N1: the next request is served by the nominal). The cascade then treats it like any nominal 529, and **the walk budget decides who answers**: a bound ABOVE `CLAUDISH_FAILOVER_WALK_BUDGET_MS` (default 300 s) gives `[Failover] WALK <role> skipped — budget …` and the client retries on its own — "overloaded, retry", no change to who pays (pin N1); a bound BELOW it lets the #299-B walk serve the turn from the first servable step (pin N2) — a choice that can raise the PAYG share, the user's (global `ASK-USER` Q-FILE). The deploy value sits between the walk budget and the relay's 360 s header deadline (`FORWARD_HEADERS_TIMEOUT_MS`, `relay.ts`): `330000`. **Scope:** role nominals only. A role-less caller (explicit `provider@model`, a notebook or SDK client with its own long deadline) keeps the FIFO (pin N3); a cascade step keeps its #431 budget, the last step its unbounded wait (pin N5); the walk step is never bounded by the nominal's value — the mark is set around the nominal call only and cleared in a `finally`, because the walk reuses the same request context (pin N4). **Edges:** like #431's, the bound covers the FIRST admission only (CR S1) — a re-admission after a transport 429 and the #1568 patience re-issues admit unbounded (#1646 bounds the patience on a deadline). A liveness probe is bounded like any nominal; the watchdog's own 90 s bound sits well under any useful value. #1635's splice is unchanged: a client that leaves while queued is still spliced at once, bound or not. The name is in `docker-compose.yml`'s `environment:` (#310). Pins N1–N5: `proxy-server-step-skip-route.test.ts`; reader: `step-skip.test.ts`.

**The end-to-end wait has no monotone deadline — characterised, not designed (#1647).** Between a client's request arriving and its first useful byte, the wait is an uncoordinated sum of per-attempt ladders, each restarted by a fresh attempt, and the one cross-cutting number (the walk budget) is a gate: it refuses to START new work, it never ends a wait in flight. Pinned in `proxy-server-wait-budget-characterization.test.ts` (P1–P9), which writes no production behaviour: each default is read from the source itself — its exported constant, its exported reader, or the digits of its own text where the value is a function-local literal — so a default that changes turns the pin that names it red. **The inventory, at the defaults (all read per request, none at boot):** the transport's 429 ladder (`runWith429Retry`, 5 retries — `min(2000·2^attempt, 30000)` when the provider sends no `Retry-After`: 2 + 4 + 8 + 16 + 30 = 60 s; a numeric `Retry-After` replaces each retry's sleep, capped at 30 s, so up to 150 s under `Retry-After: 30`; plus up to 1 s per retry on the anthropic-compat transport); the overload patience (6 rungs, base 5 s capped at 150 s — cumulative 5 / 15 / 35 / 75 / 155 / 305 s, plus up to 1 s per rung); the patience bound (#1545 / #1646 — `0` = the whole ladder, and read for a walk-eligible 1302 only); the walk budget (#348 — 300 s, `0` = off, a gate); the relay's header deadline (360 s, legal range 5–600 s, out-of-range → the default, no legal `0`); the first-useful-event watchdog (300 s, `<= 0` = off); the #431 step slot wait (2 s, clamped to 60 s, a cascade step's first admission only); the nominal's slot wait (#1651 — `0` = the unbounded FIFO); the endpoint token budget (#654, unset = inert) and the last-step rate cap (unset = no cap; a configured wait clamped to 600 s). **The arithmetic:** the two stack and do not nest — the patience re-issues through the slot (`gatedFetch`, #1568), never through the transport's ladder again — so transport ladder + patience = **365 s** on the exponential ladder (at most 376 s with every jitter at its ceiling) — **5 s past the relay's 360 s header deadline** (the source's own reading: the sidecar fell through and served locally, the hub's walk output is unread), and leaving **235 s of the 600 s client timeout** for a direct client's walk step (224 s at the ceiling); under `Retry-After: 30` the ladder is 150 s and the sum **455 s** (95 s past the deadline, 134–145 s left). **What is active on one nominal attempt:** the FIFO wait at first admission (unbounded by default), then the transport ladder, then the patience — stacked, each on its own clock — with the relay's deadline wrapping the turn as a sidecar's client sees it, and the watchdog starting only once headers land; the patience bound and the #431 wait apply to selected attempt classes only. **What is monotone:** one bound — the relay's header deadline, computed once per relayed turn and drawn down by every header leg (the connect legs and each re-forward), never re-armed, and covering the header phase only (the body is unbounded by design). The walk budget's clock is taken once per request, but it is a comparison consulted at two points and it arms no timer. Every other bound is per attempt, per admission or per response, so a fresh attempt restarts it — and a client's own retry is a fresh request, which takes fresh clocks for all of them. **Not covered by this characterisation:** the body stream, the local queue's service time, the relay's body phase. **Mutation bench** (the SOURCE constant is broken, the one file re-run, the source restored byte for byte): the walk budget +1 ms ⇒ P1 (P2, P4 too); the patience base 5 000 → 5 001 ⇒ P3 (P1, P2); the relay deadline +1 ms ⇒ P2 and P5 (P1, P6); the watchdog window +1 ms ⇒ P1, P6; the step busy wait +1 ms ⇒ P1, P7; the relay's out-of-range fallback → the MIN ⇒ P5. Thirteen more, each killed by name: the transport's base, its `Retry-After` cap (both transports), the branch that reads the header, the handler's own note of the 150 s case, the patience's re-issue route, the test hook's reset copy of the patience defaults, a re-forward on a fresh header budget, a silent default on the nominal's wait, the limiter's bound predicate (two forms), the walk-advance comparison, the budget order in `enqueueRequest`.

**A liveness probe forgoes every wait a busy provider triggers (#1239).** A request carrying `x-claudish-probe: 1` is a liveness probe — every seat's watchdog sends one to `/v1/messages` with a 90-second bound. The waits exist so a real turn outlives a busy minute; a probe's caller carries a shorter bound of its own, and the two never met: measured on myia-po-2026, 2026-12-06 00:14 → 00:21Z, two probes in a row died inside the hub's patience while the local process was healthy, and the watchdog's 2/2 confirmation restarted a healthy sidecar — eight clients awaiting their first byte were cut. Hub-side the same probes got their headers after 311 281 / 310 870 / 310 919 ms. For a probe, and for a probe only, three waits are skipped and the answer is the 529 the provider's refusal already is: (1) the **transport's 429 ladder** (2 + 4 + 8 + 16 + 30 s, 150 s under `Retry-After: 30` — it runs BEFORE the patience is ever reached; `enqueueRequest`'s `opts.livenessProbe`, the OpenAI, anthropic-compat and Gemini Code Assist transports); (2) the **HTTP overload patience** (`patientOverloadBackoff`, ~305 s); (3) the **in-stream temporizing** (HTTP 200 + SSE `event: error`, same spread). The **recovery walk is skipped too** — it is paid work for a client's turn, and a probe is none: same rule as the #1209 departure, one `[Failover] WALK <role> skipped — liveness probe (HTTP 529 on nominal <model>) (#1239)` line, zero step calls, no state written. The probe's 529 carries **`x-claudish-upstream-error: 1`** — the #1213 marker, because it names the same fact sooner: the provider DID answer busy (a 529 sent with no upstream answer at all would have needed a distinct marker, since the relay reads #1213 as "do not replay"). A non-probe 529 stays unmarked, exactly as #1213's pins hold. The header is read by exact value (a foreign value is inert), is copied by a relay to the hub unchanged, never reaches a provider (the native lane's `x-claudish-` prefix strip; a composed lane builds its outbound headers from the provider's own `getHeaders()`), and has **no env var** (the #1213 rule: every `CLAUDE/CLAUDISH_*` name must also reach the containers). A relay passes the marked 529 through on its `(#1213)` line alone — the `(#299)` line stays for the unmarked 529 of a patience that ran. Countable lines: `[Overload] [<provider>] liveness probe under HTTP <status> - patience skipped (#1239)`, `[Overload] [<provider>] in-stream rate limit on a liveness probe - temporizing skipped (#1239)`, `returning 529 overloaded_error at once (liveness probe, patience skipped #1239)`. Deliberately NOT covered: a provider that neither answers nor refuses within the caller's bound (the 2/2 confirmation stays that class's guard), and a concurrency-capped transport's queue wait (`maxConcurrency`, opt-in; a probe queues like any request there). Pins: `handlers/shared/liveness-probe.test.ts` (both handler sites, at the production spread), `providers/transport/openai.test.ts` (the ladder), `liveness-probe-route.test.ts` (both ingresses, the walk skip and its control), `fork/server/relay.test.ts`, `native-passthrough-strip.test.ts`; the watchdog's half — it sends the header and reads a marked 5xx as "the proxy answered" — is in `scripts/claudish-watchdog.ps1` (`scripts/tests/claudish-watchdog-probe-verdicts.Tests.ps1`) and `docs/reference/ops-scripts.md`.

**A request can renounce every substitution (#1839).** A request carrying `x-claudish-no-failover: 1` is served by its nominal or refused — never by a cascade step: the one-shot walk above does not fire (one `[Failover] WALK <role> skipped — no-failover request (x-claudish-no-failover: 1; HTTP <status> on nominal <model>) (#1839)` line, the nominal's own refusal returned as it answered, `returned as-is, no arm, no mark` when it is a quota-class one), a wall- or config-armed diversion does not run (`resolveFailoverTarget` is not consulted: the entry resolutions, the loop and count_tokens resolve the request's own nominal), and a WALLED nominal is refused on the spot — HTTP 429, a labeled body (`[No-failover refusal]`), `x-claudish-no-failover-refusal: wall`, no upstream call — because the wall record keeps no status and 402 would arm by status alone. No state is written for it: no arm, no step mark, no dwell pin, no notice record (the routes pass the notice builders a null role). A #1490 machine override is that request's nominal: walled, it is refused — the fleet nominal is a substitution too. Measured motive (hub, 2026-12-21): of ten strict-judge calls on `gc@glm-5.4`, nine were answered by a substitute the client discarded (~354k output tokens). The header is read by exact value, copied by a relay to the hub unchanged, never reaches a provider, and has **no env var** (the #1239 contract). NOT renounced: the transport ladder and the nominal's own overload patience (a plain 529: the request waits for ITS model as any request does — except the #1477 concurrency-refusal patience, short-circuited, the nominal's 1302 coming back at once), `FallbackHandler`, the `CLAUDISH_NO_ANTHROPIC` backstop and the native vision fallback. Pins and the mutation: `proxy-server-no-failover-route.test.ts`; helper: `handlers/shared/no-failover.ts`.

**A walk-served session keeps that step for a short hold while its nominal stays contended (#2075).** The #299-B walk serves "this request only" and writes no pin, so while the plan is contended a session alternates between its nominal and a step, and every return pays the whole conversation again: measured on the hub over 24 h (sonnet role), 11 % of the requests changed model for 44 % of the fresh tokens — ≈10 $ of 37.50 $ — a request that changes model costing ≈18 407 fresh tokens against 564 (0,83 ¢ against 0,22 ¢ at DeepSeek's price). `CLAUDISH_FAILOVER_WALK_HOLD_MS` (ms; **unset, empty, `0` or not all digits = OFF by default**, read per request, compose carries the name) makes the walk keep the step it served for that session, that role and that nominal bucket, for that many milliseconds from the walk: the session's next request (`metadata.user_id`; an anonymous request is never held) skips the nominal and goes straight to the held step. It is read only while the contention is observable: the nominal bucket's last walk-class refusal (`isOverloadWalkClass` or `isConcurrencyRefusalWalk`, noted at the nominal attempt, by any session — the contention is collective) must be younger than `CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS` (default 30 000; `0` = never fresh); once it is not, the hold is dropped and the session resolves as today. The expiry is fixed at the walk — a held request never extends it — and a held step that refuses the request drops the hold, the request following today's path nominal first (`[Failover] WALK-HOLD-GIVE-UP <role> → <concrete> (step <i>) — the step refused (<why>); the request follows today's path`): a failure, and a step-skip answer too — `busy`, `context`, `media`, `content` — whose 200 shapes (the context recovery turn, the content-refusal labeled turn) are told apart by the `x-claudish-step-skip` header alone (`skip <reason>` on the give-up line). A held skip is « not served » all the way through (`attemptStepForSession`, review of #2085): it writes no notice record, the held attempt's `finally` takes back the three request-side notes it appended — the serving note (#747), the persistence note (#1751) and the compaction note (#2030), the last two armed on the hub — and books no success on the step, so the request the nominal then serves carries none of them. Before that correction the nominal's own answer was announced as served by the held step ("while the nominal stays contended") and its body went out annotated for a model that had refused it: the nominal's own record call is a no-op by design (`!step && !via`), so nothing replaced the stale record. Only a step that SERVED writes the hold — a step-skip answer writes none, on the walk as on the hold; never the LAST rung unless `CLAUDISH_FAILOVER_WALK_HOLD_LAST=1` (PAYG stays a per-request decision). No failure state is written — no arm, no mark, no wall, no dwell pin — an ARMED cascade never reads the hold, and the liveness probe (#1239), `x-claudish-no-failover` (#1839), the keyless and the native lanes are excluded like the walk itself. The substitution is announced like a walk (`recordServedStepForNotices` with `{ walk: { triggerStatus, hold: true } }`): the notice text says "while the nominal stays contended" where a one-shot walk says "for this request only", on the client banner and the header channel alike. Countable lines: `[Failover] WALK-HOLD <role> → <concrete> (step <i>) — served; the nominal bucket <bucket> is still contended (HTTP <status>)` names one held request served, `WALK-HOLD-GIVE-UP` a hold dropped on refusal — count served holds on `WALK-HOLD ` (with the space), never on `WALK-HOLD`, which the give-up line also carries. To judge the gain: the share of requests served on `WALK-HOLD ` and their fresh tokens against the walk's `WALK … one-shot` population. The hold lives in process memory (a map bounded to 4 096 entries, swept on write): a restart clears it, and hub and sidecars each hold their own. Pins H1–H15 (`proxy-server-walk-hold-route.test.ts`) and W1–W7 (`fork/walk-hold.test.ts`); mutations, each killed by name: a held skip's notice record put back before the skip check ⇒ H13 red; the held attempt's notes left on the body ⇒ H14 and H15 red (the compaction note's restore alone ⇒ H15 red); the freshness check removed ⇒ H5 red; the expiry extended on use ⇒ H6 and W5 red; the last rung allowed without the switch ⇒ H8 and W6 red; the hold written on a failed walk ⇒ H4 red; the bucket dropped from the key ⇒ W4 red; a held step's skip answer taken for a serve ⇒ H12 red; the hold written from a step-skip answer ⇒ H12 red. **Before a trial, `scripts/walk-hold-sim.py` replays a day of `usage-ledger/1` with the hold on** — two sequences side by side, the observed one and the replayed one, per hold length, the last rung never held then held: on the hub's own ledger (live lines: `role` and `step` read on the line, `--last-step` or the highest rung read) it is the reference pass — `python -I scripts/walk-hold-sim.py --ledger /captures/usage-ledger/usage-<day>.ndjson --role sonnet --last-step 5`; on a day rebuilt by `usage-backfill-captures.py` (`role` and `step` null, no line for a refusal answered before the parser) a walk is inferred from a departure and the pass is an APPROXIMATION, not a bound, in both directions (`--last-model` names the last rung; quote the live pass, the backfilled one is a scale). It counts the sessions and the requests that change model, by direction, the kept and spared requests, and the fresh tokens they had read on the nominal; it knows no bucket (contention is keyed by role), no slot a held request frees, no acceptance by a step the day never sent the request to. Pins in `scripts/tests/test_walk_hold_sim.py` (32) and 15 mutations, each killed by name, in `scripts/tests/test_walk_hold_sim_mutants.py`.

**The reference pass — the hub's live ledger, 28/12** (`usage-2026-12-28.ndjson`, sonnet role, `--last-step 5`, 00:00Z → 20:00Z: 50 330 requests, 63 sessions, 6 139 walks of which 1 527 on the last rung; 5 210 requests changed model). Requests that still change model, against the hold's length:

| hold | last rung never held (the default) | last rung held too (`CLAUDISH_FAILOVER_WALK_HOLD_LAST=1`) |
|---|---|---|
| 30 s | 3 931 (−25 %) | 3 931 (−25 %) |
| 2 min | 3 250 (−38 %) | 2 865 (−45 %) |
| 5 min | **3 054 (−41 %)** — 2 547 requests kept on MiniMax | 2 361 (−55 %) |
| 10 min | 2 998 (−42 %) | 2 215 (−57 %) — 2 627 requests kept on DeepSeek |

Read on a day MiniMax serves, the default carries the effect by itself and five minutes takes nearly all of it. On the last rung the review found no gain: the 2 627 requests kept on DeepSeek cost about 5.8 $ for roughly 800 entries avoided — `_LAST` stays unset. **Setting the hold changes who serves the role**, so on this fleet it is the user's decision, as for #1808: the trial (one day on, one day off) is a question for the user, asked after 04/01.

## Nominal queue overflow — a bounded slot wait that overflows into the NON-LAST steps (#1808 b)

`CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS` (ms; **unset or `0` = off, and nothing differs from before**) bounds how long a ROLE nominal attempt waits for its transport's concurrency slot (the `ConcurrencyLimiter` FIFO in front of a concrete, e.g. `gc@glm-5.4`). Past the bound the request overflows into the role's cascade: the #431 busy wire, answered by the nominal this time — the #1651 mark carries the bound, so the handler's own line is `[NominalQueue] … bound=<ms>ms` — and the #299-B one-shot walk serves the turn from the first servable step.

The measured cause it answers (hub, 19/12, #1808 comment `7861125084`): in GLM-crowded hours the sonnet requests wait in the hub's FIFO in front of `glm-5.4` — the queue depth orders the hours the way the header median does, while the other concretes answer in 1–5 s — which is why a relay's header medians sit on plateaus of about 30–280 s. #1651's `CLAUDISH_NOMINAL_QUEUE_WAIT_MS` already bounds that wait when it is set, and its 529 already enters the walk. What this knob adds is the overflow as a rule, with the two limits below.

Two limits, each decided BEFORE the wait is paid:

- **Never the last step (PAYG).** The arming site probes the walk's own read-only resolver (`resolveTransientStep`). When the only servable rung is the last one — or none is — the bound is NOT armed, and the request waits exactly as without the knob (the unbounded FIFO, or #1651's bound when that is set). The same rule is re-decided at expiry: a non-last rung that stopped being servable while the request waited makes the nominal's marked 529 the client's answer (`OVERFLOW … withheld`, below) — never a paid walk into PAYG.
- **No overflow without a walk to catch it.** The walk's own guards are mirrored at the arming: its kill switch (`CLAUDISH_FAILOVER_OVERLOAD_WALK=0`), the native and keyless lanes, a role with more than one step. A bound with no walk behind it would only cut the wait short and hand the client a 529 earlier than before.
- **The overflow branches read the queue's OWN 529, never an upstream's overload.** With the knob armed, a nominal that overloads on a free slot (503/529/1302) reaches the same walk block carrying no skip header or a shared `busy` one — status, reason `busy` and the #1213 marker are each shared with our queue's answer. The discriminator is the dedicated detail token `nominal=1` the #1651 handler branch appends (`isNominalQueueExpiry`, `handlers/shared/step-skip.ts`), so an upstream overload keeps the #299-B walk untouched — its `WALK … one-shot` line, the last rung included when it is the only one servable.

With #1651's bound also set, the TIGHTER of the two is armed: #1651's promise — never wait longer than it says — survives the overflow. Keep the value UNDER the walk budget (`CLAUDISH_FAILOVER_WALK_BUDGET_MS`, 300 s by default, measured from the request's entry into the cascade): a bound above it ends in `WALK … skipped — budget`, which is a 529.

No failure state: the overflow rides the walk's whole contract — no arm, no `markStepFailed`, no bucket wall, no dwell pin. The next request re-probes the nominal, and so does the next turn of the same session. Every overflow is announced (the walk's notice). It costs one read-only resolution per nominal attempt, and only while the knob is set.

**Setting it changes who serves the role.** On this fleet that is the user's decision (#1808), which is why it ships off, and why an operator default is deliberately NOT proposed here. A relay passes the nominal's 529 through (#1213); it never replays it on its own concurrency.

Markers (countable in `docker logs`):

- `[Failover] OVERFLOW <role> — nominal <model> gave no concurrency slot within <bound>ms → <concrete> (step <i>), no failure state (#1808)` — one per served overflow. Count overflows on `OVERFLOW` or `(#1808)`: `WALK … one-shot` stays the population of an upstream's own overload, so the two never mix.
- `[Failover] OVERFLOW <role> withheld — … only the last rung is servable now; the 529 is the client's answer (#1808)` — the race described above.
- `[NominalQueue] … (#1651)` precedes both. It is the handler's line: it says a busy 529 was answered, and the next line says whether the loop then overflowed — a count of `[NominalQueue]` alone is NOT a count of 529s that reached a client.

Pins: `proxy-server-step-skip-route.test.ts`, `describe("#1808 (b)")` — O1 off (unset, then `0`); O2 on, bound exceeded; O3 only the last rung servable; O4 the race; O5 the walk switched off; O6 a single-step cascade; O7 a cascade step keeps #431's wait; O8 the tighter of two bounds; O9–O11 (review R1) an upstream 503/1302 on a free slot keeps the ordinary `WALK … one-shot` (zero `OVERFLOW` lines), and the last rung serves from an upstream 503 as with the knob unset. Reader: `step-skip.test.ts` (`isNominalQueueExpiry` owns the token). One mutant per guard, each with the pin that kills it: the route file's header lists them.

## Step skip — a step that cannot take THIS request (#431)

- **A context overflow on a non-last cascade step skips forward (#431 AC1).** Two measured shapes made the pre-#431 behavior wrong on a step with a healthy successor: (a) vLLM counts `prompt + max_tokens` against `--max-model-len` and **REFUSES rather than trims** (RAPPORTÉ, not measured in this repo — Swift lane, vLLM v0.31; first live occurrence measured by ai-01:vllm 2026-10-10 08:03:12Z: 801 241-byte request body ≈ 200k-token prompt → `HTTP 400 "maximum context length"`, UA Bun/1.3.14 via the hub, legitimate MEDIUM key), so a local cascade step with a 262 144 window cannot take a 240k-prompt turn that every cloud step accepts at 1M — and `ComposedHandler`'s recoverable-turn machinery (the 2026-09-10/11 wedged-session fix) answered that refusal as **HTTP 200** with the factual notice plus an inflated `usage`, which the cascade loop read as SUCCESS: it reset the step's failure count and handed the client the notice *as the model's answer*; on a compaction request (`/compact`, the `stream:false` caller) the notice would have been the session's *summary*. (b) A saturated endpoint limiter (`customEndpoints.maxConcurrency` → `ConcurrencyLimiter`) held the turn in an **unbounded FIFO** before any fetch — the first-event watchdog never saw it. The signal is an out-of-band response header, `x-claudish-step-skip` (`handlers/shared/step-skip.ts`): `context` rides the overflow recovery turn (classified from upstream **or** short-circuited by the learned cap — one builder sets it on both paths), `busy` rides the bounded 529 the handler answers when a loop-marked step attempt's concurrency wait expires, `media` rides the engine's per-prompt image cap (below). `handleWithCascade` acts on it **only** for a non-last step with a successor: `[Failover] SKIP <role>[<i>] reason=context|busy|media est=… cap=…|wait=…ms|images=… (<target>) — advancing to next step, no failure mark` (forceConsole) is the countable marker; the discarded recovery stream is drained (`cancel()`), the step index joins the request-scoped `skippedSteps` set that BOTH resolutions of each later attempt exclude (the handler swap and the loop read run twice per attempt and must agree — a divergence builds one step's handler while advancing past another), and **no fleet state is written**: no `markStepFailed`, no bucket wall, no arm — the step is healthy, the request just does not fit (a fresh session with a small context resolves the same step again, pinned by nothing). The **dwell pin on the skipped step yields** for that request (`resolveFailoverTargetForSession` deletes it — WITHOUT a #276 tombstone: the step did not die; the re-pin lands on the successor, which is now what serves this oversized session) — `[Failover] DWELL <role> session …<id> yielded — step N skipped for this request (#431); re-resolving`. The recovery turn is **unchanged on the last step** (its notice IS the client's answer, single round-trip) **and on the non-cascade path**. The vllm-lane asks are covered by construction: the skipped step is never re-attempted for the same request (the exclusion set + `triedConcretes`), and no local retry of the overflow happens (the skip only ever advances).
- **A per-prompt image cap is a skip, not a failure (#575).** The vLLM engine counts media blocks BEFORE any token arithmetic and refuses a prompt carrying more than its cap — `{"error":{"message":"At most 4 image(s) may be provided in one prompt. (parameter=image)","type":"BadRequestError","param":"image","code":400}}`, captured verbatim in `test-fixtures/upstream-errors/vllm-image-cap-400.json` (10 hits 12–20/10: 7 swift, 3 frognano). Measured 20/10 on the hub: CoursIA-2's blocked-compaction session (4.4 MB) retried this shape four times in 45 s; sixteen minutes later the SAME session trimmed to 949 569 B got the real `maximum context length` 400 and taught the learned cap in one shot — two different refusals, one session, and the generic recovery hint ("Request format may be incompatible with provider") sent the diagnosis thread hunting a translation bug. It must NOT take the failure path: the step is healthy and a screenshot-heavy history would bench it for 10 min and climb the backoff rungs across retries of a shape it will never accept. `classifyMediaCap` (`handlers/shared/media-cap.ts`) is **narrow on purpose** — status 400 plus the engine's own cap phrasing; a bare `"param":"image"` (invalid base64, unsupported media type) stays an ordinary 400. The handler answers `x-claudish-step-skip: media; images=<n> cap=<n> param=image` — the count comes from `countMediaBlocks`, the SAME walk as the #441 clamp estimator — and **keeps HTTP 400**: nothing about the prompt's SIZE is wrong, so the #79 recoverable turn (whose whole job is to advance the context gauge with an inflated `input_tokens`) would report a false cause and make the client compact for nothing. On the last step / nominal / non-cascade path the label replaces both the engine's jargon and the generic hint: "This step accepts at most N image(s) per prompt, this request carries M. The engine refuses on the media count, not on the prompt's size — drop or describe images to run on this model." The wording must never match `isQuotaExhaustion` (pinned) — a screenshot count is not a wall. Marker `[MediaCap] provider=… cap=… images=… param=…`. Pins: `handlers/shared/media-cap.test.ts` (real body, status gate, narrowness, count, wire round-trip, wording) + `K25`/`K26` in `proxy-server-step-skip-route.test.ts`; mutations: handler branch disabled ⇒ K25/K26 red, classifier matching nothing ⇒ the real-body pins red.
- **`maxOutputTokens` clamps `max_tokens` before the request leaves (#431 AC2).** Per-endpoint field in `customEndpoints` (both simple and complex kinds; `z.number().int().min(1).optional()`); clamped DOWN only, on the Claude-level request inside `ComposedHandler.handle` — before `adapter.buildPayload`, so the openai (`max_tokens`/`max_completion_tokens`) and anthropic wires inherit it from one seam. Driver: 200/200 sampled Haiku turns send `max_tokens: 32000`; a 240k prompt + 32k against a 262 144 window is a refusal, +8k is served. Unset = verbatim passthrough.
- **A busy step skips after a bounded wait (#431 AC3).** `ConcurrencyLimiter.run(task, waitBudgetMs)` bounds the QUEUE wait (not the task): on expiry it rejects with `StepBusyError` **after removing its own resolver from the FIFO** (a freed slot that wakes an abandoned promise decrements `active` for a waiter that will never increment — the slot leaks forever), the transports thread `enqueueRequest(fn, { busyWaitMs })`, and `ComposedHandler` answers the labeled `529 overloaded_error` with the skip header. The budget is REQUEST-scoped: the loop marks the Hono Context of a step attempt (`markCascadeStepAttempt`, a WeakMap — nominal/walk/non-cascade read undefined and keep the unbounded FIFO, which AC3 pins as "the nominal path keeps its current behavior"), read from `CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS` (default 2000 ms, `0` = off, read per request; compose carries the name). The bound applies only at the initial admission call site, not inside the transport's own 429-retry ladder. **CR (10/10) tightened four edges of this contract**: (S1) the gate runs at every 429-retry iteration, so the bound now arms on the FIRST admission only — a StepBusyError on a retry surfaced as a skip for a request the backend had already 429'd, and the re-queue spent the budget twice; (S2/S3) the loop marks a bound only for a NON-LAST step — on the last step and the nominal it re-marks 0 (clears a stale bound from an earlier attempt of the same request), so a long-but-finite queue wait on the final step surfaces as the client's answer instead of an empty skip; (S4) the skip-advance also requires `attempt + 1 < maxAttempts` — a skip on the last loop iteration had no attempt to advance to and fell through to an empty 200 without `message_stop`; (B1) **the notices name the step that actually served the turn**: the loop records the served step on the request's Context (`recordServedStepForNotices`, WeakMap), and `applyFailoverNotices` prefers it over the general resolver — `resolveFailoverTarget` cannot see request-local skips, so a successor-served turn announced the SKIPPED step's name in both notice channels (stream block 0 and the condensation append). Two minors rode along: `readStepBusyWaitMs` parses strictly (`"2s"` is a typo for 2000, not 2 ms) and clamps to [0, 60 000]; `ConcurrencyLimiter`'s timeout-vs-grant race (a release firing between the race settling and the FIFO lookup) falls through to run the task on the granted slot instead of abandoning it — an abandoned grant strands every later waiter.
- **Kill switch**: `CLAUDISH_FAILOVER_STEP_SKIP=0` (read per request) restores the pre-#431 behavior everywhere — no skip-advance, no busy marking. Route pins K1-K11 (+ K25/K26 for the #575 media class) + five mutations (skip-advance block / swap-threading exclusion / the clamp / the busy bound / the switch gate — each exactly its pins red): `proxy-server-step-skip-route.test.ts`; limiter pins (timeout, no slot leak, no-budget unchanged, `0` = off): `concurrency-limiter.test.ts`. The header is diagnostic on the surface paths (same doctrine as `x-claudish-failover-notice`, #229) — harmless to a client that ignores it, greppable for one that looks.
- **A provider content-moderation refusal skips a non-last step for THAT request only (#1828).** Measured on the hub 2026-12-20: a non-last sonnet step (`qwen-token-plan@deepseek-v4.1-flash-1214`) answered HTTP 400 with a body that is an SSE error frame, not JSON — `event:error` / `data:{"request_id":"<uuid>","code":"DataInspectionFailed","message":"Input text data may contain inappropriate content."}` — and the discriminator is the payload's top-level `code`. The frame failed `JSON.parse`, was wrapped as a generic `api_error`, and the loop read it as a non-quota DEATH of a healthy step: `[Failover] STEP-ADVANCE … HTTP 400 (non-quota) from step N`, a 10-min mark that climbs the backoff rungs across retries — the step benched for the whole fleet after a few episodes, for one conversation's wording. `classifyContentRefusal` (`handlers/shared/content-refusal.ts`) reads **structured identity first** — the provider's code token from a JSON body (`error.code`, `error.type`, top-level `code`/`type`; strings only, a numeric `code` is vLLM's status echo), from the single SSE error frame a non-JSON body may be (`unwrapSseErrorFrame`), or from that frame re-wrapped inside an error envelope's `message`; **only where no structure carries a token**, the exact literal `"code":"DataInspectionFailed"` the text still holds (plain or JSON-escaped); **never the message** — a body whose structure names another code is trusted over any wording it also carries, and a sentence alone matches nothing (#739 b). The gate is closed on purpose: status **400** (the measured one) and a code read on a real body (`CONTENT_REFUSAL_CODES`, one entry today); a 401/402/403/404, a 429 (1302, 1308, quota wall) or a 5xx never matches whatever the body says, and a #65 `invalid_prompt` keeps its own road (a bounded identical-body retry — moderation is deterministic for the same text, a retry buys nothing). `ComposedHandler` intercepts the refusal before the #155 policy branch and answers a **labeled 200 turn** — `[Upstream content refusal — <code>]`, `end_turn`, `message_stop`, the code alone — carrying `x-claudish-step-skip: content; code=<code>`, and one countable marker, `[ContentRefusal] model=… provider=… code=… source=json|sse|literal — labeled turn, no retry (#1828)` (forceConsole). **The old instrument goes silent with it** (review R2): the intercept returns before both `appendUpstreamError` sites, so counting `DataInspectionFailed` in `upstream-errors.log` — the instrument issue #1828 itself used — reads 0 after deployment; `[ContentRefusal]` is the countable marker now. `handleWithCascade` then acts **only for a non-last step**: `[Failover] SKIP <role>[<i>] reason=content code=<code> (<target>) — advancing to next step, no failure mark`, the successor serves, and **no fleet state is written** — no `markStepFailed`, no bucket wall, no arm. The **dwell pin is the exception on #431's rule**: the refusal says something about the REQUEST's text, not about the step and not about the session, so the pin is neither yielded nor moved nor renewed (`[Failover] DWELL <role> session …<id> kept on step N — content refusal for this request only (#1828)`), and no pin is written for a session that had none — its next request lands on the refused step again (one cheap 400 at most) instead of riding a — possibly PAYG — successor for a dwell it never earned. **Last step, nominal and every non-cascade path** return the labeled turn before any `response.ok` consumer: it is not a serve (a booked nominal success voids the refusal run, a booked step success clears a backoff), it is never retried, and it arms nothing. The cost of the design, stated: a conversation whose history keeps tripping the moderation pays one extra round-trip per request on that step — bounded, and never a bench. **Kill switch**: `CLAUDISH_FAILOVER_CONTENT_SKIP=0` (read per request, compose carries the name) restores the pre-#1828 behavior — the generic error path owns the frame again: a non-last step is marked non-quota and advanced past, the last step and the nominal answer the bare 400. It is **independent of `CLAUDISH_FAILOVER_STEP_SKIP`**: each switch is complete for its own class, so a content skip still advances with #431 switched off. Measured limit: on `stream:true` outside the cascade advance, the route's later response rebuilds drop the diagnostic header (its one consumer, the loop, has read it by then). Pins: `handlers/shared/content-refusal.test.ts` (the classifier's boundary — fixtures rebuilt from the code token and the provider's sentence, never a prompt), `step-skip.test.ts` (the reader), `fork/failover.test.ts` (`#1828` describe — the pin), `proxy-server-content-skip-route.test.ts` (C1–C11); one mutant per guard, each with the pins that kill it — the route file's header lists them. Not activated on the hub by this change (a drained recreate, and the fleet freeze of 17/12 stands).
- **A walk that skipped a step on the prompt's IMAGE COUNT touches no dwell pin (#1998; the #575 case of the #431 yield).** Measured on the hub 25/12: haiku session `076cdcb7` (log id `…75c8f33b`), pinned at step 0 (`vllm-myia@swift-1.5-27b`, cap 0), sent ONE request carrying an image at 01:30:16Z; the `media` skip's #431 yield deleted the pin and the walk re-pinned the session at step 2 (`gpt-6-luna`) exactly as a context skip does — and, a skip writing no failure mark, that pin had no exit: #619's recovery stamp predates `pinnedAt`, so the sliding renewal held 968 requests on the paid step over 9 h 48, until #276 ended it at 11:18Z on an unrelated non-quota death of the pinned step. The image count is a property of the REQUEST: `handleWithCascade` collects the `media` skip indexes of the walk (`mediaSkips`, a subset of `skippedSteps`, cleared with them at the #681 ROLE-JUMP, threaded into BOTH resolutions of an attempt — the loop's and the one `getHandlerForRequest`'s swap does). A resolution with a non-empty `mediaSkips` **touches no pin**: a live pin on a media-skipped step is kept exactly as it was (not deleted, not moved, not renewed — the #1828 reading; keeping it is what leaves a WALL-written pin its protection, so the session's next image-free request does not go and probe the walled step), and none is written where the walk landed — a pin at the successor is too deep for the session's image-free requests. Whatever ELSE the walk skipped: a later step's `busy` or `context` refusal does not make the media-refused step unservable for the image-free requests. Marker, once per REQUEST: `[Failover] DWELL <role> session …<id> media skip wrote no pin — step(s) <i,…> refused this request's images[; pin kept on step N] (#1998)`. A `context` skip is untouched (#431: yield and re-pin at the successor); a `busy` one has its own rule since #2080, next bullet. Stated cost: an image-carrying request pays one refused round-trip on the skipped step (the engine counts images before any token arithmetic; no learned media cap exists — a possible follow-up). Pins: `fork/failover.test.ts` `#1998` describe (the seam: unpinned session, pin kept on the skipped step, mixed walk with a later context refusal, wall-written pin kept, a pin the walk's own context yield deleted stays deleted, the non-media control, the per-request marker), `proxy-server-step-skip-route.test.ts` K27 (the measured sequence: one image request → the successor serves it, the same session's image-free requests are served by step 0 again inside the dwell — one pin throughout), K28 (repeated image requests: one refusal each, the pin never moves to the successor), K29 (the busy class, rewritten by #2080), K30 (the #681 jump clears the origin role's indexes); mutations k1–k7 in the route file's header (k3 drops `mediaSkips.add` and restores today's behaviour line for line; k5 widens the guard to every skip class and turns K1 red).
- **A busy step is left for a short hold, not for a dwell (#2080).** No free slot during the two seconds the attempt waited is a property of the MOMENT. Until #2080 the walk pinned the session at the successor; a skip writes no failure mark, so #619 never found a recovery to bring it back, and the sliding renewal kept it there for as long as it was active. Measured on the hub, 27/12 21Z to 28/12 21Z, on the five machines whose first haiku step is the local engine: 2 272 of the 2 346 requests served elsewhere left while that engine had 7 requests or fewer in flight, for a cap of 10; one busy moment kept a session away 15 to 112 minutes. Now the loop calls `holdBusyStep(role, session, step)` at the skip site, and for `CLAUDISH_FAILOVER_BUSY_HOLD_MS` (default 120 000, read at startup, `0` = the old pin) `resolveFailoverTargetForSession` adds that step to the session's skips. The hold counts from the skip and is **never renewed**; it writes **no pin** at the successor and keeps, untouched, a pin that sat on the busy step (the #1998 reading). It exists so that a saturated engine does not switch a conversation's provider at every request. **A hold never costs a refusal**: when every later step is skipped or benched by its own mark, it is ignored and the busy step is tried again. It covers the three sources of a `busy` skip alike: the local concurrency cap, an upstream concurrency refusal (`code=1302`) and the #654 token budget. Marker, once per skip: `[Failover] DWELL <role> session …<id> busy hold — step <i> (<label>) left for 120s, no pin at the successor (#2080)`. Pins: `fork/failover.test.ts` `#2080` describe, `proxy-server-step-skip-route.test.ts` K29. Mutations: b1 drops the no-write return, b2 drops the servability check, b3 drops the call at the skip site.

## Unroutable cascade step skips forward — host-local routability (#769)

- **A step this HOST cannot route is an impasse, not a failure — it skips forward, like #431.** `getHandlerForRequest` throws a `RoutingError` at handler CONSTRUCTION (guard 6b) when an explicit `provider@model` has no resolvable credential: no upstream call is paid, no body exists, so no classifier runs and nothing advances — before #769 the walk stopped on that dead step and the client got a terminal routing 400 for a cascade that still had servable steps. The skip writes **no fleet state**: no `markStepFailed`, no bucket wall, no arm, no pin (the step is healthy; the host simply cannot call it), the step index joins the same request-scoped `skippedSteps` set the #431 family uses, and the countable marker is `[Failover] SKIP <role>[<i>] reason=unroutable <concrete> — advancing to next step, no failure mark (#769)` (forceConsole). A delegation path may hold another routable concrete: `walkDelegatedTarget()` is tried first (#609 semantics) — and the catch records the dead concrete in the request's `triedConcretes` BEFORE that call (review R1, 31/10): an unroutable concrete was never *paid*, so without the entry the #609 exclusion set did not know it and the walk re-offered the same dead nominal until `delegationCandidateBound` was hit, never reaching the delegation's own routable steps (measured: two `trying <dead> (… nominal)` lines, then SKIP, target step never called — pin U3, red when the `add` is dropped).
- **The LAST step cannot skip: it refuses in the labelled overload form.** `529` + `overloaded_error` + `x-claudish-step-skip: unroutable; <concrete>`, never a routing 400 — the gap is host-local, and a bare routing 400 would read to the client as its own mistake (same wire shape as the budget-synth 529). `unroutable` is a `StepSkipReason`: it is produced **only** on this loop's own refusal — no upstream ever carries it, so no response-shape skip can fire on it.
- **The discriminator is WHO named the target.** `stepIndex >= 0` (the cascade named it) → skip; `stepIndex === -1` (the CLIENT named it: an explicit `provider@model` on the request) → the throw stands, terminal 400 with the env-var hint, unchanged (`proxy-server-routing-error.test.ts`, the #331 contract).
- **The two ingresses tolerate the ENTRY resolution's throw.** `/v1/messages` and the OpenAI-compatible ingress resolve a handler BEFORE `handleWithCascade` (to label the log, strip the billing header, and write the #412 dwell pin), and that resolution swaps to the armed cascade's CURRENT step — so a pre-armed cascade whose current step is unroutable threw there, outside the loop. On a `RoutingError` with a cascade role the entry now logs `[Failover] entry-resolution UNROUTABLE <role> (<model>)` and proceeds with no handler: the loop re-resolves per attempt and skips forward. **That entry marker is per-REQUEST, not per-episode** — it fires on every request while an armed cascade's current step stays unroutable, so a count of it reads volume (how many requests paid the detour), not how many routing gaps occurred. A client-named spec has no role and still throws.
- **The overload walk advances ONE hop, exactly like a budget refusal.** The #299-B walk's catch used to swallow the throw as a classless failure (the original 529 surfaced, pin W14) — it now returns `{ served: null, unroutable: true }`, the caller resolves the next servable step after `walk.stepIndex` and attempts it once; a second unroutable target surfaces the ORIGINAL overload.
- **Routability is HOST-LOCAL, and value-parity of a cascade string does not imply parity of routability.** The same `kimi@…>s1-ep@…` string is routable on a seat holding the provider credential (env, `config.json` `apiKeys`, or a configured custom endpoint by name) and unroutable on a sidecar without it; a `role:` step is routable only if its delegation resolves to a target this host can call, and the `!own` step class is routable only on the machine that owns the endpoint (the suffix is stripped at parse — the handler sees the stripped target). A cascade that "works on the hub" can therefore be one step shorter elsewhere: the skip markers are the only signal, and they are counted per request, not per machine. Route pins: W14 (rewritten — the walk now advances instead of surfacing the 529), W14b (both targets unroutable → the original 529, never a 400), U1 (armed cascade, first step unroutable → next step serves), U2 (last step unroutable → labelled 529 refusal, header + env-var hint in the message) in `proxy-server-overload-walk-route.test.ts`.

## A context-skip on a non-sonnet cascade jumps into the SONNET cascade (#681)

- **The jump, and why local advance was the wrong default.** #431's local advance walks a context-skipped request toward the NEXT rung of its own role — but a size class that overflowed one rung trends wider than the remaining ones, and the walk's terminus is the role's PAYG step, which will be PAID to refuse the same size (or serve it at PAYG prices when a subscription lane could have taken it). User arbitration 25/10: the oversized request should be **re-routed to the sonnet ROLE** — "deepseek uniquement si Sonnet est à sa dernière étape de cascade". On a `reason=context` skip fired while walking a **non-sonnet** role, the loop therefore jumps the whole request into the sonnet cascade: `role`, `rule`, `bucket` (re-derived via `concreteStepBucketOf` on sonnet's mapped nominal — #367 class: classify the already-concrete nominal, never the request-side mapping) and `maxAttempts` (`sonnetRule.steps.length + 1`) are reassigned, `attempt = -1` restarts the bounded loop for the sonnet phase, and `skippedSteps.clear()` — the origin role's indexes must not filter sonnet's steps (haiku[0] ≠ sonnet[0]). `triedConcretes` is **kept**: a concrete that already refused this request will refuse it again. The handler construction is threaded a `roleOverride` (`getHandlerForRequest`'s new trailing param) so BOTH resolutions of every post-jump attempt — the nominal mapping (`resolveNominalTarget(roleOverride ?? requestedModel)`) and the role keyword — derive the TARGET role; the swap and the loop read cannot drift back to the client's original role (the dual-resolution invariant #218/#693). An **unarmed** sonnet resolves to its mapped **nominal** (the subscription — exactly the routing intent), an **armed** one walks from its first servable step via `resolveFailoverTarget`; the dwell pin writes/reads in the sonnet resolution, so the re-pin lands naturally on whatever sonnet rung serves. Marker: `[Failover] SKIP <role>[<i>] reason=context → ROLE-JUMP sonnet[0..] (#681) (<refused concrete>) — entering the sonnet cascade at its first servable step; deepseek stays its last rung` (forceConsole, countable). Route pins J1 (armed both: haiku[0] context-refuses → sonnet[0] serves, `ds` NEVER called), J2 (unarmed sonnet: the jump serves the sonnet NOMINAL), J3 (single jump: a context-refusing sonnet step ADVANCES inside sonnet — `role !== "sonnet"` makes a second jump structurally impossible, no ping-pong) in `proxy-server-role-failover-route.test.ts`; mutation proof: the jump predicate disabled ⇒ J1/J2/J3 red, the file's 15 pre-existing pins green.
- **Preconditions and what deliberately does NOT jump.** The jump requires a sonnet rule with ≥1 step AND a mapped nominal (`modelMap.sonnet`) — without the mapping, an unarmed post-jump attempt would target the literal "sonnet" and die at routing (a RoutingError on attempt 0 of the sonnet phase, worse than the local advance it replaced); missing either, today's #431 local advance stands. The predicate lives in ONE helper, `sonnetJumpTarget()` (proxy-server.ts), shared by the loop's jump and the #565 admission census so the two sites cannot drift (#939). It fires only inside the existing #431 guard (a non-last step, `attempt + 1 < maxAttempts`, kill switch `CLAUDISH_FAILOVER_STEP_SKIP=0` read per request — the switch kills the whole skip family, the jump included). `busy`, `media` and `unroutable` skips never jump (a saturated or image-capped step says nothing about the role's size class; #769 is host-local) — they keep the local advance. A sonnet-walking request never jumps (predicate `role !== "sonnet"`: single jump per request by construction, and the sonnet cascade's own deepseek rung stays its terminus). The #565 admission census consults the CLIENT's role path, plus — since #939 — the SONNET path whenever `sonnetJumpTarget()` says the jump could fire for this request (an all-declared origin path whose every window is smaller than the request would otherwise refuse with the #565 numbers while a declared sonnet window fits one jump away); only candidates are added, never removed, and fall-open stays global (an undeclared sonnet candidate stands the census down, exactly as on the origin path). With no jump target, the census is exactly #565's conservative refusal.
- **What the loop re-reads after the jump.** Every per-attempt read that keyed on the origin role re-keys on sonnet: the arm test (`isFailoverActive("sonnet", sonnetBucket)` — the bucket walls and success resets of the sonnet phase land on sonnet's own records, never the origin role's), `onNominalSuccess`/`resetStepSuccess` bookkeeping, the `revisits` cap (bounded by the CURRENT rule's steps), the #299-B walk's `resolveTransientStep`/`resolveDelegationOwner` (captured as a `walkRole` const at walk time — `let`-narrowing does not survive the closure boundary). One read deliberately does NOT re-key: `recordServedStepForNotices` stays keyed on the **client's** role and carries a `via` marker — the reader (`servedStepForNotices`) filters `rec.role !== role`, so a sonnet-keyed record would read as absent and the banner would fall back to the general resolver naming the ORIGIN role's refusing rung (#932 review); with `via`, the builder names the sonnet step — or, for a jump-served nominal (stepIndex < 0), "the \`sonnet\` nominal (context re-route #681)" — which is what actually served.



**`CLAUDISH_FAILOVER_STEP_EXCLUDE=<stepTarget>:<machine>[ <machine>…][,…]` subtracts a cascade step for ONE machine's requests while the cascade stays ONE global list per role.** Driver (hub 2026-10-25, user mandate): the haiku cascade's step 0 is the local engine (`vllm-myia@swift-1.5-27b!own`, ~3-4 concurrent 190k-prompt slots), and ai-01's condensation threshold (330k) makes its haiku prompts structurally oversized for it — yet when the MiniMax nominal walls, AUTO arms the role for EVERYONE and ai-01's walk starts at the engine it must never draw on (measured evening window: 94% of ai-01's haiku landed on swift). The mandate shape — ai-01: `Minimax > role:sonnet`; small machines: swift pinned via the existing `role@machine` arms — needs per-machine walk order, which neither `role@machine` (same list for everyone) nor client settings (a settings-pinned `swift-1.5-27b` carries NO role at the hub: no `ROLE_MODELS` alias, no cascade, no bascule to `role:sonnet` when the engine saturates) can express. Syntax decisions that are load-bearing: **comma separates ENTRIES, spaces separate machines within one entry** (a comma inside the machine list would be eaten by the entry split — the natural copy-paste from `ACTIVE`'s comma list); the **split is at the LAST colon** (`role:sonnet:myia-ai-01` must parse — a first-colon split reads target `role`, machine `sonnet:myia-ai-01`, and the delegation steps could never be excluded); matching is on the **class-stripped step target, lowercased both sides** (`vllm-myia@swift-1.5-27b` even though the cascade says `…!own`), and a role step is indexed under BOTH its resolved keyword (`sonnet`) and its env form (`role:sonnet`) so an operator can write either. Semantics: the exclusion applies to **every walk of the role for that machine's requests** — the armed resolution (`resolveFailoverTarget`), the session-dwell variant (`resolveFailoverTargetForSession`), and the #299-B overload walk (`resolveTransientStep`) — with the exact treatment of a #431 skip (**no mark, no wall, no arm — the step does not exist for this machine**), and indexes stay in the GLOBAL list's space (exclusion never renumbers), so every index-keyed record (dwell pins, `stepFailures`, `stepRecoveredAt`) keeps one meaning. The **dwell pin yields** on a step newly excluded for the machine (same yield as #431's, its own log line — `pinned to step N … yielded — step N excluded for this machine`), and a **#619 recovery yield never lands on an excluded step** (the exclusion rides the same effective skip set `recoveredStepForPin` reads). The **last-step fallback refuses an excluded last step** ("PAYG always serves" is a bet about capacity, not about config — the raw refusal surfaces, same ruling as a #261 closure). Guards at load (`initFailover`, after the rules exist): a target matching NO cascade step is ignored with a log listing the declared steps (a typo silently no-ops otherwise); a malformed entry is ignored with the wanted syntax; and an exclusion set covering **every step of a role for one machine is dropped outright** ("machine-stranding refused") — the walk could only strand the request. Startup banners: one `[Failover] STEP-EXCLUDE <role>[<i>] '<target>' for <machines>` line per matched entry, and the armed banner resolves a `role@machine` arm WITH its machine so it shows the walk that machine actually takes. Threading: `getHandlerForRequest` gains a trailing `machine` param (the routes pass `x-claudish-machine`; the cascade loop passes its `machineHeader`; the #412 recursion preserves it; the #299-B forceTarget seam does not need it — 2a is bypassed there), and the machine-blind callers (canary, notices, `describeResolved` for role-wide arms) keep the global walk by construction. Compose carries the name (#310; startup read — a flip needs a recreate). Unit pins (walk / case-insensitivity / unknown target / malformed / all-steps refusal / last-step fallback / pin yield): `failover.test.ts` §#693; route pins X1-X3 (served-by proof through the REAL /v1/messages + count_tokens, dwell pin at the machine's own step) with mutation proof (drop `machine` at the 2a resolution ⇒ X1/X3 red): `proxy-server-step-exclude-route.test.ts`.

## Failover targets on sidecars; armed state by value

- **A failover target must resolve on the machine that calls the models.** Pointing a sidecar at a custom endpoint defined only in the hub's `config.json` configures a fallback that fails exactly when it is needed. The hub is the normal home — but **"only in AUTONOMOUS mode" is not the same as "rarely"**. ⚠ **The ai-01 sidecar is NOT armed — and a count that says otherwise is counting names.** `docker inspect` shows **23 `CLAUDISH_FAILOVER_*` present and 0 non-empty** (re-measured 2026-09-19). Compose injects all 23 with a `${VAR:-}` default, so **they exist whether or not anything is armed**: `grep -c '^CLAUDISH_FAILOVER_'` on a container's env returns 23 on every machine and can never answer the question. A 2026-09-18 edit here claimed "it is armed now — 23 in the live container" on exactly that miscount; it is **withdrawn**. What refuted it is `install-sidecar.ps1 -RebuildEnvFromContainer` (#141), whose `Get-ArmedCascadeCount` requires `=.+` and reported **0 armed recovered** from the same container. **Count armed state by value — `grep -cE '^CLAUDISH_FAILOVER_[A-Z0-9_]+=.+'` — never by name.** Measured on the ai-01 sidecar over the 5 days to 2026-08-25: **124 requests served locally, 70 completed, 54 failed — every one of them the same `HTTP 429 [GLM Coding]`**, ~62s each walking the full retry ladder against a plan wall with nowhere to fall to. ⚠ That window is the **worst** one, not the norm, and it must not be quoted as a current loss rate: ai-01 re-counted by file on 2026-09-02 (623 req / 539 resp = 84 unanswered at most, which refuted its own finer-grained 132) and found the deficit concentrated on 20-25/08 — **28-30/08 and 02/09 show a deficit of zero, and the sidecar logged no 429 or 402 at all in the preceding 12h**. The benefit of arming is real but episodic, contingent on a wall being up at that moment. AUTONOMOUS is rare *and* it is exactly when the hub cannot help, so an unconfigured cascade there costs whole agent turns — one of the captures is four consecutive `msgs=2` startup attempts over four minutes, an agent that never booted. **Arm the cascade on sidecars too.** Note that arming is not enough on its own: `roleFromModelName()` matches only `opus|sonnet|haiku|fable`, so a client naming a bare provider id (`glm-5.2`) resolves to `null` and the cascade stays blind — either set `CLAUDISH_FAILOVER_ROLE_MODELS`, or have clients name roles neutrally.

**A second measurement of the same failure mode — po-2028, 2026-10-29 evening — and it has the same shape.** While the hub rebooted (announced, instrumented reboot #207), the po-2028 sidecar went AUTONOMOUS **four times in 18 minutes**: 21:22:17→21:25:04Z (167 s), 21:27:37→21:28:44Z (67 s), 21:30:47→21:31:54Z (67 s), 21:37:37→21:39:55Z (138 s) — **439 s in total**, the hub flapping back up and down while Docker finished booting. po-2023 measured **the same four flaps from its own seat** (21:22:19, 21:27:35, 21:30:42, 21:37:39): two instruments, one event. In that window the seat served **77 requests locally** — **51 refused, every one of them the same wall** (`gc@glm-5.3` answering `HTTP 429 {"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-10-30 08:00:15"}}`) — and **26 answered** (the other role, on a PAYG step). An un-armed role therefore does not degrade, it **closes**: 100 % of that role's requests fail, and because there is no next step to walk, the refusal reaches the client as a plain `429` (`Rate limit reached for requests`) — the same client-visible signature an un-armed hub would produce, from the opposite cause. Two honest caveats: (1) the **same-account coupling is NOT established** — the local nominal rides `gc@glm-5.3` (the coding plan) while the hub's step 0 rides `mistral@zai-glm-5-3`, so the two 5-hour windows are not proven to be one account; the discriminator is the reset instant (local `2026-10-30 08:00:15`, hub-side still to be read); (2) the wall was already up when the hub went down, so the episode shows the two failures **coinciding**, not one causing the other. What it does show is the *shape* of the risk: a role with one un-armed step has no failure mode other than total loss of that role for the duration of the outage. (po-2028's seat stays **un-armed by deliberate decision** — user arbitration 2026-10-29, re-examination open — so this paragraph records a measurement, not an applied change.)


---

# Migrated verbatim from the repo-level `CLAUDE.md` (#445 A1, 2026-10-12)

## Budget Failover (v7.2+)

Substitutes the *model itself* for a whole **role** (`opus`/`sonnet`/`haiku`/`fable`) when that role's metered plan is exhausted — a subscription concern, distinct from `FallbackHandler`, which swaps *providers* for the same model (a transport concern). They compose. Every substitution is **announced**, because silent degradation leaves the agent assuming capabilities it lost (or missing ones it gained).

**Three notice moments, two channels**, centralized in `applyFailoverNotices` so `ComposedHandler` *and* `NativeHandler` are covered: at **condensation** (appended to the `/compact` message — the one moment context is rebuilt anyway — naming the currently-resolved step and its depth); at the **moment of failover** (prepended as stream content block 0, every real block's `index` shifted `+1`, re-fired when the resolved step changes mid-session); and on **recovery** (symmetric, so the model recalibrates after the nominal returns). None of the three may throw — a missing notice beats a broken stream, and a thrown error would turn a working condensation into a failed one.

> ⚠ **Notices state facts, never instructions — doctrine 2026-08-23.** The recovery notice originally told the agent to "resume your normal capability and **risk appetite**" and to "clean up any over-conservative decisions made under the substitute". Arriving unexplained in content block 0, that was indistinguishable from a prompt injection: it was reported as one on 2026-08-23 by a fleet agent whose security reflex fired correctly, before being traced back to our own code. Rewritten factual in #126 ("Capability note: …", plus a "Remaining fallbacks: …" depth enumeration after the step being served). Standing rule for any new notice: which role, which model, which direction — state capability or scope, never risk posture, and never ask an agent to undo decisions it already made.

**A role's failover is an ordered list of steps, not a single target.** `CLAUDISH_FAILOVER_<ROLE>` is `>`-separated: step 0 serves when the nominal walls, step 1 when step 0 *also* walls, and so on; the last step is typically PAYG, which has no weekly wall. Opus→GLM is not a special route — it is Opus→Qwen with Qwen also dead, falling through to Qwen's own successor. GLM is a **rolling ~5h window** (it dies *and* restarts every 5h, unlike Qwen's consumable weekly pool), so PAYG naturally fills GLM's holes with no extra routing.

**A wall is keyed by provider BUCKET, never by role (#275).** The arm used to exile every request of a role on any member's refusal; since #275 a qualifying refusal while serving the nominal walls `bucket(nominal)`, and only requests whose own resolved nominal sits in a walled bucket divert to *their* role's cascade. Contagion is provider-scoped and nothing else: the OpenAI Pro plan exhausting walls `openai-codex` (Sol AND astra divert, across roles); the GLM Coding 5h window walls `glm-coding`; a sonnet-role Sol wall never touches a sonnet request served by a healthy GLM nominal. The request-side derivation is `classifyNominalBucket` (`fork/failover.ts`) — it mirrors step 2c's guard exactly: explicit targets bucket on their CANONICAL provider name (`parseModelSpec` resolves shortcuts, so `gc@glm-5.3` and bare `glm-5.3` — whose `route()` primary is `glm-coding` — converge on one bucket); a bare `claude-*` (or any unmapped bare name, absent a user routing override) NEVER consults `route()` — under a hub with no Anthropic key the chain's answer would be `openrouter`, mis-bucketing the native lane — and takes a **per-model** native bucket (`anthropic-native/<model>`): the native meter is the *client's* credential, so a native sonnet 429 must never exile native opus. Config-arms (`CLAUDISH_FAILOVER_ACTIVE`) still divert the whole role regardless of bucket, and `armFailover(role, reason)` without a bucket keeps the legacy role-wide `*` wall.

**A cascade step can delegate to another ROLE — `role:<r>` (#274).** It resolves to the target role's NOMINAL when that bucket is healthy, else to the target's currently-resolved step (shared walk state) — e.g. `CLAUDISH_FAILOVER_OPUS=cx@gpt-6-sol>role:sonnet`. Invariants: a role's own nominal NEVER appears in its cascade; the delegation graph is proven **acyclic at load** (a cycle is refused with a loud log, never a runtime loop); dwell pins and notices name the CONCRETE resolved step, never the role reference, and a pinned delegation step HOLDS while the delegation resolves (a `wasNominal` yield that un-pinned whole sessions was removed in review 01/10 — do not reintroduce it); bookkeeping runs on both levels exactly once, the owner's coordinate DERIVED from the resolution (`resolveDelegationOwner`), never from a reverse target→step lookup, which finds the delegating step. Nominal resolver unset (tests) ⇒ a role-step falls to the target's own cascade, or is skipped — never a placeholder. **#331: a `role:` step's per-step backoff binds only the CONCRETE it was recorded against** (`StepFailure.concrete`, threaded from `delegation.concrete` at every mark) — the TTL freezes the step only while the delegation keeps resolving to that same concrete, at BOTH walks (armed `resolveSkippingFailed` AND the one-shot overload walk `resolveTransientStep`), the dwell pin's servable test and the last-step fallback (where a frozen-on-current-concrete role-step surfaces the refusal instead of re-paying it — the anti-408 half; measured: `haiku[1]`=`role:sonnet` at 408 walls/24 h TTL while sonnet served). The #263 revisit guard is keyed by the concrete PAID (`triedConcretes`), not the step index — a delegation that advanced mid-request serves a different concrete, not a re-payment. A record without a concrete binds (conservative); a #261 closure binds regardless. Pins T1-T6 + routes R1/W17/V1: same files. Record: `docs/reference/budget-failover.md` §Role delegation.

Env, read at proxy startup (canonical annotated template: `.env.sidecar.example`): `CLAUDISH_FAILOVER_<ROLE>` (the `>`-separated cascade), `..._LABEL`, `..._DIRECTION` (`degraded` default · `improved` · `lateral`), `..._NOTE`, `..._RESET` (operator-declared wall-lift per step, ISO 8601), `CLAUDISH_FAILOVER_ROLE_MODELS` (aliases so clients naming the nominal model directly still get cascade protection), `CLAUDISH_FAILOVER_ACTIVE`, `CLAUDISH_FAILOVER_AUTO`, and the #91 grace-before-arming knobs `CLAUDISH_FAILOVER_ARM_AFTER` (consecutive qualifying nominal refusals before arming; 1 restores arm-on-first-refusal) · `CLAUDISH_FAILOVER_ARM_GRACE_MS` (wait-and-retry the nominal once in-request) · `CLAUDISH_FAILOVER_ARM_RETRY_AFTER_CEILING_MS` (a 429 naming a retry-after below this is a burst and never arms — a wall speaks in hours) · `CLAUDISH_FAILOVER_SESSION_DWELL_MS` (minimum time a session keeps its resolved step; see the dwell bullet below) · `CLAUDISH_FAILOVER_RECOVERY_GRACE_MS` (how long a verified nominal recovery must hold before dwell pins yield back to it; see the dwell bullet below). All `>`-separated fields are position-preserving against the step list. ⚠ **In a compose-deployed container the environment is fixed at create time: a name absent from `docker-compose.yml`'s `environment:` list NEVER reaches the process** — the env file only interpolates names that list carries. #304 measured exactly this failure: the five #91/#293 knobs above plus `CLAUDISH_NATIVE_MODEL_PIN` shipped documented (`.env.sidecar.example`) but unreachable in every compose deployment. `packages/cli/src/test-support/compose-env-coverage.test.ts` now cross-checks code↔compose in both directions (every name the code reads must be injected; every failover entry must be read) with positive controls. Consequence for "re-read per request" flags (`*_THINKING`, per-request kill switches): they mean no proxy restart — but in a container a NEW value still enters the environment only at the next **recreate**. These failover knobs are startup reads (`initFailover`) anyway.

- **With nothing set every code path is inert.** Configuring a target does **not** activate it — arming is separate and deliberate.
- **Unset `_DIRECTION` means degraded** — never flatter the substitute.
- **`isQuotaExhaustion` is deliberately narrower than `FallbackHandler.isRetryableError`**: 402 arms on status alone; 429 arms *only* when the body names a quota/credit/balance/weekly/plan wall — a per-minute burst must not burn the weekly switch. **401 and 404 never arm**: those are wiring mistakes, and swapping the model would hide a bad key or bad model id behind a plausible-looking answer.
- **`resolveFailoverTarget(role)` is the single resolution path** — used by both the swap in `getHandlerForRequest` and the `handleWithCascade` loop. The loop never passes an override target in; it mutates failover state and the next iteration re-reads. No double resolution.
- **`handleWithCascade` is bounded, never `while(true)`**: nominal → step 0 → step 1 → …, capped at `steps.length + 1` attempts. The **c-reuse invariant** is load-bearing — a handler must not mutate the Hono `Context` before returning a non-ok `Response`, or re-calling `handler.handle()` across iterations breaks.
- **Per-step backoff `[10m, 30m, 1h, 4h, 24h]`, and a known reset time overrides it** (`..._RESET`, or a date parsed from the body — Qwen names its reset, MiniMax counts down). ⚠ **A `..._RESET` in the future is a CLOSURE (#261)**: it closes a HEALTHY step outright (never selected, never the last-step fallback, a dwell pin on it yields), and `initFailover` logs one `[Failover] CLOSED <role>[<i>] … until <date>` per closed step — so before any deploy, read the `_RESET` values **by value** and list every future date with the step it will close. A step that HAS failed follows its failure record's date (body-parsed wins). `stepFailures` survives the bucket-wall TTL cycle (else a weekly-walled step is re-probed every 10 min) and is cleared only when the nominal recovers AND no wall remains anywhere (#275 probe-storm guard). Record: `docs/reference/budget-failover.md` §Per-step backoff.
- **The bucket-wall TTL itself grows while the wall holds (10 m → 20 m → 40 m, capped), per bucket** — a flat 10-minute disarm/re-arm oscillated for the whole duration of a wall: ~6 provider switches per hour, each flipping the serving model twice with a cold prompt-cache at both ends (measured on the hub: 107 arms ≈ 214 model transitions per 24 h, #91). Each TTL expiry that re-arms escalates the next arm's TTL; any nominal success on that bucket resets it (fresh episode); a re-arm more than 40 min after the last disarm starts back at base. `[Failover] ARMED bucket <bucket> (<role> nominal) …` / `… (ttl Nmin, escalated)` and `DISARMED bucket <bucket> → probing nominals … next arm TTL grows to Nmin` keep the hub log countable (#91 point 3).
- **A session keeps its resolved step for a minimum dwell** (`CLAUDISH_FAILOVER_SESSION_DWELL_MS`, default 10 min, `0` = off; sliding — every request renews it). `resolveFailoverTargetForSession` pins the session: the pin **holds** through role-level churn (disarm → probe → re-arm moves traffic only *between* conversations) and **yields** when the pinned step itself TTL-fails. Nominal is never pinned. The pin also **yields on VERIFIED nominal recovery**: the FIRST nominal success since the last arm, stamped only while no wall is live, held `CLAUDISH_FAILOVER_RECOVERY_GRACE_MS` (default 2 min), keyed role|bucket so a sibling bucket's recovery never un-pins (stamping every success holds pins forever; stamping under a live wall mass-un-pins at its expiry — both caught by coordinator probes, 01/10). Marker: `[Failover] DWELL <role> session …<id> yielded — nominal recovered Ns ago`. Record: `docs/reference/budget-failover.md` §Session dwell.
- **A NON-quota death of the pinned step forfeits the dwell instead of re-pinning the successor (#276).** `markStepFailed(..., { nonQuota: true })` — set only at the step-advance site — makes the pin yield with **no re-pin**, under a one-dwell-window tombstone that also covers the sibling resolution of the same cascade attempt (the loop resolves twice per attempt; without the tombstone the second resolution re-pins in-request). Without it, a content-filter 400 on step 2 re-pinned a session at the PAYG tail for hours while the nominal sat healthy (hub, 2026-09-28). A resolution landing on the nominal clears the tombstone. Marker: `… died non-quota; dwell forfeited, re-resolving unpinned`. Pins: `proxy-server-nonquota-unpin-route.test.ts`, `failover.test.ts` (#276). Record: `docs/reference/budget-failover.md` §Non-quota death forfeits the dwell.
- **A nominal's transient OVERLOAD walks the cascade once, writing no failure state (#299-B).** `isOverloadWalkClass` (529; a 429/503 the patient backoff already exhausted into a 529; `400 connection_error`) — deliberately NOT folded into `isTransientOverload`, which gates the ~5-min patient backoff — makes `handleWithCascade` try the FIRST SERVABLE step once, picked read-only by `resolveTransientStep` (skips TTL-failed steps, walled buckets and unresolvable role-steps; none ⇒ surface the original). Through `forceTarget`: **no arm, no bucket wall, no dwell pin** — one exception (#1124): a walk step dying QUOTA-class marks that step only (`WALK-MARK`, on the walked role's own list — a `role:<r>` rung marks the delegating step, never the target's cascade; kill switch `CLAUDISH_FAILOVER_WALK_MARK=0`). Success bookkeeping is still mirrored. A served walk is announced (#1515) — the record carries `{ walk: { triggerStatus } }`, the walk's own fact-only text (`buildWalkNoticeText`: who serves, rank, the nominal's status, "for this request only", no failure state; never an instruction), header on the OpenAI ingress, banner block 0 on `/v1/messages`, and the same text in the walk attempt's `body.system` (#747 b, restored unless it served); nothing armed is written. Native lane excluded (the client's own credential; substitutions are announced). A step that fails **or throws** surfaces the ORIGINAL overload — the catch is load-bearing: without it the client gets a terminal 400 instead of a retryable 529. Marker `[Failover] WALK <role> one-shot …` (stdout). **#348**: the walk is skipped — one `WALK <role> skipped — budget Nms > Mms` marker — when the nominal already spent `CLAUDISH_FAILOVER_WALK_BUDGET_MS` (default 300 s, `0` = off, per request); **at that default the 429/503 walk class NEVER fires** (it arrives at ≈365 s, past the budget, for every client — only the direct-529 and `400 connection_error` classes ever walk). **#1209 2/2**: a `stream:false` client that has LEFT skips the walk (`WALK <role> skipped — stream:false client gone`, no state; a step answer carrying `x-claudish-client-gone` is a NON-state) — the signal only arms where the runtime surfaces the departure pre-write (measured: bun 1.4.x yes, 1.3.14 no; published at boot as `/health` `clientGoneDetect`); bare step targets are bucketed canonically as THEMSELVES (`concreteStepBucketOf` — a role-keyworded step id must not re-map onto the nominal's bucket, W19) with the nominal's own bucket skipped. The probe matrix, the canonical-bucketer rationale and the armed-walk asymmetry: `docs/reference/budget-failover.md` §One-shot. Pins W1-W4/W7-W19/W35-W37 + P1-P6: `proxy-server-overload-walk-route.test.ts`. Record: `docs/reference/budget-failover.md` §One-shot overload walk.
- **A failover target must resolve on the machine that calls the models** — a sidecar pointed at a custom endpoint defined only in the hub's `config.json` fails exactly when it is needed. **Arm the cascade on sidecars too**: AUTONOMOUS is rare but is exactly when the hub cannot help (ai-01 sidecar, 20-25/08: 54 of 124 locally served requests failed on `HTTP 429 [GLM Coding]` with nowhere to fall — the worst window, not a current rate). ⚠ **Count armed state by VALUE** — `grep -cE '^CLAUDISH_FAILOVER_[A-Z0-9_]+=.+'` — never by name: compose injects every name with a `${VAR:-}` default, so all containers show all of them (a 2026-09-18 "ai-01 is armed" claim was that miscount; it holds 0 non-empty). And `roleFromModelName()` matches only `opus|sonnet|haiku|fable`: a client naming a bare provider id resolves to `null` and the cascade stays blind — set `CLAUDISH_FAILOVER_ROLE_MODELS`. Record: `docs/reference/budget-failover.md` §Failover targets on sidecars.
- **A cascade step that cannot take THIS request skips forward (#431)** — context overflow (vLLM refuses `prompt + max_tokens > max_model_len`, never trims; the recovery turn is HTTP 200, which the loop used to read as success and hand back as the answer — on `/compact` it would have been the session's *summary*), a saturated endpoint limiter (unbounded FIFO), or the engine's per-prompt IMAGE cap (#575: "At most N image(s)", counted before any token arithmetic — a screenshot-heavy history would bench a healthy step for 10 min; the 400 stays a 400, with the exact label instead of the generic format hint). The signal is the `x-claudish-step-skip` response header (`context`/`busy`/`media`), set by ComposedHandler, acted on ONLY for a non-last step: advance with **no markStepFailed, no wall, no arm** — the step is healthy, the request does not fit — and the dwell pin on the skipped step yields for that request (re-pins at the successor). The skipped index is excluded from BOTH resolutions of every later attempt (swap + loop read run twice per attempt). Marker `[Failover] SKIP <role>[<i>] reason=context|busy …` (forceConsole). **AC2**: `customEndpoints.maxOutputTokens` clamps `max_tokens` down pre-conversion (one seam covers openai + anthropic wires). **AC3**: `CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS` (default 2000, `0` = off, per request) bounds ONLY step attempts — the loop marks the request Context, the nominal keeps its unbounded FIFO; a timed-out waiter removes its own resolver from the FIFO or the slot leaks. Kill switch `CLAUDISH_FAILOVER_STEP_SKIP=0` restores the pre-#431 behavior. Pins K1-K11 + 5 mutations: `proxy-server-step-skip-route.test.ts`. Record: `docs/reference/budget-failover.md` §Step skip.
- **A session's UPSTREAM output tokens can be capped (#317 option B, `fork/session-budget.ts`).** Counter per `(X-Claudish-Machine, session_id)`, keyed on the dwell seam — subagents share the parent's sid, so one counter sees the parent and every subagent together (measured, swarm bc377615: one counter saw the parent + 230 subagent requests). 24 h sliding window, every cascade attempt counted (upstream usage, not client responses). Bars: `CLAUDISH_SESSION_BUDGET_CEILING` — refusal, served locally as a labeled 429 with `retry-after` = the real window remainder, BEFORE any upstream is paid — and `CLAUDISH_SESSION_BUDGET_WARN` — marker-only, defaults to 80% of the ceiling when only the ceiling is armed. Both inert without env. The hub has carried `CLAUDISH_SESSION_BUDGET_WARN=5000000` and `CLAUDISH_SESSION_BUDGET_CEILING=20000000` since the 27/10 recreate — **measured live from the container (05/11, re-read by value 06/11)**. Provenance, stated exactly: the values entered at that evening's 20:26Z PAYG-remedy recreate under an agent-to-agent ACK (the consumption mandate of the day), and at the time no user arbitration of these specific values was on record — the earlier "WARN-only until the user fixes the values" pose ended at that recreate. **The user confirmed both values on 30/11/2026 (21:34Z, registry Q-po2025-90, verbatim « Q90 ok poue a) », option (a) = keep 5M / 20M).** Changing or disarming either value remains the user's call; an agent never arms the ceiling or moves either value alone. The refusal body wording is load-bearing: no quota-class word may appear, or `isQuotaExhaustion` would arm the failover off our own ceiling (pinned against the real predicate). Read per request, but a container still needs a recreate for a new value.

### `CLAUDISH_QWEN_THINKING`

`disabled` (default) · `passthrough` · `budget:<n>`. Aliases: `off`/`false` = `disabled`, `client`/`default` = `passthrough`; an **unrecognized value falls back to `disabled`** (logged), the opposite of GLM's fallback below. **Unset is not neutral** — the variable unset means `disabled`, because Qwen reasons by default: a request with no `thinking` field means "think, at length", and the Token Plan bills on **output**. Re-read on **every request**, deliberately: the fleet flips this during a budget crunch, and a cached value would require restarting the proxy that is at that moment keeping everyone working.

**Two switches on two wires, and each endpoint ignores the other's form**: the OpenAI-compatible endpoint takes `enable_thinking` + `thinking_budget`, the Anthropic-compatible one takes the native `thinking` object. `QwenModelDialect.prepareRequest` branches on `ctx.wireFormat`; converting unconditionally (the old behavior) **deleted the only switch that works** on the Anthropic wire. Post-deploy check: on prompt `"Reponds exactement: ok"`, `input_tokens` dropping 67 → 31 proves the native switch reached Qwen. Full measurements: `docs/reference/budget-failover.md`.

### `CLAUDISH_GLM_THINKING`

`passthrough` (default) · `disabled`. Aliases: `off`/`false` = `disabled`, `client`/`default` = `passthrough`; an **unrecognized value falls back to `passthrough`** (logged) — a typo in a crunch leaves GLM thinking, where the same typo on Qwen disables it. GLM's switch is **binary** on the OpenAI wire (`thinking: {"type":"enabled"|"disabled"}`) — no budget control, unlike Qwen. Re-read on every request, same crunch-flip rationale.

**GLM thought by default and had no off switch at all**: `GLMModelDialect` deleted `thinking` unconditionally (a GLM-4.x-era artifact) and the OpenAI `buildPayload` never emitted the field either, so the client's ask was inert in both directions. Probed 2026-08-20 against the `gc@` Coding Plan (`glm-5.3`, prompt `"Reponds exactement: ok"`): field absent → 37 output tokens / 131 reasoning chars; `{"type":"disabled"}` → **3 tokens, 0 reasoning**; `budget_tokens` tolerated and **ignored**. `passthrough` preserves today's effective behavior; the `zai@` anthropic wire is unprobed, so only an explicit `disabled` sets the field there.

### `CLAUDISH_CODEX_EFFORT`

Sets the `reasoning.effort` of every Codex (Responses API) payload — Terra and Luna on the `cx@` wire (#1302). Before it, `CodexAPIFormat.buildPayload` sent `"medium"` hard-coded, whatever the client asked. Two forms: a bare level (`low`) for every Codex model, or a comma list of `model=level` matched exactly (case-insensitive, on the name without its provider prefix) with `*` as the fallback entry — `gpt-6.1-terra=low,*=medium`. Levels: `none` · `minimal` · `low` · `medium` · `high` · `xhigh` · `max`. **Unset, empty or unusable = `medium`**, the pre-#1302 payload byte for byte; an unknown level or an entry without `=` is logged and skipped, never passed through. Re-read on every request, same crunch-flip rationale as GLM.

The list is the API's vocabulary, not a model's range: a level the backend refuses is its 4xx to return, on every request of that model. In a container, a new value enters at the next recreate (#310); the compose `environment:` line carries an empty default.

**Measured 30/11 on `gpt-6.1-terra` (#1302 criterion 2).** Bounded probe run inside the hub container on its own Codex credential, 25 requests, short tasks only:
- **Accepted** (200, effort echoed back in `response.completed`): `none` · `low` · `medium` · `high`. The 400 body lists `xhigh` and `max` as supported too.
- **Refused**: `minimal`, with 400 `unsupported_value`. Setting it would break every Terra request.
- **Reasoning tokens** are reported only when the model reasons. On reasoning tasks, `low` averaged ~107 reasoning / ~203 output tokens and `medium` ~163 / ~250 (n = 5 each).
- **Quality**: on the math task, `low` once skipped reasoning and answered wrong (1 of 2); `medium` was right 2 of 2, `none` wrong 2 of 2.
- **Why `low` saves little here**: real Terra turns on the hub are input-dominated. 30/11 captures: p50 143 k cached input, 747 uncached input, 146 output tokens, 92.4 % cache share. Reasoning is a slice of ~150 output tokens per turn.
- Conclusion: the fleet keeps `medium`. The knob exists to tune on measurement, not as a quota lever.
- Caveat: the hub's translated `resp-*.sse` captures drop `output_tokens_details.reasoning_tokens`, so a real-traffic reasoning share is not observable from them.

### `CLAUDISH_CODEX_REASONING_REPLAY`

The round trip of the Codex lane's encrypted reasoning (#1208): the backend is asked for `reasoning.encrypted_content` on every request (`store: false` + `include: ["reasoning.encrypted_content"]`), and before this knob the answer was thrown away — the Responses parser emitted no `thinking` block, and the request builder wrote no `reasoning` input item, so every turn of a tool loop restarted from the visible text and the tool results alone.

With the switch **unset, empty or unusable = ON**, the lane closes the loop: the blob rides the `signature` of a thinking block handed to the client, under the namespace `claudish-carried:v1:` (the native path strips it — #1221), the client echoes the block back untouched, and the Codex adapter replays it as one `reasoning` input item carrying `encrypted_content`, placed before the items of its own turn. **`"0"`** (also `false`/`off`) turns BOTH legs off and restores the pre-#1208 wire exactly. Read per request, same crunch-flip rationale as the two switches above; the compose `environment:` line carries an empty default.

**What is measured, and what is not.** The wire is proven: the blob leaves in the signature, and the next request of the same conversation carries it back as a `reasoning` item (pins in `thinking-signature-roundtrip.test.ts`, run against a stub upstream — no provider call, no token). The **backend's answer to that shape is NOT measured**: the probe that accepted a replayed item verbatim is of 2026-08-28 and was not re-run. The reading on the hub after deployment is the pair of numbers on the REASONING marker — `encrypted=` (what the backend gave) and `replayed=` (what the request sent back) — read over a tool loop.

The **summary** is NOT carried back to the backend. Where it goes is settled by **#1819** (site 2 of #1208): `response.reasoning_summary_text.delta` leaves **as a `thinking` block** (`thinking_delta`), live, as the deltas arrive — the shape of the other reasoning lanes — never as answer text. Before, it opened the answer's `text` block: it prefixed the answer, fused with it when the answer had already started, and rode the client's own history back as the assistant's words. A non-carried thinking block is not replay material, so the next request carries the answer alone and the reasoning item keeps `summary: []`; replaying the summary inside that item is neither done nor measured.

**Counted on the hub** over 08:00–09:00Z of 19/12 (revision `a0eac7aa`; one REASONING line per closed stream, the tally printed at close): **964 summary deltas over 404 closed streams, 285 of them carrying at least one** — `gpt-6-luna` 824 deltas over 155 streams (145 carriers), `gpt-6.1-terra` 140 over 249 (140 carriers). **Unchanged on purpose:** the summary's block is client-visible, so it closes the transparent-retry window exactly as the text block did — a retryable error landing after the first summary delta is NOT retried transparently. How often that happens on the hub is not measured. Pins: the `#1819` describe of `openai-responses-sse.test.ts` (block shape and order, every close path, the retry window and its control) and one round-trip pin in `thinking-signature-roundtrip.test.ts`.

### `CLAUDISH_CODEX_SESSION_AFFINITY` / `CLAUDISH_CODEX_PREFIX_AFFINITY`

The ChatGPT backend reads a prompt from its cache only when the request returns to the target that holds it, and it chooses the target from the `session-id` header (#886). The proxy sends one stable id in three places: `session-id`, `thread-id` and `prompt_cache_key`.

| The request | Its id | Switch (`"0"`, `false` or `off` = off; unset or empty = ON) |
|---|---|---|
| carries a Claude Code `session_id` | digest of the session | `CLAUDISH_CODEX_SESSION_AFFINITY` (turns off both rows) |
| has no session, prompt of 4 096 characters or more | digest of its first 4 096 characters: system text, then first message (#2112) | `CLAUDISH_CODEX_PREFIX_AFFINITY` (this row only) |
| has no session, shorter prompt | none: a fresh `x-session-id` per request, nothing to cache | — |

Both switches are read per request; in a container a new value enters at the next recreate (#310). A raw-string `user_id` (the ingress `user` field) enters the digest, so two end users never share an id. There is no process-wide id: #66 ruled out one drawer for every caller.

**Measured before the change (hub ledger, 2026-12-29).** 2 069 sessionless answers of 10 151, 24.1 M of its 68.5 M fresh input tokens (35 %); 3 % of them read the cache, against 98 % with a session.

**Measured on the backend (2026-12-30, six calls sharing a 16 000-token prefix).** On `gpt-6-luna`, no repeat call read the cache without a stable id, and all five did with one (15 744 tokens each).

**Still an estimate:** replaying that day's requests, 55 % of their input could be read from the cache, if the backend keeps a prefix for 10 minutes. The reading after deployment is the share of sessionless `openai-codex` lines with `cache_read > 0` in the usage ledger.

**What a caller can do:** the id only routes. A prompt that puts its variable part first still shares nothing. Keep the fixed text at the top and what changes at the end.

# #654 — in-flight token budget per endpoint (2026-10-24)

A **capacity** concern, not a budget concern despite the name: a local engine
saturates on CONTEXT, not request count. Measured 2026-10-24 on the Swift
engine (co-signed engine-side by ai-01:vllm): six ~200K-token bodies ≈ 1.2M KV
tokens against **750,747** available → ~1 token/s for 20 min, 58 preemptions,
watchdog restart. Six requests is nothing to a request-count limiter; six
200K contexts is the whole engine.

## The two knobs

```
CLAUDISH_ENDPOINT_TOKEN_BUDGET_<NAME>   # Σ in-flight ESTIMATED tokens
CLAUDISH_ENDPOINT_BIG_LIMIT_<NAME>      # max concurrent requests over 100K tokens
```

`<NAME>` = custom-endpoint name, uppercased, `[^A-Za-z0-9]` → `_`
(`vllm-myia` → `VLLM_MYIA`). Read **per request**; in a container a new value
enters at the next recreate (#310 — and these names are per-endpoint, so the
compose `environment:` allowlist carries the literal for the endpoint this
deployment arms — `VLLM_MYIA` is in compose since #663 r1 — and every other
endpoint adds its own line; see `.env.sidecar.example`). **Unset = inert**
(AC1); garbage and `0`-Σ are inert too — a typo must not invent a budget.

Starting point from the measurement: Σ ≈ 550K (KV 750,747 minus generation
headroom), BIG_LIMIT 3. ⚠ **The registry is per PROCESS**: a sidecar in
AUTONOMOUS mode keeps its own leases — hub and sidecar calling the same engine
each admit up to the full Σ independently. The Σ of every process's budget
must fit the engine's KV; with two callers, budget each at most ~half.

## How a refusal travels

On the **#431 busy wire** — never a failure. The gate runs at attempt time,
before any upstream call:

- **Non-last cascade step** → skip forward: `skippedSteps.add`, no
  `markStepFailed`, no wall, no arm; the dwell pin yields. The engine never
  sees the request (pinned: `calls[tag] === 0`).
- **Nominal** → the same 529 the bounded busy wait synthesizes, picked up by
  the **#299-B one-shot walk** (`isOverloadWalkClass` matches the 529 status
  regardless of body): first servable step, zero state, nothing benched.
  Since #663 r1 the walk itself **evaluates each candidate step's budget**
  before calling it (the walk bypassed the gate until then): a walk target at
  full Σ is refused with **zero calls** and the walk advances to the next
  servable step — same no-state semantics, one extra hop (pinned in
  `proxy-server-step-skip-route.test.ts` B7). A walk target that fits is
  committed and its response wrapped with the same release the direct path
  uses.
- **No diversion possible** (last step, unconfigured role, walk disabled) →
  **serve anyway** + `[EndpointBudget]` stderr marker: the budget bounds
  admission, it never refuses a servable request.

Marker shape (grep-family of the #431 SKIP line):
`[Failover] SKIP sonnet[0] reason=busy est=… sum=x/y big=x/y resubmit=k reason=… (…)`
and `[EndpointBudget] <ep> resubmit=k in flight (…) — estimate replaces its
predecessor (#654 AC5)` for echoes.

## Reading a wall from the hub when the provider console is frozen (2026-10-31)

A provider's usage console can be **freshly written and stale at once**: on
31/10 the reader ran at 18:06:38Z and 18:10:39Z, four minutes apart, and both
printed *"Resets in 4 hr 21 min"*, with the DeepSeek balance identical to the
cent. The file's mtime was current; its content was not. **A fresh mtime is not
a live reading**, and no quota figure derives from it.

When the console is out, the hub's own log is the measurement — three greps,
one per question:

```powershell
# 1. refusals that NAME the wall, per provider per hour (a 429 alone is not a wall)
docker logs claudish-proxy -t --since <iso> 2>&1 |
  Select-String 'names a quota/plan wall'

# 2. service actually rendered, per hour per concrete
docker logs claudish-proxy -t --since <iso> 2>&1 |
  Select-String '\[resp\] .* model=([A-Za-z0-9.\-]+) '

# 3. arm/disarm transitions — a DISARM followed by a re-ARM minutes later
#    is the wall still up, seen from the probe
docker logs claudish-proxy -t --since <iso> 2>&1 |
  Select-String 'ARMED bucket|DISARMED bucket|RECOVERED'
```

Reading rules that change the verdict:

- **A wall marker count of 1–3/h is the probe rate, not traffic.** After a wall
  lands the cascade re-probes its nominal on the TTL; those lines are the probe
  speaking, and they never enter a demand estimate.
- **The number to quote is zero**: zero `[resp]` lines for the walled concrete
  between two of its arms. That is the wall's floor, measured, with no console.
- **`[resp] model=` is the resolved concrete on the hub** (the client's
  requested id on a NOMINAL sidecar — see `traffic-analysis.md`), so the two
  ends of a wall are read on one machine without touching a provider.
- A recreate **wipes the in-process wall, bench and dwell state**: after one,
  expect a re-probe burst and fresh re-walls within minutes. That is not a
  regression, and it is not a recovery either until a nominal actually serves.

Measured shape on 31/10 (illustration, never a benchmark): the MiniMax wall
landed 13:30:44Z — 321 responses served in h13Z, then **zero** through h19Z
while haiku traffic kept flowing; GLM re-walled 19:13Z and the sonnet role was
served by DeepSeek Flash PAYG (1 734 responses h18Z, 1 141 h19Z).

## A 429 salve that is neither quota nor hub load: GLM plan concurrency, `code=1302` (measured 2026-11-01)

The WAN façade counted 77 client-visible 429s in five minutes (08:53→08:58Z,
one remote seat's cron workload ramped to ~30 req/min, the 429s **interleaved
with 200s**) and asked the hub to corroborate. Hub journal, same window:

- **204 `[ConcurrencyRefusal] provider=GLM Coding model=gc@glm-5.3 HTTP 429
  code=1302 — plan concurrency busy, not a step failure`** (38/32/24/64/44/2
  per minute), **137 GLM streams completed** in the same window, and **zero
  `code=1308` the whole day** (918 `[ConcurrencyRefusal]` lines total since
  the 00:41Z recreate — 917 on `gc@glm-5.3`, 1 on `gc@glm-5.2`, all 1302).
- Context: GLM had **RECOVERED at 06:18:00Z** (serving sonnet nominally after
  the 04:27 wall fell), so the salve is a *healthy* nominal meeting its plan's
  **concurrency** ceiling under a burst — chronic background pressure all day,
  with the salve as its peak.
- The pair that settles the classification: **204 concurrency 429s at
  08:53–08:58 armed nothing** (no `glm-coding` transition until 10:31), then
  **one qualifying refusal at 10:31:59 re-armed the wall** (ARM-GRACE 1/2 →
  `ARMED bucket glm-coding`). Same bucket, two refusal classes, two
  behaviors, same day.

Reading rules that fall out:

- **`1302` is concurrency; `1308` is the quota wall** — different answers, no
  console needed to tell them apart. 1308 (`Usage limit reached … will reset
  at …`, the po-2028 29/10 corpus) names a time-boxed wall and qualifies to
  arm; 1302 names busy slots, never arms (the marker says so: *not a step
  failure*), and the client sees 429s **interleaved with 200s as slots free**
  — the interlacing is the signature. A dated pure-1302 corpus (01/11
  08:53–08:58Z) now exists for whatever classifier work wants the pair
  separated (#781). Since #781 a 1302 on the NOMINAL walks the cascade once
  instead of surfacing (§One-shot overload walk).
- **Counting client-side 429s alone misattributes the wall.** 77 surfaced at
  one WAN client; 204 were refused hub-side across all callers. The salve is
  the GLM plan's concurrency ceiling — not a hub rate limit, not a proxy
  throughput wall.

## Z.AI announces its reset in UTC+8, so the wall lifts on the ladder, not on the clock (measured 2026-11-02)

`parseResetAtFromBody` reads the `1308` form (`Usage limit reached for 5 hour.
Your limit will reset at YYYY-MM-DD HH:mm:ss`, no timezone marker) as **UTC** and
then refuses any value the message's own stated window cannot justify. That guard
is right, and the reason it fires on every real Z.AI body is measured below — the
provider means **Asia/Shanghai**, 8 h ahead.

Three wall episodes on the hub, each with its announced reset and the moment GLM
actually served again (captures, per-minute; the bucket re-probes at each
`DISARMED … probing nominals`, TTL 10 → 20 → 40 min):

| episode | last `1308` | next successful probe | opening bracket | announced − 8 h | bracket offset |
|---|---|---|---|---|---|
| A | 02:38:58 | 03:19:06 | (02:38:58, 03:18:58] | **02:56:47** ✓ | 7 h 38 → 8 h 18 |
| B | 08:16:12 | 08:56:50 | (08:16:12, 08:56:14] | **08:19:06** ✓ | 7 h 23 → 8 h 03 |
| C | 13:27:06 | 14:08 (probe at 14:07:06) | (13:27:06, 14:07:06] | **13:56:50** | 7 h 50 → 8 h 30 |

The intersection of the three brackets is **[7 h 50, 8 h 03] ≈ 8 h 00**: UTC+8 fits
every episode, while UTC and UTC+1 are refuted outright (under those readings GLM
would have stayed walled until 10:56 / 16:19, yet it served from 03:19 / 08:56).
Episode C is the clean one: the wall lifted at 13:27:06 + 40 min = **14:07:06**,
seven minutes *after* the announced−8h instant, so the lift was the TTL and the
true opening sits in the bracket above.

What it costs, bounded: the UTC-read value is declined, so the step falls to the
bucket TTL and is blind between the true opening and the next probe — **22.3 min**
(A), **37.7 min** (B), ~10 min (C). Those windows carried 721 + 1 409 + 281
responses; at GLM's measured peak (≈ 21/min) the share GLM would have absorbed is
≈ **1 400 responses/day ≈ 2.5 $/day ≈ 74 $/month** at the observed PAYG unit cost.
That is ~7 % of the current run rate: real, and not a path to the 300 €/month
target.

Two verdicts from this measurement:

- **Raising `CLAUDISH_FAILOVER_ARM_AFTER` (Q-76 study) stays rejected.** The
  `1302` throttle never arms — `isQuotaExhaustion` matches neither "rate limit" nor
  "per minute" — so the day's 34 arms came from 39 genuine `1308` walls and are
  legitimate. The cost is the *lift time*, not the refusal count.
- **The UTC+8 candidate landed (user arbitration 02/11: "tu n'as pas à me demander
  ma permission pour réparer des instruments défectueux").** When the UTC reading
  fails the plausibility guard, the parser now tries the same instant read as
  Asia/Shanghai and runs the **same guard** on the shifted value. A body that really
  were UTC yields a past instant, is declined, and yesterday's backoff applies
  unchanged — the guard stays the only judge, and a wrong accept is bounded by the
  stated window (one probe pays it back). Kill switch:
  `CLAUDISH_FAILOVER_RESET_TZ_CANDIDATES=0`.

Regression pins: `packages/cli/src/fork/failover.test.ts` → *"parses the real
2026-11-02 Z.AI bodies at announced − 8h"* (the three bodies above), *"accepts a
reset further off than its window via the UTC+8 candidate"*, *"declines a reset
implausible under BOTH readings"*, and the kill-switch pin.

## The bucket wall lifts at the announced reset, not one rung later (#875, measured 2026-11-05)

The parser above fed the **step** plan (`markStepFailed`) but never the **bucket
wall**: `armFailover()` took its TTL from the ladder alone (`armTtlFor`, 10 → 20 →
40 min), so a wall armed just before a reset kept the nominal benched for a whole
rung after its window reopened. Hub, 05/11: first `1308` at 08:00:46Z announcing
`2026-11-05 18:33:51` (= **10:33:51Z** under the UTC+8 reading); ladder probes all
refused with that same reset; re-`ARMED … (ttl 40min, escalated)` at **10:33:04Z —
47 s before the reset**. The z.ai console showed the 5-hour quota at 1 % by 10:51Z,
yet the lane served 742 `deepseek-flash` responses (PAYG) and 0 `glm-5.3` from
10:31 to 10:56Z; the next probe was due ~11:13Z.

`onNominalRefusal` now hands `parseResetAtFromBody(errBody)` to `armFailover`, which
takes `min(ladder TTL, resetAt − now + 30 s)`:

- **Shorten only.** A reset further off than the rung leaves the ladder exactly as
  before; the ladder stays the defensive ceiling (`ARM_TTL_MAX_MS`, #409) and keeps
  its early probes — a window can reopen *before* its announced time (a manual quota
  reset, for instance), and only a probe catches that.
- **Strictly future.** A refusal that still names a reset already behind us means
  the window has not reopened; re-probing every 30 s would be wrong, so the ladder
  applies. An implausible Z.AI reset never reaches the wall — the parser's guard
  (above) returns `undefined` first; the other forms (Qwen `MM-DD … UTC`, MiniMax
  `Resets in N days`) are bounded by the same two rules: past → ladder, beyond the
  rung → ladder.
- **Escalation is untouched.** The shortened wall expires through the same
  `isBucketWalled` path, so the disarm still climbs `armTtlEscalation`, and a
  nominal success still resets it.
- The `ARMED` line names the reset when it applies: `(ttl 77s, lifts at the
  announced reset 2026-11-05T10:33:51.000Z + 30s; ladder step was 40min)`.

Kill switch `CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET=0` (startup read, like
`RESET_TZ_CANDIDATES`; on a compose deploy the env is fixed at create anyway, #310).
Pins: `failover.test.ts` → *"#875 — the bucket wall lifts at the announced reset"*.

### A native 429 keeps its reset in its headers, not in its body (#1905, 2026-12-23)

`parseResetAtFromBody` reads bodies, and Anthropic's cap refusal names none: the
22/12 05:52→08:57Z native refusals said only *"would exceed your account's rate
limit"*, so the rule above had nothing to hand `armFailover` and the wall sat on
its rung. The reset is on the wire anyway, in the `anthropic-ratelimit-unified-*`
headers (#1876).

- **Body first.** `onNominalRefusal(role, reason, retryAfter, errBody, bucket,
  announcedReset?)` reads the announced reset only when the body names none, so
  every provider that announces in its body arms exactly as before.
- **The hand-off rides the request, nothing else.** `NativeHandler` notes the
  reset on `c.req.raw` (`noteAnnouncedWallReset`, a `WeakMap` in
  `anthropic-usage-watch.ts`); both call sites of `onNominalRefusal` in
  `proxy-server.ts` — the nominal's and the delegated nominal's — read it
  (`announcedWallResetFor`). No header, no body byte, no log line of its own: the
  answer to the client is the same with the headers and without.
- **A 429's only.** Any other status notes nothing — a 402 that carries the same
  headers arms on the ladder — and a refusal that names no reset clears an
  earlier note of the same request: every arm reads its own refusal.
- **The same two rules, the same switch.** `armFailover` applies shorten-only and
  strictly-future to an announced reset as to a body's;
  `CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET=0` covers both. No knob of its own. The
  wall's time is the reset `rateLimitResetAt` names on the durable
  `[AnthropicUsage]` line — the same reading, so the line and the wall never
  disagree.

**Not established:** no live 429 has been recorded carrying these headers — the
#1876 recording is a 200's, the refusal fixtures are synthetic. Whether a real
refusal carries them is to be read off a capture.
Pins: `anthropic-usage-watch.test.ts` → *"#1905 — the announced reset of a native
429"*, `failover.test.ts` → *"#1905 — a reset announced outside the body bounds the
wall"*, `proxy-server-anthropic-wall-reset-route.test.ts` (through the real proxy).

## What a recreate costs the ladder, and the steps that fall together (measured 2026-11-01)

The 00:41:30Z deploy of `main` gave the first full-window reading of the ladder
*before and after* a wipe. Two findings, both decision-grade, neither a defect.

**The ladder rebuilds from rung 1, so the first ~40 minutes are not a state.**
GLM `ARMED` 00:41:37 (ttl 10 min) → `DISARMED` 00:51:37 → re-`ARMED` 00:51:56
(ttl 20 min) → `DISARMED` 01:12:00 → **`RECOVERED` 01:12:18**, after which the
nominal served 3 h 15 min (`glm-5.3`: 1 060 / 1 103 / 1 191 `[resp]` in h01–h03)
before re-walling at 04:27:10 and re-arming at rung 2 (04:37:15, ttl 20 min).
A wall that was already up before the recreate therefore re-establishes itself
within 2 minutes and then **re-escalates from 10 min, not from where it stood**.
Read the first rung after a deploy as the ladder booting, never as a regression.

**The sonnet ladder's prepaid steps refuse together — a walled GLM lands on
PAYG, not on Kimi or Qwen.** One request, one walk, four seconds:

```text
04:27:10 [Failover] step sonnet[0] (Mistral GLM)  walled — count=1 ttl=10min (HTTP 402)
04:27:11 [Failover] step sonnet[1] (Kimi K3)      walled — count=1 ttl=10min (HTTP 429)
04:27:14 [Failover] step sonnet[2] (Qwen prepaid) walled — count=1 ttl=until 2026-11-11T16:00:00Z (HTTP 429)
```

Same shape at 01:05:12/13/15 and again at 04:37:16/17. Qwen's refusal is by
construction (the dated closure), but **Kimi's 429 is a measured second wall,
not a configured one** — so behind GLM there is no prepaid capacity left, and
any reasoning of the form "GLM walls, the next two steps absorb" is wrong on
this fleet. The PAYG landings follow precisely: `deepseek-flash` 544 responses
since the recreate, in h01 (247, before GLM recovered at 01:12) and h04 (297,
after it re-walled at 04:27) — **zero** in h02–h03 while GLM served.

Two corroborations worth keeping:

- **A scheduled upstream outage is visible as a 502 burst, not a connect
  error.** ai-01's backup window took swift down 02:00→02:50:54Z; the hub
  logged `step haiku[0] … failed (non-quota) … (HTTP 502 … body=api_error)`
  from 02:01:26 to 02:50:43, five marks, ttl escalating 30 s → 2 min → 5 min,
  and the engine's boot line lands 11 s after the last mark. An announced
  window and the log agree to the minute.
- **MiniMax never served since the recreate.** Across 6 306 `[resp]` lines,
  `MiniMax-M3.1` appears **zero** times, while the console (live this time)
  read weekly **100 % used, resets in 19 h 20 min** ≈ 2026-11-02T00:00Z. The
  hub-side zero and the console agree — which is the point of quoting the
  zero rather than a marker count.

### The counter-read: when the first rung after a deploy IS a regression

The rule above — the first rung after a deploy is the ladder booting — needs
its negative, or it will swallow real failures. Three shapes measured on this
fleet are **not** a boot:

1. **Non-quota marks are a path failure, not a rung.** A boot re-arms *walls*:
   markers that name a quota/plan wall, `step … walled … (HTTP 429)`. A
   **non-quota** mark (`step … failed (non-quota) … body=api_error`) says the
   step could not be reached or served. Measured 01/11: swift's 502 burst
   02:01:26→02:50:43 — five marks, ttl climbing 30 s → 2 min → 5 min, **zero
   responses for 49 minutes** — was the announced engine backup, a real
   outage, not a ladder boot.
2. **The concrete never serves.** A boot *ends* in service: GLM recovered at
   01:12:18 and served 1 060 `[resp]` in the same hour. If the hour after a
   deploy shows the role's nominal concrete at **zero** `[resp]` while its
   cascade steps serve, the deploy broke the nominal path — read the landing,
   not the intent.
3. **The armed list differs by value.** `configured=N armed=[…]` is the boot
   line; diff it against the pre-deploy line **by value** (never by name).
   Four arms in, four arms out, identical targets. Anything else is a config
   regression wearing a boot's clothing.

And a timing bound: a boot is over in ~40 minutes (arm cycles at 10 min then
20 min). Marks still escalating two hours later with no `RECOVERED` and no
`[resp]` are either a standing wall (expected — MiniMax until its reset) or an
outage; "boot" stops being an explanation after the second disarm.

### MiniMax re-entry: what the ladder does when the weekly reset lands (2026-11-02)

The weekly reset is expected **~2026-11-02T00:00Z**. Console liveness was
proven first (two passes 4 h 58 min apart on 01/11, countdown advanced
4 h 59 min: "resets in 19 h 20 min" → "14 h 21 min", weekly 100 % used
throughout — an identical countdown at two passes is the frozen signature).
Procedure, hub-side, no console required:

1. **The disarm.** The wall TTL ladder had climbed to 240 min (count=4 at
   02:50:44Z on 01/11); after the reset the next probe returns non-429, so
   expect `DISARMED bucket minimax-coding → probing nominals` **without** a
   re-ARM in the following TTL window.
2. **The recovery line.** Expect `RECOVERED … (minimax-coding) → nominal` —
   the shape of the 01:12:18Z sonnet recovery — plus dwell pins yielding
   (`DWELL haiku session … yielded`).
3. **The proof.** The first `[resp] … model=MiniMax-M3.1` line after 00:00Z.
   The number to quote, by the zero rule above, is served responses per hour,
   cross-checked against the wall-marker count, which should fall back to the
   probe rate (1–3/h).
4. **The sidecar corollary.** Sidecar cascades carrying
   `mmc@MiniMax-M3.1-Flash` as a sonnet step un-wall on their own probes;
   their reading lives in their own journals, not the hub's.

If the wall re-arms past 00:00Z + one TTL with the console still reading
weekly 100 %, the reset has not landed — the live countdown is the arbiter.

## The estimator: bytes / 3.5

`JSON.stringify(body).length / 3.5` — deliberately NOT the `/4`
count_tokens convention (undercounts 12-14% on these bodies — exactly #565's
blind spot) and NOT the media-aware clamp estimator (base64 media DOES
consume engine KV; deflating it would understate the load the budget bounds).
Measured twice: 914,723 B / 262,145 real tokens = **3.49** (reqN=931, hub
capture vs engine `input_tokens`); ai-01:vllm's independent measure ≈ 3.5.

## AC5 — a resubmission is not new demand (arbitrated 24/10)

The registry keys each lease by (machine, session, FNV-1a body signature). An
identical resubmission while its predecessor is in flight **REPLACES** the
predecessor's estimate instead of adding a second one — the measured echo rate
is ~56%, and a budget counting its own echo would trip on itself and divert a
lane that has room. The replacement is applied inside the evaluation (an echo
can never trip a budget its predecessor fits under) but durably registered
only on `commit()`; a superseded lease's late release is a no-op. `resubmit=k`
(k ≥ 2) rides the marker line (AC5b) so the echo rate is readable hub-side.
**Coalescing and routing a resubmission to the next step are deliberately out
of scope** — both change what the client receives; follow-up issue if AC5b
shows the echo rate holding after AC1-4 land.

## Lease lifetime

The lease is released when the response's **bytes** stop flowing (end, cancel,
or stream error — `withBudgetRelease`, an explicit reader pump because
`pipeThrough(TransformStream)` flush does not fire on consumer cancel). A
bodyless response releases immediately. A lease older than **15 min** is
dropped at the next admission (lazy sweep, `[EndpointBudget]` stale-drop
marker) — the guard for a body never read nor cancelled, which would
otherwise starve the lane forever.

## Pins and mutation proofs

Unit: `endpoint-token-budget.test.ts` (17 pins — knobs, estimator incl. the
914,723 B anchor, Σ/big refusal shapes, AC4 short-pass, AC5 replace + AC5b
copy counter, stale sweep, release semantics incl. the #663 r1 never-hang pin:
an upstream stream error releases the lease AND closes the wrapper — the
client's reader completes, never throws). Route: `proxy-server-step-skip-route.test.ts`
B1-B7 (zero upstream calls on the budgeted endpoint, no bench after a budget
skip, real in-flight Σ via a holder, big-cap short-pass, echo replacement,
nominal walk, and the #663 r1 walk-skip: a walk whose first servable step is
a budgeted endpoint at full Σ → zero calls to it, successor serves).
Mutations: `/3.5` → `/4` kills 8 unit pins; replacement
disabled kills both AC5 pins; refusals-never-divert kills B1/B3/B4/B6/B7 and
leaves B2 (inert) + B5 (replace) green; `controller.error` restored in
`withBudgetRelease`'s catch kills the never-hang pin.

## Where a wall actually comes from

A status code never names the window that produced it: the same `429` is a
5-hour quota, a 7-day window, a monthly budget or a per-second rate limit — and
each has a different remedy and a different reset anchor. The providers' own
consoles, the reading recipe and the baseline ledger live in
[`subscription-consoles.md`](subscription-consoles.md)
(`python scripts/console-tabs.py list`).

## Harness lane budget & emergency stop (#1055)

Distinct concern from the role cascades above: a *harness lane* (`x-claudish-lane`,
e.g. `nb-coder`) is capped per (lane, model) on upstream output tokens over a
sliding 24 h — `CLAUDISH_LANE_BUDGETS=nb-coder/nb-minimax:500000,nb-coder:1000000`
(`/` entry wins over the lane-wide default). Both knobs are inert until a
recreate carries values (#310); nothing ships armed.

**Tripping the emergency stop** (`CLAUDISH_LANE_STOP_DIR`): create a FILE named
exactly after the lane inside the dir — the operator does not restart anything:

```powershell
docker exec claudish-sidecar sh -c "touch /lane-stop/nb-coder"   # stop, one seat
docker exec claudish-proxy  sh -c "touch /lane-stop/nb-coder"   # stop, the hub (every relayed lane)
docker exec claudish-sidecar sh -c "rm /lane-stop/nb-coder"      # lift
```

Name the file exactly as the lane appears in the capture envelope or the daily
report. Whether another case also matches depends on the mount, not on the
container: on a Docker Desktop Windows bind mount (`drvfs`) a file named
`nb-coder` was measured to match `/lane-stop/NB-CODER` from inside the
container (15/11), and a Linux-native mount is untested. The bar and the
capture key are case-sensitive everywhere.

The dir is bind-mounted into every container at `/lane-stop` — since #1091 the
bind ships in `docker-compose.yml` itself, host side `CLAUDISH_LANE_STOP_HOST_DIR`
(default `D:\claudish-lane-stop`), so a seat that arms the stop adds only the
env value, not the mount. Side effect of the bind being default: every seat's
next recreate (the hub's included) creates the empty host dir on its machine —
harmless, and expected rather than discovered. A stopped lane's requests are
refused locally with `x-claudish-lane-refusal: stop` (900 s retry-after); every
other lane and lane-less traffic is untouched.

**Where each check runs (CR B4, measured):** the STOP check sits ABOVE the
relay branch on both ingresses — a stop file belongs to the node the operator
controls, so it holds there in BOTH relay modes (NOMINAL forward and
AUTONOMOUS serve; pre-B4 a NOMINAL sidecar relayed a stopped lane to the hub
and answered 200). The BUDGET admission sits BELOW the relay: only the node
that serves counts tokens, and for relayed traffic that is the hub. In one
sentence each — stop on a sidecar: that seat's lanes, both modes; stop on the
hub: every relayed lane; budget: always the admitting node (hub in NOMINAL,
the seat itself in AUTONOMOUS). Which LOG carries which REFUSE line (CR3 B5):
**stop REFUSE — the node holding the stop file; budget REFUSE — the admitting
node.** `admitLaneBudget` itself is budget-only (the redundant inner stop
re-check was removed; the route check is unconditional and always first).

**Ledger attach sites (CR3 B5, pinned by route L10):** the attempt-open runs
at the loop site AND at the #299-B walk site. On the **#654 endpoint
budget-skip → walk** path the loop-site open NEVER runs (it lives in the
`else` of the synthesized 529), so the walk-site open is the ONLY thing
attaching a ledger token — without it, a lane whose nominal sits behind a
saturated endpoint budget spends through the walk with nothing booked
(measured: consumed 0 while the walk served 400).

**Two spellings of one lane entry are DELIBERATE (N4 decision):** the g2
budget bar and the ledger key on the **admission model** — the client alias
`body.model` as sent (`claude-sonnet-5`, pre-pin, pre-failover) — while the g3
daily report's per-model table keys on the **served id** the upstream actually
answered (`MiniMax-M3.1-Flash`, the resolved concrete). The bar gates what the client
asks for; the report explains what was paid. A report joined back to the bar
must map alias→served through the route resolution, never by string equality.

Both refusals (budget and stop) log a `[Lane…] REFUSE` **stdout** line
(`logger.ts`'s `log(msg, true)` is `console.log` — `docker logs` reads both
streams, but an operator capturing `2> file` would read a false zero) — the
lane report's refusal feed, since a refused request writes no capture (it
never reaches `logRequest`).

# #1505 — throughput cap on a cascade's LAST step (2026-12-07)

A cap on the **rate at which a cascade's last step is asked**, disarmed by
default. Implementation: `packages/cli/src/handlers/shared/last-step-rate-cap.ts`;
the one call site is the top of the serve branch in `proxy-server.ts`
(`handleWithCascade`, immediately before the upstream attempt), so the wait sits
**before** any upstream call and before the budget/session ledgers open.

## The constat it answers

Hub po-2025, 06/12: the sonnet nominal (z.ai `glm-5.4`) hit its 5-hour wall and
every request of the wall landed on the cascade's LAST step (`ds@deepseek-flash`,
PAYG). Arrivals multiplied **×4.5 to ×6** on every machine at once (213 → 1 244
requests per 10 min, 89.5 % of sonnet responses on PAYG). The cause is a rate
jump, not a price one: under the nominal, agent loops were bound by GLM latency
(p50 10.8 s, p90 164.7 s, the hub's 1302 patience included); PAYG released that
bound (p50 1.6 s, p90 4.8 s), so every loop turned faster and billed more.
Most of a wall's cost is that jump.

The #654 endpoint token budget cannot bound this: it rides the #431 busy skip,
and a **last step has no successor to skip to**. Hence a cap that **waits**,
in the manner of the #1477 patience, and never skips.

## Semantics: a slot reserved on arrival

- One synchronous reservation per arrival shapes the burst: a request arriving
  at or after the step's next free slot is served **at once** (the step is
  below its rate); one whose slot lies inside its bound **waits** for that
  slot; one whose slot lies **beyond** the bound is answered at once with the
  labelled 529 below. There is no queue, no FIFO, no wake-order race.
- A refused (bound) or abandoned (abort) reservation is **released** — the
  refusal costs the next arrival nothing.
- The wait is abort-aware through `syncClientAbortSignal(c, body)`: a
  `stream:false` client that leaves ends it and gets the marked client-gone turn
  (`handlers/shared/client-gone.ts`, #1209 2/2 — a NON-state for every `ok`
  consumer). `stream:true` requests are not bound to the client signal (#1209's
  scope): their wait is bounded by `maxWaitMs` alone.
- Never-hang: one **unref'd** timer carries the wait (never holds the process
  open, never leaks); nothing client-visible has been emitted while waiting, so
  the first-useful-event watchdog is not yet armed. The **useful** bound is the
  relay's, not the client's, and since #1209 it is per class: a **streamed**
  forward whose hub headers have not arrived after `FORWARD_HEADERS_TIMEOUT_MS`
  = **360 000 ms** is abandoned and replayed locally (double execution, off the
  central capture), so a hold must stay well below 360 s **minus whatever
  cascade time the request already spent**; a **buffered** one (`stream` not
  `true`) has `FORWARD_HEADERS_TIMEOUT_SYNC_MS` = **900 000 ms** and is never
  replayed — at expiry the relay returns the #79 recoverable turn, so past the
  hold the client gets a factual notice, not a second paid generation. The
  client's own 600 s timeout is the outer wall, not the operating point.

## Configuration

```
CLAUDISH_FAILOVER_LAST_CAP=<role>:<stepTarget>:<rpm>:<maxWaitMs>[,<role>:…]
# e.g.
CLAUDISH_FAILOVER_LAST_CAP=sonnet:ds@deepseek-flash:12:30000
```

- The split is positional **from the END** (two numbers last), so a target that
  carries a colon survives (`ollama@llama3.2:3`).
- The step is **named**, and only the role's **LAST** step can be capped. A
  non-last step, a target absent from the role's cascade, a role with no
  cascade, and a **delegation** last step (`role:<r>`, whose concrete is
  resolved per request) are **refused at load**: one `[Failover] LAST-CAP …`
  line each on `console.log` (`log(w, true)`), the entry is ignored, the proxy
  starts. A duplicate role keeps the last entry with a warning.
- `maxWaitMs` is clamped to `600000` **with a warning** (past the client's own
  timeout a hold can only answer a client that left), and a bound above
  `300000` gets its **own** load-time warning naming that ceiling: the useful
  bound is the relay's 360 s forward budget minus the cascade time already
  spent (#1535), and nothing here can know how much of it a request burned.
- **Parameters are a startup read** (parsed in `initFailover`, validated against
  the rules just parsed) — changing them needs a recreate (#310).
- **Kill switch**: the WHOLE value `0` (also `none` / `off`) disarms every
  entry, read **per request** (`lastCapDisarmed()` re-reads the raw value), so
  the fleet can disarm an armed cap mid-flight without a recreate.
- **Unset = inert**: no entry, `readLastStepCap` returns null on the
  kill-switch read alone, and the cascade loop takes not one added branch.
  Pinned differentially by `proxy-server-last-step-cap-route.test.ts` (C3):
  same burst, same statuses, same served-model header, same text — unspaced
  unset, spaced armed, no cap header and no marker in either.

## The refusal is the #1477 shape

Past the bound the request gets HTTP **529** `overloaded_error`, `Retry-After: 5`,
header `x-claudish-last-cap: <target>; rpm=…; bound=…ms; wait=…ms`, and a body
naming the CAP (`Cascade <role> last step <target> is throughput-capped at <rpm>
req/min … (#1505)`). The wording is load-bearing: **`isQuotaExhaustion` never
matches it** (pinned with the real classifier on the body), so no bucket wall
arms and no step is benched — the throttle is the proxy's, not the provider's.
The last step surfaces the 529 unchanged (`!isIntermediateStep ⇒ return`), and
`isWiringError` is false for 529.

## Markers (countable in `docker logs`)

- boot: `[Failover] LAST-CAP <role>: last step '<target>' paced at <rpm> req/min,
  wait bound <ms>ms — ARMED (#1505)`; or `LAST-CAP disarmed — …=0`.
- load refusals: `[Failover] LAST-CAP <role>: … Entry ignored (#1505)`.
- per request: `LAST-CAP <role>[<i>] (<target>) waited <n>ms … — serving (#1505)`;
  `… would wait <n>ms > bound <b>ms … — answering 529 (#1505)`;
  `… client left <n>ms into the wait, slot released, no upstream call (#1505)`;
  `… skipped — liveness probe (#1505)`.

## The wait is outside the first-event watchdog's window

A waiting request has emitted nothing client-visible, and the first-useful-event
watchdog (`withFirstUsefulEventWatchdog`) is armed with the upstream
**response** inside `ComposedHandler.handle` — that is, strictly after the cap
wait, which sits in the route. So the wait never eats the window: a request
that waited 1 000 ms and then met a pings-only upstream still got its full
400 ms window and ended in the labelled empty-response turn (measured ≈1 404 ms
in all, 200, `message_stop` — never a cut stream, never a hang). Pinned by C8
(`CLAUDISH_FIRST_EVENT_TIMEOUT_MS=400` on a live process). The client-gone
path during the wait is C5.

## A liveness probe forgoes the cap (#1239)

A request carrying `x-claudish-probe: 1` is **served uncapped**: no slot is
reserved, no bound 529 is sent, and the skip is countable (marker above).
`liveness-probe.ts` already states the rule — *every wait a busy provider
triggers is forgone for a probe* — and this cap is one more wait, on our side.
Two bounds never met here either: a seat's watchdog probes with a **90 s** bound
where this cap's clamp is **600 s**, so a probe could die inside the wait while
the hub was healthy and its 2/2 confirmation would restart a healthy sidecar —
the exact #1239 incident. A 529 is not a substitute: the watchdog reads only a
**marked** 5xx as "the proxy answered, a provider refused" (#1213), and a cap
529 has no upstream answer behind it, so it would read as a *hang*.

Two caps can hold a probe, and they are not answered the same way. The
saturation cap above is OURS: the probe is served past it. The queue of a
capped **endpoint** (`maxConcurrency`) is the provider's limit as we declare
it — serving a probe past it would be an over-admission, and an upstream call
— so there the probe is *refused* instead (#1636): at once, with no upstream
call, by a 529 **marked** `x-claudish-upstream-error: 1`. The marker is what
separates that answer from the unmarked cap 529 of the previous paragraph: the
relay's deep probe reads it as liveness (#1535) and the watchdog as "the proxy
answered, not a hang, no restart". The endpoint's queue is not touched for
anyone else: a normal request keeps its place in it. Detail:
`docs/reference/relay-internals.md`, #1636.

The exemption is per request; every other request in the same minute keeps the
cap. Pinned by C7, whose control proves the gate is still armed right after the
probes (a non-probe takes a slot; the arrival after it pays the interval).
**Not covered until #1535 (08/12)**: the relay's own deep liveness probe did
not send the header, so on a hub whose last step is saturated past the bound it
could read the cap 529 as `ok:false` and stay in AUTONOMOUS while the hub was
alive — a stale-mode question, not a stream or availability one. It now names
itself on both attempts (`fork/server/relay.ts`, `probeAttempt`), so it is
served past this cap like any probe; the wait that could still hold it was the
capped endpoint's queue, which is #1636's (above).

## Out of scope on purpose

The one-shot #299-B overload walk site is **not** gated: it fires once per
request, much later (after the nominal's patient backoff, ≈305 s), on a nominal
529 — not the wall-driven arrival rate this cap exists for. A walk onto a capped
last step therefore pays one uncapped attempt per request. Stated as an open
point in PR for #1505, not a silent hole.

## Mutation evidence (PR #1505)

Deleting the single `await waitForSlot(…)` in `acquireLastStepCapSlot` (admitting
every reservation at once) turns **C1** red (gap 13 ms vs ≥150 ms), **C3**'s
armed half red (3 ms vs ≥300 ms), **C5** red (the departed client paid one
upstream call: `calls.s1` 2, expected 1), **C7**'s control red (its arrival
after the first non-probe waited 2.77 ms, expected ≥800 ms) and **C8** red (its
upstream was hit 4.87 ms after the first, expected ≥800 ms — no wait was paid),
while C2 (bound), C4 (refusal) and C6 (kill switch) stay green — **13 pass /
5 fail** on bun 1.4.2. The module was restored from a byte copy and its git
blob hash is identical before and after (`8004e09e…`).

## Deployment note

`docker-compose.yml` carries the name (`compose-env-coverage.test.ts` requires
every env name read in non-test sources to be injected or exempt). On a
compose-deployed container the value is fixed at create time: arming or changing
the parameters needs a **drained recreate**; only the `0`/`none`/`off` kill
switch moves without one. `claudish-drain.ps1`'s #716 armed-cascade guard reads
an explicit role-only list (`CLAUDISH_FAILOVER_(OPUS|SONNET|HAIKU|FABLE)`) and is
therefore blind to this knob by design — a cap is runtime policy, not an armed
cascade; a Pester pin holds that (`claudish-drain.Tests.ps1`).

# #1667 — the Codex weekly bucket, read on every served response (grain 1, 2026-12-12)

**An observer, not a policy.** When the OpenAI **weekly** subscription bucket is
exhausted, the Codex backend keeps answering `200` and bills the **purchased
(permanent) credits** instead. Every `cx@` response already says so in its
headers — the ones `claudish quota codex` parses — but the serving path read
none of them. Reported on the hub 11–12/12: the weekly bucket at 0 % from the
evening until its reset (~12/12 03:55Z), about **860 credits an hour** leaving
the balance (22 486 at 19:37Z → 16 806 at 02:13Z), and nobody saw it until the
console was read by hand.

Grain 1 reads the headers, keeps the last reading per account and says so out
loud. **It decides nothing**: no route, no refusal, no skip, no mark. What to
do WHILE the bucket is exhausted is **grain 2 — the user's decision first, no
code before the answer** (candidates a/b/c in the issue). There is no kill
switch: nothing about a request changes, and the only output is what follows.

## Where it reads

`OpenAICodexTransport` wraps the **fetch** of every `cx@` request
(`enqueueRequest` and `gateRequest`), so the reading is taken on **every
upstream response**: the 200 that is served, a 429 the ladder retries, a
liveness probe's answer. Headers only, synchronous, before any `Response` is
rebuilt around the body; it cannot fail the request. The account a reading
belongs to is the one the request authenticated as (its `chatgpt-account-id`).

## The `/health` field

```json
"codexUsage": {
  "accounts": [
    { "slot": 1, "weeklyUsedPercent": 100, "weeklyResetAt": 1797047700,
      "creditsBalance": 16806, "creditsHasCredits": true,
      "exhausted": true, "observedAtMs": 1797041580000 }
  ]
}
```

- **Always present.** `"accounts": []` means *this process has served no Codex
  response yet* — which is how a build that carries the field is told from one
  that does not. A relay sidecar in NOMINAL mode never talks to Codex, so its
  list stays empty: **the reading an operator wants is the hub's**.
- One entry **per account**, in first-seen order. `slot` is a 1-based ordinal —
  the only per-account label that ever leaves the process.
- `weeklyUsedPercent` is the `used-percent` of the window whose
  `x-codex-<slot>-window-minutes` is 10080. The backend moves it: `secondary` on
  12/12, `primary` on the hub on 21/12 with `secondary` empty (0 minutes). A
  response without lengths is read the old way (`secondary`). `weeklyResetAt` is
  epoch **seconds**, as the header gives it. `exhausted` means **100 % used**.
- Numbers and booleans only — **never a token, never an account id**: the state
  is keyed by a digest of the account id, so the id is not even held.
- A field is **omitted while unknown, never guessed**. `observedAtMs` says how
  old the reading is: no `cx@` response, no refresh.
- A missing or unparsable header **changes nothing, per field** — the last
  known value of that field stands.

## The console lines (countable in `docker logs`)

```text
[CodexUsage] weekly-exhausted slot=1 weekly=100% reset=2026-12-12T03:55:00.000Z credits=16806
[CodexUsage] credits-balance slot=1 weekly=100% reset=2026-12-12T03:55:00.000Z credits=16246
[CodexUsage] weekly-restored slot=1 weekly=12% reset=2026-12-19T03:55:00.000Z credits=16806
```

| grep | counts |
|---|---|
| `grep -F '[CodexUsage] weekly-exhausted'` | the entries into exhaustion — **one line per transition** |
| `grep -F '[CodexUsage] weekly-restored'` | the exits |
| `grep -F '[CodexUsage] credits-balance'` | the balance **once an hour while exhausted** |
| `grep -o 'credits=[0-9.]*'` on those | the balance over time — the burn rate is the slope |

- One line **per transition**. A first reading that is already exhausted **is**
  announced (the bucket is spent now); a first reading that is fine says
  nothing.
- The state is **per process**: a restart into an exhausted bucket (every
  nightly watchdog restart) writes one `weekly-exhausted` again. Date the lines
  with `docker logs -t`, and read a count as *transitions since start*.
- The hourly balance **rides a served response**; it is not a timer. No `cx@`
  response for three hours, no balance line — and nothing billed.
- The balance line carries **neither transition token**, so a transition grep
  counts transitions only.

## Reading it after a deploy

```sh
curl -s http://<hub>:3000/health | jq .codexUsage          # from the LAN
docker logs claudish-proxy --since 24h 2>&1 | grep -F '[CodexUsage]'   # on the hub's host
```

On a NOMINAL sidecar the field is `{"accounts": []}` and the grep is empty —
by design; read the hub.

## What is measured, and what is not

- **Measured** (bun 1.3.13, this seat): the parser, the detector, the transport
  wiring and the `/health` route — **41 pins** in three files, **8 mutants
  killed** (detector ×3, hourly interval, per-field memory, transport wiring,
  `/health` wiring, account privacy), each applied with its own hash and the
  source restored byte for byte.
- **Not measured**: the header sets the tests run on are **not a wire
  recording**. Their names and shapes are those `claudish quota codex` parses,
  their values those #1667 reported from the hub. The live read on the hub after
  deploy is the first contact between this parser and the real backend's
  headers. A value the parser cannot read shows there as an **omitted field**
  (fail open), never as a wrong number.

## The sibling on the native lane: Anthropic's subscription gauges (#1876)

`anthropicUsage` on `/health` is the same kind of field for api.anthropic.com:
`windows.5h` / `windows.7d` (`utilization` as a fraction, `resetAt` epoch
seconds), `status`, `representativeClaim`, and `readAtMs` per field. One entry
per **access token**, not per login — a token is renewed several times a day,
so one machine can hold several entries: **take the one with the newest
`readAtMs`**. An entry nobody has read for more than 12 h leaves the list, and
its `slot` is never reused.

```sh
curl -s http://<hub>:3000/health | jq .anthropicUsage          # from the LAN
docker logs claudish-proxy --since 24h 2>&1 | grep -F '[AnthropicUsage]'   # on the hub's host
```

# #1973 / #1982 — the plain route: a full candidate is passed, and a detour expires (2026-12-24)

The plain route is the bare-name `FallbackHandler` chain (on the hub:
`local-agent` = the local engine → GLM → DeepSeek). Two grains share its one
success block:

- **#1973 — a full candidate is passed, not credited.** A NON-LAST candidate
  whose endpoint has reached `maxConcurrency` waits at most
  `CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS` (the #431 bound, default 2 s) for a
  slot, then the route tries the next candidate. Only the queue's own expiry
  advances — a `busy` skip whose detail carries the `wait=<n>ms` token; a z.ai
  `1302` and the #654 budget synth keep their own path. A success reached after
  a busy advance does NOT move the preference (`if (!busyAdvanced)`): the route
  must not leave the local engine for good on an overflow minute. The LAST
  candidate keeps the unbounded FIFO — under an outer caller's bound when there
  is one, which the route restores before returning.
- **#1982 — the preference is a detour with a lifetime.** `lastSuccessIndex`
  used to move to whichever candidate served last, and nothing brought it back:
  after ONE failure of the first candidate every later request started at the
  second. Now a preference for a candidate other than the first expires
  `CLAUDISH_ROUTE_PRIMARY_RETRY_MS` after it was TAKEN or moved (default
  600000 ms, `0` = the old permanent preference, read per request). It is never
  renewed by later successes on the already-preferred candidate.
- **The cross — one probe per period.** At expiry ONE request takes the probe:
  the stored preference stays where it is and the period restarts at the take,
  so a request arriving while the probe is in flight starts at the preferred
  candidate instead of paying, with every other request, a first candidate that
  is full or hangs. What the probe's own outcome moves is its WIN: the first
  candidate serving puts the preference back on the first. A probe the first
  candidate does not win leaves the preference where it is BY THAT OUTCOME —
  a full first candidate (#1973) leaves it for the restarted period, and a
  first candidate that FAILED leaves the rest of the walk to move it, like
  any request's. Other requests keep moving the preference while a probe is
  in flight, and the win still wins over them (#1989, next).
- **#1989 — the preference is a compare-and-set.** A success writes the
  preference only while the request still holds the preference it found on
  arrival. A request already in flight when the probe was won — one that
  started on the preferred candidate and succeeds there, or that failed there
  and was served by a third candidate — carries older news: its success lands
  after the return and used to undo it for one more period. ONE exception: the
  first candidate serving always puts the preference back on the first, even
  when another request moved it while the probe was in flight — the latest
  news about the candidate the route wants.

One countable line names the return, per probe:

```sh
docker logs claudish-proxy --since 24h 2>&1 | grep -F 'returning to'   # … (#1982)
```

Pins: `packages/cli/src/handlers/fallback-handler-busy-advance.test.ts`
(P1–P6, R1/R2/P5, F1–F3 = the outer bound left in place) and
`packages/cli/src/handlers/fallback-handler-primary-retry.test.ts` (pins 1–5,
X1 = the cross of both grains, X2 = one probe per period, X3/X4 = an in-flight
request does not undo the return, X5 = the probe's win wins — #1989;
S1/N1/N2 = the sequential move, the refused write that re-anchors nothing and
the busy advance read before the first-candidate exception — the follow-ups
of the #1996 review).


/**
 * Failover — role-level model substitution as a transitive cascade of degradations,
 * with explicit onset + recovery notices.
 *
 * This is NOT `FallbackHandler` (handlers/fallback-handler.ts). That one swaps
 * *providers* for the *same* model when a provider is unhealthy — a transport
 * concern. This one swaps the *model itself* for a whole role (opus/sonnet/haiku/fable)
 * when the nominal model's budget is exhausted — a subscription concern.
 *
 * Each role has an ORDERED CASCADE of substitutes, `>`-separated in env. Walls are
 * per PROVIDER BUCKET (#275): a refusal walls the meter the refusing nominal draws
 * on, and only requests whose own nominal sits in a walled bucket divert — the
 * maxing of one provider never contaminates another role's healthy nominal.
 *
 *   CLAUDISH_FAILOVER_OPUS=qwen-token-plan@qwen3.8-max>gc@glm-5.2>deepseek@deepseek-payg
 *   CLAUDISH_FAILOVER_OPUS_LABEL=Qwen 3.8 Max>GLM-5.2>DeepSeek PAYG
 *   CLAUDISH_FAILOVER_OPUS_DIRECTION=degraded>degraded>improved
 *
 * "Opus → Qwen 3.8 → GLM" is nominal-tier cascade behaviour, not a set of special
 * routes: when the nominal walls, serve step 0; when step 0 ALSO walls, serve step
 * 1; and so on. A single value (no `>`) is a 1-step cascade — the historical config
 * parses unchanged. The last step (typically PAYG) is always served when everything
 * above it is down: a pay-per-use target should not wall, and its real error beats a
 * synthetic one.
 *
 * Per-step TTL with exponential backoff (BACKOFF_MS) avoids re-probing a weekly wall
 * every 10 min (Qwen: ~6 probes over 6 days) while GLM's rolling 5h window self-heals
 * (10m+30m+1h+4h ≈ 5h30 lands a probe right after it restarts). Step-failure state is
 * deliberately INDEPENDENT of the role-level auto-arm TTL: the 10-min nominal re-probe
 * cycle must not re-probe a weekly-walled step every time it fires.
 *
 * Two notices, two moments (the user's mandate 2026-08-12):
 *  - Moment of failover/recovery (streaming, once per session per resolved depth): the
 *    substitute (or back-to-nominal) model reads its own prior turn starting with the
 *    notice, so it knows the capability delta and resumes its normal working scope.
 *  - Condensation (/compact, every time): re-injected because compaction rebuilds
 *    context and loses the prior notice. Onset persists while armed; RECOVERY persists
 *    RECOVERY_CONDENSATIONS times so the model can "corriger ses mémoires et se
 *    remettre en rythme nominal."
 *
 * Recovery detection = the auto-arm TTL probe. An armed role's auto-arm expires after
 * AUTO_ARM_TTL_MS; the next request serves nominal; if nominal answers, the role
 * transitions to RECOVERING and notices fire. Config-arms (operator-held) do not
 * self-probe — their recovery is operator-initiated. Now that NativeHandler propagates
 * upstream status (commit 30a974f), auto-arm works on Anthropic-native, so the
 * historical reason to config-arm Opus is gone — auto-arm is the default path and
 * Friday-03h-style resets self-detect.
 */

import { initLastStepRateCap, resetLastStepRateCapForTests } from "../handlers/shared/last-step-rate-cap.js";
import { stripNativeSubstitutionNoticeSegments } from "../handlers/shared/native-substitute-notice.js";
import { logStderr } from "../logger.js";
import { parseModelSpec } from "../providers/model-parser.js";

export type FailoverRole = "opus" | "sonnet" | "haiku" | "fable";

export const FAILOVER_ROLES: readonly FailoverRole[] = [
  "opus",
  "sonnet",
  "haiku",
  "fable",
] as const;

/** Which way the substitution moves capability, from the agent's point of view. */
export type FailoverDirection = "degraded" | "improved" | "lateral";

/** One substitution target within a role's cascade. */
export interface FailoverStep {
  /** Routing target, in any form `getHandlerForRequest` accepts. When this step
   * delegates to another role (#274), this holds the CONCRETE model currently
   * serving that role (its nominal if healthy, else the target of its own
   * resolved cascade step) — refreshed at every resolution. The dwell pin, the
   * notices and the routing log all read this field, so a role-step is always
   * announced and pinned by what it actually serves, never by the role name. */
  target: string;
  /** #274: set when this step was configured as `role:<r>` — a delegation to
   * another role rather than a model target. `target` then holds the resolved
   * concrete model (see above). */
  roleRef?: FailoverRole;
  /** Human label for the notice; defaults to the target string. */
  label: string;
  direction: FailoverDirection;
  /** Optional extra guidance appended to the notice line. */
  note?: string;
  /** Operator-declared reset time (CLAUDISH_FAILOVER_<ROLE>_RESET): while in the
   * FUTURE it CLOSES a HEALTHY step — never selected by the walk, never the
   * last-step fallback, and a dwell pin on it yields (#261; a closure gesture must
   * bite on a step that never failed, not only extend the backoff of a walled one).
   * A step that HAS failed is governed by its failure record's resetAt instead —
   * body-parsed wins over this config date at mark time (the live body knew
   * better); the two planes trade places only across a restart, whose
   * initFailover wipe leaves every step healthy. Once the date passes, the step is
   * probeable again, backoff deciding as for any other step. For walls whose body
   * carries no date (Mistral's subscription 402). */
  resetAt?: Date;
  /** #553 defect 2: this step is OUR OWN capacity (declared inline as a `!own`
   * suffix, e.g. `vllm-myia@swift-1.5-27b:8!own`). It cannot exhaust a credit, so a
   * NON-QUOTA failure benches it on the short capped ladder (30 s → 2 m → 5 m)
   * instead of the quota-sized one. A QUOTA-SHAPED refusal on an own step keeps the
   * default ladder (#553 pin 2): the classifier, not the declaration, owns quota
   * semantics. Absent = metered, the default ladder. */
  ownBackoff?: true;
}

export interface FailoverRule {
  role: FailoverRole;
  /** Ordered substitutes; index 0 is served first when the nominal walls. */
  steps: FailoverStep[];
}

/** A provider bucket currently walled (armed). Does not carry the resolved
 * step — that depends on the ROLE's per-step failure state, resolved on demand. */
export interface ArmedFailover {
  since: Date;
  /** The upstream error that armed the wall. */
  reason: string;
  /** How long THIS wall holds before the bucket's nominals are probed again
   * (#91 point 3: grows with each disarm→re-arm cycle while the wall holds). */
  ttlMs: number;
}

/** A role + the cascade step currently serving it. */
export interface ResolvedFailover {
  role: FailoverRole;
  step: FailoverStep;
  stepIndex: number;
}

interface StepFailure {
  count: number;
  lastFailure: Date;
  /** Effective reset time for this failure episode: body-parsed wins over the
   * config-declared step.resetAt. While set and in the future the FAILED step
   * stays skipped regardless of backoff — the wall cannot lift before its reset.
   * Once it passes, the step is probed again (a reset step must be consumed, not
   * avoided). Distinct from the config plane (#261): a future step.resetAt closes
   * even a HEALTHY step (count===0); this record's resetAt only extends the
   * backoff of a step that actually failed. */
  resetAt?: Date;
  /** #276: the LATEST failure was NON-quota — the STEP-ADVANCE class (the step is
   * broken or content-filtering; its provider's meter is NOT walled). Set only by
   * the proxy's non-quota fail-forward site. A dwell pin whose step died this way
   * yields WITHOUT re-pinning, so the session rejoins the general resolution and
   * returns to the nominal the moment its bucket wall expires — instead of riding
   * the next cascade step past a recovered nominal (measured 2026-09-28: a pinned
   * session sat on the PAYG tail for hours while the nominal sat healthy at 47%).
   * Absent = quota-class (or unmarked) — ordinary advancement, the pin re-pins at
   * the next step. The record is replaced whole on each mark, so the flag always
   * reflects the most recent death, never an older episode. */
  nonQuota?: true;
  /** #553 defect 2: the ladder this episode was marked under. Recorded at MARK time,
   * never re-derived at read time: whether a failure was quota-shaped is knowledge
   * the classifier had at that instant, and an `!own` step's 30-s bench must not be
   * re-judged with the 10-min quota ladder (which would silently keep it benched
   * ten times longer than it was marked for). Absent = default ladder. */
  own?: true;
  /** #1883: the refusal named a wall that is a SHORT ROLLING WINDOW
   * (`namesShortWindow`, "your 5-hour usage limit"). Such a wall lifts within hours,
   * so its record never sits on a rung above the first one (`stepTtlMs`) and never
   * climbs the ladder (`markStepFailed`). A reset time the body or the operator names
   * still extends the bench. Recorded at MARK time, as `own` is, and for the same
   * reason. Absent = ordinary ladder. */
  shortWindow?: true;
  /** #2064: the same concrete model answered another request — a role's nominal, another
   * cascade's step — on an attempt that STARTED after this mark
   * (`noteConcreteServed`). The refusal described a meter, and that meter is open
   * again: the record stays benched for the first rung only (`stepTtlMs`), and the
   * next refusal is a new wall (`nextEpisodeBase`). Quota marks only, and never one
   * that carried a reset date still ahead. The record is replaced whole on each mark,
   * so the flag never outlives the mark it qualifies. */
  servedSince?: true;
  /** #331: the CONCRETE target this failure was recorded against. For a
   * `role:` step the backoff measures one concrete the delegation happened to
   * resolve to — the delegation itself may have since ADVANCED (the target
   * role's own resolution moved on), and freezing the step for that old
   * concrete's wall kept a role with no other path dead up to the 24 h cap
   * while the target served healthily (hub po-2025, 2026-10-04: `haiku[1]` =
   * `role:sonnet`, 408 walls, TTL escalated to 1440 min). While set and the
   * delegation still resolves to THIS concrete, the TTL binds; once
   * `resolveRoleStep` yields a different concrete the step is probeable again.
   * For model steps the field is inert (their TTL is about the step itself —
   * a model step's target never moves). Absent = binds (a record without a
   * concrete — the pre-#331 shape — keeps the freeze; conservative). Every
   * proxy-side mark carries it since #331, the #263 revisit re-mark included. */
  concrete?: string;
  /** #1124: this bench was placed by WALK-MARK — a step's OWN plan wall, met
   * during the one-shot overload/1302 walk while the NOMINAL sat healthy. The
   * nominal's next success says nothing about that other meter, so the record
   * SURVIVES `resetAllStepFailures` while its TTL still binds. Until this flag
   * it did not: every nominal success erased it, often seconds after it was
   * written, and the next walk re-paid the dead round-trip (hub 27/11: Kimi's
   * and Qwen's refusals tracked GLM's 1302 volume hour by hour, and fell to a
   * handful only while the glm bucket itself was walled, so that the reset was
   * withheld). Absent = an ordinary mark (armed cascade, step advance), reset
   * on nominal recovery exactly as before (#91/#294). The record is replaced
   * whole on each mark, so the flag always describes the most recent death: an
   * armed death of the same step rewrites it without the flag. */
  walkMark?: true;
  /** #1826: this record was ERASED by `resetAllStepFailures` while it still
   * carried a mark. The reset fires for ANY nominal success of the role, and
   * each time an auto-arm's TTL elapses there is a gap of a few seconds
   * (`DISARMED … → probing nominals`) in which no bucket wall is live: a
   * sibling bucket's success, or one lucky probe, then wipes an ARMED episode's
   * records while its steps are still dead. Wiped to a bare `{ count: 0 }` the
   * record read as "never failed": `resetStepSuccess` returned on `count === 0`,
   * so the step's next successes never wrote the #619 stamp and the sessions
   * pinned deeper rode the PAYG tail until idle (hub 20/12 04:07→05:31Z: 8 pins
   * held ~1 h 25 after step 2 served again; 697 PAYG requests). Non-binding by
   * construction — `count` is 0, every TTL reader treats the step as healthy —
   * it restores the EVIDENCE path only. `erasedCount` keeps the ladder count of
   * the erased mark, so a failed re-probe after the gap climbs instead of
   * restarting at rung 1 (the #1631 rule, one plane over). Cleared by the step's
   * OWN success, as any record. Absent = ordinary record. Kill switch:
   * `CLAUDISH_FAILOVER_GAP_STAMP=0` leaves none and honours none. */
  gapErased?: true;
  /** #1826: the ladder count of the mark `resetAllStepFailures` erased (see
   * `gapErased`). Read only while `gapErased` is set. */
  erasedCount?: number;
}

interface RecoveryState {
  since: Date;
  /** Condensation notices remaining before recovery clears. */
  remaining: number;
  prevLabel: string;
  prevDirection: FailoverDirection;
  prevStepIndex: number;
  /** Sessions that already got the one-time stream recovery notice. */
  notifiedSessions: Set<string>;
}

/** Parsed once at module load; re-read only by resetFailoverForTests(). */
let rules = new Map<FailoverRole, FailoverRule>();
let autoArmEnabled = false;
/**
 * True once initFailover() (or the read-only ensureFailoverRulesLoaded()) has
 * parsed the environment in this process. Lets the #985 status surface answer
 * "were the cascade rules ever loaded here?" without poking `rules` internals.
 */
let rulesLoaded = false;

// ─── #275: per-model maxing, provider-scoped contagion ─────────────────────────
// Walls used to be keyed by ROLE: any member's refusal (Sol's weekly wall, a native
// claude-sonnet 429) exiled EVERY request of that role — including those whose own
// nominal (z.ai GLM at 47% credit remaining) was perfectly healthy. Measured
// 2026-09-28 on the hub: two arms keyed `sonnet` off `gpt-6-sol` and the whole
// fleet walked Mistral(402)→Kimi(403)→DeepSeek while z.ai served nothing.
//
// The operator ruling: maxing is a property of the MODEL'S PROVIDER BUCKET — the
// meter — and NOTHING else. A qualifying refusal while serving model M walls
// bucket(M); only requests whose own resolved nominal sits in a walled bucket
// divert to THEIR role's cascade (marche 1, never the nominal — see #274). The
// OpenAI Pro plan exhausting walls `openai-codex` (Sol AND astra divert, across
// roles); the GLM Coding 5h window walls `glm-coding`; it never reaches a healthy
// `glm-coding`-nominal request through the sonnet role.

/** Prefix of the bucket a native-lane target draws on. The native meter is the
 * CLIENT's Anthropic credential (the proxy holds none), so native buckets are
 * PER MODEL — `anthropic-native/<model>` — never one shared native bucket: a
 * native sonnet 429 bills a different client credential than native opus. */
export const NATIVE_BUCKET = "anthropic-native";
/** Legacy/test bucket: a wall on `*` diverts the role regardless of nominal
 * (the pre-#275 role-wide arm, still what `armFailover(role, reason)` creates). */
export const LEGACY_ROLE_WIDE_BUCKET = "*";

/** The per-model bucket of a native-lane target (see NATIVE_BUCKET). */
export function nativeBucketFor(model: string): string {
  return `${NATIVE_BUCKET}/${model}`;
}

/** The request-side half of #275: which meter does this nominal target draw on?
 * Pure decision core of proxy-server's `nominalBucketOfModel`, extracted so the
 * derivation is testable without booting the proxy (PR #277 review). Mirrors
 * step 2c of `getHandlerForRequest` EXACTLY — the two must not drift, or a wall
 * arms on a bucket no request ever resolves to:
 *  - an explicit target (`provider@model`, legacy prefix, URL) buckets on its
 *    CANONICAL provider name — parseModelSpec resolves shortcuts (`gc@` →
 *    `glm-coding`, `cx@` → `openai-codex`, `or@` → `openrouter`), the same
 *    vocabulary `route()` emits for bare names: one meter, one bucket, whatever
 *    the spelling;
 *  - a bare name that parseModelSpec classifies native-anthropic (`claude-*`,
 *    any unmapped bare name) stays on the native lane UNLESS a user-authored
 *    routing override claims it (#3401) — `route()` is never consulted, so a
 *    hub without an Anthropic key cannot mis-bucket it `openrouter`;
 *  - anything else is the routing chain's decision: `route()` (credential-
 *    filtered) names the primary provider, and that is the bucket.
 */
export type NominalBucketDecision = { bucket: string } | { routeModel: string };

export function classifyNominalBucket(
  target: string,
  userRoutingOverride: (model: string) => boolean
): NominalBucketDecision {
  const parsed = parseModelSpec((target || "").trim());
  if (parsed.isExplicitProvider) return { bucket: parsed.provider };
  if (parsed.provider === "native-anthropic" && !userRoutingOverride(parsed.model)) {
    return { bucket: nativeBucketFor(parsed.model) };
  }
  return { routeModel: parsed.model };
}

/** Last-resort bucket for a target the routing chain could not resolve (route()
 * returned no plan). Canonicalized through parseModelSpec like
 * classifyNominalBucket, with the vendor prefix as the only signal left for the
 * unknown `vendor/model` form. */
export function providerBucketOf(target: string): string {
  const t = (target || "").trim();
  const parsed = parseModelSpec(t);
  if (parsed.isExplicitProvider) return parsed.provider;
  if (parsed.provider === "native-anthropic") return nativeBucketFor(parsed.model);
  if (parsed.provider === "unknown") {
    const slash = t.indexOf("/");
    return slash > 0 ? t.slice(0, slash) : nativeBucketFor(parsed.model);
  }
  return parsed.provider;
}

/** Walled provider buckets (auto-arms; TTL-expiring). Config-arms live separately
 * in configArmedRoles — they are operator-held and never self-clear. */
const walled = new Map<string, ArmedFailover>();
/** Roles armed by CLAUDISH_FAILOVER_ACTIVE — divert regardless of bucket. */
const configArmedRoles = new Set<FailoverRole>();
/** `role@machine` pieces of CLAUDISH_FAILOVER_ACTIVE — divert that role only for
 * requests whose X-Claudish-Machine names the machine (lowercased). Operator-held
 * like configArmedRoles; the route turns a match into a `machine:<name>` bucket
 * (machineArmBucket), so every downstream decision keys on it unchanged. */
const configArmedMachines = new Map<FailoverRole, Set<string>>();
const MACHINE_BUCKET_PREFIX = "machine:";

/** #1490 — CLAUDISH_MACHINE_NOMINAL: `<role>@<machine>=<target>` pieces, role →
 * machine (lowercased, like every machine key on the request side) → the target
 * that machine's requests resolve to as the role's nominal. An operator-held
 * ROUTING choice, not an arm: the override serves as that machine's own nominal
 * (unannounced — it is not a substitution), and the role's fleet nominal becomes
 * its first substitute when the override's bucket walls. No other machine sees
 * it, and no cascade step is rewritten. */
const machineNominals = new Map<FailoverRole, Map<string, string>>();

/** #693 — CLAUDISH_FAILOVER_STEP_EXCLUDE: per-machine step exclusions, keyed
 * `${role}|${machine}` → indexes that machine's requests must never serve.
 * The mandate shape: ONE global cascade per role stays the source of truth
 * (every index-keyed record — dwell pins, step failures, recovery stamps —
 * keeps its meaning), and a machine subtracts the steps it must not draw on
 * (hub 2026-10-25: ai-01's ~330k-token condensation prompts must not spill
 * onto the local engine's KV budget when the haiku nominal walls). An
 * exclusion NEVER renumbers: indexes stay in the global list's space. */
const stepExclusions = new Map<string, Set<number>>();
/** Per-step failure counters, per role. Independent of the bucket-wall TTL: the
 * cascade steps are shared targets, their walls are facts about the STEP, not
 * about whichever nominal diverted onto it. */
const stepFailures = new Map<FailoverRole, StepFailure[]>();
/** (role|bucket) pairs that just returned to nominal — emitting recovery notices. */
const recovering = new Map<string, RecoveryState>();
/** (role|bucket) → the cascade step that pair was last seen serving while its
 * bucket was walled. Replaces the old per-role pendingRecovery: recovery is now
 * knowable per (role, bucket), and the wall expiry itself no longer sees the role. */
const servedUnderWall = new Map<string, { label: string; direction: FailoverDirection; stepIndex: number }>();
/**
 * Sessions that have already received the "moment of failover" stream notice, per
 * (role|bucket), mapped to the set of depth MARKS they were notified at. Re-notify
 * when the resolved step CHANGES (Qwen→GLM mid-session) so the agent recalibrates
 * to the new substitute. Cleared on wall TTL expiry (a fresh episode re-notifies)
 * and on full reset. Condensation notices are independent of this map.
 *
 * #1522: a mark carries its NAMESPACE — an armed depth is `N`, a walk depth is
 * `walk:N`. They describe different facts with different lifetimes ("this request
 * only, no failure state recorded" against "this bucket is walled"), so a walk
 * must never consume the armed notice at the same depth. Measured in the review:
 * the nightly 1302 ladder walks to step 0, the 5 h wall then arms that same step
 * for the same session, and the persistent substitution went unannounced. The
 * per-(role|bucket) key is unchanged, so wall-expiry cleanup still matches.
 */
const notifiedSessions = new Map<string, Map<string, Set<string>>>();

function roleBucketKey(role: FailoverRole, bucket: string | undefined): string {
  return `${role}|${bucket ?? LEGACY_ROLE_WIDE_BUCKET}`;
}

const AUTO_ARM_TTL_MS = 10 * 60 * 1000;
/** #91 point 3: the re-probe TTL grows while the wall holds. A flat 10-minute
 * disarm/re-arm cycle flips the serving model ~6×/hour for the whole duration of
 * a wall (measured on the hub: 107 arms ≈ 214 model transitions per 24 h), cold
 * prompt-cache on BOTH ends each time. Steps: 10 m → 20 m → 40 m, capped. */
const ARM_TTL_STEPS_MS = [AUTO_ARM_TTL_MS, 20 * 60_000, 40 * 60_000];
/** Cap of the bucket-wall TTL ladder (40 min). Exported as the documented
 * defensive ceiling for the #409 retry-after horizon: the longest the proxy
 * can ever sit on a walled bucket without re-probing it. */
export const ARM_TTL_MAX_MS = ARM_TTL_STEPS_MS[ARM_TTL_STEPS_MS.length - 1];
const RECOVERY_CONDENSATIONS = 3;
/** Safety TTL: clear recovery even if no compactions fire to decrement it. */
const RECOVERY_MAX_MS = 60 * 60 * 1000;
/** Per-step probe backoff: ~10m, 30m, 1h, 4h, then a 24h cap. */
const BACKOFF_MS = [10 * 60_000, 30 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000];
/** #553 defect 2: the ladder for a step declared `!own` — our own capacity.
 * Such a step cannot exhaust a credit, it saturates or is down, and RETRYING IT IS
 * FREE: the cost of under-benching is one fast-failing request, the cost of
 * over-benching is paid traffic diverted to `role:sonnet`. So the ladder is short
 * and capped (30 s → 2 m → 5 m): a sustained outage re-probes every 5 min at most,
 * which also answers the announced-maintenance case without any window plumbing —
 * the bench can never outlive the window by more than one rung. Measured input
 * (ai-01:vllm, 19→20/10): each 502 was a real engine restart under KV saturation,
 * and the 10-min first rung of the quota ladder sent the whole haiku lane to the
 * paid steps for 10 minutes per episode. */
const OWN_BACKOFF_MS = [30_000, 2 * 60_000, 5 * 60_000];

// ─── #91: grace before arming ──────────────────────────────────────────────────
// One transient refusal used to exile the role for a full AUTO_ARM_TTL_MS and
// flip the serving model twice (cold prompt cache at both ends). For this fleet
// a brief stall is cheaper than a silent provider switch, so arming now needs
// CLAUDISH_FAILOVER_ARM_AFTER consecutive qualifying refusals (1 restores the
// pre-#91 arm-on-first-refusal), and a 429 naming a SHORT retry delay never
// counts at all — a wall speaks in hours, a burst says seconds.

/** Consecutive qualifying nominal refusals required before arming. >= 1. */
let armAfterRefusals = 2;
/** Try a UTC+8 reading of a bare `reset at YYYY-MM-DD HH:mm:ss` body when the UTC
 * reading fails the plausibility guard (Z.AI emits that form in Asia/Shanghai).
 * The guard still judges the shifted value — kill switch, default on. */
let resetTzCandidates = true;
/** #875: a wall whose refusal names a future reset that falls INSIDE the arm TTL
 * lifts at that reset (+ WALL_RESET_MARGIN_MS) instead of at the ladder step — so
 * a wall re-armed 47 s before a 5-hour window reopens no longer benches the nominal
 * for 40 more minutes. Shorten only, never lengthen: the ladder stays the defensive
 * ceiling and keeps its early probes (a window can reopen BEFORE its announced
 * time, e.g. on a manual quota reset). Kill switch, default on. */
let wallTtlFromReset = true;
/** Slack after an announced reset before the wall lifts: absorbs the provider's
 * clock running a little behind ours, so the probe does not land just before. */
const WALL_RESET_MARGIN_MS = 30_000;
/** When > 0, an under-threshold refusal waits this long and retries the NOMINAL
 * once inside the same request before surfacing the 429. 0 = off (default). */
let armGraceMs = 0;
/** A retry-after below this is a burst, never a wall. Tunable, 120 s start. */
let armRetryAfterCeilingMs = 120_000;
/** #91 point 4: minimum time a session keeps its resolved cascade step, so an
 * in-flight conversation cannot flip providers mid-work (each flip = cold
 * prompt-cache at both ends). 0 disables the per-session dwell. */
let sessionDwellMs = 600_000;
/** #2080: how long a session leaves a step that answered "busy" before trying
 * it again (CLAUDISH_FAILOVER_BUSY_HOLD_MS). Fixed from the skip, never
 * sliding. 0 = the pre-#2080 dwell pin at the successor. */
let busyHoldMs = 120_000;
/** Dwell recovery: how long a VERIFIED nominal recovery (a real request served
 * by the nominal, not a TTL expiry that merely starts a probe) must hold before
 * live dwell pins yield back to it. Bounds the oscillation cost of an
 * intermittent wall's isolated success to one provider switch per arm cycle. */
let recoveryGraceMs = 120_000;
/** Minimum time between verified recovery yields for one role/session. 0 = off. */
let recoveryYieldCooldownMs = 0;
/** Run of consecutive qualifying nominal refusals, per bucket (#91 gate). All the
 * nominals of a bucket draw on the same meter, so every refusal through it — from
 * any role — counts toward the same wall. */
const nominalRefusals = new Map<string, { count: number; lastAt: number }>();
/** #91 point 3: TTL-expiry disarms per bucket that led back to an arm (the wall
 * still held). Grows the NEXT wall's TTL; reset by any nominal success. */
const armTtlEscalation = new Map<string, { disarms: number; lastDisarmAt: number }>();

/** TTL for a fresh wall of `bucket`: base, or the escalated step when the previous
 * disarm re-armed (wall still up). A re-arm more than ARM_TTL_MAX_MS after the
 * last disarm is a fresh episode — the escalation decayed. */
function armTtlFor(bucket: string): number {
  const esc = armTtlEscalation.get(bucket);
  if (!esc || Date.now() - esc.lastDisarmAt > ARM_TTL_MAX_MS) return ARM_TTL_STEPS_MS[0];
  return ARM_TTL_STEPS_MS[Math.min(esc.disarms, ARM_TTL_STEPS_MS.length - 1)];
}

function parseDirection(raw: string | undefined): FailoverDirection {
  const v = (raw || "").trim().toLowerCase();
  if (v === "improved" || v === "degraded" || v === "lateral") return v;
  // Unknown or unset: "degraded" is the safe default. Announcing a downgrade that
  // turned out to be an upgrade is harmless; the reverse makes the agent over-trust
  // a weaker model.
  return "degraded";
}

/** #553 defect 2: the inline step classes a routing target may carry. */
const STEP_CLASSES = ["own"] as const;
type StepClass = (typeof STEP_CLASSES)[number];

/**
 * #553 defect 2: split an inline step class off a routing target. The class sits at
 * the END of the token — `vllm-myia@swift-1.5-27b:8!own` → target `vllm-myia@…:8`,
 * class `own` — and is stripped BEFORE the `provider@model[:concurrency]` grammar
 * parses, so nothing downstream ever sees it (pin: concurrency still parses to 8).
 *
 * An UNKNOWN class warns and is still stripped: leaving `!fast` in the target would
 * route to a model name that does not exist and surface as a provider error far from
 * its cause. The declaration is rejected loudly, the target stays routable.
 */
function splitStepClass(raw: string, role: FailoverRole, idx: number): { target: string; cls?: StepClass } {
  const m = /^(.*?)!([A-Za-z0-9_-]+)$/.exec(raw.trim());
  if (!m) return { target: raw.trim() };
  const cls = m[2].toLowerCase();
  if (!(STEP_CLASSES as readonly string[]).includes(cls)) {
    logStderr(
      `[Failover] ${role}[${idx}]: unknown step class '!${m[2]}' — ignored, the step keeps the default backoff ladder. Known classes: ${STEP_CLASSES.map((c) => `!${c}`).join(", ")}.`
    );
    return { target: m[1] };
  }
  return { target: m[1], cls: cls as StepClass };
}

/** Split a `>`-separated env value into trimmed non-empty steps. */
function splitSteps(raw: string): string[] {
  return raw.split(">").map((s) => s.trim()).filter(Boolean);
}

/** Split CLAUDISH_FAILOVER_<ROLE>_NOTE POSITIONALLY, like `_RESET`: a note
 * belongs to one step, and most steps carry none, so an empty entry is a
 * placeholder, never noise. `>Note for step 1` and `a>>c` must keep their
 * holes — filtering them (splitSteps) shifted every later note onto the wrong
 * step: `a>>c` displayed step 2's note on step 1. An empty entry reads as "no
 * note" at its own position. */
function splitStepNotes(raw: string): string[] {
  return raw.split(">").map((s) => s.trim());
}

/** #274: parse a `role:<r>` step reference. Returns the role when the raw step
 * is exactly that form (case-insensitive, trimmed); undefined otherwise — a
 * model target must never be misparsed as a delegation (models can contain
 * colons, e.g. `ollama@llama3.2:3`, but `role:` is unambiguous). */
function parseRoleRef(raw: string): FailoverRole | undefined {
  const m = /^role\s*:\s*(.+)$/i.exec((raw || "").trim());
  if (!m) return undefined;
  const role = m[1].trim().toLowerCase() as FailoverRole;
  return FAILOVER_ROLES.includes(role) ? role : undefined;
}

/**
 * #274 acyclicity guard: the delegation graph (role → roles it references via
 * `role:` steps) must stay acyclic — Sonnet's chain stays model-only by design,
 * so role-steps terminate there. A cycle is refused at LOAD time (never at
 * resolution): the config is dropped with a loud log rather than letting a
 * recursive resolution loop forever at runtime. Self-reference is a cycle of 1.
 * Returns true when the graph is acyclic (no delegation path returns to `from`).
 */
function delegationAcyclic(
  from: FailoverRole,
  visiting: Set<FailoverRole>,
  refs: Map<FailoverRole, FailoverRole[]>
): boolean {
  if (visiting.has(from)) return false;
  visiting.add(from);
  for (const next of refs.get(from) ?? []) {
    if (!delegationAcyclic(next, visiting, refs)) return false;
  }
  visiting.delete(from);
  return true;
}

/** Parse CLAUDISH_FAILOVER_<ROLE>_RESET into per-step dates. Unlike labels, position
 * matters even for empty entries: ">2026-08-25T22:28:00Z" declares a reset for step 1
 * only — so empties must NOT be filtered out the way splitSteps does. Invalid entries
 * warn and fall back to undefined (no declared reset = probe per backoff, the safe default). */
function parseStepResets(raw: string | undefined, count: number, role: FailoverRole): (Date | undefined)[] {
  const out: (Date | undefined)[] = Array.from({ length: count }, () => undefined);
  if (!raw) return out;
  const parts = raw.split(">").map((s) => s.trim());
  for (let i = 0; i < count && i < parts.length; i++) {
    if (!parts[i]) continue;
    const d = new Date(parts[i]);
    if (isNaN(d.getTime())) {
      logStderr(
        `[Failover] ${role}: unparseable reset date '${parts[i]}' for step ${i} — ignoring. Want ISO 8601, e.g. 2026-09-01T00:00:00Z.`
      );
      continue;
    }
    out[i] = d;
  }
  return out;
}

function loadRules(env: NodeJS.ProcessEnv): Map<FailoverRole, FailoverRule> {
  // #553 defect 2 kill switch: `0` reverts every `!own` declaration to the default
  // ladder while the suffix stays parseable (nothing rewrites a production .env).
  const ownBackoffEnabled = (env.CLAUDISH_FAILOVER_OWN_BACKOFF || "").trim() !== "0";
  const rawTargets = new Map<FailoverRole, string[]>();
  for (const role of FAILOVER_ROLES) {
    const targets = splitSteps(env[`CLAUDISH_FAILOVER_${role.toUpperCase()}`] || "");
    if (targets.length > 0) rawTargets.set(role, targets);
  }
  // #274: collect the delegation graph and refuse a cyclic config at load —
  // resolution must be able to assume the graph terminates.
  const refs = new Map<FailoverRole, FailoverRole[]>();
  for (const [role, targets] of rawTargets) {
    // #553: the class suffix is stripped before the delegation form is read, or
    // `role:sonnet!own` would escape the acyclicity guard (pin 5 class 3).
    const r = targets
      .map((t, i) => parseRoleRef(splitStepClass(t, role, i).target))
      .filter((x): x is FailoverRole => x !== undefined);
    if (r.length > 0) refs.set(role, r);
  }
  const rejected = new Set<FailoverRole>();
  for (const role of rawTargets.keys()) {
    if (!delegationAcyclic(role, new Set(), refs)) {
      rejected.add(role);
      logStderr(
        `[Failover] ${role}: REFUSED — its 'role:' delegation forms a cycle (${[...(refs.get(role) ?? [])].join(", ")}). The delegation graph must stay acyclic; check CLAUDISH_FAILOVER_${role.toUpperCase()} and every role it delegates to.`
      );
    }
  }

  const out = new Map<FailoverRole, FailoverRule>();
  for (const role of FAILOVER_ROLES) {
    const targets = rawTargets.get(role);
    if (!targets || rejected.has(role)) continue;
    const key = `CLAUDISH_FAILOVER_${role.toUpperCase()}`;
    const labels = splitSteps(env[`${key}_LABEL`] || "");
    const directions = splitSteps(env[`${key}_DIRECTION`] || "");
    const notes = splitStepNotes(env[`${key}_NOTE`] || "");
    const resets = parseStepResets(env[`${key}_RESET`], targets.length, role);
    if (labels.length !== 0 && labels.length !== targets.length) {
      logStderr(
        `[Failover] ${role}: ${labels.length} labels vs ${targets.length} targets — padding with defaults. Check ${key}_LABEL.`
      );
    }
    const steps: FailoverStep[] = targets.map((rawTarget, i) => {
      const { target, cls } = splitStepClass(rawTarget, role, i);
      const ownBackoff = cls === "own" && ownBackoffEnabled;
      if (cls === "own" && !ownBackoffEnabled) {
        logStderr(
          `[Failover] ${role}[${i}]: '!own' declared but ignored — CLAUDISH_FAILOVER_OWN_BACKOFF=0 reverts every own step to the default backoff ladder.`
        );
      }
      const roleRef = parseRoleRef(target);
      return {
        // A role-step's target starts as the role keyword; the first resolution
        // replaces it with the concrete model actually serving that role. Until
        // then nothing routes to it (resolution always runs before serving).
        target: roleRef ?? target,
        roleRef,
        label: labels[i]?.trim() || target,
        direction: parseDirection(directions[i]),
        note: notes[i]?.trim() || undefined,
        resetAt: resets[i],
        ...(ownBackoff ? { ownBackoff: true as const } : {}),
      };
    });
    out.set(role, { role, steps });
  }
  return out;
}

/** Deployment-specific model-name → role aliases (CLAUDISH_FAILOVER_ROLE_MODELS),
 * so clients that request the nominal model by NAME (e.g. "glm-5.2", "MiniMax-M3")
 * instead of a role keyword ("claude-sonnet-4-6") still get cascade protection.
 * Pattern is a lowercased substring matched against the requested model. */
let roleAliases: { pattern: string; role: FailoverRole }[] = [];

/** Parse "pattern:role,pattern:role" — lowercase patterns, validated roles. */
function parseRoleAliases(raw: string): { pattern: string; role: FailoverRole }[] {
  const out: { pattern: string; role: FailoverRole }[] = [];
  for (const piece of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [patternRaw, roleRaw] = piece.split(":");
    const pattern = (patternRaw || "").trim().toLowerCase();
    const role = (roleRaw || "").trim().toLowerCase() as FailoverRole;
    if (!pattern || !FAILOVER_ROLES.includes(role)) {
      logStderr(
        `[Failover] Skipping malformed role alias '${piece}' — want "pattern:role" with role in ${FAILOVER_ROLES.join("/")}`
      );
      continue;
    }
    out.push({ pattern, role });
  }
  return out;
}

/**
 * (Re)read configuration from the environment and arm whatever
 * CLAUDISH_FAILOVER_ACTIVE names. Called once at proxy startup so the log line lands
 * next to the other startup banners; safe to call again in tests.
 */
export function initFailover(env: NodeJS.ProcessEnv = process.env): void {
  rules = loadRules(env);
  // #261: attest every config closure at startup — one line per step closed by a
  // future resetAt, the countable marker that the gesture bit. The 2026-09-25
  // closure ran invisibly (865 responses on a closed step, nothing in the log
  // said "closed"), which is exactly how an inert closure survives a weekend.
  for (const rule of rules.values()) {
    rule.steps.forEach((step, i) => {
      if (step.resetAt && Date.now() < step.resetAt.getTime()) {
        logStderr(
          `[Failover] CLOSED ${rule.role}[${i}] (${step.label}) until ${step.resetAt.toISOString()} — operator-declared reset; the step is not selected before that instant (#261).`
        );
      }
      // #553 defect 2: attest every own-capacity step at startup. A declared class
      // that silently failed to parse would look exactly like a metered step in the
      // log, and the defect this fixes was a bench length nobody could see.
      if (step.ownBackoff) {
        logStderr(
          `[Failover] OWN ${rule.role}[${i}] (${step.label}) — own-capacity step: non-quota failures bench it on the short ladder [${OWN_BACKOFF_MS.map((ms) => (ms < 60_000 ? `${ms / 1000}s` : `${ms / 60_000}min`)).join(", ")}] (#553).`
        );
      }
    });
  }
  roleAliases = parseRoleAliases(env.CLAUDISH_FAILOVER_ROLE_MODELS || "");
  autoArmEnabled = /^(1|true|yes|on)$/i.test((env.CLAUDISH_FAILOVER_AUTO || "").trim());
  rulesLoaded = true;
  walled.clear();
  configArmedRoles.clear();
  configArmedMachines.clear();
  // In-memory probe/recovery state does not survive a restart — start fresh.
  stepFailures.clear();
  recovering.clear();
  servedUnderWall.clear();
  notifiedSessions.clear();
  nominalRefusals.clear();
  armTtlEscalation.clear();
  dwellPins.clear();
  dwellYieldTombstones.clear();
  busyHolds.clear();
  recoveryYields.clear();
  nominalRecoveredAt.clear();
  stepRecoveredAt.clear();
  const parseIntEnv = (raw: string | undefined, fallback: number): number => {
    const n = Number.parseInt((raw || "").trim(), 10);
    return Number.isFinite(n) ? n : fallback;
  };
  armAfterRefusals = Math.max(1, parseIntEnv(env.CLAUDISH_FAILOVER_ARM_AFTER, 2));
  resetTzCandidates = (env.CLAUDISH_FAILOVER_RESET_TZ_CANDIDATES || "").trim() !== "0";
  wallTtlFromReset = (env.CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET || "").trim() !== "0";
  armGraceMs = Math.max(0, parseIntEnv(env.CLAUDISH_FAILOVER_ARM_GRACE_MS, 0));
  armRetryAfterCeilingMs = Math.max(0, parseIntEnv(env.CLAUDISH_FAILOVER_ARM_RETRY_AFTER_CEILING_MS, 120_000));
  sessionDwellMs = Math.max(0, parseIntEnv(env.CLAUDISH_FAILOVER_SESSION_DWELL_MS, 600_000));
  busyHoldMs = Math.max(0, parseIntEnv(env.CLAUDISH_FAILOVER_BUSY_HOLD_MS, 120_000));
  recoveryGraceMs = Math.max(0, parseIntEnv(env.CLAUDISH_FAILOVER_RECOVERY_GRACE_MS, 120_000));
  recoveryYieldCooldownMs = Math.max(0, parseIntEnv(env.CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS, 0));

  const activeRaw = (env.CLAUDISH_FAILOVER_ACTIVE || "").trim().toLowerCase();
  if (activeRaw && activeRaw !== "none") {
    for (const piece of activeRaw.split(/[,\s]+/).filter(Boolean)) {
      const at = piece.indexOf("@");
      const role = (at >= 0 ? piece.slice(0, at) : piece) as FailoverRole;
      const machine = at >= 0 ? piece.slice(at + 1) : null;
      // A second `@` (`haiku@m1@m2`, `haiku@m@`) would otherwise become a machine
      // name no X-Claudish-Machine header can ever carry — an arm that silently
      // never bites (#552 review).
      const flaw = !FAILOVER_ROLES.includes(role)
        ? "unknown role"
        : machine === ""
          ? "empty machine"
          : machine?.includes("@")
            ? "malformed machine"
            : null;
      if (flaw) {
        logStderr(`[Failover] Ignoring ${flaw} in CLAUDISH_FAILOVER_ACTIVE: '${piece}'`);
        continue;
      }
      const rule = rules.get(role);
      if (!rule) {
        // Armed but unconfigured is a config error the operator must see: it silently
        // means "no failover" exactly when one was intended.
        logStderr(
          `[Failover] '${role}' is listed in CLAUDISH_FAILOVER_ACTIVE but CLAUDISH_FAILOVER_${role.toUpperCase()} is not set — no substitution will happen for this role.`
        );
        continue;
      }
      if (machine) {
        let machines = configArmedMachines.get(role);
        if (!machines) {
          machines = new Set();
          configArmedMachines.set(role, machines);
        }
        machines.add(machine);
      } else {
        configArmedRoles.add(role);
      }
    }
  }

  // #693 — per-machine step exclusions. Parsed AFTER the cascade rules exist:
  // an entry is validated by matching a real step target (class suffix
  // already stripped at parse, comparison lowercased). A target that appears
  // in several roles' cascades is excluded in each — the honest reading of
  // "this step, for this machine".
  stepExclusions.clear();
  const excludeRaw = (env.CLAUDISH_FAILOVER_STEP_EXCLUDE || "").trim();
  if (excludeRaw) {
    const byTarget = new Map<string, { role: FailoverRole; index: number }[]>();
    for (const rule of rules.values()) {
      rule.steps.forEach((step, i) => {
        // A role-step's `target` is the bare role keyword ("sonnet") — index
        // its env form `role:sonnet` too, so an operator can exclude either
        // way with the text they actually have in the cascade variable.
        const keys = step.roleRef ? [step.target, `role:${step.roleRef}`] : [step.target];
        for (const raw of keys) {
          const k = raw.toLowerCase();
          const list = byTarget.get(k) ?? [];
          list.push({ role: rule.role, index: i });
          byTarget.set(k, list);
        }
      });
    }
    for (const piece of excludeRaw.split(",").map((s) => s.trim()).filter(Boolean)) {
      // LAST colon, not first: a delegation step target is itself
      // `role:sonnet` — the machine name (never colon-bearing) is the tail.
      const at = piece.lastIndexOf(":");
      const target = at >= 0 ? piece.slice(0, at).trim().toLowerCase() : "";
      const machinesRaw = at >= 0 ? piece.slice(at + 1).trim() : "";
      const machineList = machinesRaw.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      const flaw =
        at < 0 || !target
          ? "want '<stepTarget>:<machine>[,<machine>…]'"
          : machineList.length === 0 || machinesRaw.includes(":") || machinesRaw.includes("@")
            ? "no valid machine name (names carry no ':' or '@')"
            : null;
      if (flaw) {
        logStderr(`[Failover] Ignoring malformed CLAUDISH_FAILOVER_STEP_EXCLUDE entry '${piece}' — ${flaw}.`);
        continue;
      }
      const hits = byTarget.get(target);
      if (!hits) {
        logStderr(
          `[Failover] Ignoring CLAUDISH_FAILOVER_STEP_EXCLUDE entry '${piece}' — no cascade step matches '${target}'. Declared steps: ${[...byTarget.keys()].join(", ")}`
        );
        continue;
      }
      for (const m of machineList) {
        for (const { role, index } of hits) {
          const key = `${role}|${m}`;
          const set = stepExclusions.get(key) ?? new Set<number>();
          set.add(index);
          stepExclusions.set(key, set);
        }
      }
      logStderr(
        `[Failover] STEP-EXCLUDE ${hits.map((h) => `${h.role}[${h.index}]`).join("/")} '${target}' for ${machineList.join(", ")} — those machines' walks skip this step (#693).`
      );
    }
    // A machine whose exclusions cover EVERY step of a role can only misroute:
    // the walk would strand the request (the last-step fallback refuses an
    // excluded step). Refuse the config at load, loudly — the operator meant
    // one step too many.
    for (const rule of rules.values()) {
      for (const [key, indexes] of stepExclusions) {
        if (!key.startsWith(`${rule.role}|`)) continue;
        if (indexes.size >= rule.steps.length) {
          stepExclusions.delete(key);
          logStderr(
            `[Failover] STEP-EXCLUDE dropped for ${key.replace("|", "@")} — it named every step of the ${rule.role} cascade; a machine-stranding config is refused.`
          );
        }
      }
    }
  }

  // #1490 — per-machine role nominals. Parsed AFTER the cascade rules exist:
  // the accepted-piece line says whether the role has a cascade beneath it.
  machineNominals.clear();
  for (const piece of (env.CLAUDISH_MACHINE_NOMINAL || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const at = piece.indexOf("@");
    const eq = piece.indexOf("=");
    const role = at > 0 ? piece.slice(0, at) : "";
    const machine = at > 0 ? piece.slice(at + 1, eq > at ? eq : undefined).trim() : "";
    const target = eq > at ? piece.slice(eq + 1).trim() : "";
    // Same reading as CLAUDISH_FAILOVER_ACTIVE's own pieces (#552): a machine
    // carrying a structural character (`@`, `=`, `,`) or whitespace is a name no
    // header can ever carry — an override that silently never bites. The target
    // is the LAST field and an explicit `provider@model` is its normal shape, so
    // `@` is legal there; only what would split or end the piece is not.
    const structural = (s: string): boolean => /[\s,=@]/.test(s);
    const targetFlawed = (s: string): boolean => /[\s,=]/.test(s);
    const flaw = !FAILOVER_ROLES.includes(role.toLowerCase() as FailoverRole)
      ? "unknown role"
      : !machine || structural(machine)
        ? "malformed machine"
        : !target || targetFlawed(target)
          ? "malformed target"
          : null;
    if (flaw) {
      logStderr(
        `[Nominal] Ignoring malformed CLAUDISH_MACHINE_NOMINAL piece '${piece}' — ${flaw} (want '<role>@<machine>=<target>').`
      );
      continue;
    }
    const r = role.toLowerCase() as FailoverRole;
    const m = machine.toLowerCase();
    let machines = machineNominals.get(r);
    if (!machines) {
      machines = new Map();
      machineNominals.set(r, machines);
    }
    machines.set(m, target);
    logStderr(
      `[Nominal] machine override ${r}@${m} = ${target} — that machine's ${r} requests resolve here first; ${
        rules.has(r)
          ? `then the fleet nominal, then the ${r} cascade (#1490).`
          : `with NO ${r} cascade (CLAUDISH_FAILOVER_${r.toUpperCase()} is unset) — nothing beneath it (#1490).`
      }`
    );
  }

  // #1505 — the last-step throughput cap. Parsed AFTER the cascade rules exist:
  // an entry names the role's LAST step and is validated against it (any other
  // placement is refused here, with a stderr warning, and the proxy starts).
  // Disarmed by default: unset = zero entries, and the cascade loop's read is a
  // single null test. The kill switch (`=0`) is read per request by the module.
  initLastStepRateCap(env, {
    roles: FAILOVER_ROLES,
    stepsOf: (role) => rules.get(role as FailoverRole)?.steps,
  });

  if (configArmedRoles.size > 0 || walled.size > 0 || rules.size > 0) {
    const parts: string[] = [];
    for (const role of configArmedRoles) parts.push(`${role}→${describeResolved(role)}`);
    for (const [role, machines] of configArmedMachines) {
      for (const m of machines) {
        // #693: resolve WITH the machine so the banner shows the excluded walk
        // an armed machine's requests actually take.
        const { step } = resolveFailoverTarget(role, `${MACHINE_BUCKET_PREFIX}${m}`, undefined, m);
        parts.push(`${role}@${m}→${step ? step.label : "nominal"}`);
      }
    }
    for (const bucket of walled.keys()) parts.push(`${bucket}→walled`);
    const armedList = parts.length > 0 ? parts.join(", ") : "none";
    logStderr(
      `[Failover] configured=${rules.size} armed=[${armedList}] auto=${autoArmEnabled ? "on" : "off"}`
    );
  }
}

/** Human label for the step a role would resolve to right now (or "nominal"). */
function describeResolved(role: FailoverRole): string {
  const { step } = resolveFailoverTarget(role);
  return step ? step.label : "nominal";
}

/**
 * The REAL auto-arm flag (CLAUDISH_FAILOVER_AUTO), as this process parsed it.
 * A configured cascade is not an auto-arm — CLAUDE.md is explicit that
 * configuring a target does not activate it. Read surface (#985) reads this
 * instead of inferring "auto" from step counts or armed state.
 */
export function isAutoArmEnabled(): boolean {
  return autoArmEnabled;
}

/**
 * Read-only rules warm-up (#993 CR): parse the cascade rules, role aliases and
 * the auto flag from the environment WITHOUT touching any live state — unlike
 * initFailover(), which clears `walled`/`stepFailures`/`dwellPins`/… on the
 * grounds that in-memory state does not survive a restart.
 *
 * Why this exists: the MCP server runs a real proxy in this same process
 * (`getProxy()`, mcp-server.ts), and that proxy's boot already called
 * initFailover(). A status read that called initFailover() again would un-wall
 * every bucket the in-process proxy had learned — a read must never reset the
 * thing it reads. If the proxy never started here, this parses the rules so the
 * status surface can still report configured steps and the auto flag; the
 * runtime state (walls, serving) is reported as unknown instead of "nominal".
 *
 * Deliberately does NOT parse CLAUDISH_FAILOVER_ACTIVE (config arming is a
 * write-path gesture owned by proxy boot) — only what the read surface needs.
 */
export function ensureFailoverRulesLoaded(env: NodeJS.ProcessEnv = process.env): void {
  if (rulesLoaded) return;
  rules = loadRules(env);
  roleAliases = parseRoleAliases(env.CLAUDISH_FAILOVER_ROLE_MODELS || "");
  autoArmEnabled = /^(1|true|yes|on)$/i.test((env.CLAUDISH_FAILOVER_AUTO || "").trim());
  rulesLoaded = true;
}

/** Test/read seam: were the cascade rules ever parsed in this process? */
export function areFailoverRulesLoaded(): boolean {
  return rulesLoaded;
}

/**
 * The role keyword inside a client name, if any — the four words Claude Code
 * speaks in ("claude-opus-5", "claude-3-5-haiku-…"). Shared by the classifier
 * and the #1150(b) pin test so the two can never drift on what a keyword is.
 */
export function roleKeywordOf(m: string): FailoverRole | null {
  if (m.includes("opus")) return "opus";
  if (m.includes("sonnet")) return "sonnet";
  if (m.includes("haiku")) return "haiku";
  if (m.includes("fable")) return "fable";
  return null;
}

/**
 * Which role a client-requested model name belongs to. Substring on the CLIENT name
 * (Claude Code speaks in roles: "claude-opus-5", "claude-3-5-haiku-…") even when the
 * proxy serves something else. Single definition so the routing hook and the auto-arm
 * path can never drift.
 */
export function roleFromModelName(model: string | undefined): FailoverRole | null {
  const m = (model || "").toLowerCase();
  const keyword = roleKeywordOf(m);
  if (keyword) return keyword;
  // Fall back to deployment-specific aliases: a client that names the nominal
  // model directly ("glm-5.2") instead of a role keyword must still be cascaded.
  for (const alias of roleAliases) {
    if (m.includes(alias.pattern)) return alias.role;
  }
  return null;
}

/**
 * #1150(b): an explicit `provider@model` pin whose role would come only from a
 * CLAUDISH_FAILOVER_ROLE_MODELS alias — never from a role keyword. A config-arm
 * (`CLAUDISH_FAILOVER_ACTIVE`) never diverts such a request: an arm is an
 * operator's decision about a role, a pin is a client's decision about a model
 * (measured 20/11: nb_coder pinning `mmc@MiniMax-M3.1-Flash` was diverted by
 * `haiku@myia-po-2028` to the haiku cascade for 12/12 requests). The
 * bucket-wall protection (#275) is untouched — a pin keeps its cascade while
 * its own provider bucket is walled. An explicit id that ALSO names a role
 * keyword (`or@anthropic/claude-sonnet-…`) is out of scope (#1150): not an
 * alias-only pin, current behavior. Three measured zeros (po-2027 seat,
 * off-site archives, hub census 9 557) say no live traffic relies on the arm
 * side today; the wall side is what aliases exist for.
 *
 * Known boundary (review c.7076134370, left as-is): under a ROLE-WIDE arm
 * (`ACTIVE=haiku`, no machine), a session that first sends the bare alias
 * name is diverted and dwell-pinned on the role's bucket — which, role-wide,
 * is the same bucket the pin's own provider walls key on — and a later
 * explicit pin in that session gets the arm's dwell pin served back: the
 * dwell HOLD branch does not re-read isFailoverActive. No measured traffic
 * mixes the two spellings in one session under one role, and no role-wide
 * arm is used on the fleet today. Machine-scoped arms do not share this:
 * their pin lives in `machine:<name>`, a foreign bucket for the pin request
 * (pinned by route test R1 in proxy-server-machine-arm-route.test.ts).
 */
export function aliasOnlyExplicitPin(model: string | undefined | null): boolean {
  if (!model) return false;
  const parsed = parseModelSpec(model.trim());
  if (!parsed.isExplicitProvider) return false;
  return roleKeywordOf(model.toLowerCase()) === null;
}

/** The configured cascade for a role, armed or not. */
export function getFailoverRule(role: FailoverRole): FailoverRule | undefined {
  return rules.get(role);
}

// ─── #274: role-as-failover-step ───────────────────────────────────────────────
// A cascade step of the form `role:sonnet` delegates to another ROLE instead of
// naming a model — the operator's mental model ("when X maxes, become role Y")
// made config, removing the duplication where a healthy role's nominal had to be
// copied as step 0 of every other role's cascade (deployed 2026-09-28 13:41Z as
// the interim fix, removed once this lands).
//
// Delegation resolution = the target role's NOMINAL when healthy, else the
// target's currently-resolved cascade step (shared walk state) — delegated
// traffic joins the target's existing resolution instead of re-walking walled
// steps. The graph is proven acyclic at load (delegationAcyclic), so the
// recursion below terminates. Failover bookkeeping happens on BOTH levels: the
// delegating step records against its own role (dwell/skip/notice) AND the
// concrete model records against the owning cascade (nominal walls the owning
// bucket, an owning-step wall marks the owning step's backoff).

/** Resolves a role's NOMINAL routing target — injected by proxy-server (the
 * modelMap owner). Unset in tests: a role-step then resolves to its next best
 * concrete substitute (the target role's own cascade, never the unknown
 * nominal), and if the target has no cascade either the delegating step is
 * skipped. Never returns the placeholder role keyword as a servable target. */
let roleNominalResolver: ((role: FailoverRole) => string | undefined) | null = null;

export function setRoleNominalResolver(fn: ((role: FailoverRole) => string | undefined) | null): void {
  roleNominalResolver = fn;
}

/** The provider bucket a role's NOMINAL model draws on, named the way the
 * proxy's request side names it — injected by proxy-server next to the nominal
 * resolver. Keyed by the nominal MODEL the resolver above returned, never by
 * role: the bucket tested must be the one the delegation would actually serve
 * (#367, W21). A bare routing-chain nominal (`glm-5.3`) carries no bucket this
 * module can derive: its meter is the `route()` primary (`glm-coding`), and a
 * user routing rule can send any bare name anywhere. Without it a delegation
 * cannot see that nominal's wall and serves it walled (hub, 08/10→20/10: 15 of
 * the 31 `Sonnet role` delegation walls landed while `glm-coding` was already
 * armed). Unset (unit tests) → the local classification below. */
let roleNominalBucketResolver: ((nominal: string) => string | undefined) | null = null;

export function setRoleNominalBucketResolver(
  fn: ((nominal: string) => string | undefined) | null
): void {
  roleNominalBucketResolver = fn;
}

/** #274: which cascade OWNS the concrete model a delegation just resolved to.
 * Derived BY the resolution itself (see resolveRoleStep) — a reverse
 * target→step lookup cannot find it: role-steps carry targets refreshed in
 * place to the concrete model, so the delegating step (or another role's
 * delegation) wins any string search while the real owner is never matched.
 * `nominal: true` → the concrete model is the target role's NOMINAL (walls
 * arm its bucket through onNominalRefusal); `nominal: false` + `stepIndex` →
 * the concrete model is the target's cascade step i (walls mark that step). */
export type DelegationOwner =
  | { role: FailoverRole; nominal: true }
  | { role: FailoverRole; nominal: false; stepIndex: number };

/** Resolve a role-step to the concrete model currently serving `step.roleRef`:
 * the target's nominal when healthy enough, else the target's own resolved
 * cascade step (recursed — acyclic by load-time proof). "Healthy enough" holds
 * the delegation to the SAME bar the cascade loop holds the nominal: not the
 * arm-after-refusals grace threshold (a wall whose escalate-TTL expired is a
 * live, confirmed wall — its probe belongs to the target's own cascade, not to
 * every session delegated into it). Returns the concrete target string PLUS
 * the owning coordinate (recursed to the terminal role for nested
 * delegations), or null when the delegation cannot serve right now. Side
 * effects: arms the target's nominal bucket when that bucket is already walled
 * but unconfigured; refreshes `step.target` in place. */
function resolveRoleStep(
  _role: FailoverRole,
  step: FailoverStep
): { concrete: string; owner: DelegationOwner } | null {
  const targetRole = step.roleRef!;
  const nominal = roleNominalResolver?.(targetRole);
  if (nominal) {
    // The proxy's own bucket first — the same routing decision the request
    // side keys walls on, user routing rules included. The local
    // classification only stands in when no resolver is injected.
    let bucket = roleNominalBucketResolver?.(nominal);
    if (bucket === undefined) {
      const nb = classifyNominalBucket(nominal, () => false);
      if ("bucket" in nb) bucket = nb.bucket;
    }
    if (bucket !== undefined) {
      const walledNow =
        isBucketWalled(bucket) || isBucketWalled(LEGACY_ROLE_WIDE_BUCKET);
      if (!walledNow) {
        step.target = nominal;
        return { concrete: nominal, owner: { role: targetRole, nominal: true } };
      }
      if (!rules.get(targetRole)) {
        // Walled bucket and the target role has NO cascade to fall to: arm the
        // bucket so the wall owns a failover (a role-step resolves to the
        // nominal if healthy — a walled bucket is not healthy, and with nowhere
        // to fall the delegating role advances to its own next step).
        armFailover(targetRole, `role-step nominal ${nominal} found its bucket ${bucket} walled with no cascade`, bucket);
      }
    } else {
      // Bare routing-chain nominal and no bucket resolver (unit tests): the
      // credential-filtered bucket is a proxy-side (route()) call this module
      // must not make, so serving the nominal is the only safe default.
      step.target = nominal;
      return { concrete: nominal, owner: { role: targetRole, nominal: true } };
    }
  }
  const own = rules.get(targetRole);
  if (own) {
    const ownResolved = resolveSkippingFailed(targetRole, own);
    if (ownResolved.step) {
      if (ownResolved.step.roleRef) {
        // Nested delegation: recurse — the terminal owner is the innermost
        // cascade actually serving, never an intermediate role-step.
        const nested = resolveRoleStep(targetRole, ownResolved.step);
        if (nested) {
          step.target = nested.concrete;
          return nested;
        }
      } else {
        step.target = ownResolved.step.target;
        return {
          concrete: ownResolved.step.target,
          owner: { role: targetRole, nominal: false, stepIndex: ownResolved.stepIndex },
        };
      }
    }
  }
  return null;
}

/** The concrete target of any step: the model itself, or the role-step's
 * resolved delegation. Exposed for the proxy's bookkeeping (knowing WHICH
 * concrete model a role-step currently serves without re-resolving). */
export function resolveConcreteTarget(role: FailoverRole, step: FailoverStep): string | null {
  if (!step.roleRef) return step.target;
  return resolveRoleStep(role, step)?.concrete ?? null;
}

/** #274 (review 29/09): the concrete model AND its owning coordinate for a
 * role-step, derived from the resolution itself. The proxy's cascade loop uses
 * this for delegated bookkeeping: a wall of the concrete model must arm/mark
 * the OWNING cascade (the target's nominal bucket or the target's step), not
 * the delegating step a second time. Null when `step` is not a role-step or
 * the delegation cannot serve right now. */
export function resolveDelegationOwner(
  role: FailoverRole,
  step: FailoverStep
): { concrete: string; owner: DelegationOwner } | null {
  if (!step.roleRef) return null;
  return resolveRoleStep(role, step);
}

/** #609: the next concrete a role-step's delegation can serve WITHIN THIS
 * REQUEST, excluding every concrete the request has already paid.
 *
 * `resolveRoleStep` yields one concrete per request — the target's nominal
 * when its bucket is not walled, else the target's resolved cascade step. The
 * invariant "no lane ends in famine" therefore held across requests but not
 * inside the one that landed on a dead inherited concrete: a delegated wall of
 * the target's NOMINAL goes through the target's grace/arm semantics, so a
 * first wall does not wall the bucket and re-resolution hands the same
 * concrete back; and a delegating LAST step has no caller step beneath it.
 * Measured on the hub 2026-10-22: `haiku` surfaced `every step walled` while
 * `role:sonnet`'s own PAYG terminator was alive (200 in 545 ms, 5 min later).
 *
 * Walks the target's path in its own order — nominal, then each cascade step,
 * nested delegations recursed (acyclic by the load-time proof) — and returns
 * the first candidate that is not in `exclude`, not bound by its per-step TTL
 * (`stepTtlBinds`, the armed resolver's rule), and, for a nominal, not on a
 * walled bucket (`resolveRoleStep`'s bar). When every target step is
 * TTL-failed, its LAST model step is still offered unless excluded or
 * operator-closed (#261) — resolveSkippingFailed's "PAYG always serves" bet,
 * held inside the request too.
 *
 * Writes no failure state (no arm, no mark, no wall, no pin). One in-place
 * touch, the module's shared idiom: `step.target` is refreshed to the returned
 * concrete, so the served-step notice names the model that actually served.
 * Null = the target's path is exhausted for this request. */
export function resolveDelegationExcluding(
  step: FailoverStep,
  exclude: ReadonlySet<string>
): { concrete: string; owner: DelegationOwner } | null {
  if (!step.roleRef) return null;
  const found = walkDelegationPath(step.roleRef, exclude);
  if (found) step.target = found.concrete;
  return found;
}

function walkDelegationPath(
  targetRole: FailoverRole,
  exclude: ReadonlySet<string>
): { concrete: string; owner: DelegationOwner } | null {
  const nominal = roleNominalResolver?.(targetRole);
  if (nominal && !exclude.has(nominal)) {
    let bucket = roleNominalBucketResolver?.(nominal);
    if (bucket === undefined) {
      const nb = classifyNominalBucket(nominal, () => false);
      if ("bucket" in nb) bucket = nb.bucket;
    }
    const walled =
      bucket !== undefined && (isBucketWalled(bucket) || isBucketWalled(LEGACY_ROLE_WIDE_BUCKET));
    if (!walled) return { concrete: nominal, owner: { role: targetRole, nominal: true } };
  }
  const rule = rules.get(targetRole);
  if (!rule || rule.steps.length === 0) return null;
  const fails = stepFailures.get(targetRole);
  for (let i = 0; i < rule.steps.length; i++) {
    const s = rule.steps[i];
    if (stepTtlBinds(targetRole, fails?.[i], s)) continue;
    if (s.roleRef) {
      const nested = walkDelegationPath(s.roleRef, exclude);
      if (nested) return nested;
      continue;
    }
    if (exclude.has(s.target)) continue;
    return { concrete: s.target, owner: { role: targetRole, nominal: false, stepIndex: i } };
  }
  const last = rule.steps.length - 1;
  const lastStep = rule.steps[last];
  if (
    !lastStep.roleRef &&
    !exclude.has(lastStep.target) &&
    !(lastStep.resetAt && Date.now() < lastStep.resetAt.getTime())
  ) {
    return { concrete: lastStep.target, owner: { role: targetRole, nominal: false, stepIndex: last } };
  }
  return null;
}

/** #609: upper bound on the distinct concretes a delegation's path can offer —
 * the target's nominal plus each step, nested delegations counted through. The
 * in-request walk can never take more extra attempts than this (each one adds
 * its concrete to the exclusion set); the cap is the belt over that argument. */
export function delegationCandidateBound(step: FailoverStep): number {
  const count = (r: FailoverRole): number =>
    1 + (rules.get(r)?.steps ?? []).reduce((n, s) => n + (s.roleRef ? count(s.roleRef) : 1), 0);
  return step.roleRef ? count(step.roleRef) : 0;
}

// ─── per-step backoff ──────────────────────────────────────────────────────────

function stepTtlMs(
  f: Pick<StepFailure, "count" | "own" | "shortWindow" | "servedSince">
): number {
  // #1883: a short-window wall is re-probed on the first rung, whatever count the
  // record carries. One wasted probe per 10 min costs a fast refusal; a 4 h bench on a
  // window that reopened after 5 h sends paid-for traffic to the PAYG step.
  if (f.shortWindow === true) return BACKOFF_MS[0];
  // #2064: the model behind this record answered someone else since the mark: same bound,
  // for the walls that name no window at all (`noteConcreteServed`).
  if (f.servedSince === true && servedReopensEnabled()) return BACKOFF_MS[0];
  const count = f.count;
  const ladder = f.own === true ? OWN_BACKOFF_MS : BACKOFF_MS;
  const idx = Math.min(Math.max(count, 1), ladder.length) - 1;
  return ladder[idx];
}

function isStepTtlFailed(f: StepFailure | undefined, step?: FailoverStep): boolean {
  // #261: an operator-declared FUTURE step.resetAt CLOSES a HEALTHY step (no
  // failure record) outright. Before this, the config value only entered the walk
  // through markStepFailed — extending the backoff of an already-walled step — so a
  // closure gesture on a healthy step silently did nothing, and initFailover's
  // stepFailures wipe at startup meant the very recreate that deployed the _RESET
  // also erased any failure state that would have made it bite. Measured on the hub
  // 2026-09-25: 865 responses served on a Qwen step closed until Monday, the pool
  // burning all weekend while `[Failover] DWELL … pinned to step 2` logged
  // throughout. The two planes compose cleanly: a FAILED step's closure date is
  // its RECORD's resetAt (body-parsed wins over the config date at mark time — the
  // live body knew better; pinned by "body-parsed reset WINS"), and the config
  // plane is what a fresh recreate evaluates, because the wipe leaves every step
  // healthy. They can only trade places across a restart, never in one resolution.
  if ((!f || f.count === 0) && step?.resetAt && Date.now() < step.resetAt.getTime()) {
    return true;
  }
  if (!f || f.count === 0) return false;
  // A known reset date EXTENDS the backoff, it never replaces it. Before the reset
  // instant the wall cannot lift, so the step stays failed however short the backoff
  // rung is. After it, the step is merely probeable — and probeable means the ordinary
  // exponential backoff decides, exactly as for a step that never had a reset date.
  //
  // Returning false outright once the date passed (the 21/08 shape of this function)
  // made the step permanently exempt from backoff: each new wall re-marked it and the
  // very next request re-selected it, so handleWithCascade burned all
  // `steps.length + 1` attempts on one dead step and surfaced its 402 to the client
  // instead of advancing. Production 2026-09-01: sonnet step0 (Mistral) hit count=96
  // in three hours the morning after its declared reset, taking every sonnet lane in
  // the fleet down with it.
  if (f.resetAt && Date.now() < f.resetAt.getTime()) return true;
  return Date.now() - f.lastFailure.getTime() < stepTtlMs(f);
}

/** #331: does this step's TTL failure still BIND? A `role:` step's backoff was
 * recorded against ONE concrete the delegation happened to resolve to
 * (`StepFailure.concrete`); the target role's own resolution may have advanced
 * since (its bucket walled, its step marked — the #274 walk state is shared),
 * and the delegating step must follow it instead of staying frozen for up to
 * the 24 h cap on a concrete the delegation has left. The TTL therefore binds
 * a role-step only while `resolveRoleStep` keeps resolving to the SAME
 * concrete; the moment it yields a different one, the step is probeable.
 *
 * Non-negotiables this predicate preserves (decision of record, issue #331):
 *  - INTRA-REQUEST advancement: within one request the resolution cannot move
 *    (nothing succeeds in between), so the same concrete stays skipped.
 *  - The #274 two-level bookkeeping is untouched — this only reads it.
 *  - A MODEL step's TTL is about the step itself (its target never moves):
 *    binds whenever TTL-failed. A record without a concrete (a pre-#331
 *    shape) binds — conservative. The #263 revisit re-mark carries its
 *    concrete, so it binds only while the delegation stays there.
 *  - The #261 closure plane (healthy step, future config resetAt) binds a
 *    role-step regardless of the delegation: an operator closure speaks
 *    louder than where the delegation points today.
 *
 * The `resolveRoleStep` call re-resolves the delegation — its two side effects
 * are the module's shared idiom (a `step.target` refresh in place, and the
 * arm-when-walled-nominal-has-no-cascade guard) and both are what the ordinary
 * probeable path already does one line later in every caller. */
function stepTtlBinds(
  role: FailoverRole,
  f: StepFailure | undefined,
  step: FailoverStep | undefined
): boolean {
  if (!step || !isStepTtlFailed(f, step)) return false;
  if (!step.roleRef) return true;
  if (f?.concrete === undefined) return true;
  return resolveConcreteTarget(role, step) === f.concrete;
}

function stepFailuresFor(role: FailoverRole): StepFailure[] {
  let arr = stepFailures.get(role);
  if (!arr) {
    const rule = rules.get(role);
    const len = rule ? rule.steps.length : 0;
    arr = Array.from({ length: len }, () => ({ count: 0, lastFailure: new Date(0) }));
    stepFailures.set(role, arr);
  }
  return arr;
}

/** Record that cascade step `idx` for `role` just failed. A quota wall is the
 * default vocabulary; `opts.nonQuota` marks the STEP-ADVANCE class instead (the
 * step is broken, not walled — different log verb, and a dwell pin on it yields
 * without re-pinning, #276). `bodyResetAt` is the reset time parsed from the
 * provider's own error body (most accurate at wall time); when absent, the
 * operator-declared step.resetAt applies if configured. `opts.concrete` is the
 * concrete target the failed attempt served (#331): for a `role:` step it is
 * what the delegation resolved to, and the step's TTL binds only while the
 * delegation keeps resolving there.
 *
 * #553: the ladder climbs one rung per failure EPISODE, never per concurrent
 * failure. A mark landing while the step's record is still binding (TTL or known
 * reset not yet elapsed — the step is already benched) on the same concrete is the
 * same episode: in-flight requests selected before the bench, failing together.
 * It refreshes the record but keeps the count. Measured on the hub 20/10 00:19Z:
 * Kimi (haiku[1]) went count 2 → 4, i.e. a 4 h bench, within one second. A mark
 * on a probeable step (bench elapsed — the re-probe failed) or on a different
 * concrete (a role-step whose delegation moved) is a new episode and escalates.
 *
 * `opts.walkMark` (#1124): the mark was placed by the one-shot walk's WALK-MARK
 * site — the step's own plan wall, met while the nominal was healthy. Only that
 * site sets it; such a record outlives the nominal's recovery (`StepFailure`).
 *
 * `opts.shortWindow` (#1883): the refusal body names a wall of a few hours
 * (`namesShortWindow`). The mark stays on the first rung and does NOT climb: thirty
 * refused probes inside one 5-hour window are one wall, and a count of 30 would send
 * the next unrelated failure of this step straight to the 24 h cap. */
export function markStepFailed(
  role: FailoverRole,
  idx: number,
  reason: string,
  bodyResetAt?: Date,
  opts?: { nonQuota?: boolean; concrete?: string; walkMark?: boolean; shortWindow?: boolean }
): void {
  const rule = rules.get(role);
  if (!rule || idx < 0 || idx >= rule.steps.length) return;
  const arr = stepFailuresFor(role);
  const prev = arr[idx];
  const resetAt = bodyResetAt ?? rule.steps[idx].resetAt;
  const nonQuota = opts?.nonQuota === true;
  const concrete = opts?.concrete;
  const walkMark = opts?.walkMark === true;
  const shortWindow = opts?.shortWindow === true && !nonQuota;
  // #553 defect 2: the short ladder applies to a step declared `!own` — and only to
  // a NON-QUOTA death. An own step that answers a quota-shaped refusal is marked on
  // the default ladder (pin 2): a declaration never overrules the classifier.
  const own = rule.steps[idx].ownBackoff === true && nonQuota;
  const sameEpisode =
    isStepTtlFailed(prev) && (prev.concrete === undefined || concrete === undefined || prev.concrete === concrete);
  // #1826: a record erased by `resetAllStepFailures` carries the count of the
  // mark it replaced (`gapErased`). A failed re-probe after that erasure is the
  // NEXT episode on that count, never a first one — the ladder climbed back to
  // rung 1 at every disarm gap on the hub. An erased record has count 0, so it
  // is never `sameEpisode`.
  const baseCount = nextEpisodeBase(prev);
  const nextCount = shortWindow ? Math.max(baseCount, 1) : baseCount + 1;
  arr[idx] = {
    count: sameEpisode ? prev.count : nextCount,
    lastFailure: new Date(Date.now()),
    resetAt,
    ...(nonQuota ? { nonQuota: true } : {}),
    ...(own ? { own: true } : {}),
    ...(shortWindow ? { shortWindow: true } : {}),
    ...(concrete !== undefined ? { concrete } : {}),
    ...(walkMark ? { walkMark: true } : {}),
  };
  // #619: a new mark voids the step's recovery stamp — the grace must restart
  // from the step's next verified success, never age through a bench.
  stepRecoveredAt.delete(`${role}|${idx}`);
  const ttlMs = stepTtlMs(arr[idx]);
  const ttlText = resetAt
    ? `until ${resetAt.toISOString()}`
    : `${ttlMs < 60_000 ? `${Math.round(ttlMs / 1000)}s` : `${Math.round(ttlMs / 60000)}min`}${arr[idx].own ? " own" : ""}${arr[idx].shortWindow ? " short-window" : ""}`;
  logStderr(
    `[Failover] step ${role}[${idx}] (${rule.steps[idx].label}) ${nonQuota ? "failed (non-quota)" : "walled"} — count=${arr[idx].count}${sameEpisode ? " (same episode)" : ""} ttl=${ttlText} (${reason})`
  );
}

/** #1826: `CLAUDISH_FAILOVER_GAP_STAMP=0` disarms the gap stamp — the plain
 * wipe returns (no marker is left, none is honoured), i.e. the pre-fix
 * behavior. Read on EVERY call, never cached at init: only an explicit `0`
 * disarms. On a compose-deployed hub, reverting through the switch takes a
 * drained recreate (#310: the env is fixed at create time). */
function gapStampEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDISH_FAILOVER_GAP_STAMP || "").trim() !== "0";
}

/** #1826: the count a NEW mark climbs from. A record erased by
 * `resetAllStepFailures` keeps the count of the mark it replaced, so a failed
 * re-probe after the erasure is the next episode on THAT count; any other
 * record climbs from its own. */
function nextEpisodeBase(prev: StepFailure): number {
  // #2064: the model answered between the two refusals: the first wall is over, and this
  // one starts a ladder of its own.
  if (prev.servedSince === true && servedReopensEnabled()) return 0;
  if (prev.gapErased !== true || !gapStampEnabled()) return prev.count;
  return prev.erasedCount ?? 0;
}

/** #2064: `CLAUDISH_FAILOVER_SERVED_REOPENS=0` disarms `noteConcreteServed`: every mark
 * climbs the plain ladder whatever its model answers elsewhere. Read on EVERY call;
 * on a compose-deployed hub a new value enters at the next recreate (#310). */
function servedReopensEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDISH_FAILOVER_SERVED_REOPENS || "").trim() !== "0";
}

/** #2064: one model, one plan meter — but a step's bench is written per ROLE, so a refusal
 * read by one cascade said nothing to a request that saw the same model serve.
 *
 * Hub 2026-12-28: MiniMax M3.1-Flash is both the haiku nominal and `sonnet[3]`. Its
 * wall ("Token Plan usage limit reached … (2056)") names neither a window
 * (`namesShortWindow`) nor a date (`parseResetAtFromBody`), so `sonnet[3]` climbed to
 * the 4 h rung at 04:48Z, twelve minutes before the 5-hour window reopened. Haiku was
 * served by that very model from 05:00:09Z; `sonnet[3]` stayed closed until 08:48Z,
 * and the sonnet overflow went to the PAYG step at its peak-hour price.
 *
 * Called on every served attempt that carries a role. It flags each QUOTA record
 * written against `concrete` BEFORE the attempt started — a success admitted earlier
 * than the refusal proves nothing about the meter afterwards. The flag shortens the
 * bench to the first rung, it does not erase it: near a wall a provider still answers
 * some requests, and the step then stays closed ten minutes after each refusal. That
 * bounds the refused probes per ROUND, not per ten minutes: requests that select the
 * step together, before the first refusal is recorded, all pay one.
 * Out of its reach: a NON-quota death (a broken step is not a meter) and a record whose
 * reset date was still ahead when it was marked. That date owns the bench, and the
 * plain ladder resumes after it. A date already past at the mark (a stale `..._RESET`)
 * announced nothing, so it excludes nothing.
 * The callers report a real answer only: a 200 the proxy built itself (`readStepSkip`)
 * proves nothing about the meter. */
export function noteConcreteServed(concrete: string | undefined, attemptStartedAtMs: number): void {
  if (!concrete) return;
  for (const [role, arr] of stepFailures) {
    arr.forEach((f, idx) => {
      if (f.count === 0 || f.nonQuota === true || f.servedSince === true) return;
      if (f.concrete !== concrete || attemptStartedAtMs <= f.lastFailure.getTime()) return;
      if (f.resetAt && f.resetAt.getTime() > f.lastFailure.getTime()) return;
      const before = stepTtlMs(f);
      f.servedSince = true;
      const after = stepTtlMs(f);
      // Silent when the bench was already on the first rung: nothing changed.
      if (after >= before) return;
      logStderr(
        `[Failover] step ${role}[${idx}] SERVED-ELSEWHERE — ${concrete} answered since the mark (count=${f.count}); ttl ${Math.round(before / 60000)}min → ${Math.round(after / 60000)}min`
      );
    });
  }
}

/** Clear one step's failure state after it answered successfully. */
export function resetStepSuccess(role: FailoverRole, idx: number): void {
  const arr = stepFailures.get(role);
  if (!arr) return;
  const rec = arr[idx];
  if (!rec) return;
  // #1826: a record that `resetAllStepFailures` ERASED still counts as "had a
  // failure record". It did have one, and a nominal success inside a disarm gap
  // is no evidence that this step recovered. Behind the bare `count === 0`
  // return, the step's next successes stamped nothing and #619 never fired for
  // it (hub 20/12: sessions pinned past step 2 rode PAYG ~1 h 25 after it
  // served again).
  const erased = rec.gapErased === true && gapStampEnabled();
  if (rec.count === 0 && !erased) return;
  arr[idx] = { count: 0, lastFailure: new Date(0) };
  // #619: a real request just served by this step — the first verified success
  // since the mark is the earliest evidence a LATER-pinned session could come
  // back. `!has` keeps a busy step from pushing the stamp forward (a step
  // serving anyone every <grace would otherwise hold every deeper pin forever —
  // the #294 P1 rule, one plane down). Only a step that HAD a failure record —
  // or whose record a reset erased (`gapErased`, #1826) — can reach this line,
  // so a never-failed step never stamps (#625).
  const recKey = `${role}|${idx}`;
  if (!stepRecoveredAt.has(recKey)) stepRecoveredAt.set(recKey, Date.now());
}

/** Clear ALL step failures for a role — used when the nominal itself recovers.
 *
 * #1124: ONE exception. A record placed by WALK-MARK (`walkMark`) describes the
 * STEP's own plan wall, read while the nominal was healthy — the nominal's
 * recovery is no evidence about that other meter. Erasing it made the bench
 * live only until the next nominal success (seconds on a busy hub), so every
 * new 1302 burst re-paid the dead round-trip. Such a record is kept WHATEVER
 * its TTL. Every other record keeps today's reset, so the #91/#294 recovery
 * semantics are untouched: an armed episode's binding TTL goes when the
 * nominal is back — since #1826 the count stays as `erasedCount` (below).
 *
 * #1631: the TTL condition was the defect. The record was kept only while its
 * TTL still bound, so the next nominal success (seconds on a busy hub) replaced
 * an EXPIRED walk-mark with `{ count: 0 }` — and the episode count went with
 * it. `markStepFailed` then saw `prev.count === 0` and wrote `count: 1`, so
 * the ladder `[10m, 30m, 1h, 4h, 24h]` never climbed: the step stayed on rung
 * 1 and every walk re-paid the dead round-trip, all day (measured on the hub,
 * 09/12 21:10Z → 10/12 00:10Z: 49 + 39 SAME episodes on the two dead steps,
 * and only ONE climb, inside a stretch with no nominal success at all).
 *
 * Keeping an expired record changes nothing about PROBABILITY: an expired
 * record is already non-binding (`isStepTtlFailed` → false), so the step stays
 * probeable exactly as today — the readers (`resolveSkippingFailed`,
 * `resolveTransientStep`) adjudicate through `stepTtlBinds`, not through the
 * presence of the record. What changes is the COUNT: a failed re-probe is then
 * a new episode on the kept count, so `count + 1` climbs the ladder. The
 * step's OWN success (`resetStepSuccess`) still clears it to 0.
 *
 * Deliberately `isStepTtlFailed`, not `stepTtlBinds`: the latter re-resolves a
 * role-step's delegation, and this runs on the nominal's success path, where
 * nothing may arm.
 *
 * #1826: a wiped record leaves a `gapErased` marker (count 0, so NON-binding —
 * the wipe itself is unchanged: the step is probeable exactly as before). The
 * reset fires for ANY nominal success of the role, and each time an auto-arm's
 * TTL elapses there is a gap of a few seconds (`DISARMED … → probing nominals`)
 * in which no bucket wall is live: a sibling bucket's success, or one lucky
 * probe, then wipes an ARMED episode's records while its steps are still dead.
 * Wiped to a bare `{ count: 0 }` the record read as "never failed", so the
 * step's next success never wrote the #619 stamp (`resetStepSuccess` returned
 * on `count === 0`) and its ladder count restarted at 1. The marker restores
 * the evidence path (`resetStepSuccess`) and keeps the count (`erasedCount`,
 * read by `markStepFailed`). It is cleared by the step's OWN success, as any
 * record, and none is left while `CLAUDISH_FAILOVER_GAP_STAMP=0`. */
export function resetAllStepFailures(role: FailoverRole): void {
  const arr = stepFailures.get(role);
  if (!arr) return;
  const stamp = gapStampEnabled();
  const plain = (): StepFailure => ({ count: 0, lastFailure: new Date(0) });
  // #1836: records THIS call turns into `gapErased` markers (a record already
  // erased is left whole; none is marked with the switch off).
  let erased = 0;
  const kept = arr.map((f): StepFailure => {
    if (f.walkMark === true) return f;
    // An already-erased record is left whole: a second reset must not re-stamp
    // the same erasure nor overwrite the count it kept.
    if (f.count === 0) return stamp || f.gapErased !== true ? f : plain();
    if (!stamp) return plain();
    erased++;
    return { ...plain(), gapErased: true, erasedCount: f.count };
  });
  // #1836: the reset was silent, so the hub log could not say WHICH nominal
  // success wiped a step's record (#1826 review note 6). Exactly one line per
  // reset that erased at least one record; a reset that erases nothing says
  // nothing.
  if (erased > 0) {
    logStderr(
      `[Failover] reset ${role}: erased ${erased} step record${erased === 1 ? "" : "s"} — gapErased marker left (count kept)`
    );
  }
  if (!kept.some((f) => f.count > 0 || f.gapErased === true)) {
    stepFailures.delete(role);
    return;
  }
  stepFailures.set(role, kept);
}

/**
 * #409 (review CR1): the earliest instant the proxy will re-probe ANY walled
 * element of the role — the earliest moment service can come back on its own.
 * Sources, all future-dated (a past reset means "already open" and bounds
 * nothing): the request's bucket wall at TTL expiry (the wall disarms and
 * probes the nominal again), the legacy role-wide `*` wall if armed, each
 * step's known reset when it names one (body-parsed at mark time, else the
 * operator's `_RESET`), else that step's backoff expiry
 * (`lastFailure + stepTtlMs(record)` — the cascade re-probes skipped steps when
 * it resolves), then any future config step.resetAt (#261 closures, which DO
 * re-arm when the date passes). Feeds the `retry-after` of the rewritten
 * last-step wall: a horizon beyond the next re-probe tells the client to sleep
 * through the moment service returns — the R1 defect was exactly that, Kimi's
 * announced week on one step producing ≈83 days while GLM's 5-hour window on
 * another step reopened on its own — and Claude Code honors a multi-day
 * retry-after by sleeping or abandoning the turn.
 */
export function earliestWalledReprobeAt(role: FailoverRole, bucket?: string): Date | undefined {
  const now = Date.now();
  let earliest: Date | undefined;
  const consider = (t: number) => {
    if (t > now && (earliest === undefined || t < earliest.getTime())) earliest = new Date(t);
  };
  const wall = walled.get(bucket ?? "");
  if (wall) consider(wall.since.getTime() + wall.ttlMs);
  const legacy = walled.get(LEGACY_ROLE_WIDE_BUCKET);
  if (legacy) consider(legacy.since.getTime() + legacy.ttlMs);
  for (const f of stepFailuresFor(role)) {
    if (!f) continue;
    if (f.resetAt) consider(f.resetAt.getTime());
    else consider(f.lastFailure.getTime() + stepTtlMs(f));
  }
  const rule = rules.get(role);
  if (rule) for (const s of rule.steps) if (s.resetAt) consider(s.resetAt.getTime());
  return earliest;
}

// ─── #274 bookkeeping seam (proxy-side) ────────────────────────────────────────
// When a role-step serves, the concrete model must ALSO record against the
// OWNING cascade — a delegated wall of sonnet's nominal arms sonnet's nominal
// bucket, not merely marks the delegating role's step. The owning coordinate
// comes from the resolution itself (resolveDelegationOwner above): the first
// version of #274 derived it by reverse lookup (findCascadeStepForTarget) and
// the review probe (29/09) measured it finding the DELEGATING step back — a
// role-step's `target` is refreshed in place to the concrete model, so the
// string search can never single out the true owner. That function is gone;
// resolution is the single source of truth.

// ─── resolution ────────────────────────────────────────────────────────────────

/**
 * The cascade step that should serve `role` right now, or null for the nominal model.
 * Walks the cascade, skipping TTL-failed steps; if every step is TTL-failed, returns
 * the LAST step anyway (PAYG is meant to always work). Single source of truth — used
 * by `getHandlerForRequest`'s swap AND the cascade loop.
 *
 * `bucket` (#275) is the provider bucket of THIS request's resolved nominal. With
 * it, the diversion test is `isFailoverActive(role, bucket)`: the request diverts
 * only when its OWN nominal's meter is walled (or the role is config-armed). Without
 * it (banner, tests), any wall or config-arm of the role diverts — the pre-#275
 * role-wide behavior.
 */
/** #693: step indexes excluded for THIS machine's requests
 * (CLAUDISH_FAILOVER_STEP_EXCLUDE). Undefined when the machine names no
 * exclusion — the pre-#693 walk, untouched. */
function excludedStepsForMachine(
  role: FailoverRole,
  machine: string | null | undefined
): ReadonlySet<number> | undefined {
  const m = (machine || "").trim().toLowerCase();
  if (!m) return undefined;
  return stepExclusions.get(`${role}|${m}`);
}

/** The walk's effective skip set: the caller's #431 request-scoped skips plus
 * this machine's config exclusions (#693). Never mutates the caller's set —
 * an exclusion is config, re-derived on every resolution, while #431 memory
 * belongs to the request. */
function mergeSkips(
  skipSteps: ReadonlySet<number> | undefined,
  excluded: ReadonlySet<number> | undefined
): ReadonlySet<number> | undefined {
  if (!excluded) return skipSteps;
  if (!skipSteps) return excluded;
  const merged = new Set<number>(skipSteps);
  for (const i of excluded) merged.add(i);
  return merged;
}

export function resolveFailoverTarget(
  role: FailoverRole,
  bucket?: string,
  /**
   * #431: step indexes THIS request has skipped (context overflow / busy) —
   * excluded from the walk so the cascade advances instead of re-paying a
   * step that just proved unable to take the request. Request-scoped by the
   * caller (handleWithCascade's per-request Set); every other caller passes
   * nothing and gets the pre-#431 walk.
   */
  skipSteps?: ReadonlySet<number>,
  /**
   * #693: the X-Claudish-Machine of the request, when the caller knows it.
   * Its config-declared step exclusions (CLAUDISH_FAILOVER_STEP_EXCLUDE) are
   * skipped like #431's — no mark, no wall, the step simply does not exist
   * for this machine. Machine-blind callers (canary, notices, banner) keep
   * the global walk.
   */
  machine?: string | null,
  /**
   * #1150(b): the model id the CLIENT asked for, when the caller knows it. An
   * alias-only explicit pin (`mmc@MiniMax-M3.1-Flash` under
   * `ROLE_MODELS minimax-m3:haiku`) is never diverted by a config-arm — walls
   * still divert it, so the request keys on its real provider bucket and walks
   * the role's cascade only while that bucket is walled. Undefined for every
   * machine-blind/aggregate caller: unchanged behavior.
   */
  requestedModel?: string | null
): { step: FailoverStep | null; stepIndex: number } {
  const rule = rules.get(role);
  const armExempt = requestedModel != null && aliasOnlyExplicitPin(requestedModel);
  if (!rule || !isFailoverActive(role, bucket, armExempt)) return { step: null, stepIndex: -1 };
  const excluded = excludedStepsForMachine(role, machine);
  const resolved = resolveSkippingFailed(role, rule, mergeSkips(skipSteps, excluded), excluded);
  if (resolved.stepIndex >= 0 && bucket !== undefined) {
    // Remember what (role, bucket) is serving while walled — the recovery notice
    // needs it, and the wall's TTL expiry cannot see the role (#275).
    servedUnderWall.set(roleBucketKey(role, bucket), {
      label: resolved.step!.label,
      direction: resolved.step!.direction,
      stepIndex: resolved.stepIndex,
    });
  }
  return resolved;
}

// ─── #91 point 4: per-session dwell ────────────────────────────────────────────
// Each provider switch re-cold the prompt cache at BOTH ends — on a large agentic
// context the dominant avoidable cost of the failover feature. The role-level
// dampers (points 1-3) bound how often SWITCHES HAPPEN; the dwell bounds how often
// one CONVERSATION rides them: a session keeps its resolved cascade step for at
// least CLAUDISH_FAILOVER_SESSION_DWELL_MS (default 10 min, 0 = off), so the
// disarm→nominal→re-arm oscillation moves traffic only between conversations,
// never under one.

/** Live dwell pins: role → session → the step it must keep serving until `until`.
 * Set only while armed at a step (stepIndex >= 0) — nominal is never pinned.
 * `bucket` is the bucket the pin was resolved in: a pin holds only for a request
 * of that same bucket. One role can carry two live buckets in different arm
 * states (a `role@machine` arm diverts `machine:<name>` while the nominal's own
 * bucket stays unarmed), and a bucket-blind pin would serve the step to the
 * unarmed bucket — with no streaming notice, since consumeStreamNotice gates on
 * isFailoverActive(role, bucket) (#552 review, B1). */
const dwellPins = new Map<
  FailoverRole,
  Map<
    string,
    { stepIndex: number; until: number; bucket: string | undefined; pinnedAt: number }
  >
>();
/** #625 review: `pinnedAt` is the ORIGINAL instant of the current pin — set when
 * the pin is created, never on the sliding renewal (a busy session renews every
 * request; renewing the stamp would restore exactly the defect #619 exists to
 * fix). It is the horizon the earlier-step recovery must POST-DATE: a session
 * that pinned to step k *after* step j recovered chose k with the recovery
 * already on the table, so that stamp is not evidence about this pin. */
/** Timestamp of the FIRST verified nominal success since the last arm (onNominalSuccess), keyed by
 * role|bucket like the other #275 state. A live dwell pin yields once this is
 * older than `recoveryGraceMs`, so an ACTIVE conversation returns to the
 * nominal when its own provider is proven healthy — without this exit the pin
 * only ever yields on step-death, and a long-lived conversation rides the
 * fallback until it ends. Measured 2026-10-01 (minimax wall, 19:23→20:08Z):
 * new sessions returned to the nominal within ~2 min of the lift, pinned cron
 * conversations were still ~70% on the Kimi fallback 20 min later. Bucket-keyed
 * (not role-keyed) so a sibling bucket's recovery cannot un-pin sessions whose
 * OWN nominal is still walled — role-keyed, every request of a still-walled
 * bucket would yield, re-resolve to the fallback step and re-pin, with two log
 * lines each, for as long as the mixed state held. Cleared by armFailover. */
const nominalRecoveredAt = new Map<string, number>();
/** #619: timestamp of the FIRST verified success of cascade step `j` since its
 * last failure mark, keyed `role|j` — the step-level sibling of the #294 nominal
 * stamp above. A live dwell pin on a LATER step yields once this is older than
 * `recoveryGraceMs` for a step that is servable now: without this exit, an
 * active conversation rides the deeper step until it ENDS while the recovered
 * capacity sits idle (measured 2026-10-23: the local engine behind `haiku[0]`
 * rebooted 07:46Z and decoded again 07:54Z, zero hub traffic reached it until
 * ~08:18Z — the sessions re-pinned past it during the bench never came back,
 * while session-less canaries served on it in 0.3-0.85 s). Role-keyed, not
 * `role|bucket` like the nominal stamp: the nominal's METER is bucket-scoped
 * (#275), but a cascade step's failure record — and its quota — is role-scoped,
 * so the stamp mirrors the record it certifies, and a step that recovered has
 * recovered for every bucket of the role. The flat key also lets `markStepFailed`
 * (which carries no bucket) void it. A new mark on `j` voids the stamp, and a
 * busy step must not push it forward (`!has` at the write, the #294 P1 rule one
 * plane down). */
const stepRecoveredAt = new Map<string, number>();
/** #276: sessions that forfeited their dwell because their pinned step died of a
 * NON-QUOTA error, → when the forfeit lapses. While live, a resolution landing on
 * a cascade step returns it WITHOUT re-pinning. The forfeit must outlive the
 * intra-request resolutions that follow a STEP-ADVANCE (the loop resolves twice
 * per attempt — swap + loop read): without it the sibling resolution re-pins the
 * deeper step immediately and the pin then outlives the nominal's bucket wall,
 * which is the measured defect (2026-09-28: armed 11:05Z, pinned step 2 died
 * non-quota 12:31Z, the session rode the PAYG tail for hours while the nominal
 * sat healthy at 47% — no pinned session ever probed it, so no #294 recovery
 * stamp ever landed either; the wall had long expired). One dwell window long —
 * bounded: a real, long wall re-establishes ordinary dwell after it lapses, and
 * a resolution landing on the nominal clears it (the forfeit served its purpose). */
const dwellYieldTombstones = new Map<FailoverRole, Map<string, number>>();
/** Prune guard so the pin map cannot grow without bound across a long uptime. */
const DWELL_PINS_MAX = 512;
/** Last recovery yield by role/session, capped like dwell pins. */
const recoveryYields = new Map<FailoverRole, Map<string, number>>();
/** #1998: the request-scoped `mediaSkips` sets that already logged their
 * "media skip wrote no pin" line — the resolution runs twice per attempt (swap
 * + loop read) and the walk may span several attempts. A WeakSet on the Set
 * the loop owns: the entry lapses with the request, nothing to prune. */
const mediaSkipLogged = new WeakSet<object>();
function recoveryYieldAllowed(role: FailoverRole, session: string, now: number): boolean {
  const previous = recoveryYields.get(role)?.get(session);
  return recoveryYieldCooldownMs === 0 || previous === undefined || now - previous >= recoveryYieldCooldownMs;
}
function recordRecoveryYield(role: FailoverRole, session: string, now: number): void {
  if (recoveryYieldCooldownMs === 0) return;
  const entries = recoveryYields.get(role) ?? new Map<string, number>();
  entries.delete(session);
  entries.set(session, now);
  while (entries.size > DWELL_PINS_MAX) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  recoveryYields.set(role, entries);
}
/**
 * #2080: role → session → step index → when that step may be tried again. A
 * `busy` skip (#431) is a property of the MOMENT: no slot was free for the two
 * seconds the attempt waited. It writes no failure mark, so a dwell pin born of
 * it at the successor had no exit (#619 needs a stamp, a stamp needs a mark)
 * and slid for as long as the session was active. Measured on the hub 28/12,
 * haiku on the five machines served by the local engine first: 2 272 of the
 * 2 346 requests served elsewhere in 24 h left while the engine had 7 requests
 * or fewer in flight, for a cap of 10.
 *
 * The hold replaces that pin: until it lapses the session's walk treats the
 * step as skipped, which keeps a saturated engine from switching a
 * conversation's provider at every request; then the ordinary walk tries it
 * again.
 */
const busyHolds = new Map<FailoverRole, Map<string, Map<number, number>>>();
/** Exported for the cap test, like {@link DWELL_TOMBSTONES_MAX}. */
export const BUSY_HOLDS_MAX = 512;

/**
 * #2080: record that step `stepIndex` had no room for this session's request.
 * Called by the cascade loop where it adds the step to the request's skips, so
 * every later resolution of the same request already reads the hold. Inert
 * without a session key, with the dwell off (each request re-decides anyway)
 * or with `CLAUDISH_FAILOVER_BUSY_HOLD_MS=0`.
 */
export function holdBusyStep(role: FailoverRole, sessionKey: string | null, stepIndex: number): void {
  if (!sessionKey || sessionDwellMs <= 0 || busyHoldMs <= 0 || stepIndex < 0) return;
  const now = Date.now();
  const sessions = busyHolds.get(role) ?? new Map<string, Map<number, number>>();
  const steps = sessions.get(sessionKey) ?? new Map<number, number>();
  steps.set(stepIndex, now + busyHoldMs);
  // Re-inserted so the map's order is "last held", which is what the cap drops from.
  sessions.delete(sessionKey);
  sessions.set(sessionKey, steps);
  busyHolds.set(role, sessions);
  if (sessions.size > BUSY_HOLDS_MAX) {
    for (const [k, held] of sessions) {
      if ([...held.values()].every((until) => until <= now)) sessions.delete(k);
    }
    for (const k of sessions.keys()) {
      if (sessions.size <= BUSY_HOLDS_MAX) break;
      sessions.delete(k);
    }
  }
  logStderr(
    `[Failover] DWELL ${role} session …${sessionKey.slice(-8)} busy hold — step ${stepIndex} (${rules.get(role)?.steps[stepIndex]?.label}) left for ${Math.round(busyHoldMs / 1000)}s, no pin at the successor (#2080)`
  );
}

/** #2080: the steps this session still leaves alone, or undefined. Lapsed
 * entries are dropped on the way. */
function liveBusyHolds(role: FailoverRole, sessionKey: string, now: number): ReadonlySet<number> | undefined {
  const sessions = busyHolds.get(role);
  const steps = sessions?.get(sessionKey);
  if (!sessions || !steps) return undefined;
  for (const [index, until] of steps) if (until <= now) steps.delete(index);
  if (steps.size === 0) {
    sessions.delete(sessionKey);
    return undefined;
  }
  return new Set(steps.keys());
}

/** Test seam (#2080): sessions currently holding a step of this role. */
export function getBusyHoldCountForTests(role: FailoverRole): number {
  return busyHolds.get(role)?.size ?? 0;
}

/** Same guard for the #276 forfeit map (review of #316). Exported for the
 * cap test so the constant cannot drift from its assertion. */
export const DWELL_TOMBSTONES_MAX = 512;

function pruneDwellPins(role: FailoverRole): void {
  const pins = dwellPins.get(role);
  if (!pins || pins.size <= DWELL_PINS_MAX) return;
  const now = Date.now();
  for (const [k, v] of pins) {
    if (v.until <= now) pins.delete(k);
  }
  if (pins.size > DWELL_PINS_MAX) {
    // Still over: drop the oldest pins (Map preserves insertion order).
    const excess = pins.size - DWELL_PINS_MAX;
    let i = 0;
    for (const k of pins.keys()) {
      if (i++ >= excess) break;
      pins.delete(k);
    }
  }
}

/** Test/config seam for the dwell window (#91 point 4). */
export function getSessionDwellMs(): number {
  return sessionDwellMs;
}

/** Test seam (#276): the live dwell pin of a session, or null — so tests can
 * assert pin state directly instead of inferring it from resolution outcomes. */
export function getSessionDwellPinForTests(
  role: FailoverRole,
  sessionKey: string
): { stepIndex: number; until: number; bucket: string | undefined; pinnedAt: number } | null {
  const pin = dwellPins.get(role)?.get(sessionKey);
  if (!pin || pin.until <= Date.now()) return null;
  return { ...pin };
}

/** Test seam (#276, review of #316): entries currently held in the forfeit
 * map — proves the DWELL_TOMBSTONES_MAX lapsed-entry sweep. */
export function getDwellYieldTombstoneCountForTests(role: FailoverRole): number {
  return dwellYieldTombstones.get(role)?.size ?? 0;
}

/** #619: the earliest step `j < pinIndex` whose verified recovery stamp has
 * aged past the grace and which is servable NOW, else undefined. Servability
 * is the walk's own predicate (`resolveSkippingFailed`): a step THIS request
 * already skipped (#431), a TTL-bound step, or a dead `role:` delegation
 * cannot take this session even though it once recovered. The TTL read is
 * belt-and-braces — a live stamp implies its record was cleared, and a new
 * mark voids the stamp — but it is what keeps an operator closure (#261,
 * config plane, writes no record) landing on a recovered step from un-pinning
 * anyone. `resolveRoleStep` on a `role:` candidate is the module's shared
 * idiom: its `step.target` refresh is what the walk would do one line later. */
function recoveredStepForPin(
  role: FailoverRole,
  rule: FailoverRule,
  pinIndex: number,
  pinnedAt: number,
  fails: (StepFailure | undefined)[] | undefined,
  skipSteps: ReadonlySet<number> | undefined,
  now: number
): number | undefined {
  for (let j = 0; j < pinIndex; j++) {
    const stamp = stepRecoveredAt.get(`${role}|${j}`);
    if (stamp === undefined || now - stamp < recoveryGraceMs) continue;
    // #625 review: only evidence that POST-DATES the pin can move it. A stamp
    // at or before `pinnedAt` was already on the table when this session was
    // pinned to a deeper step — the pin was a choice made with that recovery
    // known, and re-litigating it would yank a session on stale news. The
    // strict `>` keeps the boundary unambiguous (same-millisecond ⇒ no move).
    if (stamp <= pinnedAt) continue;
    if (skipSteps?.has(j)) continue;
    const step = rule.steps[j];
    if (stepTtlBinds(role, fails?.[j], step)) continue;
    if (step.roleRef && resolveRoleStep(role, step) === null) continue;
    return j;
  }
  return undefined;
}

/**
 * #2080: the held steps the walk should leave alone, or undefined when there is
 * none. A hold avoids a full engine; it must never cost a refusal: when no later
 * step can serve (each one skipped by the request, or benched by its own mark),
 * the held step is the better bet and the hold is ignored. The held steps the
 * REQUEST itself just skipped stay skipped either way, through `requestSkips`.
 */
function heldStepsWorthSkipping(
  role: FailoverRole,
  rule: FailoverRule,
  held: ReadonlySet<number> | undefined,
  requestSkips: ReadonlySet<number> | undefined
): ReadonlySet<number> | undefined {
  if (!held) return undefined;
  const fails = stepFailures.get(role);
  const first = Math.min(...held);
  for (let j = first + 1; j < rule.steps.length; j++) {
    if (held.has(j) || requestSkips?.has(j)) continue;
    const step = rule.steps[j];
    if (stepTtlBinds(role, fails?.[j], step)) continue;
    if (step.roleRef && resolveRoleStep(role, step) === null) continue;
    return held;
  }
  return undefined;
}

/**
 * Session-aware cascade resolution — the routing seam `getHandlerForRequest` and
 * the cascade loop use when a session key is available. Same walk as
 * {@link resolveFailoverTarget}, plus the dwell:
 *
 *  - A live pin HOLDS while its step is still servable, even when the role-level
 *    state moved on (disarmed to probe the nominal, re-armed, escalated) — that
 *    oscillation is exactly what the dwell exists to keep off one conversation.
 *  - The pin YIELDS on genuine advancement: the pinned step itself TTL-failed
 *    (markStepFailed walked past it), or the pin expired. Yielding re-pins at
 *    the new step — EXCEPT when the step died of a NON-QUOTA error (#276): the
 *    dwell is then FORFEITED (yield without re-pin, see dwellYieldTombstones),
 *    so the session rejoins the general resolution each request instead of
 *    dwelling on the successor past a recovered nominal.
 *  - The pin also YIELDS on VERIFIED nominal recovery: a real request served by
 *    the nominal (onNominalSuccess) more than `recoveryGraceMs` ago. Without
 *    this exit an active conversation rides its fallback step until it ENDS —
 *    measured 2026-10-01, pinned cron sessions still on the fallback 20 min
 *    after the wall lifted while new sessions had long returned. The grace
 *    bounds the cost of an intermittent wall's isolated success to one switch
 *    per arm cycle, and any re-arm re-holds.
 *  - The pin also yields on a verified EARLIER-STEP recovery (#619): a cascade
 *    step below the pinned one whose first success since its last failure mark
 *    (`resetStepSuccess` → `stepRecoveredAt`) is older than the same grace, and
 *    which is servable now. Measured 2026-10-23: sessions re-pinned past a
 *    benched local engine never returned to it while it sat idle and healthy —
 *    session-less canaries served on it in under a second beside them, and the
 *    conversation kept paying the deeper step's lane. A new mark on the step
 *    voids its stamp, bounding an intermittent step to one switch per mark
 *    cycle.
 *  - A #431 skip of the PINNED step yields and re-pins at the successor — the
 *    skipped step cannot take this session's request. EXCEPT for the two
 *    request-property refusals, which say nothing about the session: a content
 *    refusal (#1828) keeps the pin untouched, and a media refusal (#1998) keeps
 *    it too and writes none where the walk landed.
 *  - A BUSY step is left for `CLAUDISH_FAILOVER_BUSY_HOLD_MS` (#2080), not for a
 *    dwell: while the hold lives the walk skips the step, keeps a pin that sat
 *    on it and writes none at the successor.
 *  - Nominal (stepIndex -1) is never pinned: pinning it would feed a session
 *    into an armed wall when its own refusal just caused the arm.
 */
export function resolveFailoverTargetForSession(
  role: FailoverRole,
  sessionKey: string | null,
  bucket?: string,
  /** #431: request-scoped skips — see resolveFailoverTarget. */
  skipSteps?: ReadonlySet<number>,
  /** #693: the request's X-Claudish-Machine — its config-declared step
   * exclusions apply to the walk, to pin holds, and to #619 recovery yields
   * alike (a recovered step this machine may not serve is not news for it). */
  machine?: string | null,
  /** #1150(b): the client-requested model id — threaded to the underlying
   * resolveFailoverTarget so an alias-only explicit pin is never diverted by a
   * config-arm on this path either (the dwell pins a WALL wrote are legitimate
   * protection and hold unchanged). */
  requestedModel?: string | null,
  /**
   * #1828: step indexes THIS request skipped on a provider content-moderation
   * refusal. They are skipped like #431's (the caller passes them in
   * `skipSteps` too, so the walk reaches the successor), but the refusal
   * says something about the REQUEST — its text — and nothing about the
   * step or the session: the dwell pin is neither yielded nor moved nor
   * created, and the session's next request resolves its pinned step again.
   * Undefined for every caller without such a skip — the pre-#1828 walk.
   */
  requestOnlySkips?: ReadonlySet<number>,
  /**
   * #1998: the subset of `skipSteps` the engine refused on the prompt's IMAGE
   * COUNT (`x-claudish-step-skip: media`, #575). The walk is unchanged — those
   * indexes sit in `skipSteps` too, so the successor serves THIS request — but
   * a walk that carries one TOUCHES NO PIN: the image count is a property of
   * the request, not of the session, and a pin born of it had no exit (a skip
   * writes no mark, so #619's recovery stamp never post-dates `pinnedAt`;
   * measured on the hub 25/12, haiku, session …75c8f33b: 968 requests on
   * `gpt-6-luna` over 9 h 48 after ONE image refused step 0). A live pin on a
   * media-skipped step is kept as it was (the #1828 reading), and none is
   * written where the walk landed — whatever ELSE the walk skipped: a busy or
   * context refusal at a LATER step does not make the media-skipped step
   * unservable for the session's image-free requests. Undefined for every
   * caller without such a skip.
   */
  mediaSkips?: ReadonlySet<number>
): { step: FailoverStep | null; stepIndex: number } {
  const rule = rules.get(role);
  if (!rule) return { step: null, stepIndex: -1 };
  const excluded = excludedStepsForMachine(role, machine);
  const requestSkips = mergeSkips(skipSteps, excluded);
  const dwell = sessionDwellMs;
  if (!sessionKey || dwell <= 0) return resolveFailoverTarget(role, bucket, requestSkips, machine, requestedModel);

  const now = Date.now();
  const heldSteps = heldStepsWorthSkipping(role, rule, liveBusyHolds(role, sessionKey, now), requestSkips);
  const effSkips = mergeSkips(requestSkips, heldSteps);
  const pins = dwellPins.get(role);
  const storedPin = pins?.get(sessionKey);
  // #552 B1: a pin resolved in another bucket does not exist for this request —
  // neither held nor deleted here. The request resolves in its own bucket (an
  // unarmed one goes nominal), and the other bucket's pin survives for that
  // bucket's next request.
  const foreignPin = storedPin !== undefined && storedPin.bucket !== bucket;
  const pin = foreignPin ? undefined : storedPin;
  // #276: set when a live pin's step died of a NON-QUOTA error — the dwell is
  // forfeited below instead of re-pinned at the walk's next step.
  let pinnedDiedNonQuota = false;
  let diedStepIndex = -1;
  // #1828 — set when a live pin's step is in `requestOnlySkips`: the walk
  // below serves the successor for THIS resolution, the pin is not touched.
  let requestOnlyYield = false;
  // #1998 — set when a live pin's step is in `mediaSkips`: like #1828, the pin
  // does not hold for this resolution but is neither deleted nor moved.
  let mediaKeptPin = false;

  if (pin && pin.until > now) {
    // #431: a pin on a step THIS request just skipped cannot hold — the step
    // is healthy but cannot take this session's request (an oversized
    // conversation stays oversized). Yield WITHOUT a #276 tombstone: the
    // forfeit exists for a step that DIED (no re-pin at the successor); here
    // re-pinning at the successor is exactly right — it is the step now
    // serving this session, and ordinary dwell should hold it there.
    // #693: same yield for a config exclusion — the step does not exist for
    // this machine (config changed under a live pin, or the pin was written
    // by a machine-blind resolution). Re-resolving lands on the machine's
    // own walk and re-pins there, same as the #431 yield.
    if (excluded?.has(pin.stepIndex)) {
      pins?.delete(sessionKey);
      logStderr(
        `[Failover] DWELL ${role} session …${sessionKey.slice(-8)} yielded — step ${pin.stepIndex} excluded for this machine (CLAUDISH_FAILOVER_STEP_EXCLUDE); re-resolving`
      );
    } else if (mediaSkips?.has(pin.stepIndex)) {
      // #1998: the pinned step refused THIS request's IMAGES. Same reading as
      // #1828 one branch below — the refusal is a property of the request, not
      // of the step or the session: the walk serves the successor for THIS
      // resolution, and the pin is neither deleted nor moved nor renewed. Not
      // deleting it is what keeps a WALL's protection: a pin a quota wall
      // wrote at this step would otherwise be dropped, and the session's next
      // image-free request would go and probe the walled step.
      mediaKeptPin = true;
    } else if (requestOnlySkips?.has(pin.stepIndex)) {
      // #1828: the pinned step refused THIS request's text. The pin does not
      // hold for this resolution (the walk below reaches the successor) but
      // it is neither deleted nor moved: the refusal is a property of the
      // request, so the session's very next request resolves this step again.
      requestOnlyYield = true;
      logStderr(
        `[Failover] DWELL ${role} session …${sessionKey.slice(-8)} kept on step ${pin.stepIndex} — content refusal for this request only (#1828)`
      );
    } else if (heldSteps?.has(pin.stepIndex)) {
      // #2080: the pinned step had no free slot a moment ago. The pin is kept
      // as it was, for the reason #1998 gives above, and resumes when the hold
      // lapses if its own dwell has not.
    } else if (skipSteps?.has(pin.stepIndex)) {
      pins?.delete(sessionKey);
      logStderr(
        `[Failover] DWELL ${role} session …${sessionKey.slice(-8)} yielded — step ${pin.stepIndex} skipped for this request (#431); re-resolving`
      );
    } else {
    const fails = stepFailures.get(role);
    const pinnedStep = rule.steps[pin.stepIndex];
    const pinnedFailure = fails?.[pin.stepIndex];
    let pinnedStillServable =
      // The step (not just its failure record) is passed: a config-declared
      // future resetAt closes the step outright (#261), so a pin holding on a
      // step the operator just closed yields instead of riding out its dwell.
      // #331: stepTtlBinds, not bare isStepTtlFailed — a pinned `role:` step
      // whose TTL was recorded against a concrete the delegation has LEFT is
      // still servable (it rides the target's current resolution); only a
      // freeze on the CURRENT concrete is a genuine advancement-past-the-pin.
      pin.stepIndex < rule.steps.length && !stepTtlBinds(role, pinnedFailure, pinnedStep);
    if (pinnedStillServable && pinnedStep?.roleRef) {
      if (resolveRoleStep(role, pinnedStep) === null) {
        // The delegation can no longer serve (its own resolution went nominal,
        // or its concrete target died) — re-resolve; never pin a placeholder.
        // Otherwise the pin HOLDS even if the delegating role's own earlier
        // steps became probeable: `resolveRoleStep` refreshes `step.target` in
        // place, so the session rides the target's cascade without a provider
        // switch inside its dwell (#91 point 4). A `wasNominal` yield here
        // moved sessions to an earlier probeable step mid-dwell — removed in
        // review (probe, 01/10): the flag survived delegated successes (the
        // reset clears the OWNER's coordinate), so one nominal wall unpinned
        // every session on that step for hours.
        pinnedStillServable = false;
      }
    }
    const recoveredAt = nominalRecoveredAt.get(roleBucketKey(role, bucket));
    if (pinnedStillServable && recoveredAt !== undefined && now - recoveredAt >= recoveryGraceMs && recoveryYieldAllowed(role, sessionKey, now)) {
      // Verified nominal recovery past the grace — return this conversation to
      // the nominal (re-resolution lands there; nominal is never re-pinned).
      recordRecoveryYield(role, sessionKey, now);
      pins?.delete(sessionKey);
      logStderr(
        `[Failover] DWELL ${role} session …${sessionKey.slice(-8)} yielded — nominal recovered ${Math.round(
          (now - recoveredAt) / 1000
        )}s ago`
      );
    } else if (pinnedStillServable) {
      const backStep = recoveredStepForPin(
        role,
        rule,
        pin.stepIndex,
        pin.pinnedAt,
        fails,
        effSkips,
        now
      );
      if (backStep !== undefined && recoveryYieldAllowed(role, sessionKey, now)) {
        // #619: a servable EARLIER step holds a verified recovery older than
        // the grace — yield and re-resolve; the walk lands on it (or an even
        // earlier servable step) and re-pins there, back on the cheap capacity.
        // This is NOT the `wasNominal` yield removed in the 01/10 review: that
        // flag survived delegated successes (the reset cleared the OWNER's
        // coordinate) so one nominal wall un-pinned every session on that step
        // for hours — this stamp is a verified SUCCESS of the step itself,
        // voided by its next mark, and the grace bounds an intermittent step
        // to one switch per mark cycle.
        const stamp = stepRecoveredAt.get(`${role}|${backStep}`) ?? now;
        recordRecoveryYield(role, sessionKey, now);
        pins?.delete(sessionKey);
        logStderr(
          `[Failover] DWELL ${role} session …${sessionKey.slice(-8)} yielded — step ${backStep} (${rule.steps[backStep]?.label}) recovered ${Math.round(
            (now - stamp) / 1000
          )}s ago; re-resolving`
        );
      } else {
        // Sliding dwell: an in-flight conversation (one that keeps resolving)
        // renews, so the hold lasts as long as the session is active. An idle
        // session's pin expires dwell after its last request.
        pin.until = Math.max(pin.until, now + dwell);
        return { step: rule.steps[pin.stepIndex], stepIndex: pin.stepIndex };
      }
    }
    // Pinned step TTL-failed (genuine advancement) — fall through, re-pin below.
    // #276 carve-out: a NON-QUOTA death means the step is broken, not walled —
    // re-pinning the successor is what strands a session on the cascade tail
    // past a recovered nominal (the pin then holds through the wall's TTL expiry,
    // and with every active session pinned the nominal is never probed, so no
    // #294 recovery stamp ever lands). TTL-failed must be re-checked here, not
    // inferred from !pinnedStillServable: that flag is also cleared by a dead
    // delegation, which keeps its own re-resolve-and-re-pin semantics.
    pinnedDiedNonQuota =
      !pinnedStillServable &&
      pinnedFailure != null &&
      pinnedFailure.nonQuota === true &&
      isStepTtlFailed(pinnedFailure);
    diedStepIndex = pin.stepIndex;
    } // end of the non-skipped pin branch (#431 else)
  }

  const resolved = resolveFailoverTarget(role, bucket, effSkips, machine, requestedModel);
  // #1828: a request that skipped a step on a content refusal writes NO dwell
  // state. A pinned session keeps its pin exactly as it was — neither moved to
  // the successor nor deleted, should the walk find nothing to serve it. An
  // unpinned one is not pinned at the successor: its next request re-decides
  // from the walk and skips the refused step again (one cheap 400), instead of
  // riding the successor for a dwell and switching back when it lapses.
  if (requestOnlyYield || (requestOnlySkips?.size ?? 0) > 0) return resolved;
  if ((mediaSkips?.size ?? 0) > 0) {
    // #1998: a walk that skipped a step on the request's image count writes no
    // pin — not at the walk's step, which is too deep for the session's
    // image-free requests, nor anywhere else. The marker is per REQUEST, not
    // per resolution.
    if (!mediaSkipLogged.has(mediaSkips!)) {
      mediaSkipLogged.add(mediaSkips!);
      logStderr(
        `[Failover] DWELL ${role} session …${sessionKey.slice(-8)} media skip wrote no pin — step(s) ${[...mediaSkips!].join(",")} refused this request's images${mediaKeptPin ? `; pin kept on step ${storedPin?.stepIndex}` : ""} (#1998)`
      );
    }
    return resolved;
  }
  // #2080: a walk that leaves a busy step alone writes no pin at the step it
  // lands on — that pin is the one that never let the session back. A landing
  // at the nominal goes on: it clears the session's pin, hold or no hold.
  if (heldSteps && resolved.stepIndex >= 0) return resolved;
  if (pinnedDiedNonQuota) {
    // #276: yield WITHOUT re-pinning. The tombstone keeps the sibling resolution
    // of this same cascade attempt (the loop resolves twice per attempt) from
    // re-pinning the walk's step; the session re-decides from scratch on every
    // request until the forfeit lapses — nominal the moment the wall is gone.
    pins?.delete(sessionKey);
    const tombs = dwellYieldTombstones.get(role) ?? new Map();
    // Bounded like DWELL_PINS_MAX (review of #316): an entry otherwise leaves
    // only when its OWN session resolves again, so a conversation that ends
    // right after its forfeit leaves its entry for the process lifetime. Lapsed
    // entries are dropped on this write; live forfeits are never evicted (the
    // temporary over-cap is bounded by one dwell window, same as the pin map's
    // oldest-excess pass tolerates).
    if (tombs.size >= DWELL_TOMBSTONES_MAX) {
      for (const [k, until] of tombs) {
        if (until <= now) tombs.delete(k);
      }
    }
    tombs.set(sessionKey, now + dwell);
    dwellYieldTombstones.set(role, tombs);
    logStderr(
      `[Failover] DWELL ${role} session …${sessionKey.slice(-8)} yielded — step ${diedStepIndex} (${rule.steps[diedStepIndex]?.label}) died non-quota; dwell forfeited, re-resolving unpinned`
    );
    return resolved;
  }
  if (resolved.stepIndex >= 0) {
    const tombs = dwellYieldTombstones.get(role);
    const tomb = tombs?.get(sessionKey);
    if (tomb !== undefined) {
      if (tomb > now) return resolved; // #276 forfeit live — serve the walk, don't re-pin
      tombs?.delete(sessionKey); // lapsed — ordinary dwell resumes
    }
    const m = dwellPins.get(role) ?? new Map();
    // Pin (or re-pin at a new step) only on change: resolve runs twice per
    // cascade attempt (swap + loop read) and identical results must not churn
    // the map or the log.
    const prev = m.get(sessionKey);
    if (!prev || prev.stepIndex !== resolved.stepIndex || prev.bucket !== bucket) {
      m.set(sessionKey, {
        stepIndex: resolved.stepIndex,
        until: now + dwell,
        bucket,
        pinnedAt: now,
      });
      dwellPins.set(role, m);
      pruneDwellPins(role);
      logStderr(
        `[Failover] DWELL ${role} session …${sessionKey.slice(-8)} pinned to step ${resolved.stepIndex} (${resolved.step?.label}) for ${Math.round(dwell / 60000)}min — one provider switch per dwell`
      );
    } else {
      prev.until = Math.max(prev.until, now + dwell);
    }
  } else if (pins && !foreignPin) {
    // A foreign-bucket request landing on its nominal says nothing about the
    // pinned bucket — that pin stays (#552 B1).
    pins.delete(sessionKey); // back at nominal: no pin
    // The #276 forfeit served its purpose — the session is back at the nominal
    // (which is never pinned); let ordinary dwell apply on a future re-arm.
    dwellYieldTombstones.get(role)?.delete(sessionKey);
  }
  return resolved;
}

/** Resolution that does NOT call isFailoverActive (used inside isFailoverActive's
 * own expiry path, to avoid recursion and to read pre-deletion state). Assumes armed.
 * #274: a role-step that cannot serve (null delegation) is skipped like a failed
 * step; an all-delegation cascade with no servable delegate yields null (no
 * substitution) rather than routing to a placeholder. */
function resolveSkippingFailed(
  role: FailoverRole,
  rule: FailoverRule,
  /** #431: request-scoped skips — see resolveFailoverTarget. Never contains
   * the LAST index (the loop only skips a step that has a successor), so the
   * all-skipped fallback below still lands on a servable last step.
   * #693: also carries the machine's config exclusions (merged by the
   * caller) — same walk treatment, skip without a mark. */
  skipSteps?: ReadonlySet<number>,
  /** #693: the machine's exclusions on their own — the last-step fallback
   * below must refuse an EXCLUDED step even when #431's set (which never
   * carries the last index) says nothing. */
  excluded?: ReadonlySet<number>
): { step: FailoverStep | null; stepIndex: number } {
  const fails = stepFailures.get(role);
  for (let i = 0; i < rule.steps.length; i++) {
    const step = rule.steps[i];
    // #431: a step this request already skipped stays skipped for its
    // remainder — no mark was written (the step is healthy), the exclusion is
    // the only memory the walk has of the skip.
    if (skipSteps?.has(i)) continue;
    // #331: stepTtlBinds, not bare isStepTtlFailed — a `role:` step frozen on a
    // concrete its delegation has LEFT is probeable again (the freeze was
    // measured holding a dead role for 24 h while the target served: hub
    // 2026-10-04, `haiku[1]` = `role:sonnet`, 408 walls). Within one request
    // the resolution cannot move, so intra-request advancement is unchanged.
    if (stepTtlBinds(role, fails?.[i], step)) continue;
    if (step.roleRef && resolveRoleStep(role, step) === null) continue;
    return { step, stepIndex: i };
  }
  // Every step is TTL-failed: serve the LAST step anyway — a PAYG target should
  // not wall, and its real error beats a synthetic one. Two exceptions, both
  // yielding nothing so the raw refusal surfaces instead of a placeholder route:
  // a last step that is a role delegation is not a guaranteed-servable PAYG, and
  // a last step the OPERATOR closed with a future config resetAt (#261) — "PAYG
  // always serves" is a liveness bet on the final step, and an explicit closure
  // speaks more precisely than our bet. Serving it anyway is exactly the inert
  // closure measured on the hub.
  const last = rule.steps.length - 1;
  const lastStep = rule.steps[last];
  // #693: "PAYG always serves" is a bet about capacity, not about CONFIG — an
  // operator-declared exclusion speaks at least as precisely as a #261 closure.
  if (excluded?.has(last)) {
    return { step: null, stepIndex: -1 };
  }
  if (lastStep.resetAt && Date.now() < lastStep.resetAt.getTime()) {
    return { step: null, stepIndex: -1 };
  }
  // #331: a role-step LAST step whose TTL still binds its current concrete
  // surfaces the refusal instead of re-paying it. Pre-#331 this fallback
  // re-served the delegation every request while its concrete sat walled, and
  // every refusal re-marked the SAME step — the measured 408-wall/24 h-TTL
  // shape on `haiku[1]` (hub 2026-10-04). A MODEL-step last step keeps the
  // "PAYG always serves" bet exactly as before: its TTL is about itself, and
  // serving it is how the operator sees the real error.
  if (lastStep.roleRef && stepTtlBinds(role, fails?.[last], lastStep)) {
    return { step: null, stepIndex: -1 };
  }
  if (lastStep.roleRef && resolveRoleStep(role, lastStep) === null) {
    return { step: null, stepIndex: -1 };
  }
  return { step: lastStep, stepIndex: last };
}

/** #299-B — the FIRST SERVABLE cascade step for the one-shot overload walk,
 * read-only (the `resolveSkippingFailed` half without its armed-resolution
 * side effects; the "resolveTransientStep" idea is #302's, credit po-2025).
 * Skips exactly what the armed resolver would skip — TTL-failed steps (the
 * per-step backoff) and role-steps whose delegation cannot currently resolve
 * a concrete target — plus one exclusion of the walk's own: a step whose
 * provider bucket is WALLED (a weekly OpenAI wall on step 0 must not turn
 * every nominal 529 into a round-trip at a step we already know is dead while
 * a healthy step waits behind it — review of #326, point 3; #348 makes the
 * bucket CANONICAL for bare targets via the injected async resolver, and adds
 * the nominal's own bucket to the skip — a 529 is that bucket's capacity
 * saying no, so a sibling model on the same bucket re-pays the overload).
 * Unlike `resolveSkippingFailed` there is NO last-step fallback: the walk is a
 * recovery attempt, not a substitution, so walking into a step we know is
 * unservable is pure cost — null means "surface the original overload".
 *
 * Read-only in FAILURE-state terms (no arm, no mark, no wall, no pin — review
 * of #326, point 4): the walk writes no failure state, though its caller does
 * mirror the loop's SUCCESS bookkeeping on a served attempt (`resetStepSuccess`,
 * owner-side `onNominalSuccess` for delegations), which is state a wall never
 * feeds. Two benign touches remain, both the module's shared idiom rather than
 * new writes: `isBucketWalled`'s lazy TTL expiry drops an already-expired wall
 * exactly as the next ordinary resolution would, and `resolveConcreteTarget`
 * refreshes a role-step's `target` in place to the model actually serving it
 * — which is also what keeps the walk from ever routing the ROLE NAME as a
 * model id (the pre-refresh `target` can still be `roleRef`). */
export async function resolveTransientStep(
  role: FailoverRole,
  opts?: {
    /**
     * #348: canonical bucket for a step target. BARE targets are the reason
     * this exists: `providerBucketOf("glm-5.3")` says `glm`, but a bare
     * nominal's wall is armed on its credential-filtered `route()` primary
     * (`glm-coding`) — the same canonicalization `classifyNominalBucket`
     * applies to the nominal (failover.ts:645's "the failover module must
     * not make a proxy-side route() call" stance still holds for the SYNC
     * armed walk; here the ASYNC call site injects the resolver, so the
     * module itself stays route-free). Absent (unit callers): bare targets
     * fall back to `providerBucketOf` — the pre-#348 behavior.
     */
    bucketOf?: (target: string) => Promise<string>;
    /**
     * #348 part 3: the overloaded NOMINAL's own bucket. A 529 is the bucket's
     * plan/provider saying "overloaded" — another model drawing on the SAME
     * bucket shares that capacity, so walking there re-pays the overload. A
     * different bucket is a different meter and a legitimate landing.
     */
    nominalBucket?: string;
    /**
     * #598: start the scan STRICTLY AFTER this step index. The connection-class
     * walk advance is the one caller — the step it just paid a round-trip to is
     * the one it must not re-pick, and a transport failure writes no state, so
     * every other predicate below still calls it servable. Absent: scan from 0
     * (the one-shot walk's own resolution, unchanged).
     */
    afterStepIndex?: number;
    /**
     * #693: the request's X-Claudish-Machine. Its config-declared step
     * exclusions are unservable-by-config for THIS request — the overload
     * walk must not land there any more than the armed walk may.
     */
    machine?: string | null;
  }
): Promise<{ step: FailoverStep; stepIndex: number; concrete: string } | null> {
  const rule = rules.get(role);
  if (!rule) return null;
  const fails = stepFailures.get(role);
  const excluded = excludedStepsForMachine(role, opts?.machine);
  for (let i = (opts?.afterStepIndex ?? -1) + 1; i < rule.steps.length; i++) {
    const step = rule.steps[i];
    // #693: config exclusion — the step does not exist for this machine.
    if (excluded?.has(i)) continue;
    // The step MUST ride along (#261 rebase, review of #326 point 2): without
    // it a HEALTHY step closed by a future config _RESET reads as servable
    // here (the closure plane lives in the step's resetAt, not in the
    // stepFailures record) and the walk pays a round-trip at a step the
    // armed resolver would never select. Compiles either way — the param is
    // optional — so no rebase conflict will ever surface this.
    //
    // #331 (review 06/10, point 1): stepTtlBinds, not bare isStepTtlFailed —
    // the walk is the third reader of a frozen role-step that used to skip it
    // however far the delegation had moved: on a nominal 529 the walk then
    // jumped to the NEXT step (or surfaced the 529) while the delegation's
    // current concrete was servable. Same rule as resolveSkippingFailed: a
    // role-step's TTL binds only while the delegation still resolves to the
    // recorded concrete. Composes with #348's concrete-step bucketer below
    // (pins W17-W19 + W20 in proxy-server-overload-walk-route.test.ts).
    if (stepTtlBinds(role, fails?.[i], step)) continue;
    const concrete = step.roleRef ? resolveConcreteTarget(role, step) : step.target;
    if (concrete === null) continue;
    const stepBucket = opts?.bucketOf ? await opts.bucketOf(concrete) : providerBucketOf(concrete);
    if (isBucketWalled(stepBucket)) continue;
    if (opts?.nominalBucket !== undefined && stepBucket === opts.nominalBucket) continue;
    return { step, stepIndex: i, concrete };
  }
  return null;
}

/**
 * How long an auto-armed substitution holds before the nominal model is retried. A
 * provider wall is a window (Z.AI 5h cap, Anthropic weekly, MiniMax quota) that lifts
 * on its own; staying on the substitute until an operator notices wastes the paid
 * plan. Ten minutes recovers promptly while probing at most ~6×/hour.
 */
/**
 * True when the wall on `bucket` still holds. Auto-walls EXPIRE after their TTL:
 * once expired the entry is dropped (the next request through the bucket serves its
 * nominal — the probe), and every (role|bucket) notified-session map is cleared so a
 * re-arm re-notifies. Config-arms never expire (they live in configArmedRoles, not
 * here). Recovery state is NOT seeded here — servedUnderWall holds it per
 * (role, bucket) and onNominalSuccess consumes it on a successful probe.
 *
 * NOTE: step-failure state is intentionally NOT cleared here — the per-step backoff
 * must outlive the wall cycle so a weekly-walled step isn't re-probed every
 * 10 minutes. It is cleared only on full nominal recovery (resetAllStepFailures).
 */
export function isBucketWalled(bucket: string): boolean {
  const entry = walled.get(bucket);
  if (!entry) return false;
  if (Date.now() - entry.since.getTime() < entry.ttlMs) return true;
  walled.delete(bucket);
  for (const key of notifiedSessions.keys()) {
    if (key.endsWith(`|${bucket}`)) notifiedSessions.delete(key);
  }
  // #91 point 3: this disarm escalates the NEXT wall's TTL if it is still up
  // (the re-arm reads this count). A nominal success clears it first.
  const esc = armTtlEscalation.get(bucket);
  armTtlEscalation.set(bucket, { disarms: (esc?.disarms || 0) + 1, lastDisarmAt: Date.now() });
  const nextTtlMs = armTtlFor(bucket);
  logStderr(
    `[Failover] DISARMED bucket ${bucket} → probing nominals (auto-arm TTL elapsed after ${Math.round(
      (Date.now() - entry.since.getTime()) / 60000
    )}min). Re-walls if the wall is still up${
      nextTtlMs > ARM_TTL_STEPS_MS[0] ? ` (next arm TTL grows to ${Math.round(nextTtlMs / 60000)}min)` : ""
    }.`
  );
  return false;
}

/**
 * True when requests for this role must be routed into the cascade. With `bucket`
 * (#275): the request diverts when its OWN nominal's bucket is walled, when the
 * legacy role-wide bucket is walled, or when the role is config-armed — never
 * because some OTHER bucket's nominal maxed. A `machine:<name>` bucket (from
 * machineArmBucket) is active by construction while its `role@name` arm holds.
 * Without `bucket` (banner, health, tests): any wall or role-wide config-arm of
 * the role diverts — a machine arm never does, it concerns one machine's requests.
 */
export function isFailoverActive(
  role: FailoverRole,
  bucket?: string,
  /** #1150(b): true for a request whose model is an alias-only explicit pin —
   * the config-arm branch is skipped, walls still divert. Undefined for every
   * aggregate reader (banner, health, notices, state machines): they speak
   * about the role, not about one request's spelling. */
  armExempt?: boolean
): boolean {
  if (!armExempt && configArmHolding(role, bucket)) return true;
  if (bucket !== undefined) return isBucketWalled(bucket) || isBucketWalled(LEGACY_ROLE_WIDE_BUCKET);
  if (isBucketWalled(LEGACY_ROLE_WIDE_BUCKET)) return true;
  for (const b of walled.keys()) {
    if (isBucketWalled(b)) return true;
  }
  return false;
}

/**
 * The bucket a request must key on when its role is config-armed for its
 * machine (`role@machine` in CLAUDISH_FAILOVER_ACTIVE), else undefined — the
 * caller then computes the nominal's real bucket as usual. Computed once at the
 * route, like the #275 bucket, so the cascade and the notices agree.
 */
export function machineArmBucket(
  role: FailoverRole,
  machine: string | null | undefined,
  /** #1150(b): the model id the CLIENT asked for. An alias-only explicit pin
   * gets no machine-arm bucket on two counts: the arm must not divert it, and
   * keying it on `machine:<name>` would hide its real provider bucket from
   * the walls — the protection a pin keeps. */
  requestedModel?: string | null
): string | undefined {
  if (requestedModel != null && aliasOnlyExplicitPin(requestedModel)) return undefined;
  const m = (machine || "").trim().toLowerCase();
  if (!m || !configArmedMachines.get(role)?.has(m)) return undefined;
  return `${MACHINE_BUCKET_PREFIX}${m}`;
}

/**
 * #1490 — the machine nominal declared for `(role, machine)` by
 * `CLAUDISH_MACHINE_NOMINAL`, if any. The header's value is trimmed and
 * lowercased like `machineArmBucket` does, so both features read one spelling
 * of a machine name. Undefined for a role without an override, a machine
 * without one, and a request that carried no X-Claudish-Machine at all — such a
 * request never matches (the fleet nominal serves, as for every other machine).
 */
export function machineNominalFor(
  role: FailoverRole | null | undefined,
  machine: string | null | undefined
): string | undefined {
  if (!role) return undefined;
  const m = (machine || "").trim().toLowerCase();
  if (!m) return undefined;
  return machineNominals.get(role)?.get(m);
}

/** #1490 — the declared pieces, in declaration order (status, tests). */
export function getMachineNominals(): { role: FailoverRole; machine: string; target: string }[] {
  const out: { role: FailoverRole; machine: string; target: string }[] = [];
  for (const role of FAILOVER_ROLES) {
    for (const [machine, target] of machineNominals.get(role) ?? []) out.push({ role, machine, target });
  }
  return out;
}

/** Currently-armed (role, bucket) pairs with their resolved step, in stable order.
 * Roles config-armed resolve once (bucket "*"); each walled bucket is reported for
 * every role that has actually been serving under it (servedUnderWall) — a wall
 * diverts only the sessions whose nominal sits in it, and those are the pairs that
 * did. */
export function getActiveFailovers(): (ResolvedFailover & { bucket: string })[] {
  const out: (ResolvedFailover & { bucket: string })[] = [];
  for (const role of FAILOVER_ROLES) {
    if (configArmedRoles.has(role)) {
      const { step, stepIndex } = resolveFailoverTarget(role);
      if (step) out.push({ role, step, stepIndex, bucket: LEGACY_ROLE_WIDE_BUCKET });
      continue;
    }
    const seen = new Set<string>();
    for (const key of servedUnderWall.keys()) {
      if (!key.startsWith(`${role}|`)) continue;
      const bucket = key.slice(role.length + 1);
      if (seen.has(bucket) || !isBucketWalled(bucket)) continue;
      seen.add(bucket);
      const rule = rules.get(role);
      if (!rule) continue;
      const { step, stepIndex } = resolveSkippingFailed(role, rule);
      if (step) out.push({ role, step, stepIndex, bucket });
    }
  }
  return out;
}

/**
 * Wall `bucket` after an upstream refusal from a nominal that draws on it. No-op
 * unless CLAUDISH_FAILOVER_AUTO is on and the refusing ROLE has a cascade (the wall
 * is only useful if there is somewhere to divert to — but it walls the BUCKET, so
 * every other role with a nominal in it diverts too). Returns true only on the
 * transition. Re-walling clears stale recovery state for the (role|bucket) pairs of
 * that role — we are back in failover, a recovery notice would mislead.
 *
 * The default bucket is the legacy role-wide one, so `armFailover(role, reason)`
 * keeps its pre-#275 meaning (divert the whole role).
 *
 * `resetAt` (#875) is the lift time the refusal announced, when it named one
 * (`parseResetAtFromBody`). It can only SHORTEN the ladder TTL: a reset that is
 * past, or further off than the ladder step, leaves the ladder exactly as before.
 */
export function armFailover(
  role: FailoverRole,
  reason: string,
  bucket: string = LEGACY_ROLE_WIDE_BUCKET,
  resetAt?: Date
): boolean {
  if (!autoArmEnabled) return false;
  // isBucketWalled (not walled.has) so an EXPIRED wall can re-arm.
  if (isBucketWalled(bucket)) return false;
  const rule = rules.get(role);
  if (!rule) return false;
  const ladderTtlMs = armTtlFor(bucket);
  let ttlMs = ladderTtlMs;
  let liftsAtReset = false;
  if (wallTtlFromReset && resetAt) {
    const untilReset = resetAt.getTime() - Date.now();
    // Strictly future: a refusal that still names a reset already behind us means
    // the window has NOT reopened — the ladder is the right answer, not a re-probe
    // every 30 s.
    if (untilReset > 0 && untilReset + WALL_RESET_MARGIN_MS < ladderTtlMs) {
      ttlMs = untilReset + WALL_RESET_MARGIN_MS;
      liftsAtReset = true;
    }
  }
  walled.set(bucket, { since: new Date(Date.now()), reason, ttlMs });
  for (const key of [...recovering.keys()]) {
    if (key.startsWith(`${role}|`)) recovering.delete(key);
  }
  // A fresh arm voids any recovery: dwell pins must hold again until the
  // nominal proves itself once more (the grace restarts with the next success).
  // A bucket arm voids that bucket's marker; a legacy role-wide arm voids every
  // bucket's (the role-wide wall walls them all).
  if (bucket === LEGACY_ROLE_WIDE_BUCKET) {
    for (const k of nominalRecoveredAt.keys()) {
      if (k.startsWith(`${role}|`)) nominalRecoveredAt.delete(k);
    }
  } else {
    nominalRecoveredAt.delete(roleBucketKey(role, bucket));
  }
  // Seeding the serving memory HERE (not at TTL expiry): the wall's expiry cannot
  // see the role, and a caller that arms without first resolving (tests, and the
  // arm-time log line below) still leaves a recovery breadcrumb. Resolutions
  // during the wall refresh it.
  const { step } = resolveFailoverTarget(role, bucket);
  logStderr(
    `[Failover] ARMED bucket ${bucket} (${role} nominal) → ${step ? step.label : "cascade"} — ${reason}${
      liftsAtReset && resetAt
        ? ` (ttl ${Math.round(ttlMs / 1000)}s, lifts at the announced reset ${resetAt.toISOString()} + ${
            WALL_RESET_MARGIN_MS / 1000
          }s; ladder step was ${Math.round(ladderTtlMs / 60000)}min)`
        : ttlMs > ARM_TTL_STEPS_MS[0]
          ? ` (ttl ${Math.round(ttlMs / 60000)}min, escalated)`
          : ""
    }`
  );
  return true;
}

/**
 * #91 burst/wall discriminator. A 429 that names a SHORT retry delay — the
 * `retry-after` header in seconds, or a body-named relative delay ("Resets in
 * 2 days 13 hr", "try again in 30 seconds") — is a burst: it must not exile the
 * role for AUTO_ARM_TTL_MS. A wall speaks in hours. Returns the delay in ms
 * when one is found AND it is below the ceiling (burst), else null (wall, or
 * no signal — the body predicate decides, exactly as before). Absolute body
 * resets ("reset at 08-25 22:28:00 UTC", GLM's "for 5 hour … will reset at …")
 * intentionally do NOT match: those are walls, and parseResetAtFromBody owns
 * them for the steps.
 */
export function burstRetryAfterMs(headerValue: string | null, body: string): number | null {
  const headerSecs = Number.parseFloat((headerValue || "").trim());
  if (Number.isFinite(headerSecs) && headerSecs >= 0) {
    return headerSecs * 1000 < armRetryAfterCeilingMs ? headerSecs * 1000 : null;
  }
  const m = /(?:reset|retry|try again)[^.\n]{0,40}?\bin (\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b/i.exec(body || "");
  if (m) {
    const unitMs: Record<string, number> = {
      second: 1000, sec: 1000,
      minute: 60_000, min: 60_000,
      hour: 3_600_000, hr: 3_600_000,
      day: 86_400_000,
    };
    const unit = m[2].toLowerCase().replace(/s$/, "");
    const ms = Number(m[1]) * (unitMs[unit] ?? 0);
    return ms > 0 && ms < armRetryAfterCeilingMs ? ms : null;
  }
  return null;
}

export type NominalRefusalVerdict =
  | { outcome: "armed" }
  | { outcome: "burst"; retryAfterMs: number }
  | { outcome: "grace"; count: number; needed: number };

/** Test/config seam for the proxy's wait-and-retry (#91 ARM_GRACE_MS). */
export function getArmGraceMs(): number {
  return armGraceMs;
}

/**
 * Why `armFailover()` returned false, in the operator's words (#1308).
 *
 * Mirrors armFailover's precondition ORDER and nothing else: the caller asks
 * only after a false return, so exactly one of these holds. Read-only — it
 * touches no state, so logging can never change what the refusal did.
 */
function armRefusalCause(role: FailoverRole, bucket: string): string {
  if (!autoArmEnabled) return "auto-arm is off (CLAUDISH_FAILOVER_AUTO) — the refusal was counted, arming is not enabled";
  if (isBucketWalled(bucket)) return `bucket '${bucket}' is already walled — nothing further to arm`;
  const rule = rules.get(role);
  if (!rule) return `no failover rule for role '${role}' — configure CLAUDISH_FAILOVER_${role.toUpperCase()} to make a wall divert`;
  return "armFailover refused without naming a cause (unreachable: the three preconditions above are exhaustive)";
}

/**
 * #91 gate for a qualifying refusal from the NOMINAL model — the single
 * decision point the cascade loop consults instead of calling armFailover
 * directly. Order matters:
 *  1. already armed (typically a concurrent request armed between this
 *     request's handler resolution and its 429) → "armed", the loop serves
 *     from the cascade rather than surfacing a raw 429;
 *  2. burst (short retry-after) → never counts, never arms;
 *  3. under CLAUDISH_FAILOVER_ARM_AFTER consecutive refusals → "grace",
 *     the caller surfaces the 429 (the client ladder retries; a nominal
 *     success clears the run via onNominalSuccess);
 *  4. threshold met → armFailover fires, "armed".
 *
 * `announcedReset` (#1905) is a lift time the refusal carried somewhere the
 * body does not say — a native 429 keeps it in its `anthropic-ratelimit-*`
 * headers, and `parseResetAtFromBody` reads bodies. The body stays first: the
 * announced reset is read only when the body names none, so every provider
 * that announces in its body arms exactly as before. `armFailover` applies
 * the #875 rule to either: shorten only, never lengthen.
 */
export function onNominalRefusal(
  role: FailoverRole,
  reason: string,
  retryAfterHeader: string | null,
  errBody: string,
  bucket: string = LEGACY_ROLE_WIDE_BUCKET,
  announcedReset?: Date
): NominalRefusalVerdict {
  if (isFailoverActive(role, bucket)) return { outcome: "armed" };
  const burst = burstRetryAfterMs(retryAfterHeader, errBody);
  if (burst !== null) {
    logStderr(
      `[Failover] BURST ${role} (${bucket}) — retry-after ${Math.round(burst / 1000)}s names a short window; not arming (a wall speaks in hours)`
    );
    return { outcome: "burst", retryAfterMs: burst };
  }
  const rec = nominalRefusals.get(bucket);
  const count = (rec?.count || 0) + 1;
  if (count >= armAfterRefusals) {
    nominalRefusals.delete(bucket);
    // #875: the refusal's own announced reset bounds the wall (shorten only).
    if (armFailover(role, reason, bucket, parseResetAtFromBody(errBody) ?? announcedReset)) {
      return { outcome: "armed" };
    }
    // autoArmEnabled off or unconfigured rule: behave like the old call site —
    // not armed, not active, the caller surfaces the raw response.
    //
    // SAY SO (#1308). This path used to be silent, and silence made the log
    // lie: the counter climbs, the threshold is met on every second refusal,
    // the record is deleted, and the next refusal logs "1/2" again — so an
    // operator reads "the counter never reaches 2/2" when what actually
    // happened is "the arm was refused by configuration". Measured on
    // 2026-11-30 (po-2027, 10 refusals, `[Z.AI] HTTP 429` wall, log showed
    // 1/2 every time); it cost a fleet lane a misdiagnosis of the arm logic.
    logStderr(
      `[Failover] ARM-REFUSED ${role} (${bucket}) — threshold met (${count}/${armAfterRefusals}) but nothing armed: ${armRefusalCause(role, bucket)}`
    );
    return { outcome: "grace", count, needed: armAfterRefusals };
  }
  nominalRefusals.set(bucket, { count, lastAt: Date.now() });
  logStderr(
    `[Failover] ARM-GRACE ${role} (${bucket}) — qualifying refusal ${count}/${armAfterRefusals} (CLAUDISH_FAILOVER_ARM_AFTER); not arming yet`
  );
  return { outcome: "grace", count, needed: armAfterRefusals };
}

/**
 * Does this upstream failure mean "the budget for this role is gone"? Deliberately
 * narrower than FallbackHandler.isRetryableError: a 404/401 is a wiring mistake, and
 * swapping the model would hide it. Only quota/credit exhaustion arms a failover.
 */
export function isQuotaExhaustion(status: number, body: string): boolean {
  if (status === 402) return true; // payment required
  const lower = (body || "").toLowerCase();
  if (status === 429) {
    // A plain per-minute rate limit is transient and must NOT burn the weekly budget
    // switch; only a plan/quota exhaustion should. A body that names a WINDOW
    // ("per minute"/"per second"/"per hour") is a burst even when it speaks
    // quota vocabulary — Google's per-minute 429 says "Quota exceeded for quota
    // metric 'Generate requests per minute'" (#140). Deliberately NOT handled
    // here: Google's windowless "Resource has been exhausted (e.g. check
    // quota)." is structurally ambiguous (same wording for per-minute and
    // per-day) and must stay arming in the classifier — disambiguating it
    // would reproduce this bug in the other direction. Its burst side is
    // caught one layer up by burstRetryAfterMs: a sub-ceiling Retry-After
    // never arms (a wall speaks in hours).
    if (
      (lower.includes("quota") ||
        lower.includes("credit") ||
        lower.includes("balance") ||
        lower.includes("weekly") ||
        lower.includes("usage limit") ||
        lower.includes("plan limit") ||
        lower.includes("exhaust")) &&
      !lower.includes("per minute") &&
      !lower.includes("per second") &&
      !lower.includes("per hour")
    ) {
      return true;
    }
    // Anthropic weekly usage cap: the body says "rate limit" — the one word this
    // branch exists to distrust — but Anthropic's per-minute bodies always name
    // a WINDOW ("tokens per minute", "requests per minute"), while the cap names
    // the ACCOUNT with no window: "This request would exceed your account's rate
    // limit. Please try again later." Production 2026-08-20: no keyword above
    // matched, the opus cascade never armed through the entire exhaustion
    // window, and every client saw the raw 429 instead of Qwen step 0.
    if (
      lower.includes("exceed your account") &&
      !lower.includes("per minute") &&
      !lower.includes("per second") &&
      !lower.includes("per hour")
    ) {
      return true;
    }
    return false;
  }
  if (status === 400 || status === 403 || status === 500) {
    return (
      lower.includes("insufficient balance") ||
      lower.includes("insufficient credit") ||
      lower.includes("insufficient_quota") ||
      lower.includes("quota exceeded") ||
      lower.includes("allocationquota") ||
      // Kimi Coding (kc@k3) spends a 5-HOUR ROLLING window and answers HTTP 403
      // when it is gone: "You've reached your 5-hour usage limit. Your quota will
      // reset when the current 5-hour window ends. To continue now, purchase extra
      // usage or upgrade your plan". Clients render that 403 as "Failed to
      // authenticate", which is why it was never recognized as a wall at all —
      // and it is ALSO caught by isWiringError's blanket `403 → wiring` rule, so
      // the cascade surfaced it to the client instead of advancing to the step
      // below. A 5-hour subscription window is a wall like any other: without
      // these two wordings the Kimi step never armed and the whole cascade
      // stalled on a spent window (production 2026-09-15, user-reported).
      // Quota is evaluated BEFORE wiring in handleWithCascade, so matching here
      // is what makes the advance happen inside the same request.
      lower.includes("usage limit") ||
      lower.includes("upgrade your plan")
    );
  }
  return false;
}

/**
 * Extract a wall-lift time from a provider error body, when the provider names one.
 *  - Qwen (Alibaba MaaS): "The quota will reset at 08-25 22:28:00 UTC" — MM-DD HH:mm:ss,
 *    year implied (guards a Dec→Jan rollover by rolling a >1-day-past date forward).
 *  - MiniMax: "Resets in 2 days 13 hr" — relative to now.
 * Returns undefined for silent bodies (Mistral's subscription 402, Anthropic's weekly
 * cap, plain per-minute rate limits) — those fall back to the config-declared
 * step.resetAt or the exponential backoff.
 */
export function parseResetAtFromBody(body: string): Date | undefined {
  const text = body || "";
  const abs = /reset at (\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d+)? UTC/i.exec(text);
  if (abs) {
    const year = new Date().getUTCFullYear();
    let d = new Date(
      Date.UTC(year, Number(abs[1]) - 1, Number(abs[2]), Number(abs[3]), Number(abs[4]), Number(abs[5]))
    );
    if (d.getTime() < Date.now() - 24 * 3600_000) {
      d.setUTCFullYear(d.getUTCFullYear() + 1);
    }
    return d;
  }
  // Z.AI / GLM answers `"Usage limit reached for 5 hour. Your limit will reset at
  // 2026-08-12 18:58:34"` — a four-digit year and, decisively, **no timezone marker**,
  // so neither branch above matches (the one above requires `MM-DD` and a literal
  // ` UTC`). Until now GLM's own lift time was discarded and the step fell back to the
  // [10m, 30m, 1h, 4h, 24h] ladder against a wall that states when it opens.
  //
  // The timezone is the whole difficulty, and guessing it is not safe. `resetAt` makes
  // `isStepSkipped` skip the step until that instant, so a value read 8h too late
  // FORFEITS a working lane for 8h, while one read too early costs a single wasted
  // probe. The two errors are not symmetric, so the branch must not rely on being right.
  //
  // It therefore does not guess — it lets the message check itself. The same body states
  // the window ("for 5 hour"), and a reset can never be further off than the window is
  // long. Read as UTC: if the provider means UTC the value lands inside the window and is
  // used; under any other offset it lands outside, we decline it, and the caller keeps
  // exactly today's backoff. Safe under both readings without anyone knowing Z.AI's
  // server timezone.
  const absYmd = /reset at (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/i.exec(text);
  if (absYmd) {
    const d = new Date(
      Date.UTC(
        Number(absYmd[1]),
        Number(absYmd[2]) - 1,
        Number(absYmd[3]),
        Number(absYmd[4]),
        Number(absYmd[5]),
        Number(absYmd[6])
      )
    );
    const ahead = d.getTime() - Date.now();
    const stated = /for (\d+)\s*hours?/i.exec(text);
    // No stated window: bound it generously rather than trusting the value outright.
    const maxAhead = stated ? Number(stated[1]) * 3600_000 : 7 * 24 * 3600_000;
    // The small negative tolerance absorbs clock skew and a wall that just lifted.
    if (ahead >= -5 * 60_000 && ahead <= maxAhead) return d;
    // Implausible as UTC — measured 2026-11-02 (three wall episodes, PR #822): the
    // only emitter of this bare form is Z.AI, and it means Asia/Shanghai (UTC+8);
    // under a UTC reading its resets sit 8-12h ahead, were declined right here, and
    // the wall then waited on the backoff TTL while the window was already open.
    // The shift is a CANDIDATE reading, not an assumption: the plausibility guard
    // runs again on the shifted value, so a body that really were UTC yields a past
    // instant, is declined, and today's backoff applies unchanged. A wrong accept is
    // bounded by the stated window (one probe pays it back); a wrong decline costs
    // the ladder — the guard stays the only judge.
    if (resetTzCandidates) {
      const asShanghai = new Date(d.getTime() - 8 * 3600_000);
      const shiftedAhead = asShanghai.getTime() - Date.now();
      if (shiftedAhead >= -5 * 60_000 && shiftedAhead <= maxAhead) return asShanghai;
    }
    // Implausible under both readings — fall through instead of trusting it.
  }
  const rel = /resets? in (\d+) days?(?:\s+(\d+)\s*h(?:rs?|ours?)?)?/i.exec(text);
  if (rel) {
    const days = Number(rel[1]);
    const hours = rel[2] ? Number(rel[2]) : 0;
    return new Date(Date.now() + days * 24 * 3600_000 + hours * 3600_000);
  }
  return undefined;
}

/** #1883: the longest window `namesShortWindow` calls short. Above it (a daily,
 * weekly or monthly quota) the exponential ladder is the right tool. */
const SHORT_WINDOW_MAX_HOURS = 12;

/**
 * #1883: does this refusal name a usage window of a few hours?
 *
 *  - Kimi Coding: "You've reached your 5-hour usage limit. Your quota will reset when
 *    the current 5-hour window ends." No date, so `parseResetAtFromBody` has nothing to
 *    read and the step fell back on [10m, 30m, 1h, 4h, 24h]. Measured on the hub
 *    2026-12-22: walled 06:03Z, re-probed at 06:13, 06:43 and 07:44, then benched until
 *    11:44Z, while a direct call answered 200 at 11:30Z and the overflow was served by
 *    the PAYG step.
 *  - Z.AI: "Usage limit reached for 5 hour. Your limit will reset at …". It names its
 *    reset, which still extends the bench; the flag only bounds what comes after it.
 *
 * Anchored on "usage limit" next to the hour count, so a retry delay in prose ("try
 * again in 2 hours") is not read as a window. Kill switch, read on every call:
 * `CLAUDISH_FAILOVER_SHORT_WINDOW=0` restores the plain ladder.
 */
export function namesShortWindow(body: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.CLAUDISH_FAILOVER_SHORT_WINDOW || "").trim() === "0") return false;
  const m =
    /\b(\d{1,3})[\s-]?hours?\s+usage limit/i.exec(body || "") ??
    /usage limit reached for (\d{1,3})[\s-]?hours?\b/i.exec(body || "");
  if (!m) return false;
  const hours = Number(m[1]);
  return hours >= 1 && hours <= SHORT_WINDOW_MAX_HOURS;
}

/**
 * Is this failure a *wiring* fault — a bad key, a bad endpoint, a model id typed
 * wrong in a cascade step?
 *
 * This is the explicit negative space of {@link isQuotaExhaustion}, and it exists
 * for one reason: the cascade may advance past an intermediate step that fails for
 * an unrecognized reason (see the fail-forward branch in `handleWithCascade`).
 * Advancing is right for a step that is genuinely unwell, and wrong for a step that
 * is merely *misconfigured* — a mistyped model id would otherwise become permanently
 * invisible, because every request would silently step over it while the cascade
 * looked healthy and quietly ran one step short.
 *
 * Keyed on the machine-readable signature where a provider offers one
 * (`"type":"invalid_model"`, GLM code 1500), with the human message as a fallback
 * anchor for providers that offer none. 401/403/404 need no body: there is no
 * reading of them under which swapping the model is the correct response.
 *
 * Deliberately NOT a catch-all for 400: a payload-shape 400 (e.g. DeepSeek's
 * `reasoning_content must be passed back`) IS worth advancing over, because another
 * provider may well accept the same payload. Only the *identity* errors are pinned.
 */
export function isWiringError(status: number, body: string): boolean {
  if (status === 401 || status === 403 || status === 404) return true;
  if (status !== 400) return false;
  const lower = (body || "").toLowerCase();
  return (
    lower.includes("invalid_model") ||
    lower.includes("invalid model") ||
    lower.includes("model not found") ||
    lower.includes("unknown model")
  );
}

/**
 * Machine-readable identity of an upstream error body — #739(b).
 *
 * The STEP-ADVANCE marker says `HTTP 400 (non-quota)` and nothing else about
 * the body. Measured 29/10: two 400s from the same provider, one recognized
 * and one not 37 s apart, were indistinguishable after the fact — the
 * unrecognized one left no line in any instrument (the failover journal only
 * keeps `[Failover]` markers, and an error response writes no capture), so
 * "find the text difference" had no substrate. This closes that gap at the
 * only place the body is still in hand: the marker.
 *
 * Extracts ONLY structured identity tokens — `error.code`, `error.type`, and
 * a top-level `code` — never free text. A marker that echoed provider prose
 * would put arbitrary upstream bytes on the docker log, which anyone with hub
 * access reads. Top-level `type` is deliberately skipped: Anthropic's error
 * envelope sets it to the literal string "error" on every failure, so it
 * carries no information — and OpenAI's `error.type` is already covered.
 *
 * Bounded on purpose: `[A-Za-z0-9._-]{1,64}` per token, at most two distinct
 * tokens joined by `/`, `""` when the body offers nothing structured. The
 * ordering (code before type) keeps the more specific token first.
 */
export function stepFailBodyClass(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body || "");
  } catch {
    return "";
  }
  if (typeof parsed !== "object" || parsed === null) return "";
  const err = (parsed as Record<string, unknown>).error;
  const errObj = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : null;
  const candidates = [errObj?.code, errObj?.type, (parsed as Record<string, unknown>).code];
  const tokens: string[] = [];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(c)) continue;
    if (!tokens.includes(c)) tokens.push(c);
    if (tokens.length === 2) break;
  }
  return tokens.join("/");
}

/**
 * Called by the cascade loop when the NOMINAL model answered successfully for `role`
 * drawing on `bucket`. Clears that bucket's refusal run and TTL escalation (healthy
 * nominal = fresh episode for the METER) and, if (role|bucket) was serving under a
 * wall whose TTL had just expired, seeds the recovery notice state.
 *
 * Step failures are reset only when NO wall remains anywhere: a sibling bucket's
 * persistent wall (native sonnet walled while z.ai serves nominal successes on
 * every request, measured 2026-09-28) keeps its sessions walking the cascade, and
 * clearing the steps' backoff under it would make every diverted request re-pay a
 * doomed probe on step 0 before advancing.
 */
export function onNominalSuccess(role: FailoverRole, bucket: string = LEGACY_ROLE_WIDE_BUCKET): void {
  // #91: a healthy nominal means a fresh episode for this bucket — the
  // consecutive-refusal run that was building toward a wall is void, and so is the
  // TTL escalation it was feeding (point 3: prompt recovery over damping).
  nominalRefusals.delete(bucket);
  armTtlEscalation.delete(bucket);
  // Verified recovery: a real request just served by the nominal. This is what
  // lets live dwell pins yield back to it (after recoveryGraceMs) — a TTL
  // expiry only starts a probe and must NOT un-pin anything. Stamp the FIRST
  // success of a recovery only (a busy nominal must not keep pushing it
  // forward: measuring since the LAST success, a nominal serving anyone every
  // <grace would hold every pin forever — coordinator probe P1, 01/10), and
  // never under a live wall (an in-flight request admitted before the arm
  // proves nothing about the meter — its stamp would age under the wall and
  // mass-un-pin at the TTL expiry, probe P3). `armFailover` voids the stamp,
  // so `!has` is exactly "first success since the last arm", and a
  // config-armed role never stamps (isFailoverActive is always true for it).
  const recKey = roleBucketKey(role, bucket);
  if (!nominalRecoveredAt.has(recKey) && !isFailoverActive(role, bucket)) {
    nominalRecoveredAt.set(recKey, Date.now());
  }
  const key = roleBucketKey(role, bucket);
  const pending = servedUnderWall.get(key);
  if (pending) {
    servedUnderWall.delete(key);
    recovering.set(key, {
      since: new Date(Date.now()),
      remaining: RECOVERY_CONDENSATIONS,
      prevLabel: pending.label,
      prevDirection: pending.direction,
      prevStepIndex: pending.stepIndex,
      notifiedSessions: new Set(),
    });
    logStderr(
      `[Failover] RECOVERED ${role} (${bucket}) → nominal (was ${pending.label}, the ${ordinal(
        pending.stepIndex
      )} fallback). Recovery notices for ${RECOVERY_CONDENSATIONS} condensations.`
    );
  }
  let wallsRemain = walled.size > 0;
  if (wallsRemain) {
    // Expire what has expired before counting it as remaining.
    let live = 0;
    for (const b of walled.keys()) {
      if (isBucketWalled(b)) live++;
    }
    wallsRemain = live > 0;
  }
  // Withholding the step-backoff reset while ANY bucket is walled is deliberate:
  // a long-lived sibling wall (a Kimi weekly, 7 days) holds it off, but the
  // steps still expire on their own ladder — this is only a loss of EARLY
  // reset, never a leak.
  if (!wallsRemain) resetAllStepFailures(role);
}

/** Recovery entries matching (role[, bucket]) — exact key when bucket is given,
 * any bucket of the role otherwise. Self-clears expired entries. */
function recoveringEntries(
  role?: FailoverRole | null,
  bucket?: string
): { key: string; role: FailoverRole; state: RecoveryState }[] {
  const out: { key: string; role: FailoverRole; state: RecoveryState }[] = [];
  for (const [key, st] of recovering) {
    if (Date.now() - st.since.getTime() > RECOVERY_MAX_MS) {
      recovering.delete(key);
      continue;
    }
    const sep = key.indexOf("|");
    const roleStr = key.slice(0, sep);
    const keyBucket = key.slice(sep + 1);
    if (role && roleStr !== role) continue;
    if (bucket !== undefined && keyBucket !== bucket) continue;
    out.push({ key, role: roleStr as FailoverRole, state: st });
  }
  return out;
}

/** True while recovery notices should fire for `role` (self-clears after TTL). */
export function isRecovering(role: FailoverRole): boolean {
  return recoveringEntries(role).length > 0;
}

// ─── notices ───────────────────────────────────────────────────────────────────

const DIRECTION_TEXT: Record<FailoverDirection, string> = {
  degraded: "slightly weaker than the nominal model",
  improved: "stronger than the nominal model",
  lateral: "roughly equivalent to the nominal model",
};

function ordinal(n: number): string {
  return (["1st", "2nd", "3rd"][n] as string | undefined) ?? `${n + 1}th`;
}

/** The step that actually produced the ok response a request is being handed back (#431 CR B1). */
export interface ServedStepRecord {
  role: FailoverRole;
  step: FailoverStep;
  stepIndex: number;
  /** #681: set when the serve came through ANOTHER role's cascade (a context
   * re-route jumped the request mid-walk). The notice must name the serving
   * cascade's rung — or, when stepIndex is -1, the TARGET role's NOMINAL (the
   * loop synthesizes that record; nothing else can produce a -1 with a step) —
   * under the role the CLIENT asked for, and must never slice the ORIGIN role's
   * steps for the "ahead of it" clause: the indexes belong to different
   * cascades. */
  via?: FailoverRole;
  /** #1490: set when the serve is the role's FLEET nominal, substituted for a
   * MACHINE nominal (`CLAUDISH_MACHINE_NOMINAL`) that cannot serve — its bucket
   * is walled, or this host cannot route it. stepIndex is -1 (a nominal-class
   * serve, never a cascade rung) and `step` carries the fleet target itself. */
  machineNominal?: { target: string; label: string };
  /** #1515: served by the #299-B one-shot OVERLOAD WALK — a substitution that
   * by contract writes NO failure state (no arm, mark, wall or pin). The
   * stream-notice gate keys on `isFailoverActive`, so such a serve would stay
   * silent even with a record; only a `walk` record is announced while nothing
   * is armed. Every other unarmed recorded step keeps the pre-#1515 silence.
   * `triggerStatus` is the HTTP status the nominal answered this request with
   * (529, an exhausted 429/503, a 400 connection_error, a 1302 concurrency
   * refusal): the walk notice states THAT and nothing beyond it — a walk proves
   * one request was not served, never that a plan is exhausted.
   * `hold` (#2075) marks the serve as a WALK HOLD — the same substitution,
   * but one a session keeps for a short window while the nominal stays
   * contended. The notice then says so instead of "for this request only":
   * the text states facts, and the hold's scope IS a fact about it. */
  walk?: { triggerStatus: number; hold?: boolean };
}

/**
 * #431 CR B1: keyed on the Hono Context of the request (WeakMap — the entry dies
 * with the request, never needs a reset between tests). The loop records the step
 * whose response it returns; the notice builders prefer that record over their
 * general resolution, because `resolveFailoverTarget` cannot see request-local
 * skips or the session pin — with skip {0} armed, it kept announcing step 0's
 * name on turns step 1 had just served.
 */
const servedStepRecords = new WeakMap<object, ServedStepRecord>();

/** Loop-side record: the step whose response goes back to the client. No-op
 * without one — EXCEPT a #681 nominal serve (`via` set, stepIndex -1), which
 * must still be announced: a haiku request answered by the sonnet subscription
 * is a substitution, and doctrine says every substitution is announced. */
export function recordServedStepForNotices(
  c: object,
  role: FailoverRole,
  step: FailoverStep | null | undefined,
  stepIndex: number,
  via?: FailoverRole,
  /** #1490: the machine nominal this serve substitutes for (a -1 record of
   * its own: the fleet nominal is not a rung, and no other role's cascade is
   * involved, so `via` would misname it). */
  machineNominal?: { target: string; label: string },
  /** #1515: this serve came from the #299-B one-shot overload walk. The record
   * says so, which is what lets the notice builders announce a substitution
   * that wrote no failure state — nothing else changes. `triggerStatus` is the
   * status the nominal answered with (see `ServedStepRecord.walk`). */
  opts?: { walk: { triggerStatus: number; hold?: boolean } }
): void {
  // No step, no via: the plain nominal produced this response. That is the
  // normal path of every unarmed request — nothing to announce, silent on
  // purpose (#431 CR B1).
  if (!step && !via) return;
  // Past the guard above, `!via` means a STEP arrived with no index. That pair
  // is never legitimate: a step serve always carries its index (the loop reads
  // both from the same `resolved`), and -1 is the NOMINAL's coordinate. Dropping
  // it silently — the pre-#681 behaviour — left the notice builders falling back
  // to the GENERIC resolver (`resolveFailoverTarget`), which cannot see
  // request-local skips or the session pin: it names a rung that did not serve,
  // with no trace of why the record went missing. The very mis-naming #431 CR B1
  // was written to end. Say it out loud instead; the behaviour is unchanged
  // (no record, no banner) so no nominal path moves.
  // #1490: a fleet-nominal record (machineNominal set) is the other legitimate
  // -1 — same reason as `via`: the serve IS a substitution that must be announced.
  if (stepIndex < 0 && !via && !machineNominal) {
    logStderr(
      `[Failover] NOTICE-RECORD DROP: step '${step?.target ?? "?"}' served with stepIndex ${stepIndex} and no via — no record written, the banner falls back to the generic resolver (#681)`
    );
    return;
  }
  servedStepRecords.set(c, {
    role,
    step: step as FailoverStep,
    stepIndex,
    via,
    machineNominal,
    ...(opts?.walk ? { walk: opts.walk } : {}),
  });
}

/** Notice-side read: this request's served step, when it reports `role` (else undefined). */
export function servedStepForNotices(c: object, role?: FailoverRole | null): ServedStepRecord | undefined {
  const rec = servedStepRecords.get(c);
  if (!rec) return undefined;
  if (role && rec.role !== role) return undefined;
  return rec;
}

/**
 * The block appended to a condensation result. Returns null when nothing is armed and
 * nothing is recovering, so the common case adds zero bytes. Emits one line per armed
 * role (onset — fires every /compact while armed) and one per recovering role
 * (recovery — fires RECOVERY_CONDENSATIONS times then clears). Written for the agent
 * that reads it as context: which model is actually serving, which ahead of it is
 * also exhausted, and what to do about it.
 *
 * When `role` is given, only that role is reported: a condensation belongs to one
 * session, and only the failover of THAT session's role is "the model actually
 * serving you". An armed sibling role is someone else's failover — announcing it
 * here tells the agent its own requests are substituted when they are not.
 */
export function buildFailoverNotice(
  role?: FailoverRole | null,
  bucket?: string,
  served?: ServedStepRecord,
  /** #1578 A: `skipRecovery` — the recovery entries are neither announced nor
   * spent (no decrement, no delete). For a caller with no session to dedup, which
   * must not consume a budget shared with the named sessions. */
  opts: { skipRecovery?: boolean } = {}
): string | null {
  const active: (ResolvedFailover & {
    bucket: string;
    via?: FailoverRole;
    machineNominal?: ServedStepRecord["machineNominal"];
  })[] = [];
  // #1515: a WALK-served turn gets the walk's own text. The condensation form
  // below describes an ARMED role ("the requests that follow it are not being
  // served by the nominal model", "the nominal plan is exhausted") — both false
  // for a one-request substitution that wrote no failure state.
  if (served?.walk && served.role === role) {
    return buildWalkNoticeText(served.role, served.step, served.stepIndex, served.walk, served.via);
  }
  if (role) {
    // One session, one (role, bucket): only ITS OWN bucket's diversion is "the
    // model actually serving you" — a sibling bucket's wall is someone else's
    // failover and must not be announced here (#275).
    //
    // #431 CR B1: `served` is the step the loop actually returned a response
    // from for THIS request. When present it wins over the general resolver,
    // which cannot see request-local skips: a turn served by the SUCCESSOR
    // after a skipped step otherwise announced the skipped step's name.
    // #681: a jumped serve records the CLIENT's role with the TARGET cascade's
    // step (or its nominal) — the record survives the jump and the banner names
    // what actually answered, never the origin role's refusing rung.
    const servedRec = served && served.role === role ? served : undefined;
    if (servedRec) {
      active.push({
        role,
        step: servedRec.step,
        stepIndex: servedRec.stepIndex,
        bucket: bucket ?? LEGACY_ROLE_WIDE_BUCKET,
        via: servedRec.via,
        machineNominal: servedRec.machineNominal,
      });
    } else {
      const { step, stepIndex } = resolveFailoverTarget(role, bucket);
      if (step) active.push({ role, step, stepIndex, bucket: bucket ?? LEGACY_ROLE_WIDE_BUCKET });
    }
  } else {
    active.push(...getActiveFailovers());
  }
  const rec = recoveringEntries(role, bucket);
  if (active.length === 0 && rec.length === 0) return null;

  const lines: string[] = [];
  for (const a of active) {
    const { role, step, stepIndex } = a;
    // #681: a jumped serve names the serving cascade — and never slices the
    // ORIGIN role's steps for the "ahead of it" clause (the stepIndex belongs
    // to the TARGET cascade; the names would come from the wrong list). A -1
    // index on a via-record is the TARGET role's NOMINAL (the synthesized #681
    // record), not a fallback rung.
    // #1490: the fleet nominal standing in for a machine's own nominal is a
    // nominal-class serve (-1): named as what it is, never as a fallback rung.
    const suffix = a.machineNominal
      ? `the fleet \`${a.role}\` nominal — this machine's own nominal ${a.machineNominal.label} is temporarily exhausted`
      : a.via && a.via !== a.role
        ? stepIndex < 0
          ? `the \`${a.via}\` nominal (context re-route #681)`
          : `the ${ordinal(stepIndex)} fallback of the \`${a.via}\` cascade (context re-route #681)`
        : `the ${ordinal(stepIndex)} fallback`;
    const ahead = !a.via && stepIndex > 0
      ? ` (${rules
          .get(role)!
          .steps.slice(0, stepIndex)
          .map((s) => s.label)
          .join(", ")} ahead of it ${stepIndex === 1 ? "is" : "are"} also exhausted)`
      : "";
    const bits = [
      `- \`${role}\` is being served by **${step.label}** (\`${step.target}\`) — ${suffix}${ahead}, ${DIRECTION_TEXT[step.direction]}.`,
    ];
    if (step.note) bits.push(`  ${step.note}`);
    lines.push(bits.join("\n"));
  }
  for (const r of rec) {
    if (opts.skipRecovery) continue;
    const roleLabel = r.role.charAt(0).toUpperCase() + r.role.slice(1);
    const recal =
      r.state.prevDirection === "improved"
        ? `You were stronger than nominal under ${r.state.prevLabel}; scale back to your normal ${roleLabel} capability.`
        : `The context you inherit was built under a weaker model (${r.state.prevLabel}) — resume your normal working scope: you can take on tasks you deferred under the substitute.`;
    lines.push(
      `- \`${r.role}\` is **back on the nominal ${roleLabel} model** after serving as ${r.state.prevLabel} (the ${ordinal(
        r.state.prevStepIndex
      )} fallback). ${recal}`
    );
    // Decrement after emitting; clear when the budget of condensations is spent.
    r.state.remaining -= 1;
    if (r.state.remaining <= 0) recovering.delete(r.key);
  }

  const header =
    active.length === 0 && rec.length > 0
      ? "**[claudish] Nominal model restored.** One or more roles are back on their nominal model after a budget failover:"
      : "**[claudish] Failover model active.** This condensation, and the requests that follow it, are not being served by the nominal model:";
  return [
    "",
    "---",
    "",
    header,
    "",
    ...lines,
    "",
    "This is a cascade of budget substitutions, not an error — the nominal plan is exhausted or being conserved. Keep working; adjust your expectations to the model actually serving you.",
  ].join("\n");
}

/**
 * Append the failover/recovery notice to a collected Anthropic message, in place.
 * Called on the non-streaming path (`/compact` and any `stream: false` caller).
 * Pass the requesting session's role so the notice covers only that role's
 * failover. Appends to the trailing text block when there is one (clients may read
 * `content[0]`), otherwise pushes one. Never throws — a malformed message must not
 * turn a working condensation into a failed one.
 */
export function appendFailoverNoticeToMessage(
  message: any,
  role?: FailoverRole | null,
  bucket?: string,
  served?: ServedStepRecord
): void {
  try {
    const notice = buildFailoverNotice(role, bucket, served);
    if (!notice) return;
    if (!message || !Array.isArray(message.content)) return;

    for (let i = message.content.length - 1; i >= 0; i--) {
      const block = message.content[i];
      if (block?.type === "text" && typeof block.text === "string") {
        block.text += notice;
        return;
      }
    }
    message.content.push({ type: "text", text: notice.replace(/^\n+/, "") });
  } catch {
    // Notice is best-effort by design; see doc comment.
  }
}

/** Depth-aware stream notice for an ARMED role: names the step + what's exhausted
 * ahead of it. Addressed to the substitute model about to generate. `heldBy`
 * names an operator config-arm (role-wide, or `role@machine` with its machine):
 * the nominal is then NOT exhausted, and saying so would state a false fact. */
function buildStreamNoticeText(
  role: FailoverRole,
  step: FailoverStep,
  stepIndex: number,
  heldBy?: { machine: string | null },
  /** #1490: the machine nominal this serve stands in for. */
  machineNominal?: { target: string; label: string }
): string {
  const roleLabel = role.charAt(0).toUpperCase() + role.slice(1);
  // Name the steps still downstream — a serving step read alone looks like the
  // rest of the cascade (e.g. Kimi) was dropped from the config.
  const remaining = rules.get(role)!.steps.slice(stepIndex + 1);
  const remainder =
    remaining.length > 0 ? `Remaining fallbacks: ${remaining.map((s) => s.label).join(", ")}. ` : "";
  if (machineNominal) {
    // A nominal-class serve (stepIndex -1): the whole cascade is downstream.
    // Facts only — which model answers, whose nominal it is, what is exhausted.
    // The tail is one of the three fixed capability sentences, so the #747
    // history strip still recognises the banner.
    return `[claudish] You are serving this session as ${step.label} (\`${step.target}\`) — the fleet ${roleLabel} nominal, in place of this machine's own nominal ${machineNominal.label} (\`${machineNominal.target}\`), which is temporarily exhausted. ${remainder}Capability is roughly equivalent; continue the work as normal.`;
  }
  const aheadLabels = rules
    .get(role)!
    .steps.slice(0, stepIndex)
    .map((s) => s.label)
    .join(", ");
  const isAre = stepIndex === 1 ? "is" : "are";
  const why = heldBy
    ? `because the operator routes the ${roleLabel} role${
        heldBy.machine ? ` of ${heldBy.machine}` : ""
      } away from its nominal model${stepIndex > 0 ? ` and ${aheadLabels} ahead of you ${isAre} temporarily exhausted` : ""}. `
    : `because the nominal ${roleLabel} model${
        stepIndex > 0 ? ` and ${aheadLabels} ahead of you ${isAre} also` : ""
      } temporarily exhausted. `;
  const prefix = `[claudish] You are serving this session as ${step.label} (\`${step.target}\`) — the ${ordinal(
    stepIndex
  )} fallback for the ${roleLabel} role, ${why}`;
  // The operator's per-step note (`..._NOTE`) rides here too, after the
  // capability sentence — the condensation notice already carried it, the
  // per-session notice did not.
  const note = step.note ? ` ${step.note}` : "";
  if (step.direction === "degraded") {
    return (
      prefix +
      remainder +
      `Capability note: ${step.label} is weaker than the nominal ${roleLabel} model; the inherited context may reflect the nominal's stronger output.` +
      note
    );
  }
  if (step.direction === "improved") {
    return (
      prefix +
      remainder +
      `Capability note: ${step.label} is stronger than the nominal ${roleLabel} model.` +
      note
    );
  }
  return prefix + remainder + `Capability is roughly equivalent; continue the work as normal.` + note;
}

/** The operator config-arm holding this (role, bucket) diversion, if any. */
export function configArmHolding(role: FailoverRole, bucket?: string): { machine: string | null } | undefined {
  if (configArmedRoles.has(role)) return { machine: null };
  if (bucket?.startsWith(MACHINE_BUCKET_PREFIX)) {
    const machine = bucket.slice(MACHINE_BUCKET_PREFIX.length);
    if (configArmedMachines.get(role)?.has(machine)) return { machine };
  }
  return undefined;
}

// ─── #747 (b): history strip + request-side serving note ─────────────────────

/**
 * The serving-banner segment as it sits in ASSISTANT history — the exact
 * shapes `buildStreamNoticeText` (armed cascade) and `buildWalkNoticeText`
 * (#1515 walk) emit: the `[claudish]` prefix, then up to a fixed capability
 * tail, matched from the prefix to the tail's closing period so a FORGED copy
 * that runs straight into model text ("…stronger output.Je vérifie", #747 case
 * 1) strips whole. Labels contain periods ("Kimi K3.1 Pro"), so the tail anchors
 * on the fixed sentences, never on the first `.`. The apostrophe in
 * "nominal's" is matched with `.` — models re-type it as U+2019 when forging.
 *
 * Deliberately NOT covered by this regex: the operator `..._NOTE` tail when it
 * FOLLOWS a banner (free-form text, a wrong cut would mangle real content —
 * since #2004 a note at the HEAD of a text is cut by exact match instead, see
 * `stripLeadingStepNoteEcho`), the recovery banner ("You are back on the
 * nominal") and the condensation notice (`**[claudish] Failover model active.**`)
 * — different shapes, never the observed imitation source (#747 evidence).
 */
const SERVING_NOTICE_SEGMENT = new RegExp(
  `\\[claudish\\] You are serving this session as [^\\n]*?` +
    `(?:Capability note: [^\\n]*?is weaker than the nominal [A-Za-z]+ model; the inherited context may reflect the nominal.s stronger output\\.` +
    `|Capability note: [^\\n]*?is stronger than the nominal [A-Za-z]+ model\\.` +
    `|Capability is roughly equivalent; continue the work as normal\\.` +
    // #1515: the WALK banner's equivalent tail — a fact, no instruction. The
    // armed tail above keeps its wording (a fleet-visible banner is not
    // changed by a walk fix); both must strip, or a walk banner left in
    // history becomes an imitation source again.
    `|Capability is roughly equivalent to the nominal [A-Za-z]+ model.s\\.)`,
  "g"
);

/** Remove every serving-banner segment from a text (#747). Never throws;
 * text without a full-shape match passes through unchanged.
 *
 * #1259 C: the NO_ANTHROPIC reroute's notice is a serving banner too — it
 * enters the assistant turn on `/v1/messages`, so it strips here like the
 * others, or every rerouted turn leaves one more imitation source in history. */
export function stripServingNoticeSegments(text: string): string {
  return stripNativeSubstitutionNoticeSegments(text.replace(SERVING_NOTICE_SEGMENT, ""));
}

/**
 * #2004: every operator note CONFIGURED at startup — the free-form
 * `CLAUDISH_FAILOVER_<ROLE>_NOTE` tails the serving notice used to carry.
 *
 * A small model that copies such a note at the head of its answer leaves it in
 * the assistant history, and every copy is one more example to imitate: on
 * 26/12 a local haiku lane opened EVERY assistant message with its step's
 * `_NOTE` (the note was the last sentence of `system`, the most imitable
 * place there is). The notes are known at startup — they come from the loaded
 * rules — so the history can be cleaned of the echoes.
 *
 * Longest first: a note that is a prefix of another must win the cut.
 */
export function configuredStepNotes(): string[] {
  // Every configured note is listed — the length floor below bounds the CUT,
  // never the listing.
  const out: string[] = [];
  for (const rule of rules.values()) {
    for (const step of rule.steps) {
      if (step.note) out.push(step.note);
    }
  }
  out.sort((a, b) => b.length - a.length);
  return out;
}

/**
 * #2004 (review follow-up): a configured note shorter than this never cuts.
 *
 * The cut is an exact HEAD match, blind to meaning: a two-word note would eat
 * the opening of any legitimate answer that happens to start with the same two
 * words. The shortest note in service measures 34 characters (coordinator's
 * reading of the fleet, 26/12), so the floor changes nothing today — it bounds
 * what a future short note can do. Counted on the note as configured (it is
 * trimmed at load), in the units the head match itself uses (`String.length`).
 */
const STEP_NOTE_ECHO_MIN_LENGTH = 24;

/**
 * #2004: remove a LEADING echo of a configured operator note from a text.
 *
 * Exact match only: the note must sit at the HEAD of the text (after its
 * leading whitespace), character for character. A note that merely APPEARS in
 * the text is left alone — the imitation trigger is the turn-opening pattern,
 * not the sentence itself. The character right after the note must be the end
 * of the text or a whitespace: a note that is the prefix of a longer word is
 * not an echo. The whitespace that separated the note from the rest goes with
 * it; the text that follows is untouched.
 *
 * A note UNDER `STEP_NOTE_ECHO_MIN_LENGTH` cuts nothing, even at the head: an
 * exact match that short is as likely to be the start of a real sentence as an
 * echo.
 *
 * The order of `notes` is trusted — the first note that matches wins, so the
 * caller lists them longest first (`configuredStepNotes`): when one note is
 * the prefix of another, only that order leaves nothing of the longer one
 * behind.
 *
 * Never throws (pure string work).
 */
export function stripLeadingStepNoteEcho(text: string, notes: string[]): string {
  if (!text || !Array.isArray(notes) || notes.length === 0) return text;
  const lead = text.length - text.trimStart().length;
  const rest = text.slice(lead);
  for (const note of notes) {
    // Too short to cut safely, or not at the head of the text.
    if (!note || note.length < STEP_NOTE_ECHO_MIN_LENGTH || !rest.startsWith(note)) continue;
    const after = rest.charAt(note.length);
    if (after !== "" && !/\s/.test(after)) continue; // a prefix of a longer word
    return rest.slice(note.length).replace(/^\s+/, "");
  }
  return text;
}

/**
 * #747 (b): strip serving banners from the ASSISTANT history of an
 * Anthropic-shaped request body, in place, before it is forwarded upstream.
 *
 * The banners stay in content for the human (doctrine 2026-08-12 — the
 * client-visible announcement is unchanged); what the MODEL must know rides
 * the request side instead (`buildServingNoteForRequest`). Every banner left
 * in history is an example the serving model imitates — measured 28/10:
 * GLM-5.3 (the nominal) and Kimi each OPENED a reply with a forged banner
 * copied from history (#747). Assistant-only by design: the stream banner
 * enters ASSISTANT turns, and that turn-opening pattern is the imitation
 * trigger; condensation notices ride the /compact result (other shapes) and
 * are left alone.
 *
 * Whole-block banners (the stream notice's own block 0) drop the block; a
 * banner fused into model text (forged opening, or the /compact append tail)
 * loses the segment only. If stripping would empty a message entirely (a
 * pathological banner-only turn our injection never produces), the message is
 * left untouched — structure preservation beats completeness. Never throws.
 *
 * #2004: a LEADING echo of a configured operator note (`..._NOTE`) is cut the
 * same way, after the banner pass — a small model copied the note at the head
 * of every answer and each copy fed the next (see `configuredStepNotes`). Same
 * switch: this function runs only while `CLAUDISH_FAILOVER_NOTICE_STRIP` is on.
 */
export function stripServingNoticesFromRequestBody(body: any): void {
  try {
    const messages = body?.messages;
    if (!Array.isArray(messages)) return;
    const notes = configuredStepNotes();
    const strip = (text: string): string =>
      stripLeadingStepNoteEcho(stripServingNoticeSegments(text), notes);
    for (const message of messages) {
      if (!message || message.role !== "assistant") continue;
      const content = message.content;
      if (typeof content === "string") {
        const stripped = strip(content);
        if (stripped !== content && stripped.trim() !== "") message.content = stripped;
        continue;
      }
      if (!Array.isArray(content)) continue;
      let changed = false;
      const kept: any[] = [];
      for (const block of content) {
        if (block && block.type === "text" && typeof block.text === "string") {
          const stripped = strip(block.text);
          if (stripped.trim() === "" && stripped !== block.text) {
            changed = true; // banner-only block (the stream notice's own block) — drop it
            continue;
          }
          if (stripped !== block.text) {
            kept.push({ ...block, text: stripped });
            changed = true;
            continue;
          }
        }
        kept.push(block);
      }
      if (changed && kept.length > 0) message.content = kept;
    }
  } catch {
    // Never throws — a malformed body forwards as-is (never-hang priority).
  }
}

/**
 * #2004: is the REQUEST-side serving note armed? OPT-IN — the default is OFF.
 *
 * The note used to ride every substitute-served request (unset = on, `0` = off).
 * A small model that reads it copies it: on 26/12 a local haiku lane opened
 * EVERY assistant message with the step's `_NOTE`, because the note was the
 * LAST sentence of `system` — the most imitable place there is — and the copy
 * in the history became one more example to imitate. The operator's ruling
 * (26/12): the reminder of which model serves belongs at CONDENSATION only.
 *
 * So a seat without the env line now behaves as the hub does since 26/12
 * 00:16Z (`CLAUDISH_FAILOVER_REQUEST_NOTE=0` there); `1` brings the
 * pre-#2004 behaviour back for a seat that measured a need for it. Read per
 * request, like every switch of this family.
 */
export function requestServingNoteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDISH_FAILOVER_REQUEST_NOTE || "").trim() === "1";
}

/**
 * #747 (b): the serving note for the REQUEST side — the same facts the
 * in-content banner states, delivered in the top-level `system` of every
 * request a substitute serves, so the model still knows its capability delta
 * once the banners are stripped from history. Non-consuming by design: unlike
 * `consumeStreamNotice` there is no per-session dedup — the note rides EVERY
 * substitute-served request because the history no longer carries it.
 */
export function buildServingNoteForRequest(
  role: FailoverRole,
  step: FailoverStep,
  stepIndex: number,
  bucket?: string,
  /** #1490: the machine nominal this serve stands in for. */
  machineNominal?: { target: string; label: string }
): string {
  return buildStreamNoticeText(role, step, stepIndex, configArmHolding(role, bucket), machineNominal);
}

/**
 * #2004: the request-side note of an ARMED cascade serve — the #747 text, or
 * null when the opt-in is off (the default). One gate for the two request-side
 * sites of `handleWithCascade` (`proxy-server.ts`): the client-visible banner
 * and the condensation notice are NOT built here and never depend on the gate.
 */
export function buildRequestServingNote(
  role: FailoverRole,
  step: FailoverStep,
  stepIndex: number,
  bucket?: string,
  machineNominal?: { target: string; label: string }
): string | null {
  if (!requestServingNoteEnabled()) return null;
  return buildServingNoteForRequest(role, step, stepIndex, bucket, machineNominal);
}

/**
 * #2004: the request-side note of a WALK-served turn (#1515) — the walk's own
 * text, or null when the opt-in is off (the default). The walk's banner,
 * header and non-streamed append are built by OTHER callers of
 * `buildWalkNoticeText` and are unchanged by the gate.
 */
export function buildRequestWalkNote(
  role: FailoverRole,
  step: FailoverStep,
  stepIndex: number,
  walk: NonNullable<ServedStepRecord["walk"]>,
  via?: FailoverRole
): string | null {
  if (!requestServingNoteEnabled()) return null;
  return buildWalkNoticeText(role, step, stepIndex, walk, via);
}

/**
 * #1515: the notice for a WALK-served turn — ONE text for every channel (the
 * stream banner, the response header, the non-streamed append) and for the
 * #747 request-side note the serving model reads.
 *
 * FACTS ONLY, and only the ones the walk measured (review of #1522, blocking
 * finding 1). The #299-B walk opens on an overload-class answer from the
 * nominal — a 529, an exhausted 429/503, a 400 connection_error, a 1302
 * concurrency refusal, even a proxy-synthesized busy 529 — and it steps over
 * rungs it never called (benched, walled, closed by a future `_RESET`,
 * unroutable, budget-refused) or that died connection-class. About every step
 * ahead of the serving one it therefore knows exactly one thing: that step did
 * not serve THIS request. The armed-cascade wording ("… are also temporarily
 * exhausted") is a claim about state the walk never wrote and cannot observe —
 * a healthy rung closed by a future `_RESET` is skipped exactly like a dead
 * one (route pin W13). So the text names who serves, its rank, the status the
 * nominal attempt ended with, that the substitution is for this request only,
 * and that it recorded no failure state. No instruction (doctrine 2026-08-23:
 * notices state facts, never instructions) — hence the walk's own equivalent
 * tail instead of the armed one's `continue the work as normal`.
 * Keeps the `[claudish] You are serving this session as …` + fixed capability
 * tail shape, so the #747 history strip (`SERVING_NOTICE_SEGMENT`) removes it
 * from assistant history and the request-side note can hand the serving model
 * the same facts (`attemptWalkStep`).
 *
 * @param role the CLIENT's role (the record's `role`)
 * @param walk  the record's `walk` mark — `triggerStatus` is the status the
 *   nominal attempt ended with
 * @param via   the #681 cascade that served, when it is not the client's own
 */
export function buildWalkNoticeText(
  role: FailoverRole,
  step: FailoverStep,
  stepIndex: number,
  walk: NonNullable<ServedStepRecord["walk"]>,
  via?: FailoverRole
): string {
  // The cascade that served: the client's own role, or the #681 target's.
  const cascade = via ?? role;
  const cascadeLabel = cascade.charAt(0).toUpperCase() + cascade.slice(1);
  const jumped = via != null && via !== role;
  const rank = `the ${ordinal(stepIndex)} fallback of the \`${cascade}\` cascade${jumped ? " (context re-route #681)" : ""}`;
  const aheadList = Array.from({ length: stepIndex }, (_, i) => ordinal(i));
  const aheadOrdinals =
    aheadList.length > 1 ? `${aheadList.slice(0, -1).join(", ")} and ${aheadList[aheadList.length - 1]}` : aheadList.join("");
  const ahead =
    stepIndex > 0
      ? ` The ${aheadOrdinals} ${stepIndex === 1 ? "fallback" : "fallbacks"} did not serve this request either.`
      : "";
  // #2075 — a WALK HOLD is the same substitution with a longer scope: the
  // session keeps the step while the nominal stays contended. The walk's
  // wording ("for this request only", "beyond this request") would be FALSE
  // for it, and a notice states facts — so the two phrases follow the mark.
  const heldByWalkHold = walk.hold === true;
  const head =
    `[claudish] You are serving this session as ${step.label} (\`${step.target}\`) — ${rank}, ${heldByWalkHold ? "while the nominal stays contended" : "for this request only"}. ` +
    `The nominal ${cascadeLabel} model did not serve this request (HTTP ${walk.triggerStatus} on the nominal attempt).` +
    ahead +
    ` This substitution recorded no failure state; it says nothing about the availability of any model beyond ${heldByWalkHold ? "this session's hold" : "this request"}. `;
  // The degraded / improved sentences are the armed banner's verbatim (the
  // strip anchors on them); only the equivalent tail differs — no instruction.
  const tail =
    step.direction === "degraded"
      ? `Capability note: ${step.label} is weaker than the nominal ${cascadeLabel} model; the inherited context may reflect the nominal's stronger output.`
      : step.direction === "improved"
        ? `Capability note: ${step.label} is stronger than the nominal ${cascadeLabel} model.`
        : `Capability is roughly equivalent to the nominal ${cascadeLabel} model's.`;
  return head + tail + (step.note ? ` ${step.note}` : "");
}

/**
 * #1515: the walk notice for an ANONYMOUS header-only consumer. The header
 * channel (#229, the OpenAI-compatible ingress) is per-response metadata, so a
 * WALK-served request must announce itself even when the client sent no
 * `metadata.user_id` — the measured incident's consumers (sk-agent class) send
 * none, and `consumeStreamNotice`'s no-session skip would have silenced them
 * again. No session means no dedup: the caller uses this ONLY where the notice
 * rides a header, so nothing is appended to a conversation. Until #1840 that
 * meant "AND the session is absent" — a named session kept the armed channel's
 * one-notice-per-step dedup; since #1840 a named session on the header channel
 * is not deduped either (`namedStreamNoticeTextForHeader`), and the dedup
 * bounds the in-content banner alone. Returns null unless the record is a walk
 * record for `role` — every other shape stays as silent as before #1515.
 */
export function walkNoticeTextForAnonymous(role: FailoverRole, served?: ServedStepRecord): string | null {
  const rec = served && served.role === role ? served : undefined;
  if (!rec?.walk) return null;
  return buildWalkNoticeText(rec.role, rec.step, rec.stepIndex, rec.walk, rec.via);
}

/**
 * #1840: the notice a NAMED session's STREAMED response carries on the header
 * channel (`/v1/chat/completions`, #229) — a substitution is announced on
 * EVERY response, with no dedup.
 *
 * The header is per-response metadata: a programmatic consumer reads each
 * response on its own, so a substitute that is served silently after the first
 * turn is a model change that consumer never hears about. Before #1840 this
 * channel went through `consumeStreamNotice`, whose `announceDepthOnce` mark is
 * the IN-CONTENT banner's bound (a second banner would repeat in the model's
 * own history) and was carried over to the header with it: one header per
 * session per step. Same order of precedence otherwise, so the change is the
 * dedup and nothing else —
 *
 * 1. a WALK-served turn: the walk's text (#1515);
 * 2. a RECOVERING role the session has not been told about yet: the one
 *    per-session "back on the nominal" note, the same mark
 *    `consumeStreamNotice` writes (a session is told once, on either channel),
 *    and no unit of the shared budget (#1588);
 * 3. a substitution — an active diversion, or a #1490 machine-nominal
 *    stand-in — for every other response, the session told already or not.
 *
 * Writes no `announceDepthOnce` mark: a header response leaves the banner's
 * dedup whole. The only other write reachable is `resolveFailoverTarget`'s own
 * `servedUnderWall` record — the same idempotent entry the resolver already
 * writes on every resolution of an armed role. Returns null when nothing is
 * substituted and there is no recovery note to deliver.
 */
export function namedStreamNoticeTextForHeader(
  role: FailoverRole,
  sessionKey: string,
  bucket?: string,
  served?: ServedStepRecord
): string | null {
  const servedRec = served && served.role === role ? served : undefined;
  if (servedRec?.walk) {
    return buildWalkNoticeText(servedRec.role, servedRec.step, servedRec.stepIndex, servedRec.walk, servedRec.via);
  }
  const rec = recoveringEntries(role, bucket)[0]?.state;
  if (rec && !rec.notifiedSessions.has(sessionKey)) {
    rec.notifiedSessions.add(sessionKey);
    return buildStreamRecoveryText(role, rec);
  }
  return armedStreamSubstitution(role, bucket, served)?.text ?? null;
}

/** One-time stream notice for a RECOVERING role: the nominal is back. */
function buildStreamRecoveryText(role: FailoverRole, st: RecoveryState): string {
  const roleLabel = role.charAt(0).toUpperCase() + role.slice(1);
  if (st.prevDirection === "improved") {
    return `[claudish] You are back on the nominal ${roleLabel} model after serving as ${st.prevLabel} (the ${ordinal(
      st.prevStepIndex
    )} fallback), which was stronger than nominal.`;
  }
  return `[claudish] You are back on the nominal ${roleLabel} model after serving as ${st.prevLabel} (the ${ordinal(
    st.prevStepIndex
  )} fallback). The context above may include work done under that substitute.`;
}

/**
 * The ARMED-channel substitution serving a request: the resolved step and the
 * text that names it (#431 CR B1: what actually served, else the resolver).
 * Builds the text and nothing else — no dedup mark (that is `announceDepthOnce`,
 * the in-content banner's bound) — so both stream channels share one builder:
 * the banner dedups the result, the header (#1840) does not. Returns null when
 * no diversion serves the role: not armed, and not a #1490 machine-nominal
 * stand-in (announced even with no wall anywhere — an override this host cannot
 * route hands the turn to the fleet nominal the same way, and it is still a
 * substitution).
 */
function armedStreamSubstitution(
  role: FailoverRole,
  bucket: string | undefined,
  served?: ServedStepRecord
): { stepIndex: number; text: string } | null {
  const servedRec = served && served.role === role ? served : undefined;
  if (!isFailoverActive(role, bucket) && !served?.machineNominal) return null;
  const { step, stepIndex } = servedRec ?? resolveFailoverTarget(role, bucket);
  if (!step) return null;
  return {
    stepIndex,
    text: buildStreamNoticeText(
      role,
      step,
      stepIndex,
      configArmHolding(role, bucket),
      servedRec?.machineNominal
    ),
  };
}

/**
 * Return the one-time stream notice for this role+session, marking the session
 * notified at the current depth. Returns null when there is nothing to announce.
 * This is the IN-CONTENT banner's rule (`prependNoticeToAnthropicStream`); the
 * header channel does not go through it for a substitution since #1840
 * (`namedStreamNoticeTextForHeader`).
 * Recovery takes precedence over the armed branch (a recovering role is not
 * armed); a WALK record takes precedence over both — it describes the turn
 * actually being served (#1515). For an armed role, the
 * notice fires ONCE PER DISTINCT STEP per session (Qwen→GLM mid-session still
 * announces the new substitute), so the agent recalibrates to a change without a
 * re-probe that drops back to an already-announced step re-spamming the notice.
 * Tracking the SET of announced depths (not the last one) is what bounds the notices:
 * a step whose failure state is cleared (resetStepSuccess / resetAllStepFailures —
 * neither clears this map) resolves again, and under the old last-depth comparison
 * that return fired a fresh notice every time the resolver oscillated. Atomic
 * (check + mark in one call) so two concurrent in-flight requests can't both win.
 */
function announceDepthOnce(
  role: FailoverRole,
  bucket: string | undefined,
  sessionKey: string,
  stepIndex: number,
  text: string,
  /** #1522: the dedup space. A walk's depth mark never consumes an armed one. */
  namespace: "armed" | "walk" = "armed"
): string | null {
  const key = roleBucketKey(role, bucket);
  let perPair = notifiedSessions.get(key);
  if (!perPair) {
    perPair = new Map();
    notifiedSessions.set(key, perPair);
  }
  let announced = perPair.get(sessionKey);
  if (!announced) {
    announced = new Set();
    perPair.set(sessionKey, announced);
  }
  const mark = namespace === "walk" ? `walk:${stepIndex}` : `${stepIndex}`;
  if (announced.has(mark)) return null; // already announced this depth, in this namespace, in this session
  announced.add(mark);
  return text;
}

export function consumeStreamNotice(
  role: FailoverRole,
  sessionKey: string | null,
  bucket?: string,
  served?: ServedStepRecord
): string | null {
  if (!sessionKey) return null;

  const servedRec = served && served.role === role ? served : undefined;
  // #1515: a WALK-served turn was served by a substitute, here and now, so it
  // is announced BEFORE the recovery branch: while a role is recovering, its
  // nominal can still answer an overload and hand the turn to the walk — the
  // recovery banner ("You are back on the nominal") would then be false for
  // THIS turn, and taking it here would spend the recovery's one-shot on a
  // turn it does not describe. The walk writes no arm, so `isFailoverActive`
  // could never open the gate below for it: the record's `walk` mark is the
  // licence, and the same per-session, per-step dedup bounds it to ONE notice
  // per step (the banner-storm objection).
  if (servedRec?.walk) {
    return announceDepthOnce(
      role,
      bucket,
      sessionKey,
      servedRec.stepIndex,
      buildWalkNoticeText(servedRec.role, servedRec.step, servedRec.stepIndex, servedRec.walk, servedRec.via),
      "walk"
    );
  }

  const rec = recoveringEntries(role, bucket)[0]?.state;
  if (rec) {
    if (rec.notifiedSessions.has(sessionKey)) return null;
    rec.notifiedSessions.add(sessionKey);
    return buildStreamRecoveryText(role, rec);
  }

  // #431 CR B1: prefer what actually served this request — same rationale as
  // buildFailoverNotice. The announced-depth dedup then keys on the
  // SERVED depth, so a skip-induced depth change still announces once.
  const armed = armedStreamSubstitution(role, bucket, served);
  if (!armed) return null;
  return announceDepthOnce(role, bucket, sessionKey, armed.stepIndex, armed.text);
}

/**
 * Extract a stable per-session key from an Anthropic request payload. Claude Code
 * sends `metadata.user_id` as a JSON string `{"device_id","account_uuid","session_id"}`;
 * we key dedup on `session_id`. Returns null when nothing stable is present (the
 * stream notice is then skipped rather than spammed).
 */
export function extractSessionKey(payload: any): string | null {
  try {
    const uid = payload?.metadata?.user_id;
    if (!uid) return null;
    if (typeof uid === "string") {
      try {
        const p = JSON.parse(uid);
        if (p?.session_id) return String(p.session_id);
      } catch {
        /* not JSON — use the raw string */
      }
      return uid;
    }
    if (uid && typeof uid === "object" && (uid as any).session_id) {
      return String((uid as any).session_id);
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** Test seam: drop all state so a test can install its own environment. */
export function resetFailoverForTests(env?: NodeJS.ProcessEnv): void {
  if (env) {
    initFailover(env);
  } else {
    rules = new Map();
    roleAliases = [];
    autoArmEnabled = false;
    rulesLoaded = false;
    walled.clear();
    configArmedRoles.clear();
    configArmedMachines.clear();
    machineNominals.clear();
    stepFailures.clear();
    stepExclusions.clear();
    recovering.clear();
    servedUnderWall.clear();
    notifiedSessions.clear();
    nominalRefusals.clear();
    armTtlEscalation.clear();
    dwellPins.clear();
    dwellYieldTombstones.clear();
    busyHolds.clear();
    recoveryYields.clear();
    recoveryYieldCooldownMs = 0;
    roleNominalResolver = null;
    roleNominalBucketResolver = null;
    resetLastStepRateCapForTests();
    armAfterRefusals = 2;
    armGraceMs = 0;
    armRetryAfterCeilingMs = 120_000;
    sessionDwellMs = 600_000;
    busyHoldMs = 120_000;
    wallTtlFromReset = true;
  }
}

/**
 * Failover tests — cascade budget substitution, per-step backoff, onset + recovery
 * notices.
 *
 * Operational invariants:
 *  1. Zero configuration ⇒ zero behavior change (ships to machines that never set env).
 *  2. A plain rate limit must NOT burn the weekly budget switch — only genuine
 *     quota/credit exhaustion arms a failover.
 *  3. The notice never breaks a condensation, whatever the message looks like.
 *  4. Per-step backoff outlives the role-arm TTL — a weekly-walled step is not
 *     re-probed every 10 minutes.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import {
  initFailover,
  isFailoverActive,
  getFailoverRule,
  getActiveFailovers,
  armFailover,
  isQuotaExhaustion,
  isWiringError,
  roleFromModelName,
  buildFailoverNotice,
  appendFailoverNoticeToMessage,
  resetFailoverForTests,
  resolveFailoverTarget,
  resolveFailoverTargetForSession,
  resolveTransientStep,
  getSessionDwellPinForTests,
  getDwellYieldTombstoneCountForTests,
  holdBusyStep,
  getBusyHoldCountForTests,
  BUSY_HOLDS_MAX,
  DWELL_TOMBSTONES_MAX,
  markStepFailed,
  namesShortWindow,
  noteConcreteServed,
  parseResetAtFromBody,
  stepFailBodyClass,
  resetStepSuccess,
  resetAllStepFailures,
  onNominalSuccess,
  onNominalRefusal,
  burstRetryAfterMs,
  getArmGraceMs,
  isRecovering,
  consumeStreamNotice,
  extractSessionKey,
  providerBucketOf,
  classifyNominalBucket,
  nativeBucketFor,
  resolveConcreteTarget,
  resolveDelegationExcluding,
  resolveDelegationOwner,
  setRoleNominalResolver,
  setRoleNominalBucketResolver,
  earliestWalledReprobeAt,
  machineArmBucket,
  NATIVE_BUCKET,
  recordServedStepForNotices,
  servedStepForNotices,
  walkNoticeTextForAnonymous,
  buildWalkNoticeText,
  aliasOnlyExplicitPin,
  isBucketWalled,
} from "./failover.js";
import type { DelegationOwner, FailoverStep } from "./failover.js";
import { route } from "../providers/routing-rules.js";
import { DEFAULT_ROUTING_RULES } from "../providers/default-routing-rules.js";

// 1-step config (backward-compatible: no ">" separator).
const OPUS_TO_QWEN = {
  CLAUDISH_FAILOVER_OPUS: "qwen-token-plan@qwen3.8-max",
  CLAUDISH_FAILOVER_OPUS_LABEL: "Qwen 3.8 Max",
  CLAUDISH_FAILOVER_OPUS_DIRECTION: "degraded",
  CLAUDISH_FAILOVER_OPUS_NOTE: "Extended thinking is disabled on this target.",
} as NodeJS.ProcessEnv;

// 3-step cascade: Opus → Qwen 3.8 → GLM-5.2 → DeepSeek PAYG.
const OPUS_CASCADE = {
  CLAUDISH_FAILOVER_OPUS: "qwen-token-plan@qwen3.8-max>gc@glm-5.2>deepseek@deepseek-payg",
  CLAUDISH_FAILOVER_OPUS_LABEL: "Qwen 3.8 Max>GLM-5.2>DeepSeek PAYG",
  CLAUDISH_FAILOVER_OPUS_DIRECTION: "degraded>degraded>improved",
} as NodeJS.ProcessEnv;

const HAIKU_TO_DEEPSEEK = {
  CLAUDISH_FAILOVER_HAIKU: "deepseek@deepseek-v4-flash",
  CLAUDISH_FAILOVER_HAIKU_LABEL: "DeepSeek v4 Flash",
  CLAUDISH_FAILOVER_HAIKU_DIRECTION: "improved",
} as NodeJS.ProcessEnv;

const FABLE_CASCADE = {
  CLAUDISH_FAILOVER_FABLE: "cx@gpt-6-astra>ds@deepseek-v4-flash-vision-exp",
  CLAUDISH_FAILOVER_FABLE_LABEL: "GPT-6 Astra>DeepSeek vision PAYG",
  CLAUDISH_FAILOVER_FABLE_DIRECTION: "lateral>degraded",
  CLAUDISH_FAILOVER_FABLE_NOTE: "Equivalent coding lane>Emergency PAYG lane",
} as NodeJS.ProcessEnv;

beforeEach(() => resetFailoverForTests());

describe("failover — inert by default", () => {
  it("does nothing at all with an empty environment", () => {
    initFailover({} as NodeJS.ProcessEnv);
    expect(isFailoverActive("opus")).toBe(false);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isFailoverActive("haiku")).toBe(false);
    expect(isFailoverActive("fable")).toBe(false);
    expect(getActiveFailovers()).toEqual([]);
    expect(buildFailoverNotice()).toBeNull();
  });

  it("adds zero bytes to a condensation when nothing is armed", () => {
    initFailover({} as NodeJS.ProcessEnv);
    const msg = { content: [{ type: "text", text: "Summary of the session." }] };
    appendFailoverNoticeToMessage(msg);
    expect(msg.content[0].text).toBe("Summary of the session.");
  });

  it("configuring a target without arming it changes no routing", () => {
    initFailover({ ...OPUS_TO_QWEN });
    expect(getFailoverRule("opus")?.steps[0].target).toBe("qwen-token-plan@qwen3.8-max");
    expect(isFailoverActive("opus")).toBe(false);
    expect(buildFailoverNotice()).toBeNull();
  });
});

// ── Cascade parsing ────────────────────────────────────────────────────────────

describe("cascade parsing", () => {
  it("parses a 1-step config (no '>') into a single step", () => {
    initFailover({ ...OPUS_TO_QWEN });
    const rule = getFailoverRule("opus")!;
    expect(rule.steps).toHaveLength(1);
    expect(rule.steps[0]).toMatchObject({
      target: "qwen-token-plan@qwen3.8-max",
      label: "Qwen 3.8 Max",
      direction: "degraded",
      note: "Extended thinking is disabled on this target.",
    });
  });

  it("parses a 3-step cascade and aligns labels/directions", () => {
    initFailover({ ...OPUS_CASCADE });
    const rule = getFailoverRule("opus")!;
    expect(rule.steps.map((s) => s.target)).toEqual([
      "qwen-token-plan@qwen3.8-max",
      "gc@glm-5.2",
      "deepseek@deepseek-payg",
    ]);
    expect(rule.steps.map((s) => s.label)).toEqual([
      "Qwen 3.8 Max",
      "GLM-5.2",
      "DeepSeek PAYG",
    ]);
    expect(rule.steps.map((s) => s.direction)).toEqual([
      "degraded",
      "degraded",
      "improved",
    ]);
  });

  it("parses and aligns a Fable cascade", () => {
    initFailover({ ...FABLE_CASCADE });
    const rule = getFailoverRule("fable")!;
    expect(rule.steps).toEqual([
      {
        target: "cx@gpt-6-astra",
        label: "GPT-6 Astra",
        direction: "lateral",
        note: "Equivalent coding lane",
        resetAt: undefined,
      },
      {
        target: "ds@deepseek-v4-flash-vision-exp",
        label: "DeepSeek vision PAYG",
        direction: "degraded",
        note: "Emergency PAYG lane",
        resetAt: undefined,
      },
    ]);
  });

  // _NOTE is positional, like _RESET: an empty entry is a placeholder for a
  // step without a note. Filtering holes (the old splitSteps read) shifted
  // every later note one step up — `a>>c` showed step 2's note on step 1.
  describe("_NOTE is positional — a hole keeps its step", () => {
    const THREE = {
      CLAUDISH_FAILOVER_HAIKU: "vllm-myia@swift-1.5-27b>mmc@MiniMax-M3.1-Flash>cx@gpt-6-luna",
    } as NodeJS.ProcessEnv;
    const notesOf = (note: string) => {
      initFailover({ ...THREE, CLAUDISH_FAILOVER_HAIKU_NOTE: note });
      return getFailoverRule("haiku")!.steps.map((s) => s.note);
    };

    it("a hole in the middle: `a>>c` puts c on step 2, nothing on step 1", () => {
      expect(notesOf("noteSwift>>noteLuna")).toEqual(["noteSwift", undefined, "noteLuna"]);
    });

    it("a leading hole: `>b` puts b on step 1, nothing on step 0", () => {
      expect(notesOf(">noteMiniMax")).toEqual([undefined, "noteMiniMax", undefined]);
    });

    it("a blank entry is a hole too (trimmed)", () => {
      expect(notesOf("a> >c")).toEqual(["a", undefined, "c"]);
    });

    it("hole-free values read exactly as before (the 28/11 hub values)", () => {
      expect(notesOf("only step 0")).toEqual(["only step 0", undefined, undefined]);
      expect(notesOf("a>b")).toEqual(["a", "b", undefined]);
      expect(notesOf(">")).toEqual([undefined, undefined, undefined]);
      expect(notesOf("a>")).toEqual(["a", undefined, undefined]);
      expect(notesOf("")).toEqual([undefined, undefined, undefined]);
    });

    it("extra entries past the last step are ignored", () => {
      expect(notesOf("a>b>c>d")).toEqual(["a", "b", "c"]);
    });
  });

  it("defaults a missing label to the target string", () => {
    initFailover({
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-pro",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    expect(getFailoverRule("sonnet")?.steps[0].label).toBe("ds@deepseek-v4-pro");
    // direction defaults to degraded (never flatter).
    expect(getFailoverRule("sonnet")?.steps[0].direction).toBe("degraded");
  });

  it("pads mismatched label count with defaults rather than mis-routing", () => {
    initFailover({
      CLAUDISH_FAILOVER_OPUS: "a@one>b@two>c@three",
      CLAUDISH_FAILOVER_OPUS_LABEL: "Only One Label",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    });
    const steps = getFailoverRule("opus")!.steps;
    expect(steps[0].label).toBe("Only One Label");
    expect(steps[1].label).toBe("b@two"); // fell back to target
    expect(steps[2].label).toBe("c@three");
  });
});

// ── Manual + automatic arming ──────────────────────────────────────────────────

describe("failover — arming", () => {
  it("arms the roles named in CLAUDISH_FAILOVER_ACTIVE", () => {
    initFailover({
      ...OPUS_TO_QWEN,
      ...HAIKU_TO_DEEPSEEK,
      CLAUDISH_FAILOVER_ACTIVE: "opus,haiku",
    });
    expect(isFailoverActive("opus")).toBe(true);
    expect(isFailoverActive("haiku")).toBe(true);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(getActiveFailovers().map((a) => a.role)).toEqual(["opus", "haiku"]);
    // Resolved step is step 0 for each armed role.
    expect(getActiveFailovers().map((a) => a.stepIndex)).toEqual([0, 0]);
  });

  it("arms Fable and advances through its cascade", () => {
    initFailover({ ...FABLE_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "fable" });
    expect(isFailoverActive("fable")).toBe(true);
    expect(resolveFailoverTarget("fable").step?.target).toBe("cx@gpt-6-astra");
    expect(buildFailoverNotice("fable")).toContain("GPT-6 Astra");

    markStepFailed("fable", 0, "Astra quota wall");
    expect(resolveFailoverTarget("fable").step?.target).toBe(
      "ds@deepseek-v4-flash-vision-exp"
    );
    expect(consumeStreamNotice("fable", "fable-session")).toContain("2nd fallback");
  });

  it("auto-arms Fable and reports recovery after the nominal returns", () => {
    const realNow = Date.now;
    let clock = 1_000_000;
    Date.now = () => clock;
    try {
      initFailover({ ...FABLE_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
      expect(armFailover("fable", "HTTP 402")).toBe(true);
      expect(isFailoverActive("fable")).toBe(true);
      clock += 11 * 60 * 1000;
      expect(isFailoverActive("fable")).toBe(false);
      onNominalSuccess("fable");
      expect(isRecovering("fable")).toBe(true);
      expect(consumeStreamNotice("fable", "fable-recovery")).toContain(
        "back on the nominal Fable"
      );
    } finally {
      Date.now = realNow;
    }
  });

  it("does not arm a role whose target is unconfigured", () => {
    initFailover({ CLAUDISH_FAILOVER_ACTIVE: "opus" });
    expect(isFailoverActive("opus")).toBe(false);
    expect(buildFailoverNotice()).toBeNull();
  });

  it("tolerates junk in the active list without arming anything unintended", () => {
    initFailover({ ...OPUS_TO_QWEN, CLAUDISH_FAILOVER_ACTIVE: "opus, bogus ,, " });
    expect(isFailoverActive("opus")).toBe(true);
    expect(getActiveFailovers()).toHaveLength(1);
  });

  it("treats 'none' as off", () => {
    initFailover({ ...OPUS_TO_QWEN, CLAUDISH_FAILOVER_ACTIVE: "none" });
    expect(isFailoverActive("opus")).toBe(false);
  });

  it("refuses to auto-arm unless CLAUDISH_FAILOVER_AUTO is set", () => {
    initFailover({ ...OPUS_TO_QWEN });
    expect(armFailover("opus", "HTTP 429")).toBe(false);
    expect(isFailoverActive("opus")).toBe(false);
  });

  it("arms once, and reports the transition only once", () => {
    initFailover({ ...OPUS_TO_QWEN, CLAUDISH_FAILOVER_AUTO: "1" });
    expect(armFailover("opus", "HTTP 429 weekly limit")).toBe(true);
    expect(armFailover("opus", "HTTP 429 weekly limit")).toBe(false);
  });

  it("cannot auto-arm a role with no configured cascade", () => {
    initFailover({ CLAUDISH_FAILOVER_AUTO: "1" });
    expect(armFailover("sonnet", "HTTP 402")).toBe(false);
  });
});

// ── Machine-scoped config arm (`role@machine`) ─────────────────────────────────
//
// The operator diverts ONE machine's role to its cascade (a calibration load
// on our own vLLM from one machine) without moving any other machine: the
// role-wide form diverts every machine of the fleet.

describe("failover — machine-scoped config arm (role@machine)", () => {
  const HAIKU_LOCAL = {
    CLAUDISH_FAILOVER_HAIKU: "vllm-myia@qwen3.6-35b-a3b>role:sonnet",
    CLAUDISH_FAILOVER_HAIKU_LABEL: "Swift local>Sonnet role",
    CLAUDISH_FAILOVER_HAIKU_DIRECTION: "degraded>improved",
    CLAUDISH_FAILOVER_HAIKU_NOTE: "A much smaller model than the nominal.>",
    CLAUDISH_FAILOVER_SONNET: "mistral@glm-5.3",
  } as NodeJS.ProcessEnv;

  it("arms the role for that machine's bucket only — never role-wide", () => {
    initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    const mine = machineArmBucket("haiku", "myia-po-2027");
    expect(mine).toBe("machine:myia-po-2027");
    expect(isFailoverActive("haiku", mine)).toBe(true);
    expect(resolveFailoverTarget("haiku", mine).step?.target).toBe("vllm-myia@qwen3.6-35b-a3b");
    // Every other reading of the role stays nominal.
    expect(isFailoverActive("haiku")).toBe(false);
    expect(isFailoverActive("haiku", "minimax-coding")).toBe(false);
    expect(machineArmBucket("haiku", "myia-po-2025")).toBeUndefined();
    expect(machineArmBucket("haiku", null)).toBeUndefined();
    expect(machineArmBucket("sonnet", "myia-po-2027")).toBeUndefined();
    expect(getActiveFailovers()).toEqual([]); // role-less notices never announce it
  });

  it("matches the machine header case-insensitively", () => {
    initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_ACTIVE: "haiku@MYIA-PO-2027" });
    expect(machineArmBucket("haiku", " Myia-Po-2027 ")).toBe("machine:myia-po-2027");
  });

  it("coexists with role-wide arms and ignores an empty machine or an unconfigured role", () => {
    initFailover({
      ...HAIKU_LOCAL,
      ...OPUS_TO_QWEN,
      CLAUDISH_FAILOVER_ACTIVE: "opus, haiku@m1 haiku@m2, haiku@, fable@m1",
    });
    expect(isFailoverActive("opus")).toBe(true);
    expect(machineArmBucket("haiku", "m1")).toBe("machine:m1");
    expect(machineArmBucket("haiku", "m2")).toBe("machine:m2");
    expect(isFailoverActive("haiku")).toBe(false); // `haiku@` is not a role-wide arm
    expect(machineArmBucket("fable", "m1")).toBeUndefined(); // no fable cascade
  });

  it("the session notice states the operator routing (not an exhaustion) and carries the step note", () => {
    initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    const text = consumeStreamNotice("haiku", "s-po2027", machineArmBucket("haiku", "myia-po-2027"))!;
    expect(text).toContain("Swift local");
    expect(text).toContain("the operator routes the Haiku role of myia-po-2027 away from its nominal model");
    expect(text).not.toContain("temporarily exhausted");
    expect(text).toContain("A much smaller model than the nominal.");
    // Other machines' sessions get nothing.
    expect(consumeStreamNotice("haiku", "s-other", "minimax-coding")).toBeNull();
  });

  it("a real wall still reads as an exhaustion (wording unchanged off the config arm)", () => {
    initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_AUTO: "1" });
    armFailover("haiku", "HTTP 402", "minimax-coding");
    const text = consumeStreamNotice("haiku", "s-wall", "minimax-coding")!;
    expect(text).toContain("because the nominal Haiku model temporarily exhausted");
  });

  // ── #552 review, non-blocking pins ──

  const captureStderr = (fn: () => void): string[] => {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      fn();
    } finally {
      (process.stderr as any).write = realWrite;
    }
    return lines;
  };

  it("N: the startup banner names the live machine arm and its step", () => {
    const lines = captureStderr(() =>
      initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" })
    );
    const banner = lines.filter((l) => l.includes("[Failover] configured="));
    expect(banner.length).toBe(1);
    expect(banner[0]).toContain("haiku@myia-po-2027→Swift local");
  });

  it("T: a re-init without the arm drops the machine arm", () => {
    initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    expect(machineArmBucket("haiku", "myia-po-2027")).toBe("machine:myia-po-2027");
    initFailover({ ...HAIKU_LOCAL });
    expect(machineArmBucket("haiku", "myia-po-2027")).toBeUndefined();
  });

  it("U: resetFailoverForTests() drops the machine arm", () => {
    initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    resetFailoverForTests();
    expect(machineArmBucket("haiku", "myia-po-2027")).toBeUndefined();
  });

  it("W: the step note appears exactly once in the session notice", () => {
    initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    const text = consumeStreamNotice("haiku", "s-note", machineArmBucket("haiku", "myia-po-2027"))!;
    expect(text.split("A much smaller model than the nominal.").length - 1).toBe(1);
  });

  it("the role-wide config arm reads as operator routing, with no machine named", () => {
    initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_ACTIVE: "haiku" });
    const text = consumeStreamNotice("haiku", "s-rolewide", "minimax-coding")!;
    expect(text).toContain("because the operator routes the Haiku role away from its nominal model");
    expect(text).not.toContain("temporarily exhausted");
  });

  it("a second @ in the machine is ignored with a log, never armed", () => {
    const lines = captureStderr(() =>
      initFailover({ ...HAIKU_LOCAL, CLAUDISH_FAILOVER_ACTIVE: "haiku@m1@m2, haiku@myia-po-2027@" })
    );
    expect(lines.filter((l) => l.includes("Ignoring malformed machine")).length).toBe(2);
    expect(machineArmBucket("haiku", "m1@m2")).toBeUndefined();
    expect(machineArmBucket("haiku", "m1")).toBeUndefined();
    expect(machineArmBucket("haiku", "myia-po-2027@")).toBeUndefined();
    expect(machineArmBucket("haiku", "myia-po-2027")).toBeUndefined();
    expect(isFailoverActive("haiku")).toBe(false);
  });
});

// #1150(b): arms never divert an alias-only explicit pin; walls still do.
// The measured incident (20/11): nb_coder pinning `mmc@MiniMax-M3.1-Flash`
// was diverted by `haiku@myia-po-2028` for 12/12 requests. Three zeros say no
// live traffic relies on the arm side; the wall side is what aliases are for.
describe("failover — #1150(b) explicit pins exempt from config arms, not walls", () => {
  const PIN_SETUP = {
    CLAUDISH_FAILOVER_HAIKU: "vllm-myia@qwen3.6-35b-a3b>role:sonnet",
    CLAUDISH_FAILOVER_HAIKU_LABEL: "Swift local>Sonnet role",
    CLAUDISH_FAILOVER_HAIKU_DIRECTION: "degraded>improved",
    CLAUDISH_FAILOVER_SONNET: "mistral@glm-5.3",
    CLAUDISH_FAILOVER_ROLE_MODELS: "minimax-m3:haiku",
  } as NodeJS.ProcessEnv;
  const PIN = "minimax-coding@MiniMax-M3.1-Flash"; // alias carries the role; no role keyword
  const BARE = "MiniMax-M3.1-Flash"; // same alias, no explicit provider

  it("aliasOnlyExplicitPin classifies exactly the pin shape — keyword ids and bare names are not pins", () => {
    // The shape test itself is state-free; the alias classification below needs
    // the aliases loaded (beforeEach wipes them).
    expect(aliasOnlyExplicitPin(PIN)).toBe(true);
    expect(aliasOnlyExplicitPin(BARE)).toBe(false); // no explicit provider
    expect(aliasOnlyExplicitPin("or@anthropic/claude-sonnet-2026")).toBe(false); // role keyword: current behavior, out of #1150 scope
    expect(aliasOnlyExplicitPin(null)).toBe(false);
    expect(aliasOnlyExplicitPin(undefined)).toBe(false);
    initFailover({ ...PIN_SETUP });
    expect(roleFromModelName(PIN)).toBe("haiku"); // the alias is what carries the role
  });

  it("AC1 — a machine-scoped arm never diverts the pin: no grant bucket, nominal resolves", () => {
    initFailover({ ...PIN_SETUP, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    // The route computes the request bucket as machineArmBucket ?? real bucket.
    expect(machineArmBucket("haiku", "myia-po-2027", PIN)).toBeUndefined(); // arm grant skipped for the pin
    const pinDecision = classifyNominalBucket(PIN, () => false); // explicit provider ⇒ the bucket variant
    const bucket = machineArmBucket("haiku", "myia-po-2027", PIN) ?? ("bucket" in pinDecision ? pinDecision.bucket : undefined);
    expect(bucket).toBe("minimax-coding"); // the pin's real provider bucket — what walls read
    expect(resolveFailoverTarget("haiku", bucket, undefined, "myia-po-2027", PIN)).toEqual({
      step: null,
      stepIndex: -1,
    });
    // The machine-blind aggregate reading is unchanged (banner/health world):
    expect(
      resolveFailoverTarget("haiku", machineArmBucket("haiku", "myia-po-2027")).step?.target
    ).toBe("vllm-myia@qwen3.6-35b-a3b");
  });

  it("AC2 — a wall on the pin's own provider bucket still walks the cascade", () => {
    initFailover({ ...PIN_SETUP, CLAUDISH_FAILOVER_AUTO: "1", CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    armFailover("haiku", "HTTP 402", "minimax-coding");
    expect(isBucketWalled("minimax-coding")).toBe(true);
    const wallDecision = classifyNominalBucket(PIN, () => false); // explicit provider ⇒ the bucket variant
    const bucket = machineArmBucket("haiku", "myia-po-2027", PIN) ?? ("bucket" in wallDecision ? wallDecision.bucket : undefined);
    expect(bucket).toBe("minimax-coding"); // without the machineArmBucket guard this reads machine:myia-po-2027 and the wall goes blind
    const resolved = resolveFailoverTarget("haiku", bucket, undefined, "myia-po-2027", PIN);
    expect(resolved.step?.target).toBe("vllm-myia@qwen3.6-35b-a3b");
  });

  it("AC3 — the bare alias name under the same arm is still diverted", () => {
    initFailover({ ...PIN_SETUP, CLAUDISH_FAILOVER_ACTIVE: "haiku@myia-po-2027" });
    expect(aliasOnlyExplicitPin(BARE)).toBe(false);
    expect(machineArmBucket("haiku", "myia-po-2027", BARE)).toBe("machine:myia-po-2027");
    expect(
      resolveFailoverTarget("haiku", "machine:myia-po-2027", undefined, "myia-po-2027", BARE).step?.target
    ).toBe("vllm-myia@qwen3.6-35b-a3b");
  });

  it("AC4 — a role-wide arm exempts the pin too, while the aggregate reading stays diverted", () => {
    initFailover({ ...PIN_SETUP, CLAUDISH_FAILOVER_ACTIVE: "haiku" });
    expect(isFailoverActive("haiku")).toBe(true); // the banner still announces the arm
    expect(resolveFailoverTarget("haiku", "minimax-coding", undefined, undefined, PIN)).toEqual({
      step: null,
      stepIndex: -1,
    });
    expect(resolveFailoverTarget("haiku", undefined, undefined, undefined, PIN)).toEqual({
      step: null,
      stepIndex: -1,
    });
  });

  // Mutations (each executed, each observed red — 22/11):
  //  - neutralizing armExempt at resolveFailoverTarget turns AC4 red (the
  //    role-wide arm holds on ANY bucket, only the exemption stops it; AC1
  //    survives it thanks to the machineArmBucket guard alone — the machine
  //    arm never held a real provider bucket).
  //  - dropping the guard in machineArmBucket turns AC1 AND AC2 red — the pin
  //    keys on machine:myia-po-2027, the arm diverts it again, and the wall on
  //    minimax-coding goes blind (the request serves the walled nominal).
});

// ── #693 — per-machine step exclusion ──────────────────────────────────────────

describe("#693 — per-machine step exclusion (CLAUDISH_FAILOVER_STEP_EXCLUDE)", () => {
  // The mandate shape (hub 2026-10-25): ONE global haiku cascade, but ai-01's
  // ~330k condensation prompts must never land on the local engine when the
  // nominal walls — its walk starts at role:sonnet. Everyone else keeps vllm
  // as step 0.
  const MANDATE_ENV = {
    CLAUDISH_FAILOVER_HAIKU: "vllm-myia@swift-1.5-27b!own>role:sonnet>ds@deepseek-payg",
    CLAUDISH_FAILOVER_SONNET: "mistral@glm-5.3>kc@k3.1-pro",
    CLAUDISH_FAILOVER_ACTIVE: "haiku",
    CLAUDISH_FAILOVER_STEP_EXCLUDE: "vllm-myia@swift-1.5-27b:myia-ai-01",
  } as NodeJS.ProcessEnv;

  const captureStderr = (fn: () => void): string[] => {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      fn();
    } finally {
      (process.stderr as any).write = realWrite;
    }
    return lines;
  };

  beforeEach(() => {
    setRoleNominalResolver((r) => (r === "sonnet" ? "gc@glm-5.3" : undefined));
  });

  it("the named machine's walk skips the excluded step; every other machine keeps it", () => {
    const lines = captureStderr(() => initFailover(MANDATE_ENV));
    expect(lines.some((l) => l.includes("STEP-EXCLUDE haiku[0]") && l.includes("myia-ai-01"))).toBe(
      true
    );
    // The excluded machine lands on role:sonnet — its delegation resolves to
    // the sonnet nominal, exactly the mandated "Minimax > Role Sonnet" tail.
    const ai01 = resolveFailoverTarget("haiku", "minimax-coding", undefined, "myia-ai-01");
    expect(ai01.stepIndex).toBe(1);
    expect(ai01.step!.roleRef).toBe("sonnet");
    expect(ai01.step!.target).toBe("gc@glm-5.3");
    // Machine-blind (canary, notices) and every other machine keep step 0 —
    // the `!own` class suffix must not break target matching either.
    expect(resolveFailoverTarget("haiku", "minimax-coding").stepIndex).toBe(0);
    expect(
      resolveFailoverTarget("haiku", "minimax-coding", undefined, "myia-po-2023").stepIndex
    ).toBe(0);
    // Unarmed-role resolutions stay nominal whatever the machine.
    resetFailoverForTests({
      ...MANDATE_ENV,
      CLAUDISH_FAILOVER_ACTIVE: undefined,
    } as NodeJS.ProcessEnv);
    expect(
      resolveFailoverTarget("haiku", "minimax-coding", undefined, "myia-ai-01")
    ).toEqual({ step: null, stepIndex: -1 });
  });

  it("matches machine and target case-insensitively, and accepts several machines", () => {
    // Comma separates ENTRIES; machines within one entry are space-separated.
    initFailover({
      ...MANDATE_ENV,
      CLAUDISH_FAILOVER_STEP_EXCLUDE: "VLLM-MYIA@Swift-1.5-27b:Myia-AI-01 myia-po-2028",
    } as NodeJS.ProcessEnv);
    for (const m of ["myia-ai-01", "MYIA-AI-01", " myia-po-2028 "]) {
      expect(resolveFailoverTarget("haiku", "minimax-coding", undefined, m).stepIndex).toBe(1);
    }
    expect(resolveFailoverTarget("haiku", "minimax-coding", undefined, "myia-po-2023").stepIndex).toBe(0);
  });

  it("an unknown target or malformed entry is ignored with a log — inert, never arming", () => {
    const lines = captureStderr(() =>
      initFailover({
        ...MANDATE_ENV,
        CLAUDISH_FAILOVER_STEP_EXCLUDE: "vllm-myia@nope-model:myia-ai-01, justgarbage, targetonly:",
      } as NodeJS.ProcessEnv)
    );
    expect(lines.some((l) => l.includes("no cascade step matches"))).toBe(true);
    expect(lines.filter((l) => l.includes("Ignoring malformed CLAUDISH_FAILOVER_STEP_EXCLUDE")).length).toBe(2);
    // Nothing armed a diversion, no walk changed.
    expect(resolveFailoverTarget("haiku", "minimax-coding", undefined, "myia-ai-01").stepIndex).toBe(0);
  });

  it("an exclusion naming EVERY step of a role is dropped at load (machine-stranding refused)", () => {
    const lines = captureStderr(() =>
      initFailover({
        ...MANDATE_ENV,
        CLAUDISH_FAILOVER_STEP_EXCLUDE:
          "vllm-myia@swift-1.5-27b:myia-ai-01, role:sonnet:myia-ai-01, ds@deepseek-payg:myia-ai-01",
      } as NodeJS.ProcessEnv)
    );
    expect(lines.some((l) => l.includes("named every step"))).toBe(true);
    // The walk for myia-ai-01 is back to the global one.
    expect(resolveFailoverTarget("haiku", "minimax-coding", undefined, "myia-ai-01").stepIndex).toBe(0);
  });

  it("the last-step PAYG fallback refuses an EXCLUDED last step — the raw refusal surfaces", () => {
    initFailover({
      CLAUDISH_FAILOVER_HAIKU: "gc@glm-5.3>ds@deepseek-payg",
      CLAUDISH_FAILOVER_ACTIVE: "haiku",
      CLAUDISH_FAILOVER_STEP_EXCLUDE: "ds@deepseek-payg:myia-ai-01",
    } as NodeJS.ProcessEnv);
    // Every earlier step TTL-failed: the fallback is the only candidate left.
    markStepFailed("haiku", 0, "glm walled");
    expect(resolveFailoverTarget("haiku", "minimax-coding", undefined, "myia-ai-01")).toEqual({
      step: null,
      stepIndex: -1,
    });
    // A machine without the exclusion keeps the PAYG bet.
    expect(resolveFailoverTarget("haiku", "minimax-coding", undefined, "myia-po-2023").stepIndex).toBe(1);
  });

  it("a dwell pin on a step newly excluded for the machine yields and re-pins at the machine's walk", () => {
    initFailover(MANDATE_ENV);
    // A machine-blind resolution (notice/canary seam) pins the session on step 0.
    resolveFailoverTargetForSession("haiku", "s-ai01", "minimax-coding");
    expect(getSessionDwellPinForTests("haiku", "s-ai01")?.stepIndex).toBe(0);
    // The same session resolving WITH its machine header cannot hold an
    // excluded step — it yields, walks to role:sonnet, and re-pins there.
    const r = resolveFailoverTargetForSession("haiku", "s-ai01", "minimax-coding", undefined, "myia-ai-01");
    expect(r.stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("haiku", "s-ai01")?.stepIndex).toBe(1);
    // Another machine's session keeps its step-0 pin untouched.
    resolveFailoverTargetForSession("haiku", "s-po2023", "minimax-coding");
    resolveFailoverTargetForSession("haiku", "s-po2023", "minimax-coding", undefined, "myia-po-2023");
    expect(getSessionDwellPinForTests("haiku", "s-po2023")?.stepIndex).toBe(0);
  });

  it("the #299-B overload walk skips the machine's excluded step (review pin: mutation left the suite green)", async () => {
    // The body and the doc claim the exclusion rides EVERY walk — armed,
    // session, AND the transient overload walk. The first two were pinned;
    // deleting the guard inside resolveTransientStep left the whole family
    // green (verified during review of #694), so this pin holds the third.
    initFailover(MANDATE_ENV);
    // Machine-blind (the one-shot walk's own resolution) and every other
    // machine keep step 0 — the walk is unchanged for them.
    const blind = await resolveTransientStep("haiku");
    expect(blind?.stepIndex).toBe(0);
    const po2023 = await resolveTransientStep("haiku", { machine: "myia-po-2023" });
    expect(po2023?.stepIndex).toBe(0);
    // The excluded machine's overload walk starts past the engine — the same
    // subtraction as its armed walk, landing on the role:sonnet delegation.
    const ai01 = await resolveTransientStep("haiku", { machine: "myia-ai-01" });
    expect(ai01?.stepIndex).toBe(1);
    expect(ai01?.step.roleRef).toBe("sonnet");
  });
});

// ── #1828 — a content refusal skips the pinned step for THIS resolution only ──

describe("#1828 — a content-refusal skip leaves the session's dwell pin exactly as it was", () => {
  // A refusal is about the REQUEST's text, not about the step and not about the
  // session: the walk must still reach the successor (the caller passes the
  // skipped indexes in `skipSteps` too), but NO dwell state may be written —
  // neither moved to the successor (#431's rule, right for a step that cannot
  // take this session) nor created for a session that had none.
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "s0@fake-s0>s1@fake-s1>s2@fake-s2",
    CLAUDISH_FAILOVER_ACTIVE: "sonnet",
  } as NodeJS.ProcessEnv;
  const BUCKET = "fake-bucket";

  const captureStderr = (fn: () => void): string[] => {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      fn();
    } finally {
      (process.stderr as any).write = realWrite;
    }
    return lines;
  };

  /** The two sets the loop passes for a content skip: the walk's `skipSteps`
   *  AND the request-only set — the same indexes. */
  const contentSkip = (idx: number) => {
    const s = new Set([idx]);
    return { skipSteps: s, requestOnly: s };
  };

  beforeEach(() => {
    setRoleNominalResolver((r) => (r === "sonnet" ? "nom@fake-nom" : undefined));
    initFailover(ENV);
  });

  it("a pinned session resolves the successor for THIS call, keeps its pin, and is back on the pinned step next call", () => {
    markStepFailed("sonnet", 0, "s0 benched");
    expect(resolveFailoverTargetForSession("sonnet", "s-1828-a", BUCKET).stepIndex).toBe(1);
    const before = getSessionDwellPinForTests("sonnet", "s-1828-a");
    expect(before?.stepIndex).toBe(1);

    const { skipSteps, requestOnly } = contentSkip(1);
    const lines = captureStderr(() => {
      expect(
        resolveFailoverTargetForSession("sonnet", "s-1828-a", BUCKET, skipSteps, undefined, null, requestOnly)
          .stepIndex
      ).toBe(2);
    });
    // Same step, same stamps, same expiry: not moved, not deleted, not renewed.
    expect(getSessionDwellPinForTests("sonnet", "s-1828-a")).toEqual(before);
    expect(
      lines.filter((l) => l.includes("kept on step 1") && l.includes("content refusal for this request only (#1828)"))
        .length
    ).toBe(1);
    expect(lines.some((l) => l.includes("yielded") || l.includes("forfeited"))).toBe(false);
    // …and the session's very next request resolves the pinned step again.
    expect(resolveFailoverTargetForSession("sonnet", "s-1828-a", BUCKET).stepIndex).toBe(1);
  });

  // Mutation: drop the `requestOnlySkips?.has(pin.stepIndex)` branch ⇒ the
  // first test goes red — the pin falls to #431's yield and moves to step 2.
  it("the #431 control: the SAME skip without the request-only set moves the pin to the successor", () => {
    markStepFailed("sonnet", 0, "s0 benched");
    resolveFailoverTargetForSession("sonnet", "s-1828-b", BUCKET);
    expect(getSessionDwellPinForTests("sonnet", "s-1828-b")?.stepIndex).toBe(1);
    expect(resolveFailoverTargetForSession("sonnet", "s-1828-b", BUCKET, new Set([1])).stepIndex).toBe(2);
    // #431's rule, unchanged: the pin yielded and re-pinned where this session
    // is served now.
    expect(getSessionDwellPinForTests("sonnet", "s-1828-b")?.stepIndex).toBe(2);
  });

  // Mutation: drop the early `return resolved` ⇒ this goes red (the walk
  // re-pins the unpinned session at the successor).
  it("an unpinned session is not pinned at the successor — its next request re-decides from the walk", () => {
    markStepFailed("sonnet", 0, "s0 benched");
    const { skipSteps, requestOnly } = contentSkip(1);
    expect(
      resolveFailoverTargetForSession("sonnet", "s-1828-c", BUCKET, skipSteps, undefined, null, requestOnly).stepIndex
    ).toBe(2);
    expect(getSessionDwellPinForTests("sonnet", "s-1828-c")).toBeNull();
    // Nothing skipped yet on the next request: the walk starts at the refused
    // step again (one cheap 400) rather than riding the successor for a dwell
    // it never earned.
    expect(resolveFailoverTargetForSession("sonnet", "s-1828-c", BUCKET).stepIndex).toBe(1);
  });

  it("writes no failure state: the refused step stays servable for every other session, and no forfeit is recorded", () => {
    markStepFailed("sonnet", 0, "s0 benched");
    const { skipSteps, requestOnly } = contentSkip(1);
    const lines = captureStderr(() => {
      resolveFailoverTargetForSession("sonnet", "s-1828-d", BUCKET, skipSteps, undefined, null, requestOnly);
    });
    // Another session, same instant: a mark would TTL-freeze the step 10 min.
    expect(resolveFailoverTarget("sonnet", BUCKET).stepIndex).toBe(1);
    // #276's forfeit is for a step that DIED — this one refused a text.
    expect(getDwellYieldTombstoneCountForTests("sonnet")).toBe(0);
    expect(lines.some((l) => l.includes("died non-quota"))).toBe(false);
  });
});

// ── #2080 — a busy step is left for a short hold, not for a dwell ──

describe("#2080 — a busy skip holds the step for a fixed time and pins nothing", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "s0@fake-s0>s1@fake-s1>s2@fake-s2",
    CLAUDISH_FAILOVER_ACTIVE: "sonnet",
  } as NodeJS.ProcessEnv;
  const BUCKET = "fake-bucket";
  const T0 = 1_800_000_000_000;
  const realNow = Date.now;
  let clock = T0;

  beforeEach(() => {
    clock = T0;
    Date.now = () => clock;
    setRoleNominalResolver((r) => (r === "sonnet" ? "nom@fake-nom" : undefined));
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  const next = (key: string) => resolveFailoverTargetForSession("sonnet", key, BUCKET).stepIndex;
  const pinOf = (key: string) => getSessionDwellPinForTests("sonnet", key);
  /** What the loop does on `reason=busy`: record the hold, then resolve the
   *  next attempt with the step in the request's own skips. */
  const busySkip = (key: string, stepIndex: number, skipped: number[] = [stepIndex]) => {
    holdBusyStep("sonnet", key, stepIndex);
    return resolveFailoverTargetForSession("sonnet", key, BUCKET, new Set(skipped)).stepIndex;
  };

  // Mutation b1 (drop the no-write return) ⇒ red: the pin at step 1 slides with
  // every request, the measured defect.
  it("an active session is back on the busy step when the hold lapses, however often it asked meanwhile", () => {
    expect(next("s-2080-a")).toBe(0);
    expect(busySkip("s-2080-a", 0)).toBe(1);
    for (let s = 5; s < 120; s += 5) {
      clock = T0 + s * 1000;
      expect(next("s-2080-a")).toBe(1); // the hold keeps one provider meanwhile
    }
    clock = T0 + 120_000;
    expect(next("s-2080-a")).toBe(0); // and it does not slide
  });

  it("the pin that sat on the busy step is kept as it was, none is written at the successor", () => {
    expect(next("s-2080-b")).toBe(0);
    const before = pinOf("s-2080-b");
    expect(before?.stepIndex).toBe(0);
    clock = T0 + 1_000;
    expect(busySkip("s-2080-b", 0)).toBe(1);
    expect(pinOf("s-2080-b")).toEqual(before);
    expect(next("s-2080-b")).toBe(1);
    expect(pinOf("s-2080-b")).toEqual(before);
  });

  it("a pin a WALL wrote on the busy step keeps its protection through the hold", () => {
    markStepFailed("sonnet", 0, "s0 benched");
    expect(next("s-2080-c")).toBe(1);
    const before = pinOf("s-2080-c");
    expect(busySkip("s-2080-c", 1)).toBe(2);
    expect(pinOf("s-2080-c")).toEqual(before);
    clock = T0 + 120_000;
    expect(next("s-2080-c")).toBe(1);
  });

  // Mutation b2 (hold without the servability check) ⇒ red.
  it("the hold is ignored when no later step can serve: a busy step beats a benched one", () => {
    expect(busySkip("s-2080-d", 0)).toBe(1);
    markStepFailed("sonnet", 1, "s1 benched");
    expect(next("s-2080-d")).toBe(2);
    markStepFailed("sonnet", 2, "s2 benched");
    expect(next("s-2080-d")).toBe(0);
  });

  it("two busy steps in one walk are both left alone", () => {
    expect(busySkip("s-2080-e", 0)).toBe(1);
    expect(busySkip("s-2080-e", 1, [0, 1])).toBe(2);
    expect(next("s-2080-e")).toBe(2);
    expect(pinOf("s-2080-e")).toBeNull();
    clock = T0 + 120_000;
    expect(next("s-2080-e")).toBe(0);
  });

  it("the hold belongs to one session and one role", () => {
    expect(busySkip("s-2080-f", 0)).toBe(1);
    expect(next("s-2080-other")).toBe(0);
    expect(resolveFailoverTarget("sonnet", BUCKET).stepIndex).toBe(0);
  });

  it("a landing at the nominal still clears the session's pin", () => {
    initFailover({ CLAUDISH_FAILOVER_SONNET: ENV.CLAUDISH_FAILOVER_SONNET, CLAUDISH_FAILOVER_AUTO: "1" } as NodeJS.ProcessEnv);
    armFailover("sonnet", "walled", BUCKET, new Date(T0 + 30_000));
    expect(next("s-2080-g")).toBe(0);
    expect(pinOf("s-2080-g")?.stepIndex).toBe(0);
    expect(busySkip("s-2080-g", 0)).toBe(1);
    clock = T0 + 60_000; // the wall is over, the hold is not
    expect(next("s-2080-g")).toBe(-1);
    expect(pinOf("s-2080-g")).toBeNull();
  });

  it("CLAUDISH_FAILOVER_BUSY_HOLD_MS=0 restores the dwell pin at the successor; another value sets the length", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_BUSY_HOLD_MS: "0" } as NodeJS.ProcessEnv);
    expect(busySkip("s-2080-h", 0)).toBe(1);
    expect(pinOf("s-2080-h")?.stepIndex).toBe(1);
    initFailover({ ...ENV, CLAUDISH_FAILOVER_BUSY_HOLD_MS: "30000" } as NodeJS.ProcessEnv);
    expect(busySkip("s-2080-h", 0)).toBe(1);
    clock = T0 + 29_999;
    expect(next("s-2080-h")).toBe(1);
    clock = T0 + 30_000;
    expect(next("s-2080-h")).toBe(0);
    // A restart of the failover state forgets the holds with the rest.
    holdBusyStep("sonnet", "s-2080-h", 0);
    initFailover(ENV);
    expect(getBusyHoldCountForTests("sonnet")).toBe(0);
  });

  it("without a session key, or with the dwell off, nothing is held", () => {
    holdBusyStep("sonnet", null, 0);
    expect(getBusyHoldCountForTests("sonnet")).toBe(0);
    initFailover({ ...ENV, CLAUDISH_FAILOVER_SESSION_DWELL_MS: "0" } as NodeJS.ProcessEnv);
    holdBusyStep("sonnet", "s-2080-i", 0);
    expect(getBusyHoldCountForTests("sonnet")).toBe(0);
  });

  it("the map is capped: lapsed holds go first, then the oldest", () => {
    for (let i = 0; i < BUSY_HOLDS_MAX; i++) holdBusyStep("sonnet", `cap-${i}`, 0);
    expect(getBusyHoldCountForTests("sonnet")).toBe(BUSY_HOLDS_MAX);
    holdBusyStep("sonnet", "cap-new", 0);
    expect(getBusyHoldCountForTests("sonnet")).toBe(BUSY_HOLDS_MAX);
    expect(next("cap-0")).toBe(0); // the oldest was dropped
    expect(next("cap-1")).toBe(1);
    clock = T0 + 120_000;
    holdBusyStep("sonnet", "cap-late", 0);
    expect(getBusyHoldCountForTests("sonnet")).toBe(1);
  });
});

// ── #1998 — a walk that skipped a step on the request's images writes no pin ──

describe("#1998 — a media step-skip touches no dwell pin", () => {
  // The image count is a property of the REQUEST, not of the session. A walk
  // that skipped a step on it writes no pin at the step it landed on, and a
  // pin already sitting on the skipped step is kept exactly as it was — so the
  // session's next image-free request resolves that step again. Whatever else
  // the walk skipped: a later step's context or busy refusal says nothing
  // about whether the media-refused step can serve the image-free requests.
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "s0@fake-s0>s1@fake-s1>s2@fake-s2",
    CLAUDISH_FAILOVER_ACTIVE: "sonnet",
  } as NodeJS.ProcessEnv;
  const BUCKET = "fake-bucket";

  const captureStderr = (fn: () => void): string[] => {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      fn();
    } finally {
      (process.stderr as any).write = realWrite;
    }
    return lines;
  };

  /** What the loop passes for a skip: `skipSteps` carries EVERY skipped index
   *  (the walk's exclusion), `mediaSkips` the subset refused on the image
   *  count — two Set objects, as in the loop. */
  const skips = (all: number[], media: number[]) => ({
    skipSteps: new Set<number>(all),
    mediaSkips: new Set<number>(media),
  });
  const mediaWalk = (key: string, skipSteps: ReadonlySet<number>, mediaSkips: ReadonlySet<number>) =>
    resolveFailoverTargetForSession("sonnet", key, BUCKET, skipSteps, undefined, null, undefined, mediaSkips);
  const markers = (lines: string[]) =>
    lines.filter(
      (l) =>
        l.includes("[Failover] DWELL sonnet") && l.includes("media skip wrote no pin") && l.includes("(#1998)")
    );

  beforeEach(() => {
    setRoleNominalResolver((r) => (r === "sonnet" ? "nom@fake-nom" : undefined));
    initFailover(ENV);
  });

  // Mutation k2 (drop the no-write return) ⇒ red — the unpinned session is
  // pinned at the successor: the measured defect, 968 requests on the paid step.
  it("unpinned session: the walk reaches the successor, no pin is written, and the next request re-decides from the walk", () => {
    const { skipSteps, mediaSkips } = skips([0], [0]);
    const lines = captureStderr(() => {
      expect(mediaWalk("s-1998-a", skipSteps, mediaSkips).stepIndex).toBe(1);
    });
    expect(getSessionDwellPinForTests("sonnet", "s-1998-a")).toBeNull();
    expect(markers(lines).length).toBe(1);
    expect(markers(lines)[0]).toContain("step(s) 0 refused this request's images (#1998)");
    expect(lines.some((l) => l.includes("pinned to step"))).toBe(false);
    expect(lines.some((l) => l.includes("yielded"))).toBe(false);
    // The next request (image-free) starts at step 0 again — nothing was held.
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-a", BUCKET).stepIndex).toBe(0);
  });

  // Mutation k1 (drop the `mediaSkips?.has(pin.stepIndex)` branch) ⇒ red —
  // #431's yield deletes the pin (null where `before` is expected).
  it("pinned at the skipped step: the pin is kept exactly as it was, and the next request holds it", () => {
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-b", BUCKET).stepIndex).toBe(0);
    const before = getSessionDwellPinForTests("sonnet", "s-1998-b");
    expect(before?.stepIndex).toBe(0);
    const { skipSteps, mediaSkips } = skips([0], [0]);
    const lines = captureStderr(() => {
      expect(mediaWalk("s-1998-b", skipSteps, mediaSkips).stepIndex).toBe(1);
    });
    // Same step, same stamps, same expiry: not moved, not deleted, not renewed.
    expect(getSessionDwellPinForTests("sonnet", "s-1998-b")).toEqual(before);
    expect(lines.some((l) => l.includes("yielded"))).toBe(false);
    expect(markers(lines).length).toBe(1);
    expect(markers(lines)[0]).toContain("; pin kept on step 0 (#1998)");
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-b", BUCKET).stepIndex).toBe(0);
  });

  it("mixed (a later step refused the context too): the pin is still kept, and none is written at the deeper step", () => {
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-c", BUCKET).stepIndex).toBe(0);
    const before = getSessionDwellPinForTests("sonnet", "s-1998-c");
    const { skipSteps, mediaSkips } = skips([0, 1], [0]);
    expect(mediaWalk("s-1998-c", skipSteps, mediaSkips).stepIndex).toBe(2);
    // Step 1 stays oversized for this session; step 0 never said it could not
    // serve it — so the session is not parked on step 2.
    expect(getSessionDwellPinForTests("sonnet", "s-1998-c")).toEqual(before);
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-c", BUCKET).stepIndex).toBe(0);
  });

  it("a pin a WALL wrote on the media-skipped step keeps its protection: the next request does not probe the walled step", () => {
    markStepFailed("sonnet", 0, "s0 benched");
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-d", BUCKET).stepIndex).toBe(1);
    const before = getSessionDwellPinForTests("sonnet", "s-1998-d");
    expect(before?.stepIndex).toBe(1);
    const { skipSteps, mediaSkips } = skips([1], [1]);
    const lines = captureStderr(() => {
      expect(mediaWalk("s-1998-d", skipSteps, mediaSkips).stepIndex).toBe(2);
    });
    expect(getSessionDwellPinForTests("sonnet", "s-1998-d")).toEqual(before);
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-d", BUCKET).stepIndex).toBe(1);
    // Writes no failure state either: another session, same instant, sees the walk unchanged.
    expect(resolveFailoverTarget("sonnet", BUCKET).stepIndex).toBe(1);
    expect(lines.some((l) => l.includes("died non-quota"))).toBe(false);
  });

  // Mutation k2, from the other side: the pin on the context-skipped step is
  // deleted by #431's own yield (that rule stands) — and the media skip of the
  // walk keeps the successor from being pinned.
  it("mixed, pinned on the step that refused the context: #431's yield stands, the media in the walk still writes nothing", () => {
    markStepFailed("sonnet", 0, "s0 benched");
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-e", BUCKET).stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "s-1998-e")?.stepIndex).toBe(1);
    // Step 0 refuses the images, step 1 — the pinned one — overflows.
    const { skipSteps, mediaSkips } = skips([0, 1], [0]);
    expect(mediaWalk("s-1998-e", skipSteps, mediaSkips).stepIndex).toBe(2);
    expect(getSessionDwellPinForTests("sonnet", "s-1998-e")).toBeNull();
    // The next request re-decides: the ordinary walk, and its ordinary pin.
    expect(resolveFailoverTargetForSession("sonnet", "s-1998-e", BUCKET).stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "s-1998-e")?.stepIndex).toBe(1);
  });

  // Mutation k5 (widen the guard to every skip class) ⇒ red — the #431 rule
  // for a context skip is untouched (a busy one has its own hold, #2080).
  it("control: a context skip still re-pins at the successor", () => {
    expect(mediaWalk("s-1998-f", new Set([0]), new Set()).stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "s-1998-f")?.stepIndex).toBe(1);
  });

  // Mutation k7 (drop the per-request WeakSet) ⇒ red — a second resolution of
  // the same walk repeats the line (the loop resolves twice per attempt).
  it("the marker is per REQUEST: a second resolution of the same walk is silent, a new request's is not", () => {
    const first = skips([0], [0]);
    expect(markers(captureStderr(() => mediaWalk("s-1998-g", first.skipSteps, first.mediaSkips))).length).toBe(1);
    expect(markers(captureStderr(() => mediaWalk("s-1998-g", first.skipSteps, first.mediaSkips))).length).toBe(0);
    const second = skips([0], [0]);
    expect(markers(captureStderr(() => mediaWalk("s-1998-g", second.skipSteps, second.mediaSkips))).length).toBe(1);
  });
});

// ── Resolution walk ────────────────────────────────────────────────────────────

describe("resolveFailoverTarget — cascade walk", () => {
  it("returns nominal when the role is not armed", () => {
    initFailover({ ...OPUS_CASCADE });
    expect(resolveFailoverTarget("opus")).toEqual({ step: null, stepIndex: -1 });
  });

  it("returns step 0 when armed and nothing has failed", () => {
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    const r = resolveFailoverTarget("opus");
    expect(r.stepIndex).toBe(0);
    expect(r.step?.target).toBe("qwen-token-plan@qwen3.8-max");
  });

  it("skips a TTL-failed step to the next one", () => {
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    markStepFailed("opus", 0, "qwen weekly wall");
    const r = resolveFailoverTarget("opus");
    expect(r.stepIndex).toBe(1);
    expect(r.step?.target).toBe("gc@glm-5.2");
  });

  it("falls through to the LAST step when all are TTL-failed (PAYG always serves)", () => {
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    markStepFailed("opus", 0, "x");
    markStepFailed("opus", 1, "y");
    markStepFailed("opus", 2, "z");
    const r = resolveFailoverTarget("opus");
    expect(r.stepIndex).toBe(2);
    expect(r.step?.target).toBe("deepseek@deepseek-payg");
  });
});

// ── #261: a config-declared future resetAt CLOSES a healthy step ────────────────
// The 2026-09-25 hub shape: an operator closed the Qwen subscription steps until
// Monday via _RESET, deployed with a drained recreate — and the closure did
// nothing, 865 responses served on the closed step. Root cause: the config value
// only reached the walk through markStepFailed (extending an already-walled
// step's backoff), never closing a healthy one — and the recreate's
// initFailover wiped the very failure state that could have made it bite.
// These tests pin the closure semantics on the config plane alone (count===0).

describe("#261 — config resetAt closes a healthy step (closure gesture)", () => {
  const realNow = Date.now;
  // 1970-01-12: every ISO date below is deterministically future or past.
  const FUTURE = "2097-01-01T00:00:00Z";
  const PAST = "1970-01-01T00:00:00Z";
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("skips a healthy closed step (count===0) — the recreate-wipe shape of 2026-09-25", () => {
    initFailover({
      ...OPUS_CASCADE,
      CLAUDISH_FAILOVER_ACTIVE: "opus",
      CLAUDISH_FAILOVER_OPUS_RESET: `${FUTURE}>>`,
    });
    const r = resolveFailoverTarget("opus");
    expect(r.stepIndex).toBe(1);
    expect(r.step?.target).toBe("gc@glm-5.2");
  });

  it("does NOT fall back to the LAST step when the operator closed it", () => {
    // "PAYG always serves" is a liveness bet; an explicit closure outranks it —
    // serving a closed last step is exactly the inert-closure bug.
    initFailover({
      ...OPUS_CASCADE,
      CLAUDISH_FAILOVER_ACTIVE: "opus",
      CLAUDISH_FAILOVER_OPUS_RESET: `${FUTURE}>${FUTURE}>${FUTURE}`,
    });
    expect(resolveFailoverTarget("opus")).toEqual({ step: null, stepIndex: -1 });
  });

  it("last-step fallback stands when only earlier steps are closed", () => {
    initFailover({
      ...OPUS_CASCADE,
      CLAUDISH_FAILOVER_ACTIVE: "opus",
      CLAUDISH_FAILOVER_OPUS_RESET: `${FUTURE}>${FUTURE}>`,
    });
    const r = resolveFailoverTarget("opus");
    expect(r.stepIndex).toBe(2);
    expect(r.step?.target).toBe("deepseek@deepseek-payg");
  });

  it("a PASSED reset reopens the step (closure is not permanent)", () => {
    initFailover({
      ...OPUS_CASCADE,
      CLAUDISH_FAILOVER_ACTIVE: "opus",
      CLAUDISH_FAILOVER_OPUS_RESET: `${PAST}>>`,
    });
    const r = resolveFailoverTarget("opus");
    expect(r.stepIndex).toBe(0);
    expect(r.step?.target).toBe("qwen-token-plan@qwen3.8-max");
  });

  it("the closure comes from config, not failure state — it survives the initFailover wipe", () => {
    // The recreate shape: failure state recorded, then initFailover clears it.
    // A closure that depended on failure state would reopen at every restart.
    const env = {
      ...OPUS_CASCADE,
      CLAUDISH_FAILOVER_ACTIVE: "opus",
      CLAUDISH_FAILOVER_OPUS_RESET: `${FUTURE}>>`,
    } as NodeJS.ProcessEnv;
    initFailover(env);
    markStepFailed("opus", 1, "step 1 wall"); // irrelevant step, just noise
    initFailover(env); // the recreate: stepFailures wiped
    const r = resolveFailoverTarget("opus");
    expect(r.stepIndex).toBe(1); // step 0 STILL closed (config plane), step 1 fresh
  });

  it("startup attests the closure — one countable marker line per closed step", () => {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      initFailover({
        ...OPUS_CASCADE,
        CLAUDISH_FAILOVER_ACTIVE: "opus",
        CLAUDISH_FAILOVER_OPUS_RESET: `${FUTURE}>>`,
      });
    } finally {
      (process.stderr as any).write = realWrite;
    }
    const closed = lines.filter((l) => l.includes("[Failover] CLOSED opus[0]"));
    expect(closed.length).toBe(1);
    expect(closed[0]).toContain(new Date(FUTURE).toISOString());
    expect(lines.some((l) => l.includes("CLOSED opus[1]"))).toBe(false);
  });

  it("a dwell pin holding on a step the operator just closed yields (live closure, no recreate)", () => {
    // The env-driven harness cannot deliver a closure to a LIVE pin (re-initing
    // wipes the pins), so the closure is applied to the live rule object — the
    // same in-place mutation a config reload would conceptually carry. The pin
    // must yield: serving the pinned step would route around the closure.
    resetFailoverForTests();
    initFailover({
      ...OPUS_CASCADE,
      CLAUDISH_FAILOVER_ACTIVE: "opus",
      CLAUDISH_FAILOVER_SESSION_DWELL_MS: "600000",
    });
    const first = resolveFailoverTargetForSession("opus", "sess-closure", undefined);
    expect(first.stepIndex).toBe(0); // pinned to step 0
    expect(getSessionDwellPinForTests("opus", "sess-closure")).toBeDefined();
    // The operator closes step 0 mid-session.
    getFailoverRule("opus")!.steps[0].resetAt = new Date(FUTURE);
    const second = resolveFailoverTargetForSession("opus", "sess-closure", undefined);
    expect(second.stepIndex).toBe(1); // pin yielded — never route around a closure
  });
});

// ── Per-step backoff ───────────────────────────────────────────────────────────

describe("per-step backoff", () => {
  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("a single failure TTLs the step for ~10 minutes", () => {
    markStepFailed("opus", 0, "once");
    clock += 9 * 60 * 1000; // 9 min — within 10 min TTL
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // step 0 skipped
    clock += 2 * 60 * 1000; // 11 min total — past 10 min TTL
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0); // step 0 probed again
  });

  it("two failure EPISODES extend the TTL to ~30 minutes", () => {
    markStepFailed("opus", 0, "one");
    clock += 11 * 60 * 1000; // bench elapsed — the re-probe fails: a second episode
    markStepFailed("opus", 0, "two");
    clock += 20 * 60 * 1000; // 20 min — within 30 min TTL
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    clock += 15 * 60 * 1000; // 35 min total — past 30 min TTL
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  // #553: N requests in flight on one step that fail together are ONE episode.
  // Measured on the hub 20/10 00:19Z: Kimi (haiku[1]) count 2 → 4 (a 4 h bench)
  // within one second; the cascade then paid DeepSeek PAYG for those hours.
  it("#553: concurrent failures on a benched step climb ONE rung, not N", () => {
    for (let i = 0; i < 5; i++) markStepFailed("opus", 0, `in-flight ${i}`);
    clock += 9 * 60 * 1000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // still benched
    clock += 2 * 60 * 1000; // 11 min — first rung (10 min), not the fifth (24 h)
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("#553: a late in-flight failure refreshes the bench without escalating it", () => {
    markStepFailed("opus", 0, "first");
    clock += 5 * 60 * 1000; // a long stream selected before the bench dies now
    markStepFailed("opus", 0, "late in-flight");
    clock += 9 * 60 * 1000; // 14 min after the first, 9 after the refresh
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    clock += 2 * 60 * 1000; // 11 min after the refresh — still the 10 min rung
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("#553: a failure while a known reset is pending is the same episode", () => {
    const resetAt = new Date(clock + 2 * 3600_000);
    markStepFailed("opus", 0, "wall with a reset", resetAt);
    clock = resetAt.getTime() - 5 * 60_000; // TTL rung long gone, the reset still binds
    markStepFailed("opus", 0, "in-flight while walled", resetAt);
    clock = resetAt.getTime() + 6 * 60_000; // reset passed, 11 min after the last failure
    // FIRST rung (10 min) from the last failure → probeable; a second rung (30 min)
    // would still hold the step here.
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("#553: a failure on a DIFFERENT concrete is a new episode", () => {
    markStepFailed("opus", 0, "on A", undefined, { concrete: "prov@model-a" });
    markStepFailed("opus", 0, "on B", undefined, { concrete: "prov@model-b" });
    clock += 11 * 60 * 1000; // past the first rung
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // second rung holds
    clock += 20 * 60 * 1000; // 31 min — past the second rung
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("#553: the held mark says so in the [Failover] line", () => {
    const realWrite = process.stderr.write.bind(process.stderr);
    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      markStepFailed("opus", 0, "first");
      markStepFailed("opus", 0, "concurrent");
    } finally {
      process.stderr.write = realWrite;
    }
    const step = lines.filter((l) => l.includes("[Failover] step opus[0]"));
    expect(step.length).toBe(2);
    expect(step[0]).toContain("count=1 ttl=");
    expect(step[1]).toContain("count=1 (same episode) ttl=");
  });

  it("step failures survive the role-arm TTL cycle (the corrected invariant)", () => {
    // Re-arm implicitly via AUTO so we can cycle the role-arm TTL.
    resetFailoverForTests();
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
    expect(armFailover("opus", "weekly wall")).toBe(true);
    markStepFailed("opus", 0, "qwen weekly");
    clock += 11 * 60 * 1000; // first bench elapsed; the re-probe fails too
    markStepFailed("opus", 0, "qwen weekly"); // second episode: count=2 → 30 min TTL
    // Advance past the 10-min role-arm TTL; the role disarms then re-arms, but the
    // step's 30-min backoff must hold — Qwen must not be re-probed every 10 min.
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("opus")).toBe(false); // role-arm expired
    expect(armFailover("opus", "still walled")).toBe(true); // re-arm (nominal probe failed)
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // step 0 STILL skipped
  });
});

// ── #553 defect 2: own-capacity backoff class ──────────────────────────────────
//
// A step declared `!own` is OUR OWN capacity: it has no credit to exhaust, it
// saturates or is down, and retrying it is free. Its non-quota failures bench it on
// the short capped ladder (30 s → 2 m → 5 m) instead of the quota-sized one, whose
// first rung (10 min) sent the whole haiku lane to the paid steps for 10 minutes per
// episode (measured 19→20/10: 41 × 502 from our own vLLM front).

describe("#553 defect 2: own-capacity backoff", () => {
  const realNow = Date.now;
  let clock = 1_000_000;

  const OWN_CASCADE = {
    CLAUDISH_FAILOVER_OPUS: "vllm-myia@swift-1.5-27b:8!own>deepseek@deepseek-payg",
    CLAUDISH_FAILOVER_OPUS_LABEL: "own swift>DeepSeek PAYG",
  } as NodeJS.ProcessEnv;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover({ ...OWN_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("pin 1 + 4: the class is stripped before the grammar, so concurrency still parses", () => {
    const step = getFailoverRule("opus")!.steps[0];
    expect(step.target).toBe("vllm-myia@swift-1.5-27b:8"); // suffix gone, `:8` kept
    expect(step.ownBackoff).toBe(true);
    expect(step.label).toBe("own swift"); // the label is the operator's own text
  });

  it("pin 1: a non-quota failure benches an own step 30s, then 2m, then 5m, capped", () => {
    markStepFailed("opus", 0, "own 502", undefined, { nonQuota: true });
    clock += 29_000; // 29 s — still benched
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    clock += 2_000; // 31 s — the first rung is over, re-probe
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);

    markStepFailed("opus", 0, "own 502 again", undefined, { nonQuota: true }); // episode 2
    clock += 119_000; // 1 min 59 s — within the 2 min rung
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    clock += 2_000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);

    markStepFailed("opus", 0, "own 502 third", undefined, { nonQuota: true }); // episode 3
    clock += 299_000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    clock += 2_000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);

    markStepFailed("opus", 0, "own 502 fourth", undefined, { nonQuota: true }); // episode 4
    clock += 299_000; // CAP: the fourth episode is still 5 min, never a quota rung
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    clock += 2_000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("pin 2: a QUOTA-shaped failure on an own step keeps the default ladder", () => {
    // Same step, no `nonQuota` flag: the classifier called it quota, and the
    // declaration must never overrule the classifier.
    markStepFailed("opus", 0, "quota wall on our own step");
    clock += 9 * 60_000; // 9 min — the own 30 s rung is long gone, the 10 min one holds
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    clock += 2 * 60_000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("pin 3: the class does not travel through `role:` delegation", () => {
    initFailover({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet!own",
      CLAUDISH_FAILOVER_SONNET: "vllm-myia@swift-1.5-27b>deepseek@deepseek-payg",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    });
    // The DECLARING step carries the class…
    expect(getFailoverRule("opus")!.steps[0].ownBackoff).toBe(true);
    expect(getFailoverRule("opus")!.steps[0].roleRef).toBe("sonnet");
    // …the resolved role's own steps keep the default ladder.
    expect(getFailoverRule("sonnet")!.steps[0].ownBackoff).toBeUndefined();
  });

  it("pin 5: an unknown class warns, strips, and keeps the default ladder", () => {
    const realWrite = process.stderr.write.bind(process.stderr);
    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      initFailover({
        CLAUDISH_FAILOVER_OPUS: "vllm-myia@swift-1.5-27b!fast>deepseek@deepseek-payg",
        CLAUDISH_FAILOVER_ACTIVE: "opus",
      });
    } finally {
      process.stderr.write = realWrite;
    }
    const step = getFailoverRule("opus")!.steps[0];
    expect(step.target).toBe("vllm-myia@swift-1.5-27b"); // stripped, still routable
    expect(step.ownBackoff).toBeUndefined();
    expect(lines.join("")).toContain("unknown step class '!fast'");
  });

  it("pin 6: CLAUDISH_FAILOVER_OWN_BACKOFF=0 reverts to the default ladder, suffix still parses", () => {
    const realWrite = process.stderr.write.bind(process.stderr);
    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      initFailover({
        ...OWN_CASCADE,
        CLAUDISH_FAILOVER_OWN_BACKOFF: "0",
        CLAUDISH_FAILOVER_ACTIVE: "opus",
      });
    } finally {
      process.stderr.write = realWrite;
    }
    const step = getFailoverRule("opus")!.steps[0];
    expect(step.target).toBe("vllm-myia@swift-1.5-27b:8"); // parseable as ever
    expect(step.ownBackoff).toBeUndefined();
    expect(lines.join("")).toContain("'!own' declared but ignored");
    markStepFailed("opus", 0, "own 502", undefined, { nonQuota: true });
    clock += 9 * 60_000; // the default 10 min rung holds (not the own 30 s one)
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
  });

  it("pin 7: the wall-surface re-probe horizon reads the RECORDED ladder — an own bench is announced in 30 s, never 10 min", () => {
    // Third read site (review of 05:1xZ, blocking m3): `earliestWalledReprobeAt`
    // feeds the retry-after of the wall-surface 429 (proxy-server.ts:1944), and
    // Claude Code sleeps for what it announces. Re-deriving the ladder at read
    // time here would tell the client to wait 600 s through a bench that ends in
    // 30 — twenty times longer than the mark says.
    markStepFailed("opus", 0, "own 502", undefined, { nonQuota: true });
    expect(earliestWalledReprobeAt("opus")!.getTime() - clock).toBe(30_000);

    // The READ side takes the class from the failure RECORD, never from the
    // declaration: a mark the classifier called QUOTA on the same own step keeps
    // the 10-min rung, exactly like an ordinary step.
    markStepFailed("opus", 0, "quota-shaped on our own step");
    expect(earliestWalledReprobeAt("opus")!.getTime() - clock).toBe(600_000);
  });
});

// ── Reset-time awareness ───────────────────────────────────────────────────────
//
// A wall with a KNOWN lift date (Mistral subscription → Sept 1, Qwen plan →
// "reset at 08-25 22:28:00 UTC") must not burn a probe every 24h until then, and
// MUST be probed the moment it lifts so the recovered budget is consumed.

describe("reset-time awareness", () => {
  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  describe("parseResetAtFromBody", () => {
    it("parses the Qwen absolute form (MM-DD HH:mm:ss UTC, year implied)", () => {
      const year = new Date().getUTCFullYear();
      const got = parseResetAtFromBody(
        '{"code":"Throttling.AllocationQuota","message":"The 1-week quota is exhausted. The quota will reset at 08-25 22:28:00 UTC."}'
      );
      expect(got?.getTime()).toBe(Date.UTC(year, 7, 25, 22, 28, 0));
    });

    it("rolls a >1-day-past date forward one year (Dec→Jan rollover)", () => {
      clock = Date.UTC(new Date().getUTCFullYear(), 7, 15); // mid-August
      const got = parseResetAtFromBody("The quota will reset at 01-02 03:04:05 UTC");
      expect(got?.getTime()).toBe(Date.UTC(new Date().getUTCFullYear() + 1, 0, 2, 3, 4, 5));
    });

    it("parses the MiniMax relative form (days + hours)", () => {
      const got = parseResetAtFromBody("Weekly limit Resets in 2 days 13 hr Total quota");
      expect(got?.getTime()).toBe(clock + 2 * 24 * 3600_000 + 13 * 3600_000);
    });

    // Z.AI / GLM: four-digit year, and NO timezone marker. The branch reads it as
    // UTC but refuses any value the message's own stated window cannot justify, so
    // it is safe whichever offset Z.AI actually means. See parseResetAtFromBody.
    it("parses the GLM 1308 form (YYYY-MM-DD HH:mm:ss, no timezone) inside its stated window", () => {
      const got = parseResetAtFromBody(
        '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 1970-01-01 03:16:40"}}'
      );
      expect(got?.getTime()).toBe(clock + 3 * 3600_000);
    });

    // NB: the two "declines" tests below also pass against the UN-fixed parser, which
    // returns undefined simply by not recognising the format. They are not proof of
    // this change — they pin the plausibility guard so a later, more permissive parse
    // cannot quietly start trusting a timestamp whose offset it cannot justify. The
    // two tests above are the ones that fail without the branch.
    it("accepts a reset further off than its window via the UTC+8 candidate — Z.AI means Shanghai", () => {
      // 12h ahead while the body says the window is 5h: impossible under UTC, exact
      // shape of the production 1308 corpus (8-12h ahead, PR #822). The shifted
      // reading lands 4h ahead — inside the window the body itself states.
      const got = parseResetAtFromBody(
        '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 1970-01-01 12:16:40"}}'
      );
      expect(got?.getTime()).toBe(clock + 4 * 3600_000);
    });

    it("declines a reset implausible under BOTH readings (3 days ahead of a 5h window)", () => {
      const got = parseResetAtFromBody(
        '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 1970-01-04 03:16:40"}}'
      );
      expect(got).toBeUndefined();
    });

    it("declines a GLM reset well in the past (skew tolerance is minutes, not hours)", () => {
      const got = parseResetAtFromBody(
        '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 1969-12-31 23:46:40"}}'
      );
      expect(got).toBeUndefined();
    });

    // MEASURED 2026-11-02 (hub, three wall episodes, PR #822): Z.AI announces its
    // reset in Asia/Shanghai (UTC+8), so under the UTC reading every real 1308 body
    // sits 8-12h ahead. Since the UTC+8 candidate landed, these parse to announced
    // −8h — each landing just after the refusal, inside the window the body states.
    // Before it, they were declined and the wall waited on the bucket TTL: 22.3,
    // 37.7 and ~10 min of an open window spent on the ladder (~74 $/month).
    it("parses the real 2026-11-02 Z.AI bodies at announced − 8h", () => {
      const pad = (n: number) => String(n).padStart(2, "0");
      // [refusal h:m:s, announced reset h:m:s] — all three agree on exactly 8h.
      const cases: Array<[[number, number, number], [number, number, number]]> = [
        [[2, 38, 58], [10, 56, 47]],
        [[8, 16, 12], [16, 19, 6]],
        [[13, 27, 6], [21, 56, 50]],
      ];
      for (const [[rh, rm, rs], [xh, xm, xs]] of cases) {
        clock = Date.UTC(2026, 10, 2, rh, rm, rs);
        const body = `{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-11-02 ${pad(xh)}:${pad(xm)}:${pad(xs)}"}}`;
        expect(parseResetAtFromBody(body)?.getTime()).toBe(Date.UTC(2026, 10, 2, xh - 8, xm, xs));
      }
    });

    it("kill switch CLAUDISH_FAILOVER_RESET_TZ_CANDIDATES=0 restores the UTC-only reading", () => {
      initFailover({ CLAUDISH_FAILOVER_RESET_TZ_CANDIDATES: "0" } as NodeJS.ProcessEnv);
      clock = Date.UTC(2026, 10, 2, 2, 38, 58);
      const body =
        '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-11-02 10:56:47"}}';
      expect(parseResetAtFromBody(body)).toBeUndefined();
      initFailover({} as NodeJS.ProcessEnv);
    });

    it("bounds an unstated window at 7 days rather than trusting it outright", () => {
      expect(parseResetAtFromBody("Your limit will reset at 1970-01-02 00:16:40")?.getTime()).toBe(
        clock + 24 * 3600_000
      );
      expect(parseResetAtFromBody("Your limit will reset at 1970-01-10 00:16:40")).toBeUndefined();
    });

    it("returns undefined for silent bodies (Mistral 402, Anthropic cap, plain 429)", () => {
      expect(parseResetAtFromBody('{"detail":"Check your subscription on https://admin.mistral.ai/subscription"}')).toBeUndefined();
      expect(parseResetAtFromBody('{"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}')).toBeUndefined();
      expect(parseResetAtFromBody('{"error":{"message":"Rate limit exceeded, retry in 3s"}}')).toBeUndefined();
      expect(parseResetAtFromBody("")).toBeUndefined();
    });
  });

  // #739(b): the STEP-ADVANCE marker must carry the body's structured identity,
  // or two 400s from the same provider are indistinguishable after the container
  // dies (measured 29/10 — the unrecognized one left no trace in any instrument).
  describe("stepFailBodyClass", () => {
    it("reads code and type from an OpenAI-shaped error envelope, code first", () => {
      expect(
        stepFailBodyClass(
          '{"error":{"message":"maximum context length is 8192 tokens","type":"invalid_request_error","code":"context_length_exceeded"}}'
        )
      ).toBe("context_length_exceeded/invalid_request_error");
    });

    it("reads the GLM numeric code alone", () => {
      expect(stepFailBodyClass('{"error":{"code":"1308","message":"Usage limit reached for 5 hour."}}')).toBe("1308");
    });

    it("reads a top-level code (Qwen Throttling shape) with error.type alongside", () => {
      expect(
        stepFailBodyClass('{"code":"Throttling.AllocationQuota","error":{"type":"quota_exceeded"},"message":"The quota is exhausted."}')
      ).toBe("quota_exceeded/Throttling.AllocationQuota");
    });

    // The load-bearing pins: free text NEVER reaches the marker. A marker that
    // echoed provider prose would put arbitrary upstream bytes on the docker log.
    it("echoes NO free text — prose messages never appear in the class", () => {
      expect(stepFailBodyClass('{"error":{"message":"Rate limit exceeded, retry in 3s"}}')).toBe("");
      expect(stepFailBodyClass("maximum context length is 8192 tokens")).toBe("");
      expect(stepFailBodyClass("")).toBe("");
    });

    it("skips Anthropic's top-level type (always the literal 'error') and a hostile token", () => {
      // Top-level type is deliberately not a candidate; the hostile token fails
      // the charset bound and is dropped whole, never truncated into the marker.
      expect(stepFailBodyClass('{"type":"error","error":{"type":"invalid_request_error","code":"x<y>z"}}')).toBe(
        "invalid_request_error"
      );
    });

    it("bounds each token at 64 chars and the list at two distinct tokens", () => {
      const long = "a".repeat(65);
      expect(stepFailBodyClass(`{"error":{"code":"${long}","type":"1308"}}`)).toBe("1308");
      expect(
        stepFailBodyClass('{"code":"a","error":{"code":"a","type":"b","param":"c"}}')
      ).toBe("a/b");
    });
  });

  describe("config-declared resets (CLAUDISH_FAILOVER_<ROLE>_RESET)", () => {
    it("parses per-step dates, preserving empty positions", () => {
      initFailover({
        ...OPUS_CASCADE,
        CLAUDISH_FAILOVER_ACTIVE: "opus",
        CLAUDISH_FAILOVER_OPUS_RESET: "2026-09-01T00:00:00Z>",
      } as NodeJS.ProcessEnv);
      const rule = getFailoverRule("opus")!;
      expect(rule.steps[0].resetAt?.toISOString()).toBe("2026-09-01T00:00:00.000Z");
      expect(rule.steps[1].resetAt).toBeUndefined();
      expect(rule.steps[2].resetAt).toBeUndefined();
    });

    it("warns and ignores an unparseable date", () => {
      initFailover({
        ...OPUS_CASCADE,
        CLAUDISH_FAILOVER_ACTIVE: "opus",
        CLAUDISH_FAILOVER_OPUS_RESET: "septembre",
      } as NodeJS.ProcessEnv);
      expect(getFailoverRule("opus")!.steps[0].resetAt).toBeUndefined();
    });
  });

  describe("skip-until-reset / consume-on-reset", () => {
    const SEPT1 = new Date(Date.UTC(2026, 8, 1)); // 2026-09-01T00:00:00Z

    it("holds the step failed past the 24h backoff cap but before the reset", () => {
      initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
      markStepFailed("opus", 0, "subscription wall", SEPT1);
      clock += 2 * 24 * 3600_000; // 2 days — past even the 24h backoff cap, before Sept 1
      expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // STILL skipped — the regression the 24h cap failed
    });

    it("re-probes the step the moment the reset passes (consume-on-reset)", () => {
      initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
      markStepFailed("opus", 0, "subscription wall", SEPT1);
      clock = SEPT1.getTime() + 60_000; // just past the reset
      expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
    });

    it("falls back to the config-declared reset when the body is silent", () => {
      initFailover({
        ...OPUS_CASCADE,
        CLAUDISH_FAILOVER_ACTIVE: "opus",
        CLAUDISH_FAILOVER_OPUS_RESET: "2026-09-01T00:00:00Z>",
      } as NodeJS.ProcessEnv);
      markStepFailed("opus", 0, "Mistral 402, silent body"); // no bodyResetAt → step.resetAt applies
      clock += 2 * 24 * 3600_000;
      expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
      clock = SEPT1.getTime() + 60_000;
      expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
    });

    it("body-parsed reset WINS over an earlier config-declared one", () => {
      initFailover({
        ...OPUS_CASCADE,
        CLAUDISH_FAILOVER_ACTIVE: "opus",
        CLAUDISH_FAILOVER_OPUS_RESET: "2026-09-01T00:00:00Z>",
      } as NodeJS.ProcessEnv);
      const aug25 = new Date(clock + 3 * 24 * 3600_000);
      markStepFailed("opus", 0, "qwen wall names its own date", aug25);
      // Past Aug 25 (body) but before Sept 1 (config): the live body knew better.
      clock = aug25.getTime() + 60_000;
      expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
    });

    it("resetStepSuccess clears the reset — a recovered step serves again immediately", () => {
      initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
      markStepFailed("opus", 0, "subscription wall", SEPT1);
      resetStepSuccess("opus", 0);
      expect(resolveFailoverTarget("opus").stepIndex).toBe(0); // not held by the stale reset date
    });

    // Production 2026-09-01: sonnet step0 (Mistral) reached count=96 in three hours
    // the morning after its declared 09-01 reset. A past resetAt returned false
    // outright, so the step was permanently EXEMPT from backoff: each wall re-marked
    // it and the very next request re-selected it. handleWithCascade then burned all
    // `steps.length + 1` attempts on the same dead step and surfaced its 402 to the
    // client — every sonnet lane in the fleet down, with two healthy steps beneath.
    it("re-probes ONCE after the reset, then backs off again when the wall is still up", () => {
      initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
      markStepFailed("opus", 0, "subscription wall", SEPT1);
      clock = SEPT1.getTime() + 60_000;
      expect(resolveFailoverTarget("opus").stepIndex).toBe(0); // the consume-on-reset probe

      // The probe fails: the subscription was NOT renewed (or was spent same-day).
      markStepFailed("opus", 0, "402 again, right after the declared reset", SEPT1);
      // The stale date must NOT exempt the step from backoff any more.
      expect(resolveFailoverTarget("opus").stepIndex).toBe(1);

      // And it stays skipped for the ordinary backoff rung, not forever. This is the
      // SECOND wall for this step, so the rung is BACKOFF_MS[1] = 30 min, not 10.
      clock += 29 * 60_000;
      expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
      clock += 2 * 60_000; // past the 30-min rung
      expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
    });

    it("a reset date already in the past never exempts a walled step from backoff", () => {
      initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
      const yesterday = new Date(clock - 24 * 3600_000);
      markStepFailed("opus", 0, "wall whose declared reset already elapsed", yesterday);
      expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // backoff governs, not the stale date
    });
  });
});

// ── isQuotaExhaustion ──────────────────────────────────────────────────────────

describe("isQuotaExhaustion — narrow on purpose", () => {
  // #140: this body CONTAINS a wall keyword ("quota") — the old case matched no
  // keyword at all and passed trivially, giving apparent coverage on exactly
  // the property that was broken. The window, not the vocabulary, is what
  // disqualifies it.
  it("treats a per-minute burst that names 'quota' as NOT exhaustion", () => {
    expect(
      isQuotaExhaustion(
        429,
        "Quota exceeded for quota metric 'Generate requests per minute' and limit 'GenerateRequests per minute per project'"
      )
    ).toBe(false);
  });

  it("recognizes plan/quota exhaustion behind a 429", () => {
    expect(isQuotaExhaustion(429, "weekly usage limit reached")).toBe(true);
    expect(isQuotaExhaustion(429, '{"code":"insufficient_quota"}')).toBe(true);
    expect(isQuotaExhaustion(429, "Throttling.AllocationQuota")).toBe(true);
  });

  it("recognizes 402 payment-required on status alone", () => {
    expect(isQuotaExhaustion(402, "")).toBe(true);
  });

  it("recognizes provider-specific balance errors", () => {
    expect(isQuotaExhaustion(400, '{"error":{"message":"Insufficient Balance"}}')).toBe(true);
    expect(isQuotaExhaustion(500, "insufficient credit for this request")).toBe(true);
  });

  it("does NOT treat wiring mistakes as exhaustion", () => {
    expect(isQuotaExhaustion(401, "invalid api key")).toBe(false);
    expect(isQuotaExhaustion(404, "model not found")).toBe(false);
    expect(isQuotaExhaustion(500, "internal server error")).toBe(false);
  });

  // S4-0 boundary pin (#28): the upstream twin predicate
  // (handlers/shared/quota-exhaustion.ts — not in our tree) gates on
  // 401|403|429 because it feeds user-facing hints and chain-advance
  // warnings. OURS decides model substitution, where 401 is a wiring
  // mistake: substituting would hide a bad key behind a plausible-looking
  // answer. A wall-worded 401 must still never arm here — pinned so any
  // future unification "upward" fails on this line first.
  it("401 NEVER arms, even when the body carries wall wording (S4-0 asymmetry pin)", () => {
    expect(isQuotaExhaustion(401, "You've reached your usage limit for this billing cycle")).toBe(false);
    expect(isQuotaExhaustion(401, '{"error":{"message":"quota exceeded for this plan"}}')).toBe(false);
  });
});

// ── isWiringError ──────────────────────────────────────────────────────────────
//
// The gate on fail-forward. These cases are the ones that decide whether a
// misconfigured cascade step surfaces or becomes permanently invisible, so each
// assertion below is load-bearing rather than illustrative.

describe("isWiringError — what must never be advanced over", () => {
  it("treats auth/endpoint faults as wiring on status alone", () => {
    expect(isWiringError(401, "")).toBe(true);
    expect(isWiringError(403, "forbidden")).toBe(true);
    expect(isWiringError(404, "")).toBe(true);
  });

  it("recognizes a mistyped model id behind a 400 (GLM code 1500, real body)", () => {
    // Verbatim shape captured from GLM Coding. This is the case ai-01 raised:
    // pure wiring, and neither 401 nor 404.
    expect(
      isWiringError(
        400,
        '{"object":"error","message":"Invalid model: gc@glm-5.4","type":"invalid_model","code":"1500"}'
      )
    ).toBe(true);
  });

  it("recognizes the same fault however the provider words it", () => {
    expect(isWiringError(400, '{"error":{"message":"model not found"}}')).toBe(true);
    expect(isWiringError(400, "Unknown model: foo")).toBe(true);
  });

  it("does NOT claim a payload-shape 400 — those are worth advancing over", () => {
    // DeepSeek's real 400 (fixed in 911f426). Another provider may accept the same
    // payload, so this must fail-forward rather than surface.
    expect(
      isWiringError(400, '{"error":{"message":"reasoning_content must be passed back"}}')
    ).toBe(false);
  });

  it("does NOT claim transient upstream failures", () => {
    expect(isWiringError(500, "internal server error")).toBe(false);
    expect(isWiringError(502, "bad gateway")).toBe(false);
    expect(isWiringError(429, "rate limited")).toBe(false);
  });

  it("is disjoint from isQuotaExhaustion on every real wall body", () => {
    // A body must never be classified as both — quota is checked first in the
    // cascade, but an overlap would mean one of the two matchers is too broad.
    const walls = [
      [429, "Usage limit reached for 5 hour. Your limit will reset at 2026-08-19 16:47:38"],
      [429, "Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)"],
      [429, "Your token-plan 1-week quota has been exhausted. The quota will reset at 08-18 10:07:00 UTC."],
    ] as const;
    for (const [status, body] of walls) {
      expect(isQuotaExhaustion(status, body)).toBe(true);
      expect(isWiringError(status, body)).toBe(false);
    }
  });
});

// ── isQuotaExhaustion — CHARACTERIZATION against captured production bodies ────
//
// The cases above are synthetic: they state what we INTENDED the matcher to do.
// The cases below are what six providers actually sent the production hub over
// the seven days ending 2026-08-19, with their occurrence counts.
//
// This block passes by construction today. That is the point. It is a
// characterization harness, not a bug report: when the upstream sync lands
// (#200/#201, and the second predicate that arrived upstream with 3d4d8a9 in
// `handlers/shared/quota-exhaustion.ts`), it says whether the cascade still
// classifies REAL walls the same way — and names the provider that moved,
// instead of letting the cascade degrade in silence.
//
// Note for whoever does that sync: the two predicates live at DIFFERENT PATHS
// and therefore never conflict. git will happily keep both, and which one runs
// is decided at the call site in `composed-handler.ts`. There will be no merge
// marker to warn you.
//
// S4-0 reconciliation rules (#28, decided 2026-09-19) — do NOT unify:
//  - the two predicates answer DIFFERENT questions. Upstream's module feeds
//    user-facing hints, PAYG-hop warnings and per-provider terminality; ours
//    decides MODEL SUBSTITUTION (arming, cascade advance, relay deep-probe
//    liveness, retry-ladder skip) — the costliest decision, hence the
//    narrowness: 401/404 never arm, and the #140 window guard keeps a
//    per-minute burst from burning the weekly switch.
//  - absorbing the upstream module requires, BEFORE its first call site
//    runs on an arming path:
//      (a) a window guard (per minute/second/hour) on PLAN_LIMIT_PHRASES —
//          it still carries bare "quota", the exact defect #140 closed here;
//      (b) 401 out of its status gate, or the module restricted to
//          hint/warning call sites only;
//      (c) compound balance phrases ("credit balance", "insufficient
//          balance", "out of credits") preferred over our bare
//          credit/balance keywords — ours is the looser side of that
//          boundary (see the S4-0 disagreement table on #28).
//
// Deliberately NOT pinned: the only 402 in the capture store is a
// `"provider":"Mockwall"` simulated record. No real 402 exists on any production
// path — every wall across all six providers arrives as 429. Pinning a 402 as
// "real" would encode a fiction. Likewise there is no DeepSeek or Mistral wall
// here, and that is structural rather than a gap: DeepSeek is PAYG (it debits,
// it does not wall) and Mistral sits last in the sonnet cascade with credit
// remaining, so it receives no traffic. We invent neither.

/** GLM Coding Plan — 5-hour window wall. 978× / 7d. Verbatim. MUST arm. */
const GLM_1308_WINDOW_WALL =
  '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-08-12 18:58:34"}}';

/** GLM Coding Plan — transient overload. 59× / 7d. Captured `error.message`. MUST NOT arm. */
const GLM_1305_OVERLOAD = "The service may be temporarily overloaded, please try again later";

/** GLM Coding Plan — plain per-request rate limit. 60× / 7d. Captured `error.message`. MUST NOT arm. */
const GLM_1302_RATE_LIMIT = "Rate limit reached for requests";

/** GLM Coding Plan — Fair Usage throttle. 1262× / 7d, the single most frequent. Captured `error.message`. MUST NOT arm. */
const GLM_1313_FAIR_USAGE =
  "Your account's current usage pattern does not comply with the Fair Usage Policy, and your request frequency has been limited";

/** MiniMax Coding (haiku lane) — Token Plan wall. 666× / 7d. Verbatim. MUST arm. */
const MINIMAX_PLAN_WALL =
  '{"type":"error","error":{"type":"rate_limit_error","message":"Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)"},"request_id":"06cd2b0d6d5bff0be2821ef3b318dccd"}';

/** MiniMax Coding — cluster overload. 5× / 7d, arrives as 529. Verbatim. MUST NOT arm. */
const MINIMAX_OVERLOAD =
  '{"type":"error","error":{"type":"overloaded_error","message":"The server cluster is currently under high load. Please retry after a short wait and thank you for your patience. (2064) (529)"},"request_id":"06cb511dd91128863d7ca1fbdedade75"}';

/** Qwen Token Plan — weekly quota wall. 51× / 7d. Verbatim. DashScope envelope. MUST arm. */
const QWEN_WEEKLY_WALL =
  '{"code":"Throttling.AllocationQuota","message":"Your token-plan 1-week quota has been exhausted. The quota will reset at 08-18 10:07:00 UTC.","request_id":"fb4c609e-73a3-419f-8a3a-b4dbea11889e"}';

/**
 * Kimi Coding (kc@k3) — 5-hour rolling window spent. 2026-09-15, user-reported.
 * Verbatim upstream message; the client renders the 403 as "Failed to
 * authenticate", and a blanket `403 → wiring` rule compounded it, so the
 * cascade surfaced the error instead of advancing to DeepSeek Flash beneath.
 * MUST arm — a spent 5-hour window is a wall like any other.
 */
const KIMI_5H_WALL =
  '{"error":{"type":"invalid_request_error","message":"You\'ve reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/membership/subscription?tab=quota"}}';

/** A genuine auth 403 — no quota vocabulary. MUST NOT arm: swapping the model
 *  would hide a bad key behind a plausible-looking answer. */
const GENUINE_AUTH_403 = '{"error":{"type":"forbidden","message":"Invalid API key provided"}}';

/**
 * Anthropic — weekly usage cap on the subscription account. 2026-08-20, the
 * full opus exhaustion window (reset landed the next morning). The client
 * rendered: "Server is temporarily limiting requests (not your usage limit) ·
 * This request would exceed your account's rate limit. Please try again
 * later." — CC itself misread the cap as transient, and so did the cascade:
 * no quota keyword matched, the opus role never armed, and every session saw
 * the raw 429 instead of Qwen step 0. Verbatim upstream message. MUST arm.
 */
const ANTHROPIC_WEEKLY_CAP =
  '{"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}';

/**
 * Anthropic — genuine per-minute limit. Same error.type as the weekly cap
 * above (see Trap 2), same "rate limit" vocabulary; the discriminator is the
 * named WINDOW ("tokens per minute"). MUST NOT arm — a burst must never burn
 * the weekly switch. Shape per Anthropic's documented rate-limit errors.
 */
const ANTHROPIC_PER_MINUTE =
  '{"type":"error","error":{"type":"rate_limit_error","message":"Rate limit reached for claude-opus-5 on tokens per minute (TPM): Limit 400000, Used 398800, Requested 3500. The limit will reset at 2026-08-21T09:00:00Z."}}';

describe("isQuotaExhaustion — captured production bodies (7d, 6 providers)", () => {
  it("ARMS on the four real plan walls", () => {
    expect(isQuotaExhaustion(429, GLM_1308_WINDOW_WALL)).toBe(true);
    expect(isQuotaExhaustion(429, MINIMAX_PLAN_WALL)).toBe(true);
    expect(isQuotaExhaustion(429, QWEN_WEEKLY_WALL)).toBe(true);
    expect(isQuotaExhaustion(429, ANTHROPIC_WEEKLY_CAP)).toBe(true);
  });

  it("does NOT arm on the five real transient bursts", () => {
    expect(isQuotaExhaustion(429, GLM_1305_OVERLOAD)).toBe(false);
    expect(isQuotaExhaustion(429, GLM_1302_RATE_LIMIT)).toBe(false);
    expect(isQuotaExhaustion(429, GLM_1313_FAIR_USAGE)).toBe(false);
    expect(isQuotaExhaustion(529, MINIMAX_OVERLOAD)).toBe(false);
    expect(isQuotaExhaustion(429, ANTHROPIC_PER_MINUTE)).toBe(false);
  });

  // ── Trap 3: the Anthropic cap shares vocabulary with its bursts ──
  //
  // "This request would exceed your account's rate limit" says "rate limit",
  // the one word the 429 branch exists to distrust. A future cleanup that
  // drops the account-vs-window clause as redundant would re-break the opus
  // cascade exactly as it broke on 2026-08-20. The two bodies differ ONLY in
  // account-vs-window phrasing — assert the matcher keys on that and nothing
  // looser ("exceed", "rate limit") that would sweep the per-minute body in.
  it("TRAP — the Anthropic cap and its per-minute burst share error.type and 'rate limit'; only the account-vs-window phrasing separates them", () => {
    expect(JSON.parse(ANTHROPIC_WEEKLY_CAP).error.type).toBe("rate_limit_error");
    expect(JSON.parse(ANTHROPIC_PER_MINUTE).error.type).toBe("rate_limit_error");
    expect(ANTHROPIC_WEEKLY_CAP.toLowerCase()).not.toContain("per minute");
    expect(ANTHROPIC_PER_MINUTE.toLowerCase()).toContain("per minute");
    // Sanity on the negative guards: a hypothetical body naming BOTH the
    // account and a window stays a burst — window wins.
    expect(
      isQuotaExhaustion(
        429,
        "This request would exceed your account's rate limit on tokens per minute"
      )
    ).toBe(false);
  });

  // ── Trap 1: broadening the matcher ──
  //
  // `usage limit` looks like it could safely be shortened to `usage`. It cannot:
  // GLM's Fair Usage throttle says "usage pattern" and "Fair Usage Policy", and
  // it fired 1262 times in seven days. Broadening would have burned the sonnet
  // budget switch 1262× on a throttle that clears on its own.
  it("TRAP — a real burst body contains 'usage' and must still NOT arm", () => {
    expect(GLM_1313_FAIR_USAGE.toLowerCase()).toContain("usage");
    expect(GLM_1313_FAIR_USAGE.toLowerCase()).not.toContain("usage limit");
    expect(isQuotaExhaustion(429, GLM_1313_FAIR_USAGE)).toBe(false);
  });

  // ── Trap 2: "cleaning up" to a structured criterion ──
  //
  // Substring matching on a message looks sloppy next to reading `error.type`.
  // But MiniMax labels its PLAN WALL `rate_limit_error` and its TRANSIENT
  // OVERLOAD `overloaded_error` — the structured field is not merely unhelpful
  // here, it points the wrong way. Keying on it would silently stop arming the
  // haiku failover, which is the lane MiniMax serves.
  it("TRAP — MiniMax labels its plan wall `rate_limit_error`, so error.type must not be the criterion", () => {
    expect(JSON.parse(MINIMAX_PLAN_WALL).error.type).toBe("rate_limit_error");
    expect(JSON.parse(MINIMAX_OVERLOAD).error.type).toBe("overloaded_error");
    // The verdicts are the opposite of what those labels suggest.
    expect(isQuotaExhaustion(429, MINIMAX_PLAN_WALL)).toBe(true);
    expect(isQuotaExhaustion(529, MINIMAX_OVERLOAD)).toBe(false);
  });

  // Documents why `allocationquota` sits in the 400/403/500 branch: the DashScope
  // envelope is the same whatever status carries it. Production sends it on 429;
  // this asserts the other branch would still recognize the same real body.
  it("recognizes the real Qwen envelope on the 400/403/500 branch too", () => {
    expect(isQuotaExhaustion(400, QWEN_WEEKLY_WALL)).toBe(true);
    expect(isQuotaExhaustion(403, QWEN_WEEKLY_WALL)).toBe(true);
  });

  // Kimi Coding's 5-hour window arrives as a 403 that ALSO matches isWiringError's
  // blanket `403 → wiring` rule. The cascade checks quota FIRST (proxy-server
  // handleWithCascade), so recognizing the wall here is what makes the step
  // advance to DeepSeek Flash within the same request instead of surfacing
  // "Failed to authenticate" to the client.
  it("arms on Kimi's 5-hour 403 wall, and keeps genuine auth 403s as wiring", () => {
    expect(isQuotaExhaustion(403, KIMI_5H_WALL)).toBe(true);
    // Both predicates fire on the spent window — the ORDER is the safety property.
    expect(isWiringError(403, KIMI_5H_WALL)).toBe(true);
    // A bare auth 403 names no quota: it must stay wiring (never advance).
    expect(isQuotaExhaustion(403, GENUINE_AUTH_403)).toBe(false);
    expect(isWiringError(403, GENUINE_AUTH_403)).toBe(true);
    expect(isQuotaExhaustion(403, "forbidden")).toBe(false);
  });
});

// ── #140: a per-minute burst that speaks quota vocabulary ──────────────────────
//
// Google's per-minute 429 bodies contain the word "quota", so the bare-keyword
// branch armed the weekly budget switch on a transient burst. Measured with a
// disposable probe by ai-01 (2026-09-18), control positives included: the four
// real walls still arm — the keywords carry their weight, the fix is a guard,
// not an amputation.

/** Google — per-minute request burst, verbatim probe body. Names "quota" AND a
 *  window; the window wins. MUST NOT arm. */
const GOOGLE_RPM_QUOTA_BURST =
  "Quota exceeded for quota metric 'Generate requests per minute' and limit 'GenerateRequests per minute per project'";

/**
 * Google — the #140 residue, pinned ON PURPOSE as arming. The same wording
 * serves per-minute AND per-day limits, so the body names NO window and is
 * structurally ambiguous: disambiguating it inside the classifier would
 * reproduce the original defect in the other direction (matching wide to catch
 * right is how the bare "quota" bug happened). The live protection sits one
 * layer up — Google sends `Retry-After` in seconds on its per-minute 429s, and
 * burstRetryAfterMs never lets a sub-ceiling retry-after arm (asserted below).
 */
const GOOGLE_RESOURCE_EXHAUSTED = "Resource has been exhausted (e.g. check quota).";

describe("isQuotaExhaustion — #140: per-minute bursts speaking quota vocabulary", () => {
  it("does NOT arm on Google's per-minute body — it names a window, the window wins", () => {
    expect(GOOGLE_RPM_QUOTA_BURST.toLowerCase()).toContain("quota");
    expect(GOOGLE_RPM_QUOTA_BURST.toLowerCase()).toContain("per minute");
    expect(isQuotaExhaustion(429, GOOGLE_RPM_QUOTA_BURST)).toBe(false);
  });

  it("the window guard covers every keyword of the branch, not just 'quota'", () => {
    expect(isQuotaExhaustion(429, "weekly usage limit reached on requests per minute")).toBe(false);
    expect(isQuotaExhaustion(429, "Your token-plan quota has been exhausted; requests per second limit hit")).toBe(false);
    expect(isQuotaExhaustion(429, "credit balance too low while calls per minute exceeded")).toBe(false);
    expect(isQuotaExhaustion(429, "plan limit reached — requests per hour")).toBe(false);
  });

  it("still arms on the four real walls: none of them names a window", () => {
    expect(isQuotaExhaustion(429, GLM_1308_WINDOW_WALL)).toBe(true);
    expect(isQuotaExhaustion(429, MINIMAX_PLAN_WALL)).toBe(true);
    expect(isQuotaExhaustion(429, QWEN_WEEKLY_WALL)).toBe(true);
    expect(isQuotaExhaustion(429, ANTHROPIC_WEEKLY_CAP)).toBe(true);
  });

  it("RESIDUE (pinned deliberately): the windowless Google body still arms in the classifier", () => {
    expect(GOOGLE_RESOURCE_EXHAUSTED.toLowerCase()).not.toMatch(/per (minute|second|hour)/);
    expect(isQuotaExhaustion(429, GOOGLE_RESOURCE_EXHAUSTED)).toBe(true);
  });

  it("RESIDUE covered one layer up: a sub-ceiling Retry-After keeps the ambiguous body from arming (#91 gate)", () => {
    initFailover({ ...OPUS_TO_QWEN, CLAUDISH_FAILOVER_AUTO: "1", CLAUDISH_FAILOVER_ARM_AFTER: "1" });
    for (let i = 0; i < 3; i++) {
      const v = onNominalRefusal("opus", "HTTP 429", "30", GOOGLE_RESOURCE_EXHAUSTED);
      expect(v.outcome).toBe("burst");
    }
    expect(isFailoverActive("opus")).toBe(false);
  });
});

describe("roleFromModelName", () => {
  it("maps the names Claude Code actually sends", () => {
    expect(roleFromModelName("claude-opus-5")).toBe("opus");
    expect(roleFromModelName("claude-sonnet-5")).toBe("sonnet");
    expect(roleFromModelName("claude-3-5-haiku-20241022")).toBe("haiku");
    expect(roleFromModelName("claude-fable-5-1")).toBe("fable");
  });

  it("returns null for anything else (no aliases configured)", () => {
    expect(roleFromModelName("glm-5.2")).toBeNull();
    expect(roleFromModelName("mmc@MiniMax-M3")).toBeNull();
    expect(roleFromModelName("")).toBeNull();
    expect(roleFromModelName(undefined)).toBeNull();
  });

  it("honors CLAUDISH_FAILOVER_ROLE_MODELS aliases for nominal-by-name clients", () => {
    initFailover({
      CLAUDISH_FAILOVER_ROLE_MODELS: "glm-5.2:sonnet,minimax-m3:haiku,story-latest:fable",
    } as NodeJS.ProcessEnv);
    expect(roleFromModelName("glm-5.2")).toBe("sonnet");
    expect(roleFromModelName("gc@glm-5.2")).toBe("sonnet");
    expect(roleFromModelName("mmc@MiniMax-M3")).toBe("haiku");
    expect(roleFromModelName("MiniMax-M3")).toBe("haiku");
    expect(roleFromModelName("vendor@story-latest")).toBe("fable");
    // Role keywords still win; unmatched names stay null.
    expect(roleFromModelName("claude-sonnet-4-6")).toBe("sonnet");
    expect(roleFromModelName("deepseek-v4-flash")).toBeNull();
  });

  it("skips malformed aliases and resets them on re-init", () => {
    initFailover({
      CLAUDISH_FAILOVER_ROLE_MODELS: "glm-5.2:sonnet,bogus:rolenope,::x,deepseek",
    } as NodeJS.ProcessEnv);
    expect(roleFromModelName("glm-5.2")).toBe("sonnet");
    expect(roleFromModelName("deepseek-v4-flash")).toBeNull();
    // Re-init without the alias clears it.
    initFailover({} as NodeJS.ProcessEnv);
    expect(roleFromModelName("glm-5.2")).toBeNull();
  });
});

// ── Notices ───────────────────────────────────────────────────────────────────

describe("failover condensation notice", () => {
  it("names the role, the substitute, and the direction", () => {
    initFailover({
      ...OPUS_TO_QWEN,
      ...HAIKU_TO_DEEPSEEK,
      CLAUDISH_FAILOVER_ACTIVE: "opus,haiku",
    });
    const notice = buildFailoverNotice()!;
    expect(notice).toContain("opus");
    expect(notice).toContain("Qwen 3.8 Max");
    expect(notice).toContain("qwen-token-plan@qwen3.8-max");
    expect(notice).toContain("slightly weaker");
    expect(notice).toContain("DeepSeek v4 Flash");
    expect(notice).toContain("stronger");
    expect(notice).toContain("Extended thinking is disabled on this target.");
  });

  it("names depth + what is exhausted ahead at step > 0", () => {
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    markStepFailed("opus", 0, "qwen weekly"); // → serving step 1 (GLM)
    const notice = buildFailoverNotice()!;
    expect(notice).toContain("2nd fallback");
    expect(notice).toContain("GLM-5.2");
    expect(notice).toContain("Qwen 3.8 Max ahead of it is also exhausted");
  });

  it("defaults an unspecified direction to 'degraded'", () => {
    initFailover({
      CLAUDISH_FAILOVER_SONNET: "some@model",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    });
    expect(buildFailoverNotice()).toContain("slightly weaker");
  });

  it("scopes to the requesting role — a sonnet compact carries no haiku failover", () => {
    // Cluster state: haiku armed (MiniMax walled → DeepSeek), sonnet nominal.
    initFailover({
      ...HAIKU_TO_DEEPSEEK,
      CLAUDISH_FAILOVER_ACTIVE: "haiku",
    });
    // Unscoped (legacy/aggregate view) still reports every armed role…
    expect(buildFailoverNotice()).toContain("DeepSeek v4 Flash");
    // …but a sonnet session's condensation must NOT be told its requests
    // are substituted when they are served by the nominal sonnet model.
    expect(buildFailoverNotice("sonnet")).toBeNull();
    const msg = { content: [{ type: "text", text: "Summary." }] };
    appendFailoverNoticeToMessage(msg, "sonnet");
    expect(msg.content[0].text).toBe("Summary.");
    // The haiku session's own condensation still gets its notice.
    expect(buildFailoverNotice("haiku")).toContain("DeepSeek v4 Flash");
  });
});

describe("appendFailoverNoticeToMessage", () => {
  beforeEach(() => {
    initFailover({ ...OPUS_TO_QWEN, CLAUDISH_FAILOVER_ACTIVE: "opus" });
  });

  it("appends to the trailing text block rather than adding a new one", () => {
    const msg = { content: [{ type: "text", text: "Summary." }] };
    appendFailoverNoticeToMessage(msg);
    expect(msg.content).toHaveLength(1);
    expect(msg.content[0].text.startsWith("Summary.")).toBe(true);
    expect(msg.content[0].text).toContain("Failover model active");
  });

  it("appends to the LAST text block when several are present", () => {
    const msg = {
      content: [
        { type: "text", text: "first" },
        { type: "tool_use", id: "t1", name: "X", input: {} },
        { type: "text", text: "last" },
      ],
    };
    appendFailoverNoticeToMessage(msg);
    expect(msg.content[0].text).toBe("first");
    expect((msg.content[2] as any).text).toContain("Failover model active");
  });

  it("pushes a block when the message has no text block at all", () => {
    const msg = { content: [{ type: "tool_use", id: "t1", name: "X", input: {} }] };
    appendFailoverNoticeToMessage(msg);
    expect(msg.content).toHaveLength(2);
    expect((msg.content[1] as any).text).toContain("Failover model active");
  });

  it("never throws on a malformed message", () => {
    expect(() => appendFailoverNoticeToMessage(null)).not.toThrow();
    expect(() => appendFailoverNoticeToMessage({})).not.toThrow();
    expect(() => appendFailoverNoticeToMessage({ content: "not an array" })).not.toThrow();
    expect(() => appendFailoverNoticeToMessage({ content: [null, undefined] })).not.toThrow();
  });
});

// ── Stream notice (depth-aware) ────────────────────────────────────────────────

describe("consumeStreamNotice — depth-aware", () => {
  it("notifies once per session at the current depth, re-notifies when depth changes", () => {
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    const first = consumeStreamNotice("opus", "sess-A");
    expect(first).toContain("1st fallback");
    expect(consumeStreamNotice("opus", "sess-A")).toBeNull(); // dedup at depth 0

    markStepFailed("opus", 0, "qwen died mid-session"); // now serving step 1
    const reNotify = consumeStreamNotice("opus", "sess-A");
    expect(reNotify).toContain("2nd fallback");
    expect(reNotify).toContain("Qwen 3.8 Max ahead of you");
    expect(consumeStreamNotice("opus", "sess-A")).toBeNull(); // dedup at depth 1
  });

  it("names the steps still downstream of the serving step, none on the terminal step", () => {
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    markStepFailed("opus", 0, "qwen walled mid-session"); // serving step 1 (GLM-5.2)
    const mid = consumeStreamNotice("opus", "sess-rem-mid");
    expect(mid).toContain("Remaining fallbacks: DeepSeek PAYG");

    markStepFailed("opus", 1, "glm walled mid-session"); // serving terminal step 2 (PAYG)
    const term = consumeStreamNotice("opus", "sess-rem-term");
    expect(term).toContain("3rd fallback");
    expect(term).not.toContain("Remaining fallbacks");
  });

  it("notices state capability only — no behavioral instructions (doctrine 2026-08-23)", () => {
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" }); // directions: degraded>degraded>improved
    markStepFailed("opus", 0, "qwen walled mid-session"); // serving step 1 (degraded)
    const degraded = consumeStreamNotice("opus", "sess-doctrine-degraded");
    expect(degraded).toContain("Capability note:");
    expect(degraded).not.toMatch(
      /be more conservative|fewer risks|Resume your normal|Scale back|take on tasks you deferred|clean up/i
    );

    markStepFailed("opus", 1, "glm walled mid-session"); // serving terminal step 2 (improved)
    const improved = consumeStreamNotice("opus", "sess-doctrine-improved");
    expect(improved).toContain("stronger than the nominal");
    expect(improved).not.toMatch(/use the extra capability|loose ends/i);
  });

  it("does not re-announce a depth already announced when the resolver drops back to it", () => {
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    expect(consumeStreamNotice("opus", "sess-osc")).toContain("1st fallback");
    markStepFailed("opus", 0, "qwen walled mid-session"); // now serving step 1
    expect(consumeStreamNotice("opus", "sess-osc")).toContain("2nd fallback");
    // A re-probed step whose failure state is cleared resolves again — without the
    // announced-depth SET the notice fired on every oscillation (observed as a
    // per-turn spam of the same fallback warning).
    resetStepSuccess("opus", 0);
    expect(consumeStreamNotice("opus", "sess-osc")).toBeNull();
  });

  it("returns null without a stable session key (skip rather than spam)", () => {
    initFailover({ ...OPUS_TO_QWEN, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    expect(consumeStreamNotice("opus", null)).toBeNull();
  });
});

describe("extractSessionKey", () => {
  it("parses the JSON user_id Claude Code sends", () => {
    const key = extractSessionKey({
      metadata: { user_id: '{"device_id":"d","account_uuid":"a","session_id":"sess-123"}' },
    });
    expect(key).toBe("sess-123");
  });

  it("falls back to the raw user_id string when it is not JSON", () => {
    expect(extractSessionKey({ metadata: { user_id: "plain-id" } })).toBe("plain-id");
  });

  it("returns null when there is nothing to key on", () => {
    expect(extractSessionKey({})).toBeNull();
    expect(extractSessionKey({ metadata: {} })).toBeNull();
  });
});

// ── Recovery ───────────────────────────────────────────────────────────────────

describe("recovery — nominal restored after failover", () => {
  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("transitions to recovering when the auto-arm TTL expires and nominal succeeds", () => {
    resetFailoverForTests();
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
    expect(armFailover("opus", "weekly wall")).toBe(true);
    // Serve step 0, then let the role-arm TTL elapse (seeds pendingRecovery).
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("opus")).toBe(false);
    expect(isRecovering("opus")).toBe(false); // not yet — nominal hasn't answered
    // The cascade loop calls onNominalSuccess when the nominal probe succeeds.
    onNominalSuccess("opus");
    expect(isRecovering("opus")).toBe(true);
  });

  it("condensation notice fires 3 times then clears", () => {
    resetFailoverForTests();
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
    armFailover("opus", "weekly wall");
    clock += 11 * 60 * 1000;
    isFailoverActive("opus"); // expire + seed pendingRecovery
    onNominalSuccess("opus");

    const n1 = buildFailoverNotice()!;
    expect(n1).toContain("back on the nominal Opus");
    expect(n1).toContain("Qwen 3.8 Max"); // prevLabel
    expect(buildFailoverNotice()).toContain("back on the nominal Opus"); // 2nd
    expect(buildFailoverNotice()).toContain("back on the nominal Opus"); // 3rd
    expect(buildFailoverNotice()).toBeNull(); // 4th — recovery spent
    expect(isRecovering("opus")).toBe(false);
  });

  it("stream recovery notice fires once per session", () => {
    resetFailoverForTests();
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
    armFailover("opus", "weekly wall");
    clock += 11 * 60 * 1000;
    isFailoverActive("opus");
    onNominalSuccess("opus");

    const a1 = consumeStreamNotice("opus", "sess-A");
    expect(a1).toContain("back on the nominal Opus");
    expect(consumeStreamNotice("opus", "sess-A")).toBeNull(); // dedup
    expect(consumeStreamNotice("opus", "sess-B")).toContain("back on the nominal Opus"); // other session
  });

  // #34 — recovery notices must speak capability ("working scope"), never posture.
  // "risk appetite" reads as a safety-rule instruction and "clean up ... decisions"
  // as an order to undo prior work: both are indistinguishable from an injection.
  it("recovery notices contain no posture vocabulary (no risk appetite, no undo directive)", () => {
    resetFailoverForTests();
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
    armFailover("opus", "weekly wall");
    clock += 11 * 60 * 1000;
    isFailoverActive("opus");
    onNominalSuccess("opus");

    const banned = [/risk appetite/i, /clean up (any )?over-conservative/i, /recalibrate upward/i];
    for (const text of [buildFailoverNotice()!, consumeStreamNotice("opus", "sess-guard")!]) {
      for (const re of banned) expect(text).not.toMatch(re);
    }
  });

  it("re-arming clears recovery state (we are back in failover)", () => {
    resetFailoverForTests();
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
    armFailover("opus", "weekly wall");
    clock += 11 * 60 * 1000;
    isFailoverActive("opus");
    onNominalSuccess("opus");
    expect(isRecovering("opus")).toBe(true);
    // Nominal walls again — the loop re-arms; recovery must clear so a stale
    // "you're back on nominal" notice doesn't mislead.
    expect(armFailover("opus", "walled again")).toBe(true);
    expect(isRecovering("opus")).toBe(false);
  });

  it("RACE: already-armed armFailover() must not read as failure (concurrent disarm-window requests)", () => {
    // Production 2026-08-20 20:05Z: the 10-min disarm probe opened the window;
    // request A resolved pre-arm (NativeHandler), request B armed the role from
    // ITS cascade; A's own armFailover then returned false (already armed) and
    // handleWithCascade surfaced the raw 429 — the client died on "API Error".
    // The loop now treats false-but-active as success; this test pins the
    // primitive so neither side regresses: false CAN mean already-armed, and
    // isFailoverActive is the discriminator the loop relies on.
    resetFailoverForTests();
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
    // Request B arms first.
    expect(armFailover("opus", "HTTP 429 from claude-opus")).toBe(true);
    // Request A's late arm attempt loses the race…
    expect(armFailover("opus", "HTTP 429 from claude-opus")).toBe(false);
    // …but the loop's discriminator must see an active failover and retry
    // into the cascade rather than surfacing the 429.
    expect(isFailoverActive("opus")).toBe(true);
    expect(resolveFailoverTarget("opus").step?.target).toBe("qwen-token-plan@qwen3.8-max");
  });
});

// ── Auto-arm expiry (self-clearing failover) ───────────────────────────────────

describe("auto-arm expiry (self-clearing failover)", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
    CLAUDISH_FAILOVER_SONNET_LABEL: "DeepSeek",
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;

  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("holds the substitution while the wall is presumed up", () => {
    expect(armFailover("sonnet", "HTTP 429 quota")).toBe(true);
    clock += 9 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(true);
  });

  it("expires after the TTL so the next request probes the nominal model", () => {
    armFailover("sonnet", "HTTP 429 quota");
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("re-arms when the wall is still up", () => {
    armFailover("sonnet", "HTTP 429 quota");
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(armFailover("sonnet", "HTTP 429 quota again")).toBe(true);
    expect(isFailoverActive("sonnet")).toBe(true);
  });

  it("does NOT expire a config-armed role (operator intent)", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_ACTIVE: "sonnet" });
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += 24 * 60 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(true);
  });
});

// #91 point 3 — hysteresis on the re-probe. A flat 10-minute arm TTL oscillates
// for as long as a real wall holds: disarm → probe (a live user request) → 429 →
// re-arm, ~6 provider switches per hour, cold prompt-cache on both ends every
// time (measured: 107 arms ≈ 214 model transitions per 24 h). The TTL now grows
// with each disarm→re-arm cycle (10 m → 20 m → 40 m, capped) and resets on any
// nominal success — fresh episode.
describe("#91 point 3 — arm-TTL hysteresis (the re-probe backoff)", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
    CLAUDISH_FAILOVER_SONNET_LABEL: "DeepSeek",
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;

  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("the FIRST arm holds the base 10 min (no escalation from nothing)", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    clock += 9 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += 2 * 60 * 1000; // 11 min — past base TTL
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("a disarm→re-arm escalates the next arm to 20 min, then caps at 40 min", () => {
    // Episode 1: base 10 min.
    expect(armFailover("sonnet", "wall")).toBe(true);
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #1
    expect(armFailover("sonnet", "still walled")).toBe(true); // re-arm → 20 min
    clock += 15 * 60 * 1000; // 15 min — would have expired a base arm
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += 6 * 60 * 1000; // 21 min total — past 20 min
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #2
    expect(armFailover("sonnet", "still walled")).toBe(true); // re-arm → 40 min (cap)
    clock += 35 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += 6 * 60 * 1000; // 41 min — past 40 min
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #3
    expect(armFailover("sonnet", "still walled")).toBe(true); // stays capped at 40 min
    clock += 39 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += 2 * 60 * 1000; // 41 min
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("a nominal success resets the escalation — the next episode starts at 10 min", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #1
    expect(armFailover("sonnet", "still walled")).toBe(true); // 20 min
    clock += 21 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #2 — but the wall lifted:
    onNominalSuccess("sonnet"); // the probe SUCCEEDED → fresh episode
    expect(armFailover("sonnet", "a NEW wall hours later")).toBe(true); // back to base
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(false); // base 10 min held
  });

  it("a re-arm long after the last disarm is a fresh episode (escalation decayed)", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #1
    clock += 45 * 60 * 1000; // > ARM_TTL_MAX_MS with no re-arm — episode is over
    expect(armFailover("sonnet", "a new wall, much later")).toBe(true); // base, not 20 min
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(false); // base 10 min held
  });

  it("bounded switches: with a wall held for an hour, at most 2 re-arms (was ~6)", () => {
    let arms = 0;
    let switches = 0;
    const min = (n: number) => n * 60 * 1000;
    expect(armFailover("sonnet", "wall")).toBe(true);
    arms++;
    for (let t = 0; t < 60 * 60 * 1000; t += min(1)) {
      clock += min(1);
      if (!isFailoverActive("sonnet")) {
        // Disarmed at the TTL boundary: the wall still holds, the next request
        // re-arms (that re-arm is one more provider switch).
        if (armFailover("sonnet", "wall holds")) {
          arms++;
          switches++;
        }
      }
    }
    // 60 min of wall: base 10 + escalated 20 + part of the 40 → 2 re-arms, 3 arms.
    // Pre-#91-point-3 this was ~6 arms in the same hour (flat 10-min TTL).
    expect(arms).toBeLessThanOrEqual(3);
    expect(switches).toBeLessThanOrEqual(2);
  });
});

// #875 — the bucket wall took its TTL from the ladder alone, so a wall re-armed
// just before an announced reset benched the nominal for a whole rung after its
// window reopened. Hub 05/11: re-ARMED 10:33:04Z on the 40-min rung, 47 s before
// the 10:33:51Z reset (Z.AI announces `18:33:51`, UTC+8); the lane served PAYG
// until the next probe ~11:13Z. The refusal's own reset now bounds the wall —
// shorten only, never lengthen, ladder unchanged otherwise.
describe("#875 — the bucket wall lifts at the announced reset", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash",
    CLAUDISH_FAILOVER_SONNET_LABEL: "DeepSeek",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
  } as NodeJS.ProcessEnv;
  // The real 05/11 08:00:46Z body: reset announced in Asia/Shanghai.
  const BODY_1308 =
    '{"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-11-05 18:33:51"}}';
  const AT_REARM = Date.UTC(2026, 10, 5, 10, 33, 4); // 47 s before 10:33:51Z
  const sec = (n: number) => n * 1000;
  const min = (n: number) => n * 60 * 1000;

  const realNow = Date.now;
  let clock = 0;

  beforeEach(() => {
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** Two reset-less disarms so the next arm sits on the 40-min rung, landing at AT_REARM. */
  function escalateToTopRung(): void {
    clock = AT_REARM - min(32);
    expect(armFailover("sonnet", "wall")).toBe(true); // 10 min
    clock += min(11);
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #1
    expect(armFailover("sonnet", "still walled")).toBe(true); // 20 min
    clock += min(21);
    expect(isFailoverActive("sonnet")).toBe(false); // disarm #2 — now at AT_REARM
    expect(clock).toBe(AT_REARM);
  }

  it("the measured case: armed 47 s before the reset on the 40-min rung → lifts at reset + 30 s", () => {
    initFailover(ENV);
    escalateToTopRung();
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += sec(76); // 47 s to the reset + 29 s of margin
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += sec(2); // reset + 31 s — was benched until +40 min
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("a refusal still naming a reset that is now PAST arms on the ladder (no 30-s re-probe loop)", () => {
    initFailover(ENV);
    escalateToTopRung();
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += sec(78);
    expect(isFailoverActive("sonnet")).toBe(false); // lifted at the reset (disarm #3)
    // The provider still refuses with the SAME reset, 31 s behind us: the parser
    // accepts it (its -5 min skew tolerance), the wall must not.
    expect(parseResetAtFromBody(BODY_1308)?.getTime()).toBe(Date.UTC(2026, 10, 5, 10, 33, 51));
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += min(39);
    expect(isFailoverActive("sonnet")).toBe(true); // the 40-min rung held
    clock += min(2);
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("a stale reset the parser declines leaves the ladder unchanged", () => {
    initFailover(ENV);
    escalateToTopRung();
    const stale = BODY_1308.replace("18:33:51", "18:20:00"); // 13 min behind as UTC+8
    expect(parseResetAtFromBody(stale)).toBeUndefined();
    expect(onNominalRefusal("sonnet", "1308", null, stale).outcome).toBe("armed");
    clock += min(39);
    expect(isFailoverActive("sonnet")).toBe(true);
  });

  it("a body without a reset keeps the ladder (base 10 min)", () => {
    initFailover(ENV);
    clock = AT_REARM;
    const silent = '{"error":{"code":"1308","message":"Usage limit reached for 5 hour."}}';
    expect(onNominalRefusal("sonnet", "1308", null, silent).outcome).toBe("armed");
    clock += min(9);
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += min(2);
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("a reset further off than the rung never LENGTHENS the wall", () => {
    initFailover(ENV);
    clock = AT_REARM;
    // 12:33:51Z under UTC+8 — 2 h ahead, plausible, beyond the 10-min rung.
    const far = BODY_1308.replace("18:33:51", "20:33:51");
    expect(parseResetAtFromBody(far)?.getTime()).toBe(Date.UTC(2026, 10, 5, 12, 33, 51));
    expect(onNominalRefusal("sonnet", "1308", null, far).outcome).toBe("armed");
    clock += min(11);
    expect(isFailoverActive("sonnet")).toBe(false); // the ladder's early probe kept
  });

  it("a reset-shortened wall still climbs the ladder on its disarm", () => {
    initFailover(ENV);
    clock = AT_REARM; // first arm of the episode: 10-min rung, reset 47 s ahead
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += sec(78);
    expect(isFailoverActive("sonnet")).toBe(false); // lifted at the reset → disarm #1
    expect(armFailover("sonnet", "walled again, no reset named")).toBe(true);
    clock += min(15);
    expect(isFailoverActive("sonnet")).toBe(true); // 20-min rung, not the base 10
  });

  it("armFailover takes resetAt directly (any parser form) and shortens to it + 30 s", () => {
    initFailover(ENV);
    clock = AT_REARM;
    expect(armFailover("sonnet", "wall", undefined, new Date(clock + min(2)))).toBe(true);
    clock += min(2) + sec(29);
    expect(isFailoverActive("sonnet")).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("sonnet")).toBe(false);
  });

  it("kill switch CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET=0 restores the ladder-only TTL", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET: "0" } as NodeJS.ProcessEnv);
    escalateToTopRung();
    expect(onNominalRefusal("sonnet", "1308", null, BODY_1308).outcome).toBe("armed");
    clock += min(39);
    expect(isFailoverActive("sonnet")).toBe(true); // pre-#875: the whole 40-min rung
  });
});

// #1905 — a refusal can announce its reset somewhere its body does not say. A
// native 429 keeps it in its `anthropic-ratelimit-*` headers, and
// parseResetAtFromBody answers undefined for Anthropic's cap body. Measured
// 22/12 (from #1876): five blind probes (06:10, 06:40, 07:20, 08:00, 08:50Z)
// for a window that reopened at 08:57Z. The announced reset now reaches the
// wall as onNominalRefusal's last argument; armFailover applies the #875 rule
// to it — shorten only, never lengthen.
describe("#1905 — a reset announced outside the body bounds the wall", () => {
  const ENV = {
    CLAUDISH_FAILOVER_OPUS: "ds@deepseek-v4-flash",
    CLAUDISH_FAILOVER_OPUS_LABEL: "DeepSeek",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
  } as NodeJS.ProcessEnv;
  // The 22/12 native cap body: it names no reset.
  const NATIVE_CAP = JSON.stringify({
    type: "error",
    error: {
      type: "rate_limit_error",
      message: "This request would exceed your account's rate limit. Please try again later.",
    },
  });
  const BUCKET = nativeBucketFor("claude-opus-5");
  // The 22/12 episode's last rung: armed 08:40Z on the 40-min rung.
  const AT_ARM = Date.UTC(2026, 11, 22, 8, 40, 0);
  const WINDOW_RESET = Date.UTC(2026, 11, 22, 8, 57, 0);
  const sec = (n: number) => n * 1000;
  const min = (n: number) => n * 60 * 1000;

  const realNow = Date.now;
  let clock = 0;

  beforeEach(() => {
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** Two reset-less disarms, so the next arm sits on the 40-min rung, landing at AT_ARM. */
  function escalateToTopRung(): void {
    clock = AT_ARM - min(32);
    expect(armFailover("opus", "wall", BUCKET)).toBe(true); // 10 min
    clock += min(11);
    expect(isFailoverActive("opus", BUCKET)).toBe(false); // disarm #1
    expect(armFailover("opus", "still walled", BUCKET)).toBe(true); // 20 min
    clock += min(21);
    expect(isFailoverActive("opus", BUCKET)).toBe(false); // disarm #2 — now at AT_ARM
  }

  const refuse = (announced?: Date, body: string = NATIVE_CAP) =>
    onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, body, BUCKET, announced);

  const captureStderr = (fn: () => void): string[] => {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    type StderrWrite = typeof process.stderr.write;
    const writer = process.stderr as unknown as { write: StderrWrite };
    writer.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as StderrWrite;
    try {
      fn();
    } finally {
      writer.write = realWrite;
    }
    return lines;
  };

  it("the cap body names no reset: the wall had nothing to read before", () => {
    expect(isQuotaExhaustion(429, NATIVE_CAP)).toBe(true);
    expect(parseResetAtFromBody(NATIVE_CAP)).toBeUndefined();
  });

  it("the measured case in native dress: reset 17 min ahead on the 40-min rung → lifts at reset + 30 s, not at 09:20", () => {
    initFailover({ ...ENV });
    escalateToTopRung();
    expect(refuse(new Date(WINDOW_RESET)).outcome).toBe("armed");
    clock = WINDOW_RESET + sec(29);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2); // 08:57:31Z — the rung would have benched the nominal until 09:20Z
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("the wall is the bucket's, as before: the native bucket is walled, no other is", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse(new Date(clock + min(4))).outcome).toBe("armed");
    expect(isBucketWalled(BUCKET)).toBe(true);
    expect(isBucketWalled("*")).toBe(false); // the role-wide bucket is untouched
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    expect(isFailoverActive("opus", nativeBucketFor("claude-sonnet-5"))).toBe(false); // another nominal's meter
  });

  it("a reset further off than the rung never LENGTHENS the wall", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse(new Date(clock + min(120))).outcome).toBe("armed");
    clock += min(9) + sec(59);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2); // the 10-min rung's early probe is kept
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("a reset already PAST leaves the ladder (no 30-s re-probe loop)", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse(new Date(clock - min(1))).outcome).toBe("armed");
    clock += min(9) + sec(59);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("body first: a body that names a reset keeps today's reading — the announced one is not read", () => {
    initFailover({ ...ENV });
    // The body's form carries no year: both the clock and the body take the real one.
    const year = new Date().getUTCFullYear();
    clock = Date.UTC(year, 10, 5, 10, 33, 4);
    const body = JSON.stringify({ error: { message: "The quota will reset at 11-05 10:35:00 UTC" } });
    const bodyReset = parseResetAtFromBody(body)!.getTime();
    const announced = new Date(clock + min(9)); // 10:42:04 — not before the body's 10:35:00
    expect(announced.getTime()).toBeGreaterThan(bodyReset);
    expect(refuse(announced, body).outcome).toBe("armed");
    clock = bodyReset + sec(29);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2); // lifted at the BODY's reset + 30 s
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("no announced reset: the ladder, exactly as before (omitted and undefined alike)", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse().outcome).toBe("armed");
    clock += min(9) + sec(59);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
    // A fresh episode for the explicit `undefined`: the same ladder.
    initFailover({ ...ENV });
    clock = AT_ARM;
    expect(refuse(undefined).outcome).toBe("armed");
    clock += min(9) + sec(59);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("the #875 kill switch covers the announced reset: ladder only", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_WALL_TTL_FROM_RESET: "0" } as NodeJS.ProcessEnv);
    escalateToTopRung();
    expect(refuse(new Date(WINDOW_RESET)).outcome).toBe("armed");
    clock = WINDOW_RESET + sec(31);
    expect(isFailoverActive("opus", BUCKET)).toBe(true); // the whole 40-min rung
  });

  it("the ARMED line names the announced reset and the rung it cut", () => {
    initFailover({ ...ENV });
    escalateToTopRung();
    const lines = captureStderr(() => {
      expect(refuse(new Date(WINDOW_RESET)).outcome).toBe("armed");
    });
    const armed = lines.filter((l) => l.includes("[Failover] ARMED bucket"));
    expect(armed).toHaveLength(1);
    expect(armed[0]).toContain(`lifts at the announced reset ${new Date(WINDOW_RESET).toISOString()} + 30s`);
    expect(armed[0]).toContain("ladder step was 40min");
  });

  it("a reset further off leaves no `lifts at` on the ARMED line", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    const lines = captureStderr(() => {
      expect(refuse(new Date(clock + min(120))).outcome).toBe("armed");
    });
    expect(lines.filter((l) => l.includes("lifts at the announced reset"))).toEqual([]);
  });

  it("a burst is still a burst: a short retry-after never arms, announced reset or not", () => {
    initFailover({ ...ENV });
    clock = AT_ARM;
    const v = onNominalRefusal("opus", "HTTP 429", "30", NATIVE_CAP, BUCKET, new Date(clock + min(4)));
    expect(v.outcome).toBe("burst");
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });

  it("under ARM_AFTER=2 the refusal that ARMS is the one whose reset is read", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_ARM_AFTER: "2" } as NodeJS.ProcessEnv);
    clock = AT_ARM;
    // First qualifying refusal: grace. Its reset must not leak into the arm.
    expect(refuse(new Date(clock + min(2))).outcome).toBe("grace");
    expect(refuse(new Date(clock + min(6))).outcome).toBe("armed");
    clock += min(6) + sec(29);
    expect(isFailoverActive("opus", BUCKET)).toBe(true);
    clock += sec(2);
    expect(isFailoverActive("opus", BUCKET)).toBe(false);
  });
});

// #91 point 4 — per-session dwell. Every provider switch re-colds the prompt
// cache at BOTH ends; the role-level dampers (points 1-3) bound how often
// switches happen, this bounds how often ONE CONVERSATION rides them: a session
// keeps its resolved step for at least CLAUDISH_FAILOVER_SESSION_DWELL_MS
// (default 10 min, 0 = off), so the disarm→nominal→re-arm oscillation moves
// traffic only BETWEEN conversations, never under one.
describe("#91 point 4 — per-session dwell", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash>ds@deepseek-payg",
    CLAUDISH_FAILOVER_SONNET_LABEL: "Flash>PAYG",
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;

  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("a session holds its step across the disarm/re-arm oscillation (the anti-flap core)", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0); // pinned
    // The session stays active (renewing the sliding dwell) while the role
    // disarms at its TTL — a fresh walk would serve the nominal…
    clock += 9 * 60 * 1000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0); // renewal
    clock += 2 * 60 * 1000; // t=11min: role-arm TTL (10 min) has elapsed
    expect(isFailoverActive("sonnet")).toBe(false);
    // …but the pinned session still gets its step: one conversation, one switch.
    const held = resolveFailoverTargetForSession("sonnet", "sess-A");
    expect(held.stepIndex).toBe(0);
    expect(held.step?.target).toBe("ds@deepseek-v4-flash");
    // A DIFFERENT session (no pin) probes the nominal as designed.
    expect(resolveFailoverTargetForSession("sonnet", "sess-B").stepIndex).toBe(-1);
  });

  it("an idle session's dwell expires: it re-resolves at the fresh walk", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
    clock += 9 * 60 * 1000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0); // pin until t=19min
    clock += 2 * 60 * 1000; // role disarmed at 10min
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0); // still held
    // The session goes IDLE; its pin (renewed at t=9min, expires t=19min) lapses.
    clock += 11 * 60 * 1000; // t=20min > pin.until
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(-1);
    // Re-arm; the next resolve re-pins at the current walk.
    expect(armFailover("sonnet", "still walled")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
  });

  it("the pin YIELDS when the pinned step itself walls (genuine advancement, not oscillation)", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
    // Step 0 walls twice → 30-min step TTL: the walk advances past it.
    markStepFailed("sonnet", 0, "flash weekly");
    markStepFailed("sonnet", 0, "flash weekly");
    const advanced = resolveFailoverTargetForSession("sonnet", "sess-A");
    expect(advanced.stepIndex).toBe(1); // pin yielded, re-pinned at step 1
    expect(advanced.step?.target).toBe("ds@deepseek-payg");
  });

  it("nominal is never pinned — arming does not feed a session back into the wall", () => {
    // Session resolves while healthy (nominal, no pin).
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(-1);
    expect(armFailover("sonnet", "wall")).toBe(true);
    // No nominal pin means the armed walk serves step 0 immediately.
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
  });

  it("inert with CLAUDISH_FAILOVER_SESSION_DWELL_MS=0 (today's behaviour)", () => {
    resetFailoverForTests({ ...ENV, CLAUDISH_FAILOVER_SESSION_DWELL_MS: "0" });
    Date.now = () => clock;
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
    clock += 11 * 60 * 1000;
    expect(isFailoverActive("sonnet")).toBe(false);
    // Dwell off: the session follows the role state to nominal immediately.
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(-1);
  });

  it("an in-flight session does not change provider more than once per dwell period", () => {
    // The acceptance criterion, end to end: the role-level state machine churns
    // (disarm at the base arm TTL of 10 min, escalation, re-arm) for 25 minutes
    // while the session makes a request every minute — its resolved target must
    // be IDENTICAL throughout. Pre-dwell this oscillation flipped the serving
    // model under the conversation at every state transition.
    expect(armFailover("sonnet", "wall")).toBe(true);
    const seen = new Set<string>();
    for (let t = 0; t < 25; t++) {
      clock += 60 * 1000;
      isFailoverActive("sonnet"); // drives the role-level state machine
      seen.add(resolveFailoverTargetForSession("sonnet", "sess-A").step?.target || "nominal");
    }
    expect(seen.size).toBe(1); // step 0 the whole way: one switch (the arm), zero after
  });
});

// #276 — non-quota death of a dwell-pinned step must not deepen the pin.
// Measured 2026-09-28 (hub po-2025): armed 11:05Z, a session dwell-pinned to
// cascade step 2 (qwen-token-plan@deepseek-v4.1-flash) received the wrapped
// content-filter false positive `HTTP 400 {"code":"InvalidParameter", …
// "data_inspection_failed"}` at 12:31Z. The non-quota fail-forward advanced the
// walk AND the resolution re-pinned the session at the NEXT step — the PAYG
// tail — where the renewed dwell held it for hours while the nominal sat
// healthy at 47%: no pinned session ever probed the nominal, so no recovery
// stamp (#294) ever landed either. The pin was the only thing outliving the
// 10-min bucket wall, and it did.
describe("#276 — non-quota step death forfeits the dwell", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash>ds@deepseek-payg",
    CLAUDISH_FAILOVER_SONNET_LABEL: "Flash>PAYG",
    CLAUDISH_FAILOVER_AUTO: "1",
    // 1 h: the pin must not be what outlives the 10-min bucket wall — the
    // incident shape (a default 10-min dwell would lapse with the wall and
    // hide the defect).
    CLAUDISH_FAILOVER_SESSION_DWELL_MS: "3600000",
  } as NodeJS.ProcessEnv;

  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("measured case: successor serves unpinned; after the wall expires the session returns to the NOMINAL, not the PAYG tail", () => {
    expect(armFailover("sonnet", "HTTP 429 weekly limit")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-276").stepIndex).toBe(0);
    expect(getSessionDwellPinForTests("sonnet", "sess-276")?.stepIndex).toBe(0);
    // The 12:31Z shape: non-quota, non-wiring (400 data_inspection_failed).
    markStepFailed("sonnet", 0, "HTTP 400 (non-quota) from step 0", undefined, { nonQuota: true });
    // While the wall holds, the walk still fail-forwards to step 1 (PAYG) —
    // but the dwell is FORFEITED, not re-pinned: the step is broken, not walled.
    const advanced = resolveFailoverTargetForSession("sonnet", "sess-276");
    expect(advanced.stepIndex).toBe(1);
    expect(advanced.step?.target).toBe("ds@deepseek-payg");
    expect(getSessionDwellPinForTests("sonnet", "sess-276")).toBeNull();
    // The SIBLING resolution of the same cascade attempt (the loop resolves
    // twice per attempt — swap + loop read) must not re-pin either: that is
    // the tombstone's job, and without it the fix is erased in-request.
    expect(resolveFailoverTargetForSession("sonnet", "sess-276").stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "sess-276")).toBeNull();
    // The wall expires (10-min TTL). An unpinned session rejoins the general
    // resolution: nominal. Without the forfeit, the re-pinned step-1 pin (1 h)
    // holds past the expiry — the measured defect.
    clock += 11 * 60 * 1000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-276").stepIndex).toBe(-1);
  });

  it("negative: a QUOTA death still re-pins the successor — the dwell holds past the wall expiry (genuine advancement)", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-q").stepIndex).toBe(0);
    markStepFailed("sonnet", 0, "flash weekly"); // quota-class — no flag
    const advanced = resolveFailoverTargetForSession("sonnet", "sess-q");
    expect(advanced.stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "sess-q")?.stepIndex).toBe(1); // re-pinned deeper
    clock += 11 * 60 * 1000;
    // The pin holds through the wall expiry — the anti-flap core, untouched.
    expect(resolveFailoverTargetForSession("sonnet", "sess-q").stepIndex).toBe(1);
  });

  it("negative: a wiring fault never marks the step — the pin holds, nothing arms", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-w").stepIndex).toBe(0);
    // 401/404 surface BEFORE markStepFailed on the proxy site (STEP-WIRING) —
    // the step record and the pin are untouched by design.
    expect(isWiringError(401, "")).toBe(true);
    expect(isWiringError(404, "")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-w").stepIndex).toBe(0);
    expect(getSessionDwellPinForTests("sonnet", "sess-w")?.stepIndex).toBe(0);
  });

  it("the forfeit is bounded: after one dwell window, ordinary dwell resumes", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-b").stepIndex).toBe(0);
    markStepFailed("sonnet", 0, "HTTP 400 (non-quota) from step 0", undefined, { nonQuota: true });
    expect(resolveFailoverTargetForSession("sonnet", "sess-b").stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "sess-b")).toBeNull();
    // t=+9 min: wall, step-0 backoff and forfeit all still hold.
    clock += 9 * 60 * 1000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-b").stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", "sess-b")).toBeNull();
    // t=+61 min: forfeit (one dwell window) and every backoff lapsed. Re-arm
    // and the session re-pins like any other — the forfeit is not permanent.
    clock += 52 * 60 * 1000;
    expect(armFailover("sonnet", "re-armed")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-b").stepIndex).toBe(0);
    expect(getSessionDwellPinForTests("sonnet", "sess-b")?.stepIndex).toBe(0);
  });

  // ── review of #316 (mutations Ma / Mc / bound) ─────────────────────────────
  //
  // Ma: the isStepTtlFailed guard inside pinnedDiedNonQuota. The nonQuota flag
  // outlives the step's backoff (only a success or a re-mark clears the record),
  // so a role-step whose DELEGATION died while carrying a stale flag must take
  // the ordinary dead-delegation path — re-resolve and RE-PIN — not forfeit.
  it("Ma: a STALE nonQuota flag + a dead delegation ⇒ re-resolve and re-pin, not forfeit", () => {
    initFailover({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet>ds@deepseek-payg",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_SESSION_DWELL_MS: "3600000",
    });
    // Opus's nominal gets its OWN bucket (a legacy "*" arm would wall sonnet's
    // nominal too and the delegation would be skipped from the start).
    const OPUS_BUCKET = "opus-nom-bucket";
    const nominals: Record<string, string | undefined> = {
      opus: "ep-a@fake-opus-nom",
      sonnet: "ds@deepseek-v4-flash",
    };
    setRoleNominalResolver((r) => nominals[r]);
    expect(armFailover("opus", "wall", OPUS_BUCKET)).toBe(true);
    expect(resolveFailoverTargetForSession("opus", "sess-ma", OPUS_BUCKET).stepIndex).toBe(0);
    expect(getSessionDwellPinForTests("opus", "sess-ma")?.stepIndex).toBe(0);
    // Step 0 dies non-quota at t0; nothing re-visits it, so at t+11 its backoff
    // has lapsed while the record still carries the flag.
    markStepFailed("opus", 0, "HTTP 400 (non-quota) from step 0", undefined, { nonQuota: true });
    clock += 10 * 60 * 1000;
    expect(armFailover("opus", "still walled", OPUS_BUCKET)).toBe(true); // stay armed past the wall TTL
    clock += 1 * 60 * 1000; // t+11: backoff lapsed, flag stale
    // The delegation DIES: sonnet has neither a nominal nor a cascade anymore.
    setRoleNominalResolver((r) => (r === "sonnet" ? undefined : nominals[r]));
    const r = resolveFailoverTargetForSession("opus", "sess-ma", OPUS_BUCKET);
    expect(r.stepIndex).toBe(1); // re-resolved at the PAYG step…
    expect(r.step?.target).toBe("ds@deepseek-payg");
    expect(getSessionDwellPinForTests("opus", "sess-ma")?.stepIndex).toBe(1); // …and RE-PINNED
  });

  // Mc: the back-at-nominal branch clears the tombstone, so a re-arm INSIDE the
  // forfeit window re-establishes ordinary dwell instead of serving unpinned.
  it("Mc: a return to the nominal clears the tombstone — a re-arm within the window pins", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-mc").stepIndex).toBe(0);
    markStepFailed("sonnet", 0, "HTTP 400 (non-quota) from step 0", undefined, { nonQuota: true });
    expect(resolveFailoverTargetForSession("sonnet", "sess-mc").stepIndex).toBe(1); // forfeited
    expect(getSessionDwellPinForTests("sonnet", "sess-mc")).toBeNull();
    expect(getDwellYieldTombstoneCountForTests("sonnet")).toBe(1);
    clock += 11 * 60 * 1000; // the wall lapses
    expect(resolveFailoverTargetForSession("sonnet", "sess-mc").stepIndex).toBe(-1); // nominal
    expect(getDwellYieldTombstoneCountForTests("sonnet")).toBe(0); // cleared with the pin
    // Re-arm WITHIN the forfeit window (it runs to t0+60 min): the session
    // must pin at the walk again — a stale tombstone would serve it unpinned.
    expect(armFailover("sonnet", "re-armed")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-mc").stepIndex).toBe(0);
    expect(getSessionDwellPinForTests("sonnet", "sess-mc")?.stepIndex).toBe(0);
  });

  // Bound (review of #316): an entry otherwise leaves only when its OWN session
  // resolves again, so a conversation that ends right after its forfeit leaves
  // its entry for the process lifetime. Lapsed entries are swept on the write
  // past DWELL_TOMBSTONES_MAX.
  it("the forfeit map is bounded: lapsed entries are swept on the write past the cap", () => {
    expect(armFailover("sonnet", "wall")).toBe(true);
    // Exactly DWELL_TOMBSTONES_MAX sessions (one more would trip the PIN map's
    // own DWELL_PINS_MAX prune and evict a pin before its forfeit).
    for (let i = 0; i < DWELL_TOMBSTONES_MAX; i++) {
      expect(resolveFailoverTargetForSession("sonnet", `sess-cap-${i}`).stepIndex).toBe(0);
    }
    markStepFailed("sonnet", 0, "HTTP 400 (non-quota) from step 0", undefined, { nonQuota: true });
    for (let i = 0; i < DWELL_TOMBSTONES_MAX; i++) {
      expect(resolveFailoverTargetForSession("sonnet", `sess-cap-${i}`).stepIndex).toBe(1);
    }
    // Nothing lapsed yet — live forfeits are never evicted.
    expect(getDwellYieldTombstoneCountForTests("sonnet")).toBe(DWELL_TOMBSTONES_MAX);
    // Everything lapses (one dwell window); the NEXT forfeit — the N+1th
    // write, now writing into a map at the cap — sweeps the lapsed entries first.
    clock += 61 * 60 * 1000;
    expect(armFailover("sonnet", "re-armed")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-sweep").stepIndex).toBe(0);
    markStepFailed("sonnet", 0, "HTTP 400 (non-quota) from step 0", undefined, { nonQuota: true });
    expect(resolveFailoverTargetForSession("sonnet", "sess-sweep").stepIndex).toBe(1);
    expect(getDwellYieldTombstoneCountForTests("sonnet")).toBe(1);
  });
});

// Nominal-recovery yield — the exit the dwell lacked (measured 2026-10-01,
// minimax wall 19:23→20:08Z): new sessions returned to the nominal within ~2 min
// of the wall lifting, but conversations pinned by the dwell rode the fallback
// for as long as they lived, because the pin only ever yielded on step-death.
// The yield fires on a VERIFIED recovery (onNominalSuccess — a real nominal
// request succeeded; a TTL expiry only STARTS a probe and proves nothing) held
// for recoveryGraceMs (default 2 min), and any re-arm voids the marker.
describe("dwell — nominal-recovery yield", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "ds@deepseek-v4-flash>ds@deepseek-payg",
    CLAUDISH_FAILOVER_SONNET_LABEL: "Flash>PAYG",
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;

  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** Arm, pin the session at step 0, keep the pin alive across the wall's TTL
   * expiry. Leaves the clock at t=11min with the wall expired and NO nominal
   * request served yet. */
  function pinThenLift(session: string, bucket?: string): void {
    expect(armFailover("sonnet", "wall", bucket ?? "*")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", session, bucket).stepIndex).toBe(0);
    clock += 9 * 60 * 1000;
    expect(resolveFailoverTargetForSession("sonnet", session, bucket).stepIndex).toBe(0); // renew
    clock += 2 * 60 * 1000; // t=11min: wall TTL (10 min) expired
    expect(isFailoverActive("sonnet", bucket)).toBe(false);
  }

  /** pinThenLift + one served nominal request (the verified recovery). */
  function pinThenRecover(session: string, bucket?: string): void {
    pinThenLift(session, bucket);
    onNominalSuccess("sonnet", bucket ?? "*"); // the probe SUCCEEDED
  }

  it("#1825: a second nominal recovery holds inside the cooldown and yields after it", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS: "3600000" });
    pinThenRecover("sess-cool");
    clock += 3 * 60_000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-cool").stepIndex).toBe(-1);
    expect(armFailover("sonnet", "again")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-cool").stepIndex).toBe(0);
    for (let i = 0; i < 3; i++) {
      clock += 9 * 60_000;
      expect(resolveFailoverTargetForSession("sonnet", "sess-cool").stepIndex).toBe(0);
    }
    onNominalSuccess("sonnet");
    clock += 3 * 60_000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-cool").stepIndex).toBe(0);
    for (let i = 0; i < 4; i++) {
      clock += 8 * 60_000;
      const result = resolveFailoverTargetForSession("sonnet", "sess-cool");
      if (i < 3) expect(result.stepIndex).toBe(0);
      else expect(result.stepIndex).toBe(-1);
    }
  });

  it("#1825: explicit zero preserves the nominal recovery yield", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS: "0" });
    pinThenRecover("sess-zero");
    clock += 3 * 60_000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-zero").stepIndex).toBe(-1);
  });

  it("a live pin YIELDS to the nominal once a verified recovery is older than the grace", () => {
    pinThenRecover("sess-A");
    clock += 60 * 1000; // t=12min: 1 min after the recovery — grace is 2 min
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0); // held
    clock += 2 * 60 * 1000; // t=14min: 3 min after the recovery
    const yielded = resolveFailoverTargetForSession("sonnet", "sess-A");
    expect(yielded.stepIndex).toBe(-1); // back at the nominal
    expect(yielded.step).toBeNull();
    // The yield removed the pin: nominal is never re-pinned, later resolves stay.
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(-1);
  });

  it("a TTL expiry alone does NOT un-pin — only a served nominal request does", () => {
    // Same shape as pinThenRecover minus the onNominalSuccess: the wall expires,
    // a NEW session walks to the nominal, but no nominal request has been
    // SERVED yet, so the pinned conversation must keep its step.
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
    clock += 9 * 60 * 1000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0); // renew
    clock += 2 * 60 * 1000; // t=11min: wall TTL expired, pin (until t=19min) live
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(resolveFailoverTargetForSession("sonnet", "sess-B").stepIndex).toBe(-1); // fresh walk probes
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0); // pin holds
    clock += 3 * 60 * 1000; // t=14min: no recovery ever verified — still holds
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
  });

  it("a re-arm voids the marker: the pin re-holds until the nominal proves itself again", () => {
    pinThenRecover("sess-A");
    clock += 3 * 60 * 1000; // t=14min: past the grace — but the wall came back first
    expect(armFailover("sonnet", "refused again")).toBe(true);
    const held = resolveFailoverTargetForSession("sonnet", "sess-A");
    expect(held.stepIndex).toBe(0); // re-held: no provider switch back into the wall
    expect(held.step?.target).toBe("ds@deepseek-v4-flash");
    // The marker is gone for real: with the wall holding, repeated resolves
    // (each renewing the sliding dwell) keep serving the step, grace or not.
    clock += 6 * 60 * 1000; // t=20min
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
    clock += 6 * 60 * 1000; // t=26min
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
  });

  it("bucket-scoped: a sibling bucket's recovery cannot un-pin this bucket's sessions", () => {
    // The mixed state of 2026-09-28 (native sonnet walled while z.ai served
    // nominal successes): role-keyed, every request of the still-walled bucket
    // would yield, re-resolve to the fallback step and re-pin — a two-log-line
    // loop per request for as long as the mixed state held.
    expect(armFailover("sonnet", "wall", "native-bucket")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-N", "native-bucket").stepIndex).toBe(0);
    clock += 9 * 60 * 1000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-N", "native-bucket").stepIndex).toBe(0); // renew
    clock += 3 * 60 * 1000; // t=12min: wall TTL (10 min) expired → probeable
    onNominalSuccess("sonnet", "zai-coding"); // the SIBLING bucket recovers
    clock += 3 * 60 * 1000; // t=15min: sibling grace elapsed, native pin live (until t=19)
    // native-bucket never verified a recovery: the pin holds.
    expect(resolveFailoverTargetForSession("sonnet", "sess-N", "native-bucket").stepIndex).toBe(0);
    // Its OWN nominal now succeeds → its sessions yield too.
    onNominalSuccess("sonnet", "native-bucket");
    clock += 3 * 60 * 1000; // t=18min: own grace elapsed
    expect(resolveFailoverTargetForSession("sonnet", "sess-N", "native-bucket").stepIndex).toBe(-1);
  });

  // Coordinator probes (review of the first cut, 01/10). The stamp must age
  // from the FIRST post-arm success only, and never be written under a live
  // wall — otherwise the fix fails under exactly the traffic it targets.
  it("P1 — a BUSY nominal releases the pins: the stamp is not refreshed by later successes", () => {
    // The post-lift state measured on the hub: the nominal serves someone every
    // ~10 s (minimax 23-29 responses / 5 min). If every success re-stamped, the
    // grace would measure since the LAST success and no pinned session would
    // EVER yield while the nominal is busy — the defect the review caught.
    pinThenLift("sess-A");
    const perMinute: number[] = [];
    for (let s = 0; s <= 300; s += 10) {
      onNominalSuccess("sonnet"); // other sessions' requests, every 10 s
      clock += 10 * 1000;
      if (s % 60 === 0) perMinute.push(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex);
    }
    // Held through the 2-min grace (minutes 0-1), yielded from minute 2 on —
    // the recovery is measured from the FIRST success, not the last.
    expect(perMinute).toEqual([0, 0, -1, -1, -1, -1]);
  });

  it("P2 — control: a busy nominal that then goes QUIET still yields (grace from the first success)", () => {
    pinThenLift("sess-A");
    for (let s = 0; s <= 300; s += 10) {
      onNominalSuccess("sonnet");
      clock += 10 * 1000;
      resolveFailoverTargetForSession("sonnet", "sess-A"); // renewing reads
    }
    clock += 3 * 60 * 1000; // quiet: no success for 3 min (>> grace)
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(-1);
  });

  it("P3 — an in-flight success under a LIVE wall never stamps: no yield lines while the wall holds", () => {
    // The false-recovery shape measured 19:23:33Z: ARMED, then a success 458 ms
    // later from a request admitted before the arm. A stamp written there would
    // age under the wall (the bucket diverts every new request, nothing
    // refreshes it), past the grace every pinned request would yield →
    // re-resolve to the same armed step → re-pin, and at the wall's TTL expiry
    // the stale stamp would mass-un-pin with NO verified post-lift success.
    const writes: string[] = [];
    const origWrite = process.stderr.write;
    const realWrite = process.stderr.write.bind(process.stderr) as (c: string) => boolean;
    (process.stderr as unknown as { write: (c: unknown) => boolean }).write = (chunk: unknown) => {
      const s = String(chunk);
      writes.push(s);
      return realWrite(s);
    };
    try {
      expect(armFailover("sonnet", "wall", "minimax")).toBe(true);
      expect(resolveFailoverTargetForSession("sonnet", "sess-A", "minimax").stepIndex).toBe(0);
      clock += 500;
      onNominalSuccess("sonnet", "minimax"); // the in-flight request lands
      expect(isFailoverActive("sonnet", "minimax")).toBe(true); // wall STILL holds
      for (let i = 0; i < 6; i++) {
        clock += 30 * 1000; // 3 min of pinned traffic, well past the grace
        expect(resolveFailoverTargetForSession("sonnet", "sess-A", "minimax").stepIndex).toBe(0);
      }
    } finally {
      (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
    }
    const yields = writes.filter((w) => w.includes("DWELL sonnet") && w.includes("yielded")).length;
    expect(yields).toBe(0); // not one yield under a live wall
  });
});

// #619 — a dwell pin never yields to a recovered EARLIER cascade step. Measured
// 2026-10-23 on the hub: the local engine behind haiku[0] (swift-1.5-27b)
// rebooted 07:46Z and decoded again 07:54Z, but zero hub traffic reached it
// until ~08:18Z — the sessions re-pinned past its bench never came back, while
// session-less canaries served on it in 0.3-0.85 s and the conversations kept
// paying the deeper lane. The fix: a per-step recovery stamp (first success
// after the mark, voided by the next mark) lets those pins yield after the
// same #294 grace.
describe("#619 — dwell pin yields to a recovered EARLIER cascade step", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "vllm@swift-1.5-27b>ds@deepseek-v4-flash>ds@deepseek-payg",
    CLAUDISH_FAILOVER_SONNET_LABEL: "swift>Flash>PAYG",
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;

  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** The measured shape: step 0 (the local engine) dies non-quota twice (10 min
   * then 30 min bench — the reboot ladder), the session forfeits its dwell
   * (#276) and re-pins to step 1 while step 0's bench still holds, keeps
   * talking (the sliding pin outlives the bench — the defect's premise), then
   * step 0 recovers: a session-less request walks to it and SUCCEEDS. Leaves
   * the pin on step 1 (live) and returns the recovery-stamp instant. The wall
   * is re-armed at each expiry — in the measured incident the nominal's wall
   * (a weekly plan) held for hours, and a disarmed wall would send the
   * unpinned walks to the nominal instead of the cascade. */
  function rebindPastBenchedStep0(session: string): number {
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", session).stepIndex).toBe(0); // pinned to step 0
    markStepFailed("sonnet", 0, "engine down", undefined, { nonQuota: true }); // count=1, bench 10 min
    expect(resolveFailoverTargetForSession("sonnet", session).stepIndex).toBe(1); // #276 forfeit, unpinned walk
    clock += 10 * 60 * 1000 + 1; // tombstone lapsed; step 0's first bench elapsed; wall TTL elapsed
    markStepFailed("sonnet", 0, "engine still down", undefined, { nonQuota: true }); // count=2, bench 30 min
    expect(armFailover("sonnet", "refused again")).toBe(true); // re-arm (TTL now 20 min) — the plan wall still holds
    expect(resolveFailoverTargetForSession("sonnet", session).stepIndex).toBe(1); // re-pinned at step 1
    expect(getSessionDwellPinForTests("sonnet", session)?.stepIndex).toBe(1);
    // The active session keeps talking — each resolve renews the pin for one
    // dwell, so it rides step 1 straight through step 0's bench. Renewals end
    // at t≈+37 min (pin until ≈+47 min); step 0's bench (set at +10 min) lapses
    // at ≈+40 min.
    for (let i = 0; i < 3; i++) {
      clock += 9 * 60 * 1000;
      expect(resolveFailoverTargetForSession("sonnet", session).stepIndex).toBe(1);
    }
    clock += 4 * 60 * 1000; // ≈+41 min: step 0 probeable again; wall re-armed below
    expect(armFailover("sonnet", "still walled")).toBe(true); // expired since +30 min (next TTL 40 min)
    expect(resolveFailoverTargetForSession("sonnet", "fresh-probe").stepIndex).toBe(0); // a session-less request walks to it
    resetStepSuccess("sonnet", 0); // … and SUCCEEDS → the verified recovery, stamped now
    return clock;
  }

  it("#1825: a second earlier-step recovery holds inside the cooldown and yields after it", () => {
    initFailover({ ...ENV, CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS: "600000" });
    rebindPastBenchedStep0("sess-cool");
    clock += 3 * 60_000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-cool").stepIndex).toBe(0);
    markStepFailed("sonnet", 0, "step down again");
    expect(resolveFailoverTargetForSession("sonnet", "sess-cool").stepIndex).toBe(1);
    clock += 1;
    resetStepSuccess("sonnet", 0);
    clock += 3 * 60_000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-cool").stepIndex).toBe(1);
    clock += 7 * 60_000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-cool").stepIndex).toBe(0);
  });

  it("a pin on a LATER step yields to the recovered step once the grace elapses, and re-pins there", () => {
    rebindPastBenchedStep0("sess-A");
    clock += 60 * 1000; // 1 min after the recovery — the grace (2 min) has NOT elapsed
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(1); // held
    clock += 2 * 60 * 1000; // 3 min after the recovery
    const back = resolveFailoverTargetForSession("sonnet", "sess-A");
    expect(back.stepIndex).toBe(0); // back on the recovered capacity
    expect(back.step?.target).toBe("vllm@swift-1.5-27b");
    expect(getSessionDwellPinForTests("sonnet", "sess-A")?.stepIndex).toBe(0); // re-pinned there
    // … and it STAYS there — ordinary dwell at the new step.
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
  });

  it("a BUSY recovered step must not push the stamp — the grace measures from the FIRST success", () => {
    // The #294 P1 rule, one plane down. The recovered step keeps serving other
    // traffic every 10 s; a stamp refreshed by every success would hold every
    // deeper pin forever. These calls are no-ops in real code (the record was
    // cleared by the recovery) — the mutation that stamps on every success
    // turns this exact loop into an eternal hold.
    rebindPastBenchedStep0("sess-A");
    const perMinute: number[] = [];
    for (let s = 0; s <= 300; s += 10) {
      resetStepSuccess("sonnet", 0); // other sessions' successes on the recovered step
      clock += 10 * 1000;
      if (s % 60 === 0) perMinute.push(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex);
    }
    // Held through the 2-min grace (minutes 0-1), back on step 0 from minute 2
    // on — measured from the FIRST success, not the last.
    expect(perMinute).toEqual([1, 1, 0, 0, 0, 0]);
  });

  // #625 review: the stamp is evidence about a pin only if it POST-DATES it.
  // A session pinned to step 1 AFTER step 0 already recovered pinned with that
  // recovery on the table (here: its own request skipped step 0, #431) — the
  // old stamp is not news and must not yank it. Red under the mutant that drops
  // the `stamp <= pinnedAt` guard.
  it("a pin created AFTER the recovered step's stamp outlives it (evidence must post-date the pin)", () => {
    rebindPastBenchedStep0("sess-A"); // step 0's stamp lands at +41 min; sess-A pinned at 1 since +10 min
    clock += 3 * 60 * 1000; // +44: past the grace, so the stamp is fully "old news"
    expect(
      resolveFailoverTargetForSession("sonnet", "sess-B", undefined, new Set([0])).stepIndex
    ).toBe(1); // a fresh session that skips step 0 (#431) pins at step 1 — NOW
    const pinB = getSessionDwellPinForTests("sonnet", "sess-B");
    expect(pinB?.stepIndex).toBe(1);
    expect(pinB?.pinnedAt).toBe(clock);
    clock += 5 * 60 * 1000; // +49: the pin is live (until +54), the stamp is 8 min old
    expect(resolveFailoverTargetForSession("sonnet", "sess-B").stepIndex).toBe(1); // holds
    // Control, same instant: sess-A pinned BEFORE the stamp still yields to it —
    // the guard discriminates on the pin's instant, not on the stamp's age.
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0);
  });

  it("a step that recovered and was MARKED again does not un-pin anyone — the mark voids the stamp", () => {
    rebindPastBenchedStep0("sess-A");
    clock += 3 * 60 * 1000; // 3 min — past the grace
    markStepFailed("sonnet", 0, "flaked again"); // count=1 again, bench 10 min — stamp voided
    clock += 50 * 1000;
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(1); // benched: trivially holds (renews the pin)
    // Past the new bench with NO success since the mark: the step is probeable,
    // but nothing verified its recovery — the pin must hold. Against the
    // "stamp not voided by a new mark" mutation this resolve yields to step 0.
    clock += 9 * 60 * 1000 + 20 * 1000; // new bench (+54 min) elapsed; pin (renewed at +44:50) still live
    const held = resolveFailoverTargetForSession("sonnet", "sess-A");
    expect(held.stepIndex).toBe(1);
    expect(held.step?.target).toBe("ds@deepseek-v4-flash");
  });

  it("an operator CLOSURE on the recovered step does not un-pin anyone (the #261 plane)", () => {
    // A closure is the one binding plane that writes NO failure record — the
    // mark-side voiding cannot cover it, so the yield's own stepTtlBinds read
    // is what holds. Against the "yield ignoring stepTtlBinds" mutation this
    // test emits the forbidden yield line.
    markStepFailed("sonnet", 0, "bench"); // record — the success below is a *recovery*
    resetStepSuccess("sonnet", 0); // → stamp live from t0
    getFailoverRule("sonnet")!.steps[0].resetAt = new Date(clock + 60 * 60 * 1000); // operator closes step 0 for 1 h
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(1); // walk skips the CLOSED step → pin at 1
    const writes: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr) as (c: string) => boolean;
    (process.stderr as unknown as { write: (c: unknown) => boolean }).write = (chunk: unknown) => {
      const s = String(chunk);
      writes.push(s);
      return realWrite(s);
    };
    try {
      clock += 3 * 60 * 1000; // stamp 3 min old — past the grace, but the step is CLOSED
      expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(1);
      clock += 3 * 60 * 1000;
      expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(1);
    } finally {
      (process.stderr as unknown as { write: typeof realWrite }).write = realWrite;
    }
    expect(writes.filter((w) => w.includes("DWELL sonnet") && w.includes("yielded — step 0")).length).toBe(0);
  });

  it("nominal recovery still outranks a recovered earlier step (#294 unchanged)", () => {
    // BOTH stamps must be aged past their grace at the SAME resolve, and that
    // resolve must be the first one after them (an earlier resolve would yield
    // to whichever plane fired first and mask the ordering). A reordering that
    // lets the step plane yield first lands the session on step 0, not the
    // nominal.
    expect(armFailover("sonnet", "wall")).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(0); // pinned to step 0
    markStepFailed("sonnet", 0, "engine down", undefined, { nonQuota: true });
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(1); // forfeited, walks to 1
    clock += 10 * 60 * 1000 + 1; // wall + tombstone + first bench elapsed
    markStepFailed("sonnet", 0, "engine still down", undefined, { nonQuota: true }); // count=2, bench 30 min
    expect(armFailover("sonnet", "refused again")).toBe(true); // wall until +30 min
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(1); // re-pinned at step 1
    clock += 9 * 60 * 1000 + 30_000; // ≈+19.5 min: renewal (pin until ≈+29.5)
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(1);
    clock += 10 * 60 * 1000 + 1_000; // ≈+29.5 min: renewal (pin until ≈+39.5); step 0 still benched
    expect(resolveFailoverTargetForSession("sonnet", "sess-A").stepIndex).toBe(1);
    clock += 31 * 1000; // ≈+30 min: wall TTL elapsed → the nominal is probeable
    onNominalSuccess("sonnet"); // the verified NOMINAL recovery — stamped now
    clock += 3 * 60 * 1000 + 1_000; // nominal grace elapsed
    resetStepSuccess("sonnet", 0); // NOW step 0 serves too — record cleared, stamp fresh but instantly aged below
    clock += 3 * 60 * 1000 + 2_000; // step stamp (3 min) and nominal stamp (6 min) both past the grace
    const r = resolveFailoverTargetForSession("sonnet", "sess-A");
    expect(r.stepIndex).toBe(-1); // the nominal, never a cascade step
  });

  it("a recovered step THIS request skipped (#431) is not a yield target", () => {
    rebindPastBenchedStep0("sess-A");
    clock += 3 * 60 * 1000; // past the grace
    // Step 0 recovered, but THIS conversation's request already skipped it
    // (context overflow): yielding would re-resolve straight back to step 1
    // — pure churn. The pin holds.
    const r = resolveFailoverTargetForSession("sonnet", "sess-A", undefined, new Set([0]));
    expect(r.stepIndex).toBe(1);
  });

  // ── #1826 — a disarm-probe gap erases the evidence ──────────────────────────
  //
  // `onNominalSuccess` ends with `resetAllStepFailures` whenever no bucket wall
  // is live. Each time an auto-arm's TTL elapses there is a gap of a few seconds
  // (`DISARMED … → probing nominals`) in which exactly that holds: any nominal
  // success of the role — a SIBLING bucket's included — then wipes an ARMED
  // episode's records while its steps are still dead. Wiped to `{ count: 0 }`,
  // a record read as "never failed": `resetStepSuccess` returned on `count === 0`,
  // the step's next successes never wrote the #619 stamp, and the sessions
  // pinned deeper rode the PAYG tail until they went idle. Hub 20/12
  // 04:07:50→04:07:55Z: 8 pins held ~1 h 25 after step 2 served again — 697 PAYG
  // requests, 3 sessions (issue #1826).
  //
  // The scenario below rebuilds that shape. The pinned session's bucket is
  // glm-coding; the gap success is Terra's. `armFailover` voids the bucket's
  // nominal stamp, so after the re-arm only the STEP plane can bring the pin
  // back — which is why the hub saw `yielded — nominal recovered` at 05:30Z
  // (the real recovery) and never a `#619` line in between.
  const GAP_BUCKET = "glm-coding";

  /** The bench's re-probe horizon, in minutes (`earliestWalledReprobeAt`) —
   * the readers adjudicate servability by TTL at read time, so servability
   * alone cannot see the count (the #1631 lesson). */
  function reprobeHorizonMin(): number | undefined {
    const at = earliestWalledReprobeAt("sonnet");
    return at === undefined ? undefined : Math.round((at.getTime() - Date.now()) / 60_000);
  }

  /** The stderr lines written while `body` runs. */
  function captureStderr(body: () => void): string[] {
    const realWrite = process.stderr.write.bind(process.stderr);
    const writes: string[] = [];
    (process.stderr as unknown as { write: (c: unknown) => boolean }).write = (chunk: unknown) => {
      const s = String(chunk);
      writes.push(s);
      return realWrite(s);
    };
    try {
      body();
    } finally {
      (process.stderr as unknown as { write: typeof realWrite }).write = realWrite;
    }
    return writes;
  }

  /** The hub's 04:07Z minute: armed episode → a session pinned to the PAYG tail
   * (steps 0 and 1 died) → the arm TTL elapses (DISARMED, probing nominals) → a
   * SIBLING bucket's nominal success inside the gap (`resetAllStepFailures`) →
   * the re-arm 2 s later → step 0's re-probe fails again → step 1's FIRST
   * success since the gap reset. Leaves the pin on step 2 and the grace running. */
  function disarmGap(): void {
    expect(armFailover("sonnet", "walled", GAP_BUCKET)).toBe(true); // armed — 10-min TTL
    expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(0); // pinned to step 0
    markStepFailed("sonnet", 0, "step 0 walled"); // count 1, bench 10 min
    expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(1); // advances, re-pins at 1
    markStepFailed("sonnet", 1, "step 1 walled"); // count 1, bench 10 min
    expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2); // the PAYG tail
    expect(getSessionDwellPinForTests("sonnet", "sess-GAP")?.stepIndex).toBe(2);
    // The session keeps talking across the arm TTL — each resolve renews the
    // pin. An idle pin would lapse on its own, which is not the defect: the
    // riders were the fleet's busiest sessions.
    for (let i = 0; i < 3; i++) {
      clock += 3 * 60 * 1000;
      expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2);
    }
    clock += 7 * 60 * 1000 + 1_000; // +10 min: the arm TTL elapses → the gap opens
    onNominalSuccess("sonnet", "terra"); // a SIBLING bucket's success, inside the gap → resetAllStepFailures
    expect(armFailover("sonnet", "still refused", GAP_BUCKET)).toBe(true); // re-armed
    markStepFailed("sonnet", 0, "step 0 still walled"); // step 0's re-probe fails again
    clock += 2_000;
    resetStepSuccess("sonnet", 1); // step 1 serves again — its FIRST success since the gap reset
  }

  it("#1826: a mark erased inside a disarm gap still stamps the step's first success — the pin yields", () => {
    let back = { step: null, stepIndex: -99 } as ReturnType<typeof resolveFailoverTargetForSession>;
    const writes = captureStderr(() => {
      disarmGap();
      expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2); // inside the grace: held
      clock += 60_000;
      expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2);
      clock += 61_000; // the grace (2 min) has elapsed
      back = resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET);
    });
    // The wipe itself is unchanged — both steps were probeable again at once —
    // and the ladder crossed the gap: step 0's re-probe is its SECOND episode.
    expect(writes.some((w) => w.includes("step sonnet[0] (swift) walled — count=2 ttl=30min"))).toBe(true);
    expect(back.stepIndex).toBe(1); // RED before the fix: 2 — the stamp was never written
    expect(back.step?.target).toBe("ds@deepseek-v4-flash");
    expect(getSessionDwellPinForTests("sonnet", "sess-GAP")?.stepIndex).toBe(1); // re-pinned there
    const yields = writes.filter((w) => w.includes("DWELL sonnet") && w.includes("yielded — step 1 (Flash) recovered"));
    expect(yields.length).toBe(1); // the #619 line the hub never logged
  });

  it("#1826: two marks separated by a gap reset climb the ladder — they do not restart at 1", () => {
    captureStderr(() => {
      markStepFailed("sonnet", 0, "dead"); // count 1, bench 10 min
      clock += 10 * 60 * 1000 + 1; // the bench elapsed
      markStepFailed("sonnet", 0, "dead again"); // count 2, bench 30 min — a new episode
      clock += 30 * 60 * 1000 + 1;
      resetAllStepFailures("sonnet"); // the gap
    });
    expect(reprobeHorizonMin()).toBeUndefined(); // wiped = probeable, exactly as before the fix
    const writes = captureStderr(() => markStepFailed("sonnet", 0, "dead at the re-arm probe"));
    expect(writes.some((w) => w.includes("step sonnet[0] (swift) walled — count=3"))).toBe(true); // RED before: count=1
    expect(reprobeHorizonMin()).toBe(60); // the third rung, not the first
    // The step's OWN success clears everything — the kept count included.
    captureStderr(() => resetStepSuccess("sonnet", 0));
    captureStderr(() => markStepFailed("sonnet", 0, "dead after its own success"));
    expect(reprobeHorizonMin()).toBe(10); // back to the FIRST rung
  });

  it("#1826 (#625 holds): a step that NEVER failed still never stamps — across a gap reset too", () => {
    const writes = captureStderr(() => {
      expect(armFailover("sonnet", "wall")).toBe(true);
      // Pins at step 1 because THIS request skipped step 0 (#431) — step 0 never failed.
      expect(resolveFailoverTargetForSession("sonnet", "sess-N", undefined, new Set([0])).stepIndex).toBe(1);
      markStepFailed("sonnet", 2, "payg walled"); // another step's record, so the reset has something to erase
      resetAllStepFailures("sonnet"); // the gap
      // Review R-A3: the stamp must POST-DATE the pin, or `stamp <= pinnedAt`
      // alone would keep this test green with the #625 guard removed (mutant MP).
      clock += 60_000;
      resetStepSuccess("sonnet", 0); // step 0 serves — it never had a record, erased or not
    });
    expect(getSessionDwellPinForTests("sonnet", "sess-N")?.stepIndex).toBe(1);
    clock += 3 * 60 * 1000; // past the grace
    expect(resolveFailoverTargetForSession("sonnet", "sess-N").stepIndex).toBe(1); // held — nothing to yield to
    expect(writes.filter((w) => w.includes("yielded")).length).toBe(0);
  });

  it("#1826: kill switch CLAUDISH_FAILOVER_GAP_STAMP=0 restores the pre-fix behavior", () => {
    process.env.CLAUDISH_FAILOVER_GAP_STAMP = "0";
    try {
      const writes = captureStderr(() => {
        disarmGap();
        // Each resolve renews the pin — the session keeps talking, so only the
        // #619 branch (never an expired dwell) can move it.
        expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2); // inside the grace
        clock += 60_000;
        expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2);
        clock += 61_000; // the grace (2 min) has elapsed
        expect(resolveFailoverTargetForSession("sonnet", "sess-GAP", GAP_BUCKET).stepIndex).toBe(2); // still held — never yields
      });
      expect(writes.some((w) => w.includes("step sonnet[0] (swift) walled — count=1 ttl=10min"))).toBe(true); // the ladder restarted
      expect(writes.filter((w) => w.includes("yielded — step")).length).toBe(0);
    } finally {
      delete process.env.CLAUDISH_FAILOVER_GAP_STAMP;
    }
  });

  // ── #1826 review pins (ai-01, comment 7892793335; requested by the merger's CR 7893258722) ──
  // Each one fails under its own mutant on the head it was proposed against.

  // R-A1 — kills MI. The erased record is left whole by a second reset.
  it("#1826 (review): two resets with NO mark and NO success between keep the count", () => {
    captureStderr(() => {
      markStepFailed("sonnet", 0, "dead"); // count 1
      clock += 10 * 60 * 1000 + 1;
      markStepFailed("sonnet", 0, "dead again"); // count 2
      resetAllStepFailures("sonnet"); // erasedCount 2
      clock += 5 * 60 * 1000;
      resetAllStepFailures("sonnet"); // left whole
    });
    expect(reprobeHorizonMin()).toBeUndefined(); // still non-binding
    const writes = captureStderr(() => markStepFailed("sonnet", 0, "re-probe after two resets"));
    expect(writes.filter((w) => w.includes("step sonnet[0] (swift) walled")).length).toBe(1);
    expect(writes.some((w) => w.includes("step sonnet[0] (swift) walled — count=3"))).toBe(true);
  });

  // R-A2 — kills MN. The SECOND step-0 line is the one that speaks.
  it("#1826 (review): with the switch OFF the ladder restarts at the re-arm probe", () => {
    process.env.CLAUDISH_FAILOVER_GAP_STAMP = "0";
    try {
      const writes = captureStderr(() => {
        disarmGap();
      });
      const step0 = writes.filter((w) => w.includes("step sonnet[0] (swift) walled"));
      expect(step0.length).toBe(2);
      expect(step0[1]).toContain("count=1 ttl=10min (step 0 still walled)");
    } finally {
      delete process.env.CLAUDISH_FAILOVER_GAP_STAMP;
    }
  });

  // #1836 — review note 6: the reset says so, once, with the role and the count.
  it("#1836: a reset that erases records logs ONE [Failover] line (role + count); a reset with nothing to erase logs none", () => {
    const none = captureStderr(() => resetAllStepFailures("sonnet")); // no record at all
    expect(none.filter((w) => w.includes("[Failover] reset")).length).toBe(0);
    captureStderr(() => {
      markStepFailed("sonnet", 0, "dead"); // count 1 → erased
      markStepFailed("sonnet", 1, "dead"); // count 1 → erased
    });
    const writes = captureStderr(() => resetAllStepFailures("sonnet"));
    const lines = writes.filter((w) => w.includes("[Failover] reset"));
    expect(lines.length).toBe(1); // exactly one, for TWO erased records
    expect(lines[0]).toContain("reset sonnet: erased 2 step records");
    // Nothing left to erase (both records are already `gapErased`, left
    // whole) → no line.
    const again = captureStderr(() => resetAllStepFailures("sonnet"));
    expect(again.filter((w) => w.includes("[Failover] reset")).length).toBe(0);
  });

  // #1836 (ai-01 first-reader review 7902601956, proposed): the count is
  // RECORDS erased — not episodes, and a walk-mark record is kept and never
  // counted; the switch-off wipe leaves no marker and says nothing; ONE record
  // is singular.
  it("#1836 (review): erased counts records, not episodes nor walk-marks; switch off says nothing; one record is singular", () => {
    captureStderr(() => {
      markStepFailed("sonnet", 0, "dead"); // count 1
      clock += 10 * 60 * 1000 + 1;
      markStepFailed("sonnet", 0, "dead again"); // count 2 — a second EPISODE, still ONE record
      markStepFailed("sonnet", 1, "dead"); // count 1 — a second record
      markStepFailed("sonnet", 2, "plan wall", undefined, { walkMark: true }); // kept, never counted
    });
    const writes = captureStderr(() => resetAllStepFailures("sonnet"));
    const lines = writes.filter((w) => w.includes("[Failover] reset"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain(
      "[Failover] reset sonnet: erased 2 step records — gapErased marker left (count kept)"
    );
    // ONE record erased → the singular.
    const one = captureStderr(() => {
      markStepFailed("sonnet", 1, "dead");
      resetAllStepFailures("sonnet");
    });
    expect(one.filter((w) => w.includes("[Failover] reset")).map((w) => w.trim())).toEqual([
      "[claudish] [Failover] reset sonnet: erased 1 step record — gapErased marker left (count kept)",
    ]);
    // Switch OFF: no marker is left, so nothing is said.
    process.env.CLAUDISH_FAILOVER_GAP_STAMP = "0";
    try {
      const off = captureStderr(() => {
        markStepFailed("sonnet", 1, "dead");
        resetAllStepFailures("sonnet");
      });
      expect(off.filter((w) => w.includes("[Failover] reset")).length).toBe(0);
    } finally {
      delete process.env.CLAUDISH_FAILOVER_GAP_STAMP;
    }
  });
});

// #91 — damp the nominal/substitute flap: grace before arming, and a short
// retry-after means burst, not wall. One transient 429 must cost a few seconds
// of patience, never a 10-minute model exile plus two cold prompt caches.
describe("#91 — grace before arming + retry-after burst discrimination", () => {
  // Anthropic weekly-cap wording: passes isQuotaExhaustion via the
  // "exceed your account" branch — the exact false-positive #91 point 2 targets.
  const WALL_BODY = JSON.stringify({
    error: { message: "This request would exceed your account's rate limit. Please try again later." },
  });

  const AUTO_ON = {
    ...OPUS_TO_QWEN,
    CLAUDISH_FAILOVER_AUTO: "1",
  } as NodeJS.ProcessEnv;

  // #1308 — local to this block: the older helper lives in another describe.
  const captureStderr = (fn: () => void): string[] => {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      fn();
    } finally {
      (process.stderr as any).write = realWrite;
    }
    return lines;
  };

  it("a single isolated qualifying refusal does not arm the role (ARM_AFTER=2 default)", () => {
    initFailover({ ...AUTO_ON });
    const v = onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
    expect(v.outcome).toBe("grace");
    if (v.outcome === "grace") expect(v.count).toBe(1);
    expect(isFailoverActive("opus")).toBe(false);
  });

  it("the second CONSECUTIVE qualifying refusal arms the role", () => {
    initFailover({ ...AUTO_ON });
    onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
    const v2 = onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
    expect(v2.outcome).toBe("armed");
    expect(isFailoverActive("opus")).toBe(true);
  });

  it("a nominal success voids the refusal run (fresh episode)", () => {
    initFailover({ ...AUTO_ON });
    onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
    onNominalSuccess("opus");
    const v2 = onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
    expect(v2.outcome).toBe("grace");
    expect(isFailoverActive("opus")).toBe(false);
  });

  // #1308 — the threshold path used to be silent, so the log read "1/2" forever
  // while every SECOND refusal actually met the threshold and had its arm
  // refused by configuration. Measured 2026-11-30 on po-2027: 10 refusals off a
  // `[Z.AI] HTTP 429` wall, `[Failover] ARM-GRACE … ( *) — qualifying refusal
  // 1/2` on every one of them, and a fleet lane concluded the counter was
  // broken. The refusal must now name the precondition that stopped it.
  it("a threshold met but unarmed says WHY (auto-arm off) — #1308", () => {
    initFailover({ ...OPUS_TO_QWEN }); // rule present, CLAUDISH_FAILOVER_AUTO absent
    const lines = captureStderr(() => {
      onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
      const v2 = onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
      expect(v2.outcome).toBe("grace");
    });
    const refused = lines.filter((l) => l.includes("ARM-REFUSED"));
    expect(refused.length).toBe(1);
    expect(refused[0]).toContain("threshold met (2/2)");
    expect(refused[0]).toContain("auto-arm is off");
    expect(isFailoverActive("opus")).toBe(false);
  });

  it("a threshold met but unarmed says WHY (no rule for the role) — #1308", () => {
    initFailover({ CLAUDISH_FAILOVER_AUTO: "1" }); // auto-arm on, no rule for any role
    const lines = captureStderr(() => {
      onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
      onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
    });
    const refused = lines.filter((l) => l.includes("ARM-REFUSED"));
    expect(refused.length).toBe(1);
    expect(refused[0]).toContain("no failover rule for role 'opus'");
    expect(refused[0]).toContain("CLAUDISH_FAILOVER_OPUS");
  });

  it("an ARMED transition logs no ARM-REFUSED line — #1308", () => {
    initFailover({ ...AUTO_ON });
    const lines = captureStderr(() => {
      onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
      const v2 = onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
      expect(v2.outcome).toBe("armed");
    });
    expect(lines.filter((l) => l.includes("ARM-REFUSED")).length).toBe(0);
  });

  it("ARM_AFTER=1 restores the pre-#91 arm-on-first-refusal", () => {
    initFailover({ ...AUTO_ON, CLAUDISH_FAILOVER_ARM_AFTER: "1" });
    const v = onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
    expect(v.outcome).toBe("armed");
    expect(isFailoverActive("opus")).toBe(true);
  });

  it("a 429 carrying a short retry-after never arms, however often it repeats", () => {
    initFailover({ ...AUTO_ON, CLAUDISH_FAILOVER_ARM_AFTER: "1" });
    for (let i = 0; i < 3; i++) {
      const v = onNominalRefusal("opus", "HTTP 429 from claude-opus-5", "30", WALL_BODY);
      expect(v.outcome).toBe("burst");
    }
    expect(isFailoverActive("opus")).toBe(false);
  });

  it("a retry-after ABOVE the ceiling is a wall signal, not a burst", () => {
    initFailover({ ...AUTO_ON, CLAUDISH_FAILOVER_ARM_AFTER: "1" });
    const v = onNominalRefusal("opus", "HTTP 429 from claude-opus-5", "3600", WALL_BODY);
    expect(v.outcome).toBe("armed");
  });

  it("burstRetryAfterMs — header seconds, body-named delays, walls stay walls", () => {
    initFailover({ ...AUTO_ON });
    // Header forms.
    expect(burstRetryAfterMs("30", WALL_BODY)).toBe(30_000);
    expect(burstRetryAfterMs("0", WALL_BODY)).toBe(0);
    expect(burstRetryAfterMs("119.5", WALL_BODY)).toBe(119_500);
    expect(burstRetryAfterMs("120", WALL_BODY)).toBe(null); // at ceiling = wall
    expect(burstRetryAfterMs("3600", WALL_BODY)).toBe(null);
    expect(burstRetryAfterMs(null, WALL_BODY)).toBe(null); // no signal → body predicate
    // Body-named RELATIVE delays.
    expect(burstRetryAfterMs(null, "Rate limited. Please retry in 45 seconds.")).toBe(45_000);
    expect(burstRetryAfterMs(null, "try again in 1 minute")).toBe(60_000);
    expect(burstRetryAfterMs(null, "Resets in 2 days 13 hr")).toBe(null); // > ceiling: wall
    // ABSOLUTE resets are walls by design — parseResetAtFromBody owns them.
    expect(burstRetryAfterMs(null, "The quota will reset at 08-25 22:28:00 UTC")).toBe(null);
    expect(burstRetryAfterMs(null, "Usage limit reached for 5 hour. Your limit will reset at 2026-09-11 20:04:03")).toBe(null);
  });

  it("ARM_GRACE_MS is parsed from env and reset by the test seam", () => {
    initFailover({ ...AUTO_ON, CLAUDISH_FAILOVER_ARM_GRACE_MS: "2500" });
    expect(getArmGraceMs()).toBe(2500);
    resetFailoverForTests();
    expect(getArmGraceMs()).toBe(0);
    initFailover({ ...AUTO_ON, CLAUDISH_FAILOVER_ARM_GRACE_MS: "bogus" });
    expect(getArmGraceMs()).toBe(0); // invalid falls back, never NaN
  });

  it("an already-armed role reports armed (concurrent-request race preserved)", () => {
    initFailover({ ...AUTO_ON, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    const v = onNominalRefusal("opus", "HTTP 429 from claude-opus-5", null, WALL_BODY);
    expect(v.outcome).toBe("armed");
  });
});

// ── #275: per-model maxing, provider-scoped contagion ───────────────────────────
// The wall is a property of the provider BUCKET (the meter), never of the role: a
// refusal walls bucket(M); only requests whose own nominal sits in a walled bucket
// divert. Incident replay (hub, 2026-09-28): gpt-6-sol (bucket cx, OpenAI Pro)
// walled, the role-keyed arm exiled EVERY sonnet request — including those served
// by a healthy z.ai nominal — and the fleet walked Mistral(402)→Kimi(403)→PAYG.

const SONNET_CASCADE = {
  CLAUDISH_FAILOVER_SONNET: "mistral@zai-glm-5-3>kc@k3>ds@deepseek-flash",
  CLAUDISH_FAILOVER_SONNET_LABEL: "Mistral GLM>Kimi K3>DeepSeek PAYG",
  CLAUDISH_FAILOVER_SONNET_DIRECTION: "degraded>lateral>degraded",
} as NodeJS.ProcessEnv;

const OPUS_FABLE_CASCADES = {
  CLAUDISH_FAILOVER_OPUS: "gc@glm-5.3>kc@k3",
  CLAUDISH_FAILOVER_OPUS_LABEL: "GLM Coding>Kimi K3",
  CLAUDISH_FAILOVER_FABLE: "cx@gpt-6-sol>ds@deepseek-flash",
  CLAUDISH_FAILOVER_FABLE_LABEL: "GPT-6 Sol>DeepSeek PAYG",
} as NodeJS.ProcessEnv;

const S275_AUTO = { CLAUDISH_FAILOVER_AUTO: "1" } as NodeJS.ProcessEnv;
const S275_WALL_BODY = JSON.stringify({
  error: { type: "usage_limit_reached", message: "You've reached your weekly usage limit." },
});

describe("#275 — per-bucket walls, provider-scoped contagion", () => {
  let clock = 1_000_000;
  const realNow = Date.now;
  beforeEach(() => {
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });
  it("providerBucketOf (last resort, route() empty): canonical provider, per-model native, vendor prefix for unknown slash forms", () => {
    expect(providerBucketOf("gc@glm-5.3")).toBe("glm-coding");
    expect(providerBucketOf("qwen-token-plan@deepseek-v4.1-flash")).toBe("qwen-token-plan");
    expect(providerBucketOf("openrouter/qwen/qwen3-coder")).toBe("openrouter");
    expect(providerBucketOf("claude-sonnet-4-6")).toBe(`${NATIVE_BUCKET}/claude-sonnet-4-6`);
    expect(providerBucketOf("some-unknown-vendor/model-x")).toBe("some-unknown-vendor");
  });

  it("a wall on bucket cx does not divert a request whose nominal is gc (the incident)", () => {
    initFailover({ ...S275_AUTO, ...SONNET_CASCADE });
    // Sol (cx, OpenAI Pro) walls through a sonnet-role request:
    expect(onNominalRefusal("sonnet", "HTTP 429 from gpt-6-sol", null, S275_WALL_BODY, "cx").outcome).toBe("grace");
    expect(onNominalRefusal("sonnet", "HTTP 429 from gpt-6-sol", null, S275_WALL_BODY, "cx").outcome).toBe("armed");
    // The z.ai-nominal request of the SAME role is NOT diverted:
    const healthy = resolveFailoverTargetForSession("sonnet", "sess-zai", "gc");
    expect(healthy.step).toBeNull();
    expect(healthy.stepIndex).toBe(-1);
    // The cx-nominal request diverts to marche 1 (never the nominal — #274 ruling):
    const walled = resolveFailoverTargetForSession("sonnet", "sess-sol", "cx");
    expect(walled.stepIndex).toBe(0);
    expect(walled.step?.target).toBe("mistral@zai-glm-5-3");
  });

  it("provider contagion: one cx wall diverts both roles whose nominal sits in cx", () => {
    initFailover({ ...S275_AUTO, ...OPUS_FABLE_CASCADES });
    expect(armFailover("fable", "HTTP 429 from cx@gpt-6-sol", "cx")).toBe(true);
    // fable's own cx-nominal requests divert:
    expect(resolveFailoverTargetForSession("fable", "s-f", "cx").stepIndex).toBe(0);
    // an opus-role request whose nominal is ALSO cx (routing mapped it there) diverts
    // to OPUS's own cascade — the wall is the provider's, the cascade is the role's:
    const viaOpus = resolveFailoverTargetForSession("opus", "s-o", "cx");
    expect(viaOpus.stepIndex).toBe(0);
    expect(viaOpus.step?.target).toBe("gc@glm-5.3");
    // and a gc-nominal opus request is untouched:
    expect(resolveFailoverTargetForSession("opus", "s-o2", "gc").step).toBeNull();
  });

  it("a native wall never diverts glm-coding-nominal requests — the live 28/09 specimen", () => {
    initFailover({ ...S275_AUTO, ...SONNET_CASCADE });
    const nativeSonnet = nativeBucketFor("claude-sonnet-4-6");
    expect(armFailover("sonnet", "HTTP 429 from claude-sonnet-4-6", nativeSonnet)).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", "s1", "glm-coding").step).toBeNull();
    expect(resolveFailoverTargetForSession("sonnet", "s2", nativeSonnet).stepIndex).toBe(0);
  });

  it("config-arm (CLAUDISH_FAILOVER_ACTIVE) diverts every bucket of the role", () => {
    initFailover({ ...SONNET_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "sonnet" });
    expect(resolveFailoverTargetForSession("sonnet", "s1", "gc").stepIndex).toBe(0);
    expect(resolveFailoverTargetForSession("sonnet", "s2", NATIVE_BUCKET).stepIndex).toBe(0);
  });

  it("ARM_AFTER grace runs are per bucket: gc refusals do not count toward a cx wall", () => {
    initFailover({ ...S275_AUTO, ...SONNET_CASCADE });
    expect(onNominalRefusal("sonnet", "HTTP 429 A", null, S275_WALL_BODY, "cx").outcome).toBe("grace");
    expect(onNominalRefusal("sonnet", "HTTP 429 B", null, S275_WALL_BODY, "gc").outcome).toBe("grace");
    // First refusal of cx — the gc refusal did not advance its counter:
    expect(onNominalRefusal("sonnet", "HTTP 429 C", null, S275_WALL_BODY, "cx").outcome).toBe("armed");
  });

  it("a nominal success from a healthy bucket does NOT clear step backoff while a sibling wall holds", () => {
    initFailover({ ...S275_AUTO, ...SONNET_CASCADE });
    armFailover("sonnet", "weekly wall", NATIVE_BUCKET);
    // diverted native request watches step 0 wall (Mistral 402):
    markStepFailed("sonnet", 0, "HTTP 402 forfait");
    // a gc-nominal request succeeds — the wall on anthropic-native still holds:
    onNominalSuccess("sonnet", "gc");
    const stillWalled = resolveFailoverTargetForSession("sonnet", "s-native", NATIVE_BUCKET);
    // step 0 stays backoff'd — the next diverted request advances, it does not
    // re-pay a doomed Mistral probe (the probe-storm guard):
    expect(stillWalled.stepIndex).toBe(1);
    // and once no wall remains anywhere, the steps reset (fresh episode):
    clock += 11 * 60 * 1000;
    isFailoverActive("sonnet"); // expire the wall
    onNominalSuccess("sonnet", "gc");
    const fresh = resolveFailoverTargetForSession("sonnet", "s-native2", NATIVE_BUCKET);
    expect(fresh.step).toBeNull();
  });

  it("recovery is per (role, bucket): the gc sessions learn nothing of a cx recovery", () => {
    initFailover({ ...S275_AUTO, ...SONNET_CASCADE });
    armFailover("sonnet", "weekly wall", "cx");
    // cx session diverted and notified:
    expect(consumeStreamNotice("sonnet", "s-cx", "cx")).toContain("Mistral GLM");
    clock += 11 * 60 * 1000;
    isFailoverActive("sonnet", "cx"); // expire the wall
    onNominalSuccess("sonnet", "cx");
    expect(isRecovering("sonnet")).toBe(true);
    // the recovery stream notice fires for the cx session, NOT for a gc session:
    expect(consumeStreamNotice("sonnet", "s-cx", "cx")).toContain("back on the nominal");
    expect(consumeStreamNotice("sonnet", "s-gc", "gc")).toBeNull();
    // condensation notice scoped to (role, bucket) too:
    expect(buildFailoverNotice("sonnet", "gc")).toBeNull();
    expect(buildFailoverNotice("sonnet", "cx")).toContain("back on the nominal");
  });

  it("TTL expiry and re-arm escalation are per bucket", () => {
    initFailover({ ...S275_AUTO, ...SONNET_CASCADE });
    armFailover("sonnet", "wall", "cx");
    clock += 5 * 60 * 1000;
    armFailover("sonnet", "wall", "gc"); // armed 5 min later — its TTL outlives cx's
    clock += 6 * 60 * 1000; // t+11: cx (10-min TTL) expired, gc (armed t+5) still holds
    // expiring cx does not expire gc:
    expect(isFailoverActive("sonnet", "cx")).toBe(false);
    expect(isFailoverActive("sonnet", "gc")).toBe(true);
    // re-arming cx escalates ONLY cx (ARM_AFTER=2: two fresh refusals after expiry):
    onNominalRefusal("sonnet", "still walled", null, S275_WALL_BODY, "cx");
    const v = onNominalRefusal("sonnet", "still walled", null, S275_WALL_BODY, "cx");
    expect(v.outcome).toBe("armed");
    clock += 21 * 60 * 1000;
    expect(isFailoverActive("sonnet", "gc")).toBe(false); // its 10-min TTL elapsed
  });
});

// ── #275 request-side half: classifyNominalBucket (PR #277 review) ─────────────
// The wall tests above inject bucket strings by hand; these pin what PRODUCTION
// derives per request, under a hub-like env (no Anthropic credential, the
// subscription meters credentialed) — the exact profile where the v1
// implementation mis-bucketed every bare claude-* as `openrouter` and created a
// NEW cross-role native contagion.
describe("#275 — classifyNominalBucket (request-side bucket derivation)", () => {
  const noOverride = (_model: string) => false;
  // Hub profile: OpenRouter + the two subscription meters credentialed, NO
  // Anthropic key (native passthrough bills the CLIENT's credential).
  const HUB_LIKE = {
    OPENROUTER_API_KEY: "or-test",
    GLM_CODING_API_KEY: "gc-test",
    OPENAI_CODEX_API_KEY: "cx-test",
  };
  const ENV_KEYS = [...Object.keys(HUB_LIKE), "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    Object.assign(process.env, HUB_LIKE);
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    saved = {};
  });

  it("bare claude-* never buckets openrouter: per-model native buckets, so two native models never share a wall", () => {
    const sonnet = classifyNominalBucket("claude-sonnet-4-6", noOverride);
    const opus = classifyNominalBucket("claude-opus-5-5", noOverride);
    expect(sonnet).toEqual({ bucket: `${NATIVE_BUCKET}/claude-sonnet-4-6` });
    expect(opus).toEqual({ bucket: `${NATIVE_BUCKET}/claude-opus-5-5` });
    // the blocker this pins: without the 2c-native guard, route() under this
    // exact env answers `openrouter` for every bare claude-* (credential
    // filtering drops native-anthropic), walling ALL native roles together.
    expect((sonnet as { bucket: string }).bucket).not.toBe("openrouter");
    expect((sonnet as { bucket: string }).bucket).not.toBe(
      (opus as { bucket: string }).bucket
    );
    // with an Anthropic key present the guard holds identically — route() is
    // never consulted for the native lane, whatever the credentials:
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    expect(classifyNominalBucket("claude-fable-5-1", noOverride)).toEqual({
      bucket: `${NATIVE_BUCKET}/claude-fable-5-1`,
    });
  });

  it("a user routing override beats the native heuristic (mirrors 2c / #3401): the chain decides", () => {
    const decision = classifyNominalBucket("claude-sonnet-4-6", (m) => m === "claude-sonnet-4-6");
    expect(decision).toEqual({ routeModel: "claude-sonnet-4-6" });
  });

  it("one meter, one bucket, whatever the spelling: gc@ ≡ bare glm-*, cx@ ≡ bare gpt-6-*", () => {
    // Explicit spellings canonicalize through parseModelSpec:
    expect(classifyNominalBucket("gc@glm-5.3", noOverride)).toEqual({ bucket: "glm-coding" });
    expect(classifyNominalBucket("cx@gpt-6-sol", noOverride)).toEqual({ bucket: "openai-codex" });
    expect(classifyNominalBucket("or@deepseek/deepseek-r1", noOverride)).toEqual({
      bucket: "openrouter",
    });
    // Bare spellings hand the decision to route(); under the hub-like env its
    // primary is the SAME canonical provider — the two spellings of one meter
    // converge on one bucket:
    expect(classifyNominalBucket("glm-5.3", noOverride)).toEqual({ routeModel: "glm-5.3" });
    const bareGlm = route("glm-5.3", DEFAULT_ROUTING_RULES);
    expect(bareGlm.kind).toBe("ok");
    expect((bareGlm as { primary: { provider: string } }).primary.provider).toBe("glm-coding");
    expect(classifyNominalBucket("gpt-6-astra", noOverride)).toEqual({ routeModel: "gpt-6-astra" });
    const bareAstra = route("gpt-6-astra", DEFAULT_ROUTING_RULES);
    expect(bareAstra.kind).toBe("ok");
    expect((bareAstra as { primary: { provider: string } }).primary.provider).toBe("openai-codex");
  });

  it("bare non-claude names hand the decision to the routing chain (routeModel)", () => {
    expect(classifyNominalBucket("deepseek-v4.1-flash", noOverride)).toEqual({
      routeModel: "deepseek-v4.1-flash",
    });
    expect(classifyNominalBucket("qwen/qwen3-coder", noOverride)).toEqual({
      routeModel: "qwen3-coder", // the vendor prefix is stripped by parseModelSpec
    });
  });
});

// ── #274 — role-as-failover-step ───────────────────────────────────────────────
// A cascade step of the form `role:sonnet` delegates to another ROLE. Resolution:
// the target's nominal when healthy, else the target's own resolved cascade step
// (shared walk state). The delegation graph is proven acyclic at load; the dwell
// pin pins the concrete resolved step, never the role reference.

describe("#274 — role-as-failover-step (parsing + acyclicity)", () => {
  it("parses a `role:<r>` step into a delegation (roleRef set, target = placeholder until resolution)", () => {
    initFailover({ CLAUDISH_FAILOVER_OPUS: "role:sonnet" } as NodeJS.ProcessEnv);
    const step = getFailoverRule("opus")!.steps[0];
    expect(step.roleRef).toBe("sonnet");
    expect(step.target).toBe("sonnet"); // placeholder — replaced at resolution
    expect(step.label).toBe("role:sonnet"); // label defaults to the raw step string
  });

  it("is case-insensitive and space-tolerant on the role: prefix", () => {
    initFailover({ CLAUDISH_FAILOVER_OPUS: " ROLE : Sonnet " } as NodeJS.ProcessEnv);
    expect(getFailoverRule("opus")!.steps[0].roleRef).toBe("sonnet");
  });

  it("a model target is never misparsed as a delegation (colon inside a model name)", () => {
    initFailover({ CLAUDISH_FAILOVER_OPUS: "ollama@llama3.2:3b" } as NodeJS.ProcessEnv);
    const step = getFailoverRule("opus")!.steps[0];
    expect(step.roleRef).toBeUndefined();
    expect(step.target).toBe("ollama@llama3.2:3b");
  });

  it("an unknown role name is treated as a model target (never a silent delegation)", () => {
    initFailover({ CLAUDISH_FAILOVER_OPUS: "role:banana" } as NodeJS.ProcessEnv);
    const step = getFailoverRule("opus")!.steps[0];
    expect(step.roleRef).toBeUndefined();
    expect(step.target).toBe("role:banana");
  });

  it("refuses a self-delegation cycle at load", () => {
    initFailover({ CLAUDISH_FAILOVER_OPUS: "role:opus" } as NodeJS.ProcessEnv);
    expect(getFailoverRule("opus")).toBeUndefined();
  });

  it("refuses a two-role cycle (opus→fable→opus), keeping the acyclic role", () => {
    initFailover({
      CLAUDISH_FAILOVER_OPUS: "role:fable",
      CLAUDISH_FAILOVER_FABLE: "role:opus",
      CLAUDISH_FAILOVER_SONNET: "deepseek@deepseek-payg",
    } as NodeJS.ProcessEnv);
    expect(getFailoverRule("opus")).toBeUndefined();
    expect(getFailoverRule("fable")).toBeUndefined();
    expect(getFailoverRule("sonnet")).toBeDefined(); // model-only chain is untouched
  });

  it("accepts a terminating delegation chain (haiku→sonnet, sonnet model-only)", () => {
    initFailover({
      CLAUDISH_FAILOVER_HAIKU: "kc@kimi-for-coding>role:sonnet",
      CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash",
    } as NodeJS.ProcessEnv);
    expect(getFailoverRule("haiku")!.steps[1].roleRef).toBe("sonnet");
    expect(getFailoverRule("sonnet")!.steps[0].target).toBe("ds@deepseek-flash");
  });
});

describe("#274 — role-step resolution", () => {
  const env274 = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    ({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet",
      CLAUDISH_FAILOVER_OPUS_LABEL: "Rôle Sonnet",
      CLAUDISH_FAILOVER_SONNET: "mistral@glm-5.3>ds@deepseek-flash",
      CLAUDISH_FAILOVER_SONNET_LABEL: "Mistral GLM>DeepSeek Flash",
      ...extra,
    } as NodeJS.ProcessEnv);

  it("resolves to the target role's NOMINAL when that bucket is healthy", () => {
    initFailover(env274({ CLAUDISH_FAILOVER_ACTIVE: "opus" }));
    setRoleNominalResolver((r) => (r === "sonnet" ? "gc@glm-5.3" : undefined));
    const { step, stepIndex } = resolveFailoverTarget("opus");
    expect(stepIndex).toBe(0);
    expect(step!.roleRef).toBe("sonnet");
    expect(step!.target).toBe("gc@glm-5.3"); // concrete, not the role keyword
  });

  it("joins the target's own resolved cascade step when its nominal bucket is walled", () => {
    initFailover(env274({ CLAUDISH_FAILOVER_ACTIVE: "opus", CLAUDISH_FAILOVER_AUTO: "1" }));
    setRoleNominalResolver((r) => (r === "sonnet" ? "gc@glm-5.3" : undefined));
    // Wall the sonnet nominal's bucket (gc@ → glm-coding): the delegation must
    // join sonnet's own cascade, not serve the walled nominal.
    armFailover("sonnet", "test wall", "glm-coding");
    const { step, stepIndex } = resolveFailoverTarget("opus");
    expect(stepIndex).toBe(0);
    expect(step!.target).toBe("mistral@glm-5.3"); // sonnet's cascade step 0
  });

  it("advances to the target's next cascade step when its step 0 is TTL-failed (shared walk state)", () => {
    initFailover(env274({ CLAUDISH_FAILOVER_ACTIVE: "opus", CLAUDISH_FAILOVER_AUTO: "1" }));
    setRoleNominalResolver((r) => (r === "sonnet" ? "gc@glm-5.3" : undefined));
    armFailover("sonnet", "test wall", "glm-coding");
    markStepFailed("sonnet", 0, "mistral walled");
    const { step } = resolveFailoverTarget("opus");
    expect(step!.target).toBe("ds@deepseek-flash"); // sonnet step 1
  });

  it("a delegation that cannot serve is skipped (no nominal resolver, no target cascade)", () => {
    initFailover({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet>ds@deepseek-payg",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    } as NodeJS.ProcessEnv);
    // No setRoleNominalResolver and no CLAUDISH_FAILOVER_SONNET: the role-step
    // cannot resolve concrete — the cascade falls through to the next step.
    const { step, stepIndex } = resolveFailoverTarget("opus");
    expect(stepIndex).toBe(1);
    expect(step!.target).toBe("ds@deepseek-payg");
  });

  it("a fully-delegated cascade with no servable delegate yields no substitution (never a placeholder)", () => {
    initFailover({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
    } as NodeJS.ProcessEnv);
    const { step, stepIndex } = resolveFailoverTarget("opus");
    expect(step).toBeNull();
    expect(stepIndex).toBe(-1);
  });

  it("resolveConcreteTarget returns the model target as-is for a model step", () => {
    initFailover({ ...OPUS_CASCADE });
    const step = getFailoverRule("opus")!.steps[1];
    expect(resolveConcreteTarget("opus", step)).toBe("gc@glm-5.2");
  });

  // The hub shape: modelMap.sonnet is the BARE `glm-5.3`, which classifies to
  // no bucket on its own (route() decides it — `glm-coding`). Before the
  // injected bucket resolver, the delegation served that nominal even with its
  // bucket walled (hub 08/10→20/10: 15 of 31 `Sonnet role` walls landed while
  // glm-coding was already armed).
  describe("bare routing-chain nominal (hub shape)", () => {
    afterEach(() => setRoleNominalBucketResolver(null));

    it("joins the target's cascade when the resolver-named bucket is walled", () => {
      initFailover(env274({ CLAUDISH_FAILOVER_ACTIVE: "opus", CLAUDISH_FAILOVER_AUTO: "1" }));
      setRoleNominalResolver((r) => (r === "sonnet" ? "glm-5.3" : undefined));
      setRoleNominalBucketResolver((m) => (m === "glm-5.3" ? "glm-coding" : undefined));
      armFailover("sonnet", "test wall", "glm-coding");
      const { step, stepIndex } = resolveFailoverTarget("opus");
      expect(stepIndex).toBe(0);
      expect(step!.target).toBe("mistral@glm-5.3"); // sonnet's cascade step 0, never the walled glm-5.3
      const d = resolveDelegationOwner("opus", step!);
      expect(d!.owner).toEqual({ role: "sonnet", nominal: false, stepIndex: 0 });
    });

    it("serves the nominal while the resolver-named bucket is healthy", () => {
      // CLAUDISH_FAILOVER_AUTO is what lets `armFailover` wall (a no-op without
      // it). Until the review of #2033 this fixture armed the sibling wall
      // WITHOUT it: nothing was walled, and the test passed on an unarmed module
      // — a delegation diverted by ANY wall (the pre-#275 contagion) survived it.
      initFailover(env274({ CLAUDISH_FAILOVER_ACTIVE: "opus", CLAUDISH_FAILOVER_AUTO: "1" }));
      setRoleNominalResolver((r) => (r === "sonnet" ? "glm-5.3" : undefined));
      setRoleNominalBucketResolver((m) => (m === "glm-5.3" ? "glm-coding" : undefined));
      expect(armFailover("sonnet", "a sibling bucket's wall", "minimax-coding")).toBe(true);
      // Control: the sibling wall is live, the nominal's own bucket is not.
      expect(isBucketWalled("minimax-coding")).toBe(true);
      expect(isBucketWalled("glm-coding")).toBe(false);
      const { step } = resolveFailoverTarget("opus");
      expect(step!.target).toBe("glm-5.3");
      // Mutation (failover.ts resolveRoleStep — `walledNow` prefixed with
      // `isFailoverActive(targetRole)`, any wall diverts): this assert goes red,
      // target "mistral@glm-5.3". Unarmed, the same mutation left the test green.
    });

    it("without a bucket resolver the bare nominal is served (no bucket to test)", () => {
      initFailover(env274({ CLAUDISH_FAILOVER_ACTIVE: "opus", CLAUDISH_FAILOVER_AUTO: "1" }));
      setRoleNominalResolver((r) => (r === "sonnet" ? "glm-5.3" : undefined));
      armFailover("sonnet", "test wall", "glm-coding");
      const { step } = resolveFailoverTarget("opus");
      expect(step!.target).toBe("glm-5.3");
    });

    // #554 point 3: the full reset must drop an injected bucket resolver. A
    // stale one names `glm-coding` here, so the delegation would join sonnet's
    // cascade instead of serving the bare nominal (the case just above).
    it("resetFailoverForTests() drops an injected bucket resolver", () => {
      setRoleNominalBucketResolver((m) => (m === "glm-5.3" ? "glm-coding" : undefined));
      resetFailoverForTests();
      initFailover(env274({ CLAUDISH_FAILOVER_ACTIVE: "opus", CLAUDISH_FAILOVER_AUTO: "1" }));
      setRoleNominalResolver((r) => (r === "sonnet" ? "glm-5.3" : undefined));
      armFailover("sonnet", "test wall", "glm-coding");
      const { step } = resolveFailoverTarget("opus");
      expect(step!.target).toBe("glm-5.3");
    });
  });
});

// ── #331 — a role: step's TTL binds only its walled CONCRETE ───────────────────
// Measured freeze (hub po-2025, 2026-10-04): `haiku[1]` = `role:sonnet` walled
// 408 times, TTL escalated to the 24 h cap, while sonnet's own resolution had
// long advanced — the delegating step's backoff measured ONE concrete the
// delegation happened to resolve to, and `resolveSkippingFailed` tested it
// BEFORE ever re-resolving the delegation. The fix (decision of record, issue
// #331): markStepFailed records the concrete (`StepFailure.concrete`) and the
// TTL of a `role:` step binds only while the delegation keeps resolving to
// that same concrete — at the walk, at the dwell pin's servable test, and at
// the last-step fallback. Intra-request advancement is unchanged: within one
// request the resolution cannot move.
describe("#331 — a role: step's TTL binds only its walled concrete", () => {
  const env331 = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    ({
      CLAUDISH_FAILOVER_HAIKU: "mm@minimax-m3>role:sonnet>ds@deepseek-payg",
      CLAUDISH_FAILOVER_SONNET: "mistral@glm-5.3>kimi@kimi-k3",
      CLAUDISH_FAILOVER_ACTIVE: "haiku",
      CLAUDISH_FAILOVER_AUTO: "1",
      ...extra,
    } as NodeJS.ProcessEnv);
  // No setRoleNominalResolver: a proxy started without a modelMap — the
  // delegation resolves straight into sonnet's cascade steps. (The hub runs
  // WITH the profile's modelMap: see "bare routing-chain nominal" above.)

  it("T1: delegation ADVANCED past the walled concrete → the delegating step is probeable again (the 24 h freeze)", () => {
    initFailover(env331());
    markStepFailed("haiku", 0, "minimax walled");
    // The measured shape: the delegated attempt on mistral walled BOTH sides —
    // the delegating step (with its concrete) and sonnet's own step 0.
    markStepFailed("haiku", 1, "HTTP 429 from mistral via delegation", undefined, {
      concrete: "mistral@glm-5.3",
    });
    markStepFailed("sonnet", 0, "mistral walled");
    const { step, stepIndex } = resolveFailoverTarget("haiku");
    expect(stepIndex).toBe(1); // NOT frozen, NOT the last-step fallback — probeable in the walk
    expect(step!.target).toBe("kimi@kimi-k3"); // the delegation re-resolved to sonnet's step 1
  });

  it("T2: delegation still on the walled concrete → the freeze holds (advancement unchanged)", () => {
    initFailover(env331());
    markStepFailed("haiku", 0, "minimax walled");
    markStepFailed("haiku", 1, "HTTP 429 from kimi via delegation", undefined, {
      concrete: "kimi@kimi-k3",
    });
    markStepFailed("sonnet", 0, "mistral walled"); // sonnet's own walk state: resolves kimi
    const { step, stepIndex } = resolveFailoverTarget("haiku");
    expect(stepIndex).toBe(2); // frozen on its CURRENT concrete — the PAYG tail serves
    expect(step!.target).toBe("ds@deepseek-payg");
  });

  it("T3: a record WITHOUT a concrete keeps the freeze (pre-#331 shape, #263 revisit re-mark)", () => {
    initFailover(env331());
    markStepFailed("haiku", 0, "minimax walled");
    markStepFailed("haiku", 1, "re-selected after a concurrent clear"); // no concrete
    markStepFailed("sonnet", 0, "mistral walled");
    const { stepIndex } = resolveFailoverTarget("haiku");
    expect(stepIndex).toBe(2); // conservative: absent concrete binds
  });

  it("T4: a dwell pin on a role-step whose walled concrete the delegation LEFT holds (still servable)", () => {
    initFailover(env331({ CLAUDISH_FAILOVER_SESSION_DWELL_MS: "600000" }));
    markStepFailed("haiku", 0, "minimax walled");
    // Pin: the delegation resolves sonnet[0] (mistral) — the session dwells on
    // the delegating step riding it.
    const first = resolveFailoverTargetForSession("haiku", "sess-331");
    expect(first.stepIndex).toBe(1);
    expect(first.step!.target).toBe("mistral@glm-5.3");
    // The mistral wall lands on both sides; sonnet advances to kimi.
    markStepFailed("haiku", 1, "HTTP 429 from mistral via delegation", undefined, {
      concrete: "mistral@glm-5.3",
    });
    markStepFailed("sonnet", 0, "mistral walled");
    const second = resolveFailoverTargetForSession("haiku", "sess-331");
    expect(second.stepIndex).toBe(1); // the pin HOLDS…
    expect(second.step!.target).toBe("kimi@kimi-k3"); // …riding the delegation's NEW concrete
  });

  it("T5: a LAST-step delegation frozen on its current concrete surfaces the refusal (the 408-retry shape)", () => {
    initFailover({
      CLAUDISH_FAILOVER_HAIKU: "role:sonnet", // the production cascade shape
      CLAUDISH_FAILOVER_SONNET: "mistral@glm-5.3>kimi@kimi-k3",
      CLAUDISH_FAILOVER_ACTIVE: "haiku",
      CLAUDISH_FAILOVER_AUTO: "1",
    } as NodeJS.ProcessEnv);
    // The refusal came through the delegation while it resolved mistral, and
    // the delegation STILL resolves mistral (the owner-side mark landed on the
    // nominal plane, not on sonnet[0] — mechanism (a) of the issue). Pre-#331
    // the fallback re-served this step on EVERY request, each refusal
    // re-marking it: the 408-wall counter. Now the refusal surfaces once.
    markStepFailed("haiku", 0, "HTTP 429 from mistral via delegation", undefined, {
      concrete: "mistral@glm-5.3",
    });
    const { step, stepIndex } = resolveFailoverTarget("haiku");
    expect(step).toBeNull();
    expect(stepIndex).toBe(-1);
  });

  it("T6: a #261 config closure still binds a role-step regardless of the delegation", () => {
    // Close ONLY step 1 (position-preserved: one empty entry then the date).
    initFailover(env331({ CLAUDISH_FAILOVER_HAIKU_RESET: ">2097-01-01T00:00:00Z" }));
    markStepFailed("haiku", 0, "minimax walled");
    const { step, stepIndex } = resolveFailoverTarget("haiku");
    expect(stepIndex).toBe(2); // the operator closure speaks louder than the delegation
    expect(step!.target).toBe("ds@deepseek-payg");
  });
});

describe("#274 — dwell pin pins the concrete step, never the role reference", () => {
  const envDwell = (): NodeJS.ProcessEnv =>
    ({
      CLAUDISH_FAILOVER_OPUS: "role:sonnet>ds@deepseek-payg",
      CLAUDISH_FAILOVER_SONNET: "mistral@glm-5.3>ds@deepseek-flash",
      CLAUDISH_FAILOVER_ACTIVE: "opus",
      CLAUDISH_FAILOVER_SESSION_DWELL_MS: "600000",
    } as NodeJS.ProcessEnv);

  it("holds a pinned role-step while the target's own cascade step stays servable", () => {
    initFailover({ ...envDwell(), CLAUDISH_FAILOVER_AUTO: "1" } as NodeJS.ProcessEnv);
    setRoleNominalResolver((r) => (r === "sonnet" ? "gc@glm-5.3" : undefined));
    // Wall sonnet's nominal bucket so the delegation joins sonnet's cascade.
    armFailover("sonnet", "wall", "glm-coding");
    const first = resolveFailoverTargetForSession("opus", "sess-1", "openai-codex");
    expect(first.stepIndex).toBe(0);
    expect(first.step!.target).toBe("mistral@glm-5.3");
    // Sonnet step 0 TTL-fails mid-dwell: the pin must YIELD to genuine
    // advancement and re-pin at the delegate's next concrete step.
    markStepFailed("sonnet", 0, "mistral walled");
    const second = resolveFailoverTargetForSession("opus", "sess-1", "openai-codex");
    expect(second.stepIndex).toBe(0); // same delegating step…
    expect(second.step!.target).toBe("ds@deepseek-flash"); // …but re-resolved concrete
  });

  it("findCascadeStepForTarget is GONE — the owner comes from the resolution (review 29/09)", () => {
    // The reverse target→step lookup found the DELEGATING step back (its target
    // is refreshed in place), never the true owner. Resolution-derived owners
    // are pinned below and in the route test; the export must not exist.
    const source = readFileSync(new URL("./failover.ts", import.meta.url), "utf-8");
    expect(source.includes("function findCascadeStepForTarget")).toBe(false);
  });
});

// ── #274 review (29/09) — ownership derived from the resolution itself ─────────
// S1/S2/S3 of the coordinator's probe: the owner of the concrete model a
// delegation resolves to must be the TARGET's nominal bucket or the TARGET's
// step — never the delegating step itself, never another role's delegation.
describe("#274 — resolveDelegationOwner (ownership from resolution)", () => {
  const envReview = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    ({
      // The operator's target shape (probe 29/09): opus delegates to sonnet's
      // nominal gc@glm-5.3; sonnet walks Mistral→Kimi; haiku ends on sonnet.
      CLAUDISH_FAILOVER_OPUS: "cx@gpt-6-sol>role:sonnet",
      CLAUDISH_FAILOVER_SONNET: "mistral@glm-5.3>kimi@kimi-k3",
      CLAUDISH_FAILOVER_HAIKU: "mm@minimax-m3>kimi@kimi-k2.8>role:sonnet",
      CLAUDISH_FAILOVER_AUTO: "1",
      ...extra,
    } as NodeJS.ProcessEnv);
  const modelMap = { opus: "claude-opus-5-5", sonnet: "gc@glm-5.3", haiku: "mm@minimax-m3" };

  /** The opus delegation step (index 1) resolved. */
  function opusDelegation(): { concrete: string; owner: DelegationOwner } | null {
    const rule = getFailoverRule("opus")!;
    return resolveDelegationOwner("opus", rule.steps[1]);
  }

  it("S1: healthy target nominal → owner is the TARGET's nominal, not the delegating role's", () => {
    initFailover({ ...envReview(), CLAUDISH_FAILOVER_ACTIVE: "opus" } as NodeJS.ProcessEnv);
    setRoleNominalResolver((r) => (modelMap as Record<string, string>)[r]);
    // opus walled (Sol), sonnet healthy → opus[1] serves sonnet's nominal.
    armFailover("opus", "probe: sol wall", "openai-codex");
    markStepFailed("opus", 0, "probe: sol wall");
    const d = opusDelegation();
    expect(d).not.toBeNull();
    expect(d!.concrete).toBe("gc@glm-5.3");
    expect(d!.owner).toEqual({ role: "sonnet", nominal: true });
  });

  it("S2: target bucket walled → owner is the TARGET's cascade step 0, never the delegating step", () => {
    initFailover({ ...envReview(), CLAUDISH_FAILOVER_ACTIVE: "opus" } as NodeJS.ProcessEnv);
    setRoleNominalResolver((r) => (modelMap as Record<string, string>)[r]);
    armFailover("opus", "probe: sol wall", "openai-codex");
    markStepFailed("opus", 0, "probe: sol wall");
    // Sonnet's own bucket walls → the delegation joins sonnet's cascade.
    armFailover("sonnet", "probe: glm wall", "glm-coding");
    const d = opusDelegation();
    expect(d).not.toBeNull();
    expect(d!.concrete).toBe("mistral@glm-5.3");
    expect(d!.owner).toEqual({ role: "sonnet", nominal: false, stepIndex: 0 });
  });

  it("S3: a LAST-step delegation's owner is the TARGET's cascade step (sonnet step 0), never the delegating step — one hop, haiku → role:sonnet", () => {
    initFailover({ ...envReview(), CLAUDISH_FAILOVER_ACTIVE: "haiku" } as NodeJS.ProcessEnv);
    setRoleNominalResolver((r) => (modelMap as Record<string, string>)[r]);
    armFailover("haiku", "probe: minimax wall", "minimax-coding");
    markStepFailed("haiku", 0, "probe");
    markStepFailed("haiku", 1, "probe");
    armFailover("sonnet", "probe: glm wall", "glm-coding");
    const rule = getFailoverRule("haiku")!;
    // Shape control (#2033): this fixture is ONE hop. Until that review the
    // title called it "nested" and named opus's delegation step, which nothing
    // here exercises — sonnet's cascade holds no role-step and opus is neither
    // armed nor walled. Pinned so the title and the fixture cannot drift apart
    // again; the two-hop pin is `(iii)` below.
    expect(rule.steps[2].roleRef).toBe("sonnet");
    expect(getFailoverRule("sonnet")!.steps.some((s) => s.roleRef !== undefined)).toBe(false);
    const d = resolveDelegationOwner("haiku", rule.steps[2]);
    expect(d).not.toBeNull();
    expect(d!.concrete).toBe("mistral@glm-5.3");
    expect(d!.owner).toEqual({ role: "sonnet", nominal: false, stepIndex: 0 });
    // With resolveRoleStep's nested-recursion branch disabled this test stays
    // GREEN — it never nests; only `(iii)` goes red.
  });

  it("a model step has no delegation to own (null)", () => {
    initFailover({ ...envReview(), CLAUDISH_FAILOVER_ACTIVE: "opus" } as NodeJS.ProcessEnv);
    setRoleNominalResolver((r) => (modelMap as Record<string, string>)[r]);
    const rule = getFailoverRule("opus")!;
    expect(resolveDelegationOwner("opus", rule.steps[0])).toBeNull();
  });
});

// ── #274 re-review 01/10 — the two unpinned UNIT branches ──────────────────────
// (ii) the dwell pin on a role-step: a pinned session keeps the DELEGATION step
//      and its concrete refreshes to the target's CURRENT walk (never frozen).
// (ii-b) adopted from the coordinator's probe (re-review 3): the pin HOLDS even
//      when the delegating role's own earlier step becomes probeable — no
//      provider switch inside the dwell. (The removed `wasNominal` yield broke
//      exactly that, and its flag survived delegated successes for hours.)
// (iii) nested delegation: the owner recorded is the TERMINAL role's coordinate.
describe("#274 re-review — dwell pin on role-steps + nested delegation owner", () => {
  // Known-provider vocabulary (buckets already pinned by the tests above):
  // gc@glm-5.3 → glm-coding, cx@gpt-6-sol → openai-codex.
  const SONNET_NOM = "gc@glm-5.3";
  const OPUS_NOM = "cx@gpt-6-sol";

  it("(ii) a pinned session keeps the delegation step while its target's nominal walls — the concrete is refreshed to the target's CURRENT walk, not frozen at the walled nominal", () => {
    const realNow = Date.now;
    let clock = 1_000_000_000_000;
    Date.now = () => clock;
    try {
      initFailover({
        CLAUDISH_FAILOVER_OPUS: "role:sonnet",
        CLAUDISH_FAILOVER_SONNET: "kimi@kimi-k3>ds@deepseek-flash",
        CLAUDISH_FAILOVER_AUTO: "1",
        CLAUDISH_FAILOVER_ACTIVE: "opus",
        // The pin must OUTLIVE the step's first backoff rung (10 min) — the
        // yield's window is exactly "pin live + pinned step probeable again".
        CLAUDISH_FAILOVER_SESSION_DWELL_MS: "3600000",
      } as NodeJS.ProcessEnv);
      setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOM : r === "opus" ? OPUS_NOM : undefined));

      // Pin the session on the delegation step while the target nominal is healthy.
      const p1 = resolveFailoverTargetForSession("opus", "sess-yn");
      expect(p1.stepIndex).toBe(0);
      expect(p1.step?.target).toBe(SONNET_NOM);

      // The route's own failure shape (proxy-server.ts delegated-owner branch):
      // a qualifying wall of the delegated TARGET NOMINAL marks the delegating step.
      markStepFailed("opus", 0, "test: delegated wall of the target nominal");
      armFailover("sonnet", "test: target nominal walled", "glm-coding");
      markStepFailed("sonnet", 0, "test: kimi walled");

      // Past the step's first rung (10 min): pin still live (dwell 1 h), pinned
      // step probeable — the re-resolution must land on the target's walk.
      clock += 11 * 60_000;
      // Refresh the target-side walls (they TTL out on the same 10-min scale).
      armFailover("sonnet", "test: target nominal still walled", "glm-coding");
      markStepFailed("sonnet", 0, "test: kimi still walled");

      const p2 = resolveFailoverTargetForSession("opus", "sess-yn");
      // Same delegation step, but re-RESOLVED: the concrete the session sees is
      // sonnet's CURRENT walk state (deepseek), not the stale walled nominal
      // the pin froze on. Deleting the whole `pinnedStep?.roleRef` block
      // (failover.ts:851) keeps the pin and returns target === gc@glm-5.3 —
      // this assert goes red.
      expect(p2.stepIndex).toBe(0);
      expect(p2.step?.target).toBe("ds@deepseek-flash");
    } finally {
      Date.now = realNow;
    }
  });

  // (ii-b) adopted from the coordinator's probe (re-review 3, c.5938875564),
  // adapted to the post-deletion 4-arg markStepFailed: same state, earlier step
  // made probeable. This is the pin for the DELETION itself.
  it("(ii-b) a pinned delegation step HOLDS when the delegating role's earlier step becomes probeable — no provider switch inside the dwell", () => {
    const realNow = Date.now;
    let clock = 1_000_000_000_000;
    Date.now = () => clock;
    try {
      initFailover({
        CLAUDISH_FAILOVER_OPUS: "kimi@kimi-k3>role:sonnet",
        CLAUDISH_FAILOVER_SONNET: "ds@deepseek-flash",
        CLAUDISH_FAILOVER_AUTO: "1",
        CLAUDISH_FAILOVER_ACTIVE: "opus",
        CLAUDISH_FAILOVER_SESSION_DWELL_MS: "3600000",
      } as NodeJS.ProcessEnv);
      setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOM : r === "opus" ? OPUS_NOM : undefined));

      // opus step 0 (kimi) walls → the session lands on the delegation step 1
      // and pins there.
      markStepFailed("opus", 0, "test: kimi walled");
      const p1 = resolveFailoverTargetForSession("opus", "sess-probe");
      expect(p1.stepIndex).toBe(1);
      expect(p1.step?.target).toBe(SONNET_NOM);

      // The delegated TARGET NOMINAL walls: the delegating step is marked, the
      // owning side arms sonnet (route shape, proxy-server.ts delegated branch).
      markStepFailed("opus", 1, "test: delegated target nominal walled");
      armFailover("sonnet", "test: sonnet nominal walled", "glm-coding");

      // Past every 10-min rung: the pin (1 h) still live, opus step 0 probeable
      // again, sonnet's walk sitting on ds@deepseek-flash.
      clock += 11 * 60_000;
      armFailover("sonnet", "test: sonnet nominal still walled", "glm-coding");
      const p2 = resolveFailoverTargetForSession("opus", "sess-probe");
      // The pin HOLDS on step 1 and its concrete is the delegation's CURRENT
      // resolution (deepseek) — never a switch back to the now-probeable kimi
      // step 0. Reintroducing a yield on the pinned step's failure record (the
      // removed wasNominal branch did exactly that) makes this assert go red.
      expect(p2.stepIndex).toBe(1);
      expect(p2.step?.target).toBe("ds@deepseek-flash");
    } finally {
      Date.now = realNow;
    }
  });

  it("(iii) a two-hop delegation records the TERMINAL role's coordinate as owner (haiku → role:opus → role:sonnet)", () => {
    initFailover({
      CLAUDISH_FAILOVER_HAIKU: "role:opus",
      CLAUDISH_FAILOVER_OPUS: "role:sonnet",
      CLAUDISH_FAILOVER_SONNET: "kimi@kimi-k3>ds@deepseek-flash",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ACTIVE: "haiku",
    } as NodeJS.ProcessEnv);
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOM : r === "opus" ? OPUS_NOM : undefined));
    // Both intermediate nominals walled + the terminal walk's step 0 failed:
    // the owner must be sonnet[1], reached through the failover.ts:622
    // recursion — never the intermediate {opus, 0}.
    armFailover("opus", "test: opus nominal walled", "openai-codex");
    armFailover("sonnet", "test: sonnet nominal walled", "glm-coding");
    markStepFailed("sonnet", 0, "test: kimi walled");

    const haikuStep = getFailoverRule("haiku")!.steps[0];
    const d = resolveDelegationOwner("haiku", haikuStep);
    expect(d).not.toBeNull();
    expect(d!.concrete).toBe("ds@deepseek-flash");
    expect(d!.owner).toEqual({ role: "sonnet", nominal: false, stepIndex: 1 });
    // Mutation (failover.ts:622 recursion disabled): the owner comes back as
    // the INTERMEDIATE {opus, 0} with the unresolved placeholder concrete —
    // both asserts go red.
  });
});

// ── #681: the recorder's drop is no longer silent ────────────────────────────
// `recordServedStepForNotices` is the ONE chokepoint deciding whether the
// notice builders see the rung that actually served. Two of its three exits
// used to be bare `return`s. One is the normal nominal path — every unarmed
// request — and must stay quiet. The other, a STEP with no index, can never be
// legitimate (the loop reads `step` and `stepIndex` from the same `resolved`),
// and dropping it silently handed the banner to the generic resolver, which
// names a rung that did not serve: the exact mis-naming #431 CR B1 ended.
describe("#681 — NOTICE-RECORD DROP is visible, the nominal path stays silent", () => {
  function captureStderr<T>(fn: () => T): { result: T; lines: string[] } {
    const lines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      return { result: fn(), lines };
    } finally {
      (process.stderr as any).write = realWrite;
    }
  }

  const STEP: FailoverStep = { target: "kimi@kimi-k3", label: "kimi", direction: "improved" };

  it("a step served with a negative index is dropped AND reported", () => {
    const ctx = {};
    const { lines } = captureStderr(() => recordServedStepForNotices(ctx, "opus", STEP, -1));
    // Behaviour unchanged: still no record, so no banner is rewritten.
    expect(servedStepForNotices(ctx, "opus")).toBeUndefined();
    // Mutation: restore the bare `return` at failover.ts:2533 and this goes red
    // while the plain-nominal pin below stays green.
    expect(lines.join("")).toContain("NOTICE-RECORD DROP");
    expect(lines.join("")).toContain("kimi@kimi-k3");
  });

  it("the plain nominal serve (no step, no via) stays silent — nothing to announce", () => {
    const ctx = {};
    const { lines } = captureStderr(() => recordServedStepForNotices(ctx, "sonnet", undefined, -1));
    expect(lines.join("")).toBe("");
    expect(servedStepForNotices(ctx, "sonnet")).toBeUndefined();
  });

  it("a #681 post-jump nominal serve still records and stays silent — the substitution is announced, not dropped", () => {
    const ctx = {};
    const { lines } = captureStderr(() =>
      recordServedStepForNotices(ctx, "haiku", STEP, -1, "sonnet")
    );
    expect(lines.join("")).toBe("");
    const rec = servedStepForNotices(ctx, "haiku");
    expect(rec).toBeDefined();
    expect(rec!.via).toBe("sonnet");
    expect(rec!.stepIndex).toBe(-1);
    // The read is keyed on the client's role: asking as sonnet finds nothing.
    expect(servedStepForNotices(ctx, "sonnet")).toBeUndefined();
  });
});

// ── #1515 — a WALK-served substitution is announced while nothing is armed ────
// The #299 B walk serves a turn and writes no arm, so `consumeStreamNotice`'s
// `isFailoverActive` gate could never fire for it and the substitution reached
// the client silently (measured on ai-01, 06/12 19:22Z). The walk's record
// carries a `walk` mark — the ONE licence honoured while unarmed; every other
// unarmed record keeps the pre-#1515 silence.
//
// The text is the walk's own, not the armed cascade's (review of #1522,
// blocking finding 1): a walk opens on an overload-class answer — a 529, a
// 400 connection_error, a 1302 — and steps over rungs it never called (benched,
// walled, closed by a future _RESET, unroutable). So it cannot say that any
// plan is "temporarily exhausted", and it must not instruct (doctrine
// 2026-08-23: facts, never instructions).
describe("#1515 — the walk's own record is the licence the stream gate honours", () => {
  const STEP: FailoverStep = { target: "ds@deepseek-flash", label: "deepseek-flash", direction: "degraded" };
  const WALK_529 = { triggerStatus: 529 };
  /** What no walk notice may claim or say. */
  const BANNED = [/exhaust/i, /continue the work/i, /keep working/i, /Failover model active/i];

  beforeEach(() => {
    initFailover({ CLAUDISH_FAILOVER_SONNET: "s0@x>s1@y", CLAUDISH_FAILOVER_AUTO: "1" } as NodeJS.ProcessEnv);
  });

  it("a walk record opens the gate while nothing is armed, and dedups per step", () => {
    const ctx = {};
    expect(isFailoverActive("sonnet")).toBe(false);
    recordServedStepForNotices(ctx, "sonnet", STEP, 0, undefined, undefined, { walk: WALK_529 });
    const rec = servedStepForNotices(ctx, "sonnet");
    expect(rec).toBeDefined();
    expect(rec!.walk).toEqual({ triggerStatus: 529 });
    const first = consumeStreamNotice("sonnet", "walk-sess", undefined, rec);
    expect(first).toContain("deepseek-flash");
    // One notice per session and step — the banner-storm objection.
    expect(consumeStreamNotice("sonnet", "walk-sess", undefined, rec)).toBeNull();
    // Depth-keyed like an armed cascade: a NEW step of the same session is told.
    recordServedStepForNotices(ctx, "sonnet", { ...STEP, target: "s1@y" }, 1, undefined, undefined, { walk: WALK_529 });
    expect(consumeStreamNotice("sonnet", "walk-sess", undefined, servedStepForNotices(ctx, "sonnet"))).toContain("2nd fallback");
  });

  it("the same record WITHOUT the walk mark keeps the pre-#1515 silence", () => {
    const ctx = {};
    recordServedStepForNotices(ctx, "sonnet", STEP, 0);
    const rec = servedStepForNotices(ctx, "sonnet");
    expect(rec).toBeDefined();
    expect(rec!.walk).toBeUndefined();
    expect(consumeStreamNotice("sonnet", "plain-sess", undefined, rec)).toBeNull();
  });

  it("an ANONYMOUS header-only consumer is told — by a walk record, and only by one", () => {
    // The OpenAI ingress's consumers send no metadata.user_id: the header
    // channel must not depend on a session (the measured incident's shape).
    const walkCtx = {};
    recordServedStepForNotices(walkCtx, "sonnet", STEP, 0, undefined, undefined, { walk: WALK_529 });
    expect(walkNoticeTextForAnonymous("sonnet", servedStepForNotices(walkCtx, "sonnet"))).toContain(
      "deepseek-flash"
    );
    // A plain record (no walk) — pre-#1515 silence, header included.
    const plainCtx = {};
    recordServedStepForNotices(plainCtx, "sonnet", STEP, 0);
    expect(walkNoticeTextForAnonymous("sonnet", servedStepForNotices(plainCtx, "sonnet"))).toBeNull();
    // No record at all — nothing to say.
    expect(walkNoticeTextForAnonymous("sonnet", undefined)).toBeNull();
    // A record of ANOTHER role is not this request's substitution.
    expect(walkNoticeTextForAnonymous("opus", servedStepForNotices(walkCtx, "sonnet"))).toBeNull();
  });

  it("the walk text states the measured facts only — who served, its rank, the status, this request", () => {
    const text = buildWalkNoticeText("sonnet", STEP, 1, { triggerStatus: 400 });
    expect(text).toContain(
      "[claudish] You are serving this session as deepseek-flash (`ds@deepseek-flash`) — the 2nd fallback of the `sonnet` cascade, for this request only."
    );
    // The nominal's status is stated as the nominal ATTEMPT's outcome — the
    // proxy's 529 may be synthesized (a budget skip, an exhausted backoff), so
    // "the nominal answered 529" would already be more than was measured.
    expect(text).toContain(
      "The nominal Sonnet model did not serve this request (HTTP 400 on the nominal attempt). The 1st fallback did not serve this request either."
    );
    expect(text).toContain(
      "This substitution recorded no failure state; it says nothing about the availability of any model beyond this request."
    );
    expect(text).toContain(
      "Capability note: deepseek-flash is weaker than the nominal Sonnet model; the inherited context may reflect the nominal's stronger output."
    );
    for (const re of BANNED) expect(text).not.toMatch(re);
  });

  it("no rung ahead: the text names the nominal alone; two rungs ahead: both are named", () => {
    expect(buildWalkNoticeText("sonnet", STEP, 0, WALK_529)).not.toContain("did not serve this request either");
    expect(buildWalkNoticeText("sonnet", STEP, 2, WALK_529)).toContain(
      "The 1st and 2nd fallbacks did not serve this request either."
    );
    // Three ahead: a comma join with one final " and" (review nit #1522).
    expect(buildWalkNoticeText("sonnet", STEP, 3, WALK_529)).toContain(
      "The 1st, 2nd and 3rd fallbacks did not serve this request either."
    );
  });

  it("the equivalent and improved tails are facts — no instruction in any direction", () => {
    const improved = buildWalkNoticeText("sonnet", { ...STEP, direction: "improved" }, 0, WALK_529);
    expect(improved).toContain("Capability note: deepseek-flash is stronger than the nominal Sonnet model.");
    const equivalent = buildWalkNoticeText("sonnet", { ...STEP, direction: "lateral" }, 0, WALK_529);
    expect(equivalent).toContain("Capability is roughly equivalent to the nominal Sonnet model's.");
    for (const text of [improved, equivalent]) for (const re of BANNED) expect(text).not.toMatch(re);
  });

  it("a #681 jumped walk names the cascade that served, under the client's role", () => {
    const text = buildWalkNoticeText("opus", STEP, 0, WALK_529, "sonnet");
    expect(text).toContain("the 1st fallback of the `sonnet` cascade (context re-route #681)");
    // The nominal that did not serve is the WALKED cascade's, not the client's.
    expect(text).toContain("The nominal Sonnet model did not serve this request");
    expect(text).toContain("weaker than the nominal Sonnet model");
  });

  it("the operator's step note rides after the tail", () => {
    const text = buildWalkNoticeText("sonnet", { ...STEP, note: "Extended thinking is disabled on this target." }, 0, WALK_529);
    expect(text.endsWith("Extended thinking is disabled on this target.")).toBe(true);
  });

  it("every channel reads the same text — the non-streamed builder returns the walk text, never the armed form", () => {
    const ctx = {};
    recordServedStepForNotices(ctx, "sonnet", STEP, 0, undefined, undefined, { walk: WALK_529 });
    const rec = servedStepForNotices(ctx, "sonnet")!;
    const walkText = buildWalkNoticeText("sonnet", STEP, 0, WALK_529);
    expect(walkNoticeTextForAnonymous("sonnet", rec)).toBe(walkText);
    expect(consumeStreamNotice("sonnet", "walk-sess", undefined, rec)).toBe(walkText);
    // The condensation form describes an ARMED role ("the requests that follow
    // it are not being served by the nominal model") — false for a walk.
    const nonStreamed = buildFailoverNotice("sonnet", undefined, rec)!;
    expect(nonStreamed).toBe(walkText);
    expect(nonStreamed).not.toContain("requests that follow it");
    // No side effect on the recovery budget: the walk text is not a condensation.
    expect(buildFailoverNotice("sonnet", undefined, rec)).toBe(walkText);
  });

  it("a walk record outranks the recovery banner — and leaves the recovery's one-shot unspent", async () => {
    // A recovering role (nominal back) whose nominal answers an overload: the
    // walk serves THIS turn. "You are back on the nominal" would be false for
    // it, and taking the recovery one-shot here would spend it on a turn it
    // does not describe.
    const realNow = Date.now;
    let clock = 1_000_000;
    Date.now = () => clock;
    try {
      resetFailoverForTests({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_AUTO: "1" });
      expect(armFailover("opus", "weekly wall")).toBe(true);
      clock += 11 * 60 * 1000;
      expect(isFailoverActive("opus")).toBe(false);
      onNominalSuccess("opus");
      expect(isRecovering("opus")).toBe(true);
      const served = await resolveTransientStep("opus");
      expect(served).not.toBeNull();
      const rec = {
        role: "opus" as const,
        step: served!.step,
        stepIndex: served!.stepIndex,
        walk: { triggerStatus: 529 },
      };
      const thisTurn = consumeStreamNotice("opus", "sess-recovering", undefined, rec)!;
      expect(thisTurn).toContain("for this request only");
      expect(thisTurn).not.toContain("back on the nominal");
      // The next turn, served by the nominal, still gets its recovery banner.
      expect(consumeStreamNotice("opus", "sess-recovering")).toContain("back on the nominal Opus");
    } finally {
      Date.now = realNow;
    }
  });

  it("#1522 — a walk at depth N does not consume the ARMED notice at depth N", () => {
    // Measured in the review of #1522: the nightly 1302 ladder walks to step 0;
    // the 5 h wall then arms that same step for the same session. With one shared
    // dedup space that session's only notice was the walk's "for this request
    // only", and the persistent substitution that followed was never announced.
    const ctx = {};
    recordServedStepForNotices(ctx, "sonnet", STEP, 0, undefined, undefined, { walk: WALK_529 });
    const walkText = consumeStreamNotice("sonnet", "ladder-sess", undefined, servedStepForNotices(ctx, "sonnet"))!;
    expect(walkText).toContain("for this request only");

    expect(armFailover("sonnet", "HTTP 429 weekly limit")).toBe(true);
    recordServedStepForNotices(ctx, "sonnet", STEP, 0);
    const armed = consumeStreamNotice("sonnet", "ladder-sess", undefined, servedStepForNotices(ctx, "sonnet"))!;
    expect(armed).toContain("temporarily exhausted");
    expect(armed).not.toContain("for this request only");
    // The armed notice keeps its OWN one-per-depth dedup.
    expect(consumeStreamNotice("sonnet", "ladder-sess", undefined, servedStepForNotices(ctx, "sonnet"))).toBeNull();

    // The reverse order holds too: an armed depth does not swallow a walk.
    recordServedStepForNotices(ctx, "sonnet", { ...STEP, target: "s1@y" }, 1);
    expect(consumeStreamNotice("sonnet", "ladder-sess", undefined, servedStepForNotices(ctx, "sonnet"))).toContain(
      "temporarily exhausted"
    );
    recordServedStepForNotices(ctx, "sonnet", { ...STEP, target: "s1@y" }, 1, undefined, undefined, { walk: WALK_529 });
    expect(consumeStreamNotice("sonnet", "ladder-sess", undefined, servedStepForNotices(ctx, "sonnet"))).toContain(
      "for this request only"
    );
  });
});

// ── #1124 — a WALK-MARK bench outlives the nominal's recovery ──────────────────
//
// Hub, 27/11: WALK-MARK (#1125) benched Kimi and Qwen correctly, but
// `onNominalSuccess` ends with `resetAllStepFailures` whenever no bucket wall
// remains, and on a bursting-but-healthy nominal that is every few seconds. The
// step's OWN plan wall was erased before the next walk, so every new 1302 burst
// re-paid the dead round-trip: Kimi's refusals tracked GLM's 1302 volume hour
// by hour, and fell to 1-2 an hour only while the glm bucket was itself walled
// (07:35-10:10Z), i.e. exactly while the reset was withheld. A walk-placed
// bench describes another meter than the nominal's, so a nominal success is no
// evidence against it. Pins (a)-(d), coordinator file 27b.
describe("#1124 — a WALK-MARK bench survives the nominal's recovery", () => {
  const realNow = Date.now;
  let clock = 1_000_000;
  /** Exactly what the WALK-MARK site passes (proxy-server.ts). */
  const WALK_MARK = { concrete: "qwen-token-plan@qwen3.8-max", walkMark: true } as const;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("(a) a walk-marked step is still benched after onNominalSuccess — the walk skips it", async () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(1); // benched

    // No bucket is walled: this is the call that used to erase the bench.
    onNominalSuccess("opus");

    // RED before the fix: 0 — the dead step was servable again.
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(1);
    expect((await resolveTransientStep("opus"))?.step?.target).toBe("gc@glm-5.2");
  });

  it("(b) an ARMED-episode mark is still cleared by the nominal's recovery — unchanged", async () => {
    markStepFailed("opus", 0, "armed cascade: step 0 walled"); // an ordinary mark, no flag

    onNominalSuccess("opus");

    // Green BEFORE and AFTER the fix: only the walk's own bench outlives the
    // recovery, and an armed episode's marks go when the nominal is back.
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(0);
  });

  it("(b2) a mixed role keeps exactly the walk's bench — the armed mark goes, the walk mark stays", async () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    markStepFailed("opus", 1, "armed cascade: step 1 walled"); // an ordinary mark

    onNominalSuccess("opus");

    // First servable from 0: 1 means step 0 STILL binds and step 1 is clear.
    // 0 = the walk mark was erased too (the defect); 2 = the armed mark was
    // kept as well (the over-correction).
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(1);
  });

  it("(c) once its TTL expires a walk-marked step is servable again — the bench is not a pin", async () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    onNominalSuccess("opus");
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(1); // still benched

    clock += 11 * 60_000; // past the first rung (10 min)

    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(0); // probeable again
    onNominalSuccess("opus"); // a later recovery drops the expired record outright
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(0);
  });

  it("(c2) a walk mark whose TTL lapsed is KEPT — a later wall climbs the ladder", async () => {
    // #1631: this pin used to read "expired: dropped like any other record",
    // and the drop was the DEFECT: the episode count went with the record, so
    // `markStepFailed` saw `prev.count === 0` and wrote `count: 1` again —
    // the ladder `[10m, 30m, 1h, 4h, 24h]` never climbed and the step stayed
    // on rung 1 all day (hub, 09/12 21:10Z → 10/12 00:10Z: 49 + 39 SAME
    // episodes on the two dead steps, one single climb).
    //
    // The record is now kept whatever its TTL. That changes the COUNT of the
    // next episode, not the PROBABILITY of the step: an expired record is
    // already non-binding, so the step stays probeable exactly as before.
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    onNominalSuccess("opus"); // still binding: the bench is kept
    clock += 11 * 60_000; // the first rung lapses
    onNominalSuccess("opus"); // expired: KEPT, with its count

    // A later wall on the same step is the NEXT episode of the kept count —
    // the second rung (30 min), not a fresh first one (10 min). Servability
    // alone cannot see this (the readers adjudicate by TTL at read time); the
    // re-probe horizon can.
    markStepFailed("opus", 0, "walk step 0 walled again", undefined, WALK_MARK);
    expect(earliestWalledReprobeAt("opus")!.getTime() - Date.now()).toBe(30 * 60_000);
  });

  it("(d) the ARMED resolution skips the walk-marked step the same way — one record, both readers", () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    onNominalSuccess("opus");
    // RED before the fix: 0 — an armed cascade would have re-paid the step.
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
  });

  it("an armed death of the same step rewrites the record WITHOUT the flag — the latest death decides", async () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    markStepFailed("opus", 0, "armed cascade: step 0 walled"); // the walk flag is not sticky
    onNominalSuccess("opus");
    // The bench is now an ordinary one: the nominal's recovery clears it.
    expect((await resolveTransientStep("opus"))?.stepIndex).toBe(0);
  });
});

// ── #1631 — a WALK-MARK bench climbs its ladder ────────────────────────────────
//
// The bench's TTL condition was the defect (#1631). `resetAllStepFailures` kept
// a walk-marked record only while its TTL still bound, so the next nominal
// success — seconds later on a busy hub — replaced an EXPIRED record with
// `{ count: 0 }`, and the EPISODE COUNT went with it. `markStepFailed` then
// saw `prev.count === 0` and wrote `count: 1`: the ladder
// `[10m, 30m, 1h, 4h, 24h]` never climbed, and every walk re-paid the dead
// round-trip on that step, all day.
//
// Measured on the hub, 09/12 21:10Z → 10/12 00:10Z: sonnet[0] (Mistral GLM)
// and sonnet[1] (Kimi) took 49 and 39 SAME episodes on the 10-min rung; the
// single climb to 30 min happened inside the z.ai 1308 wall, when the nominal
// had no success to erase the record.
//
// The pins below read the ladder through the RE-PROBE HORIZON
// (`earliestWalledReprobeAt`), because that is what an operator reads: the
// readers themselves adjudicate servability by TTL at read time, so
// servability alone cannot see the count.
//
// Since #1826 the horizon can no longer tell a record KEPT whole from one erased
// with its count kept (`erasedCount`): (1b) and (4) below read the record itself
// (#1913).
describe("#1631 — a WALK-MARK bench climbs its ladder", () => {
  const realNow = Date.now;
  let clock = 1_000_000;
  const WALK_MARK = { concrete: "qwen-token-plan@qwen3.8-max", walkMark: true } as const;

  /** Every stderr chunk written while `body` runs. */
  const captureStderr = (body: () => void): string[] => {
    const writes: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    const stderr = process.stderr as unknown as { write: (chunk: unknown) => boolean };
    stderr.write = (chunk) => {
      const s = String(chunk);
      writes.push(s);
      return realWrite(s);
    };
    try {
      body();
    } finally {
      (process.stderr as unknown as { write: typeof realWrite }).write = realWrite;
    }
    return writes;
  };

  /** The bench's re-probe horizon, in minutes. */
  function horizonMin(): number {
    return (earliestWalledReprobeAt("opus")!.getTime() - Date.now()) / 60_000;
  }

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it("(1) an elapsed bench + a nominal success + a failed re-probe → count=2, ttl=30min", () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    clock += 11 * 60_000; // the 10-min rung lapses
    onNominalSuccess("opus"); // the nominal recovers — the record SURVIVES it

    // The step is probeable again: an EXPIRED record was never binding, so
    // nothing is walled and the horizon is empty. That is unchanged by the
    // fix — keeping the record changes the COUNT, not the probability.
    expect(earliestWalledReprobeAt("opus")).toBeUndefined();

    markStepFailed("opus", 0, "walk step 0 walled again", undefined, WALK_MARK);

    // RED before the fix: 10 (a fresh count=1 episode) — the ladder never
    // climbed and the step stayed on rung 1 all day.
    expect(horizonMin()).toBe(30);
  });

  // The two pins below were first written on the v15 port of this describe (lot A
  // of #641, PR #1910) and ported back by #1913, after a mutant bench on `main`
  // showed the four horizon-reading pins no longer kill the #1631 mutation. Since
  // #1826 an expired walk-mark record that goes through the erasure path comes
  // back as a `gapErased` marker carrying `erasedCount` — the count survives the
  // wipe, so (c2) and (1)-(3) stay green with the TTL condition restored. What
  // the erasure path still betrays is the record's identity: an erased record is
  // announced (#1836 line), a KEPT one is not — and the guard is on its own,
  // independent of #1826's switch.
  it("(1b) the kept record is KEPT WHOLE — an ELAPSED walk mark is not erased: no [Failover] reset line (#1836)", () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    clock += 11 * 60_000; // the 10-min rung lapses
    const writes = captureStderr(() => onNominalSuccess("opus"));
    expect(writes.filter((w) => w.includes("[Failover] reset")).length).toBe(0);
  });

  it("(4) the guard owes nothing to #1826's switch: with CLAUDISH_FAILOVER_GAP_STAMP=0 an elapsed bench still climbs", () => {
    process.env.CLAUDISH_FAILOVER_GAP_STAMP = "0";
    try {
      markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
      clock += 11 * 60_000;
      onNominalSuccess("opus"); // with the switch off an expired non-walk record is wiped plain
      markStepFailed("opus", 0, "walk step 0 walled again", undefined, WALK_MARK);
      expect(horizonMin()).toBe(30); // the kept count — the walk-mark guard is not a gap marker
    } finally {
      delete process.env.CLAUDISH_FAILOVER_GAP_STAMP;
    }
  });

  it("(2) the ladder climbs to its last rung (24h) after five episodes", () => {
    const LADDER = [10, 30, 60, 240, 1440]; // BACKOFF_MS in minutes

    for (let episode = 0; episode < LADDER.length; episode++) {
      markStepFailed("opus", 0, `walk step 0 episode ${episode + 1}`, undefined, WALK_MARK);
      expect(horizonMin()).toBe(LADDER[episode]);
      // The bench lapses, then the nominal recovers — the case that used to
      // erase the count. The step is probeable again, but its COUNT survives.
      clock += (LADDER[episode] + 1) * 60_000;
      onNominalSuccess("opus");
    }

    // A sixth episode stays on the last rung (the ladder does not grow).
    markStepFailed("opus", 0, "walk step 0 episode 6", undefined, WALK_MARK);
    expect(horizonMin()).toBe(1440);
  });

  it("(3) the step's OWN success clears the bench to zero", () => {
    markStepFailed("opus", 0, "walk step 0 quota wall (402)", undefined, WALK_MARK);
    clock += 11 * 60_000;
    onNominalSuccess("opus");
    markStepFailed("opus", 0, "walk step 0 walled again", undefined, WALK_MARK);
    expect(horizonMin()).toBe(30); // the count had climbed

    // The step itself answers: its own success is the evidence that clears it.
    resetStepSuccess("opus", 0);

    markStepFailed("opus", 0, "walk step 0 walled after its own success", undefined, WALK_MARK);
    expect(horizonMin()).toBe(10); // back to the FIRST rung
  });
});

// ── #1883 — a wall that is a window of a few hours stays on the first rung ────
//
// Hub 2026-12-22: Kimi walled its 5-hour window at 06:03Z, the body named no
// date, the ladder went 10 → 30 → 60 → 240 min and closed the step until 11:44Z
// while a direct call answered 200 at 11:30Z. The overflow was served by PAYG.
describe("#1883 — a short rolling window never climbs the ladder", () => {
  const realNow = Date.now;
  let clock = 1_000_000;
  const SHORT = { shortWindow: true } as const;

  /** The bench's re-probe horizon, in minutes. */
  function horizonMin(): number {
    return (earliestWalledReprobeAt("opus")!.getTime() - Date.now()) / 60_000;
  }

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
  });
  afterEach(() => {
    Date.now = realNow;
    delete process.env.CLAUDISH_FAILOVER_SHORT_WINDOW;
  });

  it("reads the two wordings the providers send, and only a window of a few hours", () => {
    expect(namesShortWindow(KIMI_5H_WALL)).toBe(true);
    expect(
      namesShortWindow("Usage limit reached for 5 hour. Your limit will reset at 2026-12-22 20:38:24")
    ).toBe(true);
    expect(namesShortWindow("You've reached your 12-hour usage limit.")).toBe(true);
    // Longer meters keep the exponential ladder.
    expect(namesShortWindow("You've reached your 24-hour usage limit.")).toBe(false);
    expect(namesShortWindow("You've reached your 0-hour usage limit.")).toBe(false);
    expect(namesShortWindow("You've reached your weekly (7-day) usage limit.")).toBe(false);
    expect(
      namesShortWindow("Your token-plan 1-month quota has been exhausted. The quota will reset at 01-11 16:00:00 UTC.")
    ).toBe(false);
    // An hour count in prose is not a window.
    expect(namesShortWindow("Too many requests, try again in 2 hours.")).toBe(false);
    expect(namesShortWindow("")).toBe(false);
  });

  it("the kill switch is read on every call", () => {
    process.env.CLAUDISH_FAILOVER_SHORT_WINDOW = "0";
    expect(namesShortWindow(KIMI_5H_WALL)).toBe(false);
    process.env.CLAUDISH_FAILOVER_SHORT_WINDOW = "";
    expect(namesShortWindow(KIMI_5H_WALL)).toBe(true);
  });

  it("every refused re-probe of the same window benches 10 min (was 10, 30, 60, 240)", () => {
    for (let probe = 0; probe < 6; probe++) {
      markStepFailed("opus", 0, `5-hour window, probe ${probe + 1}`, undefined, SHORT);
      expect(horizonMin()).toBe(10);
      expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
      clock += 10 * 60_000;
      expect(resolveFailoverTarget("opus").stepIndex).toBe(0); // probeable again
    }
  });

  it("control: the same six refusals without the flag climb the ladder", () => {
    for (const rung of [10, 30, 60, 240, 1440, 1440]) {
      markStepFailed("opus", 0, "silent wall");
      expect(horizonMin()).toBe(rung);
      clock += rung * 60_000;
    }
  });

  it("thirty refused probes of one window leave the NEXT unrelated failure on rung 2, not on the 24 h cap", () => {
    for (let probe = 0; probe < 30; probe++) {
      markStepFailed("opus", 0, "5-hour window", undefined, SHORT);
      clock += 10 * 60_000;
    }
    markStepFailed("opus", 0, "HTTP 502", undefined, { nonQuota: true });
    expect(horizonMin()).toBe(30);
  });

  it("a count climbed by another class is kept, and still bounded to 10 min by the flag", () => {
    markStepFailed("opus", 0, "silent wall");
    clock += 10 * 60_000;
    markStepFailed("opus", 0, "silent wall");
    clock += 30 * 60_000;
    markStepFailed("opus", 0, "5-hour window", undefined, SHORT);
    expect(horizonMin()).toBe(10);
    clock += 10 * 60_000;
    markStepFailed("opus", 0, "silent wall"); // count 2 was kept → rung 3
    expect(horizonMin()).toBe(60);
  });

  it("a reset the body names still holds the step until that instant", () => {
    markStepFailed("opus", 0, "GLM window", new Date(clock + 3 * 3600_000), SHORT);
    expect(horizonMin()).toBe(180);
    clock += 2 * 3600_000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // held, 10 min long gone
    clock += 3600_000;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("a NON-quota death never takes the flag, whatever its body says", () => {
    markStepFailed("opus", 0, "HTTP 500", undefined, { nonQuota: true, shortWindow: true });
    clock += 10 * 60_000;
    markStepFailed("opus", 0, "HTTP 500", undefined, { nonQuota: true, shortWindow: true });
    expect(horizonMin()).toBe(30);
  });
});

// ── a model that answers another role reopens the step benched on it ─────────
//
// Hub 2026-12-28: MiniMax is the haiku nominal AND sonnet[3]. Its wall names no
// window and no date, so sonnet[3] sat on the 4 h rung until 08:48Z while haiku was
// served by the same model from 05:00:09Z; PAYG served the sonnet overflow meanwhile.
describe("#2064 noteConcreteServed — a wall outdated by the same model's own answer", () => {
  const realNow = Date.now;
  const MIN = 60_000;
  let concrete = "";
  let clock = 1_000_000;

  function horizonMin(): number {
    return (earliestWalledReprobeAt("opus")!.getTime() - Date.now()) / MIN;
  }
  /** Four refusals in a row: the step sits on the 4 h rung, marked at `clock`. */
  function refuseFourTimes(lastReset?: Date): void {
    for (const rung of [10, 30, 60]) {
      markStepFailed("opus", 0, "Token Plan usage limit reached (2056)", undefined, { concrete });
      clock += rung * MIN;
    }
    markStepFailed("opus", 0, "Token Plan usage limit reached (2056)", lastReset, { concrete });
  }
  function climbToFourHours(): void {
    refuseFourTimes();
    expect(horizonMin()).toBe(240);
  }

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    delete process.env.CLAUDISH_FAILOVER_SERVED_REOPENS;
    initFailover({ ...OPUS_CASCADE, CLAUDISH_FAILOVER_ACTIVE: "opus" });
    concrete = resolveFailoverTarget("opus").step!.target;
  });
  afterEach(() => {
    Date.now = realNow;
    delete process.env.CLAUDISH_FAILOVER_SERVED_REOPENS;
  });

  it("an answer started after the refusal brings the 4 h bench down to 10 min", () => {
    climbToFourHours();
    clock += 12 * MIN;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // still benched
    noteConcreteServed(concrete, clock);
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("inside the first ten minutes the step stays benched: near a wall some requests still pass", () => {
    climbToFourHours();
    clock += 2 * MIN;
    noteConcreteServed(concrete, clock);
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    expect(horizonMin()).toBe(8);
  });

  it("an answer whose attempt started before the refusal, or with it, proves nothing", () => {
    climbToFourHours();
    noteConcreteServed(concrete, clock - 1);
    noteConcreteServed(concrete, clock);
    expect(horizonMin()).toBe(240);
  });

  it("another model's answer leaves the bench alone", () => {
    climbToFourHours();
    clock += 1;
    noteConcreteServed(`${concrete}-other`, clock);
    noteConcreteServed(undefined, clock);
    expect(Math.round(horizonMin())).toBe(240);
  });

  it("the next refusal is a new wall: 10 min, then 30", () => {
    climbToFourHours();
    clock += 12 * MIN;
    noteConcreteServed(concrete, clock);
    markStepFailed("opus", 0, "Token Plan usage limit reached (2056)", undefined, { concrete });
    expect(horizonMin()).toBe(10);
    clock += 10 * MIN;
    markStepFailed("opus", 0, "Token Plan usage limit reached (2056)", undefined, { concrete });
    expect(horizonMin()).toBe(30);
  });

  it("a NON-quota death is a broken step, not a meter: its ladder is untouched", () => {
    const broken = { concrete, nonQuota: true } as const;
    markStepFailed("opus", 0, "HTTP 500", undefined, broken);
    clock += 10 * MIN;
    markStepFailed("opus", 0, "HTTP 500", undefined, broken);
    clock += 12 * MIN;
    noteConcreteServed(concrete, clock);
    expect(horizonMin()).toBe(18);
  });

  it("a reset the body names still holds the step until that instant", () => {
    markStepFailed("opus", 0, "walled until 3 h from now", new Date(clock + 180 * MIN), { concrete });
    clock += 60 * MIN;
    noteConcreteServed(concrete, clock);
    expect(horizonMin()).toBe(120);
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
  });

  it("a reset still ahead at the mark keeps its rules after it passes: same rung, same climb", () => {
    const mark = clock + 100 * MIN; // the fourth refusal, after 10 + 30 + 60 min
    refuseFourTimes(new Date(mark + 30 * MIN));
    clock = mark + 31 * MIN;
    noteConcreteServed(concrete, clock);
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1); // the first rung would have reopened it
    clock = mark + 240 * MIN - 1;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    clock = mark + 240 * MIN;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
    markStepFailed("opus", 0, "Token Plan usage limit reached (2056)", undefined, { concrete });
    expect(horizonMin()).toBe(1440); // the fifth episode, not a first
  });

  it("a config reset already past at the mark announced nothing: the bench still reopens", () => {
    initFailover({
      ...OPUS_CASCADE,
      CLAUDISH_FAILOVER_ACTIVE: "opus",
      CLAUDISH_FAILOVER_OPUS_RESET: `${new Date(clock - MIN).toISOString()}>>`,
    });
    refuseFourTimes();
    clock += 12 * MIN;
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    noteConcreteServed(concrete, clock);
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
  });

  it("the kill switch is read on every call", () => {
    climbToFourHours();
    clock += 12 * MIN;
    process.env.CLAUDISH_FAILOVER_SERVED_REOPENS = "0";
    noteConcreteServed(concrete, clock);
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    process.env.CLAUDISH_FAILOVER_SERVED_REOPENS = "";
    noteConcreteServed(concrete, clock);
    expect(resolveFailoverTarget("opus").stepIndex).toBe(0);
    // Set again: a flag already written stops counting too.
    process.env.CLAUDISH_FAILOVER_SERVED_REOPENS = "0";
    expect(resolveFailoverTarget("opus").stepIndex).toBe(1);
    clock += 240 * MIN;
    markStepFailed("opus", 0, "Token Plan usage limit reached (2056)", undefined, { concrete });
    expect(horizonMin()).toBe(1440); // the count it had climbed to is the base again
  });
});

// #1825 — the recovery-yield record's bounds, and its composition with the #1826
// gap reset. The route pins Y1–Y4 (proxy-server-dwell-pin-route.test.ts) cover
// the cooldown itself; these drive the module directly so the record can be
// filled (513 sessions) at one instant and the eviction order read back through
// the cooldown.
describe("#1825 — the recovery-yield record is bounded (512 per role)", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_RECOVERY_GRACE_MS: "1",
    CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS: "3600000", // 1 h — the clock moves 11 min per batch
  } as NodeJS.ProcessEnv;
  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** Arm, pin every listed session at step 0, serve the nominal past the
   * grace: each session the cooldown allows yields NOW, a few ms apart, in the
   * order given. Returns each session's stepIndex: -1 = yielded (recorded),
   * 0 = held by the cooldown (its record is still live). */
  function yieldBatch(sessions: string[]): number[] {
    expect(armFailover("sonnet", "wall")).toBe(true);
    for (const s of sessions) {
      expect(resolveFailoverTargetForSession("sonnet", s).stepIndex).toBe(0);
    }
    clock += 9 * 60_000; // one resolve renews the pin for a full dwell
    for (const s of sessions) {
      expect(resolveFailoverTargetForSession("sonnet", s).stepIndex).toBe(0);
    }
    clock += 2 * 60_000; // +11 min: the wall TTL (10 min) elapsed, the pins live (until +19)
    onNominalSuccess("sonnet");
    clock += 2; // past the 1 ms grace
    const out = sessions.map((s) => {
      const stepIndex = resolveFailoverTargetForSession("sonnet", s).stepIndex;
      clock += 1;
      return stepIndex;
    });
    // The first onNominalSuccess probed the expired wall (isFailoverActive →
    // isBucketWalled), which records the disarm escalation AFTER the success
    // cleared it — a second success clears it again, so the next batch arms
    // for the base 10 min instead of the escalated 20.
    onNominalSuccess("sonnet");
    return out;
  }

  it("513 sessions: the oldest record is evicted at the cap, the rest stay held", () => {
    const sessions = Array.from({ length: 513 }, (_, i) => `cap-${String(i).padStart(3, "0")}`);
    expect(yieldBatch(sessions).every((i) => i === -1)).toBe(true); // 513 yields → 512 kept

    // cap-512, recorded last, is still held; cap-000, the oldest, was evicted
    // and yields again even inside the 1 h cooldown — its re-record evicts
    // cap-001, now the oldest, while cap-512 stays.
    expect(yieldBatch(["cap-512"])).toEqual([0]);
    expect(yieldBatch(["cap-000"])).toEqual([-1]);
    expect(yieldBatch(["cap-001"])).toEqual([-1]);
    expect(yieldBatch(["cap-512"])).toEqual([0]);
  });

  it("a re-recorded session moves to the end of the eviction order — it is not the one evicted", () => {
    expect(yieldBatch(["sess-A"])).toEqual([-1]); // recorded
    clock += 3_600_000; // past A's 1 h cooldown
    expect(yieldBatch(["sess-X", "sess-A"])).toEqual([-1, -1]); // X recorded, then A RE-recorded
    const fillers = Array.from({ length: 510 }, (_, i) => `fill-${String(i).padStart(3, "0")}`);
    expect(yieldBatch(fillers).every((i) => i === -1)).toBe(true); // 512 entries — at the cap
    expect(yieldBatch(["sess-Z"])).toEqual([-1]); // the 513th → evicts the oldest entry

    // With the refresh the oldest is sess-X (recorded before A's re-record) →
    // evicted; sess-A stays on record → held by the cooldown. Without it A
    // would still be first and be the one evicted: both expectations flip.
    expect(yieldBatch(["sess-A"])).toEqual([0]);
    expect(yieldBatch(["sess-X"])).toEqual([-1]);
  });
});

describe("#1825 × #1826 — the cooldown covers a recovery yield after a gap reset", () => {
  const ENV = {
    CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1>s2-ep@fake-s2",
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_RECOVERY_GRACE_MS: "1",
    CLAUDISH_FAILOVER_YIELD_COOLDOWN_MS: "3600000",
  } as NodeJS.ProcessEnv;
  const BUCKET = "glm-coding";
  const realNow = Date.now;
  let clock = 1_000_000;

  beforeEach(() => {
    clock = 1_000_000;
    Date.now = () => clock;
    initFailover(ENV);
  });
  afterEach(() => {
    Date.now = realNow;
  });

  /** A first recorded yield for `session`: armed on BUCKET, pinned at step 0,
   * the wall's TTL lapses, the nominal's recovery is served → the session
   * yields to the nominal and is on record. Returns the instant of the yield. */
  function firstYield(session: string): number {
    expect(armFailover("sonnet", "walled", BUCKET)).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(0);
    clock += 9 * 60_000;
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(0); // renew
    clock += 2 * 60_000; // +11 min: the wall TTL (10 min) elapsed
    onNominalSuccess("sonnet", BUCKET);
    clock += 2; // past the 1 ms grace
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(-1);
    // Clears the disarm escalation the probe inside the first success recorded
    // (isBucketWalled on the expired wall) — the next arm is a base-TTL wall.
    onNominalSuccess("sonnet", BUCKET);
    return clock;
  }

  it("a session that yielded less than one cooldown ago stays on its step after a gap reset; it yields once the cooldown elapses", () => {
    const session = "sess-comp";
    const recordedAt = firstYield(session);
    expect(getSessionDwellPinForTests("sonnet", session)).toBeNull();

    // The walled episode of #1826 in the same bucket: pinned at 0, walks to 1, then the PAYG tail.
    expect(armFailover("sonnet", "walled", BUCKET)).toBe(true);
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(0);
    markStepFailed("sonnet", 0, "step 0 walled");
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(1);
    markStepFailed("sonnet", 1, "step 1 walled");
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(2);
    expect(getSessionDwellPinForTests("sonnet", session)?.stepIndex).toBe(2);

    // Ride the tail across the arm TTL (each resolve renews the pin) → the gap opens.
    for (let i = 0; i < 3; i++) {
      clock += 3 * 60_000;
      expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(2);
    }
    clock += 7 * 60_000 + 1_000; // +10 min: the arm TTL elapsed
    onNominalSuccess("sonnet", "terra"); // a sibling bucket's success inside the gap → resetAllStepFailures
    expect(armFailover("sonnet", "still refused", BUCKET)).toBe(true);
    markStepFailed("sonnet", 0, "step 0 still walled");
    clock += 2_000;
    resetStepSuccess("sonnet", 1); // step 1's FIRST success since the gap → the #619 stamp lands (#1826)

    // Past the grace the yield WOULD fire (#1826's own pin proves it) — the
    // cooldown holds it: same instant, inside the 1 h window since recordedAt.
    clock += 2;
    expect(clock - recordedAt).toBeLessThan(3_600_000);
    expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(2);
    expect(getSessionDwellPinForTests("sonnet", session)?.stepIndex).toBe(2);

    // The pin stays live (renewed every 8 min) while the cooldown runs out.
    for (;;) {
      const next = clock + 8 * 60_000;
      if (next - recordedAt >= 3_600_000) break;
      clock = next;
      expect(resolveFailoverTargetForSession("sonnet", session, BUCKET).stepIndex).toBe(2);
    }
    clock = recordedAt + 3_600_000; // the cooldown's edge — the pin (renewed) is still live
    clock += 2;
    // Re-armed (a yield re-resolves; the walk must be live), step 0 still down:
    // the yield lands on the recovered step 1 and re-pins there.
    markStepFailed("sonnet", 0, "step 0 still walled");
    expect(armFailover("sonnet", "still refused", BUCKET)).toBe(true);
    const back = resolveFailoverTargetForSession("sonnet", session, BUCKET);
    expect(back.stepIndex).toBe(1);
    expect(getSessionDwellPinForTests("sonnet", session)?.stepIndex).toBe(1);
  });
});

// ── #609 — the in-request walk recurses into a nested delegation ──────────────
// `resolveDelegationExcluding` walks the target's path inside the request once
// the concrete a delegation resolved to has failed. Its role-step branch recurses
// (`walkDelegationPath` → `walkDelegationPath`), and until the review of #2033
// nothing pinned that recursion: deleted, 319/319 passed here and 10/10 in
// `proxy-server-delegation-walk-route.test.ts`, whose incident chain is ONE hop
// (`haiku → role:sonnet`). The famine #609 closed then returns one nesting
// deeper: the request has paid opus's own step, opus sits on its delegation, and
// the walk — skipping opus's only live step as "a role-step" — offers nothing
// while sonnet's terminator is alive.
describe("#609 — the in-request walk recurses into a nested delegation", () => {
  const env609 = (): NodeJS.ProcessEnv =>
    ({
      // haiku's LAST step delegates to opus, opus's LAST step to sonnet; sonnet
      // ends on its PAYG terminator. Acyclic by the load-time proof.
      CLAUDISH_FAILOVER_HAIKU: "mm@minimax-m3>role:opus",
      CLAUDISH_FAILOVER_OPUS: "cx@gpt-6-sol>role:sonnet",
      CLAUDISH_FAILOVER_SONNET: "kimi@kimi-k3>ds@deepseek-flash",
    }) as NodeJS.ProcessEnv;

  it("W1: a concrete paid through both delegations advances to the terminal role's next step — opus's role-step is walked, never skipped", () => {
    initFailover(env609());
    const haikuStep = getFailoverRule("haiku")!.steps[1];
    expect(haikuStep.roleRef).toBe("opus");

    // The path keeps the target's own order: opus's model step serves first.
    expect(resolveDelegationExcluding(haikuStep, new Set())).toEqual({
      concrete: "cx@gpt-6-sol",
      owner: { role: "opus", nominal: false, stepIndex: 0 },
    });

    // Sol failed inside the request. The next unpaid concrete sits past opus's
    // delegation — sonnet's step 0, reached haiku → opus → sonnet.
    expect(resolveDelegationExcluding(haikuStep, new Set(["cx@gpt-6-sol"]))).toEqual({
      concrete: "kimi@kimi-k3",
      owner: { role: "sonnet", nominal: false, stepIndex: 0 },
    });

    // Kimi failed too: sonnet's step 1 — and the delegating step's target is
    // refreshed to name it (the served-step notice names the model that served).
    expect(
      resolveDelegationExcluding(haikuStep, new Set(["cx@gpt-6-sol", "kimi@kimi-k3"]))
    ).toEqual({
      concrete: "ds@deepseek-flash",
      owner: { role: "sonnet", nominal: false, stepIndex: 1 },
    });
    expect(haikuStep.target).toBe("ds@deepseek-flash");
    // Mutation (walkDelegationPath's role-step branch reduced to `continue`):
    // the second call answers `null` — opus's step 0 is paid, its LAST step is
    // the role-step, so the "PAYG always serves" offer has no model step to
    // name — and the test goes red right there.
  });

  it('W2: the nested walk keeps the terminal role\'s "PAYG always serves" bet — every sonnet step benched, none paid', () => {
    initFailover(env609());
    markStepFailed("opus", 0, "sol walled");
    markStepFailed("sonnet", 0, "kimi walled");
    markStepFailed("sonnet", 1, "deepseek walled");
    const haikuStep = getFailoverRule("haiku")!.steps[1];
    // Nothing was paid in this request: the walk offers sonnet's LAST model step
    // through both delegations — resolveSkippingFailed's liveness bet, held
    // inside the request too.
    expect(resolveDelegationExcluding(haikuStep, new Set())).toEqual({
      concrete: "ds@deepseek-flash",
      owner: { role: "sonnet", nominal: false, stepIndex: 1 },
    });
    // Same mutation: `null` — the test goes red at this assert.
  });
});

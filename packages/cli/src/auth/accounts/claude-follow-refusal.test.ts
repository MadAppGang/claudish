/**
 * A refused automatic switch is recorded in `state.json` (`followRefusals`, newest last, at most
 * FOLLOW_REFUSALS_MAX) with its closed reason, logged once per new reason or target, and cleared by
 * the next switch that goes through, automatic or by hand. Over a scratch HOME and the fake Claude
 * Code item; the Keychain stubs throw.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});
const ENV_KEYS = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, describe, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-follow-refusal-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");

const { setConfigFileOverride } = await import("../../config-override.js");
const { H, T, switchSetup, runSwitch } = await import("./claude-handoff.test-helper.js");
const { runClaudeFollow, itemBindingKey, refusalKindOf, withFollowRefusal } = await import(
  "./claude-follow.js"
);
const { ClaudeHandoffError } = await import("./claude-handoff.js");
const { ClaudeCodeFactsMismatchError } = await import("./claude-import.js");
const { getAccountRegistry } = await import("./registry.js");
const { resetAccountPoolsForTests } = await import("./pool.js");
const { FOLLOW_REFUSALS_MAX, setStateStoreForTests } = await import("./state-store.js");
type Setup = Awaited<ReturnType<typeof switchSetup>>;

const setups: Setup[] = [];
afterEach(() => {
  setConfigFileOverride(null);
  setStateStoreForTests(null);
  resetAccountPoolsForTests();
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

async function setup(): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  getAccountRegistry().invalidate();
  resetAccountPoolsForTests();
  await s.state.markExhausted(
    { provider: "native-anthropic", id: H, label: "held" },
    Date.now() + 3_600_000
  );
  return s;
}

/** Claude Code no longer carries one of the item facts claudish relies on. */
const mismatch = () => [
  { group: "item" as const, name: "service", expected: "Claude Code-credentials" },
];

/** One automatic follow H → T at `clock`, its refusal lines collected in `lines`. */
function followAt(s: Setup, clock: number, lines: string[], facts = mismatch) {
  return runClaudeFollow(
    {
      grant: s.fake.grant("write"),
      from: H,
      to: T,
      item: itemBindingKey(s.fake.grant("read").binding),
    },
    { ...s.deps, checkFacts: facts, now: () => clock, logLine: (l) => lines.push(l) }
  );
}

describe("a refused automatic switch", () => {
  test("a facts mismatch is refused, recorded with its kind, and logged once", async () => {
    const s = await setup();
    const lines: string[] = [];
    const at = Date.now();
    const result = await followAt(s, at, lines);
    expect(result).toMatchObject({ outcome: "refused", refusal: "facts-mismatch", from: H, to: T });
    const recorded = s.state.followSnapshot({ force: true }).followRefusals;
    expect(recorded).toHaveLength(1);
    expect(recorded?.[0]).toMatchObject({ at, from: H, to: T, kind: "facts-mismatch" });
    expect(recorded?.[0]?.reason).toContain("item service");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("refused (facts-mismatch)");
  });

  test("the same refusal again writes no second log line and keeps one entry, its time moved", async () => {
    const s = await setup();
    const lines: string[] = [];
    const first = Date.now();
    await followAt(s, first, lines);
    // Past the 60 s spacing, so the follow runs again and is refused the same way.
    const again = first + 61_000;
    const result = await followAt(s, again, lines);
    expect(result.outcome).toBe("refused");
    expect(lines).toHaveLength(1);
    const recorded = s.state.followSnapshot({ force: true }).followRefusals;
    expect(recorded).toHaveLength(1);
    expect(recorded?.[0]?.at).toBe(again);
  });

  test("a later automatic switch that goes through clears the record", async () => {
    const s = await setup();
    const lines: string[] = [];
    const first = Date.now();
    await followAt(s, first, lines);
    expect(s.state.followSnapshot({ force: true }).followRefusals).toHaveLength(1);
    const result = await followAt(s, first + 61_000, lines, () => []);
    expect(result.outcome).toBe("switched");
    expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
  });

  test("a switch by hand that goes through clears it too", async () => {
    const s = await setup();
    await followAt(s, Date.now(), []);
    expect(s.state.followSnapshot({ force: true }).followRefusals).toHaveLength(1);
    await runSwitch(s);
    expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
  });
});

describe("a switch by hand that the facts check refuses", () => {
  test("is recorded as facts-mismatch, so usage claude says switching is blocked", async () => {
    const s = await setup();
    const { claudeBackend } = await import("../../accounts-cli/backends/pool-claude.js");
    const backend = claudeBackend({
      grantAccess: (_env, mode) => s.fake.grant(mode),
      handoff: { ...s.deps, checkFacts: mismatch },
    });
    await expect(backend.switchTo!({ id: T }, { yes: true })).rejects.toThrow(/does not match/u);
    const recorded = s.state.followSnapshot({ force: true }).followRefusals;
    expect(recorded).toHaveLength(1);
    expect(recorded?.[0]).toMatchObject({ to: T, kind: "facts-mismatch" });
  });

  test("a refusal about the target alone (its login) is not recorded as switching blocked", async () => {
    const s = await setup();
    const { claudeBackend } = await import("../../accounts-cli/backends/pool-claude.js");
    const backend = claudeBackend({
      grantAccess: (_env, mode) => s.fake.grant(mode),
      handoff: s.deps,
    });
    // H is the account in Claude Code's login: switching to it is refused as already active.
    await backend.switchTo!({ id: H }, { yes: true }).catch(() => {});
    expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
  });
});

describe("the record", () => {
  const r = (n: number, kind: "other" | "locked" = "other") => ({
    at: n,
    from: H,
    to: T,
    kind,
    reason: `reason ${n}`,
  });

  test("new reasons append, oldest out past the bound; the same one moves the newest's time", () => {
    let state = {};
    const fresh: boolean[] = [];
    for (let n = 1; n <= FOLLOW_REFUSALS_MAX + 2; n++) {
      const out = withFollowRefusal(state, r(n));
      state = out.next;
      fresh.push(out.fresh);
    }
    const list = (state as { followRefusals: { reason: string }[] }).followRefusals;
    expect(list).toHaveLength(FOLLOW_REFUSALS_MAX);
    expect(list[0]?.reason).toBe("reason 3");
    expect(fresh.every(Boolean)).toBe(true);
    const repeat = withFollowRefusal(state, { ...r(FOLLOW_REFUSALS_MAX + 2), at: 999 });
    expect(repeat.fresh).toBe(false);
    expect(repeat.next.followRefusals).toHaveLength(FOLLOW_REFUSALS_MAX);
    expect(repeat.next.followRefusals?.at(-1)?.at).toBe(999);
    // A new kind or target is new.
    expect(withFollowRefusal(state, { ...r(FOLLOW_REFUSALS_MAX + 2), kind: "locked" }).fresh).toBe(
      true
    );
    expect(withFollowRefusal(state, { ...r(FOLLOW_REFUSALS_MAX + 2), to: H }).fresh).toBe(true);
  });

  test("each refusal's kind comes from its error", () => {
    expect(refusalKindOf(new ClaudeCodeFactsMismatchError("x"))).toBe("facts-mismatch");
    expect(refusalKindOf(new ClaudeHandoffError("x", 1, "relogin-required"))).toBe(
      "relogin-required"
    );
    expect(refusalKindOf(new ClaudeHandoffError("x", 1, "locked"))).toBe("locked");
    expect(refusalKindOf(new ClaudeHandoffError("x"))).toBe("other");
    expect(refusalKindOf(new Error("x"))).toBe("other");
  });
});

describe("one ordered transition: a verified completion and refusals", () => {
  const refusal = (at: number, kind: "other" | "relogin-required" = "other", to = T) => ({
    at,
    from: H,
    to,
    kind,
    reason: `reason ${at}`,
  });

  test("a completion clears only refusals older than it; a later refusal survives a repeated clear", async () => {
    const s = await setup();
    const { completeSwitch } = await import("./claude-handoff.js");
    const { recordFollowRefusalAt } = await import("./claude-follow.js");
    await recordFollowRefusalAt(s.state, refusal(100));
    await completeSwitch(s.state, 200);
    expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
    // A refusal decided after the completion, committed before a second clear of the same switch.
    await recordFollowRefusalAt(s.state, refusal(300));
    await completeSwitch(s.state, 200);
    expect(s.state.followSnapshot({ force: true }).followRefusals?.map((r) => r.at)).toEqual([300]);
  });

  test("a refusal older than the last verified completion that reaches the lock late is dropped", async () => {
    const s = await setup();
    const { completeSwitch } = await import("./claude-handoff.js");
    const { recordFollowRefusalAt } = await import("./claude-follow.js");
    await completeSwitch(s.state, 200);
    await recordFollowRefusalAt(s.state, refusal(150));
    expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
    await recordFollowRefusalAt(s.state, refusal(250));
    expect(s.state.followSnapshot({ force: true }).followRefusals?.map((r) => r.at)).toEqual([250]);
    // The completion time is kept through any other follow write.
    expect(s.state.followSnapshot({ force: true }).switchCompletedAt).toBe(200);
  });

  test("an automatic switch that went through clears through its completion once, not again at settle", async () => {
    const s = await setup();
    const lines: string[] = [];
    const first = Date.now();
    await followAt(s, first, lines);
    const result = await followAt(s, first + 61_000, lines, () => []);
    expect(result.outcome).toBe("switched");
    const snap = s.state.followSnapshot({ force: true });
    expect(snap.followRefusals).toBeUndefined();
    expect(snap.switchCompletedAt).toBe(first + 61_000);
  });
});

describe("refusals cleared or kept by the other completion paths", () => {
  test("a relogin-required refusal for an account is cleared when that account's login is saved", async () => {
    const s = await setup();
    const { recordFollowRefusalAt, clearReloginRefusals } = await import("./claude-follow.js");
    const now = Date.now();
    await recordFollowRefusalAt(s.state, {
      at: now,
      from: H,
      to: T,
      kind: "relogin-required",
      reason: "target needs a new login.",
    });
    await recordFollowRefusalAt(s.state, {
      at: now + 1,
      from: H,
      to: T,
      kind: "locked",
      reason: "Claude Code is refreshing.",
    });
    await clearReloginRefusals(s.state, H, now + 2);
    expect(s.state.followSnapshot({ force: true }).followRefusals).toHaveLength(2);
    await clearReloginRefusals(s.state, T, now + 2);
    expect(s.state.followSnapshot({ force: true }).followRefusals?.map((r) => r.kind)).toEqual([
      "locked",
    ]);
  });

  test("an automatic child whose write grant is refused records a refusal of kind other", async () => {
    const s = await setup();
    const { claudeBackend } = await import("../../accounts-cli/backends/pool-claude.js");
    const backend = claudeBackend({
      grantAccess: (_env, mode) => {
        if (mode === "write") throw new Error("Claude Code's login can't be written here.");
        return s.fake.grant(mode);
      },
      handoff: s.deps,
    });
    await expect(
      backend.switchTo!(
        { id: T },
        { yes: true, ifExhausted: H, item: itemBindingKey(s.fake.grant("read").binding) }
      )
    ).rejects.toThrow(/refused/u);
    const recorded = s.state.followSnapshot({ force: true }).followRefusals;
    expect(recorded).toHaveLength(1);
    expect(recorded?.[0]).toMatchObject({ from: H, to: T, kind: "other" });
    expect(recorded?.[0]?.reason).toContain("can't be written here");
  });

  test("an already active T with nothing to write keeps the record", async () => {
    const s = await setup();
    const { recordFollowRefusalAt } = await import("./claude-follow.js");
    await runSwitch(s);
    await recordFollowRefusalAt(s.state, {
      at: Date.now() + 1_000,
      from: H,
      to: T,
      kind: "locked",
      reason: "Claude Code is refreshing.",
    });
    expect(await runSwitch(s)).toEqual(["target is already active."]);
    expect(s.state.followSnapshot({ force: true }).followRefusals).toHaveLength(1);
  });
});

describe("a manual facts-mismatch refusal names accounts by id", () => {
  test("switching by email records the resolved id as `to` and the held row as `from`", async () => {
    const s = await setup();
    const doc = JSON.parse(readFileSync(s.config, "utf8"));
    const rows = doc.subscriptionAccounts["native-anthropic"].accounts;
    for (const row of rows) row.identity.email = `${row.label}@example.invalid`;
    writeFileSync(s.config, JSON.stringify(doc));
    getAccountRegistry().invalidate();
    // claudish's sticky `active` names T, which is not the account in Claude Code's login.
    await s.state.setActive("native-anthropic", T);
    const { runClaudeHandoff } = await import("./claude-handoff.js");
    await expect(
      runClaudeHandoff({
        to: { selector: "target@example.invalid", yes: true },
        grant: s.fake.grant("write"),
        deps: { ...s.deps, checkFacts: mismatch },
      })
    ).rejects.toThrow(/does not match/u);
    const recorded = s.state.followSnapshot({ force: true }).followRefusals;
    expect(recorded?.[0]).toMatchObject({ from: H, to: T, kind: "facts-mismatch" });
  });

  test("a selector that names no single account records `to` as empty", async () => {
    const s = await setup();
    const { runClaudeHandoff } = await import("./claude-handoff.js");
    await expect(
      runClaudeHandoff({
        to: { selector: "nobody@example.invalid", yes: true },
        grant: s.fake.grant("write"),
        deps: { ...s.deps, checkFacts: mismatch },
      })
    ).rejects.toThrow();
    const recorded = s.state.followSnapshot({ force: true }).followRefusals;
    expect(recorded?.[0]).toMatchObject({ from: H, to: "", kind: "facts-mismatch" });
  });
});

describe("the stored and printed reason", () => {
  test("C0 and C1 control characters are removed before the reason is stored", () => {
    const out = withFollowRefusal(
      {},
      { at: 1, from: H, to: T, kind: "other", reason: "a\u001b[31mred\u0007 b\u009b2Jc\td\ne" }
    );
    expect(out.next.followRefusals?.[0]?.reason).toBe("a[31mred b2Jc d e");
  });
});

test("the report schema's refusal kinds come from the one list the state uses", async () => {
  const { allowanceReportSchema } = await import("./allowance-report-schema.js");
  const { FOLLOW_REFUSAL_KINDS } = await import("./follow-refusal-kinds.js");
  const kind = allowanceReportSchema.shape.switchBlocked.unwrap().unwrap().shape.kind;
  expect(kind.options).toEqual([...FOLLOW_REFUSAL_KINDS]);
});

describe("a refusal ordered by when it was decided", () => {
  test("refusal at 300, a duplicate at 200, then a completion at 250: the refusal at 300 stays", async () => {
    const s = await setup();
    const { completeSwitch } = await import("./claude-handoff.js");
    const { recordFollowRefusalAt } = await import("./claude-follow.js");
    const r = (at: number) => ({ at, from: H, to: T, kind: "other" as const, reason: "same" });
    await recordFollowRefusalAt(s.state, r(300));
    await recordFollowRefusalAt(s.state, r(200));
    expect(s.state.followSnapshot({ force: true }).followRefusals?.map((x) => x.at)).toEqual([300]);
    await completeSwitch(s.state, 250);
    expect(s.state.followSnapshot({ force: true }).followRefusals?.map((x) => x.at)).toEqual([300]);
  });

  test("refusals that reach the lock out of order are kept in the order they were decided", async () => {
    const s = await setup();
    const { recordFollowRefusalAt } = await import("./claude-follow.js");
    const r = (at: number, reason: string) => ({
      at,
      from: H,
      to: T,
      kind: "other" as const,
      reason,
    });
    await recordFollowRefusalAt(s.state, r(300, "b"));
    await recordFollowRefusalAt(s.state, r(200, "a"));
    expect(s.state.followSnapshot({ force: true }).followRefusals?.map((x) => x.reason)).toEqual([
      "a",
      "b",
    ]);
  });

  test("an automatic refusal whose settlement waits past a completion is dropped", async () => {
    const s = await setup();
    const { completeSwitch } = await import("./claude-handoff.js");
    const base = Date.now();
    let clock = base;
    let fired = false;
    const real = s.state.commitFollow.bind(s.state);
    s.state.commitFollow = (async (fn: Parameters<typeof real>[0]) => {
      // The settlement of the refused follow: another switch completes before it reaches the lock.
      const probe = fn(s.state.followSnapshot({ force: true }));
      if (!fired && probe.lastFollow?.outcome === "refused") {
        fired = true;
        clock = base + 100;
        await completeSwitch(s.state, base + 50);
      }
      return real(fn);
    }) as typeof s.state.commitFollow;
    const result = await runClaudeFollow(
      {
        grant: s.fake.grant("write"),
        from: H,
        to: T,
        item: itemBindingKey(s.fake.grant("read").binding),
      },
      { ...s.deps, checkFacts: mismatch, now: () => clock, logLine: () => {} }
    );
    expect(fired).toBe(true);
    expect(result.outcome).toBe("refused");
    const snap = s.state.followSnapshot({ force: true });
    expect(snap.followRefusals).toBeUndefined();
    expect(snap.switchCompletedAt).toBe(base + 50);
  });
});

describe("a saved login and the relogin-required refusals about it", () => {
  test("the save is recorded with no entry to clear, and orders later arrivals by their time", async () => {
    const s = await setup();
    const { recordFollowRefusalAt, clearReloginRefusals } = await import("./claude-follow.js");
    const relogin = (at: number) => ({
      at,
      from: H,
      to: T,
      kind: "relogin-required" as const,
      reason: `target needs a new login (${at}).`,
    });
    await clearReloginRefusals(s.state, T, 200);
    // About the login the save replaced: decided before the save, arriving after it.
    await recordFollowRefusalAt(s.state, relogin(150));
    expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
    // About the new login: decided after the save.
    await recordFollowRefusalAt(s.state, relogin(250));
    // A delayed save that happened before that refusal never clears it.
    await clearReloginRefusals(s.state, T, 220);
    expect(s.state.followSnapshot({ force: true }).followRefusals?.map((r) => r.at)).toEqual([250]);
  });
});

describe("what an early refusal records and logs", () => {
  test("an --if-exhausted source that is no account id is recorded as no account", async () => {
    const s = await setup();
    const { claudeBackend } = await import("../../accounts-cli/backends/pool-claude.js");
    const backend = claudeBackend({
      grantAccess: (_env, mode) => {
        if (mode === "write") throw new Error("Claude Code's login can't be written here.");
        return s.fake.grant(mode);
      },
      handoff: s.deps,
    });
    await expect(
      backend.switchTo!(
        { id: T },
        {
          yes: true,
          ifExhausted: "held@example.invalid",
          item: itemBindingKey(s.fake.grant("read").binding),
        }
      )
    ).rejects.toThrow(/refused/u);
    const recorded = s.state.followSnapshot({ force: true }).followRefusals;
    expect(recorded?.[0]).toMatchObject({ from: "", to: T, kind: "other" });
  });

  test("the debug line carries the stored reason, one line", async () => {
    const s = await setup();
    const { recordFollowRefusalAt } = await import("./claude-follow.js");
    const lines: string[] = [];
    await recordFollowRefusalAt(
      s.state,
      { at: Date.now(), from: H, to: T, kind: "other", reason: "first\nsecond\u0007" },
      (line) => lines.push(line)
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    expect(lines[0]).not.toContain("\u0007");
    expect(lines[0]).toContain("first second");
  });
});

describe("a switch whose config write failed after Claude Code's item took T", () => {
  test("is not recorded as switching blocked; the result says the next switch repairs it", async () => {
    const s = await setup();
    const { claudeCodeGlobalConfigPath } = await import("../claude-code-facts.js");
    const lock = `${claudeCodeGlobalConfigPath(s.env)}.lock`;
    mkdirSync(lock);
    try {
      const result = await followAt(s, Date.now(), [], () => []);
      expect(result.outcome).toBe("refused");
      expect(result.reason).toMatch(/^Claude Code still shows .*Run this again/u);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
    expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
  });
});

describe("round three: decision times on every path", () => {
  test("a grant refusal is recorded at the time handed in, before any wait", async () => {
    const s = await setup();
    const { completeSwitch } = await import("./claude-handoff.js");
    const { refuseFollowBeforeStart } = await import("./claude-follow.js");
    await completeSwitch(s.state, 200);
    // Decided at 100, recorded after the completion at 200: dropped.
    await refuseFollowBeforeStart({ from: H, to: T }, new Error("no grant"), {
      state: s.state,
      configPath: s.deps.configPath,
      at: 100,
    });
    expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
  });

  test("a delayed settlement never moves lastFollow back", async () => {
    const s = await setup();
    const base = Date.now();
    let fired = false;
    const real = s.state.commitFollow.bind(s.state);
    s.state.commitFollow = (async (fn: Parameters<typeof real>[0]) => {
      const probe = fn(s.state.followSnapshot({ force: true }));
      if (!fired && probe.lastFollow?.outcome === "refused") {
        fired = true;
        // A newer follow settled first.
        await real((current) => ({
          ...current,
          lastFollow: { at: base + 500, from: T, to: H, outcome: "switched", item: "k" },
        }));
      }
      return real(fn);
    }) as typeof s.state.commitFollow;
    await followAt(s, base, []);
    expect(fired).toBe(true);
    expect(s.state.followSnapshot({ force: true }).lastFollow?.at).toBe(base + 500);
  });

  test("the approvals run after the claim, and a skipped follow does not run them", async () => {
    const s = await setup();
    const seen: boolean[] = [];
    const run = (clock: number) =>
      runClaudeFollow(
        {
          grant: s.fake.grant("write"),
          from: H,
          to: T,
          item: itemBindingKey(s.fake.grant("read").binding),
        },
        {
          ...s.deps,
          checkFacts: mismatch,
          now: () => clock,
          logLine: () => {},
          beforeSwitch: async () => {
            seen.push(s.state.followSnapshot({ force: true }).follow !== undefined);
            return {};
          },
        }
      );
    const first = Date.now();
    await run(first);
    // Within the 60 s spacing: skipped before any claim.
    const second = await run(first + 1_000);
    expect(second.outcome).toBe("skipped");
    expect(seen).toEqual([true]);
  });
});

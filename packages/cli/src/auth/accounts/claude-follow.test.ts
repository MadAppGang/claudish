/**
 * Automatic follow, the child's side: `claudish switch claude --id <T>
 * --if-exhausted <H> --item <key>` runs the switch with no confirmation only
 * when every condition still holds, and only the one process that takes the
 * follow claim switches. Its outcome is one JSON line; exit 0 switched or
 * skipped, 1 refused, 3 unknown, and an unknown outcome suspends the follow.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";
import { realProcessIdentity } from "./switcher.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});
// Restored at the end: one Bun process runs every test file.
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
const { EXPECTED_NEXT_MAX_AGE_MS, writeExpectedNext } = await import("./forecast-expectation.js");
const { readLedger } = await import("./ledger/ledger-reader.js");
const { flushUsageLedger } = await import("./ledger/ledger-writer.js");
const scratch = mkdtempSync(join(tmpdir(), "claudish-follow-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");

const { accountsCli } = await import("../../accounts-cli/run.js");
const { claudeBackend } = await import("../../accounts-cli/backends/pool-claude.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { withClaudeCodeLocks } = await import("../claude-code-credentials.js");
const { claudeCodeLockLedger } = await import("./claude-handoff.js");
const { H, T, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeOwnership } = await import("./claude-ownership.js");
const { followDecision, itemBindingKey } = await import("./claude-follow.js");
const { getAccountRegistry } = await import("./registry.js");
const { resetAccountPoolsForTests } = await import("./pool.js");
const { setStateStoreForTests } = await import("./state-store.js");
type FollowFacts = import("./claude-follow.js").FollowFacts;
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

// ---------------------------------------------------------------------------
// followDecision: pure
// ---------------------------------------------------------------------------

const NOW = 1_800_000_000_000;

function facts(change: Partial<FollowFacts> = {}): FollowFacts {
  return {
    now: NOW,
    follow: undefined,
    accounts: 2,
    noticeAccepted: true,
    item: { expected: "key", actual: "key" },
    state: { readable: true, handoffOpen: false },
    from: H,
    held: { id: H, exhaustedUntil: NOW + 60_000 },
    target: {
      id: T,
      holder: "claudish",
      enabled: true,
      needsReauth: false,
      overThreshold: false,
    },
    claimLive: false,
    ...change,
  };
}

const target = (change: Partial<NonNullable<FollowFacts["target"]>>) => ({
  ...(facts().target as NonNullable<FollowFacts["target"]>),
  ...change,
});

describe("followDecision", () => {
  test("every condition holds: follow", () => {
    expect(followDecision(facts())).toEqual({ kind: "follow" });
    expect(followDecision(facts({ follow: "on" }))).toEqual({ kind: "follow" });
  });

  test("REQ-9: follow at either held window's maximum, but not below it or without it", () => {
    for (const slot of ["5h", "7d"] as const) {
      const maximum = slot === "5h" ? 0.75 : 0.6;
      const heldAt = (usedFraction: number) => ({
        id: H,
        usage: {
          observedAt: NOW,
          windows: [{ slot, displayId: slot, usedFraction, resetAt: NOW + 60_000 }],
        },
      });
      const maxUsageByWindow = { [slot]: maximum };
      const atMaximum = { ...heldAt(maximum), maxUsageByWindow };
      const belowMaximum = { ...heldAt(maximum - 0.01), maxUsageByWindow };

      expect(followDecision(facts({ held: atMaximum }))).toEqual({ kind: "follow" });
      for (const held of [belowMaximum, heldAt(maximum)]) {
        const decision = followDecision(facts({ held }));
        expect(decision.kind).toBe("skip");
        if (decision.kind === "skip") {
          expect(decision.reason).toContain("is neither exhausted nor at its maximum");
        }
      }
    }
  });

  const skips: [string, Partial<FollowFacts>, RegExp][] = [
    ["follow off", { follow: "off" }, /off/],
    ["one account", { accounts: 1 }, /two/],
    ["notice not accepted", { noticeAccepted: false }, /notice/],
    ["another item", { item: { expected: "key", actual: "other" } }, /another/],
    ["state unreadable", { state: { readable: false, handoffOpen: false } }, /read/],
    [
      "suspended",
      {
        state: {
          readable: true,
          handoffOpen: false,
          followSuspended: { at: NOW - 1, reason: "x" },
        },
      },
      /suspended/,
    ],
    ["a switch open", { state: { readable: true, handoffOpen: true } }, /open/],
    ["no held row", { held: null }, /holds/],
    ["H is not the held row", { held: { id: T, exhaustedUntil: NOW + 1 } }, /holds/],
    ["H not exhausted", { held: { id: H } }, /is neither exhausted nor at its maximum$/],
    [
      "H's reset passed",
      { held: { id: H, exhaustedUntil: NOW } },
      /is neither exhausted nor at its maximum$/,
    ],
    ["no such T", { target: null }, /no Claude account/],
    ["T held by Claude Code", { target: target({ holder: "claude-code" }) }, /claudish holds/],
    ["T holder unknown", { target: target({ holder: "unknown" }) }, /claudish holds/],
    ["T disabled", { target: target({ enabled: false }) }, /disabled/],
    ["T needs a login", { target: target({ needsReauth: true }) }, /login/],
    ["T exhausted", { target: target({ exhaustedUntil: NOW + 1 }) }, /exhausted/],
    ["T over threshold", { target: target({ overThreshold: true }) }, /threshold/],
    [
      "followed 30 s ago",
      {
        state: {
          readable: true,
          handoffOpen: false,
          lastFollow: { at: NOW - 30_000, from: T, to: H, outcome: "switched" },
        },
      },
      /60 s/,
    ],
    [
      "a live claim",
      {
        claimLive: true,
        state: {
          readable: true,
          handoffOpen: false,
          follow: {
            id: "c",
            from: H,
            to: T,
            item: "key",
            pid: 1,
            lstart: "x",
            startedAt: NOW - 1_000,
          },
        },
      },
      /another follow/,
    ],
  ];
  for (const [name, change, reason] of skips) {
    test(`${name}: skip`, () => {
      const decision = followDecision(facts(change));
      expect(decision.kind).toBe("skip");
      expect(decision.kind === "skip" ? decision.reason : "").toMatch(reason);
    });
  }

  test("a claim older than 60 s, or of a process that has ended, does not stop a follow", () => {
    const claim = {
      id: "c",
      from: H,
      to: T,
      item: "key",
      pid: 1,
      lstart: "x",
      startedAt: NOW - 61_000,
    };
    const state = { readable: true, handoffOpen: false, follow: claim };
    expect(followDecision(facts({ claimLive: true, state }))).toEqual({ kind: "follow" });
    const fresh = { ...state, follow: { ...claim, startedAt: NOW - 1_000 } };
    expect(followDecision(facts({ claimLive: false, state: fresh }))).toEqual({ kind: "follow" });
  });

  test("a follow more than 60 s ago does not stop the next", () => {
    const state = {
      readable: true,
      handoffOpen: false,
      lastFollow: { at: NOW - 61_000, from: T, to: H, outcome: "switched" as const },
    };
    expect(followDecision(facts({ state }))).toEqual({ kind: "follow" });
  });
});

// ---------------------------------------------------------------------------
// switch claude --if-exhausted, over FakeClaudeCodeItem
// ---------------------------------------------------------------------------

async function setup(opts: Parameters<typeof switchSetup>[0] = {}): Promise<Setup> {
  const s = await switchSetup(opts);
  setups.push(s);
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  getAccountRegistry().invalidate();
  resetAccountPoolsForTests();
  return s;
}

const heldRef = { provider: "native-anthropic" as const, id: H, label: "held" };
const targetRef = { provider: "native-anthropic" as const, id: T, label: "target" };

async function exhaust(s: Setup, ref = heldRef): Promise<void> {
  await s.state.markExhausted(ref, Date.now() + 3_600_000);
}

function keyOf(s: Setup): string {
  return itemBindingKey(s.fake.grant("read").binding);
}

async function follow(s: Setup, args: { from?: string; to?: string; item?: string } = {}) {
  const result = await accountsCli(
    [
      "switch",
      "claude",
      "--id",
      args.to ?? T,
      "--if-exhausted",
      args.from ?? H,
      "--item",
      args.item ?? keyOf(s),
    ],
    {
      backendFor: async () =>
        claudeBackend({ grantAccess: (_env, mode) => s.fake.grant(mode), handoff: s.deps }),
      terminal: { stdinTTY: false, stdoutTTY: false },
    }
  );
  const json = result.stdout.length === 1 ? JSON.parse(result.stdout[0] as string) : null;
  return { ...result, json };
}

function holder(s: Setup, ref = targetRef) {
  return claudeOwnership(s.state.ownershipSnapshot({ force: true }), ref).kind;
}

const itemAccess = (s: Setup) =>
  (s.fake.item()?.claudeAiOauth as Record<string, unknown> | undefined)?.accessToken;

describe("switch claude --if-exhausted", () => {
  test("a switch records what the latest forecast expected next", async () => {
    const s = await setup();
    await exhaust(s);
    const env = s.deps.env ?? {};
    // The forecast drawn a minute ago expected H then account C, not T.
    const C = "cccccccccccc";
    writeExpectedNext(env, { at: Date.now() - 60_000, from: H, next: C });
    const result = await follow(s);
    expect(result.json).toMatchObject({ outcome: "switched", to: T });
    const read = s.state.followSnapshot({ force: true });
    expect(read.lastFollow).toMatchObject({ to: T, outcome: "switched", expected: C });
  });

  test("a switch stamps the new active account's activeAt and logs its item login in this env's ledger", async () => {
    const s = await setup();
    await exhaust(s);
    const before = Date.now();
    await follow(s);
    const provider = s.state.read().state.providers["native-anthropic"];
    expect(provider?.active).toBe(T);
    expect(provider?.activeAt).toBeGreaterThanOrEqual(before);
    await flushUsageLedger();
    const rows = await readLedger({ sinceMs: before - 1, source: "raw", env: s.deps.env ?? {} });
    expect(rows.rows.some((r) => r.kind === "item-login" && r.cause === "switch")).toBe(true);
  });

  test("a manual switch records one outcome from the held account, and none when the target already holds", async () => {
    const s = await setup();
    const env = s.deps.env ?? {};
    const manual = () =>
      accountsCli(["switch", "claude", "--id", T, "--yes"], {
        backendFor: async () =>
          claudeBackend({ grantAccess: (_env, mode) => s.fake.grant(mode), handoff: s.deps }),
        terminal: { stdinTTY: false, stdoutTTY: false },
      });
    const outcomes = async () => {
      await flushUsageLedger();
      return (await readLedger({ sinceMs: 0, source: "raw", env })).rows.filter(
        (r) => r.kind === "outcome"
      );
    };
    const first = await manual();
    expect(first.exitCode).toBe(0);
    expect(await outcomes()).toEqual([
      expect.objectContaining({ kind: "outcome", from: H, to: T, switchKind: "manual" }),
    ]);
    await manual();
    expect(await outcomes()).toHaveLength(1);
  });

  test("an expectation drawn from another account than the one switched off says nothing", async () => {
    const s = await setup();
    await exhaust(s);
    const env = s.deps.env ?? {};
    // The forecast started on T (not H, the account the follow moves off).
    writeExpectedNext(env, { at: Date.now() - 60_000, from: T, next: "cccccccccccc" });
    await follow(s);
    expect(s.state.followSnapshot({ force: true }).lastFollow?.expected).toBeUndefined();
    await flushUsageLedger();
    const [out] = (await readLedger({ sinceMs: 0, source: "raw", env })).rows.filter(
      (r) => r.kind === "outcome"
    );
    expect(out).toMatchObject({ kind: "outcome", expectedMatched: null });
  });

  test("a manual switch asks the live session that owns the switching, and reports its refusal", async () => {
    const s = await setup();
    // A live lease held by another process (pid 1 always runs).
    await s.state.commitSwitcher((current) => ({
      ...current,
      switcher: {
        pid: 1,
        lstart: realProcessIdentity.start(1) ?? "",
        kind: "autoswitch",
        session: "other screen",
        since: Date.now(),
        renewedAt: Date.now(),
      },
    }));
    // The owner: takes the request this command writes and answers it with a refusal.
    let asked: { kind: string; accountId?: string } | undefined;
    const owner = (async () => {
      for (let i = 0; i < 200 && asked === undefined; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const waiting = s.state.switcherSnapshot({ force: true }).switchRequests ?? [];
        const request = waiting[0];
        if (!request) continue;
        asked = request;
        await s.state.commitSwitcher((current) => ({
          ...current,
          switchRequests: [],
          requestOutcomes: [
            ...(current.requestOutcomes ?? []),
            { id: request.id, outcome: "refused", reason: "the target is locked", at: Date.now() },
          ],
        }));
      }
    })();
    const result = await accountsCli(["switch", "claude", "--id", T, "--yes"], {
      backendFor: async () =>
        claudeBackend({ grantAccess: (_env, mode) => s.fake.grant(mode), handoff: s.deps }),
      terminal: { stdinTTY: false, stdoutTTY: false },
    });
    await owner;
    expect(asked).toMatchObject({ kind: "use", accountId: T });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.join("\n")).toContain("other screen did not switch to");
    expect(result.stderr.join("\n")).toContain("the target is locked");
    // Nothing was written behind the owner: T is still claudish's.
    expect(holder(s)).toBe("claudish");
  });

  test("with no fresh forecast the switch records no expectation", async () => {
    const s = await setup();
    await exhaust(s);
    writeExpectedNext(s.deps.env ?? {}, {
      at: Date.now() - EXPECTED_NEXT_MAX_AGE_MS - 60_000,
      from: H,
      next: T,
    });
    await follow(s);
    expect(s.state.followSnapshot({ force: true }).lastFollow?.expected).toBeUndefined();
  });

  test("H exhausted: switched, exit 0, T is Claude Code's, the claim is released", async () => {
    const s = await setup();
    await exhaust(s);
    const result = await follow(s);
    expect(result.stderr).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ outcome: "switched", from: H, to: T });
    expect(holder(s)).toBe("claude-code");
    const read = s.state.followSnapshot({ force: true });
    expect(read.follow).toBeUndefined();
    expect(read.lastFollow).toMatchObject({ from: H, to: T, outcome: "switched" });
    expect(read.followSuspended).toBeUndefined();
  });

  test("another session owns the switching: skipped, exit 0, nothing written", async () => {
    const s = await setup();
    await exhaust(s);
    // A live process that is neither this one nor its parent holds the switcher lease.
    const other = Bun.spawn(["sleep", "30"], {
      stdout: "ignore",
      stderr: "ignore",
      env: { PATH: process.env.PATH ?? "" },
    });
    try {
      const lstart = realProcessIdentity.start(other.pid) ?? "";
      await s.state.commitSwitcher((current) => ({
        ...current,
        switcher: {
          pid: other.pid,
          lstart,
          kind: "autoswitch",
          session: "main:claude",
          since: Date.now(),
          renewedAt: Date.now(),
        },
      }));
      const before = s.fake.raw();
      const result = await follow(s);
      expect(result.exitCode).toBe(0);
      expect(result.json).toMatchObject({
        outcome: "skipped",
        reason: "main:claude switches accounts",
      });
      expect(s.fake.raw()).toBe(before);
      expect(holder(s)).toBe("claudish");
      // Once it has gone, this process switches as before.
      other.kill();
      await other.exited;
      expect((await follow(s)).json).toMatchObject({ outcome: "switched" });
    } finally {
      other.kill();
    }
  });

  test("H climbing 0.97 → 0.98 → 0.99 of its week: the switch child moves Claude Code's login to T at 0.99", async () => {
    const s = await setup();
    const reading = async (used: number) =>
      s.state.recordUsage(heldRef, {
        observedAt: Date.now(),
        windows: [
          { slot: "7d", displayId: "7d", usedFraction: used, resetAt: Date.now() + 3_600_000 },
        ],
      });
    const before = s.fake.raw();
    for (const used of [0.97, 0.98]) {
      await reading(used);
      const result = await follow(s);
      expect(result.exitCode).toBe(0);
      expect(result.json).toMatchObject({ outcome: "skipped" });
      expect(s.fake.raw()).toBe(before);
    }
    await reading(0.99);
    const result = await follow(s);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ outcome: "switched", from: H, to: T, why: "threshold" });
    expect(holder(s)).toBe("claude-code");
    expect(s.fake.raw()).not.toBe(before);
    expect(s.state.followSnapshot({ force: true }).lastFollow).toMatchObject({
      outcome: "switched",
      from: H,
      to: T,
      why: "threshold",
      window: "week",
    });
  });

  test("H not exhausted: skipped, exit 0, nothing written", async () => {
    const s = await setup();
    const before = s.fake.raw();
    const result = await follow(s);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ outcome: "skipped" });
    expect(result.json.reason).toMatch(/is neither exhausted nor at its maximum$/);
    expect(s.fake.raw()).toBe(before);
    expect(holder(s)).toBe("claudish");
    expect(s.fake.calls.some((call) => call.op === "add-generic-password")).toBe(false);
  });

  test("another item: skipped", async () => {
    const s = await setup();
    await exhaust(s);
    const result = await follow(s, { item: "0000000000000000" });
    expect(result.exitCode).toBe(0);
    expect(result.json.reason).toMatch(/another/);
    expect(holder(s)).toBe("claudish");
  });

  test("the owned-accounts notice not accepted: skipped, no prompt", async () => {
    const s = await setup();
    await exhaust(s);
    const doc = JSON.parse(readFileSync(s.config, "utf8"));
    delete doc.subscriptionAccounts["native-anthropic"].noticeAcceptedAt;
    writeFileSync(s.config, JSON.stringify(doc));
    getAccountRegistry().invalidate();
    s.deps.confirm = async () => {
      throw new Error("the follow asked a question");
    };
    const result = await follow(s);
    expect(result.exitCode).toBe(0);
    expect(result.json.reason).toMatch(/notice/);
    expect(holder(s)).toBe("claudish");
  });

  test("follow off: skipped", async () => {
    const s = await setup();
    await exhaust(s);
    const doc = JSON.parse(readFileSync(s.config, "utf8"));
    doc.subscriptionAccounts["native-anthropic"].follow = "off";
    writeFileSync(s.config, JSON.stringify(doc));
    getAccountRegistry().invalidate();
    const result = await follow(s);
    expect(result.json.reason).toMatch(/off/);
    expect(holder(s)).toBe("claudish");
  });

  test("Claude Code's locks held past the wait: refused, exit 1, not suspended", async () => {
    const s = await setup();
    await exhaust(s);
    const grant = s.fake.grant("write");
    await withClaudeCodeLocks(
      grant,
      grant.binding,
      { firstWaitMs: 0, laterWaitMs: 0, ledger: claudeCodeLockLedger(s.state) },
      async (hold) => {
        hold.leaveLocks();
      }
    );
    const result = await follow(s);
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({ outcome: "refused", from: H, to: T });
    expect(holder(s)).toBe("claudish");
    const read = s.state.followSnapshot({ force: true });
    expect(read.follow).toBeUndefined();
    expect(read.lastFollow?.outcome).toBe("refused");
    expect(read.followSuspended).toBeUndefined();
  });

  test("the item was created by the write: unknown, exit 3, the follow is suspended", async () => {
    const s = await setup({ beforeWrite: (fake) => fake.setItem(null) });
    await exhaust(s);
    const result = await follow(s);
    expect(result.exitCode).toBe(3);
    expect(result.json).toMatchObject({ outcome: "unknown" });
    expect(result.stderr.join("\n")).toContain("claudish switch claude");
    const read = s.state.followSnapshot({ force: true });
    expect(read.follow).toBeUndefined();
    expect(read.lastFollow?.outcome).toBe("unknown");
    expect(read.followSuspended?.reason).toBeTruthy();
  });

  test("suspended: the next follow is skipped and writes nothing", async () => {
    const s = await setup();
    await exhaust(s);
    await s.state.commitFollow(() => ({ followSuspended: { at: Date.now(), reason: "test" } }));
    const before = s.fake.raw();
    const result = await follow(s);
    expect(result.exitCode).toBe(0);
    expect(result.json.reason).toMatch(/suspended/);
    expect(s.fake.raw()).toBe(before);
  });

  test("a live claim of another process: skipped; an ended one's claim is replaced", async () => {
    const s = await setup();
    await exhaust(s);
    s.fake.processes.set(4242, "Mon Dec  1 00:00:42 2026");
    const claim = {
      id: "other",
      from: H,
      to: T,
      item: keyOf(s),
      pid: 4242,
      lstart: "Mon Dec  1 00:00:42 2026",
      startedAt: Date.now(),
    };
    await s.state.commitFollow(() => ({ follow: claim }));
    const live = await follow(s);
    expect(live.json.reason).toMatch(/another follow/);
    expect(holder(s)).toBe("claudish");

    s.fake.endProcess(4242);
    const after = await follow(s);
    expect(after.json.outcome).toBe("switched");
    expect(holder(s)).toBe("claude-code");
  });

  test("another process takes the claim after the checks: skipped, nothing written", async () => {
    const s = await setup();
    await exhaust(s);
    s.fake.processes.set(4242, "Mon Dec  1 00:00:42 2026");
    const original = s.state.commitFollow.bind(s.state);
    let raced = false;
    s.state.commitFollow = async (change, opts) => {
      if (!raced) {
        raced = true;
        await original(() => ({
          follow: {
            id: "racer",
            from: H,
            to: T,
            item: keyOf(s),
            pid: 4242,
            lstart: "Mon Dec  1 00:00:42 2026",
            startedAt: Date.now(),
          },
        }));
      }
      return original(change, opts);
    };
    const before = s.fake.raw();
    const result = await follow(s);
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ outcome: "skipped", reason: "another follow is running" });
    expect(s.fake.raw()).toBe(before);
    expect(s.state.followSnapshot({ force: true }).follow?.id).toBe("racer");
  });

  test("a condition lost while T's record is read under the gates stops the switch", async () => {
    const s = await setup();
    await exhaust(s);
    const read = s.store.read.bind(s.store);
    let reads = 0;
    s.store.read = async (...args: Parameters<typeof read>) => {
      // The first read of T's record is step 3's, the second is under the gates.
      if (args[0].id === T && ++reads === 2) {
        const doc = JSON.parse(readFileSync(s.config, "utf8"));
        doc.subscriptionAccounts["native-anthropic"].follow = "off";
        writeFileSync(s.config, JSON.stringify(doc));
      }
      return read(...args);
    };
    const before = s.fake.raw();
    const result = await follow(s);
    expect(result.json).toMatchObject({ outcome: "skipped", reason: "automatic follow is off" });
    expect(s.fake.raw()).toBe(before);
    expect(holder(s)).toBe("claudish");
    expect(s.state.followSnapshot({ force: true }).follow).toBeUndefined();
  });

  test("two followers at once: one switches, the other is skipped", async () => {
    const s = await setup();
    await exhaust(s);
    const results = await Promise.all([follow(s), follow(s)]);
    const outcomes = results.map((r) => r.json?.outcome).sort();
    expect(outcomes).toEqual(["skipped", "switched"]);
    expect(holder(s)).toBe("claude-code");
    expect(s.fake.calls.filter((call) => call.op === "add-generic-password")).toHaveLength(1);
  });

  test("no flapping: straight back to H is skipped while H is exhausted, and within 60 s", async () => {
    const s = await setup();
    await exhaust(s);
    expect((await follow(s)).json.outcome).toBe("switched");
    const written = s.fake.raw();
    await exhaust(s, targetRef);
    const back = await follow(s, { from: T, to: H });
    expect(back.json.outcome).toBe("skipped");
    expect(itemAccess(s)).toBeTruthy();
    expect(s.fake.raw()).toBe(written);
  });
});

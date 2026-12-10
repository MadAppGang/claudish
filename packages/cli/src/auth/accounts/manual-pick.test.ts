/**
 * The account the user chose by hand stays in Claude Code's login while it serves: no return to a
 * higher account in the priority order moves it, in the live view, the follow child or the
 * proxy's trigger. A spent pick is still left (limit, maximum, threshold), and any switch claudish
 * makes on its own clears the pick. The forecast starts from it the same way. The pick is kept in
 * `state.json` and survives every writer.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const ENV_KEYS = [
  "HOME",
  "CLAUDISH_ACCOUNTS_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, beforeEach, describe, expect, test } = await import("bun:test");
const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-manual-pick-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { followDecision, liveFollowStep } = await import("./claude-follow.js");
const { followTriggerDecision } = await import("./claude-follow-trigger.js");
const { StateStore, withSwitchCompleted } = await import("./state-store.js");
const { recordManualPick } = await import("./manual-pick.js");
const { selectAccount } = await import("./policy.js");
type FollowFacts = import("./claude-follow.js").FollowFacts;
type UsageSnapshot = import("./types.js").UsageSnapshot;

afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const NOW = 1_800_000_000_000;
const H = "hhhhhhhhhhhh";
const T = "tttttttttttt";
const L = "llllllllllll";

const usage = (used: number): UsageSnapshot => ({
  observedAt: NOW,
  windows: [{ slot: "7d", displayId: "7d", usedFraction: used, resetAt: NOW + 3_600_000 }],
});
/** H still serves: half its week used. */
const serving = { id: H, usage: usage(0.5) };
/** H at its weekly limit. */
const spent = { id: H, usage: usage(1) };

describe("the live view's step", () => {
  const live = (held: typeof serving, manualPick?: string | null) =>
    liveFollowStep({
      now: NOW,
      setting: "on",
      accounts: 3,
      suspended: false,
      held,
      target: L,
      wanted: T,
      ...(manualPick !== undefined ? { manualPick } : {}),
    });

  test("the held account is the user's pick and a higher one can serve: wait", () => {
    const step = live(serving, H);
    expect(step.kind).toBe("wait");
  });

  test("the pick is spent: it switches away, for its limit", () => {
    expect(live(spent, H)).toMatchObject({ kind: "switch", from: H, to: L, why: "limit" });
  });

  test("no pick: the return to the higher account happens as before", () => {
    expect(live(serving)).toEqual({ kind: "switch", from: H, to: T, why: "return" });
    expect(live(serving, null)).toEqual({ kind: "switch", from: H, to: T, why: "return" });
  });

  test("a pick that is not the held account blocks nothing", () => {
    expect(live(serving, L)).toEqual({ kind: "switch", from: H, to: T, why: "return" });
  });
});

describe("the follow child and the proxy's trigger", () => {
  const facts = (state: FollowFacts["state"], held = serving): FollowFacts => ({
    now: NOW,
    follow: undefined,
    accounts: 2,
    noticeAccepted: true,
    item: { expected: "key", actual: "key" },
    state,
    from: H,
    held,
    // T refills in the same hour as H: the priority order puts T ahead.
    target: {
      id: T,
      holder: "claudish",
      enabled: true,
      needsReauth: false,
      overThreshold: false,
      usage: usage(0.2),
    },
    claimLive: false,
    priority: [T, H],
  });
  const pick = { readable: true, handoffOpen: false, manualPick: { id: H, at: NOW - 60_000 } };

  test("the child does not return from the pick, and still leaves a spent one", () => {
    expect(followDecision(facts({ readable: true, handoffOpen: false }))).toEqual({
      kind: "follow",
    });
    expect(followDecision(facts(pick)).kind).toBe("skip");
    expect(followDecision(facts(pick, spent))).toEqual({ kind: "follow" });
  });

  test("the proxy's trigger starts no return from the pick", () => {
    const trigger = (state: object, held = serving) =>
      followTriggerDecision({
        now: NOW,
        rejected: false,
        storeLease: true,
        held,
        to: T,
        toUsage: usage(0.2),
        setting: "on",
        accounts: 2,
        state,
        priority: [T, H],
      });
    expect(trigger({})).toBe(true);
    expect(trigger({ manualPick: { id: H, at: NOW } })).toBe(false);
    expect(trigger({ manualPick: { id: H, at: NOW } }, spent)).toBe(true);
  });
});

describe("the forecast's fill keeps the pick", () => {
  // H, the pick, refills in 4 days; T, ahead in the switching order, in 20 hours.
  const weekly = (used: number, inHours: number): UsageSnapshot => ({
    observedAt: NOW,
    windows: [
      {
        slot: "7d",
        displayId: "7d",
        usedFraction: used,
        resetAt: NOW + inHours * 3_600_000,
        lengthMinutes: 7 * 1440,
      },
    ],
  });
  const candidates = (heldUsed: number) => [
    {
      ref: { provider: "native-anthropic" as const, id: H, label: H },
      order: 0,
      enabled: true,
      usage: weekly(heldUsed, 96),
      usageFailed: false,
      isActive: true,
    },
    {
      ref: { provider: "native-anthropic" as const, id: T, label: T },
      order: 1,
      enabled: true,
      usage: weekly(0.2, 20),
      usageFailed: false,
      isActive: false,
    },
  ];
  const chosen = (heldUsed: number, keep?: string) => {
    const r = selectAccount(candidates(heldUsed), {
      now: NOW,
      priority: [T, H],
      stayWhenAllOver: true,
      ...(keep ? { keep } : {}),
    });
    return r.kind === "selected" ? r.candidate.ref.id : null;
  };

  test("while the pick is in use and serves, the fill stays on it", () => {
    expect(chosen(0.5, H)).toBe(H);
  });

  test("a spent pick is left; without a pick the order decides", () => {
    expect(chosen(0.995, H)).toBe(T);
    expect(chosen(0.5)).toBe(T);
  });
});

describe("state.json", () => {
  let dir = "";
  let path = "";
  let lockPath = "";
  beforeEach(() => {
    dir = mkdtempSync(join(scratch, "case-"));
    path = join(dir, "state.json");
    lockPath = join(dir, "state.lock");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const store = () => new StateStore({ path, lockPath });

  test("a recorded pick reads back and survives an overlay write and a follow write", async () => {
    await recordManualPick(store(), H, NOW);
    expect(store().followSnapshot({ force: true }).manualPick).toEqual({ id: H, at: NOW });
    await store().markExhausted({ provider: "native-anthropic", id: T, label: "t" }, NOW + 1);
    await store().commitFollow((current) => current);
    expect(store().followSnapshot({ force: true }).manualPick).toEqual({ id: H, at: NOW });
    const raw = JSON.parse(readFileSync(path, "utf8"));
    expect(raw.providers["native-anthropic"].manualPick).toEqual({ id: H, at: NOW });
  });

  test("a switch claudish makes on its own clears the pick; one the user makes sets it", () => {
    const picked = { manualPick: { id: H, at: NOW - 1 } };
    expect(withSwitchCompleted(picked, NOW).manualPick).toBeUndefined();
    expect(withSwitchCompleted(picked, NOW, T).manualPick).toEqual({ id: T, at: NOW });
  });
});

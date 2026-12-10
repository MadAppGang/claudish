/**
 * claudish approves every ordered pair of the Claude pool's accounts in Claude Code's config file,
 * so a session never stops at "This session belongs to another account": when automatic switching
 * is on, before each switch. Claude Code's binary is never read. Anything that stops it (a missing
 * or unparseable file, a held lock) is one debug line and nothing else: the switch is never
 * blocked, and Claude Code then asks, as before. Scratch HOME and CLAUDE_CONFIG_DIR only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveBeforeSwitch, syncApprovedAccountMoves } from "./claude-code-account-moves-sync.js";
import { accountMoveKey } from "./claude-code-account-moves.js";

const A = { id: "a", accountUuid: "11111111-1111-1111-1111-111111111111", organizationUuid: "o1" };
const B = { id: "b", accountUuid: "22222222-2222-2222-2222-222222222222" };
const C = { id: "c", accountUuid: "33333333-3333-3333-3333-333333333333", organizationUuid: "o3" };

let dir: string;
let config: string;
const logs: string[] = [];
type Pool = { follow: "on" | "off" | undefined; accounts: (typeof A | typeof B)[] };
const base = () => ({
  configPath: config,
  log: (line: string) => logs.push(line),
  lockWaitMs: 50,
});
/** One sync over a pool that reads the same every time. */
const sync = (o: Pool & Partial<Omit<Parameters<typeof syncApprovedAccountMoves>[0], "pool">>) => {
  const { follow, accounts, ...rest } = o;
  return syncApprovedAccountMoves({ ...base(), pool: () => ({ follow, accounts }), ...rest });
};
const approved = () =>
  (JSON.parse(readFileSync(config, "utf8")) as { approvedAccountMoves?: Record<string, unknown> })
    .approvedAccountMoves ?? {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-moves-sync-"));
  config = join(dir, ".claude.json");
  writeFileSync(config, JSON.stringify({ oauthAccount: { emailAddress: "keep@example.invalid" } }));
  logs.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("approveBeforeSwitch: the approvals end before the switch and never block it", () => {
  test("adoption first, then the approvals, then the switch", async () => {
    const order: string[] = [];
    const result = await approveBeforeSwitch({
      prepare: async () => {
        order.push("adopt");
        return ["Added c@example.invalid from Claude Code."];
      },
      sync: async () => {
        order.push("sync started");
        await Bun.sleep(5);
        order.push("sync ended");
      },
      run: async (added) => {
        order.push("switch");
        return [...added, "switched"];
      },
    });
    expect(result).toEqual(["Added c@example.invalid from Claude Code.", "switched"]);
    expect(order).toEqual(["adopt", "sync started", "sync ended", "switch"]);
  });

  test("a sync that throws or hangs leaves the switch's own result", async () => {
    expect(
      await approveBeforeSwitch({
        prepare: async () => 0,
        sync: async () => {
          throw new Error("lock held");
        },
        run: async () => 1,
      })
    ).toBe(1);
    const hung = approveBeforeSwitch({
      prepare: async () => 0,
      sync: () => new Promise<void>(() => {}),
      run: async () => 2,
      waitMs: 20,
    });
    expect(await hung).toBe(2);
  });

  test("a failed switch fails as itself", async () => {
    await expect(
      approveBeforeSwitch({
        prepare: async () => 0,
        sync: async () => {},
        run: async () => {
          throw new Error("refused");
        },
      })
    ).rejects.toThrow("refused");
  });

  test("a sync that resumes after the deadline reads, locks and writes nothing once the switch starts", async () => {
    const before = readFileSync(config, "utf8");
    const events: string[] = [];
    let poolReads = 0;
    // Claude Code holds its config lock: the sync is still waiting for it when the switch is due.
    mkdirSync(`${config}.lock`);
    let synced: unknown;
    await approveBeforeSwitch({
      prepare: async () => undefined,
      sync: async (signal) => {
        synced = await syncApprovedAccountMoves({
          ...base(),
          lockWaitMs: 60,
          signal,
          pool: () => {
            poolReads += 1;
            events.push(`pool read ${poolReads}`);
            return { follow: "on", accounts: [A, B] };
          },
        });
        events.push("sync ended");
      },
      run: async () => {
        events.push("switch");
      },
      waitMs: 10,
    });
    rmSync(`${config}.lock`, { recursive: true });
    await Bun.sleep(120);
    expect(events).toEqual(["pool read 1", "switch", "sync ended"]);
    expect(synced).toEqual({ skipped: "the switch has started" });
    expect(readFileSync(config, "utf8")).toBe(before);
  });
});

describe("syncApprovedAccountMoves", () => {
  test("follow on: every missing ordered pair is added, keys only, the rest of the file kept", async () => {
    const out = await sync({ ...base(), follow: "on", accounts: [A, B] });
    expect(out).toEqual({ added: [accountMoveKey(A, B), accountMoveKey(B, A)] });
    expect(approved()).toEqual({ [accountMoveKey(A, B)]: true, [accountMoveKey(B, A)]: true });
    const doc = JSON.parse(readFileSync(config, "utf8"));
    expect(doc.oauthAccount).toEqual({ emailAddress: "keep@example.invalid" });
  });

  test("follow off, or fewer than two accounts: nothing is written", async () => {
    expect(await sync({ ...base(), follow: "off", accounts: [A, B] })).toEqual({
      skipped: "automatic switching is off",
    });
    expect(await sync({ ...base(), follow: "on", accounts: [A] })).toEqual({
      skipped: "automatic switching is off",
    });
    expect(approved()).toEqual({});
  });

  test("a new account's pairs are added at the next sync; an existing key is never changed", async () => {
    await sync({ ...base(), follow: "on", accounts: [A, B] });
    const doc = JSON.parse(readFileSync(config, "utf8"));
    doc.approvedAccountMoves.userKept = false;
    writeFileSync(config, JSON.stringify(doc));
    const out = await sync({ ...base(), follow: "on", accounts: [A, B, C] });
    expect(out).toEqual({
      added: [
        accountMoveKey(A, C),
        accountMoveKey(B, C),
        accountMoveKey(C, A),
        accountMoveKey(C, B),
      ],
    });
    expect(approved().userKept).toBe(false);
    expect(Object.keys(approved())).toHaveLength(7);
  });

  test("a refusal never throws: one debug line, the file unchanged", async () => {
    const before = readFileSync(config, "utf8");
    writeFileSync(`${config}.lock`, "held");
    const locked = await sync({ ...base(), follow: "on", accounts: [A, B] });
    expect("skipped" in locked).toBe(true);
    rmSync(`${config}.lock`);
    const missing = await sync({
      ...base(),
      configPath: join(dir, "absent.json"),
      follow: "on",
      accounts: [A, B],
    });
    expect("skipped" in missing).toBe(true);
    expect(readFileSync(config, "utf8")).toBe(before);
    expect(logs).toHaveLength(2);
    for (const line of logs) expect(line).toMatch(/^\[account-moves\] skipped: /u);
  });

  test("no config path known (a test without a scratch env): nothing is read or written", async () => {
    expect(
      await sync({
        ...base(),
        configPath: null,
        follow: "on",
        accounts: [A, B],
      })
    ).toEqual({ skipped: "Claude Code's settings file is not known here" });
  });
});

describe("the account list read right before the write", () => {
  test("an account list that cannot be read: nothing is written", async () => {
    const before = readFileSync(config, "utf8");
    const out = await syncApprovedAccountMoves({ ...base(), pool: () => null });
    expect(out).toEqual({ skipped: "the account list could not be read" });
    expect(readFileSync(config, "utf8")).toBe(before);
  });

  test("follow turned off between the two reads: nothing is written", async () => {
    let reads = 0;
    const out = await syncApprovedAccountMoves({
      ...base(),
      pool: () => {
        reads += 1;
        return { follow: reads === 1 ? "on" : "off", accounts: [A, B] };
      },
    });
    expect(out).toEqual({ skipped: "automatic switching is off" });
    expect(reads).toBe(2);
    expect(approved()).toEqual({});
  });

  test("the pairs come from the second read: an account removed meanwhile gets none", async () => {
    let reads = 0;
    const out = await syncApprovedAccountMoves({
      ...base(),
      pool: () => {
        reads += 1;
        return { follow: "on", accounts: reads === 1 ? [A, B, C] : [A, B] };
      },
    });
    expect(out).toEqual({ added: [accountMoveKey(A, B), accountMoveKey(B, A)] });
  });
});

describe("the decision under the lock, and the deadline", () => {
  test("follow turned off after the second read, while the lock was awaited: nothing is added", async () => {
    let reads = 0;
    const out = await syncApprovedAccountMoves({
      ...base(),
      pool: () => {
        reads += 1;
        return { follow: reads <= 2 ? "on" : "off", accounts: [A, B] };
      },
    });
    expect(out).toHaveProperty("skipped");
    expect(approved()).toEqual({});
    expect(reads).toBeGreaterThanOrEqual(3);
  });

  test("a deadline passed after the first read: nothing is locked or written", async () => {
    let clock = 0;
    let reads = 0;
    const late = await syncApprovedAccountMoves({
      ...base(),
      now: () => clock,
      deadlineAt: 10,
      pool: () => {
        reads += 1;
        clock = 20;
        return { follow: "on", accounts: [A, B] };
      },
    });
    expect(late).toEqual({ skipped: "the switch has started" });
    expect(reads).toBe(1);
    expect(approved()).toEqual({});
  });

  test("approveBeforeSwitch hands the sync its deadline, and the sync's answer to the switch", async () => {
    const seen: { expired?: boolean; synced?: unknown } = {};
    await approveBeforeSwitch({
      prepare: async () => undefined,
      waitMs: 10,
      sync: async (_signal, deadlineAt) => {
        // Synchronous work past the deadline: the timer cannot fire, the clock still says so.
        const until = Date.now() + 30;
        while (Date.now() < until) {
          /* busy */
        }
        seen.expired = Date.now() >= deadlineAt;
        return { added: [] };
      },
      run: async (_prepared, synced) => {
        seen.synced = synced;
      },
    });
    expect(seen.expired).toBe(true);
    // The sync finished, late or not: its answer reaches the switch.
    expect(seen.synced).toEqual({ added: [] });
  });
});

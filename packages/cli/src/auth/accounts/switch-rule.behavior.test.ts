import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SwitchRow, switchFactsOf } from "./switch-rule.js";

type Input = Parameters<typeof switchFactsOf>[0];
type Output = ReturnType<typeof switchFactsOf>;
type Evaluation = { facts: Output; followTarget: string | null };

const now = Date.UTC(2026, 11, 2, 12);
const item = "aabbccdd";
const provider = "native-anthropic";
const moduleUrl = new URL("./switch-rule.ts", import.meta.url).href;
const followModule = new URL("./claude-follow.ts", import.meta.url).href;

function evaluate(inputs: Input[]): Evaluation[] {
  const home = mkdtempSync(join(tmpdir(), "claudish-switch-rule-test-"));
  try {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `globalThis.fetch = () => { throw new Error("Network is disabled in this test"); };
       const { switchFactsOf } = await import(${JSON.stringify(moduleUrl)});
       const { followCandidatesOf, nextFollowTarget } = await import(${JSON.stringify(followModule)});
       console.log(JSON.stringify(JSON.parse(process.argv[1]).map((input) => {
         const facts = switchFactsOf(input);
         const followTarget = nextFollowTarget(
           followCandidatesOf(input.rows), facts.held?.accountId ?? null, input.now, input.shared,
         );
         return { facts, followTarget };
       })));`,
        JSON.stringify(inputs),
      ],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          CLAUDISH_ACCOUNTS_DIR: join(home, "accounts"),
          CLAUDISH_DISABLE_KEYCHAIN: "1",
          CLAUDISH_DISABLE_OP: "1",
          CLAUDISH_DISABLE_CATALOG_WARM: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      }
    );
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    return JSON.parse(proc.stdout.toString()) as Evaluation[];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const heldId = "account00001";
const reserveId = "account00002";
const alternateId = "account00003";
const hour = 3_600_000;
const login = {
  v: 1,
  kind: "item-login",
  provider,
  at: now - 2 * hour,
  item,
  accountId: heldId,
  cause: "read",
} as const;

function row(id: string, session: number, week: number): SwitchRow {
  const ref = { provider, id, label: id } satisfies SwitchRow["ref"];
  return {
    ref,
    record: {
      ...ref,
      identity: {},
      store: "keychain",
      enabled: true,
      addedAt: new Date(now - 24 * hour).toISOString(),
      legacy: false,
    },
    state: {
      usage: {
        observedAt: now - 1,
        windows: [
          { slot: "5h", displayId: "5h", usedFraction: session, resetAt: now + hour },
          // The reserve's week resets first: the rule ranks it first whenever it is usable.
          {
            slot: "7d",
            displayId: "7d",
            usedFraction: week,
            resetAt: now + (id === reserveId ? 12 : 24) * hour,
          },
        ],
      },
    },
    stateFailed: false,
    isActive: id === heldId,
    holder: { kind: "claudish" },
  };
}

function claudePool(rows: SwitchRow[]): Input {
  return { provider, rows, ledger: [login], item, shared: {}, now };
}

test("R6 R10: a two-hour-old login identifies held and the 99% default agrees with follow", () => {
  const input = claudePool([
    row(heldId, 1, 0.4),
    row(reserveId, 0.95, 0.96),
    row(alternateId, 0.1, 0.2),
  ]);

  expect(evaluate([input])).toMatchObject([
    {
      facts: {
        held: { accountId: heldId, observedAt: login.at },
        nextAccountId: reserveId,
        switchAt: { pool: { "5h": 0.99, "7d": 0.99 } },
      },
      followTarget: reserveId,
    },
  ]);
});

test("R6 R10: an account's own switch-at overrides the pool only for that window", () => {
  const held = row(heldId, 1, 0.4);
  const alternate = row(alternateId, 0.2, 0.2);
  const reserve = row(reserveId, 0.75, 0.65);
  const withOwn5h = (candidate: SwitchRow): SwitchRow => ({
    ...candidate,
    record: { ...candidate.record, maxUsageByWindow: { "5h": 0.8 } },
  });
  const shared = { switchAtByWindow: { "5h": 0.6, "7d": 0.7 } };
  const inputs = [reserve, withOwn5h(reserve), withOwn5h(row(reserveId, 0.75, 0.7))].map(
    (candidate) => ({ ...claudePool([held, candidate, alternate]), shared })
  );

  expect(
    evaluate(inputs).map(({ facts, followTarget }) => [facts.nextAccountId, followTarget])
  ).toEqual([
    [alternateId, alternateId],
    [reserveId, reserveId],
    [alternateId, alternateId],
  ]);
});

test("R6 R10: unusable item-login observations leave held and next null in a populated pool", () => {
  const input = claudePool([row(heldId, 1, 0.4), row(reserveId, 0.3, 0.4)]);
  const cases: { reason: string; ledger: Input["ledger"] }[] = [
    { reason: "stale by one millisecond", ledger: [{ ...login, at: login.at - 1 }] },
    {
      reason: "newest account is null",
      ledger: [login, { ...login, at: now - 1, accountId: null }],
    },
    {
      reason: "newest account is outside the pool",
      ledger: [login, { ...login, at: now - 1, accountId: "account00099" }],
    },
    { reason: "missing item-login rows", ledger: [] },
    { reason: "login belongs to a different item", ledger: [{ ...login, item: "aabbcc00" }] },
  ];

  const results = evaluate(cases.map(({ ledger }) => ({ ...input, ledger })));
  expect(
    results.map(({ facts }, i) => ({
      reason: cases[i]?.reason,
      held: facts.held,
      next: facts.nextAccountId,
    }))
  ).toEqual(cases.map(({ reason }) => ({ reason, held: null, next: null })));
});

test("R6 R10 R16: follow and switch facts skip accounts not held by claudish", () => {
  const held = row(heldId, 1, 0.4);
  const owned: SwitchRow = {
    ...row(reserveId, 0.1, 0.1),
    holder: {
      kind: "claude-code",
      item: {
        backend: "credentials-file",
        service: "test",
        keychainAccount: "test",
        configDir: "/scratch/other-login",
      },
    },
  };
  const unknown: SwitchRow = {
    ...row(alternateId, 0.1, 0.1),
    holder: { kind: "unknown", reason: "owner-absent" },
  };
  const eligible = row("account00004", 0.3, 0.4);
  const pool = [held, owned, unknown];

  expect(
    evaluate([claudePool([...pool, eligible]), claudePool(pool)]).map(({ facts, followTarget }) => [
      facts.nextAccountId,
      followTarget,
    ])
  ).toEqual([
    [eligible.ref.id, eligible.ref.id],
    [null, null],
  ]);
});

test("R8 R10: an explicit pool switch-at for one window leaves the other at the 99% default", () => {
  const inputs: Input[] = [
    { provider, rows: [], ledger: [], item, shared: { switchAtByWindow: { "5h": 0.65 } }, now },
    { provider, rows: [], ledger: [], item, shared: { switchAtByWindow: { "7d": 0.8 } }, now },
  ];

  expect(evaluate(inputs).map(({ facts }) => facts.switchAt.pool)).toEqual([
    { "5h": 0.65, "7d": 0.99 },
    { "5h": 0.99, "7d": 0.8 },
  ]);
});

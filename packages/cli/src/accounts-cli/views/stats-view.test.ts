/**
 * `claudish stats`: what was spent per account, read from the usage ledger in a
 * scratch accounts directory, never from `state.json`.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, afterEach, beforeEach, describe, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { buildNoEligibleRow, buildResponseRow, utcDay } = await import(
  "../../auth/accounts/ledger/ledger-row.js"
);
const { aggregateStats, statsOutput } = await import("./stats-view.js");
const { readLedger } = await import("../../auth/accounts/ledger/ledger-reader.js");

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const HOUR = 3_600_000;
const WORK = "aaaaaaaaaaaa";
const SIDE = "bbbbbbbbbbbb";

let dir = "";
let env: NodeJS.ProcessEnv = {};

afterAll(() => {
  setKeychainTestDeps(null);
});

function response(
  accountId: string,
  label: string,
  at: number,
  outcome: "ok" | "quota" | "error" | "cancelled",
  model = "claude-opus-5",
  provider: "native-anthropic" | "openai-codex" = "native-anthropic"
) {
  const row = buildResponseRow({
    provider,
    requestId: `req-${at}`,
    attempt: 0,
    at,
    accountId,
    label,
    planClass: null,
    session: "s1",
    model,
    reason: "sticky",
    outcome,
    tokens: { input: 100, cacheRead: 10, cacheWrite: 5, output: 40 },
    finalInput: 100,
  });
  if (!row) throw new Error("test row did not build");
  return row;
}

function writeRows(rows: unknown[]): void {
  const raw = join(dir, "usage", "raw");
  mkdirSync(raw, { recursive: true });
  writeFileSync(
    join(raw, `${utcDay(NOW)}.jsonl`),
    `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-stats-view-"));
  env = { CLAUDISH_ACCOUNTS_DIR: dir, HOME: dir };
  writeRows([
    response(WORK, "work", NOW - 3 * HOUR, "ok"),
    response(WORK, "work", NOW - 2 * HOUR, "quota"),
    response(SIDE, "side", NOW - 2 * HOUR + 1, "ok", "claude-sonnet-5"),
    response(SIDE, "side", NOW - HOUR, "error", "claude-sonnet-5"),
    { ...buildNoEligibleRow("native-anthropic", NOW - 90 * 60_000), until: NOW - 60 * 60_000 },
    response("cccccccccccc", "cx", NOW - HOUR, "ok", "gpt-6", "openai-codex"),
  ]);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("aggregateStats", () => {
  test("counts requests, outcomes, tokens and models per account of one provider", async () => {
    const { rows } = await readLedger({ sinceMs: 0, env });
    const stats = aggregateStats(rows, "native-anthropic", { now: NOW });
    expect(stats.accounts.map((a) => a.accountId)).toEqual([WORK, SIDE]);
    const work = stats.accounts[0];
    expect(work).toMatchObject({
      label: "work",
      requests: 2,
      outcomes: { ok: 1, quota: 1, other: 0, summarized: 0 },
      tokens: { input: 200, output: 80, cacheRead: 20, cacheWrite: 10 },
      models: ["claude-opus-5"],
      first: NOW - 3 * HOUR,
      last: NOW - 2 * HOUR,
      quotaEvents: 1,
    });
    expect(stats.accounts[1]?.outcomes).toEqual({ ok: 1, quota: 0, other: 1, summarized: 0 });
    expect(stats.noEligible).toEqual({ intervals: 1, minutes: 30 });
  });

  test("one account, and a since bound, narrow the rows", async () => {
    const { rows } = await readLedger({ sinceMs: NOW - 2.5 * HOUR, env });
    const stats = aggregateStats(rows, "native-anthropic", { now: NOW, onlyId: WORK });
    expect(stats.accounts).toHaveLength(1);
    expect(stats.accounts[0]?.requests).toBe(1);
  });

  test("a provider with no rows has no accounts", async () => {
    const { rows } = await readLedger({ sinceMs: 0, env });
    expect(aggregateStats(rows, "kimi-coding", { now: NOW }).accounts).toEqual([]);
  });
});

describe("statsOutput", () => {
  test("renders one block per account, with the no-eligible line", async () => {
    const lines = (await statsOutput("native-anthropic", undefined, {
      json: false,
      now: NOW,
      env,
    })) as string[];
    const sgr = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
    const text = lines.join("\n").replace(sgr, "");
    expect(text).toContain("claude");
    expect(text).toContain("work");
    expect(text).toContain("2 requests: 1 ok, 1 quota");
    expect(text).toContain("tokens: 200 in, 80 out, 20 cache read, 10 cache write");
    expect(text).toContain("models: claude-opus-5");
    expect(text).toContain("side");
    expect(text).toContain("1 other");
    expect(text).toContain("no eligible account: 1 interval, 30 min");
    expect(text).not.toContain("gpt-6");
  });

  test("--json is the aggregate, with no label beyond the account's own", async () => {
    const out = (await statsOutput("openai-codex", undefined, { json: true, now: NOW, env })) as {
      provider: string;
      accounts: Array<{ accountId: string; requests: number }>;
    };
    expect(out.provider).toBe("openai-codex");
    expect(out.accounts).toEqual([
      expect.objectContaining({ accountId: "cccccccccccc", requests: 1 }),
    ]);
  });

  test("claudish stats kimi reads the ledger through the single-login backend", async () => {
    const saved = process.env.CLAUDISH_ACCOUNTS_DIR;
    process.env.CLAUDISH_ACCOUNTS_DIR = dir;
    try {
      const { accountsCli } = await import("../run.js");
      const result = await accountsCli(["stats", "kimi", "--since", "1d"], {
        terminal: { stdinTTY: false, stdoutTTY: false },
      });
      expect(result).toEqual({
        stdout: ["", "kimi: no usage records yet."],
        stderr: [],
        exitCode: 0,
      });
    } finally {
      if (saved === undefined) delete process.env.CLAUDISH_ACCOUNTS_DIR;
      else process.env.CLAUDISH_ACCOUNTS_DIR = saved;
    }
  });

  test("no records says so", async () => {
    rmSync(join(dir, "usage"), { recursive: true, force: true });
    const lines = await statsOutput("grok-subscription", undefined, { json: false, now: NOW, env });
    expect(lines).toEqual(["", "grok: no usage records yet."]);
  });
});

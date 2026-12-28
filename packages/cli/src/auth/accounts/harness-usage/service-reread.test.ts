/**
 * The allowance service reads a compacted day again in the background, in a child process on a
 * scratch home: its own model and that of another service then hold the day's whole use once.
 */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

const BODY = `
  globalThis.fetch = () => { throw new Error("no network in this test"); };
  const { mkdirSync, writeFileSync, utimesSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { AllowanceService } = await import(${url("../allowance-service.ts")});
  const { AccountRegistry, setAccountRegistryForTests } = await import(${url("../registry.ts")});
  const { claudeCodeItemBinding } = await import(${url("../../claude-code-facts.ts")});
  const { itemKeyOf } = await import(${url("./item-login.ts")});
  const { hourlyMark } = await import(${url("../ledger/hourly-mark.ts")});
  const paths = await import(${url("../paths.ts")});
  const env = process.env;
  const provider = "native-anthropic";
  const H = 3_600_000;
  const now = Date.parse("2026-12-26T12:00:00Z");
  const id = "aaaaaaaaaaaa";
  const item = itemKeyOf(claudeCodeItemBinding(env));
  const lines = (rows) => rows.map((r) => JSON.stringify(r) + "\\n").join("");
  const configPath = join(env.HOME, "test-config.json");
  writeFileSync(configPath, JSON.stringify({
    version: "1.0.0", defaultProfile: "default", profiles: {},
    subscriptionAccounts: { [provider]: { generation: 1, strategy: "sticky", accounts: [
      { id, label: id, store: "file", addedAt: new Date(now - 14 * 24 * H).toISOString() },
    ] } },
  }));
  setAccountRegistryForTests(new AccountRegistry({
    configPath: () => configPath, legacyCodexPath: () => join(env.HOME, "no-login"), env,
  }));
  mkdirSync(paths.usageRawDir(env), { recursive: true });
  mkdirSync(paths.usageHourlyDir(env), { recursive: true });

  // Two compacted days, each with one request of 1M in the ledger and three in the transcripts.
  // The model reads the second one partly from its raw segment.
  const days = ["2026-12-23", "2026-12-24"];
  for (const day of days) {
    const start = Date.parse(day + "T00:00:00Z");
    const request = (name) => "req_" + day.replaceAll("-", "") + name;
    writeFileSync(paths.usageRawPath(day, env), lines([
      ...Array.from({ length: 24 }, (_, i) => ({
        v: 1, kind: "item-login", at: start + i * H, provider, item, accountId: id, cause: "read",
      })),
      { v: 1, kind: "harness-usage", at: start + 13.5 * H, provider, id: "h:" + request("a"),
        accountId: id, item, session: "s", model: "m",
        tokens: { input: 1e6, cacheRead: 0, cacheWrite: 0, output: 0 } },
    ]));
    writeFileSync(paths.usageHourlyPath(day, env), lines([
      { v: 1, kind: "harness-rollup", id: "harness:" + day, hour: start + 13 * H, provider,
        accountId: id, session: "s", model: "m", n: 1,
        tokens: { input: 1e6, cacheRead: 0, cacheWrite: 0, output: 0 } },
      { v: 1, kind: "snapshot", at: start + 14 * H, provider, accountId: id, windows: [
        { key: "len:10080", slot: "7d", lengthMinutes: 10080, usedFraction: 0.2,
          resetAt: now + 60 * H, rejected: false, quantum: 0.01 } ] },
    ]));
    const file = join(env.CLAUDE_CONFIG_DIR, "projects", "p", day + ".jsonl");
    writeFileSync(file, lines([["a", 13.5, 1e6], ["b", 5.5, 20e6], ["c", 15.5, 300e6]].map(
      ([name, hour, input]) => ({
        type: "assistant", requestId: request(name), sessionId: "s",
        timestamp: new Date(start + hour * H).toISOString(),
        message: { model: "m", usage: { input_tokens: input } },
      }))));
    utimesSync(file, (start + 20 * H) / 1000, (start + 20 * H) / 1000);
  }
  writeFileSync(paths.harnessCursorPath(env), JSON.stringify({
    version: 1, read: { [item]: { from: now - 36 * H, to: now } },
    files: { "0011223344556677": { dev: 1, ino: 1, size: 1, offset: 1, item } },
  }));

  const own = new AllowanceService(env, () => now);
  // No login item, so it reads no transcript itself.
  const other = new AllowanceService({ ...env, USER: undefined }, () => now);
  const summary = async (s) => {
    const { burn, usage } = await s.report(provider, 24 * H);
    const cu = usage.accounts[0].cu.reduce((a, b) => a + b, 0);
    return { cu, unknown: usage.unknown?.map(([, n]) => n) ?? null,
             week: burn.week === null ? null : Math.round(burn.week * burn.weekHours) };
  };
  const before = [await summary(other), await summary(own)];
  const complete = () => days.every((day) => hourlyMark(day, env)?.complete);
  for (let i = 0; i < 100 && !complete(); i++) await Bun.sleep(50);
  const after = [await summary(other), await summary(own)];
  const fresh = await summary(new AllowanceService(env, () => now));
  console.log(JSON.stringify({ before, after, fresh }));
  process.exit(0);
`;

test("a day read in part is unknown, then read again and counted once, by every service", () => {
  const home = mkdtempSync(join(tmpdir(), "claudish-service-reread-"));
  try {
    mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
    mkdirSync(join(home, "accounts"));
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", BODY], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USER: "tester",
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        CLAUDISH_ACCOUNTS_DIR: join(home, "accounts"),
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        CLAUDISH_DISABLE_CATALOG_WARM: "1",
      },
      timeout: 25_000,
    });
    expect(child.stderr.toString()).toBe("");
    const out = JSON.parse(child.stdout.toString());
    const partly = { cu: 2e6, unknown: [48], week: 0 };
    expect(out.before).toEqual([partly, partly]);
    const whole = { cu: 642e6, unknown: null, week: 642e6 };
    expect(out.after).toEqual([whole, whole]);
    expect(out.fresh).toEqual(whole);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

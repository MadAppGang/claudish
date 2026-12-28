/**
 * The model's load on a ledger with a compacted day, in a child process on a scratch home: the
 * accounts keep the sizes that day measured, because the day's item-login observations are folded
 * from the usage store, or from its raw segment when the store cannot be read.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type LedgerRow, parseLedgerRow } from "./ledger/ledger-row.js";
import { rollupDay } from "./ledger/ledger-writer.js";
import { harnessCursorPath, usageHourlyPath, usageRawPath, usageStorePath } from "./paths.js";

const H = 3_600_000;
const NOW = Date.parse("2026-12-20T12:00:00Z");
const ACCOUNT = "aaaaaaaaaaaa";
const ITEM = "0123abcd";
const at = (path: string) => new URL(path, import.meta.url).href;

/** `[syncFirst, unlink]` as argv[1]: sync the store, unlink a raw day, then report the accounts. */
const BODY = `
  globalThis.fetch = () => { throw new Error("no network in this test"); };
  const { AllowanceService } = await import(${JSON.stringify(at("./allowance-service.ts"))});
  const { usageStore } = await import(${JSON.stringify(at("./usage-store/usage-store.ts"))});
  const { unlinkSync } = await import("node:fs");
  const gone = JSON.parse(process.argv[1]);
  if (gone) {
    if (!usageStore(process.env, { now: ${NOW} })) throw new Error("no store");
    unlinkSync(gone);
  }
  const r = await new AllowanceService(process.env, () => ${NOW}).report("native-anthropic", 3_600_000);
  console.log(JSON.stringify(r.accounts.map((a) => [a.id, a.sizing ?? null, a.weeklyTokens ?? null])));
`;

let home: string;
let env: Record<string, string>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "claudish-load-logins-"));
  env = {
    HOME: home,
    USER: "tester",
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDISH_ACCOUNTS_DIR: join(home, "accounts"),
    CLAUDISH_DISABLE_KEYCHAIN: "1",
    CLAUDISH_DISABLE_OP: "1",
    CLAUDISH_DISABLE_CATALOG_WARM: "1",
  };
  put(
    join(home, ".claudish", "config.json"),
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          accounts: [
            { id: ACCOUNT, label: "work", store: "file", addedAt: "2026-10-01T00:00:00Z" },
          ],
        },
      },
    })
  );
  mkdirSync(join(home, ".claude", "projects"), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
}

function row(value: Record<string, unknown>): LedgerRow {
  const parsed = parseLedgerRow(JSON.stringify({ v: 1, provider: "native-anthropic", ...value }));
  if (!parsed) throw new Error(`not a row: ${JSON.stringify(value)}`);
  return parsed;
}

const reading = (time: number, used: number) =>
  row({
    kind: "snapshot",
    at: time,
    accountId: ACCOUNT,
    windows: [
      {
        key: "len:10080",
        slot: "7d",
        lengthMinutes: 10080,
        usedFraction: used,
        resetAt: Math.ceil(NOW / (24 * H)) * 24 * H,
        rejected: false,
        quantum: 0.01,
      },
    ],
  });

/**
 * A day of one account in Claude Code: observed twice an hour, 2M tokens at each hour's middle, 1 %
 * of the week an hour. Its raw segment, and its hourly file when `compacted`.
 */
function ledger(day: string, compacted: boolean): string {
  const start = Date.parse(`${day}T00:00:00Z`);
  const rows: LedgerRow[] = [];
  for (let h = 0; h < 24; h++) {
    const hour = start + h * H;
    const login = (minute: number) =>
      row({
        kind: "item-login",
        at: hour + minute * 60_000,
        item: ITEM,
        accountId: ACCOUNT,
        cause: "read",
      });
    rows.push(
      login(5),
      row({
        kind: "harness-usage",
        at: hour + H / 2,
        id: `h:req_${h}`,
        accountId: ACCOUNT,
        item: ITEM,
        session: null,
        model: "claude-opus-5",
        tokens: { input: 2_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
      }),
      reading(hour + 50 * 60_000, (h + 1) / 100),
      login(55)
    );
  }
  const text = (list: LedgerRow[]) => `${list.map((r) => JSON.stringify(r)).join("\n")}\n`;
  const raw = usageRawPath(day, env);
  put(raw, text(rows));
  put(usageRawPath("2026-12-20", env), text([reading(NOW - H, 0.24)]));
  if (compacted) put(usageHourlyPath(day, env), rollupDay(day, rows));
  put(
    harnessCursorPath(env),
    JSON.stringify({ version: 1, files: {}, read: { [ITEM]: { from: start, to: NOW } } })
  );
  return raw;
}

function accounts(gone: string | null = null): unknown {
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", "-e", BODY, JSON.stringify(gone)],
    { cwd: home, env: { PATH: process.env.PATH, ...env }, timeout: 20_000 }
  );
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return JSON.parse(child.stdout.toString());
}

for (const day of ["2026-12-15", "2026-11-25"])
  test(`${day} compacted: the same measured size as read from its raw segment`, () => {
    ledger(day, false);
    const ranThrough = accounts();
    expect(ranThrough).toEqual([[ACCOUNT, "measured", expect.any(Number)]]);
    ledger(day, true);
    expect(accounts()).toEqual(ranThrough);
  }, 60_000);

test("the raw segment is gone: the store still has the day's observations", () => {
  ledger("2026-12-15", false);
  const ranThrough = accounts();
  rmSync(usageStorePath(env), { force: true });
  expect(accounts(ledger("2026-12-15", true))).toEqual(ranThrough);
}, 60_000);

test("the store cannot be read: the observations come from the raw segment", () => {
  ledger("2026-12-15", false);
  const ranThrough = accounts();
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(usageStorePath(env) + suffix, { recursive: true, force: true });
  mkdirSync(usageStorePath(env));
  ledger("2026-12-15", true);
  expect(accounts()).toEqual(ranThrough);
}, 60_000);

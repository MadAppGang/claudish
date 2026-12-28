import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The account sizes an AllowanceService reports, over a scratch home in a child process: one closed
 * day in its hourly file, three days back, holds the logins, the use and the readings that size two
 * accounts, and a cursor file says since when their transcripts were read. No login item, no
 * transcript, no network.
 */
function sizes(o: {
  /** The day's hourly file has the mark of a full read. */
  mark: boolean;
  /** Hours before now where the read intervals begin. */
  readFor: number;
  /** The end of the newest day with a record the ledger did not take, in hours before now. */
  skippedTo?: number;
}): Record<string, number | null> {
  const home = mkdtempSync(join(tmpdir(), "claudish-sizes-after-pause-"));
  const fromHere = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
  try {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
        const { appendFileSync, mkdirSync, writeFileSync } = await import("node:fs");
        const { dirname, join } = await import("node:path");
        const { AllowanceService } = await import(${fromHere("./allowance-service.ts")});
        const { parseLedgerRow } = await import(${fromHere("./ledger/ledger-row.ts")});
        const { AccountRegistry, setAccountRegistryForTests } =
          await import(${fromHere("./registry.ts")});
        const { harnessCursorPath, usageHourlyPath, usageRawPath } =
          await import(${fromHere("./paths.ts")});
        globalThis.fetch = () => { throw new Error("Network is disabled in this test"); };
        const o = ${JSON.stringify(o)};
        const env = process.env;
        const H = 3_600_000;
        const now = Date.UTC(2026, 11, 26, 12);
        const day = Date.UTC(2026, 11, 23);
        const provider = "native-anthropic";
        const ids = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"];
        const items = ["aaaabbbb", "bbbbcccc"];
        const configPath = join(env.HOME, "test-config.json");
        writeFileSync(configPath, JSON.stringify({
          version: "1.0.0", defaultProfile: "default", profiles: {},
          subscriptionAccounts: { [provider]: { generation: 1, strategy: "sticky",
            accounts: ids.map((id) => ({
              id, label: id, store: "file", addedAt: new Date(now - 14 * 24 * H).toISOString(),
            })) } },
        }));
        setAccountRegistryForTests(new AccountRegistry({
          configPath: () => configPath, legacyCodexPath: () => join(env.HOME, "no-login"), env,
        }));
        const put = (path, rows) => {
          mkdirSync(dirname(path), { recursive: true });
          for (const row of rows) {
            const line = JSON.stringify({ v: 1, provider, ...row });
            if (!parseLedgerRow(line)) throw new Error("Invalid test ledger row: " + line);
            appendFileSync(path, line + "\\n");
          }
        };
        const reading = (at, accountId, usedFraction, resetAt) => ({
          kind: "snapshot", at, accountId,
          windows: [{ key: "len:10080", slot: "7d", lengthMinutes: 10080,
                      usedFraction, resetAt, rejected: false, quantum: 0.01 }],
        });
        put(usageHourlyPath("2026-12-23", env), [
          ...ids.flatMap((accountId, i) => [
            { kind: "item-login", at: day + H, accountId, item: items[i], cause: "read" },
            { kind: "item-login", at: day + 2 * H, accountId, item: items[i], cause: "read" },
            { kind: "harness-rollup", id: "harness:2026-12-23:01:" + accountId, hour: day + H,
              accountId, session: null, model: "m", n: 1,
              tokens: { input: (i + 1) * 12e6, cacheRead: 0, cacheWrite: 0, output: 0 } },
            reading(day + H, accountId, 0, day + 12 * H),
            reading(day + 2 * H, accountId, 0.12, day + 12 * H),
          ]),
          ...(o.mark ? [{ kind: "harness-read", at: day }] : []),
        ]);
        put(usageRawPath("2026-12-26", env),
          ids.map((id) => reading(now - H / 4, id, 0.1, now + 150 * H)));
        const each = (value) => Object.fromEntries(items.map((item) => [item, value]));
        writeFileSync(harnessCursorPath(env), JSON.stringify({
          version: 1,
          read: each({ from: now - o.readFor * H, to: now }),
          ...(o.skippedTo === undefined ? {} : { skipped: each(now - o.skippedTo * H) }),
          files: {},
        }));
        const report = await new AllowanceService(env, () => now).report(provider, 7 * 24 * H);
        console.log(JSON.stringify(
          Object.fromEntries(report.accounts.map((a) => [a.id, a.weeklyTokens ?? null]))
        ));
        process.exit(0);
        `,
      ],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          CLAUDISH_ACCOUNTS_DIR: join(home, "accounts"),
          CLAUDISH_PANE_CHILD: "1",
          CLAUDISH_ALLOWANCE_LEDGER: "on",
          CLAUDISH_DISABLE_KEYCHAIN: "1",
          CLAUDISH_DISABLE_OP: "1",
          CLAUDISH_DISABLE_CATALOG_WARM: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      }
    );
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const measured = { aaaaaaaaaaaa: 100e6, bbbbbbbbbbbb: 200e6 };
const none = { aaaaaaaaaaaa: null, bbbbbbbbbbbb: null };

test("a day marked as read in full still sizes the accounts after a pause over 48 hours", () => {
  expect(sizes({ mark: true, readFor: 48 })).toEqual(measured);
});

test("without the mark, a day before the read interval sizes nothing", () => {
  expect(sizes({ mark: false, readFor: 48 })).toEqual(none);
});

test("a day the ledger did not take a record of sizes nothing, though the interval holds it", () => {
  expect(sizes({ mark: false, readFor: 90 })).toEqual(measured);
  expect(sizes({ mark: false, readFor: 90, skippedTo: 60 })).toEqual(none);
});

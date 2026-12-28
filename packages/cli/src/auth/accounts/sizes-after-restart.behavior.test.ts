import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowanceReport } from "./allowance-report-schema.js";

type RestartSource = "store" | "raw" | "hourly" | "both";
type Burn = AllowanceReport["burn"] & { sized?: boolean };
type Summary = { burn: Burn; sizes: Record<string, number | null> };
type Run = { running: Summary; restarted?: Summary };

const measuredSizes = { aaaaaaaaaaaa: 100e6, bbbbbbbbbbbb: 200e6 };

function run(options: { used: number; measured?: boolean; restart?: RestartSource }): Run {
  const home = mkdtempSync(join(tmpdir(), "claudish-account-sizes-"));
  try {
    const fromHere = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
        const { deepEqual, equal } = await import("node:assert/strict");
        const { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } =
          await import("node:fs");
        const { join } = await import("node:path");
        const { Database } = await import("bun:sqlite");
        const { AllowanceService } = await import(${fromHere("./allowance-service.ts")});
        const { compactUsageLedger } = await import(${fromHere("./ledger/ledger-writer.ts")});
        const { ledgerRowTime, parseLedgerRow } = await import(${fromHere("./ledger/ledger-row.ts")});
        const { AccountRegistry, setAccountRegistryForTests } =
          await import(${fromHere("./registry.ts")});
        const { usageDir, usageRawPath, usageHourlyPath, usageStorePath } =
          await import(${fromHere("./paths.ts")});
        const { usageStore, USAGE_STORE_VERSION } =
          await import(${fromHere("./usage-store/usage-store.ts")});
        globalThis.fetch = () => { throw new Error("Network is disabled in this test"); };

        const { used, measured, restart } = ${JSON.stringify(options)};
        const H = 3_600_000;
        const end = Date.UTC(2026, 11, 26, 12);
        const day = Date.UTC(2026, 11, 23);
        const dayOf = (at) => new Date(at).toISOString().slice(0, 10);
        const provider = "native-anthropic";
        const ids = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"];
        const items = ["aaaabbbb", "bbbbcccc"];
        const env = process.env;
        const configPath = join(env.HOME, "test-config.json");
        writeFileSync(configPath, JSON.stringify({
          version: "1.0.0",
          defaultProfile: "default",
          profiles: {},
          subscriptionAccounts: {
            [provider]: { generation: 1, strategy: "sticky", accounts: ids.map((id) => ({
              id, label: id, store: "file", addedAt: new Date(end - 14 * 24 * H).toISOString(),
            })) },
          },
        }));
        setAccountRegistryForTests(new AccountRegistry({
          configPath: () => configPath, legacyCodexPath: () => join(env.HOME, "no-legacy-login"), env,
        }));
        mkdirSync(join(usageDir(env), "raw"), { recursive: true });
        writeFileSync(join(env.CLAUDISH_ACCOUNTS_DIR, "state.json"), JSON.stringify({
          version: 1,
          providers: {
            [provider]: { active: ids[0], accounts: Object.fromEntries(
              ids.map((id) => [id, { owner: "claudish" }])
            ) },
          },
        }));
        writeFileSync(join(usageDir(env), "harness-cursor.json"), JSON.stringify({
          version: 1, files: {}, read: Object.fromEntries(items.map((item) => [
            item, { from: day, to: end },
          ])),
        }));
        if (restart === "raw" || restart === "hourly") {
          // A newer schema is left in place; the current build cannot read it.
          const db = new Database(usageStorePath(env));
          db.run("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
          db.run("INSERT INTO schema_migrations VALUES (?, 0)", [USAGE_STORE_VERSION + 1]);
          db.close();
          equal(usageStore(env, { now: end }), null);
        }

        let serial = 0;
        const spend = (at, accountId, inTok) => ({
          v: 1, kind: "response", provider, at, accountId, inTok, finalInTok: inTok,
          id: "request" + serial++ + ":0:" + accountId, label: accountId, model: "size-test-model",
          planClass: null, session: null, reason: null, outcome: "ok", windows: null,
          cacheReadTok: 0, cacheWriteTok: 0, outTok: 0,
        });
        const snapshot = (at, accountId, usedFraction, resetAt) => ({
          v: 1, kind: "snapshot", provider, at, accountId,
          windows: [{ key: "len:10080", slot: "7d", lengthMinutes: 10080,
                      usedFraction, resetAt, rejected: false, quantum: 0.01 }],
        });
        const login = (at, accountId, item) => ({
          v: 1, kind: "item-login", provider, at, accountId, item, cause: "read",
        });
        const put = (rows) => {
          for (const row of rows.sort((a, b) => a.at - b.at)) {
            const line = JSON.stringify(row);
            const parsed = parseLedgerRow(line);
            if (!parsed) throw new Error("Invalid test ledger row: " + line);
            appendFileSync(usageRawPath(dayOf(ledgerRowTime(parsed)), env), line + "\\n");
          }
        };
        const obs = ids.flatMap((id, i) => [
          login(day + H, id, items[i]), login(day + 2 * H, id, items[i]),
        ]);
        if (measured) {
          put([
            spend(end - 168 * H + H / 2, ids[0], 100_000),
            ...obs,
            ...ids.flatMap((id, i) => [
              snapshot(day + H, id, 0, day + 12 * H),
              spend(day + 1.5 * H, id, (i + 1) * 12e6),
              snapshot(day + 2 * H, id, 0.12, day + 12 * H),
            ]),
          ]);
        } else {
          put(Array.from({ length: 168 }, (_, i) =>
            spend(end - (168 - i) * H + H / 2, ids[0], 10e6)
          ));
        }

        let now = restart ? day + 6 * H : end;
        const service = new AllowanceService(env, () => now);
        if (restart) await service.report(provider, 7 * 24 * H);
        now = end;
        put([
          ...(measured ? [spend(end - H / 2, ids[0], 100_000)] : []),
          ...ids.map((id) => snapshot(end - H / 4, id, used, end + 150 * H)),
        ]);
        const summary = async (svc) => {
          const report = await svc.report(provider, 7 * 24 * H);
          return {
            burn: report.burn,
            sizes: Object.fromEntries(report.accounts.map((a) => [a.id, a.weeklyTokens ?? null])),
          };
        };
        const running = await summary(service);
        if (!restart) {
          console.log(JSON.stringify({ running }));
        } else {
          if (restart === "store" || restart === "both") {
            const store = usageStore(env, { now: end });
            deepEqual(store?.itemLogins(day), obs.map(({ at, accountId, item, cause }) =>
              ({ at, accountId, item, cause })
            ).sort((a, b) => a.at - b.at));
          }
          const date = dayOf(day);
          const result = compactUsageLedger({ now: end, env });
          equal(result.status, "done");
          equal(result.rolledUp.includes(date), true);
          const hourly = usageHourlyPath(date, env);
          const spendAndReadings = readFileSync(hourly, "utf8").trimEnd().split("\\n")
            .filter((line) => parseLedgerRow(line)?.kind !== "item-login");
          // In the overlap case each source supplies a needed observation the other lacks.
          // The first account's opening observation belongs to both.
          let hourlyLogins = restart === "hourly" ? obs : [];
          if (restart === "both") {
            const shared = obs[0];
            const hourlyOnly = obs[3];
            hourlyLogins = [shared, hourlyOnly];
            const db = new Database(usageStorePath(env), { strict: true });
            try {
              equal(db.run("DELETE FROM item_logins WHERE at = ? AND item = ?", [
                hourlyOnly.at, hourlyOnly.item,
              ]).changes, 1);
            } finally {
              db.close();
            }
          }
          writeFileSync(hourly, [...spendAndReadings, ...hourlyLogins.map((row) => JSON.stringify(row))]
            .join("\\n") + "\\n");
          if (restart !== "raw") unlinkSync(usageRawPath(date, env));
          const restarted = await summary(new AllowanceService(env, () => end));
          console.log(JSON.stringify({ running, restarted }));
        }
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
    return JSON.parse(child.stdout.toString()) as Run;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test.each([0, 1, 30])(
  "a busy week without measured sizes has no safe pace at %i percent used",
  (percent) => {
    const { running } = run({ used: percent / 100 });

    expect(running.burn.week).toBe(10e6);
    expect(running.sizes).toEqual({ aaaaaaaaaaaa: null, bbbbbbbbbbbb: null });
    expect(running.burn.sustainable).toBeNull();
    expect(running.burn.sized).toBe(false);
  }
);

test("a pool with measured account sizes still has a finite safe pace", () => {
  const { running } = run({ used: 0.1, measured: true });

  expect(running.sizes).toEqual(measuredSizes);
  // The Claude pool's safe pace is a share of its weekly allowance, never tokens per hour.
  expect(running.burn.sustainable).toBeNull();
  expect(Number.isFinite(running.burn.pool?.safe)).toBe(true);
  expect(running.burn.pool!.safe!).toBeGreaterThan(0);
});

function expectSizesSurviveRestart(source: RestartSource) {
  const { running, restarted } = run({ used: 0.1, measured: true, restart: source });

  expect(running.sizes).toEqual(measuredSizes);
  expect(restarted?.sizes).toEqual(running.sizes);
  expect(restarted?.burn.week).toBe(running.burn.week!);
}

test("a restart keeps the sizes of a compacted day when the usage store holds the logins", () => {
  expectSizesSurviveRestart("store");
});

test("a restart keeps the sizes of a compacted day from raw logins when the store cannot be read", () => {
  expectSizesSurviveRestart("raw");
});

test("a restart keeps the sizes when only the hourly file holds the logins", () => {
  expectSizesSurviveRestart("hourly");
});

test("a restart counts an observation present in both the hourly file and the usage store once", () => {
  expectSizesSurviveRestart("both");
});

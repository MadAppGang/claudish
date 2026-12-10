/**
 * The live view's first refresh, while the usage reads are slow: it says which step it is at
 * (`progress`), and an early forecast built from the stored readings arrives before the reads do
 * (marked `early`); the full refresh, on fresh reads, replaces it. The early forecast never runs
 * the switch, and the two reports never run at once. Scratch state; the Keychain stubs throw.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { claudeBackend } = await import("./pool-claude.js");
const { AccountPool, resetAccountPoolsForTests, setAccountPoolForTests } = await import(
  "../../auth/accounts/pool.js"
);
const { AccountRegistry, setAccountRegistryForTests } = await import(
  "../../auth/accounts/registry.js"
);
const { StateStore, setStateStoreForTests } = await import("../../auth/accounts/state-store.js");
const { warnReport } = await import("../../allowance-panel/test-views.js");
type AccountDescription = import("../../auth/accounts/pool.js").AccountDescription;
type ClaudeRowUsage = import("./claude-usage-read.js").ClaudeRowUsage;

afterAll(() => setKeychainTestDeps(null));

let dir = "";
const IDS = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-live-early-"));
  const config = join(dir, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          accounts: IDS.map((id, i) => ({
            id,
            label: `acct${i + 1}`,
            identity: { accountUuid: `${id}-uuid`, email: `acct${i + 1}@example.invalid` },
            store: "file",
            addedAt: "2026-12-01T00:00:00.000Z",
          })),
        },
      },
    })
  );
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      version: 1,
      providers: {
        "native-anthropic": {
          accounts: Object.fromEntries(IDS.map((id) => [id, { owner: "claudish" }])),
        },
      },
    })
  );
  const env = { CLAUDISH_DISABLE_KEYCHAIN: "1" };
  const registry = new AccountRegistry({ configPath: () => config, env });
  const state = new StateStore({
    path: join(dir, "state.json"),
    lockPath: join(dir, "state.lock"),
  });
  setAccountRegistryForTests(registry);
  setStateStoreForTests(state);
  setAccountPoolForTests(
    "native-anthropic",
    new AccountPool("native-anthropic", {
      registry,
      state,
      env,
      storeFactory: () => ({
        kind: "file",
        read: async () => {
          throw new Error("the test read a token store");
        },
        write: async () => {
          throw new Error("the test wrote a token store");
        },
        delete: async () => {
          throw new Error("the test deleted from a token store");
        },
        describe: () => "isolated test store",
      }),
    })
  );
});

afterEach(() => {
  resetAccountPoolsForTests();
  setAccountRegistryForTests(null);
  setStateStoreForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

/** Usage reads held until `release`, each account counted through `onRead` as it is answered. */
function slowReads() {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let started = false;
  const readUsage = async (pick: (row: AccountDescription) => boolean, onRead?: () => void) => {
    started = true;
    const { getAccountPool } = await import("../../auth/accounts/pool.js");
    const ids = getAccountPool("native-anthropic")
      .describe()
      .accounts.filter(pick)
      .map((r) => r.ref.id);
    // The first account answers at once; the rest wait for the release.
    onRead?.();
    await gate;
    for (let i = 1; i < ids.length; i++) onRead?.();
    const answer: ClaudeRowUsage = { kind: "unavailable", reason: "slow test read" };
    return new Map(ids.map((id) => [id, answer] as const));
  };
  return { readUsage, release: () => release(), started: () => started };
}

/** A report that counts its calls and notices two running at once. */
function reports() {
  let calls = 0;
  let running = 0;
  let overlapped = false;
  const allowanceReport = async () => {
    calls++;
    running++;
    if (running > 1) overlapped = true;
    await Bun.sleep(5);
    running--;
    return warnReport();
  };
  return { allowanceReport, calls: () => calls, overlapped: () => overlapped };
}

/**
 * The environment of the tests that build their reports: never a pinned accounts directory, so
 * no stored latest forecast is written or read, whatever another file in the same process left
 * in `process.env`.
 */
function noStoredForecast(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
  delete env.CLAUDISH_ACCOUNTS_DIR;
  return env;
}

const until = async (ok: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await Bun.sleep(2);
  return ok();
};

test("the refresh says its step: reading usage with a count, then the forecast, then nothing", async () => {
  const reads = slowReads();
  const r = reports();
  const live = claudeBackend({
    env: noStoredForecast(),
    readUsage: reads.readUsage,
    allowanceReport: r.allowanceReport,
  }).live!();
  expect(live.progress?.()).toBeNull();
  const full = live.refresh();
  expect(
    await until(() => /^Reading usage · 1 of 3 accounts$/u.test(live.progress?.() ?? ""))
  ).toBe(true);
  reads.release();
  await full;
  expect(live.progress?.()).toBeNull();
});

test("an early forecast from the stored readings arrives before slow reads, and the full one replaces it", async () => {
  const reads = slowReads();
  const r = reports();
  const switched: string[] = [];
  const live = claudeBackend({
    env: noStoredForecast(),
    readUsage: reads.readUsage,
    allowanceReport: r.allowanceReport,
    liveFollow: async (from, to) => {
      switched.push(`${from}->${to}`);
      return { outcome: "skipped", from, to };
    },
  }).live!();

  // The first panel refresh answers with the early forecast while the reads are still held.
  const first = await live.refresh({ panel: true });
  expect(reads.started()).toBe(true);
  expect(first).toMatchObject({ kind: "rows", early: true });
  if (first.kind !== "rows") throw new Error("expected rows");
  expect(first.panel?.kind).toBe("view");
  expect(first.events).toEqual([]);
  // Nothing was switched on the stored readings.
  expect(switched).toEqual([]);

  // Asked again, the refresh is the full one: on fresh reads, no longer early.
  const again = live.refresh({ panel: true });
  reads.release();
  const second = await again;
  expect(second.kind).toBe("rows");
  if (second.kind !== "rows") throw new Error("expected rows");
  expect(second.early).toBeUndefined();
  expect(second.panel?.kind).toBe("view");
  // Two reports, one after the other, never at once.
  expect(r.calls()).toBe(2);
  expect(r.overlapped()).toBe(false);
});

test("only the first panel refresh is early; later ones are the full refresh alone", async () => {
  const reads = slowReads();
  reads.release();
  const r = reports();
  const live = claudeBackend({
    env: noStoredForecast(),
    readUsage: reads.readUsage,
    allowanceReport: r.allowanceReport,
  }).live!();
  await live.refresh({ panel: true });
  await live.refresh({ panel: true });
  const third = await live.refresh({ panel: true });
  expect(third.kind === "rows" && third.early).toBeFalsy();
});

const { readLatestForecast, writeLatestForecast } = await import(
  "../../auth/accounts/background-forecast.js"
);
const { latestForecastPath } = await import("../../auth/accounts/paths.js");

/** A scratch accounts directory: the latest forecast is read and written there. */
function scratchEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    HOME: join(dir, "home"),
    CLAUDE_CONFIG_DIR: join(dir, "home", ".claude"),
    CLAUDISH_ACCOUNTS_DIR: join(dir, "accounts"),
    CLAUDISH_DISABLE_KEYCHAIN: "1",
  };
}

test("a recent latest forecast is drawn without building a report, with its age", async () => {
  const env = scratchEnv();
  const builtAt = Date.now() - 120_000;
  writeLatestForecast({ computedAt: builtAt, report: warnReport() }, env);
  const reads = slowReads();
  reads.release();
  const r = reports();
  const live = claudeBackend({
    env,
    readUsage: reads.readUsage,
    allowanceReport: r.allowanceReport,
  }).live!();
  await live.refresh({ panel: true });
  const out = await live.refresh({ panel: true });
  expect(out.kind === "rows" && out.panel?.kind === "view" && out.panel.computedAt).toBe(builtAt);
  expect(r.calls()).toBe(0);
});

test("a recent latest forecast another build wrote is not drawn: the panel builds its own", async () => {
  const env = scratchEnv();
  const builtAt = Date.now() - 120_000;
  writeLatestForecast({ computedAt: builtAt, report: warnReport() }, env);
  const path = latestForecastPath(env);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  doc.build = "0.0.0-older";
  writeFileSync(path, JSON.stringify(doc));
  const reads = slowReads();
  reads.release();
  const r = reports();
  const live = claudeBackend({
    env,
    readUsage: reads.readUsage,
    allowanceReport: r.allowanceReport,
  }).live!();
  await live.refresh({ panel: true });
  const out = await live.refresh({ panel: true });
  expect(r.calls()).toBeGreaterThanOrEqual(1);
  const at = out.kind === "rows" && out.panel?.kind === "view" ? out.panel.computedAt : 0;
  expect(at).toBeGreaterThan(builtAt);
  expect(readLatestForecast(env, Date.now())?.computedAt).toBe(at);
});

test("asked for a fresh forecast, the next panel builds one and stores it as the latest", async () => {
  const env = scratchEnv();
  writeLatestForecast({ computedAt: Date.now() - 120_000, report: warnReport() }, env);
  const reads = slowReads();
  reads.release();
  const r = reports();
  const live = claudeBackend({
    env,
    readUsage: reads.readUsage,
    allowanceReport: r.allowanceReport,
  }).live!();
  await live.refresh({ panel: true });
  await live.refresh({ panel: true });
  expect(r.calls()).toBe(0);
  const asked = Date.now();
  live.freshForecast?.();
  const out = await live.refresh({ panel: true });
  expect(r.calls()).toBe(1);
  const at = out.kind === "rows" && out.panel?.kind === "view" ? out.panel.computedAt : 0;
  expect(at).toBeGreaterThanOrEqual(asked);
  expect(readLatestForecast(env, Date.now())?.computedAt).toBe(at);
  // The one after is the stored one again: nothing more is built.
  await live.refresh({ panel: true });
  expect(r.calls()).toBe(1);
});

test("with no latest forecast, the panel builds one and stores it", async () => {
  const env = scratchEnv();
  const reads = slowReads();
  reads.release();
  const r = reports();
  const live = claudeBackend({
    env,
    readUsage: reads.readUsage,
    allowanceReport: r.allowanceReport,
  }).live!();
  await live.refresh({ panel: true });
  expect(r.calls()).toBeGreaterThanOrEqual(1);
  expect(readLatestForecast(env, Date.now())).not.toBeNull();
});

test("the last real switch reaches the panel's view by account number", async () => {
  const report = warnReport();
  const to = report.accounts[1]!.id;
  const path = join(dir, "state.json");
  const doc = JSON.parse(readFileSync(path, "utf8"));
  const at = Date.now() - 60_000;
  doc.providers["native-anthropic"].lastFollow = {
    at,
    from: report.accounts[0]!.id,
    to,
    outcome: "switched",
  };
  writeFileSync(path, JSON.stringify(doc));
  const reads = slowReads();
  reads.release();
  const live = claudeBackend({
    readUsage: reads.readUsage,
    allowanceReport: async () => warnReport(),
  }).live!();
  await live.refresh({ panel: true });
  const out = await live.refresh({ panel: true });
  if (out.kind !== "rows" || out.panel?.kind !== "view") throw new Error("expected a view");
  const n = out.panel.view.accounts[out.panel.ids.indexOf(to)]!.number;
  expect(out.panel.view.realSwitch).toEqual({ account: n, at });
});

/** The state file with a switch the follow committed at `at`, to `to`. */
function recordSwitch(to: string, at: number) {
  const path = join(dir, "state.json");
  const doc = JSON.parse(readFileSync(path, "utf8"));
  doc.providers["native-anthropic"].lastFollow = { at, from: IDS[0], to, outcome: "switched" };
  writeFileSync(path, JSON.stringify(doc));
}

test("no line about what the forecast expected reaches the screen", async () => {
  recordSwitch(IDS[1]!, Date.now() - 60_000);
  const reads = slowReads();
  reads.release();
  const live = claudeBackend({
    readUsage: reads.readUsage,
    allowanceReport: reports().allowanceReport,
  }).live!();
  const out = await live.refresh();
  expect(out.kind === "rows" && "lastSwitch" in out).toBe(false);
});

test("a switch mid-interval: seen at once, drawn from the new account, a fresh forecast next", async () => {
  // The latest forecast, recent: the panel draws it without building one.
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    HOME: join(dir, "home"),
    CLAUDE_CONFIG_DIR: join(dir, "home", ".claude"),
    CLAUDISH_ACCOUNTS_DIR: dir,
    CLAUDISH_DISABLE_KEYCHAIN: "1",
  };
  writeLatestForecast({ computedAt: Date.now() - 120_000, report: warnReport() }, env);
  const reads = slowReads();
  reads.release();
  const r = reports();
  const live = claudeBackend({
    env,
    readUsage: reads.readUsage,
    allowanceReport: r.allowanceReport,
  }).live!();
  await live.refresh({ panel: true });
  await live.refresh({ panel: true });
  expect(r.calls()).toBe(0);
  expect(await live.switchSeen?.()).toBe(false);

  // The follow (this screen's or another session's) commits a switch between refreshes.
  const to = warnReport().accounts[1]!.id;
  const at = Date.now();
  recordSwitch(to, at);
  expect(await live.switchSeen?.()).toBe(true);

  // The next refresh draws the new account at once, from the stored forecast, and asks for more.
  const now = await live.refresh({ panel: true });
  if (now.kind !== "rows" || now.panel?.kind !== "view") throw new Error("expected a view");
  expect(now.forecastWanted).toBe(true);
  const n = now.panel.view.accounts[now.panel.ids.indexOf(to)]!.number;
  expect(now.panel.view.realSwitch).toEqual({ account: n, at });
  expect(r.calls()).toBe(0);
  expect(await live.switchSeen?.()).toBe(false);

  // The one after builds the fresh forecast.
  const fresh = await live.refresh({ panel: true });
  if (fresh.kind !== "rows" || fresh.panel?.kind !== "view") throw new Error("expected a view");
  expect(r.calls()).toBe(1);
  expect(fresh.forecastWanted).toBeUndefined();
  expect(fresh.panel.computedAt).toBeGreaterThanOrEqual(at);
});

test("the full refresh builds its own forecast on the fresh reads, never the early one it stored", async () => {
  const env = scratchEnv();
  const reads = slowReads();
  const r = reports();
  const live = claudeBackend({
    env,
    readUsage: reads.readUsage,
    allowanceReport: r.allowanceReport,
  }).live!();
  const first = await live.refresh({ panel: true });
  if (first.kind !== "rows" || first.panel?.kind !== "view") throw new Error("expected a view");
  expect(first.early).toBe(true);
  expect(r.calls()).toBe(1);

  const again = live.refresh({ panel: true });
  reads.release();
  const second = await again;
  if (second.kind !== "rows" || second.panel?.kind !== "view") throw new Error("expected a view");
  expect(second.early).toBeUndefined();
  expect(r.calls()).toBe(2);
  expect(r.overlapped()).toBe(false);
  expect(second.panel.computedAt).toBeGreaterThan(first.panel.computedAt);
  expect(readLatestForecast(env, Date.now())?.computedAt).toBe(second.panel.computedAt);

  // Later refreshes draw the stored one again: nothing more is built.
  await live.refresh({ panel: true });
  expect(r.calls()).toBe(2);
});

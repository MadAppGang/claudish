import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfigFileOverride } from "../../config-override.js";
import { allowanceReportSchema } from "./allowance-report-schema.js";
import { AllowanceService, _setAllowanceServiceForTests } from "./allowance-service.js";
import baseline from "./allowance-slower-scenario.baseline.json";
import { DEFAULT_ALLOWANCE_CONFIG, SLOWER_FACTOR } from "./allowance/constants.js";
import { simulate } from "./allowance/simulate.js";
import { sticky } from "./allowance/strategies/sticky.js";
import type { AccountView, ViewWindow } from "./allowance/types.js";
import { _resetLedgerWriterForTests, flushUsageLedger } from "./ledger/ledger-writer.js";
import { readMeasuredPriority } from "./priority.js";
import { AccountRegistry, setAccountRegistryForTests } from "./registry.js";

const H = 3_600_000;
const T = Date.parse("2026-10-26T00:00:00Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
let dir: string;
let config: string;
let accountsDir: string;
let oldAccounts: string | undefined;
let oldZone: string;
let serial = 0;

/**
 * `value` with every non-integer number rounded to 12 significant digits. The baseline was
 * recorded on macOS; Linux's math library answers `Math.exp` and `Math.log` a few units in the
 * last place apart (p10 0.004881256552964599 on macOS, ...593 on Linux), so the report is
 * compared at a precision both reproduce.
 */
function roundFloats(value: unknown): unknown {
  if (typeof value === "number") {
    return Number.isInteger(value) ? value : Number(value.toPrecision(12));
  }
  if (Array.isArray(value)) return value.map(roundFloats);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, roundFloats(v)]));
  }
  return value;
}

function window(usedFraction: number, resetAt: number) {
  return {
    key: "len:10080",
    slot: "secondary",
    lengthMinutes: 10080,
    usedFraction,
    resetAt,
    rejected: false,
    quantum: 0.01,
  };
}
function row(
  at: number,
  accountId: string,
  inTok: number,
  windows: ReturnType<typeof window>[] | null = null
) {
  return {
    v: 1,
    kind: "response",
    at,
    id: `test-${serial++}:0:${accountId}`,
    provider: "openai-codex",
    accountId,
    label: accountId === A ? "work" : "home",
    planClass: "pro",
    session: "11111111-aaaa-bbbb-cccc-123456789abc",
    model: "contract-model",
    reason: null,
    outcome: "ok",
    inTok,
    cacheReadTok: 0,
    cacheWriteTok: 0,
    outTok: 0,
    finalInTok: inTok,
    windows,
  };
}
function seed(used = [0.97, 0.01], resetHours = [72, 96], rate = 1e6) {
  const rows: ReturnType<typeof row>[] = [];
  for (const id of [A, B]) {
    const start = T - 8 * 24 * H;
    for (const [hours, fraction, tokens] of [
      [0, 0.1, 0],
      [1, 0.22, 12e6],
      [3, 0.34, 12e6],
      [6, 0.46, 12e6],
    ])
      rows.push(row(start + hours! * H, id, tokens!, [window(fraction!, T - H)]));
  }
  for (let i = 7 * 24; i > 0; i--) rows.push(row(T - i * H + H / 2, A, rate));
  for (const [i, id] of [A, B].entries())
    rows.push(row(T - H / 4, id, 0, [window(used[i]!, T + resetHours[i]! * H)]));
  const days = new Map<string, ReturnType<typeof row>[]>();
  for (const r of rows) {
    const day = new Date(r.at).toISOString().slice(0, 10);
    days.set(day, [...(days.get(day) ?? []), r]);
  }
  const raw = join(accountsDir, "usage/raw");
  mkdirSync(raw, { recursive: true });
  for (const [day, entries] of days)
    writeFileSync(
      join(raw, day + ".jsonl"),
      entries
        .sort((a, b) => a.at - b.at)
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      { mode: 0o600 }
    );
}
async function report() {
  const svc = new AllowanceService(
    {
      HOME: dir,
      CLAUDE_CONFIG_DIR: join(dir, ".claude"),
      CLAUDISH_ACCOUNTS_DIR: accountsDir,
      CLAUDISH_DISABLE_KEYCHAIN: "1",
      CLAUDISH_DISABLE_OP: "1",
      CLAUDISH_DISABLE_CATALOG_WARM: "1",
    },
    () => T
  );
  const raw = await svc.report("openai-codex", 168 * H);
  expect(allowanceReportSchema.safeParse(raw).success).toBe(true);
  return allowanceReportSchema.parse(raw);
}
/** The `slower` block an older claudish emitted; current reports no longer carry it. */
const OLDER_SLOWER = { factor: 0.667, switches: [], blocked: [] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "allowance-slower-scenario-"));
  config = join(dir, "config.json");
  accountsDir = join(dir, "accounts");
  mkdirSync(accountsDir);
  oldAccounts = process.env.CLAUDISH_ACCOUNTS_DIR;
  // The forecast follows the local hours of the week; the baseline was recorded in UTC.
  // The zone is put back by name: with TZ deleted, Bun reads the machine's zone.
  oldZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = "UTC";
  process.env.CLAUDISH_ACCOUNTS_DIR = accountsDir;
  setConfigFileOverride(config);
  writeFileSync(
    config,
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: {
        "openai-codex": {
          generation: 1,
          strategy: "sticky",
          accounts: [A, B].map((id) => ({
            id,
            label: id,
            store: "file",
            addedAt: "2026-10-20T00:00:00Z",
          })),
        },
      },
    })
  );
  setAccountRegistryForTests(
    new AccountRegistry({
      configPath: () => config,
      legacyCodexPath: () => join(dir, "absent.json"),
      env: { CLAUDISH_DISABLE_KEYCHAIN: "1" },
    })
  );
  writeFileSync(
    join(accountsDir, "state.json"),
    JSON.stringify({
      version: 1,
      providers: { "openai-codex": { active: A, accounts: {} } },
    })
  );
});
afterEach(async () => {
  _setAllowanceServiceForTests(undefined);
  setAccountRegistryForTests(null);
  setConfigFileOverride(null);
  await flushUsageLedger();
  _resetLedgerWriterForTests();
  if (oldAccounts === undefined) delete process.env.CLAUDISH_ACCOUNTS_DIR;
  else process.env.CLAUDISH_ACCOUNTS_DIR = oldAccounts;
  process.env.TZ = oldZone;
  rmSync(dir, { recursive: true, force: true });
});

describe("MTL-298 slower scenario black-box contract", () => {
  test("C1 current reports carry no slower rerun; an older v1 report that does still parses", async () => {
    seed();
    const r = await report();
    expect(r.trajectory.slower).toBeUndefined();
    const older = structuredClone(r);
    older.trajectory.slower = OLDER_SLOWER;
    expect(allowanceReportSchema.safeParse(older).success).toBe(true);
  }, 30000);

  test("C2 an older report's slower factor must lie strictly between zero and one", async () => {
    seed();
    const r = await report();
    for (const factor of [0, 1, -0.1, 1.1]) {
      const changed = structuredClone(r);
      changed.trajectory.slower = { ...OLDER_SLOWER, factor };
      expect(allowanceReportSchema.safeParse(changed).success).toBe(false);
    }
  }, 30000);

  test("C3 switches are ordered by usual, and an invalid switch or run is refused", async () => {
    seed();
    const r = await report();
    expect(r.trajectory.switches!.some((s) => s.accountId === B)).toBe(true);
    const switches = r.trajectory.switches!;
    expect(switches.map((s) => s.usual)).toEqual(switches.map((s) => s.usual).sort());
    for (const s of switches) {
      expect(Date.parse(s.soonest)).toBeLessThanOrEqual(Date.parse(s.usual));
      expect(Date.parse(s.usual)).toBeLessThanOrEqual(Date.parse(s.latest));
    }
    const badSwitch = structuredClone(r);
    badSwitch.trajectory.switches = [{ ...r.trajectory.switches![0]!, probability: 1.01 }];
    expect(allowanceReportSchema.safeParse(badSwitch).success).toBe(false);
    const badRun = structuredClone(r);
    badRun.trajectory.blocked = [
      { from: r.generatedAt, to: r.generatedAt, kind: "invalid", probability: 1.01 },
    ] as unknown as typeof badRun.trajectory.blocked;
    expect(allowanceReportSchema.safeParse(badRun).success).toBe(false);
  }, 30000);

  test("C5 these seeded pools keep their blocked-run regression checks", async () => {
    seed([0.8, 0.8], [100, 120], 1e6);
    const blocked = await report();
    expect(blocked.trajectory.blocked.length).toBeGreaterThan(0);
    seed([0.1, 0.1], [72, 96], 100);
    const clear = await report();
    expect(clear.trajectory.blocked).toEqual([]);
  }, 30000);

  test("C6 C27 the report matches the rounded additive v1 baseline", async () => {
    seed();
    const current = await report();
    expect(roundFloats(current)).toEqual(roundFloats(baseline));
  }, 30000);

  test("C10 a report writes the measured priority order: weekly allowance, most first", async () => {
    seed();
    await report();
    const measured = readMeasuredPriority({ CLAUDISH_ACCOUNTS_DIR: accountsDir }, "openai-codex");
    expect(measured?.at).toBe(T);
    // The two accounts are the same size: within the uncertainty the list order stands.
    expect(measured?.order).toEqual([A, B]);
    expect(measured?.weeklyTokens[A]).toBeGreaterThan(0);
    expect(measured?.weeklyTokens[B]).toBeGreaterThan(0);
  }, 30000);

  test("C9 sticky reset divergence creates a 7d gap only in the slower scenario", () => {
    function account(
      id: string,
      order: number,
      lengthMinutes: number,
      remaining: number,
      resetHours: number
    ): AccountView {
      const window: ViewWindow = {
        key: `len:${lengthMinutes}`,
        slot: order === 0 ? "primary" : "secondary",
        lengthMinutes,
        remaining,
        resetAt: T + resetHours * H,
        provenance: "observed",
        semantics: "fixed-start",
        quantum: 0.01,
        rejected: false,
      };
      return {
        account: id,
        order,
        windows: [window],
        binding: window.key,
        governing: window.key,
        deliverable: remaining,
        beta: { [window.key]: { value: 0.5, quality: "calibrated", relSd: 0 } },
        kappa: {},
        externalPerHour: { value: 0, quality: "calibrated", relSd: 0 },
        observedAt: T,
      };
    }
    const views = [account(A, 0, 300, 0.2, 2), account(B, 1, 10080, 1, 6)];
    // Each account stops at its switch-at inside the hour, so A leaves its last 10% at every
    // refill; this demand keeps the current path whole and the slower one short.
    const demand = Array.from({ length: 24 }, (_, hour) =>
      hour >= 18 ? 0 : hour === 12 ? 2 : 0.4
    );
    const options = {
      now: T,
      strategy: sticky,
      thread: { account: A, lastSwitchAt: null, contextTokens: 0 },
      poolActive: A,
    };
    // A pool switch-at of 90%: sticky leaves A while it still holds 10%.
    // A stay-then-move rule (`expiry`): priority fill returns to A at each refill and never leaves
    // its 10 % behind, so the divergence this pins exists only under a rule that stays.
    const config = {
      ...DEFAULT_ALLOWANCE_CONFIG,
      thresholds: { switchAt: 0.9 },
      selectionOrder: "expiry" as const,
    };
    const current = simulate(views, demand, config, options);
    const reduced = simulate(
      views,
      demand.map((cu) => cu * SLOWER_FACTOR),
      config,
      options
    );
    expect(current.gaps).toEqual([]);
    expect(current.unserved.every((cu) => cu === 0)).toBe(true);
    expect(reduced.gaps.map((gap) => gap.kind)).toEqual(["7d"]);
    expect(reduced.unserved.flatMap((cu, hour) => (cu > 0 ? [hour] : []))).toEqual([16]);
    expect(reduced.unserved[16]).toBeCloseTo(1 / 5, 8);
  });
});

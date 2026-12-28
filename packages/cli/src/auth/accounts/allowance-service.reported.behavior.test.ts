import { beforeEach, expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowanceReport } from "./allowance-report-schema.js";
import type { AllowanceEvent, ReadingPoint, WindowReading } from "./allowance/types.js";

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "claudish-reported-home-"));
  const accounts = mkdtempSync(join(tmpdir(), "claudish-reported-accounts-"));
  const keys = ["HOME", "CLAUDISH_ACCOUNTS_DIR", "CLAUDE_CONFIG_DIR", "USER"] as const;
  const previous = keys.map((key) => process.env[key]);
  process.env.HOME = home;
  process.env.CLAUDISH_ACCOUNTS_DIR = accounts;
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  delete process.env.USER;
  onTestFinished(() => {
    for (const [index, key] of keys.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(accounts, { recursive: true, force: true });
  });
});

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 26, 12);
const ACCOUNT = "aaaaaaaaaaaa";
const LOCAL_RATE = 2_000_000;

type PoolBurn = {
  week: number | null;
  day: number | null;
  safe: number | null;
  hiddenUpTo: number | null;
};
type Burn = AllowanceReport["burn"] & { pool?: PoolBurn };
type Scenario = {
  used: number;
  localPerHour?: number;
  elapsed?: number;
  fiveHour?: boolean;
  provider?: "native-anthropic" | "openai-codex";
};

function window(slot: "7d" | "5h", usedFraction: number, resetAt: number): WindowReading {
  const lengthMinutes = (slot === "7d" ? 168 : 5) * 60;
  return {
    key: `len:${lengthMinutes}`,
    slot,
    lengthMinutes,
    usedFraction,
    resetAt,
    rejected: false,
    quantum: 0,
  };
}

async function run({
  used,
  localPerHour = LOCAL_RATE,
  elapsed = 0,
  fiveHour = false,
  provider = "native-anthropic",
}: Scenario) {
  const { buildReport } = await import("./allowance-service.js");
  const { DEFAULT_ALLOWANCE_CONFIG, forecast, initialState, observeAll } = await import(
    "./allowance/index.js"
  );
  const cfg = {
    ...DEFAULT_ALLOWANCE_CONFIG,
    provider: provider === "native-anthropic" ? ("anthropic" as const) : provider,
    strategy: "sticky" as const,
    thresholds: { switchAt: 1 },
  };
  const cal = { offsets: [{ from: 0, offsetMinutes: 0 }] };
  const now = NOW + elapsed;
  const horizonMs = (fiveHour ? 6 : 48) * H;
  const start = NOW - 144 * H;
  const reset = NOW + 24 * H;
  type TimedEvent = Extract<AllowanceEvent, { at: number }>;
  const events: TimedEvent[] = [
    {
      kind: "accounts",
      at: start,
      active: ACCOUNT,
      accounts: [{ id: ACCOUNT, order: 0, enabled: true, planClass: null }],
    },
  ];
  const snapshot = (at: number, fraction: number, short?: ReadingPoint): TimedEvent => ({
    kind: "snapshot",
    at,
    account: ACCOUNT,
    windows: [
      window("7d", fraction, reset),
      ...(short && short.resetAt !== null ? [window("5h", short.usedFraction, short.resetAt)] : []),
    ],
  });
  const shortReading = (at: number, usedFraction: number): ReadingPoint => ({
    at,
    usedFraction,
    resetAt: NOW + 4 * H,
    rejected: false,
  });
  events.push(snapshot(start, 0));
  if (fiveHour) {
    const previous = NOW - H / 2;
    events.push(snapshot(previous, used / 2, shortReading(previous, 0)));
  }
  events.push(snapshot(NOW, used, fiveHour ? shortReading(NOW, 1) : undefined));

  // Uniform input-only tokens land in the middle of each closed hour, never in the open hour.
  for (let i = -168; i < 0 && localPerHour > 0; i++) {
    events.push({
      kind: "response",
      at: NOW + (i + 0.5) * H,
      id: `request-${i}`,
      account: ACCOUNT,
      session: null,
      model: "test-model",
      finalInput: localPerHour,
      tokens: { input: localPerHour, output: 0, cacheRead: 0, cacheWrite: 0 },
      windows: null,
      outcome: "ok",
    });
  }
  const s = observeAll(
    initialState(),
    events.sort((a, b) => a.at - b.at),
    cfg
  );
  const fc = forecast(s, now, horizonMs, cal, cfg);
  const report = buildReport({
    provider,
    s,
    now,
    horizonMs,
    cfg,
    cal,
    fc,
    labels: new Map([[ACCOUNT, "Test account"]]),
    alerts: { active: [], blockedNow: false, status: "ok" },
    ...(provider === "native-anthropic" ? { usageReadTo: null } : {}),
  });
  const { allowanceReportSchema } = await import("./allowance-report-schema.js");
  const parsed = allowanceReportSchema.parse(report);
  return { report: parsed, forecast: fc, pool: (parsed.burn as Burn).pool };
}

async function weekVerdict(result: Awaited<ReturnType<typeof run>>) {
  const { paceVerdict } = await import("../../allowance-panel/row.js");
  const pool = result.pool;
  if (pool?.week == null || pool.safe == null)
    throw new Error("Expected a pool rate and safe pace");
  return paceVerdict(pool.week, pool.safe);
}

function weeklyOutage({ report }: Awaited<ReturnType<typeof run>>): boolean {
  return report.trajectory.blocked.some((gap) => gap.kind === "7d");
}

test("use reported from other devices raises the forecast with no local tokens", async () => {
  const low = await run({ used: 0.24, localPerHour: 0 });
  const high = await run({ used: 0.48, localPerHour: 0 });

  expect(high.forecast.unit).toBe("account-fraction");
  expect(high.forecast.buckets.length).toBeGreaterThan(0);
  expect(high.forecast.buckets.reduce((sum, bucket) => sum + bucket.mean, 0)).toBeGreaterThan(
    low.forecast.buckets.reduce((sum, bucket) => sum + bucket.mean, 0)
  );
  if (low.pool?.week == null || high.pool?.week == null)
    throw new Error("Expected both pool rates");
  // One account, 144 covered hours. Weekly shares: (0.24 and 0.48) × 168/144.
  expect(low.pool.week).toBeCloseTo(0.28, 4);
  expect(high.pool.week).toBeCloseTo(0.56, 4);
});

test("doubling only local tokens keeps the pool's verdict, safe pace, outages and accounts needed", async () => {
  const base = await run({ used: 0.98 });
  const doubled = await run({ used: 0.98, localPerHour: 2 * LOCAL_RATE });

  // 98% already used, 2% left until the refill in 24 h. At 0.98/144 per hour, 2% lasts about 3 h.
  expect(weeklyOutage(base)).toBe(true);
  expect(base.report.accountsNeeded?.add).toBeGreaterThan(0);
  expect(doubled.report.burn.week!).toBeGreaterThan(base.report.burn.week!);
  expect(await weekVerdict(doubled)).toBe(await weekVerdict(base));
  expect(doubled.pool?.safe).toBe(base.pool?.safe ?? null);
  expect(doubled.report.trajectory.gaps).toEqual(base.report.trajectory.gaps);
  expect(doubled.report.trajectory.blocked).toEqual(base.report.trajectory.blocked);
  expect(doubled.report.accountsNeeded).toEqual(base.report.accountsNeeded);
});

test("a minute without a new reading or refill leaves the week verdict unchanged", async () => {
  const first = await run({ used: 0.98 });
  const later = await run({ used: 0.98, elapsed: 60_000 });
  expect(await weekVerdict(later)).toBe(await weekVerdict(first));
});

for (const [used, out] of [
  [0.24, false],
  [0.98, true],
] as const) {
  test(`the week verdict agrees with a weekly outage when used is ${used}`, async () => {
    const result = await run({ used });
    const verdict = await weekVerdict(result);

    // In the first 24 h the mean draw is 24 × used/144: 4% against 76% left,
    // or about 16% against 2% left. Only the latter exhausts before the refill.
    expect(weeklyOutage(result)).toBe(out);
    expect(verdict === "a bit fast" || verdict === "too fast").toBe(out);
    expect(result.pool!.week! > result.pool!.safe!).toBe(out);
  });
}

test("an exhausted 5-hour window can block while the weekly window still has room", async () => {
  const blocked = await run({ used: 0.2, fiveHour: true, localPerHour: 0 });
  // Weekly: 80% remains. Short: 0% remains for the next 4 h, within the 6 h horizon.
  expect(blocked.report.trajectory.blocked.map((gap) => gap.kind)).toContain("5h");
  expect(weeklyOutage(blocked)).toBe(false);
});

test("Claude exposes pool burn separately from local short, long and weekly token rates", async () => {
  const { report, pool } = await run({ used: 0.48 });

  expect(report.burn.sustainable).toBeNull();
  expect(report.burn).toMatchObject({
    // Each of the 168 complete hours carries exactly 2 million input tokens.
    short: LOCAL_RATE,
    long: LOCAL_RATE,
    week: LOCAL_RATE,
    weekHours: 168,
  });
  if (pool?.week == null || pool.day == null) throw new Error("Expected pool day and week rates");
  // `0.48 / 144` per hour, extrapolated to 168 h, makes 0.56 for both spans at this constant pace.
  expect(pool.week).toBeCloseTo(0.56, 4);
  expect(pool.day).toBeCloseTo(0.56, 4);
  expect(pool?.hiddenUpTo).toBe(0); // No window ended.
  expect(pool?.safe).toEqual(expect.any(Number));
});

test("Codex keeps its token burn and does not gain pool fields", async () => {
  const { report, pool } = await run({ provider: "openai-codex", used: 0.48 });

  expect(report.provider).toBe("openai-codex");
  expect(pool).toBeUndefined();
  expect(report.burn.readTo).toBeUndefined();
  expect(report.burn.sized).toBeUndefined();
  // 168 complete hours with 2 million input tokens each keep all three rates at 2M/h.
  expect(report.burn).toMatchObject({
    short: LOCAL_RATE,
    long: LOCAL_RATE,
    week: LOCAL_RATE,
    weekHours: 168,
  });
});

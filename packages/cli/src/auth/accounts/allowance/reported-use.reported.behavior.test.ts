import { beforeEach, expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountTrack, AccountView, AllowanceState, Estimate, ReadingPoint } from "./types.js";

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "claudish-reported-home-"));
  const accounts = mkdtempSync(join(tmpdir(), "claudish-reported-accounts-"));
  const keys = ["HOME", "CLAUDISH_ACCOUNTS_DIR", "CLAUDE_CONFIG_DIR", "USER", "TZ"] as const;
  // With TZ deleted, Bun reads the machine's zone, not the UTC the test runner starts in.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const previous = keys.map((key) => process.env[key] ?? (key === "TZ" ? zone : undefined));
  process.env.HOME = home;
  process.env.CLAUDISH_ACCOUNTS_DIR = accounts;
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  delete process.env.USER;
  process.env.TZ = "UTC";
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
const at = (hours: number) => NOW + hours * H;
const reading = (hour: number, usedFraction: number, reset: number): ReadingPoint => ({
  at: at(hour),
  usedFraction,
  resetAt: at(reset),
  rejected: false,
});

const examples = [
  {
    name: "does not refund late lower readings or count the rise back twice",
    readings: [reading(-6, 0.5, 8), reading(-4, 0.25, 8), reading(-2, 0.5, 8), reading(0, 0.75, 8)],
    from: -16,
    to: 0,
    // 0.5 + 0 + 0 + 0.25; the current window has no hidden use.
    used: 0.75,
    hidden: 0,
  },
  {
    name: "starts from zero after a refill between readings",
    readings: [reading(-4, 0.75, -2), reading(2, 0.25, 22)],
    from: -2,
    to: 2,
    now: 2,
    // The old unseen tail ends at the left edge. The new window adds 0.25.
    used: 0.25,
    hidden: 0,
  },
  {
    name: "prorates a rise over the part of a gap that lies in the span",
    readings: [reading(-8, 0.25, 8), reading(0, 0.75, 8)],
    from: -6,
    to: -2,
    // A rise of 0.5 over 8 hours contributes 0.5 × 4/8.
    used: 0.25,
    hidden: 0,
  },
  {
    name: "keeps readings with reset times minutes apart in the same window",
    readings: [reading(-8, 0.5, 8), reading(0, 0.75, 8.25)],
    from: -16,
    to: 0,
    // Resets differ by 15 minutes. One window contributes 0.5 + 0.25.
    used: 0.75,
    hidden: 0,
  },
  {
    name: "spreads the sole reading from the start of its window",
    readings: [reading(0, 0.5, 16)],
    from: -4,
    to: 0,
    // The 24-hour window starts at -8 h. The span contains half of the 0.5 rise.
    used: 0.25,
    hidden: 0,
  },
  {
    name: "ignores a future reading even when it falls in the requested span",
    readings: [reading(-1, 0.25, 8), reading(1, 0.75, 8)],
    from: -16,
    to: 2,
    // Only the 0.25 reading at -1 h is known at now. The window is open.
    used: 0.25,
    hidden: 0,
  },
  {
    name: "bounds the unseen tail of an ended window without adding it to use",
    readings: [reading(-8, 0.5, -4)],
    from: -6,
    to: 0,
    // No known rise overlaps. Hidden use is (1 - 0.5) × 2/4 of the unseen tail.
    used: 0,
    hidden: 0.25,
  },
  {
    name: "counts more than one full allowance across a refill",
    readings: [reading(-3, 0.75, -2), reading(0, 0.5, 22)],
    from: -26,
    to: 0,
    // 0.75 + 0.5 = 1.25. The old window can hide 1 - 0.75 in its final hour.
    used: 1.25,
    hidden: 0.25,
  },
  {
    name: "returns no use or unseen tail with no readings",
    readings: [],
    from: -24,
    to: 0,
    // There is no observed rise and no known window with an unseen tail.
    used: 0,
    hidden: 0,
  },
];

for (const example of examples) {
  test(example.name, async () => {
    const { reportedUse } = await import("./reported-use.js");
    const result = reportedUse(
      example.readings,
      24 * H,
      at(example.from),
      at(example.to),
      at(example.now ?? 0)
    );
    expect(result.used).toBeCloseTo(example.used, 10);
    expect(result.hiddenUpTo).toBeCloseTo(example.hidden, 10);
  });
}

function account(id: string, readings: ReadingPoint[], enabled = true): AccountTrack {
  return {
    id,
    order: 0,
    enabled,
    planClass: null,
    served: [],
    lastCompleteAt: NOW,
    windows: {
      "7d": {
        key: "7d",
        slot: "7d",
        lengthMinutes: 7 * 24 * 60,
        quantum: 0,
        readings,
        missedComplete: 0,
        retired: false,
      },
    },
  };
}

function state(accounts: AccountTrack[]): AllowanceState {
  return {
    version: 1,
    accounts: Object.fromEntries(accounts.map((row) => [row.id, row])),
    demand: [],
    sessions: {},
    seen: [],
    censorOpenAt: null,
    lastAt: NOW,
  };
}

const weightedState = () =>
  state([
    account("large", [reading(-48, 0, 120), reading(0, 0.48, 120)]),
    account("small", [reading(-24, 0, 120), reading(0, 0.24, 120)], false),
  ]);
const sizes = { large: 1, small: 0.5, "not-in-the-pool": 1 };

test("weights only pool accounts, including disabled ones, over covered hours", async () => {
  const { reportedRates } = await import("./reported-use.js");
  const result = reportedRates(weightedState(), NOW, sizes);

  // First reading is 48 h ago; the day is all 24 h. Week: (0.48 + 0.24 × 0.5)/48.
  // Day: half the large account's rise, plus all the small one: (0.24 + 0.24 × 0.5)/24.
  expect(result).toMatchObject({ weekHours: 48, dayHours: 24, hiddenUpTo: 0 }); // No ended window.
  expect(result.week).toBeCloseTo(0.0125, 10);
  expect(result.day).toBeCloseTo(0.015, 10);
});

test("missing transcripts change neither coverage nor the reported rates", async () => {
  const { reportedRates } = await import("./reported-use.js");
  const input = weightedState();
  const withUnknown = { ...input, unknown: [{ from: at(-24), to: NOW }] };
  expect(reportedRates(withUnknown, NOW, sizes)).toEqual(reportedRates(input, NOW, sizes));
});

for (const hours of [5, 6, 23, 24]) {
  test(`applies the day and week minimums at ${hours} covered hours`, async () => {
    const { reportedRates } = await import("./reported-use.js");
    const input = state([account("a", [reading(-hours, 0, 120), reading(0, hours / 100, 120)])]);
    const result = reportedRates(input, NOW, { a: 1 });

    // Both spans begin at the first reading here. Use = hours/100, so the rate is 0.01/h.
    // Day starts at 6 covered hours; week starts at 24. The current window hides nothing.
    expect(result).toMatchObject({ dayHours: hours, weekHours: hours, hiddenUpTo: 0 });
    if (hours < 6) expect(result.day).toBeNull();
    else expect(result.day).toBeCloseTo(0.01, 10);
    if (hours < 24) expect(result.week).toBeNull();
    else expect(result.week).toBeCloseTo(0.01, 10);
  });
}

function view(
  account: string,
  size?: number,
  quality: Estimate["quality"] = "calibrated"
): AccountView {
  return {
    account,
    order: 0,
    binding: "7d",
    governing: "7d",
    deliverable: 1,
    kappa: {},
    windows: [
      {
        key: "7d",
        slot: "7d",
        lengthMinutes: 7 * 24 * 60,
        quantum: 0,
        remaining: 1,
        resetAt: at(120),
        provenance: "observed",
        semantics: "fixed-start",
        rejected: false,
      },
    ],
    beta: size === undefined ? {} : { "7d": { value: 1 / size, quality, relSd: 0 } },
    sizing:
      quality === "calibrated" || quality === "coarse"
        ? "measured"
        : quality === "peer"
          ? "peer"
          : undefined,
    externalPerHour: { value: 0, quality: "prior", relSd: 0 },
    observedAt: NOW,
  };
}

test("uses the median measured weekly size for every member of a plan group", async () => {
  const { relativeSizes } = await import("./reported-use.js");
  const views = [
    view("a", 20),
    view("b", 90, "coarse"),
    view("c", 50),
    view("big", 100),
    view("borrowed", 1000, "peer"),
    view("prior", 1000, "prior"),
    view("unmeasured", undefined, "prior"),
  ];
  const groups = {
    a: "small",
    b: "small",
    c: "small",
    borrowed: "small",
    prior: "small",
    big: "large",
    unmeasured: "other",
  };

  // Median(20, 50, 90) / 100 = 0.5; largest and unmeasured groups are 1.
  const result = relativeSizes(views, groups);
  expect(result).toEqual({
    a: 0.5,
    b: 0.5,
    c: 0.5,
    borrowed: 0.5,
    prior: 0.5,
    big: 1,
    unmeasured: 1,
  });
});

test("keeps equal sizes when only one group has its own measurement", async () => {
  const { relativeSizes } = await import("./reported-use.js");
  // A borrowed estimate is not a second measured group, so both accounts stay at 1.
  expect(relativeSizes([view("a", 20), view("b", 10, "peer")], { a: "x", b: "y" })).toEqual({
    a: 1,
    b: 1,
  });
});

test("keeps equal sizes when no group has a measurement", async () => {
  const { relativeSizes } = await import("./reported-use.js");
  // A prior and a missing size supply no measurements, so both accounts stay at 1.
  expect(
    relativeSizes([view("a", 20, "prior"), view("b", undefined, "prior")], { a: "x", b: "y" })
  ).toEqual({ a: 1, b: 1 });
});

test("keeps the relative size of a far smaller group positive", async () => {
  const { relativeSizes } = await import("./reported-use.js");
  const result = relativeSizes([view("tiny", 1), view("huge", 1e6)], {
    tiny: "x",
    huge: "y",
  });

  // 1 / 10^6 = 0.000001, inside the contract's (0, 1].
  expect(result.tiny!).toBeGreaterThan(0);
  expect(result.tiny!).toBeLessThanOrEqual(1);
  expect(result.huge).toBe(1); // The largest measured group is the reference.
});

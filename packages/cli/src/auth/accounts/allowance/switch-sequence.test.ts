import { describe, expect, test } from "bun:test";
import { followCandidatesOf, nextFollowTarget } from "../claude-follow.js";
import type { SimResult } from "./simulate.js";
import { switchesOf } from "./trajectory.js";
import type { AccountView } from "./types.js";

const H = 3_600_000;
const T = Date.parse("2026-12-02T23:00:00Z");
const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"].map((x) => x.padEnd(12, "0"));
const [A1, , A3, A4, , A6, , A8] = ids as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
const views = ids.map((account, order) => ({ account, order }) as AccountView);

/** One path: the active account A8 serves, then each `[account, hour]` takes over in turn. */
function path(steps: [string, number][]): SimResult {
  const decisions = [{ k: 0, account: A8, reason: "sticky", usedPlan: false, cu: 1 }];
  for (const [account, k] of steps)
    decisions.push({ k, account, reason: "sticky", usedPlan: false, cu: 1 });
  return { start: T, decisions } as unknown as SimResult;
}

/**
 * Jack's pool on 2026-12-02: when A8 runs dry the rule drains A1, A3 and A4 (a few percent each)
 * within the hour, then A6 serves for long. On every path A4 comes before A6, but A6 is not
 * reached on the paths where A4 comes late, so A6's median time is EARLIER than A4's.
 */
const paths = [
  path([
    [A1, 10],
    [A3, 10],
    [A4, 10],
    [A6, 11],
  ]),
  path([
    [A1, 12],
    [A3, 12],
    [A4, 12],
    [A6, 13],
  ]),
  path([
    [A1, 30],
    [A3, 31],
    [A4, 40],
  ]),
  path([
    [A1, 31],
    [A3, 32],
    [A4, 41],
  ]),
];

describe("switches are the sequence the switching rule follows", () => {
  const switches = switchesOf(paths, views, A8, T, T + 168 * H);

  test("in path order: every path takes A4 before A6", () => {
    expect(switches.map((s) => s.account)).toEqual([A1, A3, A4, A6]);
  });

  test("times never run backwards along the sequence, so a reader sorting by time keeps it", () => {
    const byTime = [...switches].sort((a, b) => a.q.p50 - b.q.p50).map((s) => s.account);
    expect(byTime).toEqual(switches.map((s) => s.account));
    for (let i = 1; i < switches.length; i++) {
      for (const k of ["p10", "p25", "p50", "p75", "p90"] as const) {
        expect(switches[i]!.q[k]).toBeGreaterThanOrEqual(switches[i - 1]!.q[k]);
      }
    }
  });

  test("the first takeover is the switching rule's next account", () => {
    // A1's week resets first, so the rule's ranking takes it as the paths do.
    const usage = (used: number, resetAt = T + 90 * H) => ({
      observedAt: T,
      windows: [{ slot: "7d", displayId: "7d", usedFraction: used, resetAt }],
    });
    const left: Record<string, number> = { [A1]: 0.97, [A3]: 0.95, [A4]: 0.97, [A6]: 0.48 };
    const rows = ids.map((id) => ({
      ref: { provider: "native-anthropic" as const, id, label: id },
      record: { id } as never,
      state: { usage: usage(left[id] ?? 1, id === A1 ? T + 20 * H : T + 90 * H) },
      holder: id === A8 ? ({ kind: "claude-code" } as never) : ({ kind: "claudish" } as never),
    }));
    expect(nextFollowTarget(followCandidatesOf(rows), A8, T, {})).toBe(switches[0]!.account);
  });
});

describe("the sequence is one future that really happens", () => {
  /** The takeovers of one path, in order, as `[account, ms]`. */
  const legsOf = (r: SimResult) =>
    (r.decisions as { k: number; account: string }[])
      .slice(1)
      .map((d) => [d.account, T + d.k * H] as const);

  // Two futures. In half the paths A1 runs dry at hour 10 and A6 serves from hour 20; in the other
  // half A3 takes over at hour 10 (and 0.6 min) and A6 at hour 40. Chaining each account's own
  // median gives A1 → A3 → A6 with a 0.6-minute leg for A1, which no path has: on no path does A3
  // follow A1.
  const alt = [
    path([
      [A1, 10],
      [A6, 20],
    ]),
    path([
      [A1, 10],
      [A6, 20],
    ]),
    path([
      [A3, 10.01],
      [A6, 40],
    ]),
    path([
      [A3, 10.01],
      [A6, 40],
    ]),
  ];
  const sw = switchesOf(alt, views, A8, T, T + 168 * H);

  test("every leg is two takeovers in a row on one path, at that path's times", () => {
    expect(sw.length).toBeGreaterThan(0);
    const onOnePath = alt.some((r) => {
      const legs = legsOf(r);
      return (
        legs.length === sw.length &&
        legs.every(([account, at], i) => sw[i]!.account === account && sw[i]!.q.p50 === at)
      );
    });
    expect(onOnePath).toBe(true);
  });

  test("no leg is shorter than a usage read cycle unless the path has it", () => {
    for (let i = 1; i < sw.length; i++) {
      expect(sw[i]!.q.p50 - sw[i - 1]!.q.p50).toBeGreaterThanOrEqual(60_000);
    }
    expect(sw.map((s) => s.account)).toEqual([A1, A6]);
  });

  test("each account keeps its own spread and how likely it takes over at all", () => {
    const a6 = sw.find((s) => s.account === A6)!;
    expect(a6.probability).toBe(1);
    expect(a6.q.p10).toBeLessThanOrEqual(a6.q.p50);
    expect(a6.q.p90).toBeGreaterThanOrEqual(T + 40 * H - H);
    expect(sw.find((s) => s.account === A1)!.probability).toBe(0.5);
  });
});

test("takeovers inside one hour are timed by the share of the hour's tokens served before them", () => {
  // Hour 10: A8 serves 6 units, then A1 1 unit, then A3 1 unit (8 in all).
  const r = {
    start: T,
    decisions: [
      { k: 0, account: A8, reason: "sticky", usedPlan: false, cu: 1 },
      { k: 10, account: A8, reason: "sticky", usedPlan: false, cu: 6 },
      { k: 10, account: A1, reason: "sticky", usedPlan: false, cu: 1 },
      { k: 10, account: A3, reason: "sticky", usedPlan: false, cu: 1 },
    ],
  } as unknown as SimResult;
  const sw = switchesOf([r], views, A8, T, T + 168 * H);
  expect(sw.map((s) => s.account)).toEqual([A1, A3]);
  expect(sw[0]!.q.p50).toBe(T + 10 * H + 0.75 * H);
  expect(sw[1]!.q.p50).toBe(T + 10 * H + 0.875 * H);
});

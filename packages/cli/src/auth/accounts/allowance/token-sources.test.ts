/** The one list of token sources the model reads, and how several add up. */

import { describe, expect, test } from "bun:test";
import { initialState } from "./state.js";
import { type TokenSource, mergeSources, tokenSources, tokenUse } from "./token-sources.js";

const H = 3_600_000;

const source = (over: Partial<TokenSource>): TokenSource => ({
  demand: [],
  served: {},
  recordedFrom: 0,
  unknown: [],
  censorOpenAt: null,
  ...over,
});

describe("tokenSources", () => {
  test("this machine is the one source, its lists the state's own", () => {
    const s = initialState();
    s.demand = [{ hour: 0, cu: 5, n: 1, censoredMinutes: 0 }];
    s.recordedFrom = 0;
    s.unknown = [{ from: H, to: 2 * H }];
    expect(tokenSources(s)).toHaveLength(1);
    const use = tokenUse(s);
    expect(use.demand).toBe(s.demand);
    expect(use.unknown).toBe(s.unknown);
    expect(use.recordedFrom).toBe(0);
  });
});

describe("mergeSources", () => {
  test("the hours and each account's use add up, in time order", () => {
    const use = mergeSources([
      source({
        demand: [
          { hour: 0, cu: 5, n: 1, censoredMinutes: 0 },
          { hour: 2 * H, cu: 1, n: 1, censoredMinutes: 10, noAccountCu: 1 },
        ],
        served: { a: [{ at: 10, cu: 5 }] },
      }),
      source({
        demand: [
          { hour: H, cu: 7, n: 2, censoredMinutes: 0 },
          { hour: 2 * H, cu: 2, n: 1, censoredMinutes: 4 },
        ],
        served: { a: [{ at: 5, cu: 3 }], b: [{ at: 1, cu: 4 }] },
      }),
    ]);
    expect(use.demand).toEqual([
      { hour: 0, cu: 5, n: 1, censoredMinutes: 0 },
      { hour: H, cu: 7, n: 2, censoredMinutes: 0 },
      { hour: 2 * H, cu: 3, n: 2, censoredMinutes: 10, noAccountCu: 1 },
    ]);
    expect(use.served).toEqual({
      a: [
        { at: 5, cu: 3 },
        { at: 10, cu: 5 },
      ],
      b: [{ at: 1, cu: 4 }],
    });
  });

  test("an hour is known only where every source knows it", () => {
    const use = mergeSources([
      source({ recordedFrom: H, unknown: [{ from: 3 * H, to: 5 * H }] }),
      source({
        recordedFrom: 2 * H,
        unknown: [
          { from: 4 * H, to: 6 * H },
          { from: 9 * H, to: 10 * H },
        ],
      }),
    ]);
    expect(use.recordedFrom).toBe(2 * H);
    expect(use.unknown).toEqual([
      { from: 3 * H, to: 6 * H },
      { from: 9 * H, to: 10 * H },
    ]);
  });
});

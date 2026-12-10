/**
 * A takeover's time is its share of the bucket's served cu before it, mapped onto the bucket. The
 * first bucket is the part of the hour still ahead (now → the hour's end), so a takeover there is
 * never earlier than now and never bunched at now; later buckets are whole hours.
 */

import { expect, test } from "bun:test";
import type { SimResult } from "./simulate.js";
import { allTakeovers } from "./trajectory.js";

const H = 3_600_000;
const START = Date.parse("2026-12-06T03:00:00Z");
const NOW = START + 50 * 60_000;
const END = START + 48 * H;

function result(decisions: { k: number; account: string; cu: number }[]): SimResult {
  return { start: START, decisions } as unknown as SimResult;
}

test("a takeover halfway through the first bucket lands halfway through what is left of the hour", () => {
  const r = result([
    { k: 0, account: "a", cu: 50 },
    { k: 0, account: "b", cu: 50 },
  ]);
  // 10 minutes are left of the hour: halfway is 5 minutes from now.
  expect(allTakeovers(r, "a", NOW, END)).toEqual([["b", NOW + 5 * 60_000]]);
});

test("a takeover at the first decision is now; later buckets are whole hours from their start", () => {
  const r = result([
    { k: 0, account: "b", cu: 10 },
    { k: 2, account: "b", cu: 30 },
    { k: 2, account: "c", cu: 10 },
  ]);
  expect(allTakeovers(r, "a", NOW, END)).toEqual([
    ["b", NOW],
    ["c", START + 2.75 * H],
  ]);
});

test("ordered and spaced within the first bucket: no takeover before now", () => {
  const r = result([
    { k: 0, account: "a", cu: 20 },
    { k: 0, account: "b", cu: 20 },
    { k: 0, account: "c", cu: 60 },
  ]);
  const times = allTakeovers(r, "a", NOW, END).map(([, t]) => t);
  expect(times).toEqual([NOW + 2 * 60_000, NOW + 4 * 60_000]);
  expect(times.every((t) => t >= NOW)).toBe(true);
});

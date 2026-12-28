import { describe, expect, test } from "bun:test";
import { unknownSpans } from "./day-read.js";

const H = 3_600_000;
const DAY = 24 * H;
const at = (iso: string) => Date.parse(`${iso}Z`);
const D22 = at("2026-12-22T00:00:00");
const D23 = D22 + DAY;
const D24 = D23 + DAY;
const D26 = D22 + 4 * DAY;
const NOW = D26 + 12 * H + 20 * 60_000;
const ITEM = "aabbccdd";
const OTHER = "eeff0011";

type Input = Parameters<typeof unknownSpans>[0];

function spans(o: Partial<Input> & { read: Record<string, { from: number; to: number }> | null }) {
  const { read, ...rest } = o;
  return unknownSpans({
    now: NOW,
    firstAt: D22 + 5 * H,
    cursor: read === null ? null : { files: {}, read },
    itemsOf: () => [],
    marked: () => false,
    ...rest,
  });
}

describe("the hours whose use is not known", () => {
  test("none when every day since the first recorded one is inside every item's interval", () => {
    expect(spans({ read: { [ITEM]: { from: D22, to: NOW } } })).toEqual([]);
  });

  test("none without a cursor file: nothing says what was read", () => {
    expect(spans({ read: null })).toEqual([]);
  });

  test("none before anything was recorded", () => {
    expect(spans({ read: {}, firstAt: null })).toEqual([]);
  });

  test("a day partly outside the interval is unknown as a whole", () => {
    expect(spans({ read: { [ITEM]: { from: D23 + 1, to: NOW } } })).toEqual([
      { from: D22, to: D24 },
    ]);
  });

  test("the mark makes a day known whatever the interval says", () => {
    const marked = (day: string) => day === "2026-12-22";
    expect(spans({ marked, read: { [ITEM]: { from: D24, to: NOW } } })).toEqual([
      { from: D23, to: D24 },
    ]);
  });

  test("an item only a day's own observations name counts for that day", () => {
    const itemsOf = (from: number) => (from === D23 ? [OTHER] : []);
    expect(spans({ itemsOf, read: { [ITEM]: { from: D22, to: NOW } } })).toEqual([
      { from: D23, to: D24 },
    ]);
  });

  test("a cursor that names no item, or an item with no interval, has read nothing", () => {
    const all = [{ from: D22, to: D26 + 13 * H }];
    expect(spans({ read: {} })).toEqual(all);
    const files = { "0011223344556677": { dev: 1, ino: 1, size: 1, offset: 1, item: OTHER } };
    expect(
      spans({ read: null, cursor: { files, read: { [ITEM]: { from: D22, to: NOW } } } })
    ).toEqual(all);
  });
});

describe("the day in progress", () => {
  test("is known while the usage was read within ten minutes", () => {
    expect(spans({ read: { [ITEM]: { from: D22, to: NOW - 600_000 } } })).toEqual([]);
  });

  test("is unknown from the hour the reading stopped in", () => {
    const read = { [ITEM]: { from: D22, to: D26 + 9 * H + 50 * 60_000 } };
    expect(spans({ read })).toEqual([{ from: D26 + 9 * H, to: D26 + 13 * H }]);
  });

  test("a day that ended a moment ago is judged as read up to now", () => {
    const now = D26 + 4 * 60_000;
    expect(spans({ now, read: { [ITEM]: { from: D22, to: D26 - 60_000 } } })).toEqual([]);
  });
});

import { describe, expect, test } from "bun:test";
import { daySpans, unknownSpans } from "./day-read.js";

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

/** One transcript of each item, as the cursor names it. */
const transcriptsOf = (...items: string[]) =>
  Object.fromEntries(
    items.map((item) => [`${item}${item}`, { dev: 1, ino: 1, size: 1, offset: 1, item }])
  );

function spans(o: Partial<Input> & { read: Record<string, { from: number; to: number }> | null }) {
  const { read, ...rest } = o;
  return unknownSpans({
    now: NOW,
    firstAt: D22 + 5 * H,
    cursor: read === null ? null : { files: transcriptsOf(ITEM), read },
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

  describe("a record the ledger did not take, in a run that did not finish", () => {
    const cursorWith = (skipped: Record<string, number>) => ({
      files: transcriptsOf(ITEM),
      read: { [ITEM]: { from: D22, to: NOW } },
      skipped,
    });

    test("leaves the days up to the end of its day unread, inside the interval too", () => {
      expect(spans({ read: {}, cursor: cursorWith({ [ITEM]: D23 }) })).toEqual([
        { from: D22, to: D23 },
      ]);
      expect(spans({ read: {}, cursor: cursorWith({ [OTHER]: D23 }) })).toEqual([]);
    });

    test("leaves the day in progress unread from its start", () => {
      const cursor = {
        ...cursorWith({ [ITEM]: D26 + DAY }),
        read: { [ITEM]: { from: D26, to: NOW } },
      };
      expect(spans({ read: {}, cursor, firstAt: D26 })).toEqual([{ from: D26, to: D26 + 13 * H }]);
    });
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
    const itemsOf = () => [OTHER];
    expect(spans({ itemsOf, read: { [ITEM]: { from: D22, to: NOW } } })).toEqual(all);
  });
});

test("days in a row are one span, in any order", () => {
  expect(daySpans(["2026-12-25", "2026-12-23", "2026-12-22"])).toEqual([
    { from: D22, to: D24 },
    { from: D24 + DAY, to: D26 },
  ]);
  expect(daySpans([])).toEqual([]);
});

describe("the login items a day waits for", () => {
  const read = { [ITEM]: { from: D22 - 30 * DAY, to: NOW } };
  const long = { from: D22 - 32 * DAY, to: D22 - 30 * DAY };

  test("a config folder with no transcripts counts only on the days its logins name", () => {
    const itemsOf = (from: number, to: number) => (from <= D22 && to > D22 ? [OTHER] : []);
    expect(spans({ read: { ...read, [OTHER]: long } })).toEqual([]);
    expect(spans({ itemsOf, read: { ...read, [OTHER]: long } })).toEqual([{ from: D22, to: D23 }]);
  });

  test("one with transcripts counts up to seven days after its last reading", () => {
    const files = transcriptsOf(ITEM, OTHER);
    const readTo = (to: number) => ({ files, read: { ...read, [OTHER]: { from: long.from, to } } });
    expect(spans({ read: null, cursor: readTo(D22 - 30 * DAY) })).toEqual([]);
    expect(spans({ read: null, cursor: readTo(D24 - 7 * DAY) })).toEqual([
      { from: D22, to: D24 + DAY },
    ]);
    expect(spans({ read: null, cursor: readTo(D24 - 7 * DAY - 1) })).toEqual([
      { from: D22, to: D24 },
    ]);
  });

  test("one with transcripts counts up to seven days after its last login", () => {
    const seen = D23 - 7 * DAY;
    const itemsOf = (from: number, to: number) => (seen >= from && seen < to ? [OTHER] : []);
    const cursor = { files: transcriptsOf(ITEM, OTHER), read };
    expect(spans({ read: null, itemsOf, cursor })).toEqual([{ from: D22, to: D24 }]);
  });

  test("one interval over a day makes it known, with no transcripts and no login row", () => {
    expect(spans({ read: null, cursor: { files: {}, read } })).toEqual([]);
  });

  test("a day no login item counts for and no interval covers is unknown", () => {
    const cursor = { files: {}, read: { [ITEM]: { from: D23, to: D26 + 9 * H } } };
    expect(spans({ read: null, cursor })).toEqual([
      { from: D22, to: D23 },
      { from: D26 + 9 * H, to: D26 + 13 * H },
    ]);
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

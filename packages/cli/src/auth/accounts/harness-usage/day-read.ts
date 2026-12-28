/**
 * Whether every record of one UTC day in the known login items' transcripts was read, and the
 * hours whose use is not known because they were not.
 *
 * The known items are those the feeder's cursor names and those the day's own `item-login`
 * rows name: a day can name an item whose transcripts were never visited. An item with no
 * read interval was not read.
 *
 * A closed day is known as a whole or not at all: inside every known item's read interval, or
 * marked as read in full in its hourly file, which outlasts the interval.
 */

import { dayStart, utcDay } from "../ledger/ledger-row.js";
import type { CursorFile, ReadInterval } from "./cursor.js";
import { USAGE_READ_FRESH_MS } from "./read-fresh.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export type ReadCursor = Pick<CursorFile, "files" | "read">;
type Intervals = Readonly<Record<string, ReadInterval>>;

/** The login items a cursor names, by an interval or by a transcript. */
export function cursorItems(cursor: ReadCursor): Set<string> {
  const items = new Set(Object.keys(cursor.read));
  for (const { item } of Object.values(cursor.files)) if (item !== undefined) items.add(item);
  return items;
}

/** Is the time from `from` to `to` inside the read interval of every one of `items`? Never with none. */
export function readThrough(
  read: Intervals,
  items: Iterable<string>,
  from: number,
  to: number
): boolean {
  let any = false;
  for (const item of items) {
    const interval = read[item];
    if (!interval || interval.from > from || interval.to < to) return false;
    any = true;
  }
  return any;
}

/**
 * The hours up to `now` whose use is not known, as spans of whole UTC hours, ascending and
 * apart. Days before the first recorded hour are not among them, and with no cursor file there
 * are none: nothing says what was read. The day in progress can be known only up to now: it is
 * unknown from the hour the reading stopped in, once that is over {@link USAGE_READ_FRESH_MS} ago.
 */
export function unknownSpans(o: {
  now: number;
  /** The first recorded hour; null with none. */
  firstAt: number | null;
  /** null: there is no cursor file. */
  cursor: ReadCursor | null;
  /** The login items observed between two times. */
  itemsOf: (from: number, to: number) => Iterable<string>;
  /** Was the closed day marked as read in full? */
  marked: (day: string) => boolean;
}): ReadInterval[] {
  const { now, firstAt, cursor } = o;
  if (cursor === null || firstAt === null) return [];
  const named = cursorItems(cursor);
  // Read a moment ago is read up to now.
  const read: Record<string, ReadInterval> = {};
  for (const [item, { from, to }] of Object.entries(cursor.read)) {
    read[item] = { from, to: now - to <= USAGE_READ_FRESH_MS ? Math.max(to, now) : to };
  }
  const out: ReadInterval[] = [];
  const add = (from: number, to: number) => {
    const last = out[out.length - 1];
    if (last?.to === from) last.to = to;
    else out.push({ from, to });
  };
  const today = dayStart(utcDay(now));
  for (let start = dayStart(utcDay(firstAt)); start <= today; start += DAY_MS) {
    const end = start + DAY_MS;
    const items = new Set([...named, ...o.itemsOf(start, end)]);
    if (readThrough(read, items, start, Math.min(end, now))) continue;
    if (start < today) {
      if (!o.marked(utcDay(start))) add(start, end);
      continue;
    }
    const readFrom = readThrough(read, items, start, start);
    const stopped = readFrom
      ? Math.min(...[...items].map((item) => read[item]?.to ?? start))
      : start;
    add(Math.floor(stopped / HOUR_MS) * HOUR_MS, (Math.floor(now / HOUR_MS) + 1) * HOUR_MS);
  }
  return out;
}

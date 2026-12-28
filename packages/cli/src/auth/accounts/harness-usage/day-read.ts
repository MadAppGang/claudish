/**
 * Whether every record of one UTC day in the login items' transcripts was read, and the hours
 * whose use is not known because they were not.
 *
 * A day waits for the login items that count for it ({@link countedItems}): those its own
 * `item-login` rows name, whose transcripts may never have been visited, and those the feeder's
 * cursor names a transcript of, until {@link READ_WAIT_DAYS} after the item was last seen. A
 * config folder used once would else keep every later day unknown. An item with no read interval
 * was not read. Where no item counts, one interval over the day says it was read.
 *
 * A closed day is known as a whole or not at all: read for every item that counts for it, or
 * marked as read in full in its hourly file, which outlasts the interval.
 */

import { dayStart, utcDay } from "../ledger/ledger-row.js";
import type { CursorFile, ReadInterval } from "./cursor.js";
import { USAGE_READ_FRESH_MS } from "./read-fresh.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/**
 * A closed day whose transcripts are not read is compacted this many days after its end all the
 * same, and a login item not seen for as long before a day does not count for it.
 */
export const READ_WAIT_DAYS = 7;

export type ReadCursor = Pick<CursorFile, "files" | "read"> & Partial<Pick<CursorFile, "skipped">>;
type Intervals = Readonly<Record<string, ReadInterval>>;

/** The login items a cursor names, by an interval or by a transcript. */
export function cursorItems(cursor: ReadCursor): Set<string> {
  const items = new Set(Object.keys(cursor.read));
  for (const { item } of Object.values(cursor.files)) if (item !== undefined) items.add(item);
  return items;
}

/** The login items that `item-login` rows name. */
export interface SeenItems {
  /** On the UTC day that starts at `start`. */
  on: (start: number) => Iterable<string>;
  /** At `at` or later. Asked only for an item whose read interval ended before. */
  since: (at: number) => Iterable<string>;
}

/**
 * The login items a UTC day waits for, by its start: those seen on it, and those the cursor
 * names a transcript of, when the later of the item's interval's end and its last login row is
 * no earlier than {@link READ_WAIT_DAYS} before the day.
 */
export function countedItems(cursor: ReadCursor, seen: SeenItems): (start: number) => Set<string> {
  const withTranscripts = new Set(
    Object.values(cursor.files).flatMap(({ item }) => (item === undefined ? [] : [item]))
  );
  return (start) => {
    const items = new Set(seen.on(start));
    const since = start - READ_WAIT_DAYS * DAY_MS;
    let later: Set<string> | null = null;
    for (const item of withTranscripts) {
      if (items.has(item)) continue;
      if ((cursor.read[item]?.to ?? Number.NEGATIVE_INFINITY) < since) {
        later ??= new Set(seen.since(since));
        if (!later.has(item)) continue;
      }
      items.add(item);
    }
    return items;
  };
}

/**
 * The read intervals a cursor vouches for, by item: none begins before the end of the newest day the
 * ledger did not take a record of. A run that did not finish leaves the interval in the file as it was
 * and says so in `skipped` only.
 */
export function readIn(cursor: ReadCursor): Record<string, ReadInterval> {
  return Object.fromEntries(
    Object.entries(cursor.read).map(([item, { from, to }]) => [
      item,
      { from: Math.max(from, cursor.skipped?.[item] ?? from), to },
    ])
  );
}

/**
 * Was the time from `from` to `to` read: is it inside the read interval of every one of `items`,
 * or with none of them, inside that of any login item? `read` is `readIn` of the cursor.
 */
export function readThrough(
  read: Intervals,
  items: Iterable<string>,
  from: number,
  to: number
): boolean {
  const covers = (interval: ReadInterval | undefined) =>
    interval !== undefined && interval.from <= from && interval.to >= to;
  const waitedFor = [...items];
  if (waitedFor.length === 0) return Object.values(read).some(covers);
  return waitedFor.every((item) => covers(read[item]));
}

/** UTC days as spans of whole days, ascending and apart. */
export function daySpans(days: Iterable<string>): ReadInterval[] {
  const out: ReadInterval[] = [];
  for (const from of [...days].map(dayStart).sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last?.to === from) last.to = from + DAY_MS;
    else out.push({ from, to: from + DAY_MS });
  }
  return out;
}

/**
 * The hours up to `now` whose use is not known, as spans of whole UTC hours, ascending and
 * apart. Days before the first recorded hour are not among them, and with no cursor file only
 * the `outdated` ones are: nothing says what was read. The day in progress can be known only up to
 * now: it is unknown from the hour the reading stopped in, once that is over
 * {@link USAGE_READ_FRESH_MS} ago.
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
  /** Has the closed day's hourly file other use than the rows the caller has? Then it is unknown. */
  outdated?: (day: string) => boolean;
}): ReadInterval[] {
  const { now, firstAt, cursor } = o;
  if (firstAt === null) return [];
  const itemsOn =
    cursor &&
    countedItems(cursor, {
      on: (start) => o.itemsOf(start, start + DAY_MS),
      since: (at) => o.itemsOf(at, Number.POSITIVE_INFINITY),
    });
  // Read a moment ago is read up to now.
  const read: Record<string, ReadInterval> = {};
  for (const [item, { from, to }] of Object.entries(cursor ? readIn(cursor) : {})) {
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
    if (start < today && o.outdated?.(utcDay(start))) {
      add(start, end);
      continue;
    }
    if (itemsOn === null) continue;
    const items = itemsOn(start);
    if (readThrough(read, items, start, Math.min(end, now))) continue;
    if (start < today) {
      if (!o.marked(utcDay(start))) add(start, end);
      continue;
    }
    let stopped = start;
    if (readThrough(read, items, start, start)) {
      // With no item to wait for, the interval that reaches furthest says how far it was read.
      const tos = Object.entries(read).flatMap(([item, { from, to }]) =>
        items.has(item) || (items.size === 0 && from <= start) ? [to] : []
      );
      stopped = items.size === 0 ? Math.max(...tos) : Math.min(...tos);
    }
    add(Math.floor(stopped / HOUR_MS) * HOUR_MS, (Math.floor(now / HOUR_MS) + 1) * HOUR_MS);
  }
  return out;
}

/**
 * Whether every record of one UTC day in the known login items' transcripts was read.
 *
 * The known items are those the feeder's cursor names and those the day's own `item-login`
 * rows name: a day can name an item whose transcripts were never visited. An item with no
 * read interval was not read.
 */

import type { CursorFile, ReadInterval } from "./cursor.js";

/** The login items a cursor names, by an interval or by a transcript. */
export function cursorItems(cursor: Pick<CursorFile, "files" | "read">): Set<string> {
  const items = new Set(Object.keys(cursor.read));
  for (const { item } of Object.values(cursor.files)) if (item !== undefined) items.add(item);
  return items;
}

/** Is the time from `from` to `to` inside the read interval of every one of `items`? Never with none. */
export function readThrough(
  read: Readonly<Record<string, ReadInterval>>,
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

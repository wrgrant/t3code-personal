/**
 * The Waiting inbox on the Work page: what each waiting item asks of William, in the order he
 * should answer. Pure, so the rules are unit-tested; `WorkPage` renders what these return.
 */
import { WORK_ITEM_NEEDS, type WorkItemNeeds } from "../workItems/workItemsClient";
import type { IndexedWorkItem } from "./workSearch";

/** The Waiting tab's sub-filters: every waiting item, or one kind of ask. */
export type NeedsFilter = "all" | WorkItemNeeds;
export const NEEDS_FILTERS: ReadonlyArray<NeedsFilter> = ["all", ...WORK_ITEM_NEEDS];

const isWaiting = (item: IndexedWorkItem) => item.status === "waiting on William";

/** William can answer it now: the server says so, or (an older server) it shows a card. */
const isAnswerable = (item: IndexedWorkItem) =>
  item.ask === undefined ? item.card !== undefined : item.ask === "answerable";

/** Every waiting item under All; under each kind, only the asks he can answer now. */
export function inboxCounts(items: ReadonlyArray<IndexedWorkItem>): Record<NeedsFilter, number> {
  const counts: Record<NeedsFilter, number> = { all: 0, input: 0, review: 0, go: 0, do: 0 };
  for (const item of items) {
    if (!isWaiting(item)) continue;
    counts.all += 1;
    if (item.needs !== undefined && isAnswerable(item)) counts[item.needs] += 1;
  }
  return counts;
}

/**
 * The server's order (deadlines, then what unblocks most, then oldest); from an older server, due
 * soonest first (an ask with no due date after every dated one), then oldest first.
 */
const byRank = (a: IndexedWorkItem, b: IndexedWorkItem) =>
  a.rank !== undefined && b.rank !== undefined
    ? a.rank - b.rank
    : (a.due ?? "\uffff").localeCompare(b.due ?? "\uffff") ||
      a.updatedAt.localeCompare(b.updatedAt);

/**
 * The waiting items a sub-filter shows: the asks William can answer now (a current card, no future
 * wake), and, under All, those a wake defers and those awaiting their agent's repair (no current
 * card), which he can't answer yet.
 */
export function inboxGroups(items: ReadonlyArray<IndexedWorkItem>, filter: NeedsFilter) {
  const waiting = items.filter(isWaiting);
  const asked = waiting
    .filter((item) => isAnswerable(item) && (filter === "all" || item.needs === filter))
    .toSorted(byRank);
  if (filter !== "all") return { asked, deferred: [], repair: [] };
  const rest = waiting.filter((item) => !isAnswerable(item)).toSorted(byRank);
  return {
    asked,
    deferred: rest.filter((item) => item.ask === "deferred"),
    repair: rest.filter((item) => item.ask !== "deferred"),
  };
}

const localDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** How close a due date (`YYYY-MM-DD…`) is in William's own day: worth a highlight, or null. */
export function dueUrgency(
  due: string | undefined,
  now: Date,
): "overdue" | "today" | "tomorrow" | null {
  if (due === undefined) return null;
  const day = due.slice(0, 10);
  const today = localDay(now);
  const tomorrow = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  if (day < today) return "overdue";
  if (day === today) return "today";
  if (day === tomorrow) return "tomorrow";
  return null;
}

/** The key `step` rows from `current` (the first row when nothing is current), held at the ends. */
export function moveSelection(
  keys: ReadonlyArray<string>,
  current: string | undefined,
  step: 1 | -1,
): string | undefined {
  if (keys.length === 0) return undefined;
  const at = current === undefined ? -1 : keys.indexOf(current);
  if (at === -1) return keys[0];
  return keys[Math.min(keys.length - 1, Math.max(0, at + step))];
}

/**
 * The ask to show once `answered` has its answer: the next row below it with an open card, else the
 * nearest one above it; undefined when no other row asks.
 */
export function nextAsk(
  rows: ReadonlyArray<{ readonly key: string; readonly asks: boolean }>,
  answered: string,
): string | undefined {
  const at = rows.findIndex((row) => row.key === answered);
  const after = rows.slice(at + 1).find((row) => row.asks && row.key !== answered);
  const before = rows.slice(0, Math.max(0, at)).findLast((row) => row.asks);
  return (after ?? before)?.key;
}

/**
 * The one answerable view of what waits on William. Needs you, the sidebar, the owner's turn block
 * and `t3_list_decisions` read it, so they agree on what he can answer now.
 */
import { WAITING, type DecisionCard, type WorkItem, type WorkItemStore } from "./WorkItemStore.ts";

/**
 * - `answerable`: a current card (raised at the item's revision) and no future wake.
 * - `deferred`: a future wake, such as a snooze, which holds even past the due date.
 * - `repair`: waiting with no current card; only its owner can re-ask or move it on.
 */
export type AskState = "answerable" | "deferred" | "repair";

export interface WaitingEntry {
  readonly item: WorkItem;
  readonly state: AskState;
  /** The current card when answerable; otherwise the newest open one, if any is still up. */
  readonly card: DecisionCard | undefined;
  /** Open items blocked on this one or on its card, which an answer moves on. */
  readonly unblocks: number;
}

const isCurrent = (card: DecisionCard, item: WorkItem) => card.revision === item.revision;

/** The state of one waiting item, given its open cards. */
export const askStateOf = (
  item: WorkItem,
  cards: ReadonlyArray<DecisionCard>,
  now: number,
): { readonly state: AskState; readonly card: DecisionCard | undefined } => {
  const current = cards.find((card) => isCurrent(card, item));
  const newest = cards.toSorted((a, b) => b.revision - a.revision)[0];
  if (item.wakeAt !== null && item.wakeAt > now) return { state: "deferred", card: newest };
  return current === undefined
    ? { state: "repair", card: newest }
    : { state: "answerable", card: current };
};

/** Its real deadline: the item's own `deadline`, else the ask's `due`. */
const deadlineOf = (item: WorkItem) => item.deadline ?? item.due ?? undefined;

const unblockCounts = (open: ReadonlyArray<WorkItem>) => {
  const counts = new Map<string, number>();
  for (const item of open) {
    if (item.status !== "blocked") continue;
    for (const dep of item.blockedOn) {
      if (dep.resolvedAt !== undefined || (dep.kind !== "item" && dep.kind !== "card")) continue;
      counts.set(dep.ref, (counts.get(dep.ref) ?? 0) + 1);
    }
  }
  return counts;
};

/** Deadlines first (soonest first), then what unblocks the most, then the oldest. */
const byPriority = (a: WaitingEntry, b: WaitingEntry) => {
  const da = deadlineOf(a.item);
  const db = deadlineOf(b.item);
  if (da !== db) {
    if (da === undefined) return 1;
    if (db === undefined) return -1;
    return da.localeCompare(db);
  }
  if (a.unblocks !== b.unblocks) return b.unblocks - a.unblocks;
  const age = (entry: WaitingEntry) => entry.card?.raisedAt ?? entry.item.updatedAt;
  return age(a) - age(b);
};

/** Every waiting or asked item, or one thread's, grouped by state and in the order to answer. */
export const answerableView = (store: WorkItemStore, now: number, threadId?: string) => {
  const open = store.listAll();
  const cards = store.openCards(threadId === undefined ? undefined : { threadId });
  const byItem = Map.groupBy(cards, (card) => card.itemId);
  const unblocks = unblockCounts(open);
  const entries = open
    .filter((item) => item.status === WAITING || byItem.has(item.id))
    .filter((item) => threadId === undefined || item.ownerThreadId === threadId)
    .map((item): WaitingEntry => {
      const { state, card } = askStateOf(item, byItem.get(item.id) ?? [], now);
      return { item, state, card, unblocks: unblocks.get(item.id) ?? 0 };
    })
    .toSorted(byPriority);
  return {
    answerable: entries.filter((entry) => entry.state === "answerable"),
    deferred: entries.filter((entry) => entry.state === "deferred"),
    repair: entries.filter((entry) => entry.state === "repair"),
  };
};

/** Cards William can answer now: current, on a waiting item, with no future wake. */
export const answerableCards = (store: WorkItemStore, now: number, threadId?: string) =>
  answerableView(store, now, threadId).answerable.flatMap((entry) =>
    entry.card === undefined ? [] : [entry.card],
  );

/** A snooze that runs past the item's deadline: kept, and told to the owner alone. */
export const snoozedPastDeadline = (item: WorkItem, now: number) => {
  const deadline = deadlineOf(item);
  if (item.status !== WAITING || item.wakeAt === null || item.wakeAt <= now) return false;
  return deadline !== undefined && Date.parse(deadline) < item.wakeAt;
};

/**
 * The Work page's index: every thread's items, with the titles of the threads they name, so the
 * web can search and filter them without asking per thread. Owner, requester and worker titles come
 * from T3's thread projection in one batched lookup (`threadTitlesSql`).
 */
import { type DecisionCard, isOpenStatus, type WorkItem } from "./WorkItemStore.ts";
import type { answerableView, AskState, WaitingEntry } from "./answerable.ts";
import { presentItem } from "./rules.ts";

/** Closed items are for looking back, so only the most recently updated are sent. */
export const CLOSED_LIMIT = 100;

export interface ThreadTitle {
  readonly title: string;
  readonly archived: boolean;
}

/** One statement for every thread an index names; deleted threads drop out. */
export const threadTitlesSql = (count: number) =>
  `SELECT thread_id AS threadId, title, archived_at AS archivedAt
   FROM orchestration_v2_projection_threads
   WHERE deleted_at IS NULL AND thread_id IN (${Array.from({ length: count }, () => "?").join(", ")})`;

/**
 * A requester is `william`, an outside job's name (`ea-jobs`) or a thread id. Any but William is
 * looked up; one the projection doesn't know is shown as its name.
 */
const mayBeThread = (requester: string) => requester !== "william";

/** Every thread id the items name as owner, requester or worker, once each. */
export function threadIdsOf(items: ReadonlyArray<WorkItem>): string[] {
  const ids = new Set<string>();
  for (const item of items) {
    ids.add(item.ownerThreadId);
    if (mayBeThread(item.requester)) ids.add(item.requester);
    if (item.links.workerThreadId) ids.add(item.links.workerThreadId);
  }
  return [...ids];
}

/** Open items, then the `CLOSED_LIMIT` most recently updated closed ones when asked for. */
export function selectIndexItems(
  all: ReadonlyArray<WorkItem>,
  includeClosed: boolean,
): ReadonlyArray<WorkItem> {
  const open = all.filter((item) => isOpenStatus(item.status));
  if (!includeClosed) return open;
  const closed = all
    .filter((item) => !isOpenStatus(item.status))
    .toSorted((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, CLOSED_LIMIT);
  return [...open, ...closed];
}

/**
 * Each item with its place in the answerable view (`answerable.ts`): `ask` says whether William can
 * answer it now, it is deferred, or it awaits its owner's repair; `rank` is the order to answer in;
 * `card` is there only when current, its question William's next action and its request id what
 * the page answers.
 */
export function presentWorkIndex(
  items: ReadonlyArray<WorkItem>,
  titles: ReadonlyMap<string, ThreadTitle>,
  view: ReturnType<typeof answerableView>,
) {
  const entries = new Map<string, WaitingEntry & { readonly rank: number }>(
    [...view.answerable, ...view.deferred, ...view.repair].map((entry, rank) => [
      entry.item.id,
      { ...entry, rank },
    ]),
  );
  return {
    items: items.map((item) => {
      const entry = entries.get(item.id);
      const card: DecisionCard | undefined =
        entry?.card !== undefined && entry.card.revision === item.revision ? entry.card : undefined;
      const ask: AskState | undefined = entry?.state;
      return {
        ...presentItem(item),
        ...(entry === undefined
          ? {}
          : {
              ask,
              rank: entry.rank,
              ...(entry.unblocks > 0 ? { unblocks: entry.unblocks } : {}),
            }),
        ...(card === undefined
          ? {}
          : {
              card: {
                requestId: card.requestId,
                question: card.question,
                attached: card.attachment !== undefined && card.attachment !== null,
              },
            }),
      };
    }),
    threads: Object.fromEntries(titles),
  };
}

/** The threads showing an open card, once each: the sidebar marks them as waiting on William. */
export const cardThreadIds = (openCards: ReadonlyArray<Pick<DecisionCard, "threadId">>) => [
  ...new Set(openCards.map((card) => card.threadId)),
];

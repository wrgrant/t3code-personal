/**
 * Work items as the server's `/api/personal/work-items` routes present them, and the rules that
 * search and order them. Shared by the web Work page (`apps/web/src/personal/work/`) and the
 * phone's Work tab (`apps/mobile/src/personal/work/`). Copies with spread and sort: the phone's
 * Hermes has no `toSorted`.
 */

/** Mirrors the server's `presentItem`; the route is fork-only, so its shape lives here. */
export interface WorkItem {
  readonly id: string;
  readonly ref: string;
  readonly ownerThreadId: string;
  readonly requester: string;
  readonly title: string;
  readonly status: WorkItemStatus;
  readonly links: {
    readonly prUrl?: string;
    readonly workerThreadId?: string;
    readonly urls?: ReadonlyArray<string>;
  };
  readonly note?: string;
  readonly wakeAt?: string;
  readonly updatedAt: string;
  /** While waiting on William: what his card asks of him, and by when (an ISO date). */
  readonly needs?: WorkItemNeeds;
  readonly due?: string;
  /** The item's current decision card, in the Work index only. */
  readonly card?: WorkItemCardSummary;
  /**
   * In the Work index, for a waiting or asked item: William can answer it now, a future wake
   * defers it, or it awaits its agent's repair (no current card). `rank` is the order to answer in.
   */
  readonly ask?: "answerable" | "deferred" | "repair";
  readonly rank?: number;
  /** Open items an answer moves on. */
  readonly unblocks?: number;
}

export const WORK_ITEM_NEEDS = ["input", "review", "go", "do"] as const;
export type WorkItemNeeds = (typeof WORK_ITEM_NEEDS)[number];

/** An open card as the Work index lists it: its question is William's next action. */
export interface WorkItemCardSummary {
  readonly requestId: string;
  readonly question: string;
  /** The card carries a page, image, text or open links. */
  readonly attached: boolean;
}

export type WorkItemStatus = "worker on it" | "waiting on William" | "blocked" | "done" | "dropped";

/** A thread an item names, as the server's projection knows it. */
export interface WorkThread {
  readonly title: string;
  readonly archived: boolean;
}

/** The index route: every thread's items, with closed ones when asked. */
export const WORK_INDEX_ROUTE = "/api/personal/work-items/all?closed=1";

export const STATUS_FILTERS = ["open", "waiting", "working", "blocked", "closed"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

/** Waiting on William first: it is the one status he acts on. */
const STATUS_ORDER: Record<WorkItemStatus, number> = {
  "waiting on William": 0,
  blocked: 1,
  "worker on it": 2,
  done: 3,
  dropped: 3,
};

export const isClosedStatus = (status: WorkItemStatus) => status === "done" || status === "dropped";

export function matchesStatus(status: WorkItemStatus, filter: StatusFilter): boolean {
  switch (filter) {
    case "open":
      return !isClosedStatus(status);
    case "waiting":
      return status === "waiting on William";
    case "working":
      return status === "worker on it";
    case "blocked":
      return status === "blocked";
    case "closed":
      return isClosedStatus(status);
  }
}

const REF = /^w\d+$/i;

/**
 * How well an item matches a query, 0 for no match. Every word must appear in the ref, title or
 * note; a word shaped like a ref (`w12`) must be the ref itself, so W1 doesn't find W10. A ref
 * match ranks first, then a title match, then a note-only match.
 */
export function matchScore(item: Pick<WorkItem, "ref" | "title" | "note">, query: string): number {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 1;
  const ref = item.ref.toLowerCase();
  const title = item.title.toLowerCase();
  const note = (item.note ?? "").toLowerCase();
  let refHit = false;
  let inNoteOnly = false;
  for (const word of words) {
    if (REF.test(word)) {
      if (word !== ref) return 0;
      refHit = true;
      continue;
    }
    if (title.includes(word)) continue;
    if (note.includes(word)) {
      inNoteOnly = true;
      continue;
    }
    return 0;
  }
  return refHit ? 3 : inNoteOnly ? 1 : 2;
}

export const byStatusThenRecent = (a: WorkItem, b: WorkItem) =>
  STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt);

/** The rows for a query and status: waiting on William first, then most recently updated. */
export function searchWorkItems<T extends WorkItem>(
  items: ReadonlyArray<T>,
  query: string,
  status: StatusFilter,
): T[] {
  return items
    .filter((item) => matchesStatus(item.status, status) && matchScore(item, query) > 0)
    .sort(byStatusThenRecent);
}

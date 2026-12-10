/**
 * Searching and filtering work items, for the Work page, Cmd+K and the strip's filter field. Pure,
 * so the rules are unit-tested; the components only render what these return.
 */
import type { EnvironmentId } from "@t3tools/contracts";

import {
  WORK_ITEM_NEEDS,
  type WorkItem,
  type WorkItemNeeds,
  type WorkItemStatus,
} from "../workItems/workItemsClient";

/** A work item with the environment (server) that holds it, so its threads can be opened. */
export interface IndexedWorkItem extends WorkItem {
  readonly environmentId: EnvironmentId;
}

/** A thread an item names, as the server's projection knows it. */
export interface WorkThread {
  readonly title: string;
  readonly archived: boolean;
}

/** One server's answer to `/api/personal/work-items/all`. */
export interface WorkIndex {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<WorkItem>;
  readonly threads: Readonly<Record<string, WorkThread>>;
}

/** The Work page's route. */
export const WORK_PATH = "/work";

/** The Work page is a utility page: the sidebar shows Back, and leaving returns to the thread. */
export const isWorkPage = (pathname: string) => pathname === WORK_PATH;

export const STATUS_FILTERS = ["open", "waiting", "working", "blocked", "closed"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export interface WorkFilters {
  readonly q: string;
  readonly status: StatusFilter;
  /** An owner thread id. */
  readonly owner?: string | undefined;
  /** `william`, a thread id or an outside job's name. */
  readonly requester?: string | undefined;
  /** Under Waiting: one kind of ask (`workInbox.ts`); absent for all of them. */
  readonly needs?: WorkItemNeeds | undefined;
}

export const WILLIAM = "william";

/** Waiting on William first: it is the one status he acts on. */
const STATUS_ORDER: Record<WorkItemStatus, number> = {
  "waiting on William": 0,
  blocked: 1,
  "worker on it": 2,
  done: 3,
  dropped: 3,
};

const isClosed = (status: WorkItemStatus) => status === "done" || status === "dropped";

export function matchesStatus(status: WorkItemStatus, filter: StatusFilter): boolean {
  switch (filter) {
    case "open":
      return !isClosed(status);
    case "waiting":
      return status === "waiting on William";
    case "working":
      return status === "worker on it";
    case "blocked":
      return status === "blocked";
    case "closed":
      return isClosed(status);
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

const byStatusThenRecent = (a: WorkItem, b: WorkItem) =>
  STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt);

/** Every server's items as one list. */
export function indexedItems(indexes: ReadonlyArray<WorkIndex>): IndexedWorkItem[] {
  return indexes.flatMap((index) =>
    index.items.map((item) => ({ ...item, environmentId: index.environmentId })),
  );
}

/** The Work page's rows: filtered, waiting on William first, then most recently updated. */
export function filterWorkItems(
  items: ReadonlyArray<IndexedWorkItem>,
  filters: WorkFilters,
): IndexedWorkItem[] {
  return items
    .filter(
      (item) =>
        matchesStatus(item.status, filters.status) &&
        (filters.owner === undefined || item.ownerThreadId === filters.owner) &&
        (filters.requester === undefined || item.requester === filters.requester) &&
        matchScore(item, filters.q) > 0,
    )
    .toSorted(byStatusThenRecent);
}

/** Cmd+K's work results: open items only, best match first, at most `limit`. */
export function paletteWorkMatches(
  items: ReadonlyArray<IndexedWorkItem>,
  query: string,
  limit: number,
): IndexedWorkItem[] {
  if (query.trim() === "") return [];
  return items
    .filter((item) => !isClosed(item.status))
    .map((item) => ({ item, score: matchScore(item, query) }))
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score || byStatusThenRecent(a.item, b.item))
    .slice(0, limit)
    .map((entry) => entry.item);
}

/** The strip shows its filter field above this many items. */
export const STRIP_SEARCH_THRESHOLD = 6;

/** The strip's filter: the thread's items that match, in the strip's own order. */
export function filterStripItems<T extends WorkItem>(items: ReadonlyArray<T>, query: string): T[] {
  return items.filter((item) => matchScore(item, query) > 0);
}

/** A thread's title from whichever server knows it, or null. */
export function threadTitle(indexes: ReadonlyArray<WorkIndex>, threadId: string): string | null {
  for (const index of indexes) {
    const thread = index.threads[threadId];
    if (thread) return thread.title;
  }
  return null;
}

export interface FilterChoice {
  readonly value: string;
  readonly label: string;
}

/** The owners the items name, by title. */
export function ownerChoices(
  items: ReadonlyArray<IndexedWorkItem>,
  indexes: ReadonlyArray<WorkIndex>,
): FilterChoice[] {
  const ids = new Set(items.map((item) => item.ownerThreadId));
  return [...ids]
    .map((id) => ({ value: id, label: threadTitle(indexes, id) ?? id }))
    .toSorted((a, b) => a.label.localeCompare(b.label));
}

/** The requesters the items name: William first, then threads and jobs by title. */
export function requesterChoices(
  items: ReadonlyArray<IndexedWorkItem>,
  indexes: ReadonlyArray<WorkIndex>,
  williamLabel: string,
): FilterChoice[] {
  const ids = new Set(items.map((item) => item.requester));
  const others = [...ids]
    .filter((id) => id !== WILLIAM)
    .map((id) => ({ value: id, label: threadTitle(indexes, id) ?? id }))
    .toSorted((a, b) => a.label.localeCompare(b.label));
  return ids.has(WILLIAM) ? [{ value: WILLIAM, label: williamLabel }, ...others] : others;
}

/** Reads the page's URL search, dropping anything unknown. */
export function workSearchFromUrl(raw: Record<string, unknown>): Partial<WorkFilters> {
  const search: {
    q?: string;
    status?: StatusFilter;
    owner?: string;
    requester?: string;
    needs?: WorkItemNeeds;
  } = {};
  for (const key of ["q", "owner", "requester"] as const) {
    const value = raw[key];
    if (typeof value === "string" && value.trim() !== "") search[key] = value;
  }
  const status = STATUS_FILTERS.find((filter) => filter === raw.status);
  if (status !== undefined && status !== "open") search.status = status;
  const needs = WORK_ITEM_NEEDS.find((kind) => kind === raw.needs);
  if (needs !== undefined) search.needs = needs;
  return search;
}

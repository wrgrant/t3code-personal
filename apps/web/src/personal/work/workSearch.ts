/**
 * Searching and filtering work items, for the Work page, Cmd+K and the strip's filter field. Pure,
 * so the rules are unit-tested; the components only render what these return.
 */
import type { EnvironmentId } from "@t3tools/contracts";

import {
  byStatusThenRecent,
  isClosedStatus as isClosed,
  matchesStatus,
  matchScore,
  STATUS_FILTERS,
  type StatusFilter,
  type WorkThread,
} from "@t3tools/shared/personal/workSearch";
import { WORK_ITEM_NEEDS, type WorkItem, type WorkItemNeeds } from "../workItems/workItemsClient";

export { matchesStatus, matchScore, STATUS_FILTERS, type StatusFilter, type WorkThread };

/** A work item with the environment (server) that holds it, so its threads can be opened. */
export interface IndexedWorkItem extends WorkItem {
  readonly environmentId: EnvironmentId;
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

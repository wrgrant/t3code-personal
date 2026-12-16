import {
  searchWorkItems,
  type StatusFilter,
  type WorkItem,
  type WorkItemStatus,
} from "@t3tools/shared/personal/workSearch";

/** The phone's status segments: the desktop Work page's Open, Waiting on you and Closed. */
export const PHONE_STATUS_FILTERS = [
  "open",
  "waiting",
  "closed",
] as const satisfies ReadonlyArray<StatusFilter>;
export type PhoneStatusFilter = (typeof PHONE_STATUS_FILTERS)[number];

/** The Work tab's rows: the query and status applied, waiting on William first, then newest. */
export function workTabRows<T extends WorkItem>(
  items: ReadonlyArray<T>,
  query: string,
  status: PhoneStatusFilter,
): T[] {
  return searchWorkItems(items, query, status);
}

/** A stable key for an item across servers: two servers can both hold a W1. */
export const workItemKey = (item: WorkItem & { readonly environmentId: string }) =>
  `${item.environmentId}\t${item.id}`;

/** The strip's items: the thread's open ones, waiting on William first, as the desktop strip. */
export function openThreadItems<T extends WorkItem>(items: ReadonlyArray<T>): T[] {
  return searchWorkItems(items, "", "open");
}

/** How many items wait on William. */
export const waitingCount = (items: ReadonlyArray<{ readonly status: WorkItemStatus }>) =>
  items.filter((item) => item.status === "waiting on William").length;

import type { EnvironmentId } from "@t3tools/contracts";

import { requestEnvironmentRoute } from "../environmentRequest";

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
}

export type WorkItemStatus = "worker on it" | "waiting on William" | "blocked" | "done" | "dropped";

const ROUTE = "/api/personal/work-items";

/** The items of a thread, from the environment that owns it, over any kind of connection. */
export const fetchWorkItems = async (
  environmentId: EnvironmentId,
  threadId: string,
): Promise<ReadonlyArray<WorkItem>> => {
  const body = (await requestEnvironmentRoute(
    environmentId,
    `${ROUTE}?threadId=${encodeURIComponent(threadId)}`,
  )) as { items: ReadonlyArray<WorkItem> };
  return body.items;
};

export const setWorkItemStatus = async (
  environmentId: EnvironmentId,
  input: { threadId: string; itemId: string; status: WorkItemStatus },
): Promise<void> => {
  await requestEnvironmentRoute(environmentId, ROUTE, {
    method: "POST",
    body: JSON.stringify({ threadId: input.threadId, item: input.itemId, status: input.status }),
  });
};

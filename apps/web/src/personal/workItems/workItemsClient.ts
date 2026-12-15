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

/** A thread's next wake from every scheduler, as the server reports it for the Agents shelf. */
export interface ThreadWake {
  readonly at: string;
  /** `work item`, `scheduled task`, or an outside scheduler such as `ea-jobs`. */
  readonly source: string;
  readonly label?: string;
}

/** `fetchWorkItems` plus the thread's next wake and a reported wake that has passed. */
export const fetchWorkItemsWithWakes = async (
  environmentId: EnvironmentId,
  threadId: string,
): Promise<{
  readonly items: ReadonlyArray<WorkItem>;
  readonly nextWake: ThreadWake | null;
  readonly overdueWake: ThreadWake | null;
}> => {
  const body = (await requestEnvironmentRoute(
    environmentId,
    `${ROUTE}?threadId=${encodeURIComponent(threadId)}&nextWake=1`,
  )) as {
    items: ReadonlyArray<WorkItem>;
    nextWake?: ThreadWake | null;
    overdueWake?: ThreadWake | null;
  };
  return {
    items: body.items,
    nextWake: body.nextWake ?? null,
    overdueWake: body.overdueWake ?? null,
  };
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

/** Mirrors the server's `CardAttachment`: what a decision card shows inside itself. */
export interface CardAttachment {
  readonly title?: string;
  /** An html attachment id, shown as a page. */
  readonly page?: string;
  /** An image attachment id. */
  readonly image?: string;
  /** Verbatim text, shown in full. */
  readonly text?: string;
  readonly open?: ReadonlyArray<{ readonly target: string; readonly label: string }>;
}

/**
 * A decision card's attachment, and the markdown copy its question text ends with (for clients
 * that render only the question), which the card strips before showing the question.
 */
export const fetchDecisionAttachment = async (
  environmentId: EnvironmentId,
  requestId: string,
): Promise<{ readonly attachment: CardAttachment | null; readonly fallback: string }> =>
  (await requestEnvironmentRoute(
    environmentId,
    `${ROUTE}/decision-attachment?requestId=${encodeURIComponent(requestId)}`,
  )) as { attachment: CardAttachment | null; fallback: string };

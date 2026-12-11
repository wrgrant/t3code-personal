import { useGT } from "gt-react";

import type { WorkItemNeeds, WorkItemStatus } from "../workItems/workItemsClient";

export const STATUS_BADGE_VARIANT: Record<
  WorkItemStatus,
  "secondary" | "warning" | "error" | "success"
> = {
  "worker on it": "secondary",
  "waiting on William": "warning",
  blocked: "error",
  done: "success",
  dropped: "secondary",
};

/** What William reads for each status: "waiting on you", not his own name. */
export function useStatusLabels(): Record<WorkItemStatus, string> {
  const gt = useGT();
  return {
    "worker on it": gt`worker on it`,
    "waiting on William": gt`waiting on you`,
    blocked: gt`blocked`,
    done: gt`done`,
    dropped: gt`dropped`,
  };
}

/** The kinds of ask, as the Waiting tab's sub-filters and each row's tag name them. */
export function useNeedsLabels(): Record<WorkItemNeeds, string> {
  const gt = useGT();
  return { input: gt`Input`, review: gt`Review`, go: gt`Go`, do: gt`Next action` };
}

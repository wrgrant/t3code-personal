import { useGT } from "gt-react";

import type { WorkItemStatus } from "../workItems/workItemsClient";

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

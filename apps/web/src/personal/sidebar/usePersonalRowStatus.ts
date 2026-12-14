import {
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import { msg } from "gt-react";

import { useHasDecisionCard } from "../workItems/decisionThreadsStore";
import { hasRunningWorkers, personalRowStatus } from "./rowStatus";

type RowThread = ThreadListRowStatusInput &
  Parameters<typeof personalRowStatus>[1] & {
    readonly environmentId: string;
    readonly id: string;
  };

/**
 * A row's status with the fork's open decision card and running workers counted
 * (`rowStatus.ts`), and whether its working state is only its workers', for the "Subagents working" label.
 */
export function usePersonalRowStatus(thread: RowThread) {
  const status = resolveThreadListRowStatus(thread);
  const hasCard = useHasDecisionCard(thread.environmentId, thread.id);
  const personal = personalRowStatus(status, thread, hasCard);
  return {
    status: personal,
    workersRunning: personal === "working" && hasRunningWorkers(status, thread),
    decisionCard: hasCard && personal === "input" && status !== "input",
  };
}

/** The palette's label where the fork changed the status; undefined keeps upstream's. */
export const personalStatusLabel = (status: ReturnType<typeof usePersonalRowStatus>) =>
  status.workersRunning
    ? msg({ context: "thread status" })`Subagents working`
    : status.decisionCard
      ? msg("Awaiting Input")
      : undefined;

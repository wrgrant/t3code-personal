import {
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { msg } from "gt-react";

import { useHasDecisionCard } from "../workItems/decisionThreadsStore";
import { quietRowStatus } from "./quietSidebar";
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

type StatusBadge = { readonly icon: string; readonly className: string } | null;

/**
 * The sidebar row's status: upstream's resolved status and badge, with the fork's status
 * (`usePersonalRowStatus`) swapped in and its badge redrawn by upstream's `present` when it
 * differs, then drawn quietly (`quietRowStatus`). Connection states keep upstream's badge.
 */
export function useQuietRow<
  R extends {
    readonly status: ThreadListStatus;
    readonly topStatus: StatusBadge;
    readonly isWoke: boolean;
    readonly isUnread: boolean;
  },
>(
  resolved: R,
  thread: RowThread & {
    readonly hasPendingUserInput?: boolean | undefined;
    readonly pendingSubagentRequest?: string | null | undefined;
    readonly goal?: { readonly status: string } | null | undefined;
  },
  present: (input: {
    status: ThreadListStatus;
    goal: boolean;
    woke: boolean;
    unread: boolean;
  }) => R["topStatus"],
) {
  const personal = usePersonalRowStatus(thread);
  const swapped =
    personal.status === resolved.status ||
    resolved.status === "connecting" ||
    resolved.status === "reconnecting" ||
    resolved.status === "offline"
      ? resolved
      : {
          ...resolved,
          status: personal.status,
          topStatus: present({
            status: personal.status,
            goal: thread.goal?.status === "active",
            woke: resolved.isWoke,
            unread: resolved.isUnread,
          }),
        };
  return { ...quietRowStatus(swapped, thread), workersRunning: personal.workersRunning };
}

/** The palette's label where the fork changed the status; undefined keeps upstream's. */
export const personalStatusLabel = (status: ReturnType<typeof usePersonalRowStatus>) =>
  status.workersRunning
    ? msg({ context: "thread status" })`Subagents working`
    : status.decisionCard
      ? msg("Awaiting Input")
      : undefined;

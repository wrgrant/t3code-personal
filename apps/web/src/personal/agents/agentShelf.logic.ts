import type { TimelineEntry } from "~/session-logic";
import type { WorkItem } from "../workItems/workItemsClient";

/** Role order, wake formatting and row notes are shared with the phone app. */
export * from "@t3tools/shared/personal/agentRows";

/** How many of the agent's open items wait on William, queued for his decision window. */
export function waitingOnWilliamCount(items: ReadonlyArray<Pick<WorkItem, "status">>): number {
  return items.filter((item) => item.status === "waiting on William").length;
}

/**
 * The check-in view's timeline: everything from the anchor on, and how many earlier entries it
 * holds back. The anchor is the latest assistant message when William opened the agent; it stays
 * put while he talks with it, so his new message and the reply stay in view. Pass null to anchor on
 * the latest assistant message now. A thread with no assistant message yet shows everything.
 */
export function windowCheckIn<T extends Pick<TimelineEntry, "id" | "kind"> & { message?: unknown }>(
  entries: ReadonlyArray<T>,
  anchorId: string | null = null,
): {
  readonly entries: ReadonlyArray<T>;
  readonly hidden: number;
  readonly anchorId: string | null;
} {
  const anchored = anchorId === null ? -1 : entries.findIndex((entry) => entry.id === anchorId);
  const start =
    anchored >= 0
      ? anchored
      : entries.findLastIndex(
          (entry) =>
            entry.kind === "message" &&
            (entry.message as { role?: string } | undefined)?.role === "assistant",
        );
  if (start < 0) return { entries, hidden: 0, anchorId: null };
  const id = entries[start]!.id;
  return start === 0
    ? { entries, hidden: 0, anchorId: id }
    : { entries: entries.slice(start), hidden: start, anchorId: id };
}

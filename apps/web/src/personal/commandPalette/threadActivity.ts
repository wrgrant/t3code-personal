import type { SidebarThreadSummary } from "~/types";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";

/** When a palette thread row last moved: the sidebar's activity time, else when it began. */
export function paletteThreadActivityAt(
  thread: Pick<SidebarThreadSummary, "createdAt" | "updatedAt"> &
    Partial<Pick<SidebarThreadSummary, "latestUserMessageAt" | "latestRun">>,
): string {
  return (
    resolveThreadActivityTimestamp({
      latestUserMessageAt: thread.latestUserMessageAt ?? null,
      latestRun: thread.latestRun ?? null,
      updatedAt: thread.updatedAt,
    }) ?? thread.createdAt
  );
}

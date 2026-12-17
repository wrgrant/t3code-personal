import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ClockIcon } from "lucide-react";

import { pendingKey, usePendingThreadTools, usePendingToolsStore } from "./pendingTools";

/**
 * Beside Send while a tools change waits for the turn to end: a message sent now queues as the
 * next turn, which starts with the new tools. "Steer now" sends into the running turn instead.
 */
export function PendingToolsChip(props: { threadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const { hasPending, working, steerNow } = usePendingThreadTools(props.threadRef);
  const setSteerNow = usePendingToolsStore((state) => state.setSteerNow);
  if (props.threadRef === null || !hasPending || !working) return null;
  const key = pendingKey(props.threadRef);
  return (
    <span
      className="flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border px-2.5 text-muted-foreground text-xs"
      data-pending-tools-chip
    >
      <ClockIcon className="size-3" aria-hidden />
      {steerNow ? gt`Steers now` : gt`Sends when tools are ready`}
      <button
        type="button"
        className="text-foreground underline-offset-2 hover:underline"
        onClick={() => setSteerNow(key, !steerNow)}
      >
        {steerNow ? gt`Wait` : gt`Steer now`}
      </button>
    </span>
  );
}

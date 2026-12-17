import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { withWilliamsOwn } from "@t3tools/shared/personal/agentNotes";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { threadNotesKey, useAgentNotesStore } from "./agentNotesStore";

/**
 * A user message's presentation, with William's own CLI sends shown as his rather than folded
 * as "Agent" (`withWilliamsOwn`). `TimelineUserMessageRow.tsx` reads it through this hook; the
 * notes route that names his messages is loaded by the notes line under each user message.
 */
export function useUserMessagePresentation(
  threadRef: ScopedThreadRef | null,
  message: Parameters<typeof resolveUserMessagePresentation>[0] & { readonly id: string },
) {
  const williamMessageIds = useAgentNotesStore((state) =>
    threadRef === null
      ? undefined
      : state.threads[threadNotesKey(threadRef.environmentId, threadRef.threadId)]
          ?.williamMessageIds,
  );
  return withWilliamsOwn(resolveUserMessagePresentation(message), message.id, williamMessageIds);
}

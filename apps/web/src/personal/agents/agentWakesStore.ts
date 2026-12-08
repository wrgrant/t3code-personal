import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import type { ThreadWake } from "../workItems/workItemsClient";

interface AgentWakes {
  readonly nextWake: ThreadWake | null;
  readonly overdueWake: ThreadWake | null;
}

/** Each agent's wakes from the shelf's poll, by thread id. */
export const useAgentWakesStore = create<{ byThread: Record<string, AgentWakes> }>()(() => ({
  byThread: {},
}));

export function setAgentWakes(threadId: string, wakes: AgentWakes): void {
  useAgentWakesStore.setState((state) => ({ byThread: { ...state.byThread, [threadId]: wakes } }));
}

/**
 * `showAgentWakeTimes`: the experimental variant that always shows each agent's next wake (or
 * last run). Off by default, so the shelf stays quiet. Per browser, like the other personal
 * switches; Settings › Personal and the palette both flip it.
 */
export const useShowAgentWakeTimes = create<{ showAgentWakeTimes: boolean }>()(
  persist((): { showAgentWakeTimes: boolean } => ({ showAgentWakeTimes: false }), {
    name: "t3-personal:show-agent-wake-times",
    storage: createJSONStorage(() => localStorage),
  }),
);

/** Flips `showAgentWakeTimes` and returns whether it is now on. */
export function toggleShowAgentWakeTimes(): boolean {
  const showAgentWakeTimes = !useShowAgentWakeTimes.getState().showAgentWakeTimes;
  useShowAgentWakeTimes.setState({ showAgentWakeTimes });
  return showAgentWakeTimes;
}

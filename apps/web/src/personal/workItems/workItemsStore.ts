import { create } from "zustand";
import type { WorkItem } from "./workItemsClient";
import { createJSONStorage, persist } from "zustand/middleware";

interface WorkItemsStripState {
  /** Thread keys whose strip the user flipped from its default (open for agents, else closed). */
  expanded: Record<string, true>;
}

export const useWorkItemsStripStore = create<WorkItemsStripState>()(
  persist(() => ({ expanded: {} }), {
    name: "t3-personal:work-items-strip",
    storage: createJSONStorage(() => localStorage),
  }),
);

export function toggleWorkItemsStrip(threadKey: string): void {
  useWorkItemsStripStore.setState((state) => {
    if (threadKey in state.expanded) {
      const { [threadKey]: _removed, ...expanded } = state.expanded;
      return { expanded };
    }
    return { expanded: { ...state.expanded, [threadKey]: true } };
  });
}

interface WorkItemsDataState {
  /** The last items each thread's poll returned, by thread id. */
  byThread: Record<string, ReadonlyArray<WorkItem>>;
}

/** Fetched items, outside React so the poll writes them as an external system would. */
export const useWorkItemsDataStore = create<WorkItemsDataState>()(() => ({ byThread: {} }));

export function setThreadWorkItems(threadId: string, items: ReadonlyArray<WorkItem>): void {
  useWorkItemsDataStore.setState((state) => ({
    byThread: { ...state.byThread, [threadId]: items },
  }));
}

/** Takes an item off the strip at once, before the server confirms it closed. */
export function removeThreadWorkItem(threadId: string, itemId: string): void {
  useWorkItemsDataStore.setState((state) => ({
    byThread: {
      ...state.byThread,
      [threadId]: (state.byThread[threadId] ?? []).filter((item) => item.id !== itemId),
    },
  }));
}

interface WorkItemDetailsState {
  /** The item whose details are open in its thread's strip, at most one at a time. */
  open: { readonly threadId: string; readonly itemId: string } | null;
}

/** Which strip row shows its details; the Work page sets it before opening the thread. */
export const useWorkItemDetailsStore = create<WorkItemDetailsState>()(() => ({ open: null }));

export function openWorkItemDetails(threadId: string, itemId: string): void {
  useWorkItemDetailsStore.setState({ open: { threadId, itemId } });
}

export function toggleWorkItemDetails(threadId: string, itemId: string): void {
  useWorkItemDetailsStore.setState((state) =>
    state.open?.threadId === threadId && state.open.itemId === itemId
      ? { open: null }
      : { open: { threadId, itemId } },
  );
}

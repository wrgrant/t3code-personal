import type { ModelSelection, ScopedProjectRef } from "@t3tools/contracts";
import { create } from "zustand";

export interface QuickThreadRequest {
  readonly projectRef: ScopedProjectRef;
  /** The model of the thread being left, used when the project has no configured model. */
  readonly carrySelection?: ModelSelection | null;
  /** Text to restore, such as after a failed start. */
  readonly text?: string;
}

export const useQuickThreadStore = create<{ request: QuickThreadRequest | null }>(() => ({
  request: null,
}));

export function openQuickThread(request: QuickThreadRequest): void {
  useQuickThreadStore.setState({ request });
}

export function closeQuickThread(): void {
  useQuickThreadStore.setState({ request: null });
}

export function isQuickThreadOpen(): boolean {
  return useQuickThreadStore.getState().request !== null;
}

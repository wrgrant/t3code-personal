import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

export const usePeekStore = create<{ threadRef: ScopedThreadRef | null }>(() => ({
  threadRef: null,
}));

export function openPeek(threadRef: ScopedThreadRef): void {
  usePeekStore.setState({ threadRef });
}

export function closePeek(): void {
  usePeekStore.setState({ threadRef: null });
}

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

const memoryStorage = () => {
  const values = new Map<string, string>();
  return {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => void values.set(name, value),
    removeItem: (name: string) => void values.delete(name),
  };
};

/** Enough for every card William has open; the oldest are forgotten past it. */
export const MINIMIZED_LIMIT = 200;

interface CardMinimizeState {
  /** Minimized cards, by `minimizedCardKey`, with when they were minimized. */
  readonly minimized: Readonly<Record<string, number>>;
}

/**
 * Which decision cards William minimized above the composer. A card's request id names its item
 * and revision (`decision:<item>:<revision>`), so a new card or a new revision shows expanded.
 * Kept in local storage beside the strip's state, so it survives switching threads and reloading.
 */
export const useCardMinimizeStore = create<CardMinimizeState>()(
  persist(() => ({ minimized: {} }), {
    name: "t3-personal:decision-cards-minimized",
    // Node's test runtime has no local storage; there it keeps state in memory.
    storage: createJSONStorage(() => globalThis.localStorage ?? memoryStorage()),
  }),
);

export const minimizedCardKey = (environmentId: string, threadId: string, requestId: string) =>
  `${environmentId}\u0000${threadId}\u0000${requestId}`;

export const isCardMinimized = (state: CardMinimizeState, key: string) => key in state.minimized;

export function setCardMinimized(key: string, minimized: boolean, now = Date.now()): void {
  useCardMinimizeStore.setState((state) => {
    if (!minimized) {
      if (!(key in state.minimized)) return state;
      const { [key]: _removed, ...rest } = state.minimized;
      return { minimized: rest };
    }
    const entries = Object.entries({ ...state.minimized, [key]: now });
    // Oldest first; ties keep insertion order, so the newest survives.
    const kept = entries
      .map((entry, index) => ({ entry, index }))
      .toSorted((a, b) => a.entry[1] - b.entry[1] || a.index - b.index)
      .slice(-MINIMIZED_LIMIT)
      .map(({ entry }) => entry);
    return { minimized: Object.fromEntries(kept) };
  });
}

export const useCardMinimized = (key: string) =>
  useCardMinimizeStore((state) => isCardMinimized(state, key));

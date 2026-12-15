import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

interface DictationButtonState {
  show: boolean;
}

/**
 * Settings › Personal › Show dictation button. Off by default: voice calls replace dictation, so
 * the composer's mic and its shortcut stay off unless switched on. Saved per window.
 */
export const useDictationButtonStore = create<DictationButtonState>()(
  persist((): DictationButtonState => ({ show: false }), {
    name: "t3-personal:show-dictation-button",
    storage: createJSONStorage(() => localStorage),
  }),
);

/** Whether the composer shows its dictation mic and answers the dictation shortcut. */
export function useShowDictationButton(): boolean {
  return useDictationButtonStore((state) => state.show);
}

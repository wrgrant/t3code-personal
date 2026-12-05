import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

interface ComposerVimState {
  enabled: boolean;
}

/** The opt-in switch, kept per browser like the other personal settings. */
export const useComposerVimStore = create<ComposerVimState>()(
  persist((): ComposerVimState => ({ enabled: false }), {
    name: "t3-personal:composer-vim",
    storage: createJSONStorage(() => localStorage),
  }),
);

/** Turns vim mode on or off and returns whether it is now on. */
export function toggleComposerVim(): boolean {
  const enabled = !useComposerVimStore.getState().enabled;
  useComposerVimStore.setState({ enabled });
  return enabled;
}

import type { ScopedThreadRef } from "@t3tools/contracts";

import type { CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { useComposerVimPaletteItem } from "~/personal/composerVim/composerVimPaletteItem";
import { useSettleWhenDonePaletteItem } from "~/personal/settleWhenDone/settleWhenDoneActions";
import { useWatchPaletteItem } from "~/personal/watch/watchActions";

/** Every personal palette action; `CommandPalette.tsx` appends them after the thread actions. */
export function usePersonalPaletteItems(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<CommandPaletteActionItem> {
  const settleWhenDone = useSettleWhenDonePaletteItem(threadRef);
  const watch = useWatchPaletteItem(threadRef);
  const composerVim = useComposerVimPaletteItem();
  return [settleWhenDone, watch, composerVim].filter((item) => item !== null);
}

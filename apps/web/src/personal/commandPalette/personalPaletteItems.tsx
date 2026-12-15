import type { ScopedThreadRef } from "@t3tools/contracts";

import type { CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { useAgentNotesPaletteItem } from "~/personal/agentNotes/AgentNotesDialog";
import { useComposerVimPaletteItem } from "~/personal/composerVim/composerVimPaletteItem";
import { useSettleWhenDonePaletteItem } from "~/personal/settleWhenDone/settleWhenDoneActions";
import { useWatchPaletteItem, useWatchPressurePaletteItem } from "~/personal/watch/watchActions";
import {
  useAgentRolePaletteItems,
  useAgentWakeTimesPaletteItem,
} from "~/personal/agents/agentRoleActions";
import { useDefaultToolsPaletteItem } from "~/personal/threadTools/defaultToolsPaletteItem";
import { useWorkPaletteItems } from "~/personal/work/workPaletteItems";

/** Every personal palette action; `CommandPalette.tsx` appends them after the thread actions. */
export function usePersonalPaletteItems(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<CommandPaletteActionItem> {
  const settleWhenDone = useSettleWhenDonePaletteItem(threadRef);
  const watch = useWatchPaletteItem(threadRef);
  const watchPressure = useWatchPressurePaletteItem();
  const composerVim = useComposerVimPaletteItem();
  const defaultTools = useDefaultToolsPaletteItem();
  const agentRoles = useAgentRolePaletteItems(threadRef);
  const agentWakeTimes = useAgentWakeTimesPaletteItem();
  const work = useWorkPaletteItems();
  const agentNotes = useAgentNotesPaletteItem(threadRef);
  return [
    settleWhenDone,
    watch,
    watchPressure,
    ...agentRoles,
    agentWakeTimes,
    composerVim,
    defaultTools,
    ...work,
    agentNotes,
  ].filter((item) => item !== null);
}

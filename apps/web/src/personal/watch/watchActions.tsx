import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ContextMenuItem, ScopedThreadRef } from "@t3tools/contracts";
import { mSource, msg, useGT } from "gt-react";
import { EyeIcon, EyeOffIcon, SirenIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import type { ThreadActionMenuId } from "~/components/threadActionMenu.logic";
import { toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";
import { toggleWatchPressure, usePressureSettings } from "./pressureSettings";
import { canWatch, toggleWatch, useWatchStore } from "./watchStore";

// Not one of upstream's menu ids: handleWatchChoice claims it before upstream's switch.
const MENU_ID = "personal:watch" as ThreadActionMenuId;

// The ring appears at once, so only a failure says anything.
function toggle(threadRef: ScopedThreadRef, resolve: MessageResolver) {
  toggleWatch(threadRef, () =>
    toastManager.add({
      type: "error",
      title: resolve(msg("Couldn't reach the server to watch this thread")),
    }),
  );
}

/** A `flatMap` callback that puts the "Watch" toggle just before the menu's Settle item. */
export function withWatchMenuItem(threadRef: ScopedThreadRef, resolve: MessageResolver = mSource) {
  const watched = scopedThreadKey(threadRef) in useWatchStore.getState().watched;
  const offered = canWatch(threadRef);
  return (item: ContextMenuItem<ThreadActionMenuId>): Array<ContextMenuItem<ThreadActionMenuId>> =>
    offered && (item.id === "settle" || item.id === "unsettle")
      ? [
          // A checkbox like "Settle when this run finishes": the check shows the state, and it
          // lines up in both the native menu and the browser fallback, which has no eye icon.
          { id: MENU_ID, label: resolve(msg("Watch")), checked: watched },
          item,
        ]
      : [item];
}

/** Handles the menu's "Watch" choice; returns false for every other item. */
export function handleWatchChoice(
  value: string,
  threadRef: ScopedThreadRef,
  resolve: MessageResolver = mSource,
): boolean {
  if (value !== MENU_ID) return false;
  toggle(threadRef, resolve);
  return true;
}

/** The palette action for the open thread, or null without one. */
export function useWatchPaletteItem(
  threadRef: ScopedThreadRef | null,
): CommandPaletteActionItem | null {
  const gt = useGT();
  const watched = useWatchStore((state) =>
    threadRef ? scopedThreadKey(threadRef) in state.watched : false,
  );
  if (!threadRef || !canWatch(threadRef)) return null;
  const Icon = watched ? EyeOffIcon : EyeIcon;
  return {
    kind: "action",
    value: "action:watch",
    searchTerms: ["watch", "follow", "highlight", "green", "track"],
    title: watched ? gt`Stop watching this thread` : gt`Watch this thread`,
    icon: <Icon className={ITEM_ICON_CLASS} />,
    run: async () => toggle(threadRef, mSource),
  };
}

/** "Toggle watch pressure", checked while it is on; Settings › Personal has it too, with the stage times. */
export function useWatchPressurePaletteItem(): CommandPaletteActionItem {
  const gt = useGT();
  const enabled = usePressureSettings((settings) => settings.enabled);
  return {
    kind: "action",
    value: "action:toggle-watch-pressure",
    searchTerms: ["watch", "pressure", "focus", "lock", "escalate", "nag", "toggle"],
    title: gt`Toggle watch pressure`,
    icon: <SirenIcon className={ITEM_ICON_CLASS} />,
    checked: enabled,
    run: async () => {
      const on = toggleWatchPressure();
      toastManager.add({
        type: "info",
        title: on ? gt`Watch pressure on` : gt`Watch pressure off`,
        timeout: 3_000,
      });
    },
  };
}

import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ContextMenuItem, ScopedThreadRef } from "@t3tools/contracts";
import { mSource, msg, useGT } from "gt-react";
import { CheckCheckIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import type { ThreadActionMenuId } from "~/components/threadActionMenu.logic";
import { toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";
import {
  canSettleWhenDone,
  toggleSettleWhenDone,
  useSettleWhenDoneStore,
} from "./settleWhenDoneStore";

// Not one of upstream's menu ids: handleSettleWhenDoneChoice claims it before upstream's switch.
const MENU_ID = "personal:settle-when-done" as ThreadActionMenuId;

function toggle(threadRef: ScopedThreadRef, resolve: MessageResolver) {
  const armed = toggleSettleWhenDone(threadRef, () =>
    toastManager.add({
      type: "error",
      title: resolve(msg("Couldn't reach the server to settle when done")),
    }),
  );
  announce(armed, resolve);
}

function announce(armed: boolean, resolve: MessageResolver) {
  toastManager.add({
    type: "info",
    title: armed
      ? resolve(msg("Settles when this run finishes"))
      : resolve(msg("Won't settle when this run finishes")),
    description: armed ? resolve(msg("Unless it ends asking you something.")) : undefined,
    timeout: 3_000,
  });
}

/** A `flatMap` callback that puts "Settle when done" right after the menu's Settle item. */
export function withSettleWhenDoneMenuItem(
  threadRef: ScopedThreadRef,
  resolve: MessageResolver = mSource,
) {
  const armed = scopedThreadKey(threadRef) in useSettleWhenDoneStore.getState().armed;
  const offered = canSettleWhenDone(threadRef);
  return (item: ContextMenuItem<ThreadActionMenuId>): Array<ContextMenuItem<ThreadActionMenuId>> =>
    offered && item.id === "settle"
      ? [
          item,
          {
            id: MENU_ID,
            label: resolve(msg("Settle when this run finishes")),
            icon: "check-check",
            checked: armed,
          },
        ]
      : [item];
}

/** Handles the menu's "Settle when done" choice; returns false for upstream's own items. */
export function handleSettleWhenDoneChoice(
  value: string,
  threadRef: ScopedThreadRef,
  resolve: MessageResolver = mSource,
): boolean {
  if (value !== MENU_ID) return false;
  toggle(threadRef, resolve);
  return true;
}

/** The palette action for the open thread, or null without one. */
export function useSettleWhenDonePaletteItem(
  threadRef: ScopedThreadRef | null,
): CommandPaletteActionItem | null {
  const gt = useGT();
  const armed = useSettleWhenDoneStore((state) =>
    threadRef ? scopedThreadKey(threadRef) in state.armed : false,
  );
  if (!threadRef || !canSettleWhenDone(threadRef)) return null;
  return {
    kind: "action",
    value: "action:settle-when-done",
    searchTerms: ["settle", "done", "finish", "auto", "inbox", "when"],
    title: armed ? gt`Don't settle when this run finishes` : gt`Settle when this run finishes`,
    icon: <CheckCheckIcon className={ITEM_ICON_CLASS} />,
    run: async () => toggle(threadRef, mSource),
  };
}

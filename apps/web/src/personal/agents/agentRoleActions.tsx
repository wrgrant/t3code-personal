import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ContextMenuItem, ScopedThreadRef } from "@t3tools/contracts";
import { mSource, msg, useGT } from "gt-react";
import { AlarmClockIcon, BotIcon, BotOffIcon, ScrollTextIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import type { ThreadActionMenuId } from "~/components/threadActionMenu.logic";
import { toastManager } from "~/components/ui/toast";
import type { MessageResolver } from "~/i18n/messages";
import { canMakeAgent, setAgentRole, useAgentRolesStore } from "./agentRolesStore";
import type { AgentRole } from "./agentShelf.logic";
import { toggleShowAgentWakeTimes, useShowAgentWakeTimes } from "./agentWakesStore";
import { openSoulDialog } from "./SoulDialog";

// Not upstream's menu ids: handleAgentRoleChoice claims them before upstream's switch.
const MENU_PREFIX = "personal:agent:";
const menuId = (choice: AgentRole | "none" | "soul") =>
  `${MENU_PREFIX}${choice}` as ThreadActionMenuId;

function assign(threadRef: ScopedThreadRef, role: AgentRole | null, resolve: MessageResolver) {
  setAgentRole(threadRef, role, () =>
    toastManager.add({
      type: "error",
      title: resolve(msg("Couldn't reach the server to change this agent")),
    }),
  );
}

/**
 * A `flatMap` callback that puts "Make agent ▸" just after the menu's Pin item, and for an agent
 * "Instructions…" (its SOUL.md) after that.
 */
export function withAgentRoleMenuItem(
  threadRef: ScopedThreadRef,
  resolve: MessageResolver = mSource,
) {
  const role = useAgentRolesStore.getState().roles[scopedThreadKey(threadRef)] ?? null;
  const offered = canMakeAgent(threadRef);
  return (item: ContextMenuItem<ThreadActionMenuId>): Array<ContextMenuItem<ThreadActionMenuId>> =>
    offered && (item.id === "pin" || item.id === "unpin")
      ? [
          item,
          {
            id: "personal:agent" as ThreadActionMenuId,
            label: resolve(msg("Make agent")),
            children: [
              {
                id: menuId("inner"),
                label: resolve(msg("Inner circle")),
                checked: role === "inner",
              },
              {
                id: menuId("area"),
                label: resolve(msg("Area of focus")),
                checked: role === "area",
              },
              { id: menuId("none"), label: resolve(msg("Not an agent")), checked: role === null },
            ],
          },
          ...(role === null ? [] : [{ id: menuId("soul"), label: resolve(msg("Instructions…")) }]),
        ]
      : [item];
}

/** Handles a "Make agent" choice; returns false for every other item. */
export function handleAgentRoleChoice(
  value: string,
  threadRef: ScopedThreadRef,
  resolve: MessageResolver = mSource,
): boolean {
  if (!value.startsWith(MENU_PREFIX)) return false;
  const choice = value.slice(MENU_PREFIX.length);
  if (choice === "soul") {
    openSoulDialog(threadRef);
    return true;
  }
  assign(threadRef, choice === "inner" || choice === "area" ? choice : null, resolve);
  return true;
}

/** The palette actions for the open thread: the two roles it doesn't have, or "not an agent". */
export function useAgentRolePaletteItems(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const role = useAgentRolesStore((state) =>
    threadRef ? (state.roles[scopedThreadKey(threadRef)] ?? null) : null,
  );
  if (!threadRef || !canMakeAgent(threadRef)) return [];
  const searchTerms = ["agent", "inner", "circle", "area", "focus", "shelf", "standing"];
  const make = (target: AgentRole): CommandPaletteActionItem => ({
    kind: "action",
    value: `action:agent-${target}`,
    searchTerms,
    title: target === "inner" ? gt`Make agent: Inner circle` : gt`Make agent: Area of focus`,
    icon: <BotIcon className={ITEM_ICON_CLASS} />,
    run: async () => assign(threadRef, target, mSource),
  });
  const items: CommandPaletteActionItem[] = [];
  if (role !== "inner") items.push(make("inner"));
  if (role !== "area") items.push(make("area"));
  if (role !== null) {
    items.push({
      kind: "action",
      value: "action:agent-none",
      searchTerms,
      title: gt`Make agent: Not an agent`,
      icon: <BotOffIcon className={ITEM_ICON_CLASS} />,
      run: async () => assign(threadRef, null, mSource),
    });
  }
  if (role !== null) {
    items.push({
      kind: "action",
      value: "action:agent-soul",
      searchTerms: ["agent", "soul", "instructions", "SOUL.md", "prompt", "identity"],
      title: gt`Agent instructions (SOUL.md)`,
      icon: <ScrollTextIcon className={ITEM_ICON_CLASS} />,
      run: async () => openSoulDialog(threadRef),
    });
  }
  return items;
}

/** "Toggle agent wake times": the experimental always-show variant of the shelf's rows. */
export function useAgentWakeTimesPaletteItem(): CommandPaletteActionItem {
  const gt = useGT();
  const on = useShowAgentWakeTimes((state) => state.showAgentWakeTimes);
  return {
    kind: "action",
    value: "action:toggle-agent-wake-times",
    searchTerms: ["agent", "wake", "times", "shelf", "sleep", "last run", "toggle"],
    title: gt`Toggle agent wake times`,
    icon: <AlarmClockIcon className={ITEM_ICON_CLASS} />,
    checked: on,
    run: async () => {
      toggleShowAgentWakeTimes();
    },
  };
}

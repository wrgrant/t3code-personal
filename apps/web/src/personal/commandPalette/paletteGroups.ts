import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { msg } from "gt-react";

import {
  type CommandPaletteGroup,
  type CommandPaletteItem,
  filterCommandPaletteGroups,
  getCommandPaletteInputPlaceholder,
} from "~/components/CommandPalette.logic";
import { m, type MessageResolver } from "~/i18n/messages";

/** Digits the open palette assigns to recent threads, in order. */
export const QUICK_JUMP_KEYS = "1234567890";
const THREAD_GROUPS: ReadonlySet<string> = new Set(["threads-search", "threads-messages"]);

function attentionFor(query: string): CommandPaletteItem["threadAttention"] | null {
  if (query === "input" || query === "needs input" || query === "awaiting input") return "input";
  if (query === "approval" || query === "pending approval") return "approval";
  if (query === "working") return "working";
  return null;
}

/**
 * Upstream's filter, thread first: the open palette shows numbered recents, "working" or "input"
 * lists threads in that state, and searches list threads above other matches. `>` is commands only.
 */
export function filterPersonalPaletteGroups(
  input: Parameters<typeof filterCommandPaletteGroups>[0],
  resolve: MessageResolver = m,
): CommandPaletteGroup[] {
  const isActionsFilter = input.query.startsWith(">");
  if (!input.isInSubmenu && !isActionsFilter) {
    const attention = attentionFor(foldSearchQuery(input.query));
    if (attention) {
      const items = input.threadSearchItems.filter((item) => item.threadAttention === attention);
      return items.length
        ? [{ value: "threads-search", label: resolve(msg("Threads")), items }]
        : [];
    }
    if (input.query === "") {
      const recents = input.activeGroups.find((group) => group.value === "recent-threads");
      if (recents) {
        const items = recents.items
          .slice(0, QUICK_JUMP_KEYS.length)
          .map((item, index) => ({ ...item, quickJump: QUICK_JUMP_KEYS.charAt(index) }));
        return [{ ...recents, items }];
      }
    }
  }
  const groups = filterCommandPaletteGroups(input, resolve);
  if (isActionsFilter) return groups;
  // Upstream orders groups by match strength, so a command whose title starts with the query
  // outranks a thread that matches mid-title. Threads are what the fork's palette is for.
  return [
    ...groups.filter((group) => THREAD_GROUPS.has(group.value)),
    ...groups.filter((group) => !THREAD_GROUPS.has(group.value)),
  ];
}

/** Says the palette searches threads first, and how to reach commands; other placeholders pass through. */
export function personalPalettePlaceholder(
  placeholder: string,
  threadToolsOpen: boolean,
  resolve: MessageResolver = m,
): string {
  if (threadToolsOpen) return resolve(msg("Search MCP servers"));
  return placeholder === getCommandPaletteInputPlaceholder("root", resolve)
    ? resolve(msg("Search threads · Tab or > for commands"))
    : placeholder;
}

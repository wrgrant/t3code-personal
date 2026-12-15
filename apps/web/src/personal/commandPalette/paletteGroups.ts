import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { mSource, msg } from "gt-react";

import {
  type CommandPaletteGroup,
  type CommandPaletteItem,
  filterCommandPaletteGroups,
  getCommandPaletteInputPlaceholder,
} from "~/components/CommandPalette.logic";
import type { MessageResolver } from "~/i18n/messages";
import { withoutWorkRows, workItemGroup, workRowsOf } from "../work/workPaletteItems";

/** Digits the open palette assigns to recent threads, in order. */
export const QUICK_JUMP_KEYS = "1234567890";

/** Thread rows are one line with their age; upstream's subtitle (project, environment, branch) is gone. */
export const THREAD_FIRST_PALETTE: boolean = true;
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
  resolve: MessageResolver = mSource,
): CommandPaletteGroup[] {
  // Work items arrive as action rows; they are searched here, never listed as commands.
  const workRows = workRowsOf(input.activeGroups);
  const groups = threadFirstGroups(
    {
      ...input,
      activeGroups: withoutWorkRows(input.activeGroups),
      ...(input.allOptions
        ? {
            allOptions: {
              ...input.allOptions,
              rootGroups: withoutWorkRows(input.allOptions.rootGroups),
            },
          }
        : {}),
    },
    resolve,
  );
  const query = input.query.trim();
  if (input.isInSubmenu || query === "" || query.startsWith(">")) return groups;
  if (attentionFor(foldSearchQuery(query))) return groups;
  const work = workItemGroup(workRows, query, resolve);
  if (work === null) return groups;
  // Under the threads, above commands: a ref like "W12" is what Cmd+K is asked for most here.
  const firstOther = groups.findIndex((group) => !group.value.startsWith("threads"));
  const at = firstOther === -1 ? groups.length : firstOther;
  return [...groups.slice(0, at), work, ...groups.slice(at)];
}

function threadFirstGroups(
  input: Parameters<typeof filterCommandPaletteGroups>[0],
  resolve: MessageResolver,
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
  resolve: MessageResolver = mSource,
): string {
  if (threadToolsOpen) return resolve(msg("Search MCP servers"));
  return placeholder === getCommandPaletteInputPlaceholder("root", resolve)
    ? resolve(msg("Search threads · Tab or > for commands"))
    : placeholder;
}

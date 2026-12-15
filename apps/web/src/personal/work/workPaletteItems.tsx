import { useNavigate } from "@tanstack/react-router";
import { mSource, msg, useGT } from "gt-react";
import { ListTodoIcon } from "lucide-react";

import {
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  ITEM_ICON_CLASS,
} from "~/components/CommandPalette.logic";
import type { MessageResolver } from "~/i18n/messages";
import { openWorkItemDetails } from "../workItems/workItemsStore";
import { useWorkIndexPoll, useWorkIndexStore } from "./workIndexStore";
import { useStatusLabels } from "./workPresentation";
import {
  indexedItems,
  type IndexedWorkItem,
  paletteWorkMatches,
  threadTitle,
  WORK_PATH,
} from "./workSearch";

const WORK_ITEM_PREFIX = "work-item:";
/** Work results under the threads; more is a search for the Work page. */
const PALETTE_WORK_LIMIT = 6;

/** The item each palette row stands for, so the filter can match it by ref, title and note. */
const itemOfRow = new WeakMap<CommandPaletteActionItem, IndexedWorkItem>();

/**
 * The palette's "Work" page entry, and a row per open work item. The rows ride in with the other
 * personal actions; `withWorkItemGroup` takes them out and shows the matches as their own group.
 */
export function useWorkPaletteItems(): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const navigate = useNavigate();
  const statusLabels = useStatusLabels();
  useWorkIndexPoll();
  const indexes = useWorkIndexStore((state) => state.indexes);
  const rows = indexedItems(indexes)
    .filter((item) => item.status !== "done" && item.status !== "dropped")
    .map((item) => {
      const owner = threadTitle(indexes, item.ownerThreadId);
      const row: CommandPaletteActionItem = {
        kind: "action",
        value: `${WORK_ITEM_PREFIX}${item.environmentId}:${item.id}`,
        searchTerms: [],
        title: `${item.ref} ${item.title}`,
        description:
          owner === null ? statusLabels[item.status] : `${owner} · ${statusLabels[item.status]}`,
        icon: <ListTodoIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          openWorkItemDetails(item.ownerThreadId, item.id);
          await navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: item.environmentId, threadId: item.ownerThreadId },
          });
        },
      };
      itemOfRow.set(row, item);
      return row;
    });
  const page: CommandPaletteActionItem = {
    kind: "action",
    value: "action:work-page",
    searchTerms: ["work", "items", "tasks", "todo", "open items", "waiting"],
    title: gt`Work`,
    description: gt`Every thread's work items`,
    icon: <ListTodoIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: WORK_PATH });
    },
  };
  return [page, ...rows];
}

const isWorkRow = (item: { value: string }) => item.value.startsWith(WORK_ITEM_PREFIX);

/** The groups without work-item rows, which upstream's matching would list as commands. */
export function withoutWorkRows(groups: ReadonlyArray<CommandPaletteGroup>): CommandPaletteGroup[] {
  return groups.map((group) =>
    group.items.some(isWorkRow)
      ? { ...group, items: group.items.filter((item) => !isWorkRow(item)) }
      : group,
  );
}

/** Every work-item row among the groups, with the item it stands for. */
export function workRowsOf(
  groups: ReadonlyArray<CommandPaletteGroup>,
): Array<{ row: CommandPaletteActionItem; item: IndexedWorkItem }> {
  const found: Array<{ row: CommandPaletteActionItem; item: IndexedWorkItem }> = [];
  for (const group of groups) {
    for (const row of group.items) {
      if (row.kind !== "action" || !isWorkRow(row)) continue;
      const item = itemOfRow.get(row);
      if (item) found.push({ row, item });
    }
  }
  return found;
}

/** Registers a row's item; the hook does this, tests call it directly. */
export function registerWorkRow(row: CommandPaletteActionItem, item: IndexedWorkItem): void {
  itemOfRow.set(row, item);
}

/** The "Work items" group for a search, or null when nothing matches. */
export function workItemGroup(
  rows: ReadonlyArray<{ row: CommandPaletteActionItem; item: IndexedWorkItem }>,
  query: string,
  resolve: MessageResolver = mSource,
): CommandPaletteGroup | null {
  const matches = paletteWorkMatches(
    rows.map((entry) => entry.item),
    query,
    PALETTE_WORK_LIMIT,
  );
  if (matches.length === 0) return null;
  const rowOf = new Map(rows.map((entry) => [entry.item, entry.row]));
  return {
    value: "work-items",
    label: resolve(msg("Work items")),
    items: matches.map((item) => rowOf.get(item)!),
  };
}

import type { EnvironmentId } from "@t3tools/contracts";
import type { SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";
import { isPersonalRowItemId, openWorkItemCount } from "@t3tools/shared/personal/rowParts";
import { useGT } from "gt-react";
import { CircleDotIcon, Clock3Icon, ListTodoIcon, SeparatorVerticalIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useWorkIndexPoll, useWorkIndexStore } from "~/personal/work/workIndexStore";

import { QuietRowAge, QuietRowStatus, type QuietRowTrailingProps } from "./QuietRow";
import { resolveSidebarRowLayout } from "./rowLayout";

/**
 * How a card row draws the fork's parts (`@t3tools/shared/personal/rowParts`). Upstream's
 * `itemNode` in `SidebarThreadRow.tsx` hands every id it doesn't know here; null leaves a line
 * free to fold. The quiet one-line row still draws `QuietRowTrailing` itself.
 */
export function personalRowItemNode(
  token: SidebarRowToken,
  quiet: QuietRowTrailingProps,
  thread: { readonly environmentId: EnvironmentId; readonly id: string },
): ReactNode {
  if (!isPersonalRowItemId(token.id)) return null;
  switch (token.id) {
    case "age":
      return <QuietRowAge timestamp={quiet.timestamp} />;
    case "quietStatus":
      return (
        <span className="relative flex h-6 shrink-0 items-center gap-1">
          {/* Upstream's card draws its own Settle on hover, so the part leaves its own out. */}
          <QuietRowStatus {...quiet} action={null} />
        </span>
      );
    case "divider":
      return <span aria-hidden data-sidebar-divider className="h-3 w-px shrink-0 bg-border" />;
    case "openWorkItems":
      return <OpenWorkItems environmentId={thread.environmentId} threadId={thread.id} />;
  }
}

/** The fork parts' chips in Settings › Appearance's row editor (`SidebarRowLayoutRow.tsx`). */
export const PERSONAL_ROW_ITEM_ICONS = {
  age: Clock3Icon,
  quietStatus: CircleDotIcon,
  divider: SeparatorVerticalIcon,
  openWorkItems: ListTodoIcon,
};

/** True when the layout shows the quiet status, which then carries the row's status. */
export const showsQuietStatus = (layout: { readonly hidden: ReadonlyArray<SidebarRowToken> }) =>
  !layout.hidden.some((token) => token.id === "quietStatus");

function OpenWorkItems(props: { environmentId: EnvironmentId; threadId: string }) {
  const gt = useGT();
  const count = useWorkIndexStore((state) => {
    const index = state.indexes.find((entry) => entry.environmentId === props.environmentId);
    return index ? openWorkItemCount(index.items, props.threadId) : 0;
  });
  if (count === 0) return null;
  return (
    <span
      role="img"
      aria-label={gt`${count} open work items`}
      data-sidebar-open-work-items
      className="inline-flex shrink-0 items-center gap-1 text-secondary-label text-xs tabular-nums"
    >
      <ListTodoIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      {count}
    </span>
  );
}

/** Polls every server's work items while the sidebar's layout shows the `openWorkItems` part. */
export function RowPartsSync() {
  const stored = useClientSettings((settings) => settings.sidebarRowLayout);
  const shown = !resolveSidebarRowLayout(stored).hidden.some(
    (token) => token.id === "openWorkItems",
  );
  return shown ? <WorkIndexPoll /> : null;
}

function WorkIndexPoll() {
  useWorkIndexPoll();
  return null;
}

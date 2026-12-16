import type { EnvironmentId } from "@t3tools/contracts";
import type { SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";
import { isPersonalRowItemId, openWorkItemCount } from "@t3tools/shared/personal/rowParts";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import type { ThreadRowItemContent } from "../../features/threads/thread-list-items";
import { useThreadRowLayout } from "../../features/threads/thread-row-layout";
import type { ThreadListStatus } from "../../features/threads/threadList";
import { useWorkIndex, useWorkIndexPoll } from "../work/workIndexStore";

/** What the fork's parts need from a phone row; the settings chips draw a sample without it. */
export interface PersonalRowContent {
  readonly threadId: string;
  readonly status: ThreadListStatus;
  readonly unread: boolean;
  /** The row's status icon, for the statuses that ask something of William or failed. */
  readonly icon: {
    readonly name: AppSymbolName;
    readonly tint: string;
    readonly label: string;
  } | null;
}

/** Statuses the quiet status draws as their icon: needs you (folded in), approval, failure. */
const ICON_STATUSES: ReadonlySet<ThreadListStatus> = new Set([
  "approval",
  "input",
  "action",
  "request",
  "failed",
  "limited",
]);

export function personalRowContent(
  threadId: string,
  status: ThreadListStatus,
  label:
    | {
        readonly icon: AppSymbolName;
        readonly iconTintClassName: string;
        readonly label: string | null;
      }
    | null
    | undefined,
  unread: boolean,
): PersonalRowContent {
  return {
    threadId,
    status,
    unread,
    icon:
      label && ICON_STATUSES.has(status)
        ? { name: label.icon, tint: label.iconTintClassName, label: label.label ?? status }
        : null,
  };
}

const SAMPLE: PersonalRowContent = {
  threadId: "",
  status: "working",
  unread: false,
  icon: null,
};

/**
 * How a phone row draws the fork's parts, the phone's twin of the web's `rowParts.tsx`. Upstream's
 * `threadRowItemNode` hands every id it doesn't know here; null lets a line fold.
 */
export function personalThreadRowItemNode(
  token: SidebarRowToken,
  content: ThreadRowItemContent,
): ReactNode {
  if (!isPersonalRowItemId(token.id)) return null;
  const personal = content.personal ?? SAMPLE;
  switch (token.id) {
    case "age":
      return content.timeLabel ? (
        <Text className={cn("text-xs tabular-nums", content.tone.time)}>{content.timeLabel}</Text>
      ) : null;
    case "quietStatus":
      return <QuietStatus personal={personal} />;
    case "divider":
      return <View className="h-3 w-px bg-border" style={{ alignSelf: "center" }} />;
    case "openWorkItems":
      return content.personal ? (
        <OpenWorkItems
          environmentId={content.environmentId}
          threadId={personal.threadId}
          tone={content.tone}
        />
      ) : (
        <WorkItemsBadge count={2} tone={content.tone} />
      );
  }
}

/** True when a layout shows the quiet status, which then carries the row's status. */
export const showsQuietStatus = (layout: { readonly hidden: ReadonlyArray<SidebarRowToken> }) =>
  !layout.hidden.some((token) => token.id === "quietStatus");

function QuietStatus(props: { personal: PersonalRowContent }) {
  const gt = useGT();
  const { personal } = props;
  if (personal.icon) {
    return (
      <View accessibilityLabel={personal.icon.label} accessible>
        <SymbolView name={personal.icon.name} size={14} tintColorClassName={personal.icon.tint} />
      </View>
    );
  }
  if (personal.status === "working" || personal.status === "preparing") {
    return (
      <View
        accessible
        accessibilityLabel={gt({ context: "thread status" })`Working`}
        className="size-1.5 rounded-full bg-adaptive-sky-600-400"
      />
    );
  }
  if (personal.unread) {
    return (
      <View
        accessible
        accessibilityLabel={gt({ context: "thread status, turn finished" })`Done`}
        className="size-1.5 rounded-full bg-foreground-muted opacity-65"
      />
    );
  }
  return null;
}

function OpenWorkItems(props: {
  environmentId: EnvironmentId;
  threadId: string;
  tone: ThreadRowItemContent["tone"];
}) {
  const { items } = useWorkIndex();
  const count = openWorkItemCount(
    items.filter((item) => item.environmentId === props.environmentId),
    props.threadId,
  );
  return count > 0 ? <WorkItemsBadge count={count} tone={props.tone} /> : null;
}

function WorkItemsBadge(props: { count: number; tone: ThreadRowItemContent["tone"] }) {
  const gt = useGT();
  return (
    <View
      accessible
      accessibilityLabel={gt`${props.count} open work items`}
      className="flex-row items-center gap-1"
    >
      <SymbolView name="checkmark.circle" size={12} tintColorClassName={props.tone.icon} />
      <Text className={cn("font-mono text-xs", props.tone.text)}>{props.count}</Text>
    </View>
  );
}

/** Polls every server's work items while the thread list's layout shows `openWorkItems`. */
export function usePersonalRowPartsPoll(): void {
  const layout = useThreadRowLayout();
  useWorkIndexPoll(!layout.hidden.some((token) => token.id === "openWorkItems"));
}

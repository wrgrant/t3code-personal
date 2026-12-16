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
import { useIsCallThread } from "../voiceCall/activeCall";
import { useWorkIndex, useWorkIndexPoll } from "../work/workIndexStore";

/** What the fork's parts need from a phone row; the settings chips draw a sample without it. */
export interface PersonalRowContent {
  readonly threadId: string;
  readonly status: ThreadListStatus;
  readonly unread: boolean;
  readonly pinned: boolean;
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
  thread: { readonly id: string; readonly pinnedAt?: unknown },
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
    threadId: thread.id,
    status,
    unread,
    pinned: thread.pinnedAt != null,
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
  pinned: true,
  icon: null,
};

/** The quiet status's slot: as wide as its widest mark, so the time lines up on every row. */
const STATUS_SLOT = 14;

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
      // Always the same width, empty or not: a missing mark must not slide the time over.
      return (
        <View
          style={{ width: STATUS_SLOT, height: STATUS_SLOT }}
          className="items-center justify-center"
        >
          <QuietStatus personal={personal} environmentId={content.environmentId} />
        </View>
      );
    case "pinned":
      return personal.pinned ? (
        <SymbolView name="pin" size={11} tintColorClassName={content.tone.icon} type="monochrome" />
      ) : null;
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

export { ownsPin } from "@t3tools/shared/personal/rowParts";

/** True when a layout shows the quiet status, which then carries the row's status. */
export const showsQuietStatus = (layout: { readonly hidden: ReadonlyArray<SidebarRowToken> }) =>
  !layout.hidden.some((token) => token.id === "quietStatus");

/**
 * The quiet status, one mark or none: the call in progress, then what asks something of William
 * (needs you, approval, failure), then working, then done and unread. Every phone list that shows
 * a thread's status draws this (the thread rows, the Agents section, the thread bar's children).
 */
export function QuietStatus(props: { personal: PersonalRowContent; environmentId: string }) {
  const gt = useGT();
  const { personal } = props;
  const onCall = useIsCallThread(props.environmentId, personal.threadId);
  if (onCall && personal.threadId !== "") {
    return (
      <View accessibilityLabel={gt({ context: "thread status" })`On a call`} accessible>
        <SymbolView
          name={{ ios: "phone.fill", android: "smartphone" }}
          size={12}
          tintColorClassName="accent-adaptive-emerald-600-400"
          type="monochrome"
        />
      </View>
    );
  }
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

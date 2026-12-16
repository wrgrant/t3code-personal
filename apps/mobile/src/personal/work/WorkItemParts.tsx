import { useAtomValue } from "@effect/atom-react";
import { ThreadId, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import type { WorkItem, WorkItemStatus } from "@t3tools/shared/personal/workSearch";
import { useGT } from "gt-react-native";
import { Atom } from "effect/reactivity";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { environmentThreadDetails } from "../../state/threads";
import { DecisionCardBody } from "../decisionCard/DecisionCard";

/** What William reads for each status: "waiting on you", not his own name. */
export function useStatusLabels(): Record<WorkItemStatus, string> {
  const gt = useGT();
  return {
    "worker on it": gt`worker on it`,
    "waiting on William": gt`waiting on you`,
    blocked: gt`blocked`,
    done: gt`done`,
    dropped: gt`dropped`,
  };
}

export const STATUS_TEXT_CLASS: Record<WorkItemStatus, string> = {
  "worker on it": "text-foreground-muted",
  "waiting on William": "text-warning-foreground",
  blocked: "text-danger-foreground",
  done: "text-foreground-secondary",
  dropped: "text-foreground-muted",
};

const NO_REQUESTS = Atom.make<PendingThreadRequests | null>(null);

/**
 * An item's open decision card, read from its owner thread's pending requests and answered there,
 * as the desktop Work page answers it. Null while the thread loads or once the card has closed.
 */
export function WorkItemCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: WorkItem;
  readonly onAnswered: (text: string) => void;
}) {
  const requestId = props.item.card?.requestId;
  const threadRef: ScopedThreadRef = {
    environmentId: props.environmentId,
    threadId: ThreadId.make(props.item.ownerThreadId),
  };
  const pending = useAtomValue(
    requestId === undefined ? NO_REQUESTS : environmentThreadDetails.pendingRequestsAtom(threadRef),
  );
  const decision = pending?.userInputs.find((input) => input.requestId === requestId);
  if (decision === undefined) return null;
  return (
    <DecisionCardBody
      key={decision.requestId}
      decision={decision}
      threadRef={threadRef}
      inline
      onAnswered={props.onAnswered}
    />
  );
}

/** The item's note, who asked, and a link to its owner thread. */
export function WorkItemFacts(props: {
  readonly item: WorkItem;
  readonly requesterTitle: string | null;
  readonly onOpenThread?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { item } = props;
  return (
    <View className="gap-1.5">
      {item.note ? (
        <Text selectable className="text-sm leading-5 text-foreground-secondary">
          {item.note}
        </Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        {item.requester === "william"
          ? gt`Requested by you`
          : gt`Requested by ${{ requester: props.requesterTitle ?? item.requester }}`}
      </Text>
      {props.onOpenThread ? (
        <Pressable
          accessibilityRole="link"
          onPress={props.onOpenThread}
          hitSlop={6}
          className="self-start active:opacity-60"
        >
          <Text className={cn("text-sm text-primary")}>{gt`Open thread`}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

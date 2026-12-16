import { ThreadId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { use, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { useOpenLinkedThread } from "../../features/threads/useOpenLinkedThread";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import {
  PHONE_STATUS_FILTERS,
  type PhoneStatusFilter,
  workItemKey,
  workTabRows,
} from "./work.logic";
import { STATUS_TEXT_CLASS, WorkItemCard, WorkItemFacts, useStatusLabels } from "./WorkItemParts";
import {
  type PhoneWorkItem,
  refreshWorkIndex,
  useWorkIndex,
  useWorkIndexPoll,
} from "./workIndexStore";

const FILTER_LABELS = {
  open: msg({ context: "work items filter, every open item" })`Open`,
  waiting: msg({ context: "work items filter, items waiting on the user" })`Waiting on you`,
  closed: msg({ context: "work items filter, done or dropped items" })`Closed`,
} as const;

/**
 * The phone's Work tab, the desktop Work page (`apps/web/src/personal/work/`) at phone width:
 * every server's work items, searchable, waiting on William first. A tap opens an item in place:
 * its card, answered right there, its note, and its owner thread.
 */
export function WorkTab() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const active = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  useWorkIndexPoll(active);
  const index = useWorkIndex();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<PhoneStatusFilter>("open");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [answered, setAnswered] = useState<Readonly<Record<string, string>>>({});
  // The last answer, shown over the list once its row moves out of the filter, as on desktop.
  const [lastAnswer, setLastAnswer] = useState<{ ref: string; text: string } | null>(null);
  const rows = workTabRows(index.items, query, status);
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
    >
      <View className="gap-3 px-5 pb-2 pt-3">
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={gt`Search work`}
          accessibilityLabel={gt`Search work`}
          autoCorrect={false}
          clearButtonMode="while-editing"
          returnKeyType="search"
          className="min-h-10 rounded-xl bg-subtle px-3.5 py-2 font-sans text-base text-foreground"
        />
        <SegmentedControl
          options={PHONE_STATUS_FILTERS.map((value) => ({ value, label: m(FILTER_LABELS[value]) }))}
          selected={status}
          onSelect={setStatus}
          role="tab"
        />
      </View>
      {lastAnswer !== null ? (
        <Text accessibilityRole="alert" className="px-5 pb-2 text-sm text-foreground-secondary">
          {gt`Answered ${{ ref: lastAnswer.ref }}: ${{ answer: lastAnswer.text }}`}
        </Text>
      ) : null}
      {rows.length === 0 ? (
        index.loaded ? (
          <EmptyState
            variant="plain"
            title={query.trim() === "" ? gt`Nothing here` : gt`No matches`}
            detail={
              query.trim() === ""
                ? gt`Work items from every thread show here.`
                : gt`Search matches a ref, title or note.`
            }
          />
        ) : null
      ) : (
        rows.map((item) => {
          const key = workItemKey(item);
          return (
            <WorkRow
              key={key}
              item={item}
              ownerTitle={index.threads[item.ownerThreadId]?.title ?? null}
              requesterTitle={index.threads[item.requester]?.title ?? null}
              open={expanded === key}
              answered={answered[key]}
              onToggle={() => setExpanded(expanded === key ? null : key)}
              onAnswered={(text) => {
                setAnswered({ ...answered, [key]: text });
                setLastAnswer({ ref: item.ref, text });
                void refreshWorkIndex([...new Set(index.items.map((row) => row.environmentId))]);
              }}
            />
          );
        })
      )}
    </ScreenScrollView>
  );
}

function WorkRow(props: {
  readonly item: PhoneWorkItem;
  readonly ownerTitle: string | null;
  readonly requesterTitle: string | null;
  readonly open: boolean;
  readonly answered: string | undefined;
  readonly onToggle: () => void;
  readonly onAnswered: (text: string) => void;
}) {
  const gt = useGT();
  const statusLabel = useStatusLabels();
  const openThread = useOpenLinkedThread();
  const { item } = props;
  return (
    <View className={cn("border-b border-border-subtle", props.open && "bg-subtle/40")}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: props.open }}
        accessibilityLabel={`${item.ref}, ${item.title}, ${statusLabel[item.status]}`}
        onPress={props.onToggle}
        className="gap-1 px-5 py-3 active:bg-subtle"
        testID={`work-row-${item.ref}`}
      >
        <View className="flex-row items-baseline gap-2">
          <Text className="font-mono text-xs text-foreground-muted">{item.ref}</Text>
          <Text
            className="min-w-0 flex-1 font-t3-medium text-base text-foreground"
            numberOfLines={props.open ? undefined : 2}
          >
            {item.title}
          </Text>
        </View>
        {item.status === "waiting on William" && item.card && !props.open ? (
          <Text className="text-sm text-foreground-secondary" numberOfLines={2}>
            {item.card.question}
          </Text>
        ) : null}
        <View className="flex-row items-center gap-2">
          <Text className={cn("font-t3-medium text-xs", STATUS_TEXT_CLASS[item.status])}>
            {statusLabel[item.status]}
          </Text>
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
            {props.ownerTitle ?? ""}
          </Text>
          <Text className="text-xs text-foreground-muted">
            <RelativeTime timestamp={item.updatedAt} />
          </Text>
        </View>
      </Pressable>
      {props.open ? (
        <View className="gap-3 px-5 pb-4">
          {props.answered !== undefined ? (
            <Text accessibilityRole="alert" className="text-sm text-foreground-secondary">
              {gt`Answered: ${{ answer: props.answered }}`}
            </Text>
          ) : item.card ? (
            <WorkItemCard
              environmentId={item.environmentId}
              item={item}
              onAnswered={props.onAnswered}
            />
          ) : null}
          <WorkItemFacts
            item={item}
            requesterTitle={props.requesterTitle}
            onOpenThread={() =>
              openThread({
                environmentId: String(item.environmentId),
                threadId: String(ThreadId.make(item.ownerThreadId)),
              })
            }
          />
        </View>
      ) : null}
    </View>
  );
}

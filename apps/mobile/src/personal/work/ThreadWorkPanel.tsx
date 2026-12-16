import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import type { WorkItem } from "@t3tools/shared/personal/workSearch";
import { useGT } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Pressable, ScrollView, View, useWindowDimensions } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useThreadSelection } from "../../state/use-thread-selection";
import { DecisionCard } from "../decisionCard/DecisionCard";
import { requestEnvironmentRoute } from "../environmentRoute";
import { openThreadItems } from "./work.logic";
import { STATUS_TEXT_CLASS, WorkItemFacts, useStatusLabels } from "./WorkItemParts";

/** The desktop strip's route: one thread's items. */
const THREAD_ROUTE = "/api/personal/work-items";
/** Agents change items mid-turn; a small poll keeps the strip current without a server push. */
const POLL_MS = 8_000;

const NO_ITEMS: ReadonlyArray<WorkItem> = [];
let byThread: Readonly<Record<string, ReadonlyArray<WorkItem>>> = {};
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function refresh(environmentId: EnvironmentId, threadId: ThreadId) {
  try {
    const body = (await requestEnvironmentRoute(
      environmentId,
      `${THREAD_ROUTE}?threadId=${encodeURIComponent(threadId)}`,
    )) as { items?: ReadonlyArray<WorkItem> };
    if (!Array.isArray(body.items)) return;
    byThread = { ...byThread, [scopedThreadKey(environmentId, threadId)]: body.items };
    for (const listener of listeners) listener();
  } catch {
    // A server without the fork's route, or offline: keep what was shown.
  }
}

function useThreadItems(ref: ScopedThreadRef | null): ReadonlyArray<WorkItem> {
  const key = ref === null ? null : scopedThreadKey(ref.environmentId, ref.threadId);
  const environmentId = ref?.environmentId ?? null;
  const threadId = ref?.threadId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the fork-only work items route, which has no push channel, while the thread shows
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const run = () => void refresh(environmentId, threadId);
    run();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") run();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [environmentId, threadId]);
  return useSyncExternalStore(
    subscribe,
    () => (key === null ? NO_ITEMS : (byThread[key] ?? NO_ITEMS)),
    () => NO_ITEMS,
  );
}

/**
 * Above the composer, as on desktop (`WorkItemsStrip`): the thread's open work items, one line
 * until tapped, then its open decision card.
 */
export function ThreadWorkPanel() {
  return (
    <>
      <ThreadWorkStrip />
      <DecisionCard />
    </>
  );
}

function ThreadWorkStrip() {
  const gt = useGT();
  const statusLabel = useStatusLabels();
  const threadRef = useThreadSelection().selectedThreadDetailRef;
  const items = openThreadItems(useThreadItems(threadRef));
  const [expanded, setExpanded] = useState(false);
  const [openItem, setOpenItem] = useState<string | null>(null);
  const maxHeight = Math.min(320, useWindowDimensions().height * 0.35);
  if (items.length === 0) return null;
  return (
    <View
      style={{ maxHeight }}
      className="mx-4 mb-2 overflow-hidden rounded-[20px] border border-border bg-card-alt"
      testID="personal-thread-work-strip"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={gt`${{ count: items.length }} open work items`}
        onPress={() => setExpanded(!expanded)}
        className="min-h-10 flex-row items-center gap-2 px-4 active:opacity-70"
      >
        <SymbolView
          name="checkmark.circle"
          size={14}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
        <Text className="font-t3-medium text-sm text-foreground">
          {gt`${{ count: items.length }} open`}
        </Text>
        {expanded ? null : (
          <Text className="min-w-0 flex-1 text-sm text-foreground-muted" numberOfLines={1}>
            {items[0]!.title}
          </Text>
        )}
        <View className={expanded ? "flex-1" : undefined} />
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.up"}
          size={12}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
      </Pressable>
      {expanded ? (
        <ScrollView nestedScrollEnabled bounces={false} contentContainerClassName="pb-2">
          {items.map((item) => (
            <View key={item.id}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: openItem === item.id }}
                onPress={() => setOpenItem(openItem === item.id ? null : item.id)}
                className="min-h-9 flex-row items-center gap-2 px-4 active:bg-subtle"
              >
                <Text className="font-mono text-xs text-foreground-muted">{item.ref}</Text>
                <Text className={cn("text-xs font-t3-medium", STATUS_TEXT_CLASS[item.status])}>
                  {statusLabel[item.status]}
                </Text>
                <Text
                  className="min-w-0 flex-1 text-sm text-foreground"
                  numberOfLines={openItem === item.id ? undefined : 1}
                >
                  {item.title}
                </Text>
              </Pressable>
              {openItem === item.id ? (
                <View className="px-4 pb-2 pl-10">
                  <WorkItemFacts item={item} requesterTitle={null} />
                </View>
              ) : null}
            </View>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import { type AgentRole, agentRowNote } from "@t3tools/shared/personal/agentRows";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { usePersonalRowPartsPoll } from "../rowParts/rowParts";
import { useAgentWakes } from "./agentRolesStore";

interface Agent<T> {
  readonly thread: T;
  readonly role: AgentRole;
  readonly title: string;
}

// Collapsing is rare and per session; it lives as long as the app does.
let expandedForSession = true;

/**
 * The Agents shelf, as on desktop: the standing agent threads, apart from ordinary work. Quiet
 * rows: a name, a working dot while it runs, and a dim wake time only when it sleeps a while, or a
 * flagged time when it missed a wake. No counts.
 */
export function AgentsSection<T extends EnvironmentThreadShell>(props: {
  readonly agents: ReadonlyArray<Agent<T>>;
  readonly selectedThreadKey: string | null;
  readonly pane: "sidebar" | "screen";
  readonly onSelect: (thread: T) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(expandedForSession);
  const wakes = useAgentWakes();
  const nowMs = useNowMinuteMs();
  usePersonalRowPartsPoll();
  if (props.agents.length === 0) return null;
  const sidebar = props.pane === "sidebar";
  const muted = sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted";
  return (
    <View className="pb-2" testID="personal-agents-section">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={gt`Agents`}
        className={cn("min-h-8 flex-row items-center gap-2", sidebar ? "px-3" : "px-5")}
        onPress={() => {
          expandedForSession = !expanded;
          setExpanded(!expanded);
        }}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <Text className={cn("min-w-0 flex-1 text-xs font-t3-medium", muted)} numberOfLines={1}>
          {gt`Agents`}
        </Text>
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName={
            sidebar ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
          }
          type="monochrome"
          style={{ transform: [{ rotate: expanded ? "0deg" : "-90deg" }] }}
        />
      </Pressable>
      {expanded
        ? props.agents.map(({ thread, title }) => {
            const key = scopedThreadKey(thread.environmentId, thread.id);
            const status = resolveThreadListRowStatus(thread);
            const working = status === "working" || status === "preparing";
            const lastRun = thread.latestRun?.startedAt ?? thread.latestRun?.requestedAt ?? null;
            const note = working
              ? null
              : agentRowNote({
                  nextWake: wakes[key]?.nextWake ?? null,
                  overdueWake: wakes[key]?.overdueWake ?? null,
                  lastRunAt: lastRun === null ? null : new Date(lastRun),
                  now: new Date(nowMs),
                  showWakeTimes: false,
                });
            const selected = key === props.selectedThreadKey;
            return (
              <Pressable
                key={key}
                accessibilityRole="button"
                accessibilityLabel={[
                  title,
                  working ? gt`working` : null,
                  note?.kind === "asleep"
                    ? gt`asleep until ${{ time: note.text }}`
                    : note?.kind === "overdue"
                      ? gt`missed its ${{ time: note.text }} wake`
                      : null,
                ]
                  .filter(Boolean)
                  .join(", ")}
                className={cn(
                  "min-h-11 flex-row items-center gap-2",
                  sidebar ? "mx-1 rounded-lg px-2" : "px-5",
                  selected && "bg-subtle",
                )}
                onPress={() => props.onSelect(thread)}
                style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
              >
                <Text
                  className={cn(
                    "min-w-0 flex-1 text-base",
                    sidebar ? "text-drawer-foreground" : "text-foreground",
                  )}
                  numberOfLines={1}
                >
                  {title}
                </Text>
                {working ? <View className="size-2 rounded-full bg-primary" /> : null}
                {note === null ? null : (
                  <View className="flex-row items-center gap-1">
                    {note.kind === "overdue" ? (
                      <SymbolView
                        name="exclamationmark.circle"
                        size={11}
                        tintColorClassName="accent-warning-foreground"
                        type="monochrome"
                      />
                    ) : null}
                    <Text
                      className={cn(
                        "text-xs tabular-nums",
                        note.kind === "overdue" ? "text-warning-foreground" : muted,
                      )}
                    >
                      {note.text}
                    </Text>
                  </View>
                )}
              </Pressable>
            );
          })
        : null}
    </View>
  );
}

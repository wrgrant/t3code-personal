import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  type AgentRole,
  agentRowNote,
  splitAgentSections,
} from "@t3tools/shared/personal/agentRows";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { usePersonalRowPartsPoll } from "../rowParts/rowParts";
import { environmentThreadShells } from "../../state/threads";
import { ShellQuietStatus, shellRowContent } from "../rowParts/shellStatus";
import { useAgentRoles, useAgentWakes } from "./agentRolesStore";
import { SectionHeader } from "./SectionHeader";

interface Agent {
  readonly thread: EnvironmentThreadShell;
  readonly role: AgentRole;
  readonly title: string;
}

/** `useAgentSplit` hands this while a search runs: agents stay in the list, the shelf hides. */
export const SEARCHING_AGENTS: ReadonlyArray<Agent> = Object.freeze([]);

// Collapsing is rare and per session; it lives as long as the app does. Area agents run on their
// own and William opens one now and then, so that section starts collapsed, as on desktop.
const expandedForSession: Record<AgentRole, boolean> = { inner: true, area: false };

/**
 * Every agent thread, from all of the phone's thread shells, as the desktop shelf reads them: an
 * area agent launched by another agent sits under its parent and is left out of the thread list's
 * own shells, so the shelf can't take its agents from the list.
 */
function useAllAgents(): ReadonlyArray<Agent> {
  const roles = useAgentRoles();
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const agents: Agent[] = [];
  for (const thread of shells) {
    if (thread.archivedAt !== null) continue;
    const role = roles[scopedThreadKey(thread.environmentId, thread.id)];
    if (role !== undefined) agents.push({ thread, role, title: thread.title });
  }
  return agents;
}

/**
 * The Agents shelf, as on desktop: the standing agent threads, apart from ordinary work, in two
 * sections, Agents (inner circle) and Area agents, each under the desktop's rule header. Quiet
 * rows: a name, the thread rows' quiet status (on a call, needs you, working, done and unread),
 * and a dim wake time only when it sleeps a while, or a flagged time when it missed a wake.
 */
export function AgentsSection(props: {
  readonly agents: ReadonlyArray<Agent>;
  readonly selectedThreadKey: string | null;
  readonly pane: "sidebar" | "screen";
  readonly onSelect: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const all = useAllAgents();
  usePersonalRowPartsPoll();
  if (props.agents === SEARCHING_AGENTS || all.length === 0) return null;
  const { inner, area } = splitAgentSections(all);
  return (
    <View className="pb-2" testID="personal-agents-section">
      <AgentGroup
        role="inner"
        label={gt({ context: "sidebar section" })`Agents`}
        agents={inner}
        selectedThreadKey={props.selectedThreadKey}
        pane={props.pane}
        onSelect={props.onSelect}
      />
      <AgentGroup
        role="area"
        label={gt({ context: "sidebar section" })`Area agents`}
        agents={area}
        selectedThreadKey={props.selectedThreadKey}
        pane={props.pane}
        onSelect={props.onSelect}
      />
    </View>
  );
}

/** The collapsed header's mark: the loudest row's own quiet status, so it reads the same. */
function loudest(agents: ReadonlyArray<Agent>, m: ReturnType<typeof useMessages>): Agent | null {
  let best: Agent | null = null;
  let bestRank = 0;
  for (const agent of agents) {
    const content = shellRowContent(agent.thread, m, false);
    const rank = content.icon
      ? 3
      : content.status === "working" || content.status === "preparing"
        ? 1
        : content.unread
          ? 2
          : 0;
    if (rank > bestRank) {
      best = agent;
      bestRank = rank;
    }
  }
  return best;
}

function AgentGroup(props: {
  readonly role: AgentRole;
  readonly label: string;
  readonly agents: ReadonlyArray<Agent>;
  readonly selectedThreadKey: string | null;
  readonly pane: "sidebar" | "screen";
  readonly onSelect: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(expandedForSession[props.role]);
  const wakes = useAgentWakes();
  const nowMs = useNowMinuteMs();
  if (props.agents.length === 0) return null;
  const sidebar = props.pane === "sidebar";
  const muted = sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const flagged = expanded ? null : loudest(props.agents, m);
  return (
    <View testID={`personal-agents-${props.role}`}>
      <SectionHeader
        label={props.label}
        expanded={expanded}
        pane={props.pane}
        onToggle={() => {
          expandedForSession[props.role] = !expanded;
          setExpanded(!expanded);
        }}
        accessory={flagged ? <ShellQuietStatus shell={flagged.thread} /> : null}
      />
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
                <ShellQuietStatus shell={thread} />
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

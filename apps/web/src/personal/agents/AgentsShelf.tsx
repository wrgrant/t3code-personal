import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { ContextMenuSource, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AlarmClockIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { type MouseEvent as ReactMouseEvent, useEffect } from "react";

import { resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useClientSettings } from "~/hooks/useSettings";
import { useQuietThreadShells } from "~/state/entities";
import { useUiStateStore } from "~/uiStateStore";
import { resolveHour12 } from "~/timestampFormat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { QuietRowTrailing, ThreadWorkingDot } from "../sidebar/QuietRow";
import { fetchWorkItems, type WorkItem } from "../workItems/workItemsClient";
import { setThreadWorkItems, useWorkItemsDataStore } from "../workItems/workItemsStore";
import { useAgentRolesStore } from "./agentRolesStore";
import { type AgentRole, formatWake, sortAgents, summarizeAgentItems } from "./agentShelf.logic";

const EXPANDED_KEY = "t3-personal:agents-shelf-expanded";
// Wakes are minutes apart and the count is a hint, so the shelf reads items slowly.
const ITEMS_POLL_MS = 30_000;
const NO_ITEMS: ReadonlyArray<WorkItem> = [];

type ThreadContextMenuHandler = (
  threadRef: ScopedThreadRef,
  position: { x: number; y: number },
  source: ContextMenuSource,
) => void;

interface Agent {
  readonly thread: EnvironmentThreadShell;
  readonly key: string;
  readonly role: AgentRole;
  readonly title: string;
}

function useAgents(): ReadonlyArray<Agent> {
  const threads = useQuietThreadShells();
  const roles = useAgentRolesStore((state) => state.roles);
  const agents: Agent[] = [];
  for (const thread of threads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const role = roles[key];
    if (role !== undefined) agents.push({ thread, key, role, title: thread.title });
  }
  return sortAgents(agents);
}

/** Threads with an agent role leave the regular list; the shelf lists them. */
export function useWithoutAgentThreads<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const roles = useAgentRolesStore((state) => state.roles);
  // The same array when nothing is filtered, so the sidebar's partition inputs keep their identity.
  if (Object.keys(roles).length === 0) return threads;
  const listed = threads.filter(
    (thread) => !(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) in roles),
  );
  return listed.length === threads.length ? threads : listed;
}

/** Polls each agent's open items into the strip's store, so the rows and the strip share them. */
function useAgentItemsPoll(agents: ReadonlyArray<Agent>) {
  const refsKey = agents.map((agent) => agent.key).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a poll on the fork-only work items route, which has no push channel
  useEffect(() => {
    if (refsKey === "") return;
    const refs = refsKey.split("\n").flatMap((key) => parseScopedThreadKey(key) ?? []);
    const refresh = () => {
      for (const ref of refs) {
        void fetchWorkItems(ref.environmentId, ref.threadId).then(
          (items) => setThreadWorkItems(ref.threadId, items),
          () => undefined,
        );
      }
    };
    refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, ITEMS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refsKey]);
}

function AgentRow(props: {
  agent: Agent;
  active: boolean;
  onContextMenu: ThreadContextMenuHandler;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { thread, key } = props.agent;
  const nowMinute = useNowMinute();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[key]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const items = useWorkItemsDataStore((state) => state.byThread[thread.id] ?? NO_ITEMS);
  const status = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
  const unread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const working = status === "working" || status === "preparing";
  const needsInput =
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest === "user_input" ||
    status === "input";
  const asleep = !working && !unread && !needsInput && !props.active;
  const { nextWake, waiting } = summarizeAgentItems(items);
  const wake =
    nextWake === null
      ? null
      : formatWake(nextWake, new Date(`${nowMinute}:00.000Z`), {
          hour12: resolveHour12(timestampFormat),
        });
  const forYou = waiting === 0 ? null : gt`${{ waiting }} for you`;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const open = () =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: thread.environmentId, threadId: thread.id },
    });
  return (
    <li className="list-none">
      <div
        role="button"
        tabIndex={0}
        data-thread-item={key}
        data-agent-row={props.agent.role}
        aria-current={props.active ? "page" : undefined}
        className={cn(
          "group/sidebar-row relative flex h-7 w-full cursor-pointer items-center gap-2 rounded-md ps-2.5 pe-0 text-left text-sm outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.active
            ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
            : asleep
              ? "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
              : "text-sidebar-foreground hover:bg-sidebar-row-hover",
        )}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            open();
          }
        }}
        onContextMenu={(event: ReactMouseEvent) => {
          event.preventDefault();
          props.onContextMenu(
            threadRef,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
      >
        <span className="min-w-0 grow truncate">{props.agent.title}</span>
        {/* The status is compact and always whole; a long name truncates instead. */}
        <span
          data-agent-status
          className="flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-secondary-label tabular-nums"
        >
          {wake === null ? null : (
            <span aria-label={gt`wakes ${{ wake }}`} className="flex items-center gap-0.5">
              <AlarmClockIcon aria-hidden className="size-3" />
              {wake}
            </span>
          )}
          {forYou === null ? null : <span className="shrink-0">{forYou}</span>}
        </span>
        <QuietRowTrailing
          threadKey={key}
          hidden={false}
          timestamp={null}
          needsInput={needsInput}
          status={null}
          jumpHint={null}
          workingLabel={working ? gt({ context: "thread status" })`Working` : null}
          unread={unread}
          action={null}
        />
      </div>
    </li>
  );
}

/**
 * The standing agents, above Pinned: inner circle first, then area agents. Each row is one line:
 * the name, a dim next wake and how many items wait on William, then the row's status dot.
 */
export function AgentsShelf(props: { onContextMenu: ThreadContextMenuHandler }) {
  const gt = useGT();
  const agents = useAgents();
  const [expanded, setExpanded] = useLocalStorage(EXPANDED_KEY, true, Schema.Boolean);
  const params = useParams({ strict: false }) as {
    environmentId?: string;
    threadId?: string;
  };
  const activeKey =
    params.environmentId && params.threadId
      ? scopedThreadKey({
          environmentId: params.environmentId,
          threadId: params.threadId,
        } as ScopedThreadRef)
      : null;
  useAgentItemsPoll(agents);
  if (agents.length === 0) return null;
  const anyWorking = agents.some((agent) => {
    const status = resolveThreadListRowStatus(agent.thread);
    return status === "working" || status === "preparing";
  });
  return (
    <section data-agents-shelf className="mx-0.5 mb-1.5 flex flex-col gap-px">
      <CollapsibleSectionHeader
        data-testid="sidebar-agents-shelf-toggle"
        expanded={expanded}
        variant="rule"
        onClick={() => setExpanded((value) => !value)}
        accessory={!expanded && anyWorking ? <ThreadWorkingDot /> : undefined}
      >
        {gt({ context: "sidebar section" })`Agents`}
      </CollapsibleSectionHeader>
      {expanded ? (
        <ul role="list" aria-label={gt`Agents`} className="flex flex-col gap-px">
          {agents.map((agent) => (
            <AgentRow
              key={agent.key}
              agent={agent}
              active={agent.key === activeKey}
              onContextMenu={props.onContextMenu}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

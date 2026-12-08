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
import { AlarmClockIcon, AlarmClockOffIcon, FileWarningIcon, MoonIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { type MouseEvent as ReactMouseEvent, useEffect } from "react";

import { resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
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
import { fetchWorkItemsWithWakes, type WorkItem } from "../workItems/workItemsClient";
import { setThreadWorkItems, useWorkItemsDataStore } from "../workItems/workItemsStore";
import { useAgentRolesStore, useAgentSoul } from "./agentRolesStore";
import {
  type AgentRole,
  type AgentRowInput,
  type AgentRowNote,
  agentRowDetail,
  agentRowNote,
  sortAgents,
  waitingOnWilliamCount,
} from "./agentShelf.logic";
import { setAgentWakes, useAgentWakesStore, useShowAgentWakeTimes } from "./agentWakesStore";

const EXPANDED_KEY = "t3-personal:agents-shelf-expanded";
// Wakes are minutes apart and the detail is on hover, so the shelf reads items slowly.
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

/**
 * Polls each agent's open items into the strip's store, so the rows and the strip share them, and
 * its wakes from every scheduler into the shelf's.
 */
function useAgentItemsPoll(agents: ReadonlyArray<Agent>) {
  const refsKey = agents.map((agent) => agent.key).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a poll on the fork-only work items route, which has no push channel
  useEffect(() => {
    if (refsKey === "") return;
    const refs = refsKey.split("\n").flatMap((key) => parseScopedThreadKey(key) ?? []);
    const refresh = () => {
      for (const ref of refs) {
        void fetchWorkItemsWithWakes(ref.environmentId, ref.threadId).then(
          ({ items, nextWake, overdueWake }) => {
            setThreadWorkItems(ref.threadId, items);
            setAgentWakes(ref.threadId, { nextWake, overdueWake });
          },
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

/**
 * The dim note after the name: a moon and the wake for an agent asleep a while, a muted alarm and
 * the missed time for a reported wake that never ran, or (with `showAgentWakeTimes`) the next wake
 * or last run.
 */
function AgentNote({ note }: { note: AgentRowNote }) {
  const gt = useGT();
  const text = note.text;
  const label =
    note.kind === "overdue"
      ? gt`missed its ${{ text }} wake`
      : note.kind === "ran"
        ? text
        : note.kind === "asleep"
          ? gt`asleep until ${{ text }}`
          : gt`wakes ${{ text }}`;
  const Icon =
    note.kind === "overdue"
      ? AlarmClockOffIcon
      : note.kind === "asleep"
        ? MoonIcon
        : note.kind === "wake"
          ? AlarmClockIcon
          : null;
  return (
    <span
      data-agent-note={note.kind}
      aria-label={label}
      className={cn(
        "flex shrink-0 items-center gap-0.5 text-xs whitespace-nowrap tabular-nums",
        note.kind === "overdue" ? "text-warning-foreground/80" : "text-secondary-label",
      )}
    >
      {Icon === null ? null : <Icon aria-hidden className="size-3" />}
      {text}
    </span>
  );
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
  const wakes = useAgentWakesStore((state) => state.byThread[thread.id]);
  const showWakeTimes = useShowAgentWakeTimes((state) => state.showAgentWakeTimes);
  const lastRun = thread.latestRun?.startedAt ?? thread.latestRun?.requestedAt ?? null;
  const rowInput: AgentRowInput = {
    nextWake: wakes?.nextWake ?? null,
    overdueWake: wakes?.overdueWake ?? null,
    lastRunAt: lastRun === null ? null : new Date(lastRun),
    queued: waitingOnWilliamCount(items),
    now: new Date(`${nowMinute}:00.000Z`),
    showWakeTimes,
    format: { hour12: resolveHour12(timestampFormat) },
  };
  const note = agentRowNote(rowInput);
  const soul = useAgentSoul(key);
  // A SOUL.md the server can't serve: the agent runs on a notice instead (the dialog says why).
  const soulFlag =
    soul !== null && soul.status !== null && soul.status !== "ok"
      ? gt`SOUL.md not loaded (${{ status: soul.status }})`
      : null;
  const detail =
    soulFlag === null ? agentRowDetail(rowInput) : [...agentRowDetail(rowInput), soulFlag];
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const open = () =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: thread.environmentId, threadId: thread.id },
    });
  return (
    <li className="list-none">
      <Tooltip>
        <TooltipTrigger
          delay={600}
          render={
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
              {/* The note is compact and always whole; a long name truncates instead. */}
              {note === null ? null : <AgentNote note={note} />}
              {soulFlag === null ? null : (
                <FileWarningIcon
                  data-agent-soul-flag
                  role="img"
                  aria-label={soulFlag}
                  className="size-3 shrink-0 text-warning-foreground/80"
                />
              )}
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
          }
        />
        <TooltipPopup side="right" align="start">
          <div data-agent-detail className="flex flex-col text-left">
            {detail.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </div>
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}

/**
 * The standing agents, above Pinned: inner circle first, then area agents. Each row is one line:
 * the name, a dim note only when it carries news (asleep a while, or a missed wake), then the
 * row's status dot (working, input). The rest is on hover.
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

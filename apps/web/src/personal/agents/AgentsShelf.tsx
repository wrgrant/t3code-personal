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
import {
  AlarmClockIcon,
  AlarmClockOffIcon,
  FileWarningIcon,
  MessageCircleQuestionIcon,
  MoonIcon,
} from "lucide-react";
import * as Schema from "effect/Schema";
import { type MouseEvent as ReactMouseEvent, useEffect, useState } from "react";

import { resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { Button } from "~/components/ui/button";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { toastManager } from "~/components/ui/toast";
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
import { QuietConversationJoin, QuietRowTrailing, ThreadWorkingDot } from "../sidebar/QuietRow";
import { hasRunningWorkers, personalThreadStatus } from "../sidebar/rowStatus";
import { useDecisionCardThreadKeys } from "../workItems/decisionThreadsStore";
import { fetchWorkItemsWithWakes } from "../workItems/workItemsClient";
import { setThreadWorkItems } from "../workItems/workItemsStore";
import { setAgentSoul, useAgentRolesStore, useAgentSoul } from "./agentRolesStore";
import { soulAttachTarget } from "./soulDialog.logic";
import {
  type AgentAttention,
  type AgentRole,
  type AgentRowInput,
  type AgentRowNote,
  agentRowDetail,
  agentRowNote,
  sectionAttention,
  splitAgentSections,
} from "./agentShelf.logic";
import { setAgentWakes, useAgentWakesStore, useShowAgentWakeTimes } from "./agentWakesStore";

const EXPANDED_KEY = "t3-personal:agents-shelf-expanded";
// Area agents run on their own; William opens one now and then, so the section starts collapsed.
const AREA_EXPANDED_KEY = "t3-personal:area-agents-expanded";
// Wakes are minutes apart and the detail is on hover, so the shelf reads items slowly.
const ITEMS_POLL_MS = 30_000;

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

/** The row's and the collapsed header's view of an agent thread: working, asking, or finished unseen. */
function agentAttention(
  thread: EnvironmentThreadShell,
  localLastVisitedAt: string | undefined,
  decisionCardThreads: ReadonlySet<string>,
): AgentAttention {
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const status = personalThreadStatus({ ...thread, lastVisitedAt }, decisionCardThreads);
  return {
    working: status === "working" || status === "preparing",
    needsInput:
      thread.hasPendingUserInput ||
      thread.pendingSubagentRequest === "user_input" ||
      status === "input",
    unread: hasUnseenCompletion({ ...thread, lastVisitedAt }),
  };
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
  return agents;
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
  const decisionCardThreads = useDecisionCardThreadKeys();
  const { working, needsInput, unread } = agentAttention(
    thread,
    localLastVisitedAt,
    decisionCardThreads,
  );
  const workersRunning = working && hasRunningWorkers(resolveThreadListRowStatus(thread), thread);
  const asleep = !working && !unread && !needsInput && !props.active;
  const wakes = useAgentWakesStore((state) => state.byThread[thread.id]);
  const showWakeTimes = useShowAgentWakeTimes((state) => state.showAgentWakeTimes);
  const lastRun = thread.latestRun?.startedAt ?? thread.latestRun?.requestedAt ?? null;
  const rowInput: AgentRowInput = {
    nextWake: wakes?.nextWake ?? null,
    overdueWake: wakes?.overdueWake ?? null,
    lastRunAt: lastRun === null ? null : new Date(lastRun),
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
    <li className={cn("list-none", props.active && QuietConversationJoin.item)}>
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
                  ? QuietConversationJoin.row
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
                workingDelegated={workersRunning}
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
      {props.active ? <QuietConversationJoin /> : null}
    </li>
  );
}

/** What a collapsed header shows for its agents: the input glyph, the unread dot, or the working dot. */
function SectionAttentionMark(props: { agents: ReadonlyArray<Agent> }) {
  const gt = useGT();
  const lastVisited = useUiStateStore((state) => state.threadLastVisitedAtById);
  const decisionCardThreads = useDecisionCardThreadKeys();
  const attention = sectionAttention(
    props.agents.map((agent) =>
      agentAttention(agent.thread, lastVisited[agent.key], decisionCardThreads),
    ),
  );
  if (attention === "input") {
    return (
      <MessageCircleQuestionIcon
        data-agent-section-attention="input"
        role="img"
        aria-label={gt({ context: "thread status: needs user input" })`Input`}
        className="size-3 shrink-0 text-info-foreground"
      />
    );
  }
  if (attention === "unread") {
    return (
      <span
        data-agent-section-attention="unread"
        role="img"
        aria-label={gt`Unread`}
        className="inline-block size-1.5 shrink-0 rounded-full bg-muted-foreground/65"
      />
    );
  }
  if (attention === "working") {
    return (
      <span data-agent-section-attention="working" className="inline-flex">
        <ThreadWorkingDot />
      </span>
    );
  }
  return null;
}

/** One collapsible section of the shelf; hidden when it has no agents. */
function AgentSection(props: {
  label: string;
  agents: ReadonlyArray<Agent>;
  expandedKey: string;
  defaultExpanded: boolean;
  testId: string;
  activeKey: string | null;
  onContextMenu: ThreadContextMenuHandler;
}) {
  const [expanded, setExpanded] = useLocalStorage(
    props.expandedKey,
    props.defaultExpanded,
    Schema.Boolean,
  );
  if (props.agents.length === 0) return null;
  return (
    <section data-agents-shelf={props.testId} className="mx-0.5 mb-1.5 flex flex-col gap-px">
      <CollapsibleSectionHeader
        data-testid={`sidebar-${props.testId}-shelf-toggle`}
        expanded={expanded}
        variant="rule"
        onClick={() => setExpanded((value) => !value)}
        accessory={expanded ? undefined : <SectionAttentionMark agents={props.agents} />}
      >
        {props.label}
      </CollapsibleSectionHeader>
      {expanded ? (
        <ul role="list" aria-label={props.label} className="flex flex-col gap-px">
          {props.agents.map((agent) => (
            <AgentRow
              key={agent.key}
              agent={agent}
              active={agent.key === props.activeKey}
              onContextMenu={props.onContextMenu}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * A committed `agents/<slug>/SOUL.md` that no agent runs on: one line, with Attach when the slug
 * names exactly one agent without a soul. Otherwise the agent's menu sets it.
 */
function UnattachedSoul(props: { slug: string; target: Agent | null }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const { slug, target } = props;
  const sentence = gt`SOUL for ${{ slug }} isn't attached to a thread`;
  const attach = async () => {
    if (target === null) return;
    setBusy(true);
    try {
      await setAgentSoul(scopeThreadRef(target.thread.environmentId, target.thread.id), slug);
    } catch {
      toastManager.add({ type: "error", title: gt`Couldn't attach the SOUL.md` });
    }
    setBusy(false);
  };
  return (
    <li data-unattached-soul={slug} className="list-none">
      <Tooltip>
        <TooltipTrigger
          delay={600}
          render={
            <div
              aria-label={sentence}
              className="flex h-7 items-center gap-2 ps-2.5 pe-1 text-xs text-secondary-label"
            >
              <FileWarningIcon aria-hidden className="size-3 shrink-0 text-warning-foreground/80" />
              <span className="min-w-0 grow truncate">{gt`${{ slug }}: no thread`}</span>
              {target === null ? null : (
                <Button
                  size="micro"
                  variant="ghost"
                  disabled={busy}
                  aria-label={gt`Attach to ${{ title: target.title }}`}
                  onClick={() => void attach()}
                >
                  {gt`Attach`}
                </Button>
              )}
            </div>
          }
        />
        <TooltipPopup side="right" align="start">
          <div className="flex max-w-64 flex-col text-left">
            <span>{sentence}</span>
            <span>
              {target === null
                ? gt`Set it from an agent's menu: Agent instructions (SOUL.md).`
                : gt`Attach maps agents/${{ slug }}/SOUL.md to ${{ title: target.title }}.`}
            </span>
          </div>
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}

function UnattachedSouls(props: { agents: ReadonlyArray<Agent> }) {
  const unmapped = useAgentRolesStore((state) => state.unmappedSouls);
  const souls = useAgentRolesStore((state) => state.souls);
  const rows = Object.entries(unmapped).flatMap(([environmentId, slugs]) => {
    const candidates = props.agents
      .filter((agent) => agent.thread.environmentId === environmentId)
      .map((agent) => ({ ...agent, hasSoul: agent.key in souls }));
    return slugs.map((slug) => ({
      key: `${environmentId}\n${slug}`,
      slug,
      target: soulAttachTarget(slug, candidates),
    }));
  });
  if (rows.length === 0) return null;
  return (
    <ul role="list" data-unattached-souls className="mx-0.5 mb-1.5 flex flex-col gap-px">
      {rows.map((row) => (
        <UnattachedSoul key={row.key} slug={row.slug} target={row.target} />
      ))}
    </ul>
  );
}

/**
 * The standing agents, above Pinned, in two sections: Agents (the inner circle) and Area agents
 * (collapsed until William opens it). Each row is one line: the name, a dim note only when it
 * carries news (asleep a while, or a missed wake), then the row's status dot (working, input). The
 * rest is on hover. A collapsed header shows its agents' most urgent status.
 */
export function AgentsShelf(props: { onContextMenu: ThreadContextMenuHandler }) {
  const gt = useGT();
  const agents = useAgents();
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
  const { inner, area } = splitAgentSections(agents);
  return (
    <>
      <AgentSection
        label={gt({ context: "sidebar section" })`Agents`}
        agents={inner}
        expandedKey={EXPANDED_KEY}
        defaultExpanded
        testId="agents"
        activeKey={activeKey}
        onContextMenu={props.onContextMenu}
      />
      <AgentSection
        label={gt({ context: "sidebar section" })`Area agents`}
        agents={area}
        expandedKey={AREA_EXPANDED_KEY}
        defaultExpanded={false}
        testId="area-agents"
        activeKey={activeKey}
        onContextMenu={props.onContextMenu}
      />
      <UnattachedSouls agents={agents} />
    </>
  );
}

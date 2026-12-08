import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  LinkIcon,
  ListTodoIcon,
  MessageSquareIcon,
  XIcon,
} from "lucide-react";
import { type ReactElement, useEffect } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { WorkItemDecisionCard } from "./WorkItemDecisionCard";
import { useAgentRole } from "../agents/agentRolesStore";
import {
  fetchWorkItems,
  setWorkItemStatus,
  type WorkItem,
  type WorkItemStatus,
} from "./workItemsClient";
import {
  removeThreadWorkItem,
  setThreadWorkItems,
  toggleWorkItemsStrip,
  useWorkItemsDataStore,
  useWorkItemsStripStore,
} from "./workItemsStore";

// Agents change items mid-turn; a small poll keeps the strip current without a server push.
const POLL_MS = 4_000;
const NO_ITEMS: ReadonlyArray<WorkItem> = [];

const BADGE_VARIANT: Record<WorkItemStatus, "secondary" | "warning" | "error" | "success"> = {
  "worker on it": "secondary",
  "waiting on William": "warning",
  blocked: "error",
  done: "success",
  dropped: "secondary",
};

const refresh = (environmentId: EnvironmentId, threadId: string) =>
  fetchWorkItems(environmentId, threadId).then(
    (items) => setThreadWorkItems(threadId, items),
    // A server without the fork's route, or offline: keep what was shown.
    () => undefined,
  );

function useThreadWorkItems(threadRef: ScopedThreadRef | null) {
  // Polls once the thread's environment is connected.
  const httpBaseUrl = useEnvironmentHttpBaseUrl(threadRef?.environmentId ?? null);
  const environmentId = httpBaseUrl === null ? null : (threadRef?.environmentId ?? null);
  const threadId = threadRef?.threadId ?? null;
  const items = useWorkItemsDataStore((state) =>
    threadId === null ? NO_ITEMS : (state.byThread[threadId] ?? NO_ITEMS),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a poll timer on the fork-only work items route, which has no push channel, held while the thread is shown
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    void refresh(environmentId, threadId);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(environmentId, threadId);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [environmentId, threadId]);

  const close = async (itemId: string, status: WorkItemStatus) => {
    if (environmentId === null || threadId === null) return;
    removeThreadWorkItem(threadId, itemId);
    // A refusal shows again on the next refresh.
    await setWorkItemStatus(environmentId, { threadId, itemId, status }).catch(() => undefined);
    await refresh(environmentId, threadId);
  };

  return { items, close };
}

function IconLink({ label, render }: { label: string; render: ReactElement }) {
  return <SharedTooltipTrigger label={label} render={render} />;
}

function ItemRow({
  item,
  environmentId,
  onClose,
}: {
  item: WorkItem;
  environmentId: ScopedThreadRef["environmentId"];
  onClose: (status: "done" | "dropped") => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const statusLabel: Record<WorkItemStatus, string> = {
    "worker on it": gt`worker on it`,
    "waiting on William": gt`waiting on you`,
    blocked: gt`blocked`,
    done: gt`done`,
    dropped: gt`dropped`,
  };
  const workerThreadId = item.links.workerThreadId;
  const linkClass = "rounded p-1 hover:text-foreground";
  return (
    <li className="group/work-item flex min-h-7 items-center gap-2 rounded-md px-2 hover:bg-accent/50">
      <span className="w-6 shrink-0 font-mono text-muted-foreground">{item.ref}</span>
      <Badge size="sm" variant={BADGE_VARIANT[item.status]}>
        {statusLabel[item.status]}
      </Badge>
      <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
      <span className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
        {item.links.prUrl ? (
          <IconLink
            label={item.links.prUrl}
            render={
              <a
                href={item.links.prUrl}
                target="_blank"
                rel="noreferrer"
                aria-label={gt`Open pull request`}
                className={linkClass}
              >
                <PullRequestGlyph.pullRequest className="size-3.5" />
              </a>
            }
          />
        ) : null}
        {workerThreadId ? (
          <IconLink
            label={gt`Open worker thread`}
            render={
              <button
                type="button"
                aria-label={gt`Open worker thread`}
                className={linkClass}
                onClick={() =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: { environmentId, threadId: workerThreadId },
                  })
                }
              >
                <MessageSquareIcon className="size-3.5" />
              </button>
            }
          />
        ) : null}
        {(item.links.urls ?? []).map((url) => (
          <IconLink
            key={url}
            label={url}
            render={
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                aria-label={gt`Open link`}
                className={linkClass}
              >
                <LinkIcon className="size-3.5" />
              </a>
            }
          />
        ))}
        <span className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/work-item:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Mark ${{ ref: item.ref }} done`}
            onClick={() => onClose("done")}
          >
            <CheckIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Drop ${{ ref: item.ref }}`}
            onClick={() => onClose("dropped")}
          >
            <XIcon />
          </Button>
        </span>
      </span>
    </li>
  );
}

/**
 * The thread's open work items, just above the composer: one line until clicked, hidden when the
 * thread has none. Its open decision card, if any, follows.
 */
export function WorkItemsStrip({
  threadRef,
  cwd,
}: {
  threadRef: ScopedThreadRef | null;
  cwd?: string | undefined;
}) {
  return (
    <>
      <ItemsStrip threadRef={threadRef} />
      {threadRef === null ? null : <WorkItemDecisionCard threadRef={threadRef} cwd={cwd} />}
    </>
  );
}

function ItemsStrip({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const { items, close } = useThreadWorkItems(threadRef);
  const threadKey = threadRef === null ? null : scopedThreadKey(threadRef);
  // An agent's strip starts open (its check-in view); the stored key flips the default either way.
  const isAgent = useAgentRole(threadKey) !== null;
  const toggled = useWorkItemsStripStore((state) =>
    threadKey === null ? false : threadKey in state.expanded,
  );
  const expanded = isAgent !== toggled;
  if (threadRef === null || threadKey === null || items.length === 0) return null;
  const waiting = items.filter((item) => item.status === "waiting on William").length;
  const summary =
    waiting === 0
      ? gt`${{ open: items.length }} open`
      : gt`${{ open: items.length }} open · ${{ waiting }} waiting on you`;
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <section data-testid="work-items-strip" className="mb-2 rounded-md bg-background text-xs">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => toggleWorkItemsStrip(threadKey)}
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-muted-foreground hover:bg-accent/50 hover:text-foreground"
      >
        <ListTodoIcon className="size-3.5" />
        <span>{summary}</span>
        <Chevron className="ms-auto size-3.5" />
      </button>
      {expanded ? (
        <ul className="mt-1 flex max-h-56 flex-col overflow-auto rounded-lg border border-border bg-background py-1">
          {items.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              environmentId={threadRef.environmentId}
              onClose={(status) => void close(item.id, status)}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

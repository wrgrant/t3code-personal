// oxlint-disable effecttsgo/global-date -- plain functions over the store, like rules.ts.
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import type { WorkItemWakeReason } from "./schemas.ts";

import { isOpenStatus, type WorkItem, type WorkItemStore } from "./WorkItemStore.ts";

/**
 * Work items that follow what happens outside them: a run of the linked worker thread ends, or
 * the linked pull request merges or fails its checks. Each event notes the item and wakes its
 * owner once; one that changes nothing (seen before, closed item, already blocked) stays quiet.
 */

export type ItemEvent =
  | "worker_finished"
  | "worker_failed"
  | "worker_interrupted"
  | "pr_merged"
  | "pr_checks_failed"
  | "decision_expired";

export const EVENT_LABEL: Record<ItemEvent, string> = {
  worker_finished: "Worker finished",
  worker_failed: "Worker failed",
  worker_interrupted: "Worker interrupted",
  pr_merged: "PR merged",
  pr_checks_failed: "PR checks failed",
  decision_expired: "Decision expired",
};

/** What the owner does next, after the one line naming the item and the event. */
export const EVENT_HINT: Record<ItemEvent, string> = {
  worker_finished: "Verify the work, then close or update the item.",
  worker_failed: "Check the worker thread, then update the item.",
  worker_interrupted: "Check the worker thread, then update the item.",
  pr_merged: "Close the item if nothing else remains.",
  pr_checks_failed: "The item is now blocked.",
  decision_expired:
    "Its card withdrew itself unanswered. Re-ask with t3_request_decision, or decide without William's answer.",
};

// The contract's wake reasons have no event kind, and contracts stay upstream's. An event rides as
// an assignment from `event:<kind>`, which no thread id or requester name starts with.
const EVENT_SOURCE = "event:";

export const eventReason = (event: ItemEvent): WorkItemWakeReason => ({
  kind: "assigned",
  from: `${EVENT_SOURCE}${event}`,
});

export const itemEventOf = (reason: WorkItemWakeReason): ItemEvent | undefined => {
  if (reason.kind !== "assigned" || !reason.from.startsWith(EVENT_SOURCE)) return undefined;
  const event = reason.from.slice(EVENT_SOURCE.length);
  return event in EVENT_LABEL ? (event as ItemEvent) : undefined;
};

/** `14:02` in the server's local time. */
export const clockTime = (now: number): string => {
  const date = new Date(now);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

const withNoteLine = (note: string | null, line: string) =>
  note === null || note.trim() === "" ? line : `${note}\n${line}`;

const wakeOwner = (
  store: WorkItemStore,
  item: WorkItem,
  event: ItemEvent,
  occurrence: string,
  now: number,
) =>
  store.enqueueWake(
    {
      key: `${item.id}:event:${event}:${occurrence}`,
      threadId: item.ownerThreadId,
      itemId: item.id,
      reason: JSON.stringify(eventReason(event)),
    },
    now,
  );

export type WorkerOutcome = "finished" | "failed" | "interrupted";

/**
 * A run of `workerThreadId` ended. Each item in `worker on it` that links that thread as its
 * worker gets a note, and its owner wakes to verify. Returns the items it changed.
 */
export const workerRunEnded = (
  store: WorkItemStore,
  input: {
    readonly workerThreadId: string;
    readonly runId: string;
    readonly outcome: WorkerOutcome;
  },
  now: number,
): WorkItem[] =>
  store.transaction(() => {
    const changed: WorkItem[] = [];
    for (const item of store.listAll()) {
      if (item.links.workerThreadId !== input.workerThreadId) continue;
      if (item.status !== "worker on it") continue;
      // A thread that works its own item would wake itself after every turn.
      if (item.ownerThreadId === input.workerThreadId) continue;
      if (store.signal(item.id, "worker-run") === input.runId) continue;
      store.setSignal(item.id, "worker-run", input.runId);
      const event: ItemEvent = `worker_${input.outcome}`;
      const label = `${EVENT_LABEL[event].toLowerCase()} ${clockTime(now)}`;
      const updated = store.update(item.id, { note: withNoteLine(item.note, label) }, now) ?? item;
      wakeOwner(store, updated, event, input.runId, now);
      changed.push(updated);
    }
    return changed;
  });

export interface PullRequestState {
  readonly url: string;
  readonly repository: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly checksState: "passing" | "failing" | "pending" | null;
}

// `owner/repo/pull/12` on GitHub, `group/repo/-/merge_requests/12` on GitLab.
const PULL_PATH = /([^/\s]+\/[^/\s]+)(?:\/-)?\/(?:pull|merge_requests)\/(\d+)/iu;

const pullKey = (url: string): string | undefined => {
  const match = PULL_PATH.exec(url);
  return match === null ? undefined : `${match[1]!.toLowerCase()}#${match[2]}`;
};

/** Whether an item's `prUrl` names this pull request. */
export const linksPullRequest = (prUrl: string | undefined, pr: PullRequestState): boolean => {
  if (prUrl === undefined || prUrl.trim() === "") return false;
  const key = pullKey(prUrl);
  if (key === undefined) return false;
  return key === pullKey(pr.url) || key === `${pr.repository.toLowerCase()}#${pr.number}`;
};

/**
 * T3 synced a pull request's state. An open item linking it wakes its owner when it merges, and
 * turns `blocked` (and wakes the owner) when its checks start failing.
 */
export const pullRequestUpdated = (
  store: WorkItemStore,
  pr: PullRequestState,
  now: number,
): WorkItem[] =>
  store.transaction(() => {
    const changed: WorkItem[] = [];
    for (const item of store.listAll()) {
      if (!isOpenStatus(item.status) || !linksPullRequest(item.links.prUrl, pr)) continue;
      const lastState = store.signal(item.id, "pr-state");
      const lastChecks = store.signal(item.id, "pr-checks");
      store.setSignal(item.id, "pr-state", pr.state);
      store.setSignal(item.id, "pr-checks", pr.checksState ?? "none");
      const time = clockTime(now);
      if (pr.state === "merged") {
        if (lastState === "merged") continue;
        const updated =
          store.update(item.id, { note: withNoteLine(item.note, `PR merged ${time}`) }, now) ??
          item;
        wakeOwner(store, updated, "pr_merged", "merged", now);
        changed.push(updated);
        continue;
      }
      if (pr.checksState !== "failing" || lastChecks === "failing") continue;
      if (item.status === "blocked") continue;
      const updated =
        store.update(
          item.id,
          { status: "blocked", note: withNoteLine(item.note, `PR checks failed ${time}`) },
          now,
        ) ?? item;
      wakeOwner(store, updated, "pr_checks_failed", String(updated.revision), now);
      changed.push(updated);
    }
    return changed;
  });

export type ItemSignal =
  | {
      readonly kind: "worker";
      readonly workerThreadId: string;
      readonly runId: string;
      readonly outcome: WorkerOutcome;
    }
  | { readonly kind: "pull_request"; readonly pr: PullRequestState };

const RUN_OUTCOME: Partial<Record<string, WorkerOutcome>> = {
  completed: "finished",
  failed: "failed",
  interrupted: "interrupted",
};

/**
 * The T3 events items follow: a run that started and then ended, and a pull request link whose
 * state T3 synced (its own watch or projection sync; nothing here polls the host).
 */
export const itemSignalOf = (event: OrchestrationV2DomainEvent): ItemSignal | undefined => {
  if (event.type === "run.updated") {
    const outcome = RUN_OUTCOME[event.payload.status];
    if (outcome === undefined || event.payload.startedAt === null) return undefined;
    return {
      kind: "worker",
      workerThreadId: event.payload.threadId,
      runId: event.payload.id,
      outcome,
    };
  }
  if (event.type === "thread.pull-request-link-updated") {
    const { snapshot } = event.payload;
    if (snapshot === null) return undefined;
    return {
      kind: "pull_request",
      pr: {
        url: event.payload.url,
        repository: event.payload.repository,
        number: event.payload.number,
        state: snapshot.state,
        checksState: snapshot.checksState ?? null,
      },
    };
  }
  return undefined;
};

/** Applies one signal to the items it touches. */
export const applyItemSignal = (store: WorkItemStore, signal: ItemSignal, now: number) =>
  signal.kind === "worker"
    ? workerRunEnded(store, signal, now)
    : pullRequestUpdated(store, signal.pr, now);

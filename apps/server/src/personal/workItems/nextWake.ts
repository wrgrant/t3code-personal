// oxlint-disable effecttsgo/global-date -- plain functions shared with the shelf route and the CLI.
/**
 * A thread's true next wake: the earliest of its open items' `wakeAt`, the T3 scheduled tasks bound
 * to it, and the wakes outside schedulers report with `bin/t3-items next-wake`. Plain functions,
 * so the shelf's route and the tests share them.
 */

import type { ReportedWake, WorkItem } from "./WorkItemStore.ts";
import { isOpenStatus } from "./WorkItemStore.ts";

/** A wake whose time passed this long ago is no longer news: its scheduler stopped reporting. */
export const STALE_WAKE_MS = 24 * 60 * 60 * 1000;

export const ITEM_SOURCE = "work item";
export const SCHEDULED_TASK_SOURCE = "scheduled task";

export interface WakeCandidate {
  /** Epoch ms. */
  readonly at: number;
  /** `work item`, `scheduled task`, or the reporting scheduler's name, such as `ea-jobs`. */
  readonly source: string;
  readonly label: string | null;
}

/** The scheduled-task fields the shelf reads; upstream's `ScheduledTask` has them. */
export interface ScheduledTaskLike {
  readonly title: string;
  readonly enabled: boolean;
  readonly threadId: string | null;
  readonly nextRunAt: string | null;
}

export const itemWakes = (items: ReadonlyArray<WorkItem>): WakeCandidate[] =>
  items.flatMap((item) =>
    isOpenStatus(item.status) && item.wakeAt !== null
      ? [{ at: item.wakeAt, source: ITEM_SOURCE, label: `${item.ref} ${item.title}` }]
      : [],
  );

/** Enabled tasks that run in this thread (`continue` or `fresh_session`), at their next run. */
export const scheduledTaskWakes = (
  threadId: string,
  tasks: ReadonlyArray<ScheduledTaskLike>,
): WakeCandidate[] =>
  tasks.flatMap((task) => {
    if (!task.enabled || task.threadId !== threadId || task.nextRunAt === null) return [];
    const at = Date.parse(task.nextRunAt);
    return Number.isNaN(at) ? [] : [{ at, source: SCHEDULED_TASK_SOURCE, label: task.title }];
  });

export const reportedWakes = (wakes: ReadonlyArray<ReportedWake>): WakeCandidate[] =>
  wakes.map((wake) => ({ at: wake.at, source: wake.source, label: wake.label }));

/** The earliest wake still to come, or null when no source knows of one. */
export const pickNextWake = (
  candidates: ReadonlyArray<WakeCandidate>,
  now: number,
): WakeCandidate | null => {
  let next: WakeCandidate | null = null;
  for (const candidate of candidates) {
    if (candidate.at >= now && (next === null || candidate.at < next.at)) next = candidate;
  }
  return next;
};

/**
 * The latest reported wake whose time has passed, unless over `STALE_WAKE_MS` ago: a scheduler
 * that said it would wake the thread and has not reported since. The shelf marks it once it is
 * well overdue and the thread has not run since.
 */
export const pickOverdueWake = (
  reported: ReadonlyArray<WakeCandidate>,
  now: number,
): WakeCandidate | null => {
  let overdue: WakeCandidate | null = null;
  for (const candidate of reported) {
    if (candidate.at >= now || candidate.at < now - STALE_WAKE_MS) continue;
    if (overdue === null || candidate.at > overdue.at) overdue = candidate;
  }
  return overdue;
};

export const presentNextWake = (wake: WakeCandidate | null) =>
  wake === null
    ? null
    : {
        at: new Date(wake.at).toISOString(),
        source: wake.source,
        ...(wake.label === null ? {} : { label: wake.label }),
      };

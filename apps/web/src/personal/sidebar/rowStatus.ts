import {
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";

/**
 * The fork's corrections to a row's status: a thread parked at idle while its delegated workers
 * run shows working (upstream says "waiting", which the quiet sidebar draws as nothing), and an
 * open decision card shows as pending input (the server keeps cards out of the shell).
 */
interface RowThread {
  readonly remoteWorking?: boolean | undefined;
  readonly pendingBackgroundTasks?: ReadonlyArray<{ readonly kind: string }> | undefined;
}

/** The thread is not running itself but waits on workers it delegated, which are. */
export const waitsOnWorkers = (status: ThreadListStatus, thread: RowThread) =>
  status === "waiting" &&
  (thread.pendingBackgroundTasks ?? []).some((task) => task.kind === "subagent");

/** Workers under the thread are running: the Working dot reads "Subagents working". */
export const hasRunningWorkers = (status: ThreadListStatus, thread: RowThread) =>
  thread.remoteWorking === true || waitsOnWorkers(status, thread);

/** The row's status with its open decision card and running workers counted. */
export function personalRowStatus(
  status: ThreadListStatus,
  thread: RowThread,
  hasDecisionCard: boolean,
): ThreadListStatus {
  // A card is a question for William, like upstream's pending input; an approval still ranks first.
  if (hasDecisionCard && status !== "approval") return "input";
  return waitsOnWorkers(status, thread) ? "working" : status;
}

/** A thread's row status, fork corrections included; `cardThreads` holds scoped thread keys. */
export const personalThreadStatus = (
  thread: ThreadListRowStatusInput &
    RowThread & { readonly environmentId: string; readonly id: string },
  cardThreads: ReadonlySet<string>,
) =>
  personalRowStatus(
    resolveThreadListRowStatus(thread),
    thread,
    cardThreads.has(`${thread.environmentId}:${thread.id}`),
  );

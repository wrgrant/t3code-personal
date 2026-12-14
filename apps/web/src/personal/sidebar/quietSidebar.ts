import "./quietSidebar.css";

/**
 * The fork always draws the quiet sidebar. Upstream sidebar files read this one switch, so a merge
 * conflict there is a one-line `quietSidebar &&` guard, never a moved block.
 */
export const QUIET_SIDEBAR: boolean = true;

/** The quiet sidebar draws a done thread's status in the secondary label color, not green. */
export function quietRunStatus<T extends { readonly icon: string; readonly className: string }>(
  status: T | null,
): T | null {
  return QUIET_SIDEBAR && status?.icon === "done"
    ? { ...status, className: "text-secondary-label" }
    : status;
}

interface InputThread {
  readonly hasPendingUserInput?: boolean | undefined;
  readonly pendingSubagentRequest?: string | null | undefined;
}

/**
 * A row's resolved status with its top badge drawn quietly, and whether the row waits on William:
 * a pending question, a subagent's question, or an input status.
 */
export function quietRowStatus<
  R extends {
    readonly status: string;
    readonly topStatus: { readonly icon: string; readonly className: string } | null;
  },
>(resolved: R, thread: InputThread): R & { readonly needsInput: boolean } {
  return {
    ...resolved,
    topStatus: quietRunStatus(resolved.topStatus),
    needsInput:
      thread.hasPendingUserInput === true ||
      thread.pendingSubagentRequest === "user_input" ||
      resolved.status === "input",
  };
}

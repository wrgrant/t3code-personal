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

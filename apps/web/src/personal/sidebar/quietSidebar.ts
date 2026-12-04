import "./quietSidebar.css";

/**
 * The fork always draws the quiet sidebar. Upstream sidebar files read this one switch, so a merge
 * conflict there is a one-line `quietSidebar &&` guard, never a moved block.
 */
export const QUIET_SIDEBAR: boolean = true;

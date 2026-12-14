// IPC channels for the call controls outside the window (README: callAnywhere). Kept here, not in
// @t3tools/shared, because the sandboxed preloads that send on them can only bundle local files.

/** Renderer to main: the call's snapshot (`CallAnywhereSnapshot`). */
export const CALL_ANYWHERE_STATE_CHANNEL = "personal:call-anywhere-state";
/** Main to renderer: an action a desktop control asked for. */
export const CALL_ANYWHERE_ACTION_CHANNEL = "personal:call-anywhere-action";
/** Main to pill: what the pill shows. */
export const CALL_PILL_STATE_CHANNEL = "personal:call-pill-state";
/** Pill to main: a click on the pill. */
export const CALL_PILL_ACTION_CHANNEL = "personal:call-pill-action";

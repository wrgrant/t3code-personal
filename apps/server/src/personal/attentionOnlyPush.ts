import type { RelayAgentActivityState } from "@t3tools/contracts/relay";

/**
 * The relay pushes a notification on every move into `completed`. Publishing the clear state
 * instead ends the phone's card silently, so only threads that need the owner alert them.
 */
export const attentionOnlyRelayState = (
  state: RelayAgentActivityState | null,
): RelayAgentActivityState | null => (state?.phase === "completed" ? null : state);

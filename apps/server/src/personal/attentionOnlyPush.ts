import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";

/**
 * On in the fork. Upstream's relay tests turn it off, so they keep covering the completion
 * pushes (holds, retries, tombstones) that the gate below clears.
 */
export class AttentionOnlyPush extends Context.Reference<boolean>("t3/personal/AttentionOnlyPush", {
  defaultValue: () => true,
}) {}

/**
 * The relay pushes a notification on every move into `completed`. Publishing the clear state
 * instead ends the phone's card silently, so only threads that need the owner alert them.
 */
export const attentionOnlyRelayState = (
  state: RelayAgentActivityState | null,
  on = true,
): RelayAgentActivityState | null => (on && state?.phase === "completed" ? null : state);

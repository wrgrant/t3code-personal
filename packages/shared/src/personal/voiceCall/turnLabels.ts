/**
 * The voice turn lab's label shapes, shared by the call bar, the server lab and the replay harness.
 * In "Label my turns" mode each tap (or Space) is `reply-now` and every untapped pause in that call
 * is `keep-listening`; calls without taps fall back to `BehaviourLabel`, read from what he did.
 */

/** Where the client posts a tap; the body is a `TurnTap`. */
export const VOICE_TURN_TAP_ROUTE = "/api/personal/voice/lab/tap";

/** One tap: William wants a reply now. */
export interface TurnTap {
  readonly callId: string;
  /** When he tapped, epoch ms on the client's clock. */
  readonly at: number;
  readonly source: "tap" | "space";
  /**
   * The client's ids for the utterances (pause pieces and turn ends) it sent since the last tap,
   * oldest first; optional, since the server also counts the pieces it heard between taps.
   */
  readonly utteranceIds?: ReadonlyArray<string>;
}

/** Reads a posted tap, or null when it isn't one. */
export function readTurnTap(raw: unknown): TurnTap | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.callId !== "string" || value.callId === "") return null;
  if (typeof value.at !== "number" || !Number.isFinite(value.at)) return null;
  const source = value.source === "space" ? "space" : "tap";
  const ids = Array.isArray(value.utteranceIds)
    ? value.utteranceIds.filter((id): id is string => typeof id === "string")
    : undefined;
  return {
    callId: value.callId,
    at: value.at,
    source,
    ...(ids === undefined ? {} : { utteranceIds: ids }),
  };
}

/** Ground truth from taps: the primary labels. */
export type TapLabel = "reply-now" | "keep-listening";

/**
 * The fallback, from what he did after a pause of 300 ms or more: spoke again within N s with no
 * reply (keep-going); turn sent, quiet until the reply (true-end); turn sent, talked over the reply
 * (cut-in); turn sent, went on before any reply (wrong-end); none of these (unclear, not scored).
 */
export type BehaviourLabel = "keep-going" | "true-end" | "cut-in" | "wrong-end" | "unclear";

/** Whether a pause with this label should have ended his turn (null: not scored). */
export function wantsReply(label: TapLabel | BehaviourLabel): boolean | null {
  switch (label) {
    case "reply-now":
    case "true-end":
    case "cut-in":
      return true;
    case "keep-listening":
    case "keep-going":
    case "wrong-end":
      return false;
    case "unclear":
      return null;
  }
}

/** The shortest silence that counts as a pause, as the live loop judges (`DYNAMIC_PAUSE_MS`). */
export const LAB_MIN_PAUSE_MS = 300;
/** He "kept going" when he spoke again within this long; the labeller and harness take their own. */
export const DEFAULT_KEEP_GOING_MS = 6_000;

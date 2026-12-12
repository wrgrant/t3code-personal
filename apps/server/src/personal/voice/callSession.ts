import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";

import type { VoiceEngineEvent } from "./engine.ts";
import {
  initialRelayState,
  interpretUtterance,
  relayEvent,
  type RelayState,
  type VoiceAction,
} from "./relay.ts";

/**
 * One call's decisions, as a reducer: engine events, thread events and clock ticks go in; what to
 * send to the thread, what to say, and when to hang up come out. The broker does the I/O. Time is
 * an input, so the idle guard and the delegation wait are tested without timers.
 */

/** A call with no speech either way and an idle agent for this long hangs up (cost guard). */
export const IDLE_HANGUP_MS = 3 * 60_000;
/** The hard ceiling on one call. */
export const MAX_CALL_MS = 30 * 60_000;
/** How long a delegation waits for the transcript words that precede it. */
export const DELEGATION_WAIT_MS = 900;
/** Speech this long before a delegation isn't part of its request. */
const STALE_SPEECH_MS = 20_000;
/**
 * Codex sometimes sends no final transcript for a short utterance ("Stop"). With an engine that
 * finalizes utterances itself, words left unsent this long after the last one are the utterance.
 */
export const UNFINISHED_SPEECH_MS = 2_000;
/** While the agent works with nothing said, the call says it's still working this often. */
export const PROGRESS_EVERY_MS = 90_000;

export type TranscriptSpeaker = "you" | "voice" | "call";

export interface TranscriptLine {
  readonly at: number;
  readonly speaker: TranscriptSpeaker;
  readonly text: string;
}

export type CallOutput =
  | { readonly type: "act"; readonly action: VoiceAction; readonly delegationId: string }
  | { readonly type: "say"; readonly text: string; readonly delegationId: string | null }
  | { readonly type: "instruct"; readonly text: string }
  | { readonly type: "hangup"; readonly reason: "idle" | "max-duration" | "engine-closed" };

interface Fragment {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}

export interface CallState {
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly lastSpokenAt: number;
  readonly working: boolean;
  readonly relay: RelayState;
  readonly fragments: ReadonlyArray<Fragment>;
  readonly waiting: {
    readonly id: string;
    readonly offsetMs: number;
    readonly since: number;
  } | null;
  readonly lastDelegationId: string | null;
  readonly seenEventIds: ReadonlySet<string>;
  readonly transcript: ReadonlyArray<TranscriptLine>;
  readonly ended: boolean;
  readonly billedSeconds: number;
  /** Whether the engine sends each finished utterance as a delegation with its text. */
  readonly finalTranscripts: boolean;
  /** Heard words not yet part of a delegation, and when the last arrived. */
  readonly unsent: string;
  readonly lastHeardAt: number;
  /** The words last sent from `unsent`, so a final transcript arriving late isn't sent twice. */
  readonly lastUnsentSent: string;
}

export function initialCallState(
  now: number,
  relay: RelayState = initialRelayState,
  finalTranscripts = false,
): CallState {
  return {
    finalTranscripts,
    unsent: "",
    lastHeardAt: now,
    lastUnsentSent: "",
    startedAt: now,
    lastActivityAt: now,
    lastSpokenAt: now,
    working: relay.activeRunId !== null,
    relay,
    fragments: [],
    waiting: null,
    lastDelegationId: null,
    seenEventIds: new Set(),
    transcript: [],
    ended: false,
    billedSeconds: 0,
  };
}

export interface CallStep {
  readonly state: CallState;
  readonly outputs: ReadonlyArray<CallOutput>;
}

const line = (
  state: CallState,
  at: number,
  speaker: TranscriptSpeaker,
  text: string,
): CallState => {
  const last = state.transcript.at(-1);
  // Streamed transcript deltas join the line they continue.
  if (speaker !== "call" && last?.speaker === speaker && at - last.at < 4_000)
    return {
      ...state,
      transcript: [...state.transcript.slice(0, -1), { ...last, text: `${last.text}${text}` }],
    };
  return { ...state, transcript: [...state.transcript, { at, speaker, text: text.trimStart() }] };
};

const normalized = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Hands the transcript before the waiting delegation to the relay as one utterance. */
function finishDelegation(state: CallState, now: number): CallStep {
  const waiting = state.waiting;
  if (waiting === null) return { state, outputs: [] };
  // Speech long before the delegation was small talk the voice already handled.
  const words = state.fragments
    .filter((fragment) => fragment.endMs >= waiting.offsetMs - STALE_SPEECH_MS)
    .map((fragment) => fragment.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  const next: CallState = { ...state, waiting: null, fragments: [], lastActivityAt: now };
  if (words === "")
    return {
      state: next,
      outputs: [{ type: "say", text: "Sorry, I didn't catch that.", delegationId: waiting.id }],
    };
  const action = interpretUtterance(state.relay, words);
  return {
    state: line(next, now, "call", describeAction(action)),
    outputs: [{ type: "act", action, delegationId: waiting.id }],
  };
}

function describeAction(action: VoiceAction): string {
  switch (action.type) {
    case "message":
      return `Sent to the thread: ${action.text}`;
    case "interrupt":
      return "Interrupted the agent";
    case "respond":
      return action.decision === undefined
        ? action.spoken
        : `${action.spoken} (${action.decision})`;
    case "clarify":
      return "Asked again";
    case "ignore":
      return "Not sent: small talk";
  }
}

export function onEngineEvent(
  state: CallState,
  event: VoiceEngineEvent,
  eventId: string | undefined,
  now: number,
): CallStep {
  if (state.ended) return { state, outputs: [] };
  // GPT-Live's attach replays the last 3 s with the same event ids.
  if (eventId !== undefined) {
    if (state.seenEventIds.has(eventId)) return { state, outputs: [] };
    state = { ...state, seenEventIds: new Set([...state.seenEventIds, eventId]) };
  }
  switch (event.type) {
    case "input-transcript": {
      const fragment = { text: event.delta, startMs: event.startMs, endMs: event.endMs };
      const next = line(
        {
          ...state,
          fragments: [...state.fragments, fragment],
          lastActivityAt: now,
          unsent: `${state.unsent}${event.delta}`,
          lastHeardAt: now,
          lastUnsentSent: "",
        },
        now,
        "you",
        event.delta,
      );
      // The words that reach the delegation's offset complete its request.
      if (next.waiting !== null && event.endMs >= next.waiting.offsetMs)
        return finishDelegation(next, now);
      return { state: next, outputs: [] };
    }
    case "output-transcript":
      return {
        state: line(
          { ...state, lastActivityAt: now, lastSpokenAt: now },
          now,
          "voice",
          event.delta,
        ),
        outputs: [],
      };
    case "delegation": {
      const withId = { ...state, lastDelegationId: event.id, lastActivityAt: now, unsent: "" };
      if (event.text !== undefined) {
        if (normalized(event.text) === state.lastUnsentSent)
          return { state: { ...withId, lastUnsentSent: "" }, outputs: [] };
        const action = interpretUtterance(state.relay, event.text);
        return {
          state: line(withId, now, "call", describeAction(action)),
          outputs: [{ type: "act", action, delegationId: event.id }],
        };
      }
      const waiting = { id: event.id, offsetMs: event.offsetMs, since: now };
      const covered = state.fragments.some((fragment) => fragment.endMs >= event.offsetMs);
      const next = { ...withId, waiting };
      return covered ? finishDelegation(next, now) : { state: next, outputs: [] };
    }
    case "usage":
      return { state: { ...state, billedSeconds: event.seconds }, outputs: [] };
    case "closed":
      return {
        state: line({ ...state, ended: true }, now, "call", `Call ended (${event.reason})`),
        outputs: [{ type: "hangup", reason: "engine-closed" }],
      };
    case "error":
      return { state: line(state, now, "call", `Voice error: ${event.message}`), outputs: [] };
  }
}

export function onThreadEvent(
  state: CallState,
  event: OrchestrationV2DomainEvent,
  now: number,
): CallStep {
  if (state.ended) return { state, outputs: [] };
  const step = relayEvent(state.relay, event);
  let next: CallState = { ...state, relay: step.state };
  if (step.working !== undefined) next = { ...next, working: step.working, lastActivityAt: now };
  const outputs: CallOutput[] = [];
  if (step.speak !== null) {
    next = line(
      { ...next, lastActivityAt: now, lastSpokenAt: now },
      now,
      "call",
      `Update: ${step.speak}`,
    );
    outputs.push({ type: "say", text: step.speak, delegationId: next.lastDelegationId });
    // A new request: the next answer is about it, and it needs a clear yes or no.
    if (step.state.pending !== null && step.state.pending !== state.relay.pending)
      outputs.push({
        type: "instruct",
        text:
          "The agent is waiting on the request you just read out. Delegate the user's next answer " +
          "to it to the client. An approval needs a clear yes or no.",
      });
  }
  return { state: next, outputs };
}

/** The clock: finishes a delegation whose words never arrived, says progress, guards cost. */
export function onTick(state: CallState, now: number): CallStep {
  if (state.ended) return { state, outputs: [] };
  if (now - state.startedAt >= MAX_CALL_MS)
    return {
      state: { ...state, ended: true },
      outputs: [{ type: "hangup", reason: "max-duration" }],
    };
  if (state.waiting !== null && now - state.waiting.since >= DELEGATION_WAIT_MS)
    return finishDelegation(state, now);
  if (
    state.finalTranscripts &&
    state.unsent.trim() !== "" &&
    now - state.lastHeardAt >= UNFINISHED_SPEECH_MS
  ) {
    const text = state.unsent.replace(/\s+/g, " ").trim();
    const step = onEngineEvent(
      { ...state, unsent: "" },
      { type: "delegation", id: `heard-${state.lastHeardAt}`, offsetMs: 0, text },
      undefined,
      now,
    );
    return { ...step, state: { ...step.state, lastUnsentSent: normalized(text) } };
  }
  if (state.working) {
    if (now - state.lastSpokenAt >= PROGRESS_EVERY_MS)
      return {
        state: { ...state, lastSpokenAt: now },
        outputs: [{ type: "say", text: "Still working.", delegationId: state.lastDelegationId }],
      };
    return { state, outputs: [] };
  }
  if (now - state.lastActivityAt >= IDLE_HANGUP_MS)
    return { state: { ...state, ended: true }, outputs: [{ type: "hangup", reason: "idle" }] };
  return { state, outputs: [] };
}

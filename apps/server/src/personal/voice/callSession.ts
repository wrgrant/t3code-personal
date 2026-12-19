import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { MIC_QUIET_HANG_MS, trailsOff, turnWaitMs } from "@t3tools/shared/personal/voiceCall";
import { spokenVersion } from "@t3tools/shared/personal/voiceMarkers";

import type { VoiceEngineEvent } from "./engine.ts";
import {
  answersOffer,
  initialRelayState,
  interpretUtterance,
  LIVE_RUN,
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
/** The spoken warning before an idle or billed-ceiling hangup comes this long before it. */
export const HANGUP_WARNING_MS = 30_000;
/** The hard ceiling on a billed call (GPT-Live). Subscription and local calls have none. */
export const MAX_CALL_MS = 30 * 60_000;
/**
 * How long William must be silent before his turn ends and his words go to the thread. Engines
 * end a turn on a short pause; the call waits this much longer after the last word it heard, and
 * words that follow join the same message. Each call can set its own (Settings › Personal).
 */
export const DEFAULT_END_OF_TURN_MS = 1_500;
/**
 * An engine that ends turns itself (local) already waited out his pause. A turn it closed on
 * trailing words ("…and then", "or are we") is held this much longer, counted from the last words
 * heard, so the rest of the thought joins it as one message instead of arriving as the next.
 */
export const JOIN_TRAILING_MS = 3_000;
/** A follow-up the agent asked for on a fast call (`[[continue: …]]`) reads this way in the thread. */
export const FOLLOW_UP_PREFIX = "Follow-up from the voice call: ";
/** Commands the call sends carry ids with this prefix, so the call knows its own runs. */
export const VOICE_COMMAND_PREFIX = "personal-voice:";
/** An exchange whose reply never started (the send failed) stops holding updates after this. */
const EXCHANGE_START_MS = 15_000;
/** How long a delegation waits for the transcript words that precede it. */
export const DELEGATION_WAIT_MS = 900;
/** Speech this long before a delegation isn't part of its request. */
const STALE_SPEECH_MS = 20_000;
/**
 * Codex sometimes sends no final transcript for a short utterance ("Stop"). With an engine that
 * finalizes utterances itself, words left unsent this long after the last one are the utterance.
 */
export const UNFINISHED_SPEECH_MS = 2_000;
/**
 * A tap that ends William's turn ("Label my turns") also takes words still on their way: a
 * delegation waiting for its transcript, or late words, within this long of the tap.
 */
export const END_TURN_TAP_MS = 3_000;
/** While the agent works with nothing said, the call says it's still working this often. */
export const PROGRESS_EVERY_MS = 90_000;
/**
 * The client's mic says when William is speaking (`onMicActivity`); it repeats "speaking" about
 * every second while he talks. A report not repeated within this long has lapsed (a lost client).
 */
export const MIC_SPEAKING_TTL_MS = 2_500;
/** Words arriving this soon after the mic heard William stop are his finished speech, transcribed late. */
export const LATE_WORDS_MS = 1_500;
/** A dropped voice connection nobody reconnects or switches ends the call after this long. */
export const DROPPED_HANGUP_MS = 3 * 60_000;

export type TranscriptSpeaker = "you" | "voice" | "call";

export interface TranscriptLine {
  readonly at: number;
  readonly speaker: TranscriptSpeaker;
  readonly text: string;
}

export type CallOutput =
  | {
      readonly type: "act";
      readonly action: VoiceAction;
      readonly delegationId: string;
      /** Target thread when different from the call's active thread (e.g. a background thread's `[[continue]]`). */
      readonly threadId?: string;
    }
  | {
      readonly type: "say";
      readonly text: string;
      readonly delegationId: string | null;
      readonly replyId?: string;
      readonly exact?: boolean;
    }
  | {
      readonly type: "summarize";
      readonly markdown: string;
      readonly alreadySaid: string;
      readonly replyId: string;
      readonly delegationId: string | null;
    }
  | { readonly type: "instruct"; readonly text: string }
  | { readonly type: "hangup"; readonly reason: "idle" | "max-duration" | "engine-closed" }
  /** The voice connection closed under the call; the call waits for a reconnect or a switch. */
  | { readonly type: "dropped"; readonly reason: string };

/** One thread transition during a live call, recorded in chronological order. */
export interface ThreadSwitch {
  readonly fromThreadId: string;
  readonly fromTitle: string;
  readonly toThreadId: string;
  readonly toTitle: string;
  readonly at: number;
  readonly by: "sidebar" | "tool";
}

/** A previously active thread in this call, kept alive so in-flight replies are never lost. */
export interface BackgroundThread {
  readonly threadId: string;
  readonly title: string;
  readonly relay: RelayState;
  readonly ownRunIds: ReadonlySet<string>;
  readonly liveOwnRunIds: ReadonlySet<string>;
  readonly hasPendingExchange?: boolean;
}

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
  /** The mic hears William until this time; 0 when it never reported or reported quiet. */
  readonly micSpeakingUntil: number;
  /** When the mic last reported him quiet; silence counts from here or the last words heard. */
  readonly micQuietAt: number;
  /** The voice connection dropped under the call: why and when; null while it is up. */
  readonly dropped: { readonly reason: string; readonly at: number } | null;
  /** His words a dropped connection left unsent; they open his next turn. */
  readonly carry: string;
  /** End-of-turn wait; 0 when the engine already waited (local finds pauses itself). */
  readonly endOfTurnMs: number;
  /** With no end-of-turn wait: how long a turn closed on trailing words waits to be joined. */
  readonly joinTrailingMs: number;
  /**
   * Dynamic end of turn: finished words wait less than `endOfTurnMs`, trailing ones all of it
   * (`turnWaitMs`). Off, every turn waits the whole window.
   */
  readonly dynamicTurn: boolean;
  /**
   * "Label my turns" (a training mode for the voice turn lab): William's turn ends only when he
   * taps, never on a pause. The client posts each tap to the lab itself (`VOICE_TURN_TAP_ROUTE`).
   */
  readonly labelTurns: boolean;
  /** A tap ended his turn at this time, and words still arriving join it; null otherwise. */
  readonly endTurnAt: number | null;
  /** Finished words waiting out the end-of-turn window, since `at`; later words join them. */
  readonly settling: { readonly id: string; readonly text: string; readonly at: number } | null;
  /** Runs William started or spoke into; their replies are his answers. */
  readonly ownRunIds: ReadonlySet<string>;
  readonly liveOwnRunIds: ReadonlySet<string>;
  /** William's turn in flight: sent, and his runs not yet finished. */
  readonly exchange: { readonly since: number } | null;
  /** His answers that arrived while he was talking, said once he stops. */
  readonly deferred: ReadonlyArray<CallOutput>;
  /** Other agents' and workers' updates, held until he is free, then offered. */
  readonly held: ReadonlyArray<string>;
  /** The held updates have been offered and he hasn't answered yet. */
  readonly offered: boolean;
  /** The hard ceiling, or null for an unbilled engine. */
  readonly maxCallMs: number | null;
  readonly idleWarnedAt: number | null;
  readonly maxWarned: boolean;
  /** Replies William skipped: further chunks and pending summaries for these ids are dropped. */
  readonly skippedReplyIds?: ReadonlySet<string>;
  /** The most recent assistant reply spoken or being summarized, for Skip without an explicit id. */
  readonly lastReplyId?: string | null;
  /** Thread switch history for this call ("back" returns to the last entry's `fromThreadId`). */
  readonly switches: ReadonlyArray<ThreadSwitch>;
  /** Threads visited earlier in this call, watched for late replies and requests. */
  readonly backgroundThreads: ReadonlyMap<string, BackgroundThread>;
}

export interface CallOptions {
  readonly endOfTurnMs?: number;
  readonly joinTrailingMs?: number;
  readonly dynamicTurn?: boolean;
  readonly maxCallMs?: number | null;
  /** Words a cut-off call held, when this call continues it. */
  readonly carry?: string;
}

export function initialCallState(
  now: number,
  relay: RelayState = initialRelayState,
  finalTranscripts = false,
  options: CallOptions = {},
): CallState {
  return {
    endOfTurnMs: options.endOfTurnMs ?? 0,
    joinTrailingMs: options.joinTrailingMs ?? 0,
    dynamicTurn: options.dynamicTurn ?? false,
    maxCallMs: options.maxCallMs === undefined ? MAX_CALL_MS : options.maxCallMs,
    settling: null,
    labelTurns: false,
    endTurnAt: null,
    micSpeakingUntil: 0,
    micQuietAt: 0,
    dropped: null,
    carry: options.carry?.trim() ?? "",
    ownRunIds: new Set(),
    liveOwnRunIds: new Set(),
    exchange: null,
    deferred: [],
    held: [],
    offered: false,
    idleWarnedAt: null,
    maxWarned: false,
    switches: [],
    backgroundThreads: new Map(),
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

const NOISE_WORDS =
  "cough|coughs|coughing|clears? throat|clearing throat|throat clear|sniff|sniffs|sniffing|sneeze|sneezes|laugh|laughs|laughing|chuckles?|sighs?|breath|breathing|inhales?|exhales?|noise|background noise|inaudible|silence|music|static|blank_audio|clicks?|typing";

/**
 * Drops the sound tags the transcriber writes into William's words ("[cough ]", "[clear throat",
 * "(laughs)", "*sniff*"), so the thread gets only what he said. Brackets are never speech; an
 * unclosed one at the end is a tag cut off by the turn ending.
 */
export function withoutNoises(text: string): string {
  return text
    .replace(/\[[^\]\n]{0,40}(?:\]|$)/g, " ")
    .replace(new RegExp(`[(*]\\s*(?:${NOISE_WORDS})\\s*[)*]`, "gi"), " ")
    .replace(/\s+([,.!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s,.!?-]+$/, "");
}

/** Hands the transcript before the waiting delegation to the relay as one utterance. */
function finishDelegation(state: CallState, now: number): CallStep {
  const waiting = state.waiting;
  if (waiting === null) return { state, outputs: [] };
  // Speech long before the delegation was small talk the voice already handled.
  const heard = state.fragments
    .filter((fragment) => fragment.endMs >= waiting.offsetMs - STALE_SPEECH_MS)
    .map((fragment) => fragment.text)
    .join("");
  const words = withoutNoises(heard);
  const next: CallState = { ...state, waiting: null, fragments: [], lastActivityAt: now };
  // Only a cough or a throat clear: nothing to answer.
  if (words === "" && heard.trim() !== "") return { state: next, outputs: [] };
  if (words === "")
    return {
      state: next,
      outputs: [{ type: "say", text: "Sorry, I didn't catch that.", delegationId: waiting.id }],
    };
  return heardUtterance(next, waiting.id, words, now);
}

/** Whether the client's mic hears William right now. */
const micHears = (state: CallState, now: number) => now < state.micSpeakingUntil;

/**
 * How long William has been quiet: none while the mic hears him, then from when it heard him stop.
 * Words landing within `LATE_WORDS_MS` of that are his speech transcribed late; later ones are
 * speech the mic missed, and count. With no mic (the phone) it is the transcript's timing.
 */
function quietFor(state: CallState, now: number): number {
  if (micHears(state, now)) return 0;
  const late = state.micQuietAt > 0 && state.lastHeardAt - state.micQuietAt <= LATE_WORDS_MS;
  return now - (late ? state.micQuietAt : Math.max(state.lastHeardAt, state.micQuietAt));
}

/** How long the settling words wait: judged from the words when dynamic, else the whole window. */
export function settleWaitMs(state: CallState): number {
  if (state.endOfTurnMs <= 0) return state.joinTrailingMs;
  if (!state.dynamicTurn || state.settling === null) return state.endOfTurnMs;
  return turnWaitMs(state.settling.text, state.endOfTurnMs);
}

/** Whether William is mid-turn: words heard that haven't gone to the thread yet. */
export function isSpeaking(state: CallState, now: number): boolean {
  return (
    state.settling !== null ||
    state.waiting !== null ||
    micHears(state, now) ||
    // Codex and local finalize every utterance; GPT-Live leaves small talk unsent for good.
    (state.finalTranscripts && state.unsent.trim() !== "") ||
    (state.lastHeardAt > state.startedAt && now - state.lastHeardAt < state.endOfTurnMs)
  );
}

/** The client's mic: William started or kept speaking (repeated while he talks), or went quiet. */
export function onMicActivity(state: CallState, speaking: boolean, now: number): CallStep {
  if (state.ended) return { state, outputs: [] };
  if (speaking)
    return {
      state: { ...state, micSpeakingUntil: now + MIC_SPEAKING_TTL_MS, lastActivityAt: now },
      outputs: [],
    };
  // The mic reports quiet only after a short hang of silence; he stopped when it began.
  return {
    state: { ...state, micSpeakingUntil: 0, micQuietAt: now - MIC_QUIET_HANG_MS },
    outputs: [],
  };
}

/** Words a dropped connection left: the unsent ones and any waiting out the end-of-turn window. */
export function heldWords(state: CallState): string {
  const settling = state.settling?.text ?? "";
  // A final transcript already covers the deltas it finished; the rest are still unsent. GPT-Live
  // never finalizes small talk, so its unsent words aren't a request.
  const unsent = state.finalTranscripts ? state.unsent : "";
  return [state.carry, settling, unsent]
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter((part) => part !== "")
    .join(" ");
}

/** The voice connection is back (a new session on the same call): say what waited for it. */
export function onReconnected(state: CallState, now: number): CallStep {
  if (state.ended || state.dropped === null) return { state, outputs: [] };
  return {
    state: line(
      { ...state, dropped: null, deferred: [], lastActivityAt: now, lastSpokenAt: now },
      now,
      "call",
      "Voice reconnected",
    ),
    outputs: state.deferred,
  };
}

/**
 * A finished utterance. With an end-of-turn window it waits for more words (they join it). An
 * engine that waited itself sends it now, unless it trails off: then it waits `joinTrailingMs`.
 */
function heardUtterance(state: CallState, id: string, rawText: string, now: number): CallStep {
  // Words a dropped connection held open his next turn.
  const text = withoutNoises(state.carry === "" ? rawText : `${state.carry} ${rawText}`);
  if (state.carry !== "") state = { ...state, carry: "" };
  // A cough or a throat clear alone isn't a turn.
  if (text === "") return { state, outputs: [] };
  const joined = (state.settling === null ? text : `${state.settling.text} ${text}`)
    .replace(/\s+/g, " ")
    .trim();
  const settling = { id, text: joined, at: now };
  // Labelling, only his tap ends the turn (`onTick` sends it once `endTurnAt` is set).
  if (state.endOfTurnMs > 0 || state.labelTurns)
    return { state: { ...state, settling }, outputs: [] };
  if (state.joinTrailingMs > 0 && trailsOff(joined))
    return { state: { ...state, settling }, outputs: [] };
  return actOn({ ...state, settling: null }, id, joined, now);
}

const COUNT_WORDS = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

/** "Two updates came in. Want them?" */
export function offerText(count: number): string {
  if (count === 1) return "One update came in. Want it?";
  return `${COUNT_WORDS[count - 1] ?? "Several"} updates came in. Want them?`;
}

const withRun = (runs: ReadonlySet<string>, runId: string | null) =>
  runId === null || runs.has(runId) ? runs : new Set([...runs, runId]);

/** Short replies that are real instructions, kept though they are two words or fewer. */
const SHORT_GO_AHEADS = new Set([
  "do it",
  "ship it",
  "send it",
  "merge it",
  "go ahead",
  "go for it",
  "yes please",
  "sounds good",
  "hang on",
  "wait",
  "stop",
  "never mind",
]);

/** One or two words that aren't a known go-ahead. */
export function isStrayWords(text: string): boolean {
  const words = normalized(text);
  if (words === "") return true;
  return words.split(" ").length <= 2 && !SHORT_GO_AHEADS.has(words);
}

/** William's turn has ended: answer an offer, or hand his words to the relay. */
function actOn(state: CallState, id: string, text: string, now: number): CallStep {
  if (state.offered && state.held.length > 0 && state.relay.pending === null) {
    const answer = answersOffer(text);
    if (answer === "yes")
      return {
        state: line({ ...state, held: [], offered: false }, now, "call", "Read the held updates"),
        outputs: [{ type: "say", text: state.held.join(" Next update: "), delegationId: id }],
      };
    if (answer === "no")
      return {
        state: line({ ...state, held: [], offered: false }, now, "call", "Skipped the updates"),
        outputs: [{ type: "say", text: "Okay, skipped.", delegationId: id }],
      };
  }
  const action = interpretUtterance(state.relay, text);
  // A one- or two-word message is nearly always a cough or a stray word the transcriber made up;
  // William answers in sentences. Clear go-aheads still count, and approvals and "stop" never
  // reach here as messages.
  if (action.type === "message" && isStrayWords(text))
    return { state: line(state, now, "call", `Not sent: too short ("${text}")`), outputs: [] };
  let next = line(state, now, "call", describeAction(action));
  if (action.type === "message" || action.type === "respond" || action.type === "interrupt") {
    // A run already going takes his words (steer) or his answer; its reply is his.
    const active = state.relay.activeRunId;
    next = {
      ...next,
      offered: false,
      ownRunIds: withRun(next.ownRunIds, active),
      liveOwnRunIds: withRun(next.liveOwnRunIds, active),
      exchange: action.type === "interrupt" ? next.exchange : { since: now },
    };
  }
  return { state: next, outputs: [{ type: "act", action, delegationId: id }] };
}

function describeAction(action: VoiceAction): string {
  switch (action.type) {
    case "message":
      return action.queued === true
        ? `Follow-up queued: ${action.text}`
        : `Sent to the thread: ${action.text}`;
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
          {
            ...state,
            // The idle warning itself doesn't count as activity.
            lastActivityAt: state.idleWarnedAt === null ? now : state.lastActivityAt,
            lastSpokenAt: now,
          },
          now,
          "voice",
          event.delta,
        ),
        outputs: [],
      };
    case "notice":
      return { state: line(state, now, "call", event.text), outputs: [] };
    case "delegation": {
      const withId = { ...state, lastDelegationId: event.id, lastActivityAt: now, unsent: "" };
      if (event.text !== undefined) {
        if (normalized(event.text) === state.lastUnsentSent)
          return { state: { ...withId, lastUnsentSent: "" }, outputs: [] };
        return heardUtterance(withId, event.id, event.text, now);
      }
      const waiting = { id: event.id, offsetMs: event.offsetMs, since: now };
      const covered = state.fragments.some((fragment) => fragment.endMs >= event.offsetMs);
      const next = { ...withId, waiting };
      return covered ? finishDelegation(next, now) : { state: next, outputs: [] };
    }
    case "usage":
      return { state: { ...state, billedSeconds: event.seconds }, outputs: [] };
    case "closed": {
      // Not William's hang-up: the call stays, and his unsent words wait for the reconnect.
      if (state.dropped !== null) return { state, outputs: [] };
      const next: CallState = {
        ...state,
        dropped: { reason: event.reason, at: now },
        carry: heldWords(state),
        unsent: "",
        settling: null,
        waiting: null,
        fragments: [],
        micSpeakingUntil: 0,
      };
      return {
        state: line(next, now, "call", `Voice connection dropped (${event.reason})`),
        outputs: [{ type: "dropped", reason: event.reason }],
      };
    }
    case "error":
      return { state: line(state, now, "call", `Voice error: ${event.message}`), outputs: [] };
  }
}

/** Tracks which runs are William's: started by this call's words, or spoken into by him. */
function trackRuns(state: CallState, event: OrchestrationV2DomainEvent, now: number): CallState {
  if (event.type !== "run.created" && event.type !== "run.updated") return state;
  const run = event.payload;
  const userMessageId = (run as { readonly userMessageId?: string }).userMessageId ?? "";
  const own = state.ownRunIds.has(run.id) || userMessageId.startsWith(VOICE_COMMAND_PREFIX);
  if (!own) return state;
  const ownRunIds = withRun(state.ownRunIds, run.id);
  if (LIVE_RUN.has(run.status))
    return { ...state, ownRunIds, liveOwnRunIds: withRun(state.liveOwnRunIds, run.id) };
  const liveOwnRunIds = new Set(state.liveOwnRunIds);
  liveOwnRunIds.delete(run.id);
  // His last run finished: the exchange is over, and held updates may be offered.
  const exchange = liveOwnRunIds.size === 0 ? null : state.exchange;
  return {
    ...state,
    ownRunIds,
    liveOwnRunIds,
    exchange,
    lastActivityAt: exchange === null ? now : state.lastActivityAt,
  };
}

/** Whether what an event says is William's own answer, rather than another agent's update. */
function isOwnSpeech(state: CallState, event: OrchestrationV2DomainEvent): boolean {
  switch (event.type) {
    case "run.created":
    case "run.updated":
      return state.ownRunIds.has(event.payload.id);
    case "message.updated":
      return event.payload.runId !== null && state.ownRunIds.has(event.payload.runId);
    default:
      // Approvals and questions block the agent; he hears them as soon as he stops talking.
      return true;
  }
}

export function onThreadEvent(
  state: CallState,
  event: OrchestrationV2DomainEvent,
  now: number,
): CallStep {
  if (state.ended) return { state, outputs: [] };
  const tracked = trackRuns(state, event, now);
  // Another agent's reply is held whole once it is finished; only his own is said as it streams.
  if (event.type === "message.updated" && event.payload.streaming && !isOwnSpeech(tracked, event))
    return { state: tracked, outputs: [] };
  const step = relayEvent(tracked.relay, event);
  let next: CallState = { ...tracked, relay: step.state };
  if (step.working !== undefined) next = { ...next, working: step.working, lastActivityAt: now };
  // The agent handed consequential work on: it follows this turn at the thread's own effort.
  const follow: CallOutput[] = [];
  if (step.follow !== undefined && isOwnSpeech(tracked, event)) {
    const action: VoiceAction = {
      type: "message",
      text: `${FOLLOW_UP_PREFIX}${step.follow.task}`,
      queued: true,
    };
    next = line(next, now, "call", describeAction(action));
    follow.push({ type: "act", action, delegationId: `continue-${step.follow.messageId}` });
  }
  if (step.summarize !== undefined) {
    if (tracked.skippedReplyIds?.has(step.summarize.replyId))
      return { state: next, outputs: follow };
    if (!isOwnSpeech(tracked, event)) {
      const heldText = spokenVersion(step.summarize.markdown);
      return heldText === ""
        ? { state: next, outputs: follow }
        : {
            state: line(
              { ...next, held: [...next.held, heldText], offered: false },
              now,
              "call",
              `Held: ${heldText}`,
            ),
            outputs: [],
          };
    }
    const output: CallOutput = {
      type: "summarize",
      markdown: step.summarize.markdown,
      alreadySaid: step.summarize.alreadySaid,
      replyId: step.summarize.replyId,
      delegationId: next.lastDelegationId,
    };
    next = { ...next, lastActivityAt: now, lastSpokenAt: now, lastReplyId: step.summarize.replyId };
    if (isSpeaking(next, now) || next.dropped !== null)
      return {
        state: { ...next, deferred: [...next.deferred, output] },
        outputs: follow,
      };
    return { state: next, outputs: [...follow, output] };
  }
  if (step.speak === null) return { state: next, outputs: follow };
  if (step.replyId !== undefined && tracked.skippedReplyIds?.has(step.replyId))
    return { state: next, outputs: follow };
  if (!isOwnSpeech(tracked, event)) {
    // Another agent or a worker: never read out over William; offered when he is free.
    return {
      state: line(
        { ...next, held: [...next.held, step.speak], offered: false },
        now,
        "call",
        `Held: ${step.speak}`,
      ),
      outputs: [],
    };
  }
  const outputs: CallOutput[] = [...follow];
  next = line(
    {
      ...next,
      lastActivityAt: now,
      lastSpokenAt: now,
      ...(step.replyId === undefined ? {} : { lastReplyId: step.replyId }),
    },
    now,
    "call",
    `Update: ${step.speak}`,
  );
  outputs.push({
    type: "say",
    text: step.speak,
    delegationId: next.lastDelegationId,
    ...(step.replyId === undefined ? {} : { replyId: step.replyId }),
  });
  // A new request: the next answer is about it, and it needs a clear yes or no.
  if (step.state.pending !== null && step.state.pending !== state.relay.pending)
    outputs.push({
      type: "instruct",
      text:
        "The agent is waiting on the request you just read out. Delegate the user's next answer " +
        "to it to the client. An approval needs a clear yes or no.",
    });
  // Nothing is spoken over William, or into a dropped link: it waits until he can hear it.
  // A follow-up goes to the thread at once; only what is said waits.
  if (isSpeaking(next, now) || next.dropped !== null)
    return {
      state: { ...next, deferred: [...next.deferred, ...outputs.slice(follow.length)] },
      outputs: follow,
    };
  return { state: next, outputs };
}

/** The clock: ends William's turn, finishes a delegation whose words never arrived, says
 * held answers once he stops, offers other agents' updates, says progress, guards cost. */
export function onTick(state: CallState, now: number): CallStep {
  if (state.ended) return { state, outputs: [] };
  if (state.dropped !== null) {
    if (now - state.dropped.at < DROPPED_HANGUP_MS) return { state, outputs: [] };
    return {
      state: line({ ...state, ended: true }, now, "call", "Call ended: voice never reconnected"),
      outputs: [{ type: "hangup", reason: "engine-closed" }],
    };
  }
  if (state.maxCallMs !== null) {
    if (now - state.startedAt >= state.maxCallMs)
      return {
        state: line({ ...state, ended: true }, now, "call", "Call ended: time limit"),
        outputs: [{ type: "hangup", reason: "max-duration" }],
      };
    if (!state.maxWarned && now - state.startedAt >= state.maxCallMs - HANGUP_WARNING_MS)
      return {
        state: { ...state, maxWarned: true },
        outputs: [
          {
            type: "say",
            text: "This call reaches its time limit in thirty seconds. Call again to keep going.",
            delegationId: state.lastDelegationId,
          },
        ],
      };
  }
  if (state.waiting !== null && now - state.waiting.since >= DELEGATION_WAIT_MS)
    return finishDelegation(state, now);
  // A tap's hold lapses once no words are on their way.
  if (
    state.endTurnAt !== null &&
    (now - state.endTurnAt >= END_TURN_TAP_MS ||
      (state.settling === null && state.waiting === null && state.unsent.trim() === ""))
  )
    state = { ...state, endTurnAt: null };
  const tapped = state.endTurnAt !== null;
  if (
    state.finalTranscripts &&
    state.unsent.trim() !== "" &&
    (tapped || quietFor(state, now) >= UNFINISHED_SPEECH_MS)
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
  // William's turn ends once he has been quiet for the window, or for what his words call for.
  // Held trailing words (an engine that waited itself) count from when they or later words came.
  if (
    state.settling !== null &&
    !(state.finalTranscripts && state.unsent.trim() !== "") &&
    (tapped ||
      (!state.labelTurns &&
        (state.endOfTurnMs > 0
          ? quietFor(state, now)
          : now - Math.max(state.settling.at, state.lastHeardAt)) >= settleWaitMs(state)))
  ) {
    const { id, text } = state.settling;
    return actOn({ ...state, settling: null, endTurnAt: null, lastActivityAt: now }, id, text, now);
  }
  if (isSpeaking(state, now)) return { state, outputs: [] };
  if (state.deferred.length > 0)
    return { state: { ...state, deferred: [], lastSpokenAt: now }, outputs: state.deferred };
  let exchange = state.exchange;
  // A send that never started a run doesn't hold updates forever.
  if (
    exchange !== null &&
    state.liveOwnRunIds.size === 0 &&
    !state.working &&
    now - exchange.since >= EXCHANGE_START_MS
  )
    exchange = null;
  if (exchange === null && state.held.length > 0 && !state.offered)
    return {
      state: line(
        { ...state, exchange, offered: true, lastSpokenAt: now },
        now,
        "call",
        offerText(state.held.length),
      ),
      outputs: [
        { type: "say", text: offerText(state.held.length), delegationId: state.lastDelegationId },
      ],
    };
  if (exchange !== state.exchange) state = { ...state, exchange };
  if (state.working) {
    if (now - state.lastSpokenAt >= PROGRESS_EVERY_MS)
      return {
        state: { ...state, lastSpokenAt: now },
        outputs: [{ type: "say", text: "Still working.", delegationId: state.lastDelegationId }],
      };
    return { state, outputs: [] };
  }
  if (state.idleWarnedAt !== null && state.lastActivityAt > state.idleWarnedAt)
    state = { ...state, idleWarnedAt: null };
  if (now - state.lastActivityAt >= IDLE_HANGUP_MS)
    return {
      state: line({ ...state, ended: true }, now, "call", "Call ended: nobody spoke"),
      outputs: [{ type: "hangup", reason: "idle" }],
    };
  if (
    state.idleWarnedAt === null &&
    now - state.lastActivityAt >= IDLE_HANGUP_MS - HANGUP_WARNING_MS
  )
    return {
      state: { ...state, idleWarnedAt: now },
      outputs: [
        {
          type: "say",
          text: "It's gone quiet. I'll hang up in thirty seconds unless you say something.",
          delegationId: state.lastDelegationId,
        },
      ],
    };
  return { state, outputs: [] };
}

/**
 * "Label my turns" on or off for this call. Turning it off lets a held turn end on the usual
 * pause from the next tick.
 */
export function onLabelTurns(state: CallState, on: boolean, now: number): CallStep {
  if (state.ended || state.labelTurns === on) return { state, outputs: [] };
  return {
    state: line(
      { ...state, labelTurns: on, endTurnAt: null },
      now,
      "call",
      on ? "Labelling turns" : "Stopped labelling turns",
    ),
    outputs: [],
  };
}

/**
 * William tapped to end his turn: what he has said goes to the thread now, without waiting for a
 * pause. Words still arriving within `END_TURN_TAP_MS` (a delegation waiting for its transcript,
 * unsent words) join it.
 */
export function onEndTurnTap(state: CallState, now: number): CallStep {
  if (state.ended) return { state, outputs: [] };
  return onTick({ ...state, endTurnAt: now, lastActivityAt: now }, now);
}

/**
 * William skipped the reply being read: future streamed chunks and pending summaries for that
 * reply are dropped. Doesn't count as barge-in and sends nothing to the thread.
 */
export function onSkip(state: CallState, replyId: string | undefined, now: number): CallStep {
  if (state.ended) return { state, outputs: [] };
  const target = replyId ?? state.lastReplyId ?? null;
  if (target === null) return { state: { ...state, lastActivityAt: now }, outputs: [] };
  const skippedReplyIds = new Set(state.skippedReplyIds);
  skippedReplyIds.add(target);
  const deferred = state.deferred.filter(
    (output) =>
      !(
        (output.type === "say" && output.replyId === target) ||
        (output.type === "summarize" && output.replyId === target)
      ),
  );
  return {
    state: { ...state, skippedReplyIds, deferred, lastActivityAt: now },
    outputs: [],
  };
}

export interface ThreadSwitchInput {
  readonly fromThreadId: string;
  readonly fromTitle: string;
  readonly toThreadId: string;
  readonly toTitle: string;
  readonly toRelay: RelayState;
  readonly by: "sidebar" | "tool";
}

/**
 * Moves the live call's target thread without disconnecting the voice session. Saves the old
 * thread's relay state into `backgroundThreads` so replies still in flight are summarized and
 * queued rather than lost, restores prior state if switching back, instructs the realtime voice
 * model, and speaks a short verbatim confirmation cue.
 */
export function onThreadSwitch(state: CallState, input: ThreadSwitchInput, now: number): CallStep {
  if (state.ended || input.fromThreadId === input.toThreadId) return { state, outputs: [] };
  const backgroundThreads = new Map(state.backgroundThreads);
  backgroundThreads.set(input.fromThreadId, {
    threadId: input.fromThreadId,
    title: input.fromTitle,
    relay: state.relay,
    ownRunIds: state.ownRunIds,
    liveOwnRunIds: state.liveOwnRunIds,
    hasPendingExchange: state.exchange !== null,
  });

  const previousTarget = backgroundThreads.get(input.toThreadId);
  backgroundThreads.delete(input.toThreadId);

  const mergedRelay: RelayState =
    previousTarget === undefined
      ? {
          ...input.toRelay,
          ...(state.relay.fast === undefined ? {} : { fast: state.relay.fast }),
        }
      : {
          ...input.toRelay,
          spokenMessageIds: previousTarget.relay.spokenMessageIds,
          settledRequestIds: previousTarget.relay.settledRequestIds,
          ...(previousTarget.relay.lastSpoken === undefined
            ? {}
            : { lastSpoken: previousTarget.relay.lastSpoken }),
          ...(state.relay.fast === undefined ? {} : { fast: state.relay.fast }),
        };

  const entry: ThreadSwitch = {
    fromThreadId: input.fromThreadId,
    fromTitle: input.fromTitle,
    toThreadId: input.toThreadId,
    toTitle: input.toTitle,
    at: now,
    by: input.by,
  };

  let next: CallState = {
    ...state,
    relay: mergedRelay,
    working: mergedRelay.activeRunId !== null,
    ownRunIds: previousTarget?.ownRunIds ?? new Set(),
    liveOwnRunIds: previousTarget?.liveOwnRunIds ?? new Set(),
    exchange: previousTarget?.hasPendingExchange === true ? { since: now } : null,
    offered: false,
    switches: [...state.switches, entry],
    backgroundThreads,
    lastActivityAt: now,
    lastSpokenAt: now,
  };
  next = line(next, now, "call", `Switched to ${input.toTitle} (from ${input.fromTitle})`);

  const outputs: CallOutput[] = [
    {
      type: "instruct",
      text: `The user switched the call to "${input.toTitle}". Acknowledge briefly; requests now go to "${input.toTitle}".`,
    },
    {
      type: "say",
      text: `Now in ${input.toTitle}.`,
      delegationId: null,
      exact: true,
    },
  ];
  if (mergedRelay.pending?.kind === "approval") {
    outputs.push({
      type: "say",
      text: `The agent needs approval: ${mergedRelay.pending.prompt}. Approve or deny?`,
      delegationId: null,
    });
  } else if (mergedRelay.pending?.kind === "question") {
    outputs.push({
      type: "say",
      text: `The agent asks: ${mergedRelay.pending.question.question}`,
      delegationId: null,
    });
  }
  return { state: next, outputs };
}

/**
 * Folds an event from a previously visited thread in this call. Completed replies, failures, and
 * blocking requests are summarized with the thread's name and queued into `held` so they are never
 * lost and never talk over the new thread.
 */
export function onBackgroundThreadEvent(
  state: CallState,
  event: OrchestrationV2DomainEvent,
  now: number,
): CallStep {
  if (state.ended) return { state, outputs: [] };
  const bg = state.backgroundThreads.get(event.threadId);
  if (bg === undefined) return { state, outputs: [] };

  let ownRunIds = bg.ownRunIds;
  let liveOwnRunIds = bg.liveOwnRunIds;
  let hasPendingExchange = bg.hasPendingExchange === true;
  if (event.type === "run.created" || event.type === "run.updated") {
    const run = event.payload;
    const userMessageId = (run as { readonly userMessageId?: string }).userMessageId ?? "";
    if (ownRunIds.has(run.id) || userMessageId.startsWith(VOICE_COMMAND_PREFIX)) {
      ownRunIds = withRun(ownRunIds, run.id);
      if (LIVE_RUN.has(run.status)) {
        liveOwnRunIds = withRun(liveOwnRunIds, run.id);
        hasPendingExchange = false;
      } else {
        const nextLive = new Set(liveOwnRunIds);
        nextLive.delete(run.id);
        liveOwnRunIds = nextLive;
        if (nextLive.size === 0) hasPendingExchange = false;
      }
    }
  }

  // Ignore streaming partials from background threads; wait for the finished reply.
  if (event.type === "message.updated" && event.payload.streaming) {
    if (
      ownRunIds === bg.ownRunIds &&
      liveOwnRunIds === bg.liveOwnRunIds &&
      hasPendingExchange === (bg.hasPendingExchange === true)
    ) {
      return { state, outputs: [] };
    }
    const backgroundThreads = new Map(state.backgroundThreads);
    backgroundThreads.set(event.threadId, { ...bg, ownRunIds, liveOwnRunIds, hasPendingExchange });
    return { state: { ...state, backgroundThreads }, outputs: [] };
  }

  const step = relayEvent(bg.relay, event);
  const backgroundThreads = new Map(state.backgroundThreads);
  backgroundThreads.set(event.threadId, {
    ...bg,
    relay: step.state,
    ownRunIds,
    liveOwnRunIds,
    hasPendingExchange,
  });

  const isOwn =
    event.type === "message.updated"
      ? event.payload.runId !== null && ownRunIds.has(event.payload.runId)
      : event.type === "run.updated" || event.type === "run.created"
        ? ownRunIds.has(event.payload.id)
        : true;

  const follow: CallOutput[] = [];
  let next: CallState = { ...state, backgroundThreads };
  if (step.follow !== undefined && isOwn) {
    const action: VoiceAction = {
      type: "message",
      text: `${FOLLOW_UP_PREFIX}${step.follow.task}`,
      queued: true,
    };
    next = line(next, now, "call", `${bg.title}: ${describeAction(action)}`);
    follow.push({
      type: "act",
      action,
      delegationId: `continue-${step.follow.messageId}`,
      threadId: event.threadId,
    });
  }

  if (step.speak === null || !isOwn) return { state: next, outputs: follow };

  const summary =
    event.type === "message.updated"
      ? `${bg.title} finished: ${step.speak}`
      : `${bg.title}: ${step.speak}`;

  const withHeld = line(
    {
      ...next,
      held: [...next.held, summary],
      offered: false,
      lastActivityAt: now,
    },
    now,
    "call",
    `Held (${bg.title}): ${summary}`,
  );
  return { state: withHeld, outputs: follow };
}
